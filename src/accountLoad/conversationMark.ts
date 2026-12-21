import { createHash } from 'node:crypto';

/**
 * @description The mark every process a conversation starts carries in its environment (plan `2026-12-14-account-load-and-context-caps`
 * S3): the workers it launches, their own workers too, inherit it, so the bot counts a conversation's detached workers without any help
 * from the agent (`occupancy.ts`). Opaque — a hash of the conversation's key — so a process listing shows no chat id.
 */

/** The environment variable that carries the mark. */
export const conversationMarkEnvName = 'CHARNESS_CONVERSATION_ID';

/** How many hex characters of the key's sha256 the mark keeps: 64 bits, no clash between one instance's conversations. */
const conversationMarkHexLength = 16;

/** A well-formed mark: what the CLI accepts from its own environment. */
const conversationMarkPattern = /^[0-9a-f]{16}$/;

/** @description The mark of the conversation whose serialized key is `keyString`: the first 16 hex characters of its sha256. */
export function getConversationMark(keyString: string): string {
  return createHash('sha256').update(keyString).digest('hex').slice(0, conversationMarkHexLength);
}

/** @description The mark an environment carries, when it is a well-formed one; `null` otherwise (none, or something else in the variable). */
export function readConversationMark(env: Readonly<Record<string, string | undefined>>): string | null {
  const value = env[conversationMarkEnvName]?.trim();
  return value !== undefined && conversationMarkPattern.test(value) ? value : null;
}
