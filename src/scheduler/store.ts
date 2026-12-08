import { randomBytes } from 'node:crypto';
import type { StateStore } from '../state';
import { keyToString, type SessionKey } from '../sessionKey';
import { checkIsReminderSchedule } from './deliveryKind';
import { getNextRunAt } from './recurrence';
import type {
  CheckStatusLine,
  ScheduleCreatedBy,
  ScheduleDeliveryKind,
  ScheduleRecord,
  ScheduleSpec,
} from './types';

/**
 * @description Scheduler store helpers — id generation and the cap-enforcing
 * create path. The persisted collection itself lives on {@link StateStore}
 * (`schedules` field + getters/setters), following the `traceConfig` pattern;
 * this module owns the bits the store shouldn't know about: how an id is
 * minted from a name, and the per-thread cap of each delivery kind.
 */

/**
 * Hard cap on the AGENT's schedules per thread — prompt jobs (no `deliveryKind`)
 * and checks, i.e. everything but reminders. Enforced in
 * {@link createScheduleForThread}. This cap exists FOR the agent: `schedule_create`
 * is in the model's hands and a looping one can mint junk jobs, so 30 is the muzzle.
 */
export const maxSchedulesPerThread = 30;

/**
 * Hard cap on `/reminders` schedules per thread, counted SEPARATELY from
 * {@link maxSchedulesPerThread} so neither creator can eat the other's slots.
 * It is far higher because a reminder costs four button taps — a human cannot
 * mint 100 by accident — and bounded at all only because every record lives in
 * the single `state.json` (rewritten whole on every change) and arms one timer at
 * boot, so a runaway code path must not be able to write records without end.
 */
export const maxRemindersPerThread = 100;

/** Length of the random suffix appended to a slug to keep ids unique. */
const idSuffixLength = 6;

/** Max characters kept from the slugified name before the suffix. */
const slugMaxLength = 40;

/**
 * @description Turn a free-text name into a lowercase ascii-ish slug: lowercase,
 * non-alphanumerics collapsed to single hyphens, edge hyphens trimmed, bounded
 * length. Returns `'job'` as a stable fallback when nothing usable survives
 * (e.g. a name of only emoji/punctuation) so an id is always well-formed.
 */
export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, slugMaxLength)
    .replace(/-+$/, '');
  return slug || 'job';
}

/**
 * @description Mint a schedule id: `slugify(name)` + `-` + a 6-char lowercase
 * alphanumeric random suffix. The suffix makes the id collision-resistant
 * without the create-time uniqueness check the spec calls out as bad UX.
 */
export function generateScheduleId(name: string): string {
  // base36 of random bytes yields [0-9a-z]; pad+slice to a fixed-length suffix.
  const suffix = randomBytes(8).toString('hex');
  const alnum = parseInt(suffix, 16).toString(36).padStart(idSuffixLength, '0').slice(-idSuffixLength);
  return `${slugify(name)}-${alnum}`;
}

/**
 * @name CreateScheduleArgs
 * @description Inputs of the create path. Defined ONCE and shared by
 * {@link createScheduleRecord} and {@link createScheduleForThread} so a new field
 * cannot be added to one and forgotten on the other.
 */
export interface CreateScheduleArgs {
  threadKey: SessionKey;
  name: string;
  spec: ScheduleSpec;
  /** Prompt for the agent, or the posted text when `deliveryKind` is `'reminder'`. */
  prompt: string;
  createdBy: ScheduleCreatedBy;
  nowMs: number;
  lastAdapterName?: string;
  /** Omit for the agent-prompt default; `'reminder'` for a bot-local reminder, `'check'` for a watchdog. */
  deliveryKind?: ScheduleDeliveryKind;
  /** The command of a `'check'` job. */
  checkCommand?: string;
  /** The run timeout of a `'check'` job, in seconds. */
  checkTimeoutSec?: number;
  /** A `'check'` job's status source: a worker's run directory (exclusive with `statusCommand`). */
  statusWorkerRunDir?: string;
  /** A `'check'` job's status source: a command whose first output line is «now» (exclusive with `statusWorkerRunDir`). */
  statusCommand?: string;
  /** Minutes between a `'check'` job's status lines. */
  statusEveryMinutes?: number;
  /** The request the agent was working on when it armed the job (`ScheduleRecord.requestId`, picked by `pickRequestToArmUnder`). */
  requestId?: string;
  /** Whether the person asked for the job (`ScheduleRecord.isUserRequested`); omit for a job no agent created (a `/reminders` one). */
  isUserRequested?: boolean;
}

/**
 * @description Build a fresh {@link ScheduleRecord} from its inputs, computing
 * the initial `nextRunAt` for the spec. Pure (besides id randomness): callers
 * pass `nowMs` so creation time and the first `nextRunAt` are deterministic in
 * tests. Does NOT persist — the caller (or {@link createScheduleForThread})
 * writes it to the store.
 */
