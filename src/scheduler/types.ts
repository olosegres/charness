/**
 * @description Shared scheduler types. Lives in its own file because the spec
 * union and the persisted record are consumed by `recurrence.ts` (S1),
 * `store.ts` (S2) and the engine/delivery layers (later scopes).
 */

/**
 * @name ScheduleSpec
 * @description When a scheduled job fires.
 *
 * - `cron`: a 5-field host-local cron expression. May carry `remainingRuns`
 *   to make it an N-times job — the engine decrements it after each fire and
 *   deletes the record when it reaches zero.
 * - `once`: a single absolute instant (ISO 8601 string). Fires once, then the
 *   record is deleted.
 *
 * `remainingRuns` deliberately rides ONLY the `cron` kind: a `once` job is by
 * definition a single run, so an N-times one-shot is meaningless.
 */
export type ScheduleSpec =
  | { kind: 'cron'; cronExpr: string; remainingRuns?: number }
  | { kind: 'once'; onceAtIso: string };

/** Who created a schedule — a human via `/schedule`, or the agent via an MCP tool. */
export type ScheduleCreatedBy = 'user' | 'agent';

/**
 * @name ScheduleDeliveryKind
 * @description WHAT a fire does, for the kinds that are not the original
 * agent-prompt delivery:
 *  - `'reminder'` — a bot-LOCAL job whose whole delivery is the announcement +
 *    its pin (no session started, none touched). The only kind that is pinned.
 *  - `'check'` — a watchdog: the bot runs {@link ScheduleRecord.checkCommand} in
 *    the bound folder, stays silent while it passes, and on the first failure
 *    posts a short notice and wakes the agent with `prompt` (see `checkRun.ts`).
 */
export type ScheduleDeliveryKind = 'reminder' | 'check';

/**
 * Outcome of the most recent fire, persisted for `/schedule list` display.
 *  - `delivered`      — prompt reached the agent.
 *  - `skipped-overlap`— the previous fire was still in its delivery pipeline.
 *  - `failed`         — delivery threw and could not be completed.
 */
export type ScheduleLastRunStatus = 'delivered' | 'skipped-overlap' | 'failed';

/** Why a job is paused. Only reason in v1 is an unbound topic (see plan S8). */
export type SchedulePauseReason = 'unbound';

/**
 * @name ScheduleRecord
 * @description One persisted scheduled job. Shape locked in plan S2.
 *
 * `nextRunAt` is the crash-critical field: the engine arms a timer to it and
 * `state.flush()`es after every fire so a restart never re-fires or loses a run.
 * `lastAdapterName` snapshots the adapter to start after a rebind when the
 * thread has no live session.
 */
