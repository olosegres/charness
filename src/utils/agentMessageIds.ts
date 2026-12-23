/**
 * @description The ids of the messages the bot posted for the agent in a conversation — sent through its tools, or its question shown
 * there. A `reply_to` may name only one of them: the agent must not link a message to a line of the bot, another topic's message or a
 * number it made up.
 *
 * Pure: the store (`state.ts`) keeps the list per conversation.
 */

/** How many ids a conversation keeps; the oldest go first. A question older than this many messages of the agent is no longer linked. */
export const agentMessageIdsPerConversationCap = 200;

/** @description The ids of a stored list — a hand-edited `state.json` may hold anything — so a reader never trips over one that is not. */
export function getValidAgentMessageIds(stored: unknown): number[] {
  if (!Array.isArray(stored)) return [];
  return stored.filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0);
}

/** @description `ids` with `added` as the newest, each once, cut to {@link agentMessageIdsPerConversationCap}. */
export function addAgentMessageIds(ids: readonly number[], added: readonly number[]): number[] {
  return [...new Set([...ids, ...added])].slice(-agentMessageIdsPerConversationCap);
}
