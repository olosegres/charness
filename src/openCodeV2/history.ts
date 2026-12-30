/**
 * @description What the bot reads back from a session's stored messages: the turns a resume shows, what a topic missed, and
 * the last answer's figures. Every function takes the messages NEWEST first, as `GET …/message` returns them.
 */

import { checkIsTellingTurn } from '../threadContextPreamble';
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

/**
 * @description The messages a topic may have missed in a gap of the events, oldest first: everything from the newest message
 * whose events were seen (it may have gone on since) to the newest one. With none seen, all of them.
 */
export function getOpenCodeV2MissedMessages(messages: readonly OpenCodeV2Message[], checkIsSeen: (messageId: string) => boolean): OpenCodeV2Message[] {
  const seenIndex = messages.findIndex((message) => checkIsSeen(message.id));
  return messages.slice(0, seenIndex < 0 ? messages.length : seenIndex + 1).reverse();
}

/** @description A text of a stored message. `ordinal`: which of the message's texts it is, as its events name it. */
export interface OpenCodeV2StoredText {
  ordinal: number;
  text: string;
}

/**
 * @description The texts of an assistant message that are whole: all of them once the message has ended, and of one still
 * written those something already follows.
 */
export function getOpenCodeV2WholeTexts(message: OpenCodeV2Message): OpenCodeV2StoredText[] {
  if (message.type !== 'assistant' || !Array.isArray(message.content)) return [];
  const isEnded = typeof message.finish === 'string';
  const writtenPart: unknown = isEnded ? undefined : message.content.at(-1);
  return message.content
    .filter((part: unknown) => checkIsRecord(part) && part.type === 'text')
    .flatMap((part: { text?: unknown }, ordinal) => (part !== writtenPart && typeof part.text === 'string' && part.text ? [{ ordinal, text: part.text }] : []));
}

/** @description The tool calls of an assistant message that succeeded. */
export function getOpenCodeV2SucceededTools(message: OpenCodeV2Message): Array<{ callId: string; name: string }> {
  if (message.type !== 'assistant' || !Array.isArray(message.content)) return [];
  return message.content.flatMap((part: unknown) => {
    if (!checkIsRecord(part) || part.type !== 'tool' || !checkIsRecord(part.state) || part.state.status !== 'completed') return [];
    return typeof part.id === 'string' && typeof part.name === 'string' ? [{ callId: part.id, name: part.name }] : [];
  });
}

/** The last `limit` things said, oldest first. */
export function getOpenCodeV2Turns(messages: readonly OpenCodeV2Message[], limit: number): RecentTurn[] {
  const turns = messages.flatMap((message): RecentTurn[] => {
    const text = getMessageText(message);
    return text ? [{ role: message.type === 'user' ? 'user' : 'assistant', text }] : [];
  });
  return turns.filter(checkIsTellingTurn).slice(0, limit).reverse();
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

/** @description The model an assistant message ran on, as `provider/model`. */
export function getOpenCodeV2MessageModel({ model }: OpenCodeV2Message): string | null {
  if (!checkIsRecord(model) || typeof model.providerID !== 'string' || typeof model.id !== 'string') return null;
  return getOpenCodeV2ModelLabel({ providerID: model.providerID, id: model.id });
}

/** The model and the context size of the newest counted answer; `null` after a compaction no call has followed. */
export function getLatestOpenCodeV2Answer(messages: readonly OpenCodeV2Message[]): { model: string | null; contextUsedTokens: number } | null {
  for (const message of messages) {
    if (message.type === 'compaction' && message.status === 'completed') return null;
    if (message.type !== 'assistant') continue;
    const contextUsedTokens = getOpenCodeV2ContextUsedTokens(message.tokens, typeof message.finish === 'string' ? message.finish : null);
    if (contextUsedTokens === null) continue;
    return { model: getOpenCodeV2MessageModel(message), contextUsedTokens };
  }
  return null;
}

/** The summary of the newest completed compaction. */
export function getOpenCodeV2CompactionSummary(messages: readonly OpenCodeV2Message[]): string | null {
  const compaction = messages.find((message) => message.type === 'compaction' && message.status === 'completed');
  const summary = typeof compaction?.summary === 'string' ? compaction.summary.trim() : '';
  return summary || null;
}