export interface ScheduleRecord {
  /** `slugify(name)` + '-' + short random suffix. Unique within the store. */
  id: string;
  /** Owning thread, serialised `"<chatId>:<threadId>"`. */
  threadKey: string;
  /** Human-facing job name (free text supplied by user/agent). */
  name: string;
  spec: ScheduleSpec;
  /**
   * The text the fire delivers: forwarded to the agent as the prompt for an
   * agent-prompt job, POSTED into the topic as the message for a reminder, and
   * forwarded to the agent after the failure details when a check fails. One
   * field for every kind on purpose — a second text field would need a state
   * migration and could disagree with this one.
   */
  prompt: string;
  createdBy: ScheduleCreatedBy;
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** ISO 8601 timestamp of the last mutation. */
  updatedAt: string;
  /** Epoch ms of the next scheduled occurrence, or `null` when exhausted. */
  nextRunAt: number | null;
  /** Epoch ms of the last fire, absent until the first one. */
  lastRunAt?: number;
  lastRunStatus?: ScheduleLastRunStatus;
  /** True while paused (e.g. topic unbound); the engine disarms paused jobs. */
  isPaused?: boolean;
  pauseReason?: SchedulePauseReason;
  /** Adapter name to start when delivering with no live session after a rebind. */
  lastAdapterName?: string;
  /**
   * The delivery kind, ABSENT for the original agent-prompt behaviour. Optional
   * rather than required precisely so no persisted job needs migrating: every
   * record written before reminders existed keeps firing exactly as it did, and
   * "no kind recorded" can only ever mean the prompt path.
   */
  deliveryKind?: ScheduleDeliveryKind;
  /** The shell command a `'check'` job runs in the bound folder; exit 0 passes. */
  checkCommand?: string;
  /** Seconds a `'check'` run may take before it is stopped and counted as failed. */
  checkTimeoutSec?: number;
  /**
   * True from the failed check run that raised the alert until a run passes
   * again. Persisted so a restart neither repeats the alert nor forgets to say
   * the check recovered.
   */
  isCheckFailing?: boolean;
  /**
   * LEGACY, never written any more: the message ids of the check alerts an earlier version pinned. The job's next run
   * unpins and forgets them, and `schedule_cancel` unpins whatever is left, so no old alert stays pinned for good.
   */
  alertPinMessageIds?: number[];
  /**
   * A `'check'` job's STATUS SOURCE, kind 1: a detached worker's run directory. While the check passes, the bot posts a
   * status line into the topic whose «now» is the worker's last text or tool call, read from the newest `events*.jsonl`
   * there (`workerActivity.ts`). A path relative to the bound folder is allowed. Exclusive with {@link statusCommand}.
   */
  statusWorkerRunDir?: string;
  /**
   * A `'check'` job's STATUS SOURCE, kind 2: a shell command run in the bound folder at every due status line; its first
   * output line is «now». Exclusive with {@link statusWorkerRunDir}.
   */
  statusCommand?: string;
  /** Minutes between two status lines (default `defaultCheckStatusEveryMinutes`); meaningful only with a status source. */
  statusEveryMinutes?: number;
  /** The status line currently in the topic. A new line replaces it: posted first, this one deleted after. */
  statusMessageId?: number;
  /** Epoch ms of the last status line posted; the next one is due an interval after it (after `createdAt` before the first). */
  lastStatusAt?: number;
  /**
   * The request the agent was working on when `schedule_create` armed this job (`pickRequestToArmUnder`: the request whose turn
   * a forward of its own started the engine's watch of — the scheduler's request too, when its fire started the turn — else one a
   * conversation-wide nudge only carried along, else the newest open one: a tracker hand-over before a newer mention, the scheduler's
   * request passed over for any other).
   * It is what the job's fires ride, in a tracker conversation and a topic with requests alike (`scheduledRunTarget.ts`), and what makes the request «wait for its
   * schedule» in the wake-up rules (`requests/scheduleWait.ts`). Absent when no request was open — a topic in the stream
   * view never has one — and on every job created before this field existed (no migration).
   */
  requestId?: string;
  /**
   * A worker watch `/sleep` left running because it could not prove the worker is an agent's (`utils/sleepPlan.ts`): its end posts
   * the usual line and removes the watch, and wakes NOBODY. Cleared on every quiet watch of the topic once a prompt reaches its agent
   * again — from then on the watch wakes it as before. Optional: absent on every other job (no migration).
   */
  isWakeQuiet?: boolean;
  /**
   * An agent prompt job (or check) the PERSON asked for — a reminder they wanted, a run they ordered, `/schedule` — as opposed to one
   * the agent armed for its own work (a continuation, a watch, a loop): `schedule_create`'s `isUserRequested`, written on EVERY job the
   * agent creates (`false` when it did not pass it). `/sleep` keeps a `true` one (`utils/sleepPlan.ts`). ABSENT only on a job made
   * before the mark existed: `/sleep` then keeps a one-shot more than a day ahead, the likeliest shape of a person's reminder.
   */
  isUserRequested?: boolean;
}

/**
 * @name FireContext
 * @description Passed by the engine to the `deliver` callback so the
 * announcement can annotate a missed run.
 *
 *  - `on-time` — fired at (or within tolerance of) its scheduled instant.
 *  - `catch-up` — replayed once at boot for a run missed while the bot was
 *    down; `missedAtMs` carries the original due instant so the announcement
 *    can render the "missed at HH:MM" note.
 */
export interface FireContext {
  kind: 'on-time' | 'catch-up';
  /** Original due instant (epoch ms) for a catch-up fire. */
  missedAtMs?: number;
}

/**
 * @name DeliveryOutcome
 * @description Result of one delivery attempt, returned by the `deliver`
 * callback (the real implementation lands in `delivery.ts`, S4). The engine
 * maps `status` onto the record's `lastRunStatus` and the ledger end record.
 * `error` carries a readable failure message when `status === 'failed'`.
 */
export interface DeliveryOutcome {
  status: 'delivered' | 'failed';
  error?: string;
}

/** @name CheckStatusLine @description A status line as the topic holds it: its message and when it was posted. */
export interface CheckStatusLine {
  messageId: number;
  postedAtMs: number;
}
