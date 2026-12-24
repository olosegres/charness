/**
 * @description The context figures of an OpenCode 2 session the idle compaction and `/status` read.
 */

import { checkIsRecord } from '../utils/checkIsRecord';
import { checkIsOpenCodePendingContextPlaceholder, getOpenCodeCallInputTokens, getOpenCodeContextUsedTokens } from '../utils/openCodeTokens';
import type { OpenCodeV2Message } from './client';

/** The context size after a model call with this `usage`; `null` when the server has not counted it. */
export function getOpenCodeV2ContextUsedTokens(usage: unknown, finish: string | null): number | null {
  const contextUsedTokens = getOpenCodeContextUsedTokens(usage);
  if (contextUsedTokens === null || checkIsOpenCodePendingContextPlaceholder(finish, contextUsedTokens)) return null;
  return contextUsedTokens;
}

/**
 * The context the first model call after the last completed compaction saw (input + cache), from a session's history
 * NEWEST first; `null` when no call since then was counted. A compaction that failed replaced nothing.
 */
export function getFirstOpenCodeV2CallTokens(messages: readonly OpenCodeV2Message[]): number | null {
  const compactionIndex = messages.findIndex((message) => message.type === 'compaction' && message.status === 'completed');
  const since = compactionIndex < 0 ? messages : messages.slice(0, compactionIndex);
  for (const message of [...since].reverse()) {
    if (message.type !== 'assistant' || !checkIsRecord(message.tokens)) continue;
    const callInputTokens = getOpenCodeCallInputTokens(message.tokens);
    if (callInputTokens !== null && callInputTokens > 0) return callInputTokens;
  }
  return null;
}
