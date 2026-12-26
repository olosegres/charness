import { KeyedInFlight } from '../utils/keyedInFlight';
import { getLimitWaitForNewRequest, getUsageLimitWaitIdentity, type LimitEpisodeState, type UsageLimitWait } from './limitWaitAnswer';

/**
 * @description The usage-limit waits whose fate is still being DECIDED. A limit arms its wait at the error, but the decision that
 * follows (`announceUsageLimitOrSwitch`: read the usage, maybe move the conversation to another account, which re-spawns the agent
 * for seconds) may cancel it at once, so until the decision is made the wait is no fact a requester may be told. A request opened in
 * that time is therefore not told by the ledger's create hook ({@link getWaitForNewRequest}); the decision tells every request open
 * when it ends, that one included, and only if the wait stands ({@link checkIsLimitWaitStanding}).
 *
 * A mark belongs to ONE wait of one conversation, not to the conversation: a decision still finishing a move that already cancelled its
 * wait must not silence the wait a LATER limit left, which no other decision is left to tell (two limits in a row).
 * - An armed wait is told apart by its resume instant (`getUsageLimitWaitIdentity`): the decision of an earlier arming never marks a later one.
 * - The auto-resume-off wait has no instant — every one of a conversation has the same identity — so the decision's own `episodeId` tells
 *   them apart, and the NEWEST decision of the conversation stands for the wait: while it runs the hook is quiet, and once it ended an
 *   older decision still running (a move finishing) does not keep the hook quiet.
 */
/**
 * The longest a limit's retry kick waits for the conversation's switch decision ({@link LimitWaitDecisions.whenDecided}): a decision reads
 * the usage and may move the conversation, re-spawning its agent — seconds, a minute on a loaded box; one that never ends must not hold
 * the resume for ever.
 */
export const limitDecisionWaitCapMs = 2 * 60 * 1000;

export class LimitWaitDecisions {
  private readonly underDecision = new KeyedInFlight();
  /** The conversations with a decision under way, whichever wait it is about ({@link whenDecided}). */
  private readonly decidingConversations = new KeyedInFlight();
  /** The episode of each conversation's newest auto-resume-off decision, until that decision ended ({@link begin}). */
  private readonly newestOffEpisodes = new Map<string, number>();

  /**
   * `wait` of `conversationKey` is under decision from now on, in the episode `episodeId` (the id the decision runs under: of a wait-off
   * decision it is what tells it from the others of the conversation; an armed wait carries its own identity). Call the result once the
   * decision is made; it ends once, however often it is called.
   */
  begin(conversationKey: string, wait: UsageLimitWait, episodeId: number): () => void {
    const endWait = this.beginWait(conversationKey, wait, episodeId);
    const endConversation = this.decidingConversations.begin(conversationKey);
    return () => {
      endWait();
      endConversation();
    };
  }

  private beginWait(conversationKey: string, wait: UsageLimitWait, episodeId: number): () => void {
    if (wait.kind !== 'autoResumeOff') return this.underDecision.begin(buildArmedDecisionKey(conversationKey, wait));
    this.newestOffEpisodes.set(conversationKey, episodeId);
    return this.underDecision.begin(buildOffDecisionKey(conversationKey, episodeId), () => {
      // Only the newest decision's end clears the entry: an older one that ended later must not erase the newer one's.
      if (this.newestOffEpisodes.get(conversationKey) === episodeId) this.newestOffEpisodes.delete(conversationKey);
    });
  }

  /**
   * The wait the create hook tells a request opened now: the one the conversation is in ({@link getLimitWaitForNewRequest}), unless its
   * decision is still under way, which tells the request itself — `null` for both "nothing to tell" and "not yet".
   */
  getWaitForNewRequest(conversationKey: string, episode: LimitEpisodeState): UsageLimitWait | null {
    const wait = getLimitWaitForNewRequest(episode);
    return wait !== null && !this.checkIsUnderDecision(conversationKey, wait) ? wait : null;
  }

  /**
   * Resolves once no decision of `conversationKey` is under way — at once when none is —, or after `capMs` at the latest (a decision that
   * never ends must not hold the resume for ever). A retry kick waits for it: a resume that ran while the decision still read the usage or
   * moved the conversation would end the wait before the decision could tell it, and race the move. ANY decision counts, not only the one
   * about the wait that fired: General's account picked meanwhile re-aims the wait, a new one by its instant, and fires it at once, while
   * the decision about the old one is still to find that account and to tell the topic which one hit the limit.
   */
  async whenDecided(conversationKey: string, capMs: number): Promise<'decided' | 'capped'> {
    const outcome = await this.decidingConversations.whenCleared(conversationKey, capMs);
    return outcome === 'cleared' ? 'decided' : 'capped';
  }

  private checkIsUnderDecision(conversationKey: string, wait: UsageLimitWait): boolean {
    if (wait.kind !== 'autoResumeOff') return this.underDecision.has(buildArmedDecisionKey(conversationKey, wait));
    const newestEpisodeId = this.newestOffEpisodes.get(conversationKey);
    return newestEpisodeId !== undefined && this.underDecision.has(buildOffDecisionKey(conversationKey, newestEpisodeId));
  }
}

/** The mark of one armed wait of one conversation: no key contains a newline. */
function buildArmedDecisionKey(conversationKey: string, wait: UsageLimitWait): string {
  return `${conversationKey}\n${getUsageLimitWaitIdentity(wait)}`;
}

/** The mark of one auto-resume-off decision of one conversation. */
function buildOffDecisionKey(conversationKey: string, episodeId: number): string {
  return `${conversationKey}\n${getUsageLimitWaitIdentity({ kind: 'autoResumeOff' })}\n${episodeId}`;
}
