import { keyFromString, keyToString, type SessionKey } from './sessionKey';
import { checkIsTelegramKey } from './connectors/telegram/sessionKeyCodec';
import { maxTimeoutMs } from './scheduler/engine';
import type { UsageLimitWait } from './requests/limitWaitAnswer';
import type { BufferedPromptSettled } from './startupPromptBuffer';
import type { PromptDelivery } from './utils/promptDelivery';
import type { AgentApiErrorClass, ApiRetryState } from './types';
import { resetBufferMs, type RetryAttemptsByKind } from './apiErrorRetry';
import { normaliseFallbackChain, type FallbackChainEntry } from './utils/fallbackChain';
import { checkIsLimitSwitchPossible, type LimitWaitTarget } from './utils/limitSwitchPlan';
import type { WakeSlotOutcome } from './accountLoad/wakeQueue';
import { unservedTopicRecheckMs } from './utils/topicIsolation';
import type { TopicMove } from './utils/topicMoves';

/**
 * The retry kick and the boot restore of the API-error auto-retry (plan S4–S6),
 * lifted out of `bot.ts` behind injected ports so the whole lifecycle — arm, fire,
 * restart — runs in a test. `apiErrorRetry.ts` holds the pure decisions and
 * `bot.ts` still arms and cancels a retry; this file owns what happens when its
 * timer fires and when the bot comes back up.
 */

/**
 * Catch-up delay for a retry whose `fireAt` is already in the past at boot.
 * Small (not zero) so the kick is armed via `setTimeout` instead of firing
 * synchronously in the adopt tick — a freshly-adopted Claude pane may still be
 * repainting, and the Enter-verification in `sendInput` covers the residual race.
 */
export const apiRetryCatchUpDelayMs = 5_000;

/**
 * @description One thread's live armed-retry timer + bookkeeping. The persisted
 * twin lives in `state.json` (`ApiRetryState`); this in-memory entry additionally
 * holds the actual `NodeJS.Timeout` (not serialisable) and `firedAt` (set when
 * the timer fires) so `decideRetryAction` can tell a same-episode recurrence
 * (escalate) from a fresh one (reset to attempt 1).
 */
export interface ApiRetryTimerEntry {
  /** The armed timer, or `null` once it has fired (record kept until outcome known). */
  timer: NodeJS.Timeout | null;
  /** 1-based attempt the current/last timer was armed for. */
  attempt: number;
  /**
   * The attempts armed per class in this episode (`decideRetryAction`): the classes can alternate inside one, and each
   * keeps its own count to its own cap. Not persisted: a retry restored at boot knows only its own class's count.
   */
  attemptsByKind: RetryAttemptsByKind;
  /** Error class that armed it. */
  kind: AgentApiErrorClass['kind'];
  /** Epoch ms when the timer fired, or `null` while still pending. */
  firedAt: number | null;
  /** Epoch ms the timer is due (mirrors the persisted `fireAt`). It IDENTIFIES the
   *  episode for the «skip once» button, whose stale keyboard must never cancel a
   *  later one. */
  fireAt: number;
  /** How a usage-limit wait ends, for the limit answer of a request opened during it.
   *  Absent for a record re-armed at boot (`state.json` keeps only the instant). */
  limitWait?: UsageLimitWait;
  /**
   * The chain rung a usage-limit wait ends on (the earliest-resetting one): the kick moves the conversation there first — a topic onto
   * any rung, a tracker issue onto a Claude account only (`checkIsLimitSwitchPossible`).
   */
  resumeOn?: FallbackChainEntry;
  /** The short probe retry of an UNCONFIRMED usage limit: the same error right after it confirms the limit. */
  isLimitProbe?: boolean;
  /**
   * The wait this one took the place of: an account picked for all topics is where the work goes on now, and with no agent there that wait
   * stands again (TGC-149). In memory only: a restart in the moment between keeps the new place alone.
   */
  replaced?: ReplacedLimitWait;
}

/** A usage-limit wait another one took the place of ({@link ApiRetryTimerEntry.replaced}), and the rung whose limit stopped the work. */
export interface ReplacedLimitWait extends Pick<ApiRetryTimerEntry, 'fireAt' | 'limitWait' | 'resumeOn'> {
  from: FallbackChainEntry;
}

