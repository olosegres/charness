/**
 * @description Keeps the agent's `Answered via MCP.` final text out of the topic (TGC-69). A turn whose answer already went out
 * through `send_messages_to_user` and that goes on after its last send ends with exactly that phrase
 * ({@link answeredViaMcpFinalText}, `scheduler/sentReplyRule.ts`): Claude Code allows no turn end without visible text, so the agent
 * must write something — but the owner already got the answer and does not want to see the phrase. A turn that had nothing left to send,
 * after the reminder of a mid-turn message answered in plain text (`utils/midTurnAnswerWatch.ts`), ends the same way. The bot hides a
 * text that is only the phrase (around it: white space, backticks or quotes; any case; the final dot may be missing) on every backend and in every view
 * and transport: `bot.ts` `handleAgentOutput`, the one place every agent text passes before it is posted, runs each output through
 * {@link createAnsweredPhraseFilter}. A text that carries anything more is posted as it is.
 *
 * Streamed text can bring the phrase in parts (`Answered via` in one batch window, ` MCP.` in the next), so an output that STARTS a
 * message and could still become the phrase is held: the parts that continue it are joined to it, and the held text is settled once it
 * can no longer be the phrase (posted at once, as one text, with the first part's hints), at a boundary (a tool's status, the landing
 * before a send's or answer's own messages, a question, json-stream's turn end, a teardown — hidden when it is the phrase, else
 * posted), at a final frame, at a graceful shutdown ({@link AnsweredPhraseFilter.settleAll}), or after {@link answeredPhraseHoldMs}
 * with nothing more. Text in the middle of a message (a continuation of text already shown) is never held: the phrase inside a longer
 * answer stays. A part continues the text before it the way the group transport reads it ({@link getGroupDeltaContinuation}): a
 * continuation tail, or a delta that does not start a new paragraph.
 * Pure apart from its timers: the posting and the log are ports.
 */

import { answeredViaMcpFinalText } from '../scheduler/sentReplyRule';
import { getGroupDeltaContinuation } from '../connectors/telegram/outputFlushPlan';
import type { OutboundHints } from '../platform/outbound';

/** How long a held text waits for its next part before it is settled: longer than every backend's batch window (≤ 0.5 s) and tmux poll (≤ 1.5 s). */
export const answeredPhraseHoldMs = 2500;

/** Characters an agent may wrap the phrase in: backticks and the usual quotes. */
const wrapperCharacterClass = '`\'"“”„«»‘’';
const leadingWrappersRe = new RegExp(`^[${wrapperCharacterClass}\\s]+`);
const phraseEndRe = new RegExp(`^\\s*\\.?[${wrapperCharacterClass}\\s]*$`);

/** The phrase's words, lower case, without the final dot: what every variant comes down to. */
const phraseWords = normalizeWords(answeredViaMcpFinalText.replace(/\.$/, ''));

/**
 * What a text is to the filter: `phrase` — only the phrase (a variant of it); `prefix` — not the phrase yet, but more text could still
 * make it the phrase; `other` — anything else.
 */
export type AnsweredPhraseMatch = 'phrase' | 'prefix' | 'other';

