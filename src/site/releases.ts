/**
 * The versions the Changelog shows, read from `CHANGELOG.md` and `docs/changelog/releases.json`: which versions there are, the entries of
 * each with their addresses, and how a version page groups them. Pure.
 *
 * A released section of the CHANGELOG is never edited for the site (a bot run from a git checkout announces every line a pull added), so
 * the «New» group and the summaries live in `releases.json` and the link between an entry and its guide lives in the guide.
 */
import { z } from 'zod';
import { getChangelogEntries, getHeadings, listMarkerPattern, type ChangelogEntry } from '../changelogEntries';
import { getEntryHeadline } from '../selfUpdate/releaseNotes';
import { compareVersionTexts } from '../selfUpdate/semver';
import { getMarkdownBlocks } from './markdown';
import { SiteError } from './siteFacts';

export interface ReleaseEntry {
  /** The anchor on the version page: the first eight words of the headline, `-2`, `-3` for a repeat, in CHANGELOG order. */
  address: string;
  /** The first sentence in plain text: the description of a page that has no summary. */
  headline: string;
  subsection: string | null;
  /** The bold first sentence as written, without its marks; `null` for an old entry that opens with none, or with a bold phrase that is no sentence. */
  lead: string | null;
  /** The markdown after the lead, or the whole entry when it has none. */
  body: string;
  /** The first sentence in markdown, with no bold marks: the line a folded entry and a list show. */
  firstSentence: string;
  /** The markdown after `firstSentence`, what a tap opens; `''` when that sentence is the whole entry. */
  rest: string;
}

export interface Release {
  /** `4.17.0`, or `2.0.x` for the section of the changes shipped in the 2.0.x packages. */
  version: string;
  /** `YYYY-MM-DD`; `null` for `2.0.x`. */
  date: string | null;
  /** `false` for a version on npm the CHANGELOG has no section for (its date comes from `releases.json`). */
  isInChangelog: boolean;
  /** The line of the section's `##` heading in the CHANGELOG; `null` without a section. */
  sectionLine: number | null;
  entries: ReleaseEntry[];
}

export interface EntryGroup {
  /** The heading of the group; `null` for the entries under no heading while nothing is marked «New». */
  title: string | null;
  entries: ReleaseEntry[];
  isFoldable: boolean;
}

export const unreleasedTitle = 'Unreleased';
export const upgradingTitle = 'Upgrading';
export const newGroupTitle = 'New';
export const otherChangesGroupTitle = 'Improved and fixed';
/** The versions from here on were published to npm under the current package name and have a git tag. */
export const firstTaggedVersion = '3.0.0';