/** What the kick needs to know of {@link ensureAgentSession}'s answer. */
export type ApiRetryEnsureOutcome = { ok: true } | { ok: false; reason: string; message: string };

/**
 * What {@link ApiRetryKickDeps.resumeOnRung} did: `moved` the conversation onto the rung (its own prompt delivered, the retry
 * ended); stayed and armed a new wait, `waitingAgain` (a tracker issue whose automatic switch was turned OFF meanwhile —
 * `decideAimedWaitEnd`); or `notMoved` — the plain resume on the conversation's current rung follows.
 */
export type ResumeOnRungOutcome = 'moved' | 'waitingAgain' | 'notMoved';

/** A message the kick posts into a topic (Telegram only — a tracker issue has no topic, R6). */
export type ApiRetryTopicNotice =
  | { kind: 'noSession'; message: string }
  | { kind: 'resuming'; retryKind: AgentApiErrorClass['kind'] };

/** The resume as the topic's other moves know it (`utils/topicMoves.ts` `TopicMove`): a person's pick made meanwhile outranks it. */
export type ApiRetryKickMove = Pick<TopicMove<object>, 'checkIsAlone' | 'checkIsLeading' | 'takeOver' | 'takeBack' | 'end' | 'isPlacePicked' | 'conversationEnd'>;

/**
 * @name ApiRetryKickDeps
 * @description The ports of {@link runApiRetryKick}: `entries` and `kicksInFlight`
 * are the bot's own retry map and in-flight set (the wake-up probe reads the set);
 * everything else acts on the world — the session, the topic, the request ledger.
 */
export interface ApiRetryKickDeps<TMove extends ApiRetryKickMove = ApiRetryKickMove> {
  entries: Map<string, ApiRetryTimerEntry>;
  /** Threads whose timer fired and whose "continue" nudge is not handed over yet. */
  kicksInFlight: Set<string>;
  now: () => number;
  /**
   * Begin the resume as a move of the bot's own, in the tick the wait stops being armed: from there a pick no longer finds a wait to end,
   * and would be written over. `undefined`: a retry that resumes no work a pick would carry on. Absent: no picks to know of.
   */
  beginMove?: (key: SessionKey, retryKind: AgentApiErrorClass['kind']) => TMove | undefined;
  /** A session to nudge: the conversation's own, resumed when it sleeps (R26 for every platform, L-D4). */
  ensureSession: (key: SessionKey) => Promise<ApiRetryEnsureOutcome>;
  postTopicNotice: (key: SessionKey, notice: ApiRetryTopicNotice) => void;
  /** The nudge, or the open request's own prompt the agent never took in (R21). */
  getResumeMessage: (key: SessionKey, retryKind: AgentApiErrorClass['kind']) => { text: string; carriedRequestIds: readonly string[] };
  /** Through the startup buffer when another caller's start is still under way; a `buffered` nudge
   *  tells `onBufferedSettled` how its wait ended. */
  deliverNudge: (key: SessionKey, text: string, onBufferedSettled: BufferedPromptSettled, move: TMove | undefined) => Promise<PromptDelivery>;
  /** `carriedRequestIds`: the requests whose prompts the nudge carries, as named when it was built (`getResumeMessage`). */
  trackContinuation: (key: SessionKey, options: { isCountersReset: boolean; carriedRequestIds: readonly string[] }) => Promise<void>;
  /**
   * Move the conversation onto `rung` and continue its work there (`switchTopicToFallbackEntry`: it delivers its own
   * continue prompt and ends the retry) — {@link ResumeOnRungOutcome}. `moved` and `waitingAgain` end the kick; `notMoved`
   * (already on that account, the switch deferred or failed) leaves the plain resume on the conversation's current rung. A
   * rung whose reset turned out wrong takes the move all the same: its refusal is a new limit, planned afresh. `move`: the resume it is
   * part of.
   */
  resumeOnRung?: (key: SessionKey, rung: FallbackChainEntry, move: TMove | undefined) => Promise<ResumeOnRungOutcome>;
  /**
   * Resolves once the conversation has no switch decision under way ({@link LimitWaitDecisions.whenDecided}): the kick of a usage limit
   * waits for it before it resumes anything. Absent: no decision to wait for.
   */
  waitForLimitDecision?: (key: SessionKey) => Promise<void>;
  /** Resolves once the conversation is not paused (`trackers/taskPause.ts`); absent: no pauses. */
  awaitPauseLifted?: (key: SessionKey) => Promise<void>;
  /**
   * The cold wake of a sleeping conversation waits for its account's slot (`accountLoad/wakeQueue.ts`) — `heldSinceMs` is when the wait
   * fell due (or now, for a wait fired early), `targetAccount` the Claude account a wait aimed at another rung resumes on. Awaited while the
   * wait stays ARMED (prompts and scheduled runs keep being held into it); `admitted` names the account it resumes on, `goNow` needs none
   * (live, or not on a Claude backend), `cancelled` ended the wait. Absent: no queue.
   */
  awaitWakeSlot?: (key: SessionKey, options: { heldSinceMs: number; targetAccount?: string }) => Promise<WakeSlotOutcome>;
  /** Record the move onto the account the queue admitted the wake on, before the session is ensured (nothing when it is the conversation's own). */
  recordAdmittedAccount?: (key: SessionKey, account: string) => Promise<void>;
  /**
   * A topic this instance does not serve now (`utils/topicIsolation.ts`): its due retry stays armed and saved, and `fire` runs the kick
   * again after {@link unservedTopicRecheckMs}, until the topic is served. Absent: every conversation is served.
   */
  unservedTopicHold?: { checkIsServed: (key: SessionKey) => boolean; fire: (key: SessionKey) => void };
  /** Drop the retry's saved twin (`state.json`). */
  clearSavedRetry: (key: SessionKey) => void;
  /** Save when a limit probe ({@link ApiRetryTimerEntry.isLimitProbe}) fired: its saved twin goes, the memory must not. */
  saveFiredLimitProbe: (key: SessionKey, firedAt: number) => void;
}

