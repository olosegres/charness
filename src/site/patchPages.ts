/**
 * The pages kept in `docs/` work without the new sections, so what is in git never has a dead link. Only the built copies get the
 * menu and footer of the whole site and, on the home page, the two lines of «Links», all from the one list in `siteFacts.ts`. Pure.
 */
import { getLinkAddress, getRootPrefix } from './renderPage';
import { footerLinks, homeSectionLinks, menuLinks, SiteError, type SiteLink } from './siteFacts';

const menuPattern = /(<nav class="site-nav"[^>]*>\s*<ul>)([\s\S]*?)(\s*<\/ul>)/;
const footerPattern = /(<footer class="site-footer">\s*<ul>)([\s\S]*?)(\s*<\/ul>)/;
const homeLinksPattern = /(<h2>Links<\/h2>\s*<ul>)/;
const currentLabelPattern = /aria-current="page">([^<]*)<\/a>/;
const itemIndent = '\n      ';

function replaceOnce(html: string, pattern: RegExp, replace: (...parts: string[]) => string, fileName: string, what: string): string {
  if (!pattern.test(html)) throw new SiteError(`docs/${fileName}: no ${what} to put the site's links into`);
  return html.replace(pattern, (_match, ...parts: string[]) => replace(...parts));
}

function renderItems(links: readonly SiteLink[], rootPrefix: string, currentLabel: string | null): string {
  return links
    .map((link) => `${itemIndent}<li><a href="${getLinkAddress(link, rootPrefix)}"${link.label === currentLabel ? ' aria-current="page"' : ''}>${link.label}</a></li>`)
    .join('');
}

/** @description `html` of `docs/<fileName>` with the site's menu and footer; the menu item that was current stays current. */
export function patchPageLinks(html: string, fileName: string): string {
  const rootPrefix = getRootPrefix(fileName);
  const currentLabel = currentLabelPattern.exec(menuPattern.exec(html)?.[2] ?? '')?.[1] ?? null;
  const withMenu = replaceOnce(html, menuPattern, (open, _items, close) => `${open}${renderItems(menuLinks, rootPrefix, currentLabel)}${close}`, fileName, 'menu');
  return replaceOnce(withMenu, footerPattern, (open, _items, close) => `${open}${renderItems(footerLinks, rootPrefix, null)}${close}`, fileName, 'footer');
}

/** @description The home page's «Links» list with its two new lines first. */
export function addHomeSectionLinks(html: string, fileName: string): string {
  const lines = homeSectionLinks.map((link) => `\n    <li><a href="${link.path}">${link.label}</a> (${link.note})</li>`).join('');
  return replaceOnce(html, homeLinksPattern, (open) => `${open}${lines}`, fileName, '«Links» list');
}
