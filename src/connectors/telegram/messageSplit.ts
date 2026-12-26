/**
 * @description Split agent output into Telegram-sized chunks, keeping
 * ```` ``` ```` code fences valid across chunk boundaries.
 *
 * Pure, with one pure helper, so it stays unit-testable without booting Telegraf
 * (importing `bot.ts` constructs a `Telegraf` instance at module load, which
 * needs a real token). Both the durable-output and status paths in `bot.ts`
 * route through {@link splitMessage}.
 */

import { checkIsInCodeBlock, getCodeBlockState, openCodeBlockAgain, outsideCodeBlocks, type CodeBlockState } from '../../utils/codeBlocks';

/** Telegram caps a message at 4096 chars; we leave headroom for markdown noise. */
export const MAX_MESSAGE_LEN = 4000;

/** Telegram's hard per-message limit. A rendered chunk that crosses this is
 *  rejected with a 400 "message is too long". */
export const TELEGRAM_HARD_LIMIT = 4096;

/**
 * Margin reserved below {@link TELEGRAM_HARD_LIMIT} when splitting by rendered
 * length. The render-aware check runs on a candidate chunk BEFORE
 * {@link rebalanceFences}, which can still GROW the rendered output: closing an
 * open fence at the cut and reopening one at the next chunk's start wraps bare
 * text into an extra `<pre><code>…</code></pre>`. That wrapper adds
 * `<pre><code>` (11) + `</code></pre>` (13) = 24 rendered chars; we round up to
 * leave slack so a post-rebalance chunk can never cross the hard limit.
 */
export const RENDERED_REBALANCE_MARGIN = 32;

/** Effective rendered cap a candidate chunk must fit under so it still fits the
 *  hard limit after {@link rebalanceFences} may add fence wrappers. */
export const RENDERED_CHUNK_CAP = TELEGRAM_HARD_LIMIT - RENDERED_REBALANCE_MARGIN;

/**
 * Smallest source slice the render-aware back-off may shrink a chunk to. Guards
 * against an infinite loop / empty chunk when a single un-splittable token
 * renders huge (e.g. one very long word full of escapable `< & >`): once the
 * candidate is this short we stop backing off and emit it even if it still
 * measures over the cap, so the split always makes forward progress.
 */
export const MIN_RENDER_AWARE_CHUNK_LEN = 1;

const addedFenceClose = '\n```';

/** Behind a cut: the line break it was made at is gone. */
const insideCodeBlock: CodeBlockState = { isInBlock: true, lineInProgress: '' };

/**
 * @description Re-balance ```` ``` ```` fences across chunk boundaries. A tool
 * diff / output (fenced by the Claude adapter) can exceed the chunk size; cut
 * mid-fence, the first chunk has an unclosed fence and the next an orphan
 * closer, so `renderAgentHtml` renders literal ```` ``` ```` instead of a
 * `<pre>`. Closing an open fence at the cut and reopening it at the start of
 * the next chunk keeps every chunk independently valid. A block cut right
 * before its closing fence is not reopened to stay empty (`codeBlocks.ts`), and
 * a chunk of white space alone is no message ({@link getLastChunkAsWritten}).
 * No-op for text with balanced (or no) fences. Counts only line-start fences
 * (block fences).
 */
export function rebalanceFences(chunks: string[]): string[] {
  let isInBlock = false;
  const balanced: string[] = [];
  for (const chunk of chunks) {
    const before = isInBlock ? insideCodeBlock : outsideCodeBlocks;
    const text = isInBlock ? openCodeBlockAgain(chunk, before) : chunk;
    isInBlock = checkIsInCodeBlock(getCodeBlockState(chunk, before));
    // Nothing is left of a chunk that only closed the block: the chunk before is closed already.
    if (text.trim() !== '') balanced.push(isInBlock ? `${text}${addedFenceClose}` : text);
  }
  return balanced;
}

/** The same lines as `codeBlocks.ts` takes for a fence. */
const blockFenceLineRe = /^[^\S\n]*`{3,}[^`\n]*$/gm;

/** @description The line that opened the code block `text` ends inside of (`` ```js ``), `null` when it ends outside of one. */
export function getOpenFenceLine(text: string): string | null {
  const fences = text.match(blockFenceLineRe) ?? [];
  return fences.length % 2 === 1 ? fences[fences.length - 1].trim() : null;
}

