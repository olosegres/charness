import {
  checkIsClaudeAccountFull,
  checkIsClaudeSessionPastLaunchCeiling,
  claudeWarmPlaceWaitMs,
  getClaudeUsageBucket,
  getClaudeUsageBucketAsOf,
  getRelevantClaudeUsageKinds,
  rankClaudeAccountsByPlaces,
  sortClaudeProfilesByLaunchOrder,
  sortClaudeProfilesByLaunchRank,
  type ClaudeLaunchChainScope,
  type ClaudeLaunchPlaces,
  type ClaudeProfileUsageView,
  type ClaudeUsageBucket,
} from '../utils/claudeUsage';
import { getClaudeProfileUsability } from '../utils/claudeAuthRefusal';
import { checkIsLastModelCallWarm } from '../utils/compactOnIdle';
import type { ClaudeAccountWaitRule } from '../state';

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

/** How long an account on which no agent started is left out of the end of a wait for an account: a round of the accounts comes every few minutes. */
export const failedStartHoldMs = 60 * 60_000;

/** @description Whether the wait leaves `account` out at `nowMs`: no agent started there a moment ago. */
export function checkIsStartHeld(wait: ClaudeAccountWaitRule | undefined, account: string, nowMs: number): boolean {
  const failedAtMs = wait?.failedStarts?.[account];
  return failedAtMs !== undefined && nowMs - failedAtMs < failedStartHoldMs;
}

/**
 * @description The account a wake of a conversation counts as its own: the one it resolves to (`resolved`), but while it waits for an
 * account and none started there, the one its work stopped on.
 */