/** Keep the due retry of a topic this instance does not serve armed, to be looked at again; `false` when the topic is served. */
function holdRetryOfUnservedTopic(deps: Pick<ApiRetryKickDeps, 'unservedTopicHold'>, key: SessionKey, entry: ApiRetryTimerEntry): boolean {
  const hold = deps.unservedTopicHold;
  if (!hold || hold.checkIsServed(key)) return false;
  entry.timer = setTimeout(() => { hold.fire(key); }, unservedTopicRecheckMs);
  entry.timer.unref?.();
  return true;
}

/**
 * @description The retry kick (timer callback): make sure a session is up (after
 * an OpenCode `session.error` it still is, so `ensureSession` is a no-op and the
 * nudge lands in the SAME live session — context intact; a sleeping session is
 * resumed by its id, and only one with nothing to resume is started fresh via the
 * thread's last adapter), hand over a neutral "continue" nudge, then tell the topic we're
 * resuming — once a session has taken the nudge (or will: it waits in the startup buffer). With no session to resume
 * the topic gets the reason instead and nothing is forwarded; a nudge that finds the session gone after a restart's
 * replay wait gets no "resuming" line either.
 *
 * The saved record means ARMED, so once the kick has run its course — the nudge
 * forwarded to the session, no session to nudge, or a delivery that threw — the saved
 * twin goes: left behind, every restart would restore it as armed and fire the kick
 * again (a second "resuming" notice, a second nudge into the topic or the issue's
 * session). A nudge that only waits in the startup buffer behind another caller's
 * session start has NOT run its course: the buffer is in memory, a restart loses it,
 * and a fresh spawn lays the session log out anew, so the boot recovery finds no error
 * to resume from either — the saved record is the only thing that fires it again. It
 * stays until the buffer settles the nudge: `replayed` (handed to the session — a
 * failed forward counts, as a direct delivery that threw does) or `dropped` (the start
 * failed, or the session is not up when the window closes — the same as "no session to
 * nudge": the starter reported the failure, an open request is left to the wake-up
 * engine, and a record kept for a start that failed would only fire the kick again at
 * the next restart).
 *
 * A kick of a SLEEPING Claude conversation first waits for its account's slot in the wake queue (`accountLoad/wakeQueue.ts`, plan
 * `2026-12-14-account-load-and-context-caps` B), in the order of the moment the wait fell due: a reset never wakes a herd. The wait stays
 * ARMED meanwhile — prompts and scheduled runs are still held into it, and a person who writes cancels it (and the queued wake) as
 * before, so nothing resumes here. The account the queue admits is the one it resumes on: a wait aimed at a Claude rung resumes there
 * with the rung's model, a plain one has the move recorded before its ensure. An OpenCode rung needs no slot.
 *
 * A person may pick another account, backend or model from the moment the wait stops being armed ({@link ApiRetryKickDeps.beginMove}):
 * the resume waits for that pick, sends nothing when the pick carries the work on, and goes on from where it left the topic otherwise —
 * also when the agent of the pick did not start (TGC-149).
 *
 * It goes only if `entries` still holds THIS entry: a recurrence armed meanwhile (a
 * newer entry and its own saved record) or a cancel / give-up (entry gone, record
 * already cleared) must not be undone by an older kick. The in-memory entry itself is
 * intentionally KEPT after firing (timer nulled, `firedAt` stamped): a recurrence
 * within the grace window re-arms at attempt+1 — that memory is not persisted, except
 * for a limit probe's, which decides whether its limit is confirmed.
 */
