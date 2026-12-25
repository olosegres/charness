import type { Update } from 'telegraf/typings/core/types/typegram';

/**
 * @name UpdateLocation
 * @description Where a raw Telegram update happened, as far as the update itself says. A chat-wide update (a member change, a boost)
 * names neither a topic nor a message; a reaction names its message only.
 */
export interface UpdateLocation {
  chatId: number;
  /** The `message_thread_id` the update carries — for a message, also a reply thread in General (`isTopicMessage` tells). */
  threadId?: number;
  isTopicMessage?: boolean;
  messageId?: number;
  /**
   * What the update is: `message` — a message, or a tap on one, that says its topic (none = General); `messageOfUnknownTopic` — a
   * reaction, or a tap on a message too old for Telegram to hand over: the topic is simply not named; `chat` — the chat as a whole.
   */
  kind: 'message' | 'messageOfUnknownTopic' | 'chat';
}

/** The fields every full message carries to say where it is. */
interface PlacedMessage {
  chat: { id: number };
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
}

function getMessageLocation(message: PlacedMessage): UpdateLocation {
  return { kind: 'message', chatId: message.chat.id, threadId: message.message_thread_id, isTopicMessage: message.is_topic_message, messageId: message.message_id };
}

/**
 * @description The one walk over the update types that says where an update happened: the dispatcher queues by it
 * (`updateDispatcher.ts`), the topic isolation gates by it (`topicIsolationGate.ts`), the routing reads from it that a tap's topic is
 * unknown (`bot.ts` `checkIsTopicUnknown`). `null` for an update with no chat (an inline
 * query, a poll, a tap on an inline-mode message).
 */
export function getUpdateLocation(update: Update): UpdateLocation | null {
  if ('message' in update) return getMessageLocation(update.message);
  if ('edited_message' in update) return getMessageLocation(update.edited_message);
  if ('channel_post' in update) return getMessageLocation(update.channel_post);
  if ('edited_channel_post' in update) return getMessageLocation(update.edited_channel_post);
  if ('callback_query' in update) {
    const { message } = update.callback_query;
    // An inline-mode callback carries no message (only inline_message_id) → no chat.
    if (!message) return null;
    // An inaccessible message (`date` 0) has no `message_thread_id`, whatever topic it is in.
    if (message.date === 0) return { kind: 'messageOfUnknownTopic', chatId: message.chat.id, messageId: message.message_id };
    return getMessageLocation(message);
  }
  if ('message_reaction' in update) {
    return { kind: 'messageOfUnknownTopic', chatId: update.message_reaction.chat.id, messageId: update.message_reaction.message_id };
  }
  if ('message_reaction_count' in update) {
    return { kind: 'messageOfUnknownTopic', chatId: update.message_reaction_count.chat.id, messageId: update.message_reaction_count.message_id };
  }
  if ('my_chat_member' in update) return { kind: 'chat', chatId: update.my_chat_member.chat.id };
  if ('chat_member' in update) return { kind: 'chat', chatId: update.chat_member.chat.id };
  if ('chat_join_request' in update) return { kind: 'chat', chatId: update.chat_join_request.chat.id };
  if ('chat_boost' in update) return { kind: 'chat', chatId: update.chat_boost.chat.id };
  if ('removed_chat_boost' in update) return { kind: 'chat', chatId: update.removed_chat_boost.chat.id };
  // inline_query / chosen_inline_result / shipping_query / pre_checkout_query / poll / poll_answer carry no chat.
  return null;
}
