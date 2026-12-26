/**
 * @description Render the agent adapters' "markdown-ish" output
 * (`*bold*`, `**bold**`, `# headings`, `` `inline` ``, ```` ```fenced``` ````,
 * `[text](url)`) into Telegram **HTML**.
 *
 * Why HTML instead of the legacy Markdown path: Telegram's classic Markdown
 * drops the WHOLE message to unformatted plain text on a single stray `*` or
 * an unbalanced backtick — this is the live "git diff shows literal ``` ``` ```
 * ``` characters" bug. HTML's only specials are `& < >`, so lone punctuation is
 * inert and fenced code / diffs render as real monospaced blocks.
 *
 * Used ONLY for streamed agent output + status frames. Bot-authored `t(...)`
 * templates keep their legacy Markdown rendering — they don't have the bug.
 * Both adapters (Claude + OpenCode) share this single render path.
 */

import { closeCodeBlock } from '../../utils/codeBlocks';
import { renderMarkdownTables } from '../../utils/markdownTableRender';
import { renderAsteriskEmphasis } from './renderAsteriskEmphasis';

/** HTML-escape the three characters Telegram's HTML parse_mode treats as
 *  special. Nothing else needs escaping in HTML text nodes / code spans. */
export function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * @name AgentFrame
 * @description A text of the agent as the two forms it can go out in: `html` for `parse_mode: 'HTML'`, and `plain` — the source
 * text, no markup — for the send or edit Telegram falls back to when it refuses the markup. Used where the text is HELD before
 * it is sent (the thinking coalescer keeps its pending frame as one value, so the twin cannot be lost on the way); the sites
 * that render and send in one step pair `renderAgentHtml(text)` with `text` by hand.
 */
export interface AgentFrame {
  html: string;
  plain: string;
}

/** @description The HTML of an agent text with the text itself as its plain twin (see {@link AgentFrame}). */
export function renderAgentFrame(text: string): AgentFrame {
  return { html: renderAgentHtml(text), plain: text };
}

// Matchers for the adapter's "markdown-ish" intermediate. Hoisted so they
// aren't recompiled per chunk; `g`-flag regexes are stateful, so every use
// goes through `String.replace` (which resets `lastIndex`), never `.exec`.
const FENCE_REGEX = /```([^\n`]*)\n?([\s\S]*?)```/g;
const INLINE_CODE_REGEX = /`([^`\n]+)`/g;
const LINK_REGEX = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;
// Markdown ATX headings (`#`…`######` + text). Telegram has no heading
// element, so render the line as bold — the established convention. Anchored
// to line start with the `m` flag, so a `#` mid-line stays literal.
const HEADING_REGEX = /^#{1,6}\s+(.+)$/gm;
const PLACEHOLDER_REGEX = /\x00(\d+)\x00/g;
/**
 * C0 control chars except `\n` and `\t`. They never belong in a Telegram
 * message, and a stray `\x00` would collide with the placeholder sentinel
 * `\x00N\x00` and resurrect a wrong / `undefined` span — strip up front.
 */
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/** @description Drop the C0 control characters a Telegram message never carries (keeps `\n` and `\t`). */
export function stripControlChars(text: string): string {
  return text.replace(CONTROL_CHARS_REGEX, '');
}

/** Code spans taken out of a text, so that no other rule reaches inside them, and put back as ready HTML at the end. */
interface CodeStash {
  /** Keep `html` and return the placeholder that stands for it. */
  add(html: string): string;
  restore(html: string): string;
}

function createCodeStash(): CodeStash {
  const spans: string[] = [];
  return {
    add: (html) => {
      spans.push(html);
      return `\x00${spans.length - 1}\x00`;
    },
    restore: (html) => html.replace(PLACEHOLDER_REGEX, (match, idx: string) => spans[Number(idx)] ?? match),
  };
}

/**
 * @description The HTML of an agent text that shows only its emphasis: code keeps its backticks, links and headings stay as typed.
 * For the lines of a question, whose layout is the bot's own.
 */
export function renderAgentEmphasisHtml(text: string): string {
  const stash = createCodeStash();
  const work = stripControlChars(text).replace(INLINE_CODE_REGEX, (code) => stash.add(escapeHtmlText(code)));
  return stash.restore(renderAsteriskEmphasis(work, escapeHtmlText));
}

/**
 * Code spans are protected first (stashed as placeholders) so prose-level
 * bold/link substitution can't reach inside them, then bold is marked and
 * everything is HTML-escaped, then links are applied to the escaped prose (so
 * the tags we insert are not themselves escaped, and a lone `*`/backtick in
 * prose stays literal instead of breaking the parse).
 */
export function renderAgentHtml(text: string): string {
  const stash = createCodeStash();

  // 0. Drop control chars up front so the placeholder sentinel we add in
  //    `stash` is the only `\x00` left to restore in step 5. A code block whose
  //    end is not here (still being written, or cut) is shown as one all the same.
  const cleanText = stripControlChars(text);
  const closedText = closeCodeBlock(cleanText);
  const source = closedText.trim() === '' ? cleanText : closedText;

  // 0.5. Rewrite raw GFM markdown tables (mostly from OpenCode) into a readable
  //    form: narrow tables become a ```-fenced box (→ <pre> below), wide ones
  //    become plain "field: value" lines. Fence-aware + leaves non-table text
  //    untouched, so the downstream passes are unchanged.
  const withTables = renderMarkdownTables(source);

  // 1. Fenced blocks first — they contain the backticks inline code would
  //    otherwise mis-match. Escape only `& < >` inside code.
  let work = withTables.replace(FENCE_REGEX, (_match, info: string, body: string) => {
    // The info string's first token is the language (CommonMark); ignore any
    // trailing metadata. Escape `"` too, or it would break the class attribute.
    const language = info.trim().split(/\s+/)[0] ?? '';
    const cls = language
      ? ` class="language-${escapeHtmlText(language).replace(/"/g, '&quot;')}"`
      : '';
    return stash.add(`<pre><code${cls}>${escapeHtmlText(body.replace(/\n$/, ''))}</code></pre>`);
  });

  // 2. Inline code.
  work = work.replace(INLINE_CODE_REGEX, (_match, body: string) =>
    stash.add(`<code>${escapeHtmlText(body)}</code>`),
  );

  // 3. Bold, and the escaping of the remaining prose.
  work = renderAsteriskEmphasis(work, escapeHtmlText);

  // 4. Links + headings on the escaped prose. Label/URL are already
  //    escaped by step 3, so we only additionally guard `"` in the href
  //    attribute.
  work = work.replace(LINK_REGEX, (_match, label: string, url: string) =>
    `<a href="${url.replace(/"/g, '&quot;')}">${label}</a>`,
  );
  // Headings after bold/links: a heading line may already carry `<b>` from the
  // bold pass; Telegram accepts nested `<b>`, so no special-casing needed.
  work = work.replace(HEADING_REGEX, '<b>$1</b>');

  // 5. Restore the stashed code spans (already valid HTML — do not re-escape).
  return stash.restore(work);
}
