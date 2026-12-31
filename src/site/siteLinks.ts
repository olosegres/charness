/**
 * Every link inside the site's HTML leads to a file of the site, and every anchor to an element of its page; and the address a page
 * names as its own. Both read the page's tags (`htmlTags.ts`), never its text. Pure.
 */
import { getHtmlTags, type HtmlTag } from './htmlTags';
import { checkIsWebAddress } from './markdown';
import { siteBaseUrl } from './siteFacts';

export interface BrokenLink {
  page: string;
  href: string;
}

/** A link of a text or a page: the address a page shows it with, and the line it is written on. */
export interface LinkPlace {
  href: string;
  line: number;
}

const indexFile = 'index.html';
const siteBase = new URL(siteBaseUrl);
/**
 * One candidate of a `srcset` as the standard parts them: the address runs to the next white space, commas at its end part it
 * from the next one, and otherwise its descriptor runs to the next comma.
 */
const sourceCandidatePattern = /[\s,]*([^\s]*[^\s,]),*(?:(?<!,)\s+[^,]*)?/g;
const relationSeparator = /[\t\n\f\r ]+/;

/** The tags a browser makes part of the page: what a `<template>` holds is neither a link nor a target of one. */
function getActiveTags(html: string): HtmlTag[] {
  return getHtmlTags(html).filter((tag) => !tag.isInTemplate);
}

/** @description The links of a page's tags, in their order: `href`, `src` and every address of a `srcset`. */
export function getHtmlLinks(html: string): LinkPlace[] {
  return getActiveTags(html)
    .flatMap(({ attributes, line }) => {
      const sources = [...(attributes.get('srcset') ?? '').matchAll(sourceCandidatePattern)].map(([, address]) => address);
      const single = [attributes.get('href'), attributes.get('src')];
      return [...single, ...sources].flatMap((href) => (href === undefined ? [] : [{ href, line }]));
    });
}

/**
 * @description The address of every `<link rel="canonical">` a browser keeps in the head; `hasUnreadRelation`: a `<link>` there
 * whose `rel` holds a character reference this reader does not decode, so what it says is unknown.
 */
export function getCanonicalAddresses(html: string): { addresses: string[]; hasUnreadRelation: boolean } {
  const links = getHtmlTags(html).filter((tag) => tag.name === 'link' && tag.isInHead);
  const getRelation = (attributes: ReadonlyMap<string, string>): string => attributes.get('rel') ?? '';
  return {
    addresses: links
      .filter(({ attributes }) => getRelation(attributes).toLowerCase().split(relationSeparator).includes('canonical'))
      .map(({ attributes }) => attributes.get('href') ?? ''),
    hasUnreadRelation: links.some(({ attributes }) => getRelation(attributes).includes('&')),
  };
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

/**
 * @description The links of `pages` (path inside the site → HTML) that lead nowhere, one for every time a page holds one, in the
 * page's order. `files` names every file of the site, the pages included.
 */
export function findBrokenLinks(pages: ReadonlyMap<string, string>, files: ReadonlySet<string>): BrokenLink[] {
  const ids = new Map([...pages].map(([page, html]) => [page, new Set(getActiveTags(html).map((tag) => tag.attributes.get('id')))]));
  return [...pages].flatMap(([page, html]) =>
    getHtmlLinks(html).flatMap(({ href }): BrokenLink[] => {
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
