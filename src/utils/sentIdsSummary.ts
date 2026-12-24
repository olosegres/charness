/**
 * @description The message ids a send result names (`send_messages_to_user`, `answer_request`): an agent that learns the id of what it
 * posted can reply to it later (`reply_to`), so its reminder of an unanswered question opens that question in one tap instead of leaving
 * the person to search for it under the bot's later lines. Pure; agent-facing English.
 */

/** One item of a send call that landed: its place in the call (from 1) and the id of the first message it became. */
export interface SentItem {
  itemNumber: number;
  messageId: number;
}

/**
 * How the `reply_to` of a send call ended: `linked` — the first text that landed is a reply to the message asked for; `lost` — Telegram
 * sent it without the link (that message is most likely deleted); `notInTopic` — the id is not one of the agent's messages in the
 * topic, so no reply was asked for; `noText` — the call had no text to carry the reply.
 */
export type ReplyOutcome = 'linked' | 'lost' | 'notInTopic' | 'noText';

/** The most ids a result lists one by one; past it, the first and the last stand for them, so a long digest stays one short line. */
const maxListedSentIds = 10;

/** @description The ids of the items that landed ({@link formatSentIdsLine}), without the reminder hint. */
function formatSentIds(sentItems: readonly SentItem[], itemCount: number): string {
  const messageIds = sentItems.map((item) => item.messageId);
  if (messageIds.length > maxListedSentIds) return `Message ids: ${messageIds[0]} … ${messageIds[messageIds.length - 1]} (${messageIds.length} items).`;
  if (sentItems.length < itemCount) return `Message ids: ${sentItems.map((item) => `item ${item.itemNumber}: ${item.messageId}`).join(', ')}.`;
  return `Message ${messageIds.length === 1 ? 'id' : 'ids'}: ${messageIds.join(', ')}.`;
}

/**
 * @description The line naming the ids of the items that landed, out of `itemCount` items of the call: a range past
 * {@link maxListedSentIds}; with item numbers when some item has no id (a bare list would pair ids and items wrong); else the ids alone.
 * Behind them, what to do with an id when the agent reminds of the message later: in a later turn (a scheduled run) it reads this line,
 * while the argument's own description is not enough for every model. Not behind a call that was itself linked as a reply
 * (`replyOutcome`): the next reminder should open the question, not the last reminder of it. A call cannot say which of the two it was,
 * so a NEW question sent as a linked reply gets no hint either, and its later reminder may come without the link. Not behind a range
 * either: the agent has no id of the items in between and would have to guess one. `null` when nothing landed.
 */
export function formatSentIdsLine(sentItems: readonly SentItem[], itemCount: number, replyOutcome?: ReplyOutcome): string | null {
  if (sentItems.length === 0) return null;
  const idsText = formatSentIds(sentItems, itemCount);
  if (replyOutcome === 'linked' || sentItems.length > maxListedSentIds) return idsText;
  return sentItems.length === 1
    ? `${idsText} Reminding the user of it later → reply_to: ${sentItems[0].messageId}.`
    : `${idsText} Reminding the user of one later → reply_to: its id.`;
}

/**
 * @description `resultText` with the id line after it — behind a space when the result is one line, on a line of its own otherwise —
 * and `replyLine`, what the result says about a reply that was not linked, under them.
 */
export function addSentMessageLines(resultText: string, idsLine: string | null, replyLine: string | null): string {
  const withIds = idsLine === null ? resultText : `${resultText}${resultText.includes('\n') ? '\n' : ' '}${idsLine}`;
  return replyLine === null ? withIds : `${withIds}\n${replyLine}`;
}