/**
 * @description The last of the `chunks` the whole of `sourceText` was cut into, as the text has it: more text is appended to it.
 * - Without the fence {@link rebalanceFences} closed it with: behind that fence, the rest of the block would stand outside of it. A fence is
 *   added only where a text that was cut ends inside of a block; any other one at the end is the text's own.
 * - With the line breaks the text ends with, which the cut may have left out: without them the next words would go on in the last line,
 *   behind a closing fence even hidden, as a part of it.
 */
export function getLastChunkAsWritten(chunks: string[], sourceText: string): string {
  const lastChunk = chunks[chunks.length - 1];
  const isCut = lastChunk !== sourceText;
  const isFenceAdded = isCut && getOpenFenceLine(sourceText) !== null && lastChunk.endsWith(addedFenceClose);
  const writtenChunk = isFenceAdded ? lastChunk.slice(0, -addedFenceClose.length) : lastChunk;
  return `${writtenChunk.trimEnd()}${sourceText.slice(sourceText.trimEnd().length)}`;
}

/**
 * @description Split agent text into Telegram-sized chunks.
 *
 * Without `measureRendered` the cut is purely SOURCE-length based (newline
 * preferred) — exactly the legacy behaviour. With `measureRendered` the split
 * is RENDER-AWARE: `renderAgentHtml` inflates the source (HTML-escaping
 * `& < >`, adding `<b>`/`<pre>` tags), so a 4000-char source chunk can render
 * past Telegram's 4096 cap. The caller injects the measure (keeping this module
 * dependency-free); each candidate chunk is shrunk until its rendered length
 * fits {@link RENDERED_CHUNK_CAP}, which leaves margin for the fence wrappers
 * {@link rebalanceFences} may still add afterwards.
 *
 * @param measureRendered Maps a candidate source chunk to its rendered length.
 *   Omitted → source-length splitting, byte-identical to the legacy output.
 */
export function splitMessage(
  text: string,
  maxLen: number = MAX_MESSAGE_LEN,
  measureRendered?: (chunk: string) => number,
): string[] {
  if (text.length <= maxLen && (!measureRendered || measureRendered(text) <= RENDERED_CHUNK_CAP)) {
    return [text];
  }
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (
      remaining.length <= maxLen &&
      (!measureRendered || measureRendered(remaining) <= RENDERED_CHUNK_CAP)
    ) {
      parts.push(remaining);
      break;
    }
    const cutAt = getChunkCutAt(remaining, maxLen, measureRendered);
    parts.push(remaining.slice(0, cutAt));
    remaining = remaining.slice(cutAt).replace(/^\n/, '');
  }
  return rebalanceFences(parts);
}

/**
 * @description Choose the source index to cut `remaining` at for the next
 * chunk. Starts from the newline-preferred SOURCE boundary (legacy behaviour),
 * then — only when a render measure is supplied — retreats while the rendered
 * candidate exceeds {@link RENDERED_CHUNK_CAP}: first to the previous newline,
 * then shrinking progressively. A floor of {@link MIN_RENDER_AWARE_CHUNK_LEN}
 * guarantees forward progress (never an empty chunk, never an infinite loop)
 * even for a single un-splittable escapable-heavy token.
 */
function getChunkCutAt(
  remaining: string,
  maxLen: number,
  measureRendered?: (chunk: string) => number,
): number {
  let cutAt = maxLen;
  const lastNewline = remaining.lastIndexOf('\n', maxLen);
  if (lastNewline > maxLen * 0.5) cutAt = lastNewline;
  if (!measureRendered) return cutAt;

  while (cutAt > MIN_RENDER_AWARE_CHUNK_LEN && measureRendered(remaining.slice(0, cutAt)) > RENDERED_CHUNK_CAP) {
    // Prefer retreating to the previous newline (keeps lines intact); if there
    // is none within the candidate, halve the slice to shrink it geometrically.
    const previousNewline = remaining.lastIndexOf('\n', cutAt - 1);
    cutAt = previousNewline > MIN_RENDER_AWARE_CHUNK_LEN ? previousNewline : Math.floor(cutAt / 2);
  }
  return Math.max(cutAt, MIN_RENDER_AWARE_CHUNK_LEN);
}
