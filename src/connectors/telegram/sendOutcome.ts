import type { GroupOutputSendResult } from '../../utils/groupOutputBacklog';
import type { ThreadMessageEdit } from './commands/botCore';
import type { MessageChunkSendOutcome } from '../../utils/messageSendService';
import { missingFailureReason } from './telegramFailureRetry';
import { getLastChunkAsWritten } from './messageSplit';
import { countLandedText, countLetters, getTextBehindLanded, type LandedText } from '../../utils/shownAnswers';

/**
 * @description How a send to a topic ended: `sent` with the message id (`isReplyLost`, set only when true: asked to be a reply, it
 * landed as a plain message); `failed` — it did not land, and `isRetryable` says
 * whether trying again later may help (a 429, a 5xx, no answer from the network) or not (a closed topic, another 4xx), and `isForbidden`
 * (set only when true) that Telegram answered 403 — the bot may not write to that chat at all (see `checkIsForbiddenError`);
 * `isPossiblyLanded` (set only when true) that the connection broke once the request could be on its way, so the message may be in
 * the topic after all: the output backlog sends such a one again rather than lose it, a batch reports it ({@link getMessageChunkOutcome});
 * `isCancelled` (set only when true) that the message was never asked of Telegram: the caller's signal aborted first, or it is
 * a message of an answer whose turn came too late in a stop (`rateLimiter.ts` `SendNotStartedError`);
 * `unknown` — the Bot API did not answer within the send queue's deadline (`rateLimiter.ts` `SendOutcomeUnknownError`): the
 * message may or may not be in the topic, so it must NOT be sent again. `reason` is what Telegram or the connection said.
 */
export type ThreadSendOutcome =
  | { kind: 'sent'; messageId: number; isReplyLost?: boolean }
  | { kind: 'failed'; isRetryable: boolean; isForbidden?: boolean; isPossiblyLanded?: boolean; isCancelled?: boolean; reason?: string }
  | { kind: 'unknown'; reason?: string };

/**
 * @description Whether a message asked to be a reply to `replyToMessageId` was sent without that link. Decided by the id the answer
 * names, not by whether it names one: in a forum topic the Bot API puts the topic's ROOT message in `reply_to_message` of every plain
 * post (its server's `get_implicit_reply_to_message_id`), so a deleted target would read as linked.
 */
export function checkIsReplyLost(sentMessage: { reply_to_message?: { message_id: number } }, replyToMessageId: number): boolean {
  return sentMessage.reply_to_message?.message_id !== replyToMessageId;
}

/**
 * @description The outcome of one message of a batch (`send_messages_to_user`, an answer), which is reported to the agent and sent again
 * only when it certainly did not land: a failure that may have landed is `unknown` here.
 */
export function getMessageChunkOutcome(outcome: ThreadSendOutcome): MessageChunkSendOutcome {
  if (outcome.kind === 'sent') return outcome;
  if (outcome.kind === 'failed' && outcome.isCancelled) return { kind: 'cancelled' };
  const reason = outcome.reason ?? missingFailureReason;
  if (outcome.kind === 'unknown' || outcome.isPossiblyLanded) return { kind: 'unknown', reason };
  return { kind: 'failed', isRetryable: outcome.isRetryable, reason };
}

/**
 * @description How an edit of a topic message ended, with `unknown` as for a send: it may or may not be applied. `failedForNow`: Telegram
 * asked to wait or could not be reached, or a stop does not begin it any more; the message stands as it did, and may take the edit later.
 */
export type ThreadEditOutcome = ThreadMessageEdit | 'failedForNow' | 'unknown';

/**
 * @description What an edit whose outcome is unknown means to the bot's callers: made. A caller answers a FAILED edit by posting
 * the content anew (a status or thinking frame gets a new message, a screen is posted again, the output flush sends the text
 * fresh) — and if the edit did land, the topic would then show it twice. A missed edit is the smaller harm: the next edit of
 * the same message rewrites it whole.
 */
export function getCallerEditResult(outcome: ThreadEditOutcome): ThreadMessageEdit {
  if (outcome === 'unknown') return 'edited';
  return outcome === 'failedForNow' ? 'failed' : outcome;
}

