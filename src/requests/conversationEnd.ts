/**
 * @description What becomes of the messages no turn has read when a conversation ends, moves to another agent or goes to sleep —
 * read BEFORE the command stops or replaces the process, for `cancelEndingConversationRequests` (`bot.ts`), which tells the person
 * once when one of theirs is lost.
 *
 *   ended        nobody reads them: a person's own is lost
 *   handed over  the bridge carries what waits to the next agent, so none is lost
 *   asleep       the conversation goes on: what waits goes with the next prompt, except the messages of the requests that close,
 *                which are taken back — told as lost, they must not run as well
 *
 * «Reached» is the wake-up engine's word (`readPromptsReachedOrHeld`): taken in, or held by a window whose drop tells its person. A
 * backend that keeps a message no turn has read (the optional members of `AgentAdapter`) is asked about it apart from that: one an
 * interrupt or a limit left waiting holds the topic no longer busy, but the model has not read it either.
 */

import type { SessionKey } from '../sessionKey';
import type { AgentAdapter } from '../types';

export interface ConversationEndReading {
  /** The requests whose prompts are not lost with the conversation. */
  promptsReachedOrHeld: ReadonlySet<string>;
  /** A person's message is lost, whether a request stands for it or not. */
  isMessageLost: boolean;
}

/** The backend of the conversation, as far as it keeps messages no turn has read. */
type MessageKeeper = Pick<AgentAdapter, 'checkHasUnreadMessage' | 'checkIsInputKept' | 'dropUnreadInputs'>;

/** @description The conversation ends for good, or another takes its place. */
export function getEndedConversationReading(key: SessionKey, adapter: MessageKeeper, promptsReachedOrHeld: ReadonlySet<string>): ConversationEndReading {
  return { promptsReachedOrHeld, isMessageLost: adapter.checkHasUnreadMessage?.(key) === true };
}

/** @description A bridge hands the conversation to another agent, or the topic comes back to the very same one: what waits goes along. */
export function getHandedOverConversationReading(
  key: SessionKey,
  adapter: MessageKeeper,
  promptsReachedOrHeld: ReadonlySet<string>,
  openRequestIds: readonly string[],
): ConversationEndReading {
  const carriedIds = openRequestIds.filter((requestId) => adapter.checkIsInputKept?.(key, requestId) === true);
  return { promptsReachedOrHeld: new Set([...promptsReachedOrHeld, ...carriedIds]), isMessageLost: false };
}

/** @description `/sleep`: the open requests close, so their messages no turn has read are taken back from the backend. */
export function takeBackSleepingRequestMessages(
  key: SessionKey,
  adapter: MessageKeeper,
  promptsReachedOrHeld: ReadonlySet<string>,
  openRequestIds: readonly string[],
): ConversationEndReading {
  let isMessageLost = false;
  for (const requestId of openRequestIds) {
    if (adapter.dropUnreadInputs?.(key, requestId) === true) isMessageLost = true;
  }
  return { promptsReachedOrHeld, isMessageLost };
}
