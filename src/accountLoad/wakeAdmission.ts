import {
  checkIsClaudeSessionPastLaunchCeiling,
  getClaudeUsageBucket,
  getClaudeUsageBucketAsOf,
  getRelevantClaudeUsageKinds,
  type ClaudeProfileUsageView,
  type ClaudeUsageBucket,
} from '../utils/claudeUsage';
import { getClaudeProfileUsability } from '../utils/claudeAuthRefusal';

/**
 * @description The pure decisions of the wake queue (`wakeQueue.ts`, plan `2026-12-14-account-load-and-context-caps` B): which
 * accounts can take a sleeping conversation's cold wake, which accounts a waiting wake may go to, who made a conversation's own account
 * pick, and which waiting wakes ONE admission pass lets go, on which account. No I/O and no clock of its own: the caller passes the
 * views and the instant, so every rule is unit-tested.
 */

/**
 * @description Who made a conversation's own account pick (`state.json` `claudeProfileOverrideSources`): the `operator` (`/limits`,
 * `/accounts`, a pick during a limit wait) or the bot — a usage-limit move (`limit`), a move off an account the CLI refused or that is
 * signed out (`signIn`), the wake queue's move of a cold wake to an account that could take it (`spread`). Only the operator's pick
 * pins the conversation to its account ({@link checkIsWakePinned}).
 */
export type ClaudeProfileOverrideSource = 'operator' | 'limit' | 'signIn' | 'spread';

/** The shortest gap between two cold wakes admitted on ONE account: a reset never wakes a herd that re-reads its contexts at once. */
export const wakeSpacingMs = 2 * 60_000;

/** While anything waits, the queue looks again at least this often (a worker that exited, a usage figure read, a mark that ended). */
export const wakeQueueTickMs = 30_000;

/** A conversation that has waited this long gets ONE silent line in its topic, edited in place («Waiting for a free account: 2 ahead»). */
export const wakeWaitNoticeAfterMs = 10 * 60_000;

/**
 * After a boot the queue admits nothing for this long: the waits the boot re-arms (a limit wait's catch-up kick fires 5 s after it is
 * restored, the account waits go on once the accounts are known) all join first, so the oldest goes first after a restart too.
 */
export const wakeQueueBootSettleMs = 10_000;

/**
 * @description Who made the pick stored for a conversation: the stored source, else — a pick made before the sources were kept — the
 * operator's in a Telegram topic (only `/accounts` and `/limits` set one there then) and the bot's in a tracker conversation (only the
 * automatic moves ever set one there).
 */
export function resolveClaudeProfileOverrideSource(stored: ClaudeProfileOverrideSource | undefined, isTelegramKey: boolean): ClaudeProfileOverrideSource {
  return stored ?? (isTelegramKey ? 'operator' : 'limit');
}

/** What the account tests read of an account: its sign-in, the CLI's refusal, its limit mark and its used-up credit. */
export type WakeAccountView = Pick<ClaudeProfileUsageView, 'loggedIn' | 'authRefusal' | 'limitedUntil' | 'creditExhaustedAt'>;

/** Whether the account's limit mark is still ahead at `nowMs`. */
function checkIsLimitMarkAhead(view: Pick<ClaudeProfileUsageView, 'limitedUntil'>, nowMs: number): boolean {
  const limitedUntilMs = view.limitedUntil === null ? Number.NaN : Date.parse(view.limitedUntil);
  return Number.isFinite(limitedUntilMs) && limitedUntilMs > nowMs;
}

/**
 * @description Whether a conversation can run on the account at all now: signed in and not refused by the CLI, no limit mark ahead,
 * its API credits not used up. Decides whether an operator's pick still pins a conversation ({@link checkIsWakePinned}) and, when a
 * move leaves it, which source the move is recorded with ({@link getWakeMoveSource}).
 */
export function checkIsAccountUsable(view: WakeAccountView, nowMs: number): boolean {
  return getClaudeProfileUsability(view) === 'usable' && !checkIsLimitMarkAhead(view, nowMs) && view.creditExhaustedAt === null;
}

