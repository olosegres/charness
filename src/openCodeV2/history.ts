/**
 * @description What the bot reads back from a session's stored messages: the turns a resume shows, what a topic missed, and
 * the last answer's figures. Every function takes the messages NEWEST first, as `GET …/message` returns them.
 */

import type { ReattachRecap, RecentTurn, SeenWatermark } from '../types';
import { checkIsRecord } from '../utils/checkIsRecord';
import type { OpenCodeV2Message } from './client';
import { getOpenCodeV2ContextUsedTokens } from './contextTokens';
import { getOpenCodeV2ModelLabel } from './modelChoice';

/** The text a message shows in the topic; `''` for a step of tool calls only and for every other record. */
function getMessageText(message: OpenCodeV2Message): string {
  if (message.type === 'user') return typeof message.text === 'string' ? message.text.trim() : '';
  if (message.type !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content
    .flatMap((part: unknown) => (checkIsRecord(part) && part.type === 'text' && typeof part.text === 'string' && part.text.trim() ? [part.text.trim()] : []))
    .join('\n\n');
}

/** The last `limit` things said, oldest first. */
export function getOpenCodeV2Turns(messages: readonly OpenCodeV2Message[], limit: number): RecentTurn[] {
  const turns = messages.flatMap((message): RecentTurn[] => {
    const text = getMessageText(message);
    return text ? [{ role: message.type === 'user' ? 'user' : 'assistant', text }] : [];
  });
  return turns.slice(0, limit).reverse();
}

/** The recap of `sessionId` for a topic that last saw `watermark`. */
export function buildOpenCodeV2Recap(
  messages: readonly OpenCodeV2Message[],
  sessionId: string,
  watermark: SeenWatermark | null,
  turnLimit: number,
): ReattachRecap {
  const watermarkId = watermark?.sessionId === sessionId ? watermark.opencodeMessageId : undefined;
  const seenIndex = watermarkId === undefined ? -1 : messages.findIndex((message) => message.id === watermarkId);
  const unseen = seenIndex < 0 ? [] : messages.slice(0, seenIndex);
  const latest = messages.find((message) => message.type === 'assistant');
  const [newest] = messages;
  return {
    missedCount: unseen.filter((message) => message.type === 'assistant' && getMessageText(message)).length,
    turns: getOpenCodeV2Turns(messages, turnLimit),
    isWatermarkKnown: seenIndex >= 0,
    // A step that is still running (or that the server died in) has no end.
    isActive: newest?.type === 'assistant' && typeof newest.finish !== 'string',
    ...(latest ? { headWatermark: { sessionId, opencodeMessageId: latest.id } } : {}),
  };
}

/** The model and the context size of the newest counted answer; `null` after a compaction no call has followed. */
export function getLatestOpenCodeV2Answer(messages: readonly OpenCodeV2Message[]): { model: string | null; contextUsedTokens: number } | null {
  for (const message of messages) {
    if (message.type === 'compaction' && message.status === 'completed') return null;
    if (message.type !== 'assistant') continue;
    const contextUsedTokens = getOpenCodeV2ContextUsedTokens(message.tokens, typeof message.finish === 'string' ? message.finish : null);
    if (contextUsedTokens === null) continue;
    const { model } = message;
    const label = checkIsRecord(model) && typeof model.providerID === 'string' && typeof model.id === 'string'
      ? getOpenCodeV2ModelLabel({ providerID: model.providerID, id: model.id })
      : null;
    return { model: label, contextUsedTokens };
  }
  return null;
}

/** The summary of the newest completed compaction. */
export function getOpenCodeV2CompactionSummary(messages: readonly OpenCodeV2Message[]): string | null {
  const compaction = messages.find((message) => message.type === 'compaction' && message.status === 'completed');
  const summary = typeof compaction?.summary === 'string' ? compaction.summary.trim() : '';
  return summary || null;
}
