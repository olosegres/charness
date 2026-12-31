/**
 * The start tags of a page, read as a browser reads them as far as the site's checks need: comments and the content of raw-text
 * elements hold no tags, what stands in a `<template>` is inert, the head ends where content of the body begins, and attribute
 * values are decoded. Not a full HTML parser: it reads the markup these pages are written in. Pure.
 */

export interface HtmlTag {
  /** Lowercase. */
  name: string;
  /** By lowercase name, the first of a repeated one, decoded. */
  attributes: ReadonlyMap<string, string>;
  /** The line the tag starts on. */
  line: number;
  isInHead: boolean;
  isInTemplate: boolean;
}

const commentPattern = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))/y;
/** `<!doctype …>`, `<?…>` and a `</` that names no tag: read over. */
const declarationPattern = /<(?:[!?]|\/(?![a-z]))[^>]*(?:>|$)/iy;
const tagStartPattern = /<(\/?)([a-z][^\s/>]*)/iy;
/** One attribute of a tag, or its closing `>`. */
const tagPartPattern = /[\s/]*(?:(>)|([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?)/y;
const textPattern = /<|[^<]+/y;
/** Numeric references, with their `;` or without, and the five XML names; any other name is left as written. */
const referencePattern = /&(?:#x([0-9a-f]+);?|#(\d+);?|(amp|lt|gt|quot|apos);)/gi;
const namedCharacters: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const lastCodePoint = 0x10ffff;
const replacementCharacter = '\uFFFD';
/** Elements whose content is text up to their end tag; `noscript` among them, as for a browser that runs scripts. */
const rawTextElements = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
const headElements = new Set(['html', 'head', 'base', 'basefont', 'bgsound', 'link', 'meta', 'title', 'noscript', 'noframes', 'style', 'template', 'script']);
const endTagsOpeningBody = new Set(['body', 'html', 'br']);
/** ASCII white space and a byte order mark: text that is not content. */
const blankTextPattern = /^[\t\n\f\r \uFEFF]*$/;

function decodeReferences(value: string): string {
  return value.replace(referencePattern, (_reference, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
    if (name !== undefined) return namedCharacters[name.toLowerCase()];
    const codePoint = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    return codePoint > 0 && codePoint <= lastCodePoint ? String.fromCodePoint(codePoint) : replacementCharacter;
  });
}

/** What `pattern` (sticky) matches of `html` at `position`. */
function matchAt(pattern: RegExp, html: string, position: number): RegExpExecArray | null {
  pattern.lastIndex = position;
  return pattern.exec(html);
}

/** The attributes of the tag whose name ends at `position`, and where the tag ends; `null` for a tag that never does. */
function readAttributes(html: string, position: number): { attributes: Map<string, string>; end: number } | null {
  const attributes = new Map<string, string>();
  let part = matchAt(tagPartPattern, html, position);
  while (part && part[1] === undefined) {
    const [, , name, double, single, bare] = part;
    const key = name.toLowerCase();
    if (!attributes.has(key)) attributes.set(key, decodeReferences(double ?? single ?? bare ?? ''));
    position = tagPartPattern.lastIndex;
    part = matchAt(tagPartPattern, html, position);
  }
  return part ? { attributes, end: tagPartPattern.lastIndex } : null;
}

/** Where the raw text of `name` that starts at `position` ends: at its end tag, else at the end of the page. */
function findRawTextEnd(html: string, name: string, position: number): number {
  const endTag = new RegExp(`</${name}(?=[\\s/>])`, 'ig');
  endTag.lastIndex = position;
  return endTag.exec(html)?.index ?? html.length;
}

export function getHtmlTags(html: string): HtmlTag[] {
  const tags: HtmlTag[] = [];
  let position = 0;
  let line = 1;
  let countedTo = 0;
  let templateDepth = 0;
  let isInHead = true;
  while (position < html.length) {
    const skipped = matchAt(commentPattern, html, position) ?? matchAt(declarationPattern, html, position);
    if (skipped) {
      position += skipped[0].length;
      continue;
    }
    const tag = matchAt(tagStartPattern, html, position);
    if (!tag) {
      const text = matchAt(textPattern, html, position)?.[0] ?? '';
      if (templateDepth === 0 && !blankTextPattern.test(text)) isInHead = false;
      position += text.length;
      continue;
    }
    const [opening, slash, tagName] = tag;
    const name = tagName.toLowerCase();
    const read = readAttributes(html, position + opening.length);
    if (!read) break;
    line += html.slice(countedTo, position).split('\n').length - 1;
    countedTo = position;
    position = read.end;
    if (slash) {
      if (name === 'template') templateDepth = Math.max(0, templateDepth - 1);
      else if (templateDepth === 0 && endTagsOpeningBody.has(name)) isInHead = false;
      continue;
    }
    if (templateDepth === 0 && !headElements.has(name)) isInHead = false;
    tags.push({ name, attributes: read.attributes, line, isInHead: isInHead && templateDepth === 0, isInTemplate: templateDepth > 0 });
    if (name === 'template') templateDepth += 1;
    else if (rawTextElements.has(name)) position = findRawTextEnd(html, name, position);
  }
  return tags;
}
