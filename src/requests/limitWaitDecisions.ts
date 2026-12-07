import { KeyedInFlight } from '../utils/keyedInFlight';
import { getLimitWaitForNewRequest, getUsageLimitWaitIdentity, type LimitEpisodeState, type UsageLimitWait } from './limitWaitAnswer';

/**
 * @description The usage-limit waits whose fate is still being DECIDED. A limit arms its wait at the error, but the decision that
 * follows (`announceUsageLimitOrSwitch`: read the usage, maybe move the conversation to another account, which re-spawns the agent
 * for seconds) may cancel it at once, so until the decision is made the wait is no fact a requester may be told. A request opened in
 * that time is therefore not told by the ledger's create hook ({@link getWaitForNewRequest}); the decision tells every request open
 * when it ends, that one included, and only if the wait stands ({@link checkIsLimitWaitStanding}).
 *
 * A mark belongs to ONE wait — the conversation's key and the wait's identity (an armed wait by its resume instant, the auto-resume-off
 * wait by its kind; `getUsageLimitWaitIdentity`) — not to the conversation: a decision still finishing a move that already cancelled its
 * wait must not silence the wait a LATER limit armed, which no other decision is left to tell (two limits in a row).
 */
export class LimitWaitDecisions {
  private readonly underDecision = new KeyedInFlight();

  /** `wait` of `conversationKey` is under decision from now on; call the result once the decision is made. It ends once, however often it is called. */
  begin(conversationKey: string, wait: UsageLimitWait): () => void {
    return this.underDecision.begin(buildDecisionKey(conversationKey, wait));
  }

  /**
   * The wait the create hook tells a request opened now: the one the conversation is in ({@link getLimitWaitForNewRequest}), unless its
   * decision is still under way, which tells the request itself — `null` for both "nothing to tell" and "not yet".
   */
  getWaitForNewRequest(conversationKey: string, episode: LimitEpisodeState): UsageLimitWait | null {
    const wait = getLimitWaitForNewRequest(episode);
    return wait !== null && !this.underDecision.has(buildDecisionKey(conversationKey, wait)) ? wait : null;
  }
}

/** The mark of one wait of one conversation: no key contains a newline. */
function buildDecisionKey(conversationKey: string, wait: UsageLimitWait): string {
  return `${conversationKey}\n${getUsageLimitWaitIdentity(wait)}`;
}