export async function runApiRetryKick<TMove extends ApiRetryKickMove = ApiRetryKickMove>(deps: ApiRetryKickDeps<TMove>, key: SessionKey): Promise<void> {
  const k = keyToString(key);
  const entry = deps.entries.get(k);
  if (!entry) return;
  // A paused tracker conversation (S4b) is woken by nothing but its resume: the kick waits for it, for any rung the wait aims at (a wait
  // aimed at an OpenCode rung skips S2's gate, so the gate's own wait for the pause does not cover it). The wait stays armed meanwhile, so
  // the resume sends nothing itself and this kick's prompt carries the pause note.
  if (deps.awaitPauseLifted) {
    await deps.awaitPauseLifted(key);
    if (deps.entries.get(k) !== entry || entry.timer === null) return;
  }
  if (holdRetryOfUnservedTopic(deps, key, entry)) return;
  // A usage limit whose switch decision still runs (it reads the usage, maybe moves the conversation to another account): the resume
  // waits for it. A wait whose reset is already past fires at once, and a resume that ended the wait first left the decision nothing to
  // announce — the live limit error went untold — and raced its move. The wait stays armed meanwhile, so the decision can tell it; a wait
  // the decision ended (a move, a cancel, a newer limit's record) resumes nothing here.
  // A wait the decision RE-AIMED in place (`retargetArmedLimitWait`: the same entry, a new wait and its own timer) is not this kick's
  // either: its timer resumes it at the new rung's reset.
  if (entry.kind === 'usageLimit' && entry.limitWait && deps.waitForLimitDecision) {
    const firedWait = entry.limitWait;
    await deps.waitForLimitDecision(key);
    if (deps.entries.get(k) !== entry || entry.timer === null) return;
    if (entry.limitWait !== firedWait) {
      console.log(`[apiRetry] ${k}: the switch decision re-aimed the wait that fired — its own timer resumes it`);
      return;
    }
  }
  // The cold wake waits for its account's slot while the wait stays armed; a person who writes meanwhile cancels the wait (and the queued
  // wake with it), and nothing resumes here. A wait aimed at a Claude rung resumes on the account the queue admits, with the rung's model.
  const isTelegram = checkIsTelegramKey(key);
  const aimedAccount = entry.resumeOn?.backend === 'claude' && entry.kind === 'usageLimit' ? entry.resumeOn.profile : undefined;
  let admittedAccount: string | null = null;
  if (deps.awaitWakeSlot && !(entry.resumeOn?.backend === 'opencode' && entry.kind === 'usageLimit')) {
    const waitAtSlot = entry.limitWait;
    // Held since it fell due — or now, for a wait the 30-minute re-check fired ahead of its reset.
    const slot = await deps.awaitWakeSlot(key, { heldSinceMs: Math.min(entry.fireAt, deps.now()), ...(aimedAccount === undefined ? {} : { targetAccount: aimedAccount }) });
    if (deps.entries.get(k) !== entry || entry.timer === null) return;
    // Re-aimed while it waited (a new wait object, its own timer): that timer resumes it, not this kick.
    if (entry.limitWait !== waitAtSlot) {
      console.log(`[apiRetry] ${k}: the wait was re-aimed while its wake waited for a slot — its own timer resumes it`);
      return;
    }
    if (slot.kind === 'admitted') admittedAccount = slot.account;
  }
  // The topic may have been closed during those waits.
  if (holdRetryOfUnservedTopic(deps, key, entry)) return;
  // Claimed in the same tick the retry stops being armed (see `kicksInFlight`).
  deps.kicksInFlight.add(k);
  entry.timer = null;
  entry.firedAt = deps.now();
  const move = deps.beginMove?.(key, entry.kind);
  const checkIsGivingWay = async (): Promise<boolean> => {
    if (move === undefined) return false;
    while (!await move.checkIsLeading()) {
      // The agent of that pick did not start: the work is the resume's again.
      if (move.takeBack()) continue;
      console.log(`[apiRetry] ${k}: ${move.conversationEnd === null ? "a person's pick carries the work on" : 'a command ended the conversation meanwhile'} — nothing is resumed here`);
      return true;
    }
    return false;
  };
  // The same error on the probe's resume confirms the limit — across a restart too (`restoreFiredLimitProbes`).
  if (entry.isLimitProbe) deps.saveFiredLimitProbe(key, entry.firedAt);

  const clearSavedRetryIfLive = (): void => {
    if (deps.entries.get(k) === entry) deps.clearSavedRetry(key);
  };
  let isNudgeBuffered = false;

  try {
    // A wait aimed at another rung (the one whose limit reset first): the conversation moves there before anything else.
    // The switch posts its own plain notice and continue prompt; in a topic the pinned «resuming» notice still follows, so
    // a muted topic hears that the work resumed after the wait, as on the plain path. A tracker issue moves silently
    // (R6), and only onto a Claude account: the answer itself is what its requester waits for.
    if (entry.resumeOn && entry.kind === 'usageLimit' && deps.resumeOnRung && checkIsLimitSwitchPossible(isTelegram, entry.resumeOn)) {
      const rung = entry.resumeOn.backend === 'claude' && admittedAccount !== null ? { ...entry.resumeOn, profile: admittedAccount } : entry.resumeOn;
      const outcome = await deps.resumeOnRung(key, rung, move);
      if (outcome === 'moved' && isTelegram && (move?.conversationEnd ?? null) === null) deps.postTopicNotice(key, { kind: 'resuming', retryKind: entry.kind });
      // Waiting again, a new record replaced this one: nothing resumes now, and the `finally` below leaves that record alone.
      if (outcome !== 'notMoved') return;
    }
    if (await checkIsGivingWay()) return;
    // The plain resume runs on the account the queue admitted it on: the move is recorded before the session is ensured. One a person
    // picked meanwhile stands.
    if (admittedAccount !== null && move?.isPlacePicked !== true) await deps.recordAdmittedAccount?.(key, admittedAccount);
    // R26: the conversation the limit interrupted is the one resumed — the ensure brings a sleeping
    // session back by its id, for a topic as for a tracker issue (a fresh session would not know the work).
    let isPickMadeMeanwhile: boolean;
    do {
      const ensured = await deps.ensureSession(key);
      if (!ensured.ok) {
        // No session to nudge (unbound, no adapter, a start that failed): a forward would hit a dead adapter, and
        // watching a turn that never started would only mislead the wake-ups. The open request, if any, stays
        // open for the wake-up engine (its backstop / retries); what was held stays held for the next session.
        console.warn(`[apiRetry] not resuming ${k}: no session (${ensured.reason}); an open request is left to the wake-up engine`);
        // A topic is told why nothing resumed — it waits for the operator's next message now (R6: not a tracker issue).
        if (isTelegram) deps.postTopicNotice(key, { kind: 'noSession', message: ensured.message });
        return;
      }
      // A pick that carries nothing on may still have stopped the agent: it is brought up again then, which does nothing to one that is up.
      isPickMadeMeanwhile = move !== undefined && !move.checkIsAlone();
      if (await checkIsGivingWay()) return;
    } while (isPickMadeMeanwhile);
    move?.takeOver();
    // The nudge is NOT a request: the open request (if any) continues under it. A
    // request whose prompt never reached the agent — the wait held it (R23) — gets
    // that prompt instead (R21). Prompts held during the wait ride whichever it is.
    const resume = deps.getResumeMessage(key, entry.kind);
    // The continuation is tracked — and a limit's counters reset — only once the nudge reached a session: a nudge a startup window drops
    // starts no turn, and a watch tracked for it would wait for a turn that never comes (review 20 #1).
    const trackContinuation = (): Promise<void> => deps.trackContinuation(key, {
      isCountersReset: entry.kind === 'usageLimit',
      carriedRequestIds: resume.carriedRequestIds,
    });
    const delivery = await deps.deliverNudge(key, resume.text, (outcome) => {
      if (outcome === 'replayed') {
        trackContinuation().catch((e) => console.error(`[apiRetry] tracking the replayed nudge's turn in ${k} failed:`, e instanceof Error ? e.message : e));
      } else {
        console.warn(`[apiRetry] nudge for ${k} dropped: the session did not come up; the retry is spent and an open request is left to the wake-up engine`);
      }
      clearSavedRetryIfLive();
    }, move);
    if (delivery === 'noSession') {
      // The nudge waited for a bot restart's replay and found no session left (the person was told): no turn started to watch,
      // and no "resuming" notice either — it would read as work under way right above the "no session" line.
      console.warn(`[apiRetry] nudge for ${k}: no session was left to take it; the retry is spent and an open request is left to the wake-up engine`);
      return;
    }
    // Announced only once a session took the nudge (or will: it waits in the startup buffer behind a start under way): a pinned
    // "resuming" over a start that failed, or over a session that was gone, would read as work under way. The notices are topic
    // messages (a pin among them): a tracker issue hears about the wait from the request's own answer, and has no topic for the
    // rest (R6). A conversation-tail retry follows its "continuing…" notice within seconds: a second line would only repeat it.
    if (isTelegram && entry.kind !== 'conversationTail') deps.postTopicNotice(key, { kind: 'resuming', retryKind: entry.kind });
    isNudgeBuffered = delivery === 'buffered';
    // A buffered nudge is tracked by its settle, at its replay.
    if (!isNudgeBuffered) await trackContinuation();
  } catch (e) {
    console.error('[apiRetry] kick failed:', e instanceof Error ? e.message : e);
  } finally {
    move?.end();
    deps.kicksInFlight.delete(k);
    // A buffered nudge keeps the record: the buffer's settle callback clears it.
    if (!isNudgeBuffered) clearSavedRetryIfLive();
  }
}

