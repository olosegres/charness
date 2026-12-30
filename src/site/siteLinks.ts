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
const absolutePattern = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const indexFile = 'index.html';
const siteBase = new URL(siteBaseUrl);
/** The site's root written without its slash, which the host forwards to it. */
const siteRootPath = siteBase.pathname.replace(/\/$/, '');

/** `%20` as a space; a stray `%` stays as written. */
function decodeAddressPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * The path inside the site a link of `page` points at, resolved as a browser does at the site's address; `null` for a link that
 * leaves for another place, `broken` for one that means this site and lands beside it (`/guides/` misses the site's own folder)
 * or is no address at all. A web address that is none (`https://host:port-typo/`, `http:/…` too) is left to `yarn site check`: it names the
 * guide, and one dead link must not take the whole site down.
 */
function getTargetPath(page: string, address: string): string | null | 'broken' {
  const pageAddress = new URL(page, siteBase);
  // A web address is judged on its own first, as `check` asks for it: beside the page, `https:/typo` would pass for a path.
  if (checkIsWebAddress(address) && !URL.canParse(address)) return null;
  if (!URL.canParse(address, pageAddress.href)) return 'broken';
  const url = new URL(address, pageAddress);
  if (url.origin !== siteBase.origin) return null;
  if (url.pathname !== siteRootPath && !url.pathname.startsWith(siteBase.pathname)) return absolutePattern.test(address) ? null : 'broken';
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
