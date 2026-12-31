/** The Changelog list and a page per version. Pure. */
import { createMarkdownRenderer, escapeHtml, getLinkKind, shortenMarkdownLine, type MarkdownRenderer } from './markdown';
import { checkIsTaggedVersion, createEntryGroups, type Release, type ReleaseEntry, type ReleaseRecords } from './releases';
import { formatDate, renderPage, type PagePath } from './renderPage';
import { longestHeadlineList, longestOldHeadline, longestOpenEntryGroup, npmPackageUrl, productName, repositoryUrl } from './siteFacts';

/** A guide that links to a version, or to one entry of it. */
export interface GuideLink {
  slug: string;
  title: string;
}

/** The guides of every entry, by `<version>#<address>`. */
export type EntryGuides = ReadonlyMap<string, GuideLink[]>;

export interface ChangelogSources {
  releases: readonly Release[];
  records: ReleaseRecords;
  entryGuides: EntryGuides;
  /** The headings' anchors of a file of the repository, `null` when there is no such file: for links of the oldest entries, which go to `main`. */
  getFileAnchors: (filePath: string) => ReadonlySet<string> | null;
}

export const changelogPath = 'changelog/';
const noSectionText = `The CHANGELOG has no section for this version.`;
const earlierTitle = 'Earlier changes, shipped in the 2.0.x packages';
/** npm: `telegramcode` 2.0.0 to 2.0.3, 7 and 8 September 2026. The CHANGELOG has this section above 2.1.0, of May. */
const earlierDateText = 'These packages came out in September 2026, after 2.1.0.';

export function getVersionPagePath(version: string): PagePath {
  return `${changelogPath}${version}/`;
}

/** Whether it is `2.0.x`, the section of several packages at once. */
function checkIsEarlierSection(version: string): boolean {
  return version.endsWith('.x');
}

/** `Charness 4.17.0`, or the CHANGELOG's own wording for the 2.0.x section. */
function getVersionTitle(version: string): string {
  return checkIsEarlierSection(version) ? earlierTitle : `${productName} ${version}`;
}

/**
 * A relative link of an entry points at the file on GitHub as it was at that version's tag; the versions before the tags point at `main`,
 * without an anchor that is gone there.
 */
export function createEntryLinkResolver(version: string, getFileAnchors: ChangelogSources['getFileAnchors']): (href: string) => string | null {
  const isTagged = checkIsTaggedVersion(version);
  const reference = isTagged ? `v${version}` : 'main';
  return (href) => {
    const kind = getLinkKind(href);
    if (kind !== 'relative') return kind === 'external' ? href : null;
    const [filePath, anchor] = href.split('#', 2);
    const path = filePath.replace(/^(?:\.?\/)+/, '') || 'CHANGELOG.md';
    const isAnchorKept = anchor !== undefined && (isTagged || (getFileAnchors(path)?.has(anchor) ?? false));
    return `${repositoryUrl}/blob/${reference}/${path}${isAnchorKept ? `#${anchor}` : ''}`;
  };
}

function renderGuideLinks(guides: readonly GuideLink[], rootPrefix: string): string {
  return guides.map((guide) => `<p class="guide-link"><a href="${rootPrefix}guides/${guide.slug}/">Guide: ${escapeHtml(guide.title)}</a></p>`).join('');
}

/** The guides of any entry of a version, each once. */
function getVersionGuides(release: Release, entryGuides: EntryGuides): GuideLink[] {
  const guides = release.entries.flatMap((entry) => entryGuides.get(`${release.version}#${entry.address}`) ?? []);
  return [...new Map(guides.map((guide) => [guide.slug, guide])).values()];
}

function renderOpenEntry(entry: ReleaseEntry, markdown: MarkdownRenderer, headingLevel: number, guides: string): string {
  if (entry.lead === null) return `<div class="entry-plain" id="${entry.address}">${markdown.renderBlocks(entry.body)}${guides}</div>`;
  const tag = `h${headingLevel}`;
  return `<${tag} class="entry" id="${entry.address}">${markdown.renderInline(entry.lead)}</${tag}>${markdown.renderBlocks(entry.body)}${guides}`;
}

/** The headline; a tap opens the rest, when there is any. The guides stand below it in plain view, folded or not. */
function renderFoldedEntry(entry: ReleaseEntry, markdown: MarkdownRenderer, guides: string): string {
  const headline = markdown.renderInline(entry.firstSentence);
  const attributes = `class="${guides === '' ? 'fold' : 'fold with-guide'}" id="${entry.address}"`;
  const row = entry.rest.trim() === ''
    ? `<p ${attributes}>${headline}</p>`
    : `<details ${attributes}><summary>${headline}</summary>${markdown.renderBlocks(entry.rest)}</details>`;
  return guides === '' ? row : `${row}<div class="fold-guides">${guides}</div>`;
}