const addressWordCount = 8;
const letterOrDigitPattern = /[\p{L}\p{N}]/u;
/** A version written as a key; inside a summary its quote would be escaped. */
const versionKeyPattern = /(?<!\\)"(\d+\.\d+\.(?:\d+|x))"\s*:/g;
const versionPattern = /^\d+\.\d+\.\d+$/;
const versionSectionPattern = /^## (\d+\.\d+\.\d+) — (\d{4}-\d{2}-\d{2})\s*$/;
const earlierSectionPattern = /^## Earlier changes, shipped in the (\d+\.\d+\.x) packages\s*$/;
const sectionLevel = 2;
const sectionPrefix = '## ';
/** The dot of `2.1` is none. */
const fullStopSource = /[.!?](?!\w)/.source;
/** The words of a pointer behind its file: up to its full stop, bold marks, the bracket around it, an empty line, or a list or code block below it. */
const pointerWordsSource = /(?:`[^`]*`|\([^()]*\)|(?!\*\*|\n\s*(?:(?:[-*+]|\d+[.)])\s|`{3}|\n))(?:[^`.!?()]|[.!?](?=\w)))*/.source;
const paragraphEndSource = /(?=\n\s*\n|$)/.source;
const pointerStartSource = /See\s+`agent\/[^`\n]*`/.source + pointerWordsSource;
/** Its first words or the whole of it in bold, the full stop inside the marks, outside them or missing at the end of its paragraph. */
const boldPointerSource = String.raw`\*\*${pointerStartSource}(?:${fullStopSource}\*\*|\*\*${pointerWordsSource}(?:${fullStopSource}|${paragraphEndSource}))`;
const plainPointerSource = String.raw`\b${pointerStartSource}(?:\*\*${pointerWordsSource}\*\*${pointerWordsSource})*(?:${fullStopSource}|(?=(?:\*\*)?${paragraphEndSource}))`;
/** In brackets after a finished sentence, its own full stop behind them. What comes before is looked at ahead of the spaces: behind them it would be sought anew from each one. */
const pointerSentenceInBracketsSource = String.raw`(?<=^|[.!?](?:\*\*)?)\s*\(${pointerStartSource}\)${fullStopSource}`;
/** In brackets that end a sentence of the entry: its full stop behind them stays. */
const pointerInBracketsSource = String.raw`\(${pointerStartSource}(?:${fullStopSource})?\)`;
/**
 * «See `agent/…` for the full plan.»: a pointer at a plan file no visitor can open. The CHANGELOG keeps it, the site leaves it out. It is
 * there for the one in 2.1.0: the release refuses a new one (`getUnpublishedPathViolations`), so it needs no more forms.
 */
const internalPointerPattern = new RegExp(String.raw`${pointerSentenceInBracketsSource}|\s*(?:${boldPointerSource}|${pointerInBracketsSource}|${plainPointerSource})`, 'g');
/** The entries of this release end with the step numbers of that same plan, `(S4)` or `(S19/#50)`. */
const stepLabelledVersion = '2.1.0';
const stepLabelPattern = /\s*\(S\d+(?:\/#\d+)?\)/g;
const boldLeadPattern = /^\*\*(?=\S)([\s\S]*?\S)\*\*\s*/;
const sentenceClosePattern = /[.!?…]["»)`]*$/;
const commandPattern = /`[^`]*`/;
const linkPattern = /\[[^\]]*\]\([^)]*\)/;
/** As markdown reads bold: no space right inside the marks, and `**` inside a command is part of the command. The group is what the marks enclose. */
const boldPhrasePattern = /\*\*(?!\s)((?:`[^`]*`|(?!\*\*)[^`])+)(?<!\s)\*\*/;
const unsplitPartSource = [boldPhrasePattern, commandPattern, linkPattern].map((pattern) => pattern.source).join('|');
/**
 * Up to the first sentence end that is not inside a bold phrase, a command or a link. Each of those is matched whole or not at all, and a
 * mark that opens none is plain text: with a choice the pattern would end a sentence inside bold words, and try every pairing of the marks
 * of a text that has no sentence end.
 */
const firstSentencePattern = new RegExp(`^(?:${unsplitPartSource}|(?!${unsplitPartSource})[\\s\\S])*?[.!?](?=\\s|$)`);
/** A command, kept as it is, or a bold phrase; the groups are what stays of each. */
const boldMarkPattern = new RegExp(`(${commandPattern.source})|${boldPhrasePattern.source}`, 'g');
/**
 * Where markdown misreads a wrapped line: the hyphen of a compound word at the end of a line (before «and» or «or» it is a hanging one),
 * and a line that goes on with «+ », which it takes for a list item (the CHANGELOG's lists use `-`). A code block is kept as it is.
 */
const wrappedLinePattern = /(?<codeBlock>`{3}[\s\S]*?`{3})|(?<compound>(?<=\w)-\n\s*(?=\w)(?!(?:and|or)\b))|(?<=\S)\n\s*\+ (?=\S)/g;

const releaseRecordSchema = z.strictObject({
  summary: z.string().min(1).optional(),
  new: z.array(z.string()).optional(),
  released: z.iso.date().optional(),
});

export type ReleaseRecord = z.infer<typeof releaseRecordSchema>;

const releaseRecordsSchema = z.record(z.string(), releaseRecordSchema);

export type ReleaseRecords = Record<string, ReleaseRecord>;

/** @description The records of `releases.json`, checked: a malformed file stops with the field it got wrong. */
export function parseReleaseRecords(text: string, fileName: string): ReleaseRecords {
  // `JSON.parse` keeps the last of two records of one version and drops the first without a word.
  const keys = [...text.matchAll(versionKeyPattern)].map((match) => match[1]);
  const repeated = keys.find((key, index) => keys.indexOf(key) !== index);
  if (repeated !== undefined) throw new SiteError(`${fileName}: ${repeated} has two records`);
  let parsed;
  try {
    parsed = releaseRecordsSchema.safeParse(JSON.parse(text));
  } catch (error) {
    throw new SiteError(`${fileName}: not JSON (${error instanceof Error ? error.message : 'unreadable'})`);
  }
  if (!parsed.success) throw new SiteError(`${fileName}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The lines of one entry as written, its list marker and the indent under it removed. */
function getEntrySource(lines: readonly string[]): string {
  const [first = '', ...rest] = lines;
  const markerWidth = listMarkerPattern.exec(first)?.[0].length ?? 0;
  const indent = new RegExp(`^ {0,${markerWidth}}`);
  return [first.slice(markerWidth), ...rest.map((line) => line.replace(indent, ''))].join('\n').trimEnd();
}

/** @description `general-is-now-a-chat-with-an-agent` for a headline: the address guides link to. */
export function getEntryAddress(headline: string): string {
  const words = headline.toLowerCase().replace(/['’]/g, '').split(/\s+/).filter((word) => letterOrDigitPattern.test(word));
  const address = words.slice(0, addressWordCount).join('-').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  return address === '' ? 'entry' : address;
}

function getFreeAddress(address: string, taken: ReadonlySet<string>): string {
  let candidate = address;
  for (let number = 2; taken.has(candidate); number += 1) candidate = `${address}-${number}`;
  return candidate;
}

/** @description `**Voice**: retried` → `Voice: retried`. */
function removeBoldMarks(text: string): string {
  return text.replace(boldMarkPattern, '$1$2');
}

/** @description What a page shows of an entry's text: without the references to plans that are not published. */
function removePlanReferences(text: string, version: string | null): string {
  const shown = text.replace(internalPointerPattern, '');
  return (version === stepLabelledVersion ? shown.replace(stepLabelPattern, '') : shown).trimStart();
}

/** @description `two-⏎instance` → `two-instance` and `pet⏎+ work` → `pet + work`, as the entry was meant to be read. */
function joinWrappedLines(text: string): string {
  return text.replace(wrappedLinePattern, (match, codeBlock: string | undefined, compound: string | undefined) => {
    if (codeBlock !== undefined) return match;
    return compound === undefined ? ' + ' : '-';
  });
}

/** @description An entry with no bold sentence as its first sentence (its whole first paragraph when that has no end) and what follows. */
function splitFirstSentence(source: string): Pick<ReleaseEntry, 'firstSentence' | 'rest'> {
  const paragraph = getMarkdownBlocks(source, 1)[0].token.raw.trimEnd();
  const sentence = firstSentencePattern.exec(paragraph)?.[0] ?? paragraph;
  return { firstSentence: removeBoldMarks(sentence), rest: source.slice(sentence.length).replace(/^ +/, '') };
}

/**
 * @description The entries of a section's body (the lines below its `##` heading), with their addresses. An address comes from the
 * CHANGELOG's own words, so what a page leaves out never moves one; an entry with no words left has no place on a page.
 */
export function getReleaseEntries(sectionBody: string, version: string | null = null): ReleaseEntry[] {
  const lines = sectionBody.split('\n');
  const found: ChangelogEntry[] = getChangelogEntries(sectionBody);
  const boundaries = [...found.map((entry) => entry.leadLineIndex), ...getHeadings(lines).map((heading) => heading.lineIndex), lines.length].sort((left, right) => left - right);
  let boundaryIndex = 0;
  const taken = new Set<string>();
  return found.flatMap((entry): ReleaseEntry[] => {
    // Entries come in the order of their lines, so the next boundary is never behind the one before.
    while (boundaries[boundaryIndex] <= entry.leadLineIndex) boundaryIndex += 1;
    const end = boundaries[boundaryIndex];
    const address = getFreeAddress(getEntryAddress(getEntryHeadline(entry.text)), taken);
    taken.add(address);
    const source = joinWrappedLines(removePlanReferences(getEntrySource(lines.slice(entry.leadLineIndex, end)), version));
    // Bold marks around a pointer may be all that is left of an entry.
    if (!letterOrDigitPattern.test(source)) return [];
    const bold = boldLeadPattern.exec(source);
    // «**Voice**: transcription is retried» opens with a label, not a sentence: as a heading it would cut the sentence in two.
    const lead = bold && (bold[0].length === source.length || sentenceClosePattern.test(bold[1])) ? bold : null;
    const body = lead ? source.slice(lead[0].length) : source;
    const { firstSentence, rest } = lead ? { firstSentence: lead[1], rest: body } : splitFirstSentence(source);
    return [{
      address,
      headline: getEntryHeadline(removePlanReferences(lead ? entry.text : removeBoldMarks(entry.text), version)),
      subsection: entry.subsection,
      lead: lead?.[1] ?? null,
      body,
      firstSentence,
      rest,
    }];
  });
}

/** @description The released sections of the CHANGELOG, in its order; `Unreleased` is never one of them. */
export function parseChangelog(changelogText: string, fileName: string): Release[] {
  const lines = changelogText.split('\n');
  const starts = getHeadings(lines).filter((heading) => heading.level === sectionLevel).map((heading) => heading.lineIndex);
  return starts.flatMap((start, position): Release[] => {
    const heading = lines[start];
    if (heading.trimEnd() === `${sectionPrefix}${unreleasedTitle}`) return [];
    const released = versionSectionPattern.exec(heading);
    const earlier = earlierSectionPattern.exec(heading);
    if (!released && !earlier) throw new SiteError(`${fileName}:${start + 1}: a section heading is neither «## X.Y.Z — YYYY-MM-DD» nor «## Unreleased»`);
    const version = released?.[1] ?? earlier?.[1] ?? '';
    const entries = getReleaseEntries(lines.slice(start + 1, starts[position + 1] ?? lines.length).join('\n'), version);
    return [{ version, date: released?.[2] ?? null, isInChangelog: true, sectionLine: start + 1, entries }];
  });
}

/**
 * @description Every version with a page, newest first: the CHANGELOG's sections plus the versions only `releases.json` names (a
 * `released` date, for a version on npm the CHANGELOG lacks), each put before the first older one.
 */
export function createReleases(changelogReleases: readonly Release[], records: ReleaseRecords, recordsFileName: string): Release[] {
  const releases: Release[] = [...changelogReleases];
  for (const [version, record] of Object.entries(records)) {
    const known = releases.find((release) => release.version === version);
    if (record.released !== undefined) {
      if (known) throw new SiteError(`${recordsFileName}: ${version} has a section in the CHANGELOG, so it takes no «released» date`);
      if (!versionPattern.test(version)) throw new SiteError(`${recordsFileName}: «released» belongs to a version X.Y.Z, not ${version}`);
      const olderIndex = releases.findIndex((release) => versionPattern.test(release.version) && (compareVersionTexts(release.version, version) ?? 0) < 0);
      releases.splice(olderIndex < 0 ? releases.length : olderIndex, 0, { version, date: record.released, isInChangelog: false, sectionLine: null, entries: [] });
    } else if (!known) {
      throw new SiteError(`${recordsFileName}: ${version} is in no section of the CHANGELOG`);
    }
  }
  for (const [version, record] of Object.entries(records)) {
    const addresses = new Set(releases.find((release) => release.version === version)?.entries.map((entry) => entry.address));
    const repeated = record.new?.find((address, index) => record.new?.indexOf(address) !== index);
    if (repeated !== undefined) throw new SiteError(`${recordsFileName}: ${version} names «${repeated}» twice in «new»`);
    for (const address of record.new ?? []) {
      if (!addresses.has(address)) throw new SiteError(`${recordsFileName}: ${version} has no entry «${address}»`);
    }
  }
  return releases;
}

/** @description Whether the version is one with a git tag and an npm page of the current package. */
export function checkIsTaggedVersion(version: string): boolean {
  return versionPattern.test(version) && (compareVersionTexts(version, firstTaggedVersion) ?? -1) >= 0;
}

/**
 * @description The groups of a version page: «Upgrading» first (never folded), «New» (the entries the record marks, out of any other
 * group), the entries under no heading, then the CHANGELOG's own other headings in its order. An empty group is left out.
 */
export function createEntryGroups(entries: readonly ReleaseEntry[], newAddresses: readonly string[], longestOpenGroup: number): EntryGroup[] {
  const checkIsUpgrading = (entry: ReleaseEntry): boolean => entry.subsection?.toLowerCase() === upgradingTitle.toLowerCase();
  const newEntries = newAddresses.flatMap((address) => entries.filter((entry) => entry.address === address && !checkIsUpgrading(entry)));
  const remainingEntries = entries.filter((entry) => !checkIsUpgrading(entry) && !newEntries.includes(entry));
  const headings = [...new Set(remainingEntries.flatMap((entry) => (entry.subsection === null ? [] : [entry.subsection])))];
  const groups: { title: string | null; entries: ReleaseEntry[] }[] = [
    { title: upgradingTitle, entries: entries.filter(checkIsUpgrading) },
    { title: newGroupTitle, entries: newEntries },
    { title: newEntries.length > 0 ? otherChangesGroupTitle : null, entries: remainingEntries.filter((entry) => entry.subsection === null) },
    ...headings.map((heading) => ({ title: heading, entries: remainingEntries.filter((entry) => entry.subsection === heading) })),
  ];
  return groups
    .filter((group) => group.entries.length > 0)
    .map((group) => ({ ...group, isFoldable: group.title !== upgradingTitle && group.entries.length > longestOpenGroup }));
}
