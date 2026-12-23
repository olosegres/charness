/**
 * @description Which Telegram topics this instance may touch — two `settings.json` settings for checking a build live in a group
 * another instance serves, without either one disturbing the other:
 *
 *   • `devOnlyTopic: { chatId, topicId }` — the instance (the build under test) handles ONLY that topic: it reacts to nothing
 *     elsewhere and posts nothing to General or any other topic;
 *   • `ignoredTopics: [{ chatId, topicId }, …]` — the instance (the everyday bot) neither reacts to nor posts anything in those
 *     topics: no replies, no bind picker, no wakes, reminders, catch-up, pins or status lines; it serves every other topic.
 *
 * Both are off by default and set by hand in `settings.json` (no Telegram screen: whoever edits the config folder owns the
 * instance). `topicId` is the forum topic's id (General = 1). One rule, {@link checkIsTopicActive}, is asked wherever a topic is
 * touched: the inbound update gate, the outgoing Bot API call gate (`connectors/telegram/topicIsolationGate.ts`), the start or resume
 * of an agent session and the delivery of a prompt, a due job of the scheduler, a due retry after a limit, and the idle compaction.
 * What falls due in a topic that is not served WAITS (looked at again every {@link unservedTopicRecheckMs}) and goes once the topic is
 * served again. Conversations of another platform (Jira) are never isolated.
 */

import { DM_GENERAL_THREAD_ID, GENERAL_THREAD_ID } from '../threadRouting';

/** One forum topic of one chat. */
export interface TopicRef {
  chatId: number;
  topicId: number;
}

/** The two settings together; both off = every topic is active. */
export interface TopicIsolation {
  devOnlyTopic: TopicRef | null;
  ignoredTopics: readonly TopicRef[];
}

/** How often a job or a retry that fell due in a topic this instance does not serve looks whether it is served now. */
export const unservedTopicRecheckMs = 15_000;

export const noTopicIsolation: TopicIsolation = { devOnlyTopic: null, ignoredTopics: [] };

/** @description Is any isolation on? */
export function checkIsTopicIsolationOn(isolation: TopicIsolation): boolean {
  return isolation.devOnlyTopic !== null || isolation.ignoredTopics.length > 0;
}

/**
 * @description The topic a message is in: its forum topic, else General (`1`) in a group and `0` in a private chat. A group
 * message that carries a thread id but is no topic message (a reply in General) is in General.
 */
export function getMessageTopicId(chatId: number, threadId: number | undefined, isTopicMessage: boolean | undefined): number {
  if (threadId !== undefined && (isTopicMessage === true || chatId > 0)) return threadId;
  return chatId > 0 ? DM_GENERAL_THREAD_ID : GENERAL_THREAD_ID;
}

/**
 * @description May the instance react to and post in topic `topicId` of `chatId`? `topicId` `null` = the chat as a whole (a member
 * change, a reaction): under `devOnlyTopic` only its chat is, under `ignoredTopics` every chat is.
 */
export function checkIsTopicActive(isolation: TopicIsolation, chatId: number, topicId: number | null): boolean {
  const devOnly = isolation.devOnlyTopic;
  if (devOnly !== null) return chatId === devOnly.chatId && (topicId === null || topicId === devOnly.topicId);
  if (topicId === null) return true;
  return !isolation.ignoredTopics.some((topic) => topic.chatId === chatId && topic.topicId === topicId);
}

/** @description A short text of the isolation for the log line at boot, `null` when it is off. */
export function describeTopicIsolation(isolation: TopicIsolation): string | null {
  if (isolation.devOnlyTopic !== null) return `devOnlyTopic ${isolation.devOnlyTopic.chatId}:${isolation.devOnlyTopic.topicId} — every other topic is ignored`;
  if (isolation.ignoredTopics.length > 0) return `ignoredTopics ${isolation.ignoredTopics.map((topic) => `${topic.chatId}:${topic.topicId}`).join(', ')}`;
  return null;
}