export function createScheduleRecord(args: CreateScheduleArgs): ScheduleRecord {
  const { threadKey, name, spec, prompt, createdBy, nowMs, lastAdapterName } = args;
  const nowIso = new Date(nowMs).toISOString();
  const record: ScheduleRecord = {
    id: generateScheduleId(name),
    threadKey: keyToString(threadKey),
    name,
    spec,
    prompt,
    createdBy,
    createdAt: nowIso,
    updatedAt: nowIso,
    nextRunAt: getNextRunAt(spec, nowMs),
  };
  if (lastAdapterName !== undefined) record.lastAdapterName = lastAdapterName;
  // Absent means the agent-prompt kind, so the field is written only when set.
  if (args.deliveryKind !== undefined) record.deliveryKind = args.deliveryKind;
  if (args.checkCommand !== undefined) record.checkCommand = args.checkCommand;
  if (args.checkTimeoutSec !== undefined) record.checkTimeoutSec = args.checkTimeoutSec;
  if (args.statusWorkerRunDir !== undefined) record.statusWorkerRunDir = args.statusWorkerRunDir;
  if (args.statusCommand !== undefined) record.statusCommand = args.statusCommand;
  if (args.statusEveryMinutes !== undefined) record.statusEveryMinutes = args.statusEveryMinutes;
  if (args.requestId !== undefined) record.requestId = args.requestId;
  if (args.isUserRequested !== undefined) record.isUserRequested = args.isUserRequested;
  return record;
}

/**
 * @name CreateScheduleResult
 * @description Typed outcome of {@link createScheduleForThread} — a result
 * object rather than a thrown string, so the cap rejection is handled
 * explicitly at the call site (plan S2: "typed error/result, not a throw").
 */
export type CreateScheduleResult =
  | { ok: true; record: ScheduleRecord }
  | { ok: false; reason: 'cap-reached'; limit: number };

/**
 * @description Create and persist a schedule for a thread, enforcing the cap of
 * the record's OWN delivery kind: a reminder counts only the thread's reminders
 * against {@link maxRemindersPerThread}, an agent-prompt job only the thread's
 * agent-prompt jobs against {@link maxSchedulesPerThread}. Counting the kinds
 * apart is what keeps each rejection actionable — a shared counter let the two
 * steal slots from each other and told the agent it had hit a limit it could not
 * reach, because `schedule_list` hides reminders and `schedule_cancel` refuses
 * their ids. `limit` in the result is the one that actually applied, since callers
 * render it.
 */
export async function createScheduleForThread(
  store: StateStore,
  args: CreateScheduleArgs,
): Promise<CreateScheduleResult> {
  const isReminder = checkIsReminderSchedule(args);
  const limit = isReminder ? maxRemindersPerThread : maxSchedulesPerThread;
  const sameKindCount = store
    .getThreadSchedules(args.threadKey)
    .filter((record) => checkIsReminderSchedule(record) === isReminder).length;
  if (sameKindCount >= limit) {
    return { ok: false, reason: 'cap-reached', limit };
  }
  const record = createScheduleRecord(args);
  await store.upsertSchedule(record);
  return { ok: true, record };
}

/**
 * @description Persist the status line a check job now has in its topic (`null`: it has none — only `statusMessageId` goes; the
 * `lastStatusAt` of the last line stays, it times the next one). Checked and written in ONE locked step
 * ({@link StateStore.updateScheduleIfPresent}), so a cancel that removes the job meanwhile is never undone, and flushed at once
 * like the failing flag: a line id lost in a crash would leave that line in the topic for good. Resolves `false` when the job is
 * gone — or when a NEW line is offered for a PAUSED job: a paused job never runs again to take a line away (an `/unbind` that
 * lands while a run is already posting), so the caller deletes the line it just posted. Clearing a line is always allowed.
 */
export async function recordCheckStatusLine(
  store: Pick<StateStore, 'updateScheduleIfPresent' | 'flush'>,
  jobId: string,
  line: CheckStatusLine | null,
): Promise<boolean> {
  const isRecorded = await store.updateScheduleIfPresent(jobId, (record) => {
    if (line !== null && record.isPaused === true) return null;
    const updated: ScheduleRecord = { ...record, updatedAt: new Date().toISOString() };
    if (line === null) {
      delete updated.statusMessageId;
    } else {
      updated.statusMessageId = line.messageId;
      updated.lastStatusAt = line.postedAtMs;
    }
    return updated;
  });
  if (isRecorded) await store.flush();
  return isRecorded;
}

/**
 * @description Forget the alert pins an earlier version recorded on a check job once they are unpinned
 * (`ScheduleRecord.alertPinMessageIds`): exactly `releasedMessageIds`, so an id that could not be unpinned stays for the next
 * run. The field goes when nothing is left. Checked and written in ONE locked step, so a cancel that removes the job meanwhile
 * is never undone, and flushed at once: the next run must not unpin the same messages again after a restart.
 */
export async function clearCheckAlertPins(
  store: Pick<StateStore, 'updateScheduleIfPresent' | 'flush'>,
  jobId: string,
  releasedMessageIds: readonly number[],
): Promise<void> {
  const isCleared = await store.updateScheduleIfPresent(jobId, (record) => {
    const recordedIds = record.alertPinMessageIds ?? [];
    const remainingIds = recordedIds.filter((messageId) => !releasedMessageIds.includes(messageId));
    if (record.alertPinMessageIds === undefined || remainingIds.length === recordedIds.length) return null;
    const updated: ScheduleRecord = { ...record, updatedAt: new Date().toISOString() };
    if (remainingIds.length > 0) updated.alertPinMessageIds = remainingIds;
    else delete updated.alertPinMessageIds;
    return updated;
  });
  if (isCleared) await store.flush();
}