export function getWakeOwnAccount(resolved: string, wait: ClaudeAccountWaitRule | undefined, nowMs: number): string {
  return wait?.stoppedOn !== undefined && checkIsStartHeld(wait, resolved, nowMs) ? wait.stoppedOn : resolved;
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
 * @description The order of the accounts a waiting wake or a person's start may move to ({@link WakeCandidateInput.moveOrder}). Without
 * places (no per-account cap): the `/limits` list's enabled Claude accounts in the list's own order, or — no Claude rung in the list — the
 * launch rank of the subscription accounts. With places (S3): the launch rule's order the workers get too (`sortClaudeProfilesByLaunchOrder`:
 * the list's API-billed accounts first, then the soonest weekly reset, then the most five-hour room) over the same accounts, so places in use
 * rank first, the own account wins a tie, and this order breaks the rest ({@link getWakeCandidateAccounts}). Either way an API account
 * whose credit ran out by the operator's own expiry day (`expiredApiNames`, `listExpiredApiProfileNames`) is left out, as the launch order
 * leaves it out: a conversation moved there would only meet «Credit balance is too low». `isFreeOnly` ({@link ClaudeAccountWaitRule})
 * leaves out every account paid per request.
 */
export function getWakeMoveOrder(input: {
  views: readonly ClaudeProfileUsageView[];
  model: string | null;
  nowMs: number;
  chainScope: ClaudeLaunchChainScope | null;
  hasPlaces: boolean;
  expiredApiNames?: ReadonlySet<string>;
  isFreeOnly?: boolean;
}): string[] {
  const { model, nowMs, chainScope } = input;
  const leftOutNames = new Set(input.expiredApiNames);
  for (const { name, billing } of input.views) if (input.isFreeOnly === true && billing === 'api') leftOutNames.add(name);
  const views = input.views.filter((view) => !leftOutNames.has(view.name));
  if (chainScope === null) return sortClaudeProfilesByLaunchRank(views.filter((view) => view.billing !== 'api'), model, nowMs).map((view) => view.name);
  if (!input.hasPlaces) return [...chainScope.enabledNames].filter((name) => !leftOutNames.has(name));
  return sortClaudeProfilesByLaunchOrder(views.filter((view) => chainScope.enabledNames.has(view.name)), chainScope, model, nowMs).map((view) => view.name);
}

/**
 * @name WakeCandidateInput
 * @description What decides where ONE waiting wake may be admitted: the account it would resume on (`ownAccount` — its own, or the
 * rung a limit wait was aimed at), whether the operator pinned it there, whether it may move at all (`isMoveAllowed`: its auto-switch is
 * ON, or its own account is signed out or refused: {@link checkIsWakeMoveAllowed}), the order of the other
 * accounts (`moveOrder`: {@link getWakeMoveOrder}) and the two account tests: `canTakeKeptWake`
 * ({@link checkCanAccountTakeKeptWake}) for an account the conversation keeps, `canTakeWake` ({@link checkCanAccountTakeWake}) for any other.
 */
export interface WakeCandidateInput {
  ownAccount: string;
  isOwnPinned: boolean;
  isMoveAllowed: boolean;
  moveOrder: readonly string[];
  canTakeKeptWake: (account: string) => boolean;
  canTakeWake: (account: string) => boolean;
  /** S3: the places in use per account with the cap (the pass's reading); absent / `null` = no per-account cap (no place rule at all). */
  places?: ClaudeLaunchPlaces | null;
  /** S3: the wake is WARM and has waited less than `claudeWarmPlaceWaitMs`: with its own account full it waits for a place there. */
  isWarmOwnWaiting?: boolean;
}

/** @description Whether a WARM wake that joined the queue at `enqueuedAtMs` still waits for a place on its own account (the plan's one warm wait). */
export function checkIsWarmOwnPlaceWaitOn(enqueuedAtMs: number, nowMs: number): boolean {
  return nowMs - enqueuedAtMs < claudeWarmPlaceWaitMs;
}

/**
 * @description The accounts a waiting wake may be admitted on, best first. A conversation that keeps its own account — the operator
 * pinned it there, or its automatic switch is OFF on an account it can still sign in to — is admitted only there, as soon as that
 * account can take a kept wake (usable, no weekly window used up): the five-hour ceiling does not hold it back, the toggle means «stay on
 * this account»; its spacing still applies. Any other: its own while that can take the wake, then every other account of `moveOrder` that
 * can. Empty: it waits. With places (S3): an account with no free place is left out, the rest go fewest places in use first (the own
 * account wins a tie); a WARM wake whose own account is full waits for a place there ({@link checkIsWarmOwnPlaceWaitOn}); a pinned
 * conversation runs on its own account over the cap; one whose switch is OFF waits for a place on its own.
 */
export function getWakeCandidateAccounts(input: WakeCandidateInput): string[] {
  const places = input.places ?? null;
  const isOwnFull = checkIsClaudeAccountFull(places, input.ownAccount);
  // The operator's pick runs there even over the cap, as a person's message does.
  if (input.isOwnPinned) return input.canTakeKeptWake(input.ownAccount) ? [input.ownAccount] : [];
  if (!input.isMoveAllowed) return input.canTakeKeptWake(input.ownAccount) && !isOwnFull ? [input.ownAccount] : [];
  const canOwnTake = input.canTakeWake(input.ownAccount);
  if (canOwnTake && isOwnFull && input.isWarmOwnWaiting === true) return [];
  const others = input.moveOrder.filter((account, index) => account !== input.ownAccount && input.moveOrder.indexOf(account) === index && input.canTakeWake(account));
  const candidates = [...(canOwnTake ? [input.ownAccount] : []), ...others];
  // THE rank by places the workers' pick uses too: full accounts dropped, fewest places in use, the own account on a tie, then the move order.
  return rankClaudeAccountsByPlaces(candidates.map((name) => ({ name })), places === null ? null : { ...places, ownProfile: input.ownAccount }).map(({ name }) => name);
}

/**
 * @description Whether the conversation a `/resume` pick starts is live and warm, for {@link getPersonStartAccount}. The topic's OWN
 * conversation (`pickedSessionId` = `ownSessionId`) is judged as today: live → no choice at all (its re-spawn keeps its account), warm →
 * it keeps its own account while that has a free place. ANOTHER conversation is never live; it is warm off its own transcript's last model
 * call (`pickedLastCallAtMs`, `null` = none read) — never off the left conversation's tracking, which says nothing of the picked one's cache.
 */
export function getPickedConversationState(input: {
  pickedSessionId: string;
  ownSessionId: string | null;
  isOwnLive: boolean;
  isOwnWarm: boolean;
  pickedLastCallAtMs: number | null;
  nowMs: number;
}): { isLive: boolean; isWarm: boolean } {
  if (input.pickedSessionId === input.ownSessionId) return { isLive: input.isOwnLive, isWarm: input.isOwnWarm };
  return { isLive: false, isWarm: input.pickedLastCallAtMs !== null && checkIsLastModelCallWarm(input.pickedLastCallAtMs, input.nowMs) };
}

/**
 * @name PersonStartInput
 * @description What decides the account a PERSON's start or cold wake runs on (S3, with a per-account cap set): whether the conversation
 * is live (never moved), pinned by the operator to a usable account (runs there, even over the cap), warm (its last model call < 55 min
 * ago) with its own account able to take it and a free place there, and the accounts it may go to, best first ({@link getWakeCandidateAccounts}
 * with places: fewest places, own account on a tie, then {@link getWakeMoveOrder}).
 */
export interface PersonStartInput {
  ownAccount: string;
  isLive: boolean;
  isPinned: boolean;
  isWarm: boolean;
  canOwnTakeWake: boolean;
  isOwnFull: boolean;
  candidates: readonly string[];
}

/**
 * @description The account a person's start runs on, never waiting: `null` for a live conversation (no choice: its next turn runs where it
 * runs); its own when the operator pinned it there, or when it is warm and its own account can take it with a free place (its cache is there);
 * else the head of the rank, or — every account full — its own over the cap. A person's message is never queued by the policy.
 */
export function getPersonStartAccount(input: PersonStartInput): string | null {
  if (input.isLive) return null;
  if (input.isPinned) return input.ownAccount;
  if (input.isWarm && input.canOwnTakeWake && !input.isOwnFull) return input.ownAccount;
  return input.candidates[0] ?? input.ownAccount;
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
