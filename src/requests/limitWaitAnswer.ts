import type { SessionKey } from '../sessionKey';
import { getAnswerSink, type AnswerSinks } from '../platform/answerSink';
import type { RequestLedger } from './requestLedger';
import type { OpenRequestState } from './types';
import type { RequestWakeUpEngine } from './wakeUpEngine';

/**
 * @description The bot's own answer to an open request when a usage/session
 * limit stops the agent (request/answer core S5): the requester learns the
 * answer is delayed and until when, instead of hearing nothing for hours.
 *
 * It is a `progress` answer delivered straight through the platform's sink —
 * deliberately NOT through `answer_request`: the agent did not send it, so it
 * does not count as the agent's progress note and starts no 15-minute follow-up.
 *
 * Deduplicated per REQUEST and per wait: every request open during a limit wait
 * hears about it once — the one open when the limit hit, and one opened later in
 * the same wait (a scheduled run, a tracker event: they do not cancel the wait).
 */

/**
 * @name UsageLimitWait
 * @description How the limit wait ends: after the provider's reset time, at the
 * bot's next attempt (the reset time is unknown), or not by itself at all
 * (`/auto_continue_limits` is off). `fireAt` is when the bot resumes.
 */
export type UsageLimitWait =
  | { kind: 'afterReset'; resetAt: number; fireAt: number }
  | { kind: 'nextAttempt'; fireAt: number }
  | { kind: 'autoResumeOff' };

/** The {@link RequestAnswerDelivery.repeatKey} of a limit wait's notice. */
export const usageLimitWaitRepeatKey = 'usageLimitWait';

/**
 * @description Identifies one limit wait across its repeated errors: an armed
 * wait by its resume instant (every arming gets a new one), the auto-resume-off
 * wait by its kind (it has no instant, and it ends only with the request).
 */
export function getUsageLimitWaitIdentity(wait: UsageLimitWait): string {
  return wait.kind === 'autoResumeOff' ? wait.kind : `resumeAt:${wait.fireAt}`;
}

/**
 * @name ArmedLimitWait
 * @description The topic's armed usage-limit resume, as the bot's retry manager
 * holds it. `wait` is absent for a resume re-armed from `state.json` at boot
 * (which keeps only the instant).
 */
export interface ArmedLimitWait {
  fireAt: number;
  wait?: UsageLimitWait;
}

/**
 * @name LimitEpisodeState
 * @description The topic's usage-limit situation when a request is opened.
 */
export interface LimitEpisodeState {
  armedLimitWait: ArmedLimitWait | null;
  /** A limit hit with auto-resume off, and the operator has not written since. */
  isAutoResumeOffNoticed: boolean;
  isAutoResumeOn: boolean;
}

/**
 * @description The limit wait a request opened right now falls into, or `null`
 * when the topic is not waiting out a limit. An operator message cancels the
 * wait BEFORE its request is opened, so only a request that does not cancel it
 * (a scheduled run, a tracker event) ever lands here. The create hook asks through
 * `LimitWaitDecisions.getWaitForNewRequest` (`limitWaitDecisions.ts`), which holds the wait back until the limit's switch decision is
 * made: until then the armed wait may be about to be cancelled by a move.
 */
export function getLimitWaitForNewRequest(episode: LimitEpisodeState): UsageLimitWait | null {
  if (episode.armedLimitWait) {
    return episode.armedLimitWait.wait ?? { kind: 'nextAttempt', fireAt: episode.armedLimitWait.fireAt };
  }
  // Turning auto-resume back on ends the "I continue when you write" promise.
  if (episode.isAutoResumeOffNoticed && !episode.isAutoResumeOn) return { kind: 'autoResumeOff' };
  return null;
}

/**
 * @description Whether `wait`, which a limit decision is about to tell, still stands: the conversation is in that very wait now. It does
 * not when the decision's own move cancelled it and then failed, or when it was cancelled meanwhile (the operator wrote, `/quit`, `/new`,
 * the agent's process went away) or replaced by a later limit's: a decision that told it would announce a wait that never comes.
 */
export function checkIsLimitWaitStanding(wait: UsageLimitWait, episode: LimitEpisodeState): boolean {
  const current = getLimitWaitForNewRequest(episode);
  return current !== null && getUsageLimitWaitIdentity(current) === getUsageLimitWaitIdentity(wait);
}

/**
 * @name BotNotice
 * @description One of the bot's own answers to the open requests: `body` once per `identity`; `isWakeStopped` (nothing continues the
 * work by itself); `repeatKey` (a sink that edits says it anew in place); `onDelivered` gets the messages each delivered answer became.
 */
interface BotNotice {
  identity: string;
  body: string;
  isWakeStopped: boolean;
  repeatKey?: string;
  onDelivered?: (messageIds: readonly number[]) => void;
}