/** @description The message the topic's output continues: what the next continuation edits, and the text it appends to. */
export interface OutputMessageCursor {
  lastMessageId: number | null;
  lastMessageText: string | null;
}

/** @description The two Bot API moves of one output flush, bound to a topic by the bot. */
export interface OutputChunkPorts {
  /** Edit the last message to `chunk` (a continuation that grows it in place). */
  editLastMessage: (messageId: number, chunk: string) => Promise<ThreadEditOutcome>;
  /** Send `chunk` as a message of its own. */
  sendChunk: (chunk: string) => Promise<ThreadSendOutcome>;
  /** New text of the flush is in the topic (or may be), and `cursor` stands on its message: told after every message, a crash may follow. */
  onLanded?: (landed: LandedText) => void;
  /** The new text of the flush: the chunks were cut from it, behind what the message showed already when the first one is an edit. What
   *  could not be sent is told from it. */
  newText: string;
}

/**
 * @description Land the chunks of one output flush (`getOutputFlushPlan`), in order, updating `cursor`. When `isFirstChunkAnEdit`
 * the first chunk grows the last message in place; an edit that failed sends every chunk fresh instead (the message was deleted,
 * say), but an edit whose outcome is UNKNOWN counts as made — sent fresh, the text could appear twice. One that failed FOR NOW is made
 * once more; then the new words are the remainder, still words of that message: sent fresh, what it shows would stand there twice. A chunk that FAILS stops
 * the run (the cooldown would drop the rest too) and the rest is the remainder, a code block it was cut in opened again, with whether
 * trying it again may help (the backlog puts it back, or drops it when Telegram refused it for good). A chunk whose outcome is UNKNOWN counts as sent
 * and is never sent again; the next text opens a message of its own, since the message it would continue is not known.
 */
export async function sendOutputChunks(
  chunks: string[],
  isFirstChunkAnEdit: boolean,
  cursor: OutputMessageCursor,
  ports: OutputChunkPorts,
): Promise<GroupOutputSendResult> {
  let startIndex = 0;
  // An edit's text begins with what the message showed already.
  const shownText = isFirstChunkAnEdit ? (cursor.lastMessageText ?? '') : '';
  const wholeText = shownText + ports.newText;
  let shownLetterCount = countLetters(shownText);
  const getCursorText = (index: number): string =>
    index === chunks.length - 1 ? getLastChunkAsWritten(chunks, wholeText) : chunks[index];
  const reportLanded = (index: number): void => {
    // The fence added to the last chunk is not the text's own: its own may still come.
    const text = getCursorText(index);
    const landed = countLandedText(text, shownLetterCount);
    shownLetterCount = Math.max(0, shownLetterCount - countLetters(text));
    ports.onLanded?.(landed);
  };
  if (isFirstChunkAnEdit && cursor.lastMessageId !== null) {
    let editOutcome = chunks[0] === cursor.lastMessageText ? 'edited' : await ports.editLastMessage(cursor.lastMessageId, chunks[0]);
    // A new message is tried twice as well (`replyChunkDetailed`): a stop's only attempt has no retry behind it.
    if (editOutcome === 'failedForNow') editOutcome = await ports.editLastMessage(cursor.lastMessageId, chunks[0]);
    if (editOutcome === 'failedForNow') return { unsentRemainder: ports.newText, isRetryable: true, isContinuation: true };
    if (editOutcome === 'edited' || editOutcome === 'unknown') {
      cursor.lastMessageText = getCursorText(0);
      startIndex = 1;
      reportLanded(0);
    }
  }
  for (let index = startIndex; index < chunks.length; index++) {
    const outcome = await ports.sendChunk(chunks[index]);
    if (outcome.kind === 'failed') {
      // Cut from the agent's own text, not joined from the chunks: these carry the fences the split added.
      return { unsentRemainder: getTextBehindLanded(wholeText, chunks.slice(0, index)), isRetryable: outcome.isRetryable };
    }
    if (outcome.kind === 'sent') {
      cursor.lastMessageId = outcome.messageId;
      cursor.lastMessageText = getCursorText(index);
    } else {
      cursor.lastMessageId = null;
      cursor.lastMessageText = null;
    }
    reportLanded(index);
  }
  return { unsentRemainder: null };
}