/** @description Lower case, every run of white space one space, trimmed. */
function normalizeWords(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * @description Classify `text` against {@link answeredViaMcpFinalText}: `phrase` for the phrase alone — surrounding white space,
 * backticks or quotes (on either side, paired or not), any case, the final dot optional, white space inside collapsed; `prefix` for a
 * text that more text could still turn into the phrase (`Answered via`, an opening backtick); `other` for everything else, the phrase
 * inside a longer text included.
 */
export function classifyAnsweredPhraseText(text: string): AnsweredPhraseMatch {
  const words = normalizeWords(text).replace(leadingWrappersRe, '');
  if (words.startsWith(phraseWords)) return phraseEndRe.test(words.slice(phraseWords.length)) ? 'phrase' : 'other';
  return phraseWords.startsWith(words) ? 'prefix' : 'other';
}

/** @description Whether `text` is only the `Answered via MCP.` phrase (see {@link classifyAnsweredPhraseText}). */
export function checkIsAnsweredPhraseText(text: string): boolean {
  return classifyAnsweredPhraseText(text) === 'phrase';
}

/** What the filter reads about the conversation an output arrived in, besides the output itself. */
export interface AnsweredPhraseOutputContext {
  /**
   * The adapter emits deltas with no continuation hints (Claude json-stream and tmux): every output continues the text before it, unless
   * it starts a new paragraph (`startsNewParagraph`, the tmux scrape).
   */
  isDeltaStream: boolean;
  /** The bot marked that the next text opens a message of its own (a forwarded prompt, a turn end). */
  isNewMessageMarked: boolean;
}

/** What the filter does through the bot. */
export interface AnsweredPhraseFilterPorts<K> {
  /** The conversation's identity, a map key. */
  getKeyId: (key: K) => string;
  /** Post `text` as the agent's output, with `meta` (the rest of the output path). */
  deliver: (key: K, text: string, meta: OutboundHints | undefined) => void;
  /** The phrase was hidden: `text` is what the agent wrote, `meta` what came with it. */
  onHidden: (key: K, text: string, meta: OutboundHints | undefined) => void;
}

/** The filter as the bot uses it. */
export interface AnsweredPhraseFilter<K> {
  /** An agent output on its way to the topic: post it, hide it, or hold it until it is known what it is. */
  accept: (key: K, text: string, meta: OutboundHints | undefined, context: AnsweredPhraseOutputContext) => void;
  /**
   * A boundary of the agent's text (a tool's status, the landing before a send's or answer's own messages, a question, json-stream's
   * turn end, a teardown): a held text is settled — hidden when it
   * is the phrase, else posted — and the next output opens a message of its own.
   */
  settle: (key: K) => void;
  /** A graceful shutdown: every held text of every conversation is settled now, so it joins the shutdown's final send attempt. */
  settleAll: () => void;
  /** The text of the conversation that is held: the agent's backend gave it out, and it is not on its way to the topic yet. */
  getHeldText: (key: K) => string | null;
}

interface HeldText<K> {
  key: K;
  text: string;
  meta: OutboundHints | undefined;
  timer: ReturnType<typeof setTimeout>;
}

/** @description The hints of a held text joined with a later part: the first part's (where the text starts), plus what the later one says of the end — a final frame's mark, the place in the history. */
function joinHints(first: OutboundHints | undefined, next: OutboundHints | undefined): OutboundHints | undefined {
  if (!next?.isFinal && !next?.position) return first;
  return { ...first, ...(next.isFinal ? { isFinal: true } : {}), ...(next.position ? { position: next.position } : {}) };
}

/**
 * @description The filter over its ports (see the module header). Per conversation it keeps at most one held text and whether text was
 * shown since the last boundary.
 */
export function createAnsweredPhraseFilter<K>(ports: AnsweredPhraseFilterPorts<K>): AnsweredPhraseFilter<K> {
  const heldTexts = new Map<string, HeldText<K>>();
  /** Conversations whose text since the last boundary already reached the output path (or is held): a next part continues it. */
  const midTextKeyIds = new Set<string>();

  function release(keyId: string, held: HeldText<K>): void {
    clearTimeout(held.timer);
    heldTexts.delete(keyId);
    if (checkIsAnsweredPhraseText(held.text)) ports.onHidden(held.key, held.text, held.meta);
    else ports.deliver(held.key, held.text, held.meta);
  }

  /** A text that starts a message: posted, hidden, or held, by what it is. */
  function place(key: K, keyId: string, text: string, meta: OutboundHints | undefined): void {
    const match = classifyAnsweredPhraseText(text);
    if (match === 'other') {
      ports.deliver(key, text, meta);
      return;
    }
    const timer = setTimeout(() => {
      const held = heldTexts.get(keyId);
      if (held) release(keyId, held);
    }, answeredPhraseHoldMs);
    timer.unref?.();
    const held: HeldText<K> = { key, text, meta, timer };
    heldTexts.set(keyId, held);
    // A final frame: nothing more comes.
    if (meta?.isFinal) release(keyId, held);
  }

  function accept(key: K, text: string, meta: OutboundHints | undefined, context: AnsweredPhraseOutputContext): void {
    const keyId = ports.getKeyId(key);
    const held = heldTexts.get(keyId);
    const isContinuing = meta?.startsNewMessage !== true
      && getGroupDeltaContinuation(meta?.isContinuation === true, context.isDeltaStream, meta?.startsNewParagraph === true);
    // A one-shot block is whole: what was held before it is settled, and the block itself is hidden or posted at once.
    if (meta?.isComplete) {
      if (held) release(keyId, held);
      if (checkIsAnsweredPhraseText(text)) ports.onHidden(key, text, meta);
      else ports.deliver(key, text, meta);
      return;
    }
    if (held && isContinuing) {
      clearTimeout(held.timer);
      heldTexts.delete(keyId);
      place(key, keyId, held.text + text, joinHints(held.meta, meta));
      return;
    }
    // A message of its own follows: the held text is whole.
    if (held) release(keyId, held);
    const isStartingMessage = !midTextKeyIds.has(keyId) || context.isNewMessageMarked || !isContinuing;
    midTextKeyIds.add(keyId);
    if (isStartingMessage) place(key, keyId, text, meta);
    else ports.deliver(key, text, meta);
  }

  function settle(key: K): void {
    const keyId = ports.getKeyId(key);
    const held = heldTexts.get(keyId);
    if (held) release(keyId, held);
    midTextKeyIds.delete(keyId);
  }

  function settleAll(): void {
    for (const [keyId, held] of [...heldTexts]) release(keyId, held);
    midTextKeyIds.clear();
  }

  return { accept, settle, settleAll, getHeldText: (key) => heldTexts.get(ports.getKeyId(key))?.text ?? null };
}
