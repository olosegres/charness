/** The frame of a generated page: head (title, description, canonical address, Open Graph, structured data), menu, content, footer. Pure. */
import { escapeHtml } from './markdown';
import {
  footerLinks,
  heroPicturePath,
  menuLinks,
  productName,
  siteBaseUrl,
  visitCounterScript,
  type SiteLink,
  type SiteSection,
} from './siteFacts';

/** A page's path inside the site: a folder ending in `/` (served as its `index.html`), `''` for the root. */
export type PagePath = string;

export interface Page {
  path: PagePath;
  /** Without the product's name: the frame adds it. */
  title: string;
  description: string;
  section: SiteSection;
  /** The section's own list: its menu item is plain bold text; a page inside the section keeps it a bold link back. */
  isSectionList: boolean;
  body: string;
  /** Extra schema.org objects beside the breadcrumb. */
  structuredData?: object[];
}

/** `../` for every folder between the page and the site's root. */
export function getRootPrefix(pagePath: PagePath): string {
  return '../'.repeat(pagePath.split('/').length - 1);
}

function getLinkAddress(link: SiteLink, rootPrefix: string): string {
  return 'url' in link ? link.url : `${rootPrefix}${link.path}`;
}

/** @description The `<li>` of each link; `getCurrent` gives the `aria-current` value of the one that is current. */
export function renderLinkItems(links: readonly SiteLink[], rootPrefix: string, getCurrent: (link: SiteLink) => string | null): string[] {
  return links.map((link) => {
    const current = getCurrent(link);
    const attribute = current === null ? '' : ` aria-current="${current}"`;
    return `<li><a href="${escapeHtml(getLinkAddress(link, rootPrefix))}"${attribute}>${link.label}</a></li>`;
  });
}

function renderLinkList(links: readonly SiteLink[], rootPrefix: string, getCurrent: (link: SiteLink) => string | null): string {
  return `<ul>${renderLinkItems(links, rootPrefix, getCurrent).join('')}</ul>`;
}

/** JSON inside a `<script>`: no `<` can close the element. */
function renderStructuredData(data: object): string {
  return `<script type="application/ld+json">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>`;
}

function createBreadcrumb(page: Page): object {
  const sectionPath = `${page.section.toLowerCase()}/`;
  const crumbs = [
    { name: productName, path: '' },
    { name: page.section, path: sectionPath },
    ...(page.path === sectionPath ? [] : [{ name: page.title, path: page.path }]),
  ];
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: crumbs.map((crumb, index) => ({ '@type': 'ListItem', position: index + 1, name: crumb.name, item: `${siteBaseUrl}${crumb.path}` })),
  };
}

export function renderPage(page: Page): string {
  const rootPrefix = getRootPrefix(page.path);
  const address = `${siteBaseUrl}${page.path}`;
  const title = escapeHtml(`${page.title} | ${productName}`);
  const description = escapeHtml(page.description);
  const getMenuCurrent = (link: SiteLink): string | null => {
    if (link.label !== page.section) return null;
    return page.isSectionList ? 'page' : 'true';
  };
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <meta name="description" content="${description}" />
  <link rel="canonical" href="${address}" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
  <meta property="og:url" content="${address}" />
  <meta property="og:type" content="${page.isSectionList ? 'website' : 'article'}" />
  <meta property="og:image" content="${siteBaseUrl}${heroPicturePath}" />
  <link rel="icon" href="${rootPrefix}favicon.ico" sizes="48x48" />
  <link rel="icon" href="${rootPrefix}favicon.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="${rootPrefix}commercial/commercial.css" />
  <link rel="stylesheet" href="${rootPrefix}site.css" />
  ${[createBreadcrumb(page), ...(page.structuredData ?? [])].map(renderStructuredData).join('\n  ')}
  ${visitCounterScript}
</head>
<body>
  <nav class="site-nav" aria-label="Site">${renderLinkList(menuLinks, rootPrefix, getMenuCurrent)}</nav>
  <main>
${page.body}
  </main>
  <footer class="site-footer">${renderLinkList(footerLinks, rootPrefix, () => null)}</footer>
</body>
</html>
`;
}

const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** `2026-12-28` → `28 December 2026`. */
export function formatDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return `${day} ${monthNames[month - 1]} ${year}`;
}
