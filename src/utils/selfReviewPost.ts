/**
 * @description What of a self-review section goes to the topic — pure, no I/O. The agent carries its unanswered proposals over
 * from one compaction summary to the next, so the same list comes back at every compaction; the topic gets each item once. The
 * bot remembers the items it posted per topic (`StateStore.getPostedSelfReviewItems`) as fingerprints, never as text, and
 * {@link getSelfReviewPostPlan} picks the items no fingerprint matches.
 *
 * The agent also rewrites a carried-over item a little each time (its number, the markdown, «six times» → «more than ten
 * times»), so an equal text is not enough: two items are the same when they share most of their words
 * ({@link repeatedItemMinSimilarity}).
 */
import { createHash } from 'crypto';

/**
 * How alike two items are (the Dice coefficient of their word sets) when the later one may be a repeat. Chosen on the whole
 * self-reviews of 12 conversations: agents shorten and extend what they carry over, and those rewordings go down to about 0.5,
 * while two different items of one self-review scored 0.525 at most.
 */
const repeatedItemMinSimilarity = 0.55;
/** An item of fewer different words is a repeat only word for word: there one other word («lint» / «tests») makes another item. */
const minWordsForSimilarity = 8;
/** Base64url characters kept of a word's hash: 24 bits, plenty to tell the words of two items apart. */
const wordHashLength = 4;
/** The most words of one item a fingerprint holds; the lowest hashes are kept, so two alike items keep the same sample. */
const maxFingerprintWords = 128;
/** The most items remembered per topic; the ones not seen for longest go first. */
export const maxPostedSelfReviewItems = 200;