/**
 * @description Re-aim the ARMED usage-limit wait of `key` at the rung that comes back first, in place: the entry's timer moves to that
 * rung's reset (+ the usual buffer) and `fire` runs when it is due; the entry carries the rung (`resumeOn`), so its kick moves the
 * conversation there before the continue nudge, and a NEW wait object, so a kick of the old wait still waiting for the switch decision
 * resumes nothing ({@link runApiRetryKick}). `null` (nothing changed) when the wait the episode `episodeId` armed is gone, fired or
 * replaced meanwhile. The caller saves the record.
 */
export function retargetArmedLimitWait(
  entries: Map<string, ApiRetryTimerEntry>,
  key: SessionKey,
  episodeId: number,
  target: LimitWaitTarget,
  options: { nowMs: number; fire: (key: SessionKey) => void },
): UsageLimitWait | null {
  const entry = entries.get(keyToString(key));
  if (!entry || entry.timer === null || entry.fireAt !== episodeId || entry.kind !== 'usageLimit') return null;
  const fireAt = target.untilMs + resetBufferMs;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => { options.fire(key); }, Math.min(Math.max(fireAt - options.nowMs, 0), maxTimeoutMs));
  entry.timer.unref?.();
  entry.fireAt = fireAt;
  entry.resumeOn = target.entry;
  const wait: UsageLimitWait = { kind: 'afterReset', resetAt: target.untilMs, fireAt };
  entry.limitWait = wait;
  return wait;
}

