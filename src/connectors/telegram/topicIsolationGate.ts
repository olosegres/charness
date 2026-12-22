import type { CallApiHost } from '../../outputTrace';
import { checkIsTopicActive, checkIsTopicIsolationOn, getMessageTopicId, type TopicIsolation } from '../../utils/topicIsolation';

/**
 * @description The Telegram side of the topic isolation (`utils/topicIsolation.ts`): the INBOUND gate (an update of a topic the
 * instance does not serve is dropped before any handler sees it — after the trace recorded it) and the OUTGOING gate on every Bot
 * API call, so no poster — a reply, a wake's notice, a reminder, the boot catch-up, a pin, a status line, a General notice — can
 * reach a topic the instance must not touch, whichever path it took.
 *
 * An outgoing call names its topic by `chat_id` + `message_thread_id` (a send without a thread id goes to General); a call that
 * names a message only (an edit, a delete, a pin, a reaction) is placed by the topic that message was seen in — sent by this
 * process or received in an update. An unknown message is refused under `devOnlyTopic` (the instance must post nowhere else) and
 * let through under `ignoredTopics` only. Reads (`get…`) and calls with no chat (a tap's answer, the command menu) always pass.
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

/** The shape of an inbound message the gate reads. */
export interface IsolationMessage {
  message_id?: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  chat?: { id: number };
}

export interface TopicIsolationGate {
  /** May the instance handle this update? Also remembers the topic of the update's message. */
  checkIsUpdateActive(update: object): boolean;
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

  const rememberMessage = (message: IsolationMessage | undefined) => {
    if (!message?.chat || typeof message.message_id !== 'number') return;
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

  return {
    checkIsUpdateActive: (update) => {
      const located = locateUpdate(update);
      if (!located) return true;
      if (located.message) rememberMessage(located.message);
      // A reaction names its message only: it is in the topic that message was seen in.
      if (located.topicId === null && located.messageId !== undefined) {
        const topicId = messageTopics.get(`${located.chatId}:${located.messageId}`);
        if (topicId !== undefined) located.topicId = topicId;
      }
      const isolation = readIsolation();
      if (!checkIsTopicIsolationOn(isolation)) return true;
      return checkIsTopicActive(isolation, located.chatId, located.topicId);
    },
    install: (host) => {
      const originalCallApi = host.callApi.bind(host);
      host.callApi = async (method, payload, options) => {
        const isolation = readIsolation();
        const fields = payload as Record<string, unknown>;
        const chatId = typeof fields.chat_id === 'number' ? fields.chat_id : undefined;
        if (checkIsTopicIsolationOn(isolation) && chatId !== undefined && !checkIsReadMethod(method)) {
          const threadId = typeof fields.message_thread_id === 'number' ? fields.message_thread_id : undefined;
          const messageId = typeof fields.message_id === 'number' ? fields.message_id : undefined;
          if (topicCreatingMethods.has(method)) {
            if (isolation.devOnlyTopic !== null) refuse(method, chatId, null);
          } else if (threadId !== undefined) {
            if (!checkIsTopicActive(isolation, chatId, threadId)) refuse(method, chatId, threadId);
          } else if (messageId !== undefined) {
            const topicId = messageTopics.get(`${chatId}:${messageId}`);
            if (topicId === undefined) {
              if (isolation.devOnlyTopic !== null) refuse(method, chatId, null);
            } else if (!checkIsTopicActive(isolation, chatId, topicId)) refuse(method, chatId, topicId);
          } else if (!checkIsTopicActive(isolation, chatId, getMessageTopicId(chatId, undefined, undefined))) {
            refuse(method, chatId, getMessageTopicId(chatId, undefined, undefined));
          }
        }
        const result = await originalCallApi(method, payload, options);
        for (const sent of Array.isArray(result) ? result : [result]) {
          if (typeof sent === 'object' && sent !== null) rememberMessage(sent as IsolationMessage);
        }
        return result;
      };
    },
  };
}

interface LocatedUpdate {
  chatId: number;
  /** `null` = the update is about the chat as a whole. */
  topicId: number | null;
  message?: IsolationMessage;
  /** The message a reaction is about. */
  messageId?: number;
}

/** @description The chat and topic an update belongs to; `null` for an update with no chat (an inline query). */
function locateUpdate(update: object): LocatedUpdate | null {
  const fields = update as Record<string, unknown>;
  for (const name of ['message', 'edited_message', 'channel_post', 'edited_channel_post']) {
    const message = fields[name] as IsolationMessage | undefined;
    if (message?.chat) return { chatId: message.chat.id, topicId: getMessageTopicId(message.chat.id, message.message_thread_id, message.is_topic_message), message };
  }
  const callback = fields.callback_query as { message?: IsolationMessage } | undefined;
  if (callback) {
    const message = callback.message;
    if (!message?.chat) return null;
    return { chatId: message.chat.id, topicId: getMessageTopicId(message.chat.id, message.message_thread_id, message.is_topic_message), message };
  }
  for (const name of ['message_reaction', 'message_reaction_count']) {
    const entry = fields[name] as { chat?: { id: number }; message_id?: number } | undefined;
    if (entry?.chat) return { chatId: entry.chat.id, topicId: null, messageId: entry.message_id };
  }
  for (const name of ['my_chat_member', 'chat_member', 'chat_join_request', 'chat_boost', 'removed_chat_boost']) {
    const entry = fields[name] as { chat?: { id: number } } | undefined;
    if (entry?.chat) return { chatId: entry.chat.id, topicId: null };
  }
  return null;
}