/**
 * @description Whether the account can take a cold wake of a conversation of `model` now: it is usable ({@link checkIsAccountUsable}),
 * no weekly window the model drains is used up (a limit in all but the mark) and its five-hour window is below the launch ceiling
 * (`claudeLaunchSessionCeilingPercent`, 90 %) — the figures as of `nowMs`, a window whose reset passed read as empty. An account with no
 * figures read yet takes it. Decides the admission and whether a WARM wake goes at once without a slot.
 */
export function checkCanAccountTakeWake(view: ClaudeProfileUsageView, model: string | null, nowMs: number): boolean {
  return checkCanAccountTakeKeptWake(view, model, nowMs) && !checkIsClaudeSessionPastLaunchCeiling(getRelevantBucketsAsOf(view, model, nowMs), nowMs);
}

/**
 * @description Whether the account can take the cold wake of a conversation that KEEPS it (the operator pinned it there, or its automatic
 * switch is OFF): {@link checkCanAccountTakeWake} without the five-hour ceiling — the toggle means «stay on this account», so a window at
 * 90 % does not hold it back; a weekly window the model drains at 100 % still does (a limit in all but the mark: the wake would only hit it).
 */
export function checkCanAccountTakeKeptWake(view: ClaudeProfileUsageView, model: string | null, nowMs: number): boolean {
  return checkIsAccountUsable(view, nowMs) && getRelevantBucketsAsOf(view, model, nowMs).every((bucket) => bucket.kind === 'session' || bucket.percent < 100);
}

/** The windows `model` drains on the account, read as of `nowMs` (a window whose reset passed is empty). */
function getRelevantBucketsAsOf(view: ClaudeProfileUsageView, model: string | null, nowMs: number): ClaudeUsageBucket[] {
  return getRelevantClaudeUsageKinds(model)
    .map((kind) => getClaudeUsageBucket(view.usage, kind))
    .filter((bucket): bucket is ClaudeUsageBucket => bucket !== null)
    .map((bucket) => getClaudeUsageBucketAsOf(bucket, nowMs));
}

/**
 * @description The source a wake admitted on another account than the conversation's own is recorded with: `signIn` when the own
 * account is signed out or refused, `limit` when it is limited or out of credits, else `spread` (it could run there, but its slot or
 * its five-hour room was taken). Each is the bot's: none pins.
 */
export function getWakeMoveSource(ownView: WakeAccountView, nowMs: number): Exclude<ClaudeProfileOverrideSource, 'operator'> {
  if (getClaudeProfileUsability(ownView) !== 'usable') return 'signIn';
  return checkIsAccountUsable(ownView, nowMs) ? 'spread' : 'limit';
}

/** @description Whether the conversation is pinned to its own account: the operator picked it, and it is usable (a pin on an account that cannot run moves like a sign-in move). */
export function checkIsWakePinned(source: ClaudeProfileOverrideSource | null, isOwnUsable: boolean): boolean {
  return source === 'operator' && isOwnUsable;
}

/**
 * @description Whether a waiting wake may move off its own account at all: its automatic switch is ON, or its own account is signed out or
 * refused — that move ignores the switch, as the sign-in move does. With the switch OFF a conversation otherwise keeps its own account
 * (the operator picks), waiting for it.
 */
export function checkIsWakeMoveAllowed(isAutoSwitchOn: boolean, ownView: WakeAccountView): boolean {
  return isAutoSwitchOn || getClaudeProfileUsability(ownView) !== 'usable';
}

/**
 * @name WakeCandidateInput
 * @description What decides where ONE waiting wake may be admitted: the account it would resume on (`ownAccount` — its own, or the
 * rung a limit wait was aimed at), whether the operator pinned it there, whether it may move at all (`isMoveAllowed`: its auto-switch is
 * ON, or its own account is signed out or refused: {@link checkIsWakeMoveAllowed}), the order of the other
 * accounts (`moveOrder`: the `/limits` list's Claude accounts, else the launch rank) and the two account tests: `canTakeKeptWake`
 * ({@link checkCanAccountTakeKeptWake}) for an account the conversation keeps, `canTakeWake` ({@link checkCanAccountTakeWake}) for any other.
 */
export interface WakeCandidateInput {
  ownAccount: string;
  isOwnPinned: boolean;
  isMoveAllowed: boolean;
  moveOrder: readonly string[];
  canTakeKeptWake: (account: string) => boolean;
  canTakeWake: (account: string) => boolean;
}

