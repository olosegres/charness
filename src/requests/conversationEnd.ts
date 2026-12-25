/**
 * @description What becomes of the messages no turn has read when a conversation ends, moves to another agent or goes to sleep —
 * read BEFORE the command stops or replaces the process, for `cancelEndingConversationRequests` (`bot.ts`), which tells the person
 * once when one of theirs is lost.
 *
 *   ended        nobody reads them: a person's own is lost
 *   handed over  the bridge carries what waits to the next agent, so none is lost
 *   asleep       the conversation goes on: what waits goes with the next prompt, except the messages of the requests that close,
 *                which are taken back — told as lost, they must not run as well. A backend whose stop keeps nothing for the next
 *                prompt (no `stopSessionForResume`) loses the rest with it: that is taken back and told too
 *   picked over  a pick in `/sessions` takes its place. A backend that keeps what waits over a resume brings it along when the pick is
 *                the very same conversation, and leaves it behind — lost — with another. One that does not loses it with either: it is
 *                taken back, so that none is sent after the person was told, and is lost also when the pick fails
 *   stuck        a blank conversation takes its place and the open requests go on there, except those whose message goes with it:
 *                not read yet, or read by a turn that is not over. A sleeping one that cannot be come back to ends the same way
 *   gone         the backend lost the conversation or another topic took it: it names the messages itself (`messagesLost`)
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
  /** The hand-over is all that is left of a person's message: when it reaches no agent, the message is lost after all. */
  isMessageCarried: boolean;
}

/** The backend of the conversation, as far as it keeps messages no turn has read. */
type MessageKeeper = Pick<AgentAdapter, 'checkHasUnreadMessage' | 'checkIsInputKept' | 'dropUnreadInputs' | 'dropKeptInputs' | 'stopSessionForResume'>;

/** @description The conversation ends for good, or another takes its place. */
export function getEndedConversationReading(key: SessionKey, adapter: MessageKeeper, promptsReachedOrHeld: ReadonlySet<string>): ConversationEndReading {
  return { promptsReachedOrHeld, isMessageLost: adapter.checkHasUnreadMessage?.(key) === true, isMessageCarried: false };
}

/** @description A bridge hands the conversation to another agent, or the topic comes back to the very same one of a backend that keeps what waits: it goes along. */
export function getHandedOverConversationReading(
  key: SessionKey,
  adapter: MessageKeeper,
  promptsReachedOrHeld: ReadonlySet<string>,
  openRequestIds: readonly string[],
): ConversationEndReading {
  const carriedIds = openRequestIds.filter((requestId) => adapter.checkIsInputKept?.(key, requestId) === true);
  return { promptsReachedOrHeld: new Set([...promptsReachedOrHeld, ...carriedIds]), isMessageLost: false, isMessageCarried: adapter.checkHasUnreadMessage?.(key) === true };
}

/** @description `/sleep`: the open requests close, so their messages no turn has read are taken back from the backend — all of them when its stop keeps none. */
export function takeBackSleepingRequestMessages(
  key: SessionKey,
  adapter: MessageKeeper,
  promptsReachedOrHeld: ReadonlySet<string>,
  openRequestIds: readonly string[],
): ConversationEndReading {
  const takenBack = openRequestIds.map((requestId) => adapter.dropUnreadInputs?.(key, requestId));
  if (adapter.stopSessionForResume === undefined) takenBack.push(adapter.dropUnreadInputs?.(key));
  return { promptsReachedOrHeld, isMessageLost: takenBack.some((isFromPerson) => isFromPerson === true), isMessageCarried: false };
}

/** What a person loses with messages taken back from the backend. */
export interface TakenBackMessages {
  /** The open requests their messages were sent for: to be closed, or the wake-up engine would read those as taken in. */
  lostRequestIds: string[];
  isMessageLost: boolean;
}

/** Take back everything `drop` finds: the messages of the open requests one by one, then the rest, which has no request. */
function takeBackMessages(openRequestIds: readonly string[], drop: (fragment?: string) => boolean | undefined): TakenBackMessages {
  const lostRequestIds = openRequestIds.filter((requestId) => drop(requestId) === true);
  const isOtherLost = drop() === true;
  return { lostRequestIds, isMessageLost: isOtherLost || lostRequestIds.length > 0 };
}

/** @description A pick in `/sessions`. `takenBack` is lost whether the pick comes up or not; the rest of the reading holds once it came up. */
export function takeBackPickedOverMessages(
  key: SessionKey,
  adapter: MessageKeeper,
  promptsReachedOrHeld: ReadonlySet<string>,
  openRequestIds: readonly string[],
  isSamePicked: boolean,
): { reading: ConversationEndReading; takenBack: TakenBackMessages } {
  if (adapter.stopSessionForResume === undefined) {
    const takenBack = takeBackMessages(openRequestIds, (fragment) => adapter.dropUnreadInputs?.(key, fragment));
    return { reading: { promptsReachedOrHeld, isMessageLost: takenBack.isMessageLost, isMessageCarried: false }, takenBack };
  }
  const reading = isSamePicked
    ? getHandedOverConversationReading(key, adapter, promptsReachedOrHeld, openRequestIds)
    : getEndedConversationReading(key, adapter, promptsReachedOrHeld);
  return { reading, takenBack: { lostRequestIds: [], isMessageLost: false } };
}

/**
 * @description A conversation gives way to a blank one, which starts with none of its messages (of a stuck one, the message it got stuck
 * on is sent again, and is not here any more): they are taken back, also those a turn has read and not answered yet.
 */
export function takeBackReplacedConversationMessages(
  key: SessionKey,
  adapter: MessageKeeper,
  openRequestIds: readonly string[],
): TakenBackMessages {
  return takeBackMessages(openRequestIds, (fragment) => adapter.dropKeptInputs?.(key, fragment));
}

/** @description The open requests whose message is among `texts`: a request's id leads the message it was created for. */
export function getRequestIdsOfMessages(texts: readonly string[], openRequestIds: readonly string[]): string[] {
  return openRequestIds.filter((requestId) => texts.some((text) => text.includes(requestId)));
}
