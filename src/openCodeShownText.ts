/**
 * @description What OpenCode 1 tells about an answer, against what the topic was shown of it (`utils/shownAnswers.ts`).
 *
 * The stream brings a text part as deltas, and repeats none of them to a bot that comes back. The history (`GET /session/:id/message`)
 * holds the part as an EMPTY text until it ends; at its end the whole text is stored and comes once more in one `message.part.updated`
 * (measured on 1.18.30). So after a restart:
 *  - a part that ended meanwhile is told from the history, behind what the topic has;
 *  - one still being written is told when it ends, from the event that carries it whole — its next deltas would leave a gap;
 *  - one that begins now streams as always.
 */

import type { AgentTextPosition } from './utils/shownAnswers';

interface StoredTextPart {
  id?: string;
  type?: string;
  text?: string;
  time?: { start?: number; end?: number };
}

interface StoredMessage {
  info?: { id?: string; role?: string; summary?: boolean | object; error?: unknown; time?: { created?: number; completed?: number } };
  parts?: StoredTextPart[];
}

/** @description A text part the topic was not shown to its end. */
export interface UnshownText {
  messageId: string;
  partId: string;
  text: string;
  /** How much of `text` the topic has. */
  shownLength: number;
  /** `false`: it is still being written, `text` is not whole yet. */
  isEnded: boolean;
}

function checkIsEnded(part: StoredTextPart, message: StoredMessage): boolean {
  if (part.time?.end !== undefined || message.info?.error !== undefined || message.info?.time?.completed !== undefined) return true;
  // A server that stores no times stores a text once it is whole.
  return part.time === undefined && Boolean(part.text);
}

/**
 * @description The agent's texts of a stored conversation behind `position`, in their order. Compaction summaries are left out: the topic's
 * setting decides about them, elsewhere.
 */
export function getUnshownOpenCodeTexts(records: unknown, position: AgentTextPosition): UnshownText[] {
  if (!Array.isArray(records)) return [];
  const messages: StoredMessage[] = records.filter((record) => record !== null && typeof record === 'object');
  const shownIndex = messages.findIndex(({ info }) => info?.id === position.messageId);
  // Ids ascend: a message that is gone from the history still tells which ones came after it.
  const candidates = shownIndex >= 0 ? messages.slice(shownIndex) : messages.filter(({ info }) => info?.id !== undefined && info.id > position.messageId);
  const unshown: UnshownText[] = [];
  for (const message of candidates) {
    const messageId = message.info?.id;
    if (messageId === undefined || message.info?.role !== 'assistant' || message.info.summary === true || !Array.isArray(message.parts)) continue;
    const isShownInPart = messageId === position.messageId;
    const shownPartIndex = isShownInPart ? message.parts.findIndex((part) => part?.id === position.partId) : -1;
    // The message was passed over as a whole, or its part is gone: nothing tells what of it is new.
    if (isShownInPart && shownPartIndex < 0) continue;
    message.parts.forEach((part, index) => {
      if (part?.type !== 'text' || part.id === undefined || index < shownPartIndex) return;
      const shownLength = index === shownPartIndex ? position.length : 0;
      const text = part.text ?? '';
      const isEnded = checkIsEnded(part, message);
      if (isEnded && !text.slice(shownLength).trim()) return;
      unshown.push({ messageId, partId: part.id, text, shownLength, isEnded });
    });
  }
  return unshown;
}

/** What to do with a text part's event ({@link OpenCodeTextProgress.takePartEvent}). */
export type TextPartEventAction = { kind: 'stream' } | { kind: 'ignore' } | { kind: 'tellWhole'; text: UnshownText };

/** @description One conversation's text parts since the bot took it up: which it hears from their beginning, and how far. */
export class OpenCodeTextProgress {
  /** Parts announced to this bot: it hears every delta of them. */
  private readonly begunPartIds = new Set<string>();
  /** Parts told from the history: what the stream still brings of them is old. */
  private readonly toldPartIds = new Set<string>();
  /** Parts whose beginning went past the bot, still being written: how much of each the topic has. */
  private readonly awaitedParts = new Map<string, number>();
  /** What was written before the bot came back is not known: a part it did not hear begin is one it hears from the middle. */
  private isHistoryUnknown = false;
  private streamedPart: { messageId: string; partId: string; length: number } | null = null;

  /** The history was read: what the bot tells of `text` now, if anything. */
  takeUnshown(text: UnshownText): UnshownText | null {
    if (text.isEnded) {
      this.toldPartIds.add(text.partId);
      return text;
    }
    if (!this.begunPartIds.has(text.partId)) this.awaitedParts.set(text.partId, text.shownLength);
    return null;
  }

  /** The history could not be read: what the topic lacks of a text comes with the event that ends it. */
  noteHistoryUnknown({ partId, length }: AgentTextPosition): void {
    this.isHistoryUnknown = true;
    if (partId !== null && !this.begunPartIds.has(partId)) this.awaitedParts.set(partId, length);
  }

  /** An event of a text part of the conversation itself. */
  takePartEvent(event: { messageId: string | undefined; partId: string | undefined; delta: string; part: StoredTextPart | undefined }): TextPartEventAction {
    const { messageId, partId, delta, part } = event;
    if (messageId === undefined || partId === undefined) return { kind: 'stream' };
    if (this.toldPartIds.has(partId)) return { kind: 'ignore' };
    this.notePartBegun(part);
    if (this.isHistoryUnknown && !this.begunPartIds.has(partId) && !this.awaitedParts.has(partId)) this.awaitedParts.set(partId, 0);
    const shownLength = this.awaitedParts.get(partId);
    if (shownLength !== undefined) {
      if (part?.time?.end === undefined || part.text === undefined) return { kind: 'ignore' };
      this.awaitedParts.delete(partId);
      this.toldPartIds.add(partId);
      return { kind: 'tellWhole', text: { messageId, partId, text: part.text, shownLength, isEnded: true } };
    }
    if (delta && this.begunPartIds.has(partId)) {
      const heardLength = this.streamedPart?.partId === partId ? this.streamedPart.length : 0;
      this.streamedPart = { messageId, partId, length: heardLength + delta.length };
    } else if (delta) {
      this.streamedPart = null;
    }
    return { kind: 'stream' };
  }

  /** A part's announcement: it comes before the first delta, with an empty text. */
  private notePartBegun(part: StoredTextPart | undefined): void {
    if (part?.id !== undefined && part.type === 'text' && part.time?.start !== undefined && part.time.end === undefined && !part.text) {
      this.begunPartIds.add(part.id);
    }
  }

  /** Where the text streamed so far ends; `undefined` when its beginning went past the bot, or nothing streamed. */
  getStreamedPosition(sessionId: string): AgentTextPosition | undefined {
    return this.streamedPart === null ? undefined : { sessionId, ...this.streamedPart };
  }

  /** The turn is over: its parts bring no more deltas. One that was cut off may still bring its whole text. */
  noteTurnEnded(): void {
    this.begunPartIds.clear();
    this.toldPartIds.clear();
    this.isHistoryUnknown = false;
  }
}
