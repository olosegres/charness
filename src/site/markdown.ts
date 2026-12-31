/**
 * The Markdown of the site's pages: `marked` with raw HTML shown as text, links resolved by the page that holds them and short commands
 * kept on one line. Pure.
 */
import { Marked, type Token, type Tokens } from 'marked';
import { longestUnbrokenCode } from './siteFacts';

export interface MarkdownImage {
  src: string;
  alt: string;
}

export interface MarkdownRules {
  /** The address a link points at; `null` shows its text without a link. */
  resolveLink: (href: string) => string | null;
  /** The `<img>` of a picture; without it a picture is shown as its description. */
  renderImage?: (image: MarkdownImage) => string;
}

export interface MarkdownRenderer {
  renderBlocks: (markdown: string) => string;
  renderInline: (markdown: string) => string;
}

const webAddressPattern = /^https?:/i;
const webAddressWithSlashesPattern = /^https?:\/\//i;
const mailAddressPattern = /^mailto:/i;
const schemePattern = /^[a-z][a-z0-9+.-]*:/i;
/** Where a browser breaks a command across lines: at a space and after a hyphen. */
const lineBreakPattern = /[\s-]/;
/** The words of a line; a command and a link are one word, whatever spaces they hold. */
const markdownWordPattern = /(?:`[^`]*`|\[[^\]]*\]\([^)]*\)|\S)+/g;
const linkMarkupPattern = /\[([^\]]*)\]\([^)]*\)/g;
/** What must not stand right before «…». */
const danglingPunctuationPattern = /[\s,;:(–—-]+$/;

/** `href` as a browser reads it: without tabs and line ends, and without spaces and control characters ahead of it. */
function getBrowserAddress(href: string): string {
  return href.replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+/, '');
}

/** @description Whether a link is an HTTP(S) address, however loosely written: what the pages link out to and `check` asks for. */
export function checkIsWebAddress(href: string): boolean {
  return webAddressPattern.test(getBrowserAddress(href));
}

/** `external`: a web or mail address; `relative`: a path or an anchor; `unsafe`: another scheme or `//host`, never linked. */
export function getLinkKind(href: string): 'external' | 'relative' | 'unsafe' {
  const address = getBrowserAddress(href);
  if (checkIsWebAddress(address) || mailAddressPattern.test(address)) return 'external';
  return schemePattern.test(address) || address.startsWith('//') ? 'unsafe' : 'relative';
}

/**
 * A web address short of its slashes (`https:/host`) is written out whole, as `check` asks for it: a browser would read it
 * on an `https` page as a path of the site. One that is no address stays as written, for `check` to name.
 */
function getLinkedAddress(href: string): string {
  const isShort = checkIsWebAddress(href) && !webAddressWithSlashesPattern.test(getBrowserAddress(href));
  return isShort && URL.canParse(href) ? new URL(href).href : href;
}

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/**
 * @description One line of markdown cut at a word to at most `maxLength` shown characters, «…» included; a command or a link is kept
 * whole or left out. A line that fits is given back as it is.
 */
export function shortenMarkdownLine(line: string, maxLength: number): string {
  const words = (line.match(markdownWordPattern) ?? []).map((text) => ({ text, length: text.replace(linkMarkupPattern, '$1').replaceAll('`', '').length }));
  const getLength = (shown: typeof words): number => shown.reduce((sum, word) => sum + word.length, 0) + shown.length - 1;
  if (getLength(words) <= maxLength) return line;
  const kept = words.filter((_word, index) => getLength(words.slice(0, index + 1)) < maxLength);
  return `${kept.map((word) => word.text).join(' ').replace(danglingPunctuationPattern, '')}…`;
}

/** @description A command on one line when it is short; a longer one breaks at its spaces only, never after the hyphens of `--user`. */
function renderCommand(text: string): string {
  const renderUnbroken = (tag: string, part: string): string => `<${tag} class="unbroken">${escapeHtml(part)}</${tag}>`;
  const checkIsKept = (part: string): boolean => part.length <= longestUnbrokenCode && lineBreakPattern.test(part);
  if (checkIsKept(text)) return renderUnbroken('code', text);
  return `<code>${text.split(' ').map((word) => (checkIsKept(word) ? renderUnbroken('span', word) : escapeHtml(word))).join(' ')}</code>`;
}

