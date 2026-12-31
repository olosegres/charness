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

function checkIsLink(token: Token): token is Tokens.Link {
  return token.type === 'link';
}

/**
 * @description The line of the first link of `markdown` that a page shows as `href`, however it is written there (a short web
 * address is shown written out); `null` when no link of the text is shown so.
 */
export function findLinkLine(markdown: string, firstLine: number, href: string): number | null {
  for (const block of getMarkdownBlocks(markdown, firstLine)) {
    const link = findTokens(block.token).filter(checkIsLink).find((token) => getLinkedAddress(token.href) === href);
    if (!link) continue;
    // The whole link first: its address alone could stand in a code span above it. A list strips the indent off its own text.
    const offset = [link.raw, link.href].map((needle) => block.token.raw.indexOf(needle)).find((index) => index >= 0) ?? 0;
    return block.line + block.token.raw.slice(0, offset).split('\n').length - 1;
  }
  return null;
}

export function createMarkdownRenderer(rules: MarkdownRules): MarkdownRenderer {
  const marked = new Marked({
    gfm: true,
    renderer: {
      html: ({ text }: Tokens.HTML | Tokens.Tag) => escapeHtml(text),
      codespan({ text }: Tokens.Codespan) {
        const isUnbroken = text.includes(' ') && text.length <= longestUnbrokenCode;
        return `<code${isUnbroken ? ' class="unbroken"' : ''}>${escapeHtml(text)}</code>`;
      },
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
