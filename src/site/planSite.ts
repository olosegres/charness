/**
 * The whole site from what the repository holds: the generated pages, the copies of `docs/` with the site's links put in, and the
 * sitemap. A build stops only on what our own push can break (structure, references, identifiers, a dead link inside the site): it
 * never asks npm or the web, so one stale guide cannot hold back a new version's page (`checkSite.ts` finds those). Pure.
 */
import { renderChangelogIndex, renderVersionPage, changelogPath, getVersionPagePath, type ChangelogSources, type GuideLink } from './changelogPages';
import { checkGuideReferences, findGuideLine, parseGuide, type Guide } from './guides';
import { getGuidePagePath, guidesPath, renderGuideIndex, renderGuidePage, type PictureSize } from './guidePages';
import { addHomeSectionLinks, patchPageLinks } from './patchPages';
import { createReleases, parseChangelog, parseReleaseRecords, type Release, type ReleaseRecords } from './releases';
import { findBrokenLinks } from './siteLinks';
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

/** The pages of the sitemap with the day each last changed, where that day is known. */
function renderSitemap(releases: readonly Release[], guides: readonly Guide[], staticPages: readonly string[]): string {
  const newest = (days: (string | null)[]): string | null => days.filter((day) => day !== null).sort().at(-1) ?? null;
  const urls: { path: string; day: string | null }[] = [
    ...staticPages.map((path) => ({ path: path === indexFile ? '' : path.replace(/(^|\/)index\.html$/, '$1'), day: null })),
    { path: changelogPath, day: newest(releases.map((release) => release.date)) },
    ...releases.map((release) => ({ path: getVersionPagePath(release.version), day: release.date })),
    { path: guidesPath, day: newest(guides.map((guide) => guide.updated)) },
    ...guides.map((guide) => ({ path: getGuidePagePath(guide.slug), day: guide.updated })),
  ];
  const lines = urls.map(({ path, day }) => `  <url><loc>${siteBaseUrl}${path}</loc>${day ? `<lastmod>${day}</lastmod>` : ''}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${lines.join('\n')}\n</urlset>\n`;
}

/** A dead link of a guide's page is named at the guide's own line. */
function formatBrokenLink(page: string, href: string, guideSources: readonly GuideSource[]): string {
  const source = guideSources.find(({ guide }) => `${getGuidePagePath(guide.slug)}${indexFile}` === page);
  // A link the generator wrote itself is in no line of the source.
  if (!source?.text.includes(href)) return `${page}: the link «${href}» leads nowhere`;
  return `${source.guide.fileName}:${findGuideLine(source.text, href)}: the link «${href}» leads nowhere`;
}

export function planSite(sources: SiteSources): SitePlan {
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
  for (const path of htmlFiles.filter((file) => !file.startsWith(frozenPrefix))) {
    const patched = patchPageLinks(sources.readDocsFile(path), path);
    pages.set(path, path === homeFileName ? addHomeSectionLinks(patched, path) : patched);
  }
  pages.set(sitemapFileName, renderSitemap(releases, guides, htmlFiles));
  const copiedFiles = sources.docsFiles.filter((path) => !pages.has(path) && !guideTextPattern.test(path) && path !== releaseRecordsDocsPath);

  const htmlPages = new Map([...pages].filter(([path]) => path.endsWith(htmlExtension)));
  for (const path of copiedFiles.filter((file) => file.endsWith(htmlExtension))) htmlPages.set(path, sources.readDocsFile(path));
  const broken = findBrokenLinks(htmlPages, new Set([...pages.keys(), ...copiedFiles]));
  if (broken.length > 0) throw new SiteError(broken.map(({ page, href }) => formatBrokenLink(page, href, guideSources)).join('\n'));
  return { releases, records, guides, pages, copiedFiles };
}