export interface LimitWaitAnswerDeps {
  ledger: Pick<RequestLedger, 'listOpenRequestsOf' | 'updateOpenRequest'>;
  engine: Pick<RequestWakeUpEngine, 'stopWakingForLimitWait'>;
  answerSinks: AnswerSinks;
}

/**
 * @name LimitWaitAnswerOutcome
 * @description `notAnswered` (no open request, or the delivery failed) leaves the
 * caller's plain limit notice to say it; after `answered` or `alreadyAnswered`
 * the notice would say the same thing twice.
 */
export type LimitWaitAnswerOutcome = 'answered' | 'alreadyAnswered' | 'notAnswered';

/**
 * @description Tell every open request of the conversation (one per requester at
 * most) about a limit wait, once per request and wait. With auto-resume off
 * nothing will continue the work, so the requests also stop being woken
 * (liftable: a later wait that ends with a resume lifts it). `answered` when at
 * least one request was answered now; `alreadyAnswered` when every one had been.
 */
export async function answerOpenRequestForLimitWait(
  deps: LimitWaitAnswerDeps,
  key: SessionKey,
  wait: UsageLimitWait,
  body: string,
  onDelivered?: (messageIds: readonly number[]) => void,
): Promise<LimitWaitAnswerOutcome> {
  return answerOpenRequestsWithBotNotice(deps, key, {
    identity: getUsageLimitWaitIdentity(wait),
    body,
    isWakeStopped: wait.kind === 'autoResumeOff',
    // A later wait of the same request (the next attempt, the next limit) says the same thing anew: a sink that edits does.
    repeatKey: usageLimitWaitRepeatKey,
    ...(onDelivered === undefined ? {} : { onDelivered }),
  });
}

/**
 * @description The same answer for any stop of the agent the bot itself tells the requests about (a limit wait above; the AI's Claude
 * account refused — moved to another account, or waiting for one, `bot.ts` `handleClaudeAuthRefusal`): every open request of the
 * conversation hears `body` once per `identity` (kept in `limitWaitAnsweredFor`, cleared when the work goes on), as the bot's own
 * `progress` answer. `isWakeStopped`: nothing will continue the work by itself, so the requests also stop being woken.
 */
export async function answerOpenRequestsWithBotNotice(
  deps: LimitWaitAnswerDeps,
  key: SessionKey,
  notice: BotNotice,
): Promise<LimitWaitAnswerOutcome> {
  const outcomes: LimitWaitAnswerOutcome[] = [];
  for (const request of deps.ledger.listOpenRequestsOf(key)) {
    outcomes.push(await answerOneRequestWithBotNotice(deps, key, request, notice));
  }
  if (outcomes.includes('answered')) return 'answered';
  return outcomes.includes('alreadyAnswered') ? 'alreadyAnswered' : 'notAnswered';
}

async function answerOneRequestWithBotNotice(
  deps: LimitWaitAnswerDeps,
  key: SessionKey,
  request: OpenRequestState,
  notice: BotNotice,
): Promise<LimitWaitAnswerOutcome> {
  const { identity, body } = notice;
  // The common repeat (another frame of the same error) costs no state write.
  if (request.limitWaitAnsweredFor === identity) return 'alreadyAnswered';
  // Claimed under the ledger lock: a repeated error and a request opened at the same moment must not answer twice.
  let isClaimed = false;
  const claimed = await deps.ledger.updateOpenRequest(request.id, (current) => {
    isClaimed = current.limitWaitAnsweredFor !== identity;
    return isClaimed ? { limitWaitAnsweredFor: identity } : {};
  });
  if (!claimed) return 'notAnswered';
  if (!isClaimed) return 'alreadyAnswered';
  if (notice.isWakeStopped) await deps.engine.stopWakingForLimitWait(key);

  const lookup = getAnswerSink(deps.answerSinks, key);
  const result = lookup.ok
    ? await lookup.sink.deliverAnswer(key, {
      requestId: request.id,
      kind: 'progress',
      body,
      origin: request.origin,
      isRequestOpen: true,
      // The bot's own words: a sink keeps whatever the agent's real answer is still owed (`RequestAnswerDelivery.isBotNotice`).
      isBotNotice: true,
      ...(notice.repeatKey === undefined ? {} : { repeatKey: notice.repeatKey }),
    })
    : lookup;
  if (!result.ok) {
    console.warn(`[requests] limit answer for ${request.id} not delivered: ${result.error}`);
    // Unclaimed, so the next error of this wait tries again.
    await deps.ledger.updateOpenRequest(request.id, (current) =>
      current.limitWaitAnsweredFor === identity ? { limitWaitAnsweredFor: undefined } : {},
    );
    return 'notAnswered';
  }
  if (result.warning) console.warn(`[requests] limit answer for ${request.id} delivered partly: ${result.warning}`);
  if (result.messageIds !== undefined) notice.onDelivered?.(result.messageIds);
  return 'answered';
}