/**
 * @name ApiRetryRestoreDeps
 * @description The ports of {@link restoreApiRetryTimers}: the bot's retry map,
 * a clock, the served-platform filter and what a due timer does.
 */
export interface ApiRetryRestoreDeps {
  entries: Map<string, ApiRetryTimerEntry>;
  now: () => number;
  isServed: (key: SessionKey) => boolean;
  /** A due timer: run the kick for `key`. */
  fire: (key: SessionKey) => void;
}

/**
 * @description Re-arm persisted API-error retries (S6) so a pending kick —
 * especially a multi-hour usage-limit wait — survives a bot restart. The caller
 * runs it AFTER the sessions are reattached, so each kick lands in a live session.
 *
 * For each record we re-populate `entries` and arm one unref'd timer at
 * `fireAt - now` (clamped to `maxTimeoutMs`). A `fireAt` already in the past fires
 * ONE catch-up after {@link apiRetryCatchUpDelayMs}. The arm notice is NOT re-posted
 * (the user saw it before the restart); the `↻ resuming` notice fires when the
 * timer fires.
 *
 * A retry of a platform this instance does not serve is neither armed nor dropped
 * (Jira plan J3b, R10): its kick would start that conversation's session here,
 * under this instance's environment and tmux server. Returns how many were re-armed.
 */
