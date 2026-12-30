/** Every link inside the site's HTML leads to a file of the site, and every anchor to an element of its page. Pure. */
import { siteBaseUrl } from './siteFacts';

export interface BrokenLink {
  page: string;
  href: string;
}

const linkAttributePattern = /\s(?:href|src|srcset)="([^"]*)"/g;
const idPattern = /\sid="([^"]*)"/g;
const scriptPattern = /<script\b[\s\S]*?<\/script>/g;
const externalPattern = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const indexFile = 'index.html';

/** The path inside the site a link of `page` points at; `null` for a link that leaves the site. */
function getTargetPath(page: string, address: string): string | null {
  if (address.startsWith(siteBaseUrl)) return getTargetPath('', address.slice(siteBaseUrl.length) || indexFile);
  if (externalPattern.test(address)) return null;
  if (address === '') return page;
  const resolved = new URL(address, `http://site.invalid/${page}`).pathname.slice(1);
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
      const [address, anchor] = href.split('#', 2);
      const target = getTargetPath(page, address);
      if (target === null) return [];
      const file = files.has(target) || !files.has(`${target}/${indexFile}`) ? target : `${target}/${indexFile}`;
      const isBroken = !files.has(file) || (anchor !== undefined && anchor !== '' && ids.has(file) && !ids.get(file)?.has(anchor));
      return isBroken ? [{ page, href }] : [];
    }),
  );
}
