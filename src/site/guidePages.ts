/** The Guides list and a page per guide. Pure. */
import { changelogPath } from './changelogPages';
import { readNextTitle, type Guide, type NextLink } from './guides';
import { createMarkdownRenderer, escapeHtml, type MarkdownImage } from './markdown';
import { formatDate, renderPage, type PagePath } from './renderPage';
import { guideGroups, longestGuideListWithoutGroupLinks, npmPackageName, productName, siteBaseUrl } from './siteFacts';

export interface PictureSize {
  width: number;
  height: number;
}

export const guidesPath = 'guides/';
/** The pictures are shot at two pixels to a point. */
const pictureDensity = 2;
const externalLinkPattern = /^(?:https?:|mailto:)/i;
const schemePattern = /^[a-z][a-z0-9+.-]*:/i;

export function getGuidePagePath(slug: string): PagePath {
  return `${guidesPath}${slug}/`;
}

function getGroupAnchor(group: string): string {
  return group.toLowerCase().replaceAll(' ', '-');
}

function renderNextLink(link: NextLink, titles: ReadonlyMap<string, string>): string {
  if ('url' in link) return `<a href="${escapeHtml(link.url)}">${escapeHtml(link.text)}</a>`;
  return `<a href="../${link.slug}/">${escapeHtml(titles.get(link.slug) ?? link.slug)}</a>`;
}

export function renderGuidePage(guide: Guide, titles: ReadonlyMap<string, string>, getPictureSize: (file: string) => PictureSize): string {
  const markdown = createMarkdownRenderer({
    resolveLink: (href) => (externalLinkPattern.test(href) || !schemePattern.test(href) ? href : null),
    renderImage: ({ src, alt }: MarkdownImage) => {
      const size = getPictureSize(src);
      return `<img class="shot" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" width="${Math.round(size.width / pictureDensity)}" height="${Math.round(size.height / pictureDensity)}" />`;
    },
  });
  const since = guide.since === null ? '' : `Since <a href="../../${changelogPath}${guide.since}/">${guide.since}</a> · `;
  const body = [
    `<h1>${escapeHtml(guide.title)}</h1>`,
    `<p class="meta">${since}updated ${formatDate(guide.updated)}</p>`,
    markdown.renderBlocks(guide.body),
    `<h2>${readNextTitle}</h2>`,
    `<ul>${guide.next.map((link) => `<li>${renderNextLink(link, titles)}</li>`).join('')}</ul>`,
    `<p class="note">New to ${productName}? <code class="unbroken">npm install -g ${npmPackageName}</code>, then follow the <a href="../../index.html#quick-start">Quick start</a>.</p>`,
  ];
  return renderPage({
    path: getGuidePagePath(guide.slug),
    title: guide.title,
    description: guide.description,
    section: 'Guides',
    isSectionList: false,
    body: body.join('\n'),
    structuredData: [{
      '@context': 'https://schema.org',
      '@type': 'TechArticle',
      headline: guide.title,
      description: guide.description,
      datePublished: guide.published,
      dateModified: guide.updated,
      url: `${siteBaseUrl}${getGuidePagePath(guide.slug)}`,
    }],
  });
}

/** Groups by the reader's problem, an empty one left out; inside a group the newest guide first. */
export function renderGuideIndex(guides: readonly Guide[]): string {
  const groups = guideGroups
    .map((group) => ({
      group,
      guides: guides
        .filter((guide) => guide.group === group)
        .sort((left, right) => right.published.localeCompare(left.published) || left.slug.localeCompare(right.slug)),
    }))
    .filter((entry) => entry.guides.length > 0);
  const groupLinks = guides.length > longestGuideListWithoutGroupLinks
    ? `<ul class="jump">${groups.map(({ group }) => `<li><a href="#${getGroupAnchor(group)}">${group}</a></li>`).join('')}</ul>`
    : '';
  const sections = groups.map(({ group, guides: grouped }) => {
    const rows = grouped.map((guide) => `<div class="item"><h3><a href="${guide.slug}/">${escapeHtml(guide.title)}</a></h3><p>${escapeHtml(guide.description)}</p></div>`);
    return `<h2 class="group" id="${getGroupAnchor(group)}">${group}</h2>\n${rows.join('\n')}`;
  });
  return renderPage({
    path: guidesPath,
    title: 'Guides',
    description: `${productName} guides: one problem each, and the steps that solve it.`,
    section: 'Guides',
    isSectionList: true,
    body: ['<h1>Guides</h1>', '<p class="tagline">One problem per guide, and the steps that solve it.</p>', groupLinks, ...sections].filter((part) => part !== '').join('\n'),
  });
}
