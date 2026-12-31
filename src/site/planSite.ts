/**
 * The whole site from what the repository holds: the generated pages, the copies of `docs/` with the site's links put in, and the
 * sitemap. A build stops only on what our own push can break (structure, references, identifiers, a dead link inside the site): it
 * never asks npm or the web, so one stale guide cannot hold back a new version's page (`checkSite.ts` finds those). Pure.
 */
import { renderChangelogIndex, renderVersionPage, changelogPath, getVersionPagePath, type ChangelogSources, type GuideLink } from './changelogPages';
import { getHeadings } from '../changelogEntries';
import { checkGuideReferences, checkIdentifiers, findGuideLine, parseGuide, type Guide } from './guides';
import { getGuidePagePath, guidesPath, renderGuideIndex, renderGuidePage, type PictureSize } from './guidePages';
import { getLinkPlaces } from './markdown';
import { addHomeSectionLinks, patchPageLinks } from './patchPages';
import { createReleases, parseChangelog, parseReleaseRecords, type Release, type ReleaseRecords } from './releases';
import { findBrokenLinks, getCanonicalAddresses, getHtmlLinks, type BrokenLink, type LinkPlace } from './siteLinks';
import { siteBaseUrl, SiteError } from './siteFacts';

export interface SiteSources {
  changelog: string;
  releaseRecords: string;
  /** Every file under `docs/`, by its path inside it. */
  docsFiles: readonly string[];
  readDocsFile: (path: string) => string;
  /** The size in pixels of a PNG under `docs/`; `null` when it is not one. */
  readPictureSize: (path: string) => PictureSize | null;
  getFileAnchors: ChangelogSources['getFileAnchors'];
}

export interface SitePlan {
  releases: Release[];
  records: ReleaseRecords;
  guides: Guide[];
  /** The files the generator writes (path inside the site → content). */
  pages: Map<string, string>;
  /** The files of `docs/` taken as they are. */
  copiedFiles: string[];
}

export const changelogFileName = 'CHANGELOG.md';
export const releaseRecordsFileName = 'docs/changelog/releases.json';
const releaseRecordsDocsPath = 'changelog/releases.json';
const sitemapFileName = 'sitemap.xml';
const robotsFileName = 'robots.txt';
/** The custom domain GitHub Pages serves a branch source under. */
const domainFileName = 'CNAME';
const homeFileName = 'index.html';
/** The licence's page is its permanent legal address: copied byte for byte, its menu its own. */
const frozenPrefix = 'license/';
const guideSourcePattern = /^guides\/([^/]+)\/index\.md$/;
const guideTextPattern = /^guides\/.*\.md$/;
const htmlExtension = '.html';
const indexFile = 'index.html';

interface GuideSource {
  guide: Guide;
  text: string;
}

function readGuides(sources: SiteSources): GuideSource[] {
  // Every name in a guide's folder is published: a picture by its name, the folder in the address.
  for (const path of sources.docsFiles.filter((file) => file.startsWith(guidesPath))) checkIdentifiers(path, `docs/${path}`);
  return sources.docsFiles.flatMap((path): GuideSource[] => {
    const match = guideSourcePattern.exec(path);
    if (!match) return [];
    const text = sources.readDocsFile(path);
    return [{ guide: parseGuide(match[1], text, `docs/${path}`), text }];
  });
}

function checkReferences(guideSources: readonly GuideSource[], releases: readonly Release[]): void {
  const targets = {
    versions: new Set(releases.map((release) => release.version).filter((version) => !version.endsWith('.x'))),
    entries: new Set(releases.flatMap((release) => release.entries.map((entry) => `${release.version}#${entry.address}`))),
    slugs: new Set(guideSources.map(({ guide }) => guide.slug)),
  };
  for (const { guide, text } of guideSources) checkGuideReferences(guide, text, targets);
}

function getEntryGuides(guides: readonly Guide[]): Map<string, GuideLink[]> {
  const entryGuides = new Map<string, GuideLink[]>();
  for (const guide of guides) {
    for (const feature of guide.features) entryGuides.set(feature, [...(entryGuides.get(feature) ?? []), { slug: guide.slug, title: guide.title }]);
  }
  return entryGuides;
}