/** `1.`, `2)`, `**3.**`, `### 4.` at the start of a line. */
const numberedItemPattern = /^(\s*)(?:#{1,6}\s+)?(?:\*\*|__)?\d+[.)](?:\*\*|__)?\s+/;
const bulletItemPattern = /^(\s*)[-*•–—]\s+/;
const headingPattern = /^\s*#{1,6}\s/;

const wordSegmenter = new Intl.Segmenter('en', { granularity: 'word' });

/** What to post of a section, and what the topic has been shown once it is posted. */
export interface SelfReviewPostPlan {
  /** The text to post, `null` when the section holds nothing new. */
  text: string | null;
  /** The fingerprints to remember once `text` is in the topic. */
  postedItems: string[];
}

/** @description The least indent of the lines `pattern` matches, `null` when it matches none. */
function getListIndent(lines: readonly string[], pattern: RegExp): number | null {
  const indents = lines.flatMap((line) => pattern.exec(line)?.[1].length ?? []);
  return indents.length > 0 ? Math.min(...indents) : null;
}

/** @description The items of a list, each starting at a line `pattern` matches with `itemIndent`; what stands before the first one is no item. */
function getListItems(lines: readonly string[], pattern: RegExp, itemIndent: number): string[] {
  const items: string[][] = [];
  let isInItem = false;
  for (const line of lines) {
    if (pattern.exec(line)?.[1].length === itemIndent) {
      items.push([line]);
      isInItem = true;
    } else if (headingPattern.test(line)) {
      // A heading between items names a group of them: it belongs to none.
      isInItem = false;
    } else if (isInItem) {
      items[items.length - 1].push(line);
    }
  }
  return items.map((itemLines) => itemLines.join('\n').trimEnd());
}

/**
 * @description The items of a self-review section: the entries of its outermost list (a numbered one before a bulleted one of the
 * same indent), else its paragraphs. A list nested in an item stays in it.
 */
export function getSelfReviewItems(section: string): string[] {
  const lines = section.split(/\r?\n/);
  const numberIndent = getListIndent(lines, numberedItemPattern);
  const bulletIndent = getListIndent(lines, bulletItemPattern);
  if (numberIndent !== null && (bulletIndent === null || numberIndent <= bulletIndent)) return getListItems(lines, numberedItemPattern, numberIndent);
  if (bulletIndent !== null) return getListItems(lines, bulletItemPattern, bulletIndent);
  return section.split(/\r?\n\s*\r?\n/).map((paragraph) => paragraph.trim()).filter((paragraph) => paragraph !== '');
}

/** @description An item as the bot remembers it: the sorted short hashes of its different words, without its number, punctuation and markdown. */
export function getSelfReviewItemFingerprint(item: string): string {
  const text = item.replace(numberedItemPattern, '').normalize('NFKC').toLowerCase();
  const hashes = new Set<string>();
  for (const { segment, isWordLike } of wordSegmenter.segment(text)) {
    if (isWordLike) hashes.add(createHash('sha256').update(segment).digest('base64url').slice(0, wordHashLength));
  }
  return [...hashes].sort().slice(0, maxFingerprintWords).join('');
}

function getFingerprintWords(fingerprint: string): Set<string> {
  const words = new Set<string>();
  for (let index = 0; index < fingerprint.length; index += wordHashLength) words.add(fingerprint.slice(index, index + wordHashLength));
  return words;
}

/** An item with its fingerprint read once: a plan compares every item of a section with every remembered one. */
interface ComparedItem {
  fingerprint: string;
  words: ReadonlySet<string>;
}

function getComparedItem(fingerprint: string): ComparedItem {
  return { fingerprint, words: getFingerprintWords(fingerprint) };
}

/** @description How alike two items are when one may be a repeat of the other, 0 when it cannot be. */
function getRepeatSimilarity(item: ComparedItem, postedItem: ComparedItem): number {
  if (item.fingerprint === postedItem.fingerprint) return 1;
  if (Math.min(item.words.size, postedItem.words.size) < minWordsForSimilarity) return 0;
  let sharedCount = 0;
  for (const word of item.words) {
    if (postedItem.words.has(word)) sharedCount += 1;
  }
  const similarity = (2 * sharedCount) / (item.words.size + postedItem.words.size);
  return similarity >= repeatedItemMinSimilarity ? similarity : 0;
}

/**
 * @description Which part of `section` the topic has not been shown yet. Every item new ⇒ the section as the agent wrote it;
 * some ⇒ those items alone, under the agent's own numbers (the person answers «do 18» and the agent's summary knows it by
 * that number); none ⇒ nothing.
 *
 * A posted item is repeated by the ONE item of the section most like it: the agent that lists two alike items side by side
 * means two, so the other one is new. A repeated item keeps the fingerprint of the wording that WAS posted, so an item that
 * grows a little at every compaction is posted again once it says something else.
 */
export function getSelfReviewPostPlan(section: string, postedItems: readonly string[]): SelfReviewPostPlan {
  const items = getSelfReviewItems(section);
  const comparedItems = items.map((item) => getComparedItem(getSelfReviewItemFingerprint(item)));
  const repeatedIndexes = new Set<number>();
  const droppedPostedItems: string[] = [];
  const carriedPostedItems: string[] = [];
  for (const postedItem of postedItems.map(getComparedItem)) {
    const similarities = comparedItems.map((item) => getRepeatSimilarity(item, postedItem));
    const best = Math.max(0, ...similarities);
    (best > 0 ? carriedPostedItems : droppedPostedItems).push(postedItem.fingerprint);
    if (best === 0) continue;
    // One item even when several are equally alike; only an item the agent wrote twice in the same words goes with it.
    const repeatedFingerprint = comparedItems[similarities.indexOf(best)].fingerprint;
    for (const [index, item] of comparedItems.entries()) {
      if (item.fingerprint === repeatedFingerprint) repeatedIndexes.add(index);
    }
  }
  const newItems = items.filter((_, index) => !repeatedIndexes.has(index));
  if (newItems.length === 0) return { text: null, postedItems: [...postedItems] };
  const newFingerprints = comparedItems.filter((_, index) => !repeatedIndexes.has(index)).map((item) => item.fingerprint);
  return {
    text: newItems.length === items.length ? section : newItems.join('\n'),
    // The ones the agent still carries go after the ones it dropped: the cap forgets from the front.
    postedItems: [...droppedPostedItems, ...carriedPostedItems, ...newFingerprints].slice(-maxPostedSelfReviewItems),
  };
}
