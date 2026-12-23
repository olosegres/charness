import type { Update } from 'telegraf/typings/core/types/typegram';
import type { CallApiHost } from '../../outputTrace';
import { getSendConversationKey } from '../../rateLimiter';
import { checkIsTopicActive, checkIsTopicIsolationOn, getMessageTopicId, type TopicIsolation } from '../../utils/topicIsolation';
import { checkIsTelegramKey, getTelegramChatId, getTelegramThreadId } from './sessionKeyCodec';
import { getUpdateLocation, type UpdateLocation } from './updateLocation';

/**
 * @description The Telegram side of the topic isolation (`utils/topicIsolation.ts`): the INBOUND gate (an update of a topic the
 * instance does not serve is dropped before any handler sees it — after the trace recorded it) and the OUTGOING gate on every Bot
 * API call, so no poster — a reply, a wake's notice, a reminder, the boot catch-up, a pin, a status line, a General notice — can
 * reach a topic the instance must not touch, whichever path it took.
 *
 * An outgoing call names its topic by `chat_id` + `message_thread_id` (a send without a thread id goes to General); a call that
 * names messages only (an edit, a delete, a pin, a reaction) is placed by the conversation the send was made for
 * (`rateLimiter.ts` `getSendConversationKey` — the one source that survives a restart: the status banner, an old question's pin),
 * else by the topic each message was seen in — sent by this process or received in an update. A message neither places is refused
 * under `devOnlyTopic` (the instance must post nowhere else) and let through under `ignoredTopics`; an update about such a message
 * (a tap on an old one, which Telegram hands over without its topic) is treated the same way. Reads (`get…`) and calls with no chat (a tap's answer, the command menu) always pass.
 * A refused call throws {@link TopicIsolatedError} — callers already treat a failed call as best-effort — and is logged once per
 * method and topic.
 */

/** The error a refused outgoing call throws. */
export class TopicIsolatedError extends Error {
  constructor(method: string, where: string) {
    super(`Telegram API call "${method}" refused: ${where} is outside the topics this instance serves (devOnlyTopic / ignoredTopics)`);
    this.name = 'TopicIsolatedError';
  }
}

/** The log line of a refused call. */
export const topicIsolationRefusedLogPrefix = '[topic-isolation] refused';

/** How many sent / received messages are remembered with their topic. */
const rememberedMessageLimit = 5_000;

/** What the gate reads of a sent message in a call's answer. */
interface SentMessage {
  message_id?: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  chat?: { id: number };
}

export interface TopicIsolationGate {
  /** May the instance handle this update? Also remembers the topic of the update's message. */
  checkIsUpdateActive(update: Update): boolean;
  /** Wrap `host.callApi` with the outgoing gate. */
  install(host: CallApiHost): void;
}

/** Methods that only read: never refused. */
function checkIsReadMethod(method: string): boolean {
  return method.startsWith('get');
}

/** Methods that open a new topic: under `devOnlyTopic` there is no topic to open. */
const topicCreatingMethods = new Set(['createForumTopic']);