export function restoreApiRetryTimers(deps: ApiRetryRestoreDeps, records: Readonly<Record<string, ApiRetryState>>): number {
  let restored = 0;
  for (const [keyStr, record] of Object.entries(records)) {
    let key: SessionKey;
    try {
      key = keyFromString(keyStr);
    } catch {
      // Hand-edited / corrupt key (can't come from `keyToString`): skip it,
      // keep booting. Tolerated-and-skipped, like restorePendingQuestions.
      continue;
    }
    if (!deps.isServed(key)) continue;
    const dueInMs = record.fireAt - deps.now();
    const delayMs = dueInMs > 0 ? Math.min(dueInMs, maxTimeoutMs) : apiRetryCatchUpDelayMs;
    const timer = setTimeout(() => {
      deps.fire(key);
    }, delayMs);
    timer.unref?.();
    deps.entries.set(keyStr, {
      timer,
      attempt: record.attempt,
      attemptsByKind: { [record.kind]: record.attempt },
      kind: record.kind,
      firedAt: null,
      fireAt: record.fireAt,
      ...(record.resumeOn ? readResumeOn(record.resumeOn) : {}),
      ...(record.isLimitProbe === true ? { isLimitProbe: true } : {}),
    });
    restored += 1;
  }
  return restored;
}

/**
 * @name FiredLimitProbeRestoreDeps
 * @description The ports of {@link restoreFiredLimitProbes}: the bot's retry map, a clock, the served-platform filter,
 * and how a saved fire time that is no use any more is dropped.
 */
export interface FiredLimitProbeRestoreDeps {
  entries: Map<string, ApiRetryTimerEntry>;
  now: () => number;
  isServed: (key: SessionKey) => boolean;
  dropRecord: (key: SessionKey) => void;
}

/**
 * @description Put back the memory of limit probes that fired shortly before this boot ({@link runApiRetryKick} saves
 * it): an in-memory entry with no timer, as the kick leaves it, so the same error on the probe's resume — read by this
 * bot — confirms the limit instead of being probed again. Only a probe that fired within `graceMs` (the window in which
 * a repeat counts) comes back; an older one, or a malformed one, is dropped. A thread that already has an entry keeps
 * it. Runs BEFORE the sessions reattach: an adopted session replays the error it wrote while the bot was down. Returns
 * how many came back.
 */
export function restoreFiredLimitProbes(deps: FiredLimitProbeRestoreDeps, records: Readonly<Record<string, number>>, graceMs: number): number {
  let restored = 0;
  for (const [keyStr, firedAt] of Object.entries(records)) {
    let key: SessionKey;
    try {
      key = keyFromString(keyStr);
    } catch {
      continue;
    }
    if (!deps.isServed(key)) continue;
    const isRecent = Number.isFinite(firedAt) && firedAt <= deps.now() && deps.now() - firedAt <= graceMs;
    if (!isRecent) {
      deps.dropRecord(key);
      continue;
    }
    if (deps.entries.has(keyStr)) continue;
    deps.entries.set(keyStr, { timer: null, attempt: 1, attemptsByKind: { transient: 1 }, kind: 'transient', firedAt, fireAt: firedAt, isLimitProbe: true });
    restored += 1;
  }
  return restored;
}

/** The persisted rung of a record, validated like a chain entry; a malformed one is dropped (the plain resume applies). */
function readResumeOn(raw: unknown): { resumeOn: FallbackChainEntry } | Record<string, never> {
  const [entry] = normaliseFallbackChain([raw]);
  return entry ? { resumeOn: entry } : {};
}