/** A top-level block of a text and the line it starts on. */
export interface MarkdownBlock {
  token: Token;
  line: number;
}

/** @description The top-level blocks of `markdown`, whose first line is line `firstLine` of its file. */
export function getMarkdownBlocks(markdown: string, firstLine: number): MarkdownBlock[] {
  let line = firstLine;
  return new Marked({ gfm: true }).lexer(markdown).map((token) => {
    const block = { token, line };
    line += token.raw.split('\n').length - 1;
    return block;
  });
}

/** @description A token and every token inside it. */
export function findTokens(token: Token): Token[] {
  const found: Token[] = [];
  new Marked({ gfm: true }).walkTokens([token], (child) => {
    found.push(child);
  });
  return found;
}

/** The tokens inside a token, in the order they are written. */
function getChildTokens(token: Token): Token[] {
  if (token.type === 'list') return (token as Tokens.List).items;
  if (token.type === 'table') {
    const { header, rows } = token as Tokens.Table;
    return [...header, ...rows.flat()].flatMap((cell) => cell.tokens);
  }
  return 'tokens' in token ? (token.tokens ?? []) : [];
}

/** Text in which a link written out is only shown, never followed. */
const literalTokenTypes = new Set(['code', 'codespan', 'html', 'def']);

/**
 * @description Every link of `markdown` (whose first line is line `firstLine` of its file) in the order written, as a page shows
 * its address (a short web address written out), with the line it is written on. Each occurrence has its own place: the search
 * moves past every link and every piece of code it has read.
 */
export function getLinkPlaces(markdown: string, firstLine: number): { href: string; line: number }[] {
  return getMarkdownBlocks(markdown, firstLine).flatMap((block) => {
    const { raw } = block.token;
    let position = 0;
    /**
     * Where `text` starts in the block, from the last place read on, and reading is moved past it; line by line, since a list
     * and a quotation strip the start of each line from their own text. `-1` when none of it is found.
     */
    const readPast = (text: string): number => {
      let start = -1;
      for (const part of text.split('\n')) {
        const needle = part.trim();
        const index = raw.indexOf(needle, position);
        if (needle === '' || index < 0) continue;
        if (start < 0) start = index;
        position = index + needle.length;
      }
      return start;
    };
    const places: { href: string; line: number }[] = [];
    const visit = (token: Token): void => {
      if (token.type === 'link') {
        const start = readPast(token.raw);
        const line = block.line + raw.slice(0, Math.max(0, start)).split('\n').length - 1;
        places.push({ href: getLinkedAddress((token as Tokens.Link).href), line });
      } else if (literalTokenTypes.has(token.type)) {
        readPast(token.raw);
      } else {
        for (const child of getChildTokens(token)) visit(child);
      }
    };
    visit(block.token);
    return places;
  });
}

export function createMarkdownRenderer(rules: MarkdownRules): MarkdownRenderer {
  const marked = new Marked({
    gfm: true,
    renderer: {
      html: ({ text }: Tokens.HTML | Tokens.Tag) => escapeHtml(text),
      codespan: ({ text }: Tokens.Codespan) => renderCommand(text),
      link({ href, tokens }: Tokens.Link) {
        const text = this.parser.parseInline(tokens);
        const address = rules.resolveLink(href);
        return address === null ? text : `<a href="${escapeHtml(getLinkedAddress(address))}">${text}</a>`;
      },
      image: ({ href, text }: Tokens.Image) => (rules.renderImage ? rules.renderImage({ src: href, alt: text }) : escapeHtml(text)),
    },
  });
  return {
    renderBlocks: (markdown) => marked.parse(markdown, { async: false }),
    renderInline: (markdown) => marked.parseInline(markdown, { async: false }),
  };
}