function getPictureSize(sources: SiteSources, guide: Guide, file: string): PictureSize {
  const path = `${guidesPath}${guide.slug}/${file}`;
  const size = sources.docsFiles.includes(path) ? sources.readPictureSize(path) : null;
  if (size) return size;
  const line = guide.pictures.find((picture) => picture.file === file)?.line ?? guide.bodyLine;
  throw new SiteError(`${guide.fileName}:${line}: the picture ${file} is missing or is no PNG, so it has no size`);
}

/** The path a file of the site is served at: a folder's `index.html` is the folder. */
function getPublicPath(file: string): string {
  return file.replace(/(^|\/)index\.html$/, '$1');
}

/**
 * The site's address is stated by `siteBaseUrl`, by the domain file and by each page of `docs/`: a build where they differ, or
 * one is missing, would publish addresses that redirect or lose the domain on the way back to the branch source. The licence's
 * page keeps the address it was published under.
 */
function checkAddresses(sources: SiteSources, pageFiles: readonly string[]): void {
  const { host } = new URL(siteBaseUrl);
  if (!sources.docsFiles.includes(domainFileName)) throw new SiteError(`docs/${domainFileName} is missing: the branch source serves the site under the domain it names`);
  const domain = sources.readDocsFile(domainFileName).trim();
  // Quoted as JSON: a file of two lines must not break the message.
  if (domain.toLowerCase() !== host) throw new SiteError(`docs/${domainFileName} names ${JSON.stringify(domain)}, the site is built for ${host}: see siteBaseUrl`);
  for (const file of pageFiles) {
    const { addresses: named, hasUnreadRelation } = getCanonicalAddresses(sources.readDocsFile(file));
    const address = `${siteBaseUrl}${getPublicPath(file)}`;
    if (hasUnreadRelation) throw new SiteError(`docs/${file}: the «rel» of a <link> holds a character reference this check cannot read; write it out`);
    if (named.length !== 1 || named[0] !== address) {
      throw new SiteError(`docs/${file} names ${named.join(' and ') || 'no address'} as its own address, it takes exactly ${address}`);
    }
  }
}

/**
 * The pages of the sitemap. Only a guide states the day it last changed (`updated`): a version page and the lists change with a
 * summary, a guide link or a newer neighbour that no date records, so they carry none.
 */
