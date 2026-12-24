/**
 * @description The context figures of one OpenCode model call, the same in both backends: the usage
 * `{input, output, cache: {read, write}}` of an assistant message or of a step.
 */

import { checkIsRecord } from './checkIsRecord';

export function checkIsOpenCodeTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

/** What a message's model call SAW as its context — input and both cache counters, not the output it wrote; `null` for a malformed usage. */
export function getOpenCodeCallInputTokens(usage: unknown): number | null {
  if (!checkIsRecord(usage) || !checkIsOpenCodeTokenCount(usage.input)) return null;
  const cache = usage.cache;
  if (cache !== undefined && !checkIsRecord(cache)) return null;
  const cacheReadTokens = cache?.read;
  const cacheWriteTokens = cache?.write;
  if (
    (cacheReadTokens !== undefined && !checkIsOpenCodeTokenCount(cacheReadTokens)) ||
    (cacheWriteTokens !== undefined && !checkIsOpenCodeTokenCount(cacheWriteTokens))
  ) {
    return null;
  }
  return usage.input + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
}

export function getOpenCodeContextUsedTokens(usage: unknown): number | null {
  const callInputTokens = getOpenCodeCallInputTokens(usage);
  if (callInputTokens === null || !checkIsRecord(usage)) return null;
  const outputTokens = usage.output;
  if (outputTokens !== undefined && !checkIsOpenCodeTokenCount(outputTokens)) return null;
  return callInputTokens + (outputTokens ?? 0);
}

export function checkIsOpenCodePendingContextPlaceholder(finish: unknown, contextUsedTokens: number): boolean {
  return contextUsedTokens === 0 && (typeof finish !== 'string' || !finish.trim());
}
