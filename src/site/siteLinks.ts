/** Every link inside the site's HTML leads to a file of the site, and every anchor to an element of its page. Pure. */
import { checkIsWebAddress } from './markdown';
import { siteBaseUrl } from './siteFacts';

export interface BrokenLink {
  page: string;
  href: string;
}

const linkAttributePattern = /\s(?:href|src|srcset)="([^"]*)"/g;
const idPattern = /\sid="([^"]*)"/g;
const scriptPattern = /<script\b[\s\S]*?<\/script>/g;
const indexFile = 'index.html';
const siteBase = new URL(siteBaseUrl);

/** Markup a browser does not read as tags. */
const unreadMarkupPattern = /<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script>/gi;
const linkTagPattern = /<link\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const attributePattern = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** A tag's attributes by lowercase name, the first of a repeated one, as a browser takes them. */
function getAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const [, name, double, single, bare] of tag.slice('<link'.length).matchAll(attributePattern)) {
    const key = name.toLowerCase();
    if (!attributes.has(key)) attributes.set(key, double ?? single ?? bare ?? '');
  }
  return attributes;
}

/** @description The address of every `<link rel="canonical">` of a page, however the tag is written; `''` for one with none. */
export function getCanonicalAddresses(html: string): string[] {
  return [...html.replace(unreadMarkupPattern, '').matchAll(linkTagPattern)]
    .map(([tag]) => getAttributes(tag))
    .filter((attributes) => attributes.get('rel')?.toLowerCase().split(/\s+/).includes('canonical'))
    .map((attributes) => attributes.get('href') ?? '');
}

/** `%20` as a space; a stray `%` stays as written. */
function decodeAddressPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * The path inside the site a link of `page` points at, resolved as a browser does at the site's address (the site stands at its
 * domain's root, so every path of that origin is one of the site's); `null` for a link that leaves for another place, `broken`
 * for one that is no address at all. A web address that is none (`https://host:port-typo/`, `http:/…` too) is left to
 * `yarn site check`: it names the guide, and one dead link must not take the whole site down.
 */
function getTargetPath(page: string, address: string): string | null | 'broken' {
  const pageAddress = new URL(page, siteBase);
  // A web address is judged on its own first, as `check` asks for it: beside the page, `https:/typo` would pass for a path.
  if (checkIsWebAddress(address) && !URL.canParse(address)) return null;
  if (!URL.canParse(address, pageAddress.href)) return 'broken';
  const url = new URL(address, pageAddress);
  if (url.origin !== siteBase.origin) return null;
  const resolved = decodeAddressPart(url.pathname.slice(siteBase.pathname.length));
  return resolved === '' || resolved.endsWith('/') ? `${resolved}${indexFile}` : resolved;
}

/** An attribute's value as it was before the page escaped it: the address a browser follows, and the one the source holds. */
function unescapeAttribute(value: string): string {
  return value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
}

/**
 * @description The links of `pages` (path inside the site → HTML) that lead nowhere. `files` names every file of the site, the pages
 * included.
 */
export function findBrokenLinks(pages: ReadonlyMap<string, string>, files: ReadonlySet<string>): BrokenLink[] {
  const ids = new Map([...pages].map(([page, html]) => [page, new Set([...html.matchAll(idPattern)].map((match) => match[1]))]));
  return [...pages].flatMap(([page, html]) =>
    [...html.replace(scriptPattern, '').matchAll(linkAttributePattern)].flatMap(([, value]): BrokenLink[] => {
      const href = unescapeAttribute(value);
      const [address, anchor] = href.split('#', 2);
      const target = getTargetPath(page, address);
      if (target === null) return [];
      if (target === 'broken') return [{ page, href }];
      const file = files.has(target) || !files.has(`${target}/${indexFile}`) ? target : `${target}/${indexFile}`;
      const isBroken = !files.has(file) || (anchor !== undefined && anchor !== '' && ids.has(file) && !ids.get(file)?.has(decodeAddressPart(anchor)));
      return isBroken ? [{ page, href }] : [];
    }),
  );
}