/**
 * @description The accounts a waiting wake may be admitted on, best first. A conversation that keeps its own account — the operator
 * pinned it there, or its automatic switch is OFF on an account it can still sign in to — is admitted only there, as soon as that
 * account can take a kept wake (usable, no weekly window used up): the five-hour ceiling does not hold it back, the toggle means «stay on
 * this account»; its spacing still applies. Any other: its own while that can take the wake, then every other account of `moveOrder` that
 * can. Empty: it waits.
 */
export function getWakeCandidateAccounts(input: WakeCandidateInput): string[] {
  if (input.isOwnPinned || !input.isMoveAllowed) return input.canTakeKeptWake(input.ownAccount) ? [input.ownAccount] : [];
  const own = input.canTakeWake(input.ownAccount) ? [input.ownAccount] : [];
  const others = input.moveOrder.filter((account, index) => account !== input.ownAccount && input.moveOrder.indexOf(account) === index && input.canTakeWake(account));
  return [...own, ...others];
}

/**
 * @name WaitingWake
 * @description One conversation's cold wake in the queue, as a pass reads it: the serialized key, when it was held (`heldSinceMs`: the
 * moment its limit wait fell due, its account wait began, or the bot's wake came), its priority rank (`trackers/priority.ts`: negative
 * = higher; `0` for a topic) and the accounts it may go to ({@link getWakeCandidateAccounts}).
 */
export interface WaitingWake {
  key: string;
  heldSinceMs: number;
  rank: number;
  candidates: readonly string[];
}

/**
 * @name WakeAdmissionPlan
 * @description What one admission pass decides: the wakes that go now and on which account, the ones left waiting with how many wait
 * ahead of each (the topic's waiting line), and when an account's spacing ends that a waiting wake could use (`null`: none).
 */
export interface WakeAdmissionPlan {
  admissions: Array<{ key: string; account: string }>;
  waiting: Array<{ key: string; aheadCount: number }>;
  nextSpacingEndMs: number | null;
}

/** @description The queue's order: the higher priority first (the lower rank), then the oldest, then the key (a stable order). */
export function compareWaitingWakes(left: WaitingWake, right: WaitingWake): number {
  return left.rank - right.rank || left.heldSinceMs - right.heldSinceMs || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
}

/**
 * @description One admission pass: in the queue's order ({@link compareWaitingWakes}), each wake goes on the first of its candidate
 * accounts that admitted no cold wake within `spacingMs` — this pass's admissions count —, so every account admits at most one wake per
 * spacing and several accounts admit in parallel; a wake none of whose accounts is free waits, and never holds back a later wake
 * another account can take.
 */
export function planWakeAdmission(input: {
  wakes: readonly WaitingWake[];
  lastAdmittedAtMs: ReadonlyMap<string, number>;
  nowMs: number;
  spacingMs: number;
}): WakeAdmissionPlan {
  const spacingEndMs = new Map<string, number>();
  for (const [account, admittedAtMs] of input.lastAdmittedAtMs) {
    if (input.nowMs - admittedAtMs < input.spacingMs) spacingEndMs.set(account, admittedAtMs + input.spacingMs);
  }
  const admissions: WakeAdmissionPlan['admissions'] = [];
  const waiting: WaitingWake[] = [];
  for (const wake of [...input.wakes].sort(compareWaitingWakes)) {
    const account = wake.candidates.find((candidate) => !spacingEndMs.has(candidate));
    if (account === undefined) {
      waiting.push(wake);
      continue;
    }
    admissions.push({ key: wake.key, account });
    spacingEndMs.set(account, input.nowMs + input.spacingMs);
  }
  const usefulEnds = waiting.flatMap((wake) => wake.candidates.flatMap((candidate) => {
    const endMs = spacingEndMs.get(candidate);
    return endMs === undefined ? [] : [endMs];
  }));
  return {
    admissions,
    waiting: waiting.map((wake, aheadCount) => ({ key: wake.key, aheadCount })),
    nextSpacingEndMs: usefulEnds.length === 0 ? null : Math.min(...usefulEnds),
  };
}