function renderEntryGroups(release: Release, sources: ChangelogSources, rootPrefix: string): string {
  const markdown = createMarkdownRenderer({ resolveLink: createEntryLinkResolver(release.version, sources.getFileAnchors) });
  const newAddresses = sources.records[release.version]?.new ?? [];
  const groups = createEntryGroups(release.entries, newAddresses, longestOpenEntryGroup);
  return groups
    .map((group, index) => {
      // Entries under no title, right below a titled group, would read as part of it.
      const heading = group.title === null ? (index > 0 ? '<hr class="group-end" />' : '') : `<h2 class="group">${escapeHtml(group.title)}</h2>`;
      const headingLevel = group.title === null ? 2 : 3;
      const entries = group.entries.map((entry) => {
        const guides = renderGuideLinks(sources.entryGuides.get(`${release.version}#${entry.address}`) ?? [], rootPrefix);
        return group.isFoldable ? renderFoldedEntry(entry, markdown, guides) : renderOpenEntry(entry, markdown, headingLevel, guides);
      });
      return `${heading}${entries.join('\n')}`;
    })
    .join('\n');
}

/** The date and the npm and GitHub links: the 2.x versions have neither page, and 2.0.x says when it came out in words. */
function renderVersionMeta(release: Release): string {
  if (checkIsEarlierSection(release.version)) return `<p class="meta">${earlierDateText}</p>`;
  const parts = release.date === null ? [] : [formatDate(release.date)];
  if (checkIsTaggedVersion(release.version)) {
    parts.push(`<a href="${npmPackageUrl}/v/${release.version}">npm</a>`);
    if (release.isInChangelog) parts.push(`<a href="${repositoryUrl}/releases/tag/v${release.version}">GitHub release</a>`);
  }
  return parts.length === 0 ? '' : `<p class="meta">${parts.join(' · ')}</p>`;
}

/** The text of a version the CHANGELOG has no section for: it says so and links the changes since the version before. */
function renderMissingSection(release: Release, older: Release | undefined): string {
  const changes = older && checkIsTaggedVersion(older.version)
    ? ` <a href="${repositoryUrl}/compare/v${older.version}...v${release.version}">All changes since ${older.version}</a>.`
    : '';
  return `<p>${noSectionText}${changes}</p>`;
}

function renderVersionNavigation(older: Release | undefined, newer: Release | undefined): string {
  const olderLink = older ? `<a href="../${older.version}/">← ${older.version}</a>` : '';
  const newerLink = newer ? `<a href="../${newer.version}/">${newer.version} →</a>` : '';
  return `<nav class="prevnext" aria-label="Versions"><span>${olderLink}</span><span>${newerLink}</span></nav>`;
}

/** A line for search engines and link previews: the summary, else the first headline. */
function getVersionDescription(release: Release, records: ReleaseRecords): string {
  return records[release.version]?.summary ?? release.entries[0]?.headline ?? noSectionText;
}

export function renderVersionPage(index: number, sources: ChangelogSources): string {
  const release = sources.releases[index];
  const older = sources.releases[index + 1];
  const newer = sources.releases[index - 1];
  const path = getVersionPagePath(release.version);
  const rootPrefix = '../../';
  const summary = sources.records[release.version]?.summary;
  const title = getVersionTitle(release.version);
  const body = [
    `<h1>${escapeHtml(title)}</h1>`,
    renderVersionMeta(release),
    summary === undefined ? '' : `<p class="lead">${escapeHtml(summary)}</p>`,
    release.isInChangelog ? renderEntryGroups(release, sources, rootPrefix) : renderMissingSection(release, older),
    renderVersionNavigation(older, newer),
  ];
  return renderPage({
    path,
    title: checkIsEarlierSection(release.version) ? earlierTitle : `${title}: release notes`,
    description: getVersionDescription(release, sources.records),
    section: 'Changelog',
    isSectionList: false,
    body: body.filter((part) => part !== '').join('\n'),
  });
}

/** The row of a version with no summary: up to four headlines, or the first three and «and N more»; a single one is plain text. */
function renderRowHeadlines(release: Release): string {
  const { entries } = release;
  if (entries.length === 0) return `<p>${noSectionText}</p>`;
  const shownCount = entries.length <= longestHeadlineList ? entries.length : longestHeadlineList - 1;
  const markdown = createMarkdownRenderer({ resolveLink: () => null });
  const headlines = entries
    .slice(0, shownCount)
    .map((entry) => markdown.renderInline(entry.lead ?? shortenMarkdownLine(entry.firstSentence, longestOldHeadline)));
  if (headlines.length === 1) return `<p>${headlines[0]}</p>`;
  const more = entries.length - shownCount;
  return `<ul>${headlines.map((headline) => `<li>${headline}</li>`).join('')}</ul>${more > 0 ? `<p class="meta">and ${more} more</p>` : ''}`;
}

export function renderChangelogIndex(sources: ChangelogSources): string {
  const rows = sources.releases.map((release) => {
    const summary = sources.records[release.version]?.summary;
    const name = checkIsEarlierSection(release.version) ? earlierTitle : release.version;
    const date = release.date === null ? '' : ` <span class="meta">${formatDate(release.date)}</span>`;
    const text = summary === undefined ? renderRowHeadlines(release) : `<p>${escapeHtml(summary)}</p>`;
    const guides = renderGuideLinks(getVersionGuides(release, sources.entryGuides), '../');
    return `<div class="item"><h2><a href="${release.version}/">${escapeHtml(name)}</a>${date}</h2>${text}${guides}</div>`;
  });
  return renderPage({
    path: changelogPath,
    title: 'Changelog',
    description: `What changed in every version of ${productName}.`,
    section: 'Changelog',
    isSectionList: true,
    body: `<h1>Changelog</h1>\n<p class="tagline">What changed in every version of ${productName}.</p>\n${rows.join('\n')}`,
  });
}