function renderSitemap(releases: readonly Release[], guides: readonly Guide[], staticPages: readonly string[]): string {
  const urls: { path: string; day?: string }[] = [
    ...staticPages.map((path) => ({ path: getPublicPath(path) })),
    { path: changelogPath },
    ...releases.map((release) => ({ path: getVersionPagePath(release.version) })),
    { path: guidesPath },
    ...guides.map((guide) => ({ path: getGuidePagePath(guide.slug), day: guide.updated })),
  ];
  const lines = urls.map(({ path, day }) => `  <url><loc>${siteBaseUrl}${path}</loc>${day ? `<lastmod>${day}</lastmod>` : ''}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${lines.join('\n')}\n</urlset>\n`;
}

interface LinkSources {
  sources: SiteSources;
  guideSources: readonly GuideSource[];
  releases: readonly Release[];
}

/** Where the links of one built page are written: the file, and each link of it in the order the page shows them. */
interface PageSource {
  fileName: string;
  places: LinkPlace[];
}

const sectionHeadingLevel = 2;
const headingLinePattern = /^#{1,6}\s/;

/** The links of one release's section of the CHANGELOG; its headings are shown as text, so a link there is none. */
function getSectionPlaces(changelog: string, sectionLine: number): LinkPlace[] {
  const lines = changelog.split('\n');
  const next = getHeadings(lines).find((heading) => heading.level === sectionHeadingLevel && heading.lineIndex >= sectionLine);
  const section = lines.slice(sectionLine - 1, next?.lineIndex ?? lines.length);
  return getLinkPlaces(section.map((line) => (headingLinePattern.test(line) ? '' : line)).join('\n'), sectionLine);
}

/** `null` for a page the generator wrote from nothing of its own. */
function findPageSource(page: string, { sources, guideSources, releases }: LinkSources): PageSource | null {
  const source = guideSources.find(({ guide }) => `${getGuidePagePath(guide.slug)}${indexFile}` === page);
  if (source) {
    // The page shows the text's links, then «next», which the front matter holds: searched from its own key down.
    const nextStart = source.text.indexOf('\nnext:') + 1;
    const linesAbove = source.text.slice(0, nextStart).split('\n').length - 1;
    const next = source.guide.next.flatMap((link) =>
      'url' in link ? [{ href: link.url, line: linesAbove + findGuideLine(source.text.slice(nextStart), link.url) }] : [],
    );
    return { fileName: source.guide.fileName, places: [...getLinkPlaces(source.guide.body, source.guide.bodyLine), ...next] };
  }
  const release = releases.find((candidate) => `${getVersionPagePath(candidate.version)}${indexFile}` === page);
  if (release) {
    return release.sectionLine === null ? null : { fileName: changelogFileName, places: getSectionPlaces(sources.changelog, release.sectionLine) };
  }
  return sources.docsFiles.includes(page) ? { fileName: `docs/${page}`, places: getHtmlLinks(sources.readDocsFile(page)) } : null;
}

/**
 * One line for every broken link: `file:line` where it is written, else the built page. Two broken links of one address take the
 * address's places one after the other (a version page may group them in another order than written: the same lines are named).
 */
function formatBrokenLinks(broken: readonly BrokenLink[], linkSources: LinkSources): string {
  const pageSources = new Map<string, PageSource | null>();
  const takenCounts = new Map<string, number>();
  const lines = broken.map(({ page, href }) => {
    if (!pageSources.has(page)) pageSources.set(page, findPageSource(page, linkSources));
    const source = pageSources.get(page);
    const key = `${page}\n${href}`;
    const taken = takenCounts.get(key) ?? 0;
    takenCounts.set(key, taken + 1);
    const place = source?.places.filter((candidate) => candidate.href === href)[taken];
    return `${source && place ? `${source.fileName}:${place.line}` : page}: the link «${href}» leads nowhere`;
  });
  return lines.join('\n');
}

export function planSite(sources: SiteSources): SitePlan {
  // The summaries are published text a run writes, like a guide's.
  checkIdentifiers(sources.releaseRecords, releaseRecordsFileName);
  const records = parseReleaseRecords(sources.releaseRecords, releaseRecordsFileName);
  const releases = createReleases(parseChangelog(sources.changelog, changelogFileName), records, releaseRecordsFileName);
  const guideSources = readGuides(sources);
  checkReferences(guideSources, releases);
  const guides = guideSources.map(({ guide }) => guide);
  const changelogSources: ChangelogSources = { releases, records, entryGuides: getEntryGuides(guides), getFileAnchors: sources.getFileAnchors };
  const titles = new Map(guides.map((guide) => [guide.slug, guide.title]));
  const pages = new Map<string, string>();
  pages.set(`${changelogPath}${indexFile}`, renderChangelogIndex(changelogSources));
  releases.forEach((release, index) => pages.set(`${getVersionPagePath(release.version)}${indexFile}`, renderVersionPage(index, changelogSources)));
  pages.set(`${guidesPath}${indexFile}`, renderGuideIndex(guides));
  for (const guide of guides) {
    pages.set(`${getGuidePagePath(guide.slug)}${indexFile}`, renderGuidePage(guide, titles, (file) => getPictureSize(sources, guide, file)));
  }

  const htmlFiles = sources.docsFiles.filter((path) => path.endsWith(htmlExtension));
  const livingFiles = htmlFiles.filter((file) => !file.startsWith(frozenPrefix));
  checkAddresses(sources, livingFiles);
  for (const path of livingFiles) {
    const patched = patchPageLinks(sources.readDocsFile(path), path);
    pages.set(path, path === homeFileName ? addHomeSectionLinks(patched, path) : patched);
  }
  pages.set(sitemapFileName, renderSitemap(releases, guides, htmlFiles));
  pages.set(robotsFileName, `User-agent: *\nAllow: /\n\nSitemap: ${siteBaseUrl}${sitemapFileName}\n`);
  const copiedFiles = sources.docsFiles.filter((path) => !pages.has(path) && !guideTextPattern.test(path) && path !== releaseRecordsDocsPath);

  const htmlPages = new Map([...pages].filter(([path]) => path.endsWith(htmlExtension)));
  for (const path of copiedFiles.filter((file) => file.endsWith(htmlExtension))) htmlPages.set(path, sources.readDocsFile(path));
  const broken = findBrokenLinks(htmlPages, new Set([...pages.keys(), ...copiedFiles]));
  if (broken.length > 0) throw new SiteError(formatBrokenLinks(broken, { sources, guideSources, releases }));
  return { releases, records, guides, pages, copiedFiles };
}
