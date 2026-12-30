/**
 * The Markdown of the site's pages: `marked` with raw HTML shown as text, links resolved by the page that holds them and short commands
 * kept on one line. Pure.
 */
import { Marked, type Tokens } from 'marked';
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

const externalLinkPattern = /^(?:https?:|mailto:)/i;
const schemePattern = /^[a-z][a-z0-9+.-]*:/i;

/** `external`: a web or mail address; `relative`: a path or an anchor; `unsafe`: another scheme or `//host`, never linked. */
export function getLinkKind(href: string): 'external' | 'relative' | 'unsafe' {
  if (externalLinkPattern.test(href)) return 'external';
  return schemePattern.test(href) || href.startsWith('//') ? 'unsafe' : 'relative';
}

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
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
        return address === null ? text : `<a href="${escapeHtml(address)}">${text}</a>`;
      },
      image: ({ href, text }: Tokens.Image) => (rules.renderImage ? rules.renderImage({ src: href, alt: text }) : escapeHtml(text)),
    },
  });
  return {
    renderBlocks: (markdown) => marked.parse(markdown, { async: false }),
    renderInline: (markdown) => marked.parseInline(markdown, { async: false }),
  };
}
