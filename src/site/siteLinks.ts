/** Every link inside the site's HTML leads to a file of the site, and every anchor to an element of its page. Pure. */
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
 * leaves for another place, `outside` for one that means this site and lands beside it (`/guides/` misses the site's own folder).
 */
function getTargetPath(page: string, address: string): string | null | 'outside' {
  const url = new URL(address, new URL(page, siteBase));
  const isAbsolute = absolutePattern.test(address);
  if (url.origin !== siteBase.origin) return null;
  if (url.pathname !== siteRootPath && !url.pathname.startsWith(siteBase.pathname)) return isAbsolute ? null : 'outside';
  const resolved = decodeAddressPart(url.pathname.slice(siteBase.pathname.length));
  return resolved === '' || resolved.endsWith('/') ? `${resolved}${indexFile}` : resolved;
}

/**
 * @description The links of `pages` (path inside the site → HTML) that lead nowhere. `files` names every file of the site, the pages
 * included.
 */
export function findBrokenLinks(pages: ReadonlyMap<string, string>, files: ReadonlySet<string>): BrokenLink[] {
  const ids = new Map([...pages].map(([page, html]) => [page, new Set([...html.matchAll(idPattern)].map((match) => match[1]))]));
  return [...pages].flatMap(([page, html]) =>
    [...html.replace(scriptPattern, '').matchAll(linkAttributePattern)].flatMap(([, href]): BrokenLink[] => {
      const [address, anchor] = href.replaceAll('&amp;', '&').split('#', 2);
      const target = getTargetPath(page, address);
      if (target === null) return [];
      if (target === 'outside') return [{ page, href }];
      const file = files.has(target) || !files.has(`${target}/${indexFile}`) ? target : `${target}/${indexFile}`;
      const isBroken = !files.has(file) || (anchor !== undefined && anchor !== '' && ids.has(file) && !ids.get(file)?.has(decodeAddressPart(anchor)));
      return isBroken ? [{ page, href }] : [];
    }),
  );
}