/** @description Build the gate over the isolation reader (re-read at every check: a hand edit applies at once). */
export function createTopicIsolationGate(readIsolation: () => TopicIsolation, log: (line: string) => void = console.warn): TopicIsolationGate {
  const messageTopics = new Map<string, number>();
  const loggedRefusals = new Set<string>();

  const remember = (chatId: number, messageId: number, topicId: number) => {
    const key = `${chatId}:${messageId}`;
    messageTopics.delete(key);
    messageTopics.set(key, topicId);
    if (messageTopics.size > rememberedMessageLimit) {
      const oldest = messageTopics.keys().next().value;
      if (oldest !== undefined) messageTopics.delete(oldest);
    }
  };

  const rememberMessage = (message: SentMessage) => {
    if (!message.chat || typeof message.message_id !== 'number') return;
    remember(message.chat.id, message.message_id, getMessageTopicId(message.chat.id, message.message_thread_id, message.is_topic_message));
  };

  const refuse = (method: string, chatId: number, topicId: number | null) => {
    const where = topicId === null ? `chat ${chatId}` : `topic ${chatId}:${topicId}`;
    const logKey = `${method}|${where}`;
    if (!loggedRefusals.has(logKey)) {
      loggedRefusals.add(logKey);
      log(`${topicIsolationRefusedLogPrefix} ${method} to ${where}`);
    }
    throw new TopicIsolatedError(method, where);
  };

  /** The topic of a message by where it was seen, `undefined` when it never was. */
  const getSeenTopicId = (chatId: number, messageId: number): number | undefined => messageTopics.get(`${chatId}:${messageId}`);

  /** The topic an update is in; `null` = the chat as a whole, `undefined` = a message of a topic nobody knows. */
  const getUpdateTopicId = (location: UpdateLocation): number | null | undefined => {
    if (location.kind === 'chat') return null;
    if (location.kind === 'message') return getMessageTopicId(location.chatId, location.threadId, location.isTopicMessage);
    return location.messageId === undefined ? undefined : getSeenTopicId(location.chatId, location.messageId);
  };

  /** Refuse a call about `messageIds` of `chatId` unless every one of them is in a topic this instance serves. */
  const assertMessagesServed = (isolation: TopicIsolation, method: string, chatId: number, messageIds: readonly number[]) => {
    const conversationTopicId = getSendTopicId(chatId);
    for (const messageId of messageIds) {
      const topicId = conversationTopicId ?? getSeenTopicId(chatId, messageId);
      if (topicId === undefined) {
        if (isolation.devOnlyTopic !== null) refuse(method, chatId, null);
      } else if (!checkIsTopicActive(isolation, chatId, topicId)) refuse(method, chatId, topicId);
    }
  };

  return {
    checkIsUpdateActive: (update) => {
      const location = getUpdateLocation(update);
      if (!location) return true;
      const topicId = getUpdateTopicId(location);
      // Only a message that names its topic teaches where it is.
      if (location.kind === 'message' && location.messageId !== undefined && typeof topicId === 'number') remember(location.chatId, location.messageId, topicId);
      const isolation = readIsolation();
      if (!checkIsTopicIsolationOn(isolation)) return true;
      if (topicId === undefined) return isolation.devOnlyTopic === null;
      return checkIsTopicActive(isolation, location.chatId, topicId);
    },
    install: (host) => {
      const originalCallApi = host.callApi.bind(host);
      host.callApi = async (method, payload, options) => {
        const isolation = readIsolation();
        const fields = payload as Record<string, unknown>;
        const chatId = typeof fields.chat_id === 'number' ? fields.chat_id : undefined;
        if (checkIsTopicIsolationOn(isolation) && chatId !== undefined && !checkIsReadMethod(method)) {
          const messageIds = getNamedMessageIds(fields);
          if (topicCreatingMethods.has(method)) {
            if (isolation.devOnlyTopic !== null) refuse(method, chatId, null);
          } else if (typeof fields.message_thread_id !== 'number' && messageIds.length > 0) {
            assertMessagesServed(isolation, method, chatId, messageIds);
          } else {
            const topicId = typeof fields.message_thread_id === 'number' ? fields.message_thread_id : getMessageTopicId(chatId, undefined, undefined);
            if (!checkIsTopicActive(isolation, chatId, topicId)) refuse(method, chatId, topicId);
          }
        }
        const result = await originalCallApi(method, payload, options);
        for (const sent of Array.isArray(result) ? result : [result]) {
          if (typeof sent === 'object' && sent !== null) rememberMessage(sent as SentMessage);
        }
        return result;
      };
    },
  };
}

/** The topic of the conversation the running send was made for, when that conversation is in `chatId`. */
function getSendTopicId(chatId: number): number | undefined {
  const key = getSendConversationKey();
  return key && checkIsTelegramKey(key) && getTelegramChatId(key) === chatId ? getTelegramThreadId(key) : undefined;
}

/** The messages a call names: `message_id`, or the `message_ids` of a delete of several. */
function getNamedMessageIds(fields: Record<string, unknown>): number[] {
  const named: unknown[] = Array.isArray(fields.message_ids) ? fields.message_ids : [fields.message_id];
  return named.filter((messageId): messageId is number => typeof messageId === 'number');
}
