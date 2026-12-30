/**
 * A guide's source, `docs/guides/<slug>/index.md`: front matter, then the fixed structure — the problem and the way out (with a picture),
 * sections of steps, «Watch for». «Read next» comes from the front matter's `next`, the install line from the generator. Every refusal
 * names the file and the line. Pure.
 */
import { Marked, type Token, type Tokens } from 'marked';
import { findAccountPaths } from '../release/commitMessagePrivacy';
import { guideGroups, SiteError } from './siteFacts';

export type GuideGroup = (typeof guideGroups)[number];

/** A link of «Read next»: a guide of the site by its slug, or a page elsewhere (the docs). */
export type NextLink = { slug: string } | { text: string; url: string };

export interface GuidePicture {
  file: string;
  alt: string;
  line: number;
}

export interface Guide {
  slug: string;
  fileName: string;
  title: string;
  /** The problem in one line: the list's line and the page's description. */
  description: string;
  group: GuideGroup;
  published: string;
  updated: string;
  /** The lowest version the steps work in. */
  since: string | null;
  /** `<version>#<entry address>` of the changes the guide is about. */
  features: string[];
  next: NextLink[];
  /** The text below the front matter. */
  body: string;
  /** The file's line on which `body` starts. */
  bodyLine: number;
  pictures: GuidePicture[];
}

export const watchForTitle = 'Watch for';
export const readNextTitle = 'Read next';

const frontMatterFence = '---';
const singleKeys = ['title', 'description', 'group', 'published', 'updated', 'since'] as const;
const listKeys = ['features', 'next'] as const;
const requiredKeys = ['title', 'description', 'group', 'published', 'updated'] as const;
const keyLinePattern = /^([a-z]+):\s*(.*)$/;
const itemLinePattern = /^\s+-\s+(.*)$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const featurePattern = /^(\d+\.\d+\.(?:\d+|x))#([\p{L}\p{N}-]+)$/u;
const externalNextPattern = /^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The longest list of «Watch for» and of «Read next». */
const mostWatchForItems = 3;
const mostNextLinks = 2;
/** A Telegram chat or user id, or a link into a private chat. A made-up one repeats a digit (`-1001111111111`). */
const longNumberPattern = /(?<![\d.])\d{9,}(?!\d|\.\d)/g;
const privateChatLinkPattern = /t\.me\/c\/\d+/;

interface FrontMatter {
  values: Map<string, { value: string; line: number }>;
  lists: Map<string, { value: string; line: number }[]>;
  bodyLine: number;
  body: string;
}

function createGuideError(fileName: string, line: number, message: string): SiteError {
  return new SiteError(`${fileName}:${line}: ${message}`);
}

function checkIsKnownKey<TKey extends string>(keys: readonly TKey[], key: string): boolean {
  return keys.some((known) => known === key);
}

function parseFrontMatter(text: string, fileName: string): FrontMatter {
  const lines = text.split('\n');
  if (lines[0] !== frontMatterFence) throw createGuideError(fileName, 1, 'a guide starts with its front matter between two «---» lines');
  const end = lines.indexOf(frontMatterFence, 1);
  if (end < 0) throw createGuideError(fileName, 1, 'the front matter has no closing «---»');
  const values: FrontMatter['values'] = new Map();
  const lists: FrontMatter['lists'] = new Map();
  let openList: { value: string; line: number }[] | null = null;
  for (let index = 1; index < end; index += 1) {
    const line = index + 1;
    const item = itemLinePattern.exec(lines[index]);
    if (item) {
      if (!openList) throw createGuideError(fileName, line, 'a «- » item belongs under «features:» or «next:»');
      openList.push({ value: item[1].trim(), line });
      continue;
    }
    if (lines[index].trim() === '') continue;
    const pair = keyLinePattern.exec(lines[index]);
    if (!pair) throw createGuideError(fileName, line, 'not a «key: value» line');
    const [, key, value] = pair;
    if (values.has(key) || lists.has(key)) throw createGuideError(fileName, line, `«${key}» is given twice`);
    openList = null;
    if (checkIsKnownKey(listKeys, key)) {
      if (value !== '') throw createGuideError(fileName, line, `«${key}» takes «- » items on the lines below it`);
      openList = [];
      lists.set(key, openList);
    } else if (checkIsKnownKey(singleKeys, key)) {
      if (/^(["']).*\1$/.test(value.trim())) throw createGuideError(fileName, line, `write «${key}» without quotes around it: they would be shown`);
      values.set(key, { value: value.trim(), line });
    } else {
      throw createGuideError(fileName, line, `unknown key «${key}»`);
    }
  }
  return { values, lists, bodyLine: end + 2, body: lines.slice(end + 1).join('\n') };
}

interface BodyBlock {
  token: Token;
  line: number;
}

function getBodyBlocks(body: string, bodyLine: number): BodyBlock[] {
  let line = bodyLine;
  return new Marked({ gfm: true }).lexer(body).map((token) => {
    const block = { token, line };
    line += token.raw.split('\n').length - 1;
    return block;
  });
}

function checkIsHeading(token: Token): token is Tokens.Heading {
  return token.type === 'heading';
}

function checkIsList(token: Token): token is Tokens.List {
  return token.type === 'list';
}

function checkIsImage(token: Token): token is Tokens.Image {
  return token.type === 'image';
}

function findTokens(token: Token): Token[] {
  const found: Token[] = [];
  new Marked({ gfm: true }).walkTokens([token], (child) => {
    found.push(child);
  });
  return found;
}

/** A paragraph that is only a picture is no sentence of the problem or the way out. */
function checkIsSentenceBlock(token: Token): boolean {
  if (token.type !== 'paragraph') return false;
  return (token.tokens ?? []).some((child) => child.type !== 'image' && child.raw.trim() !== '');
}

function checkStructure(blocks: readonly BodyBlock[], fileName: string, bodyLine: number): void {
  const headingPositions = blocks.flatMap((block, position) => (checkIsHeading(block.token) && block.token.depth <= 2 ? [position] : []));
  for (const block of blocks) {
    if (checkIsHeading(block.token) && block.token.depth === 1) throw createGuideError(fileName, block.line, 'no «# » heading: the title is the front matter\'s');
  }
  const opening = blocks.slice(0, headingPositions[0] ?? blocks.length);
  if (opening.filter((block) => checkIsSentenceBlock(block.token)).length < 2) {
    throw createGuideError(fileName, bodyLine, 'the guide opens with two paragraphs: the problem, then the way out');
  }
  if (!opening.some((block) => findTokens(block.token).some(checkIsImage))) {
    throw createGuideError(fileName, bodyLine, 'the opening has a picture of the problem solved');
  }
  const sections = headingPositions.map((position, index) => {
    const block = blocks[position];
    return {
      title: checkIsHeading(block.token) ? block.token.text : '',
      line: block.line,
      content: blocks.slice(position + 1, headingPositions[index + 1] ?? blocks.length),
    };
  });
  const readNext = sections.find((section) => section.title === readNextTitle);
  if (readNext) throw createGuideError(fileName, readNext.line, `«${readNextTitle}» is written from the front matter's «next», not in the text`);
  const last = sections.at(-1);
  if (!last || last.title !== watchForTitle) throw createGuideError(fileName, last?.line ?? bodyLine, `the guide ends with «## ${watchForTitle}»`);
  const actions = sections.slice(0, -1);
  if (actions.length === 0) throw createGuideError(fileName, last.line, 'at least one «## » section with the steps comes before «Watch for»');
  if (actions.some((section) => section.title === watchForTitle)) throw createGuideError(fileName, last.line, `«${watchForTitle}» stands once`);
  const checkHasSteps = (content: readonly BodyBlock[]): boolean => content.some((block) => checkIsList(block.token) && block.token.ordered);
  if (!actions.some((section) => checkHasSteps(section.content))) throw createGuideError(fileName, actions[0].line, 'the steps are a numbered list');
  const limits = last.content.flatMap((block) => (checkIsList(block.token) ? block.token.items : []));
  if (limits.length < 1 || limits.length > mostWatchForItems) {
    throw createGuideError(fileName, last.line, `«${watchForTitle}» is a list of 1 to ${mostWatchForItems} limits`);
  }
}

function getPictures(blocks: readonly BodyBlock[], fileName: string): GuidePicture[] {
  return blocks.flatMap((block) =>
    findTokens(block.token).filter(checkIsImage).map((image) => {
      if (image.text.trim() === '') throw createGuideError(fileName, block.line, `the picture ${image.href} has no description`);
      if (!/^[\w-]+\.png$/.test(image.href)) throw createGuideError(fileName, block.line, `a picture is a PNG of the guide's own folder, not «${image.href}»`);
      return { file: image.href, alt: image.text, line: block.line };
    }),
  );
}

/** A made-up number repeats one digit, alone or behind a supergroup's `100`. */
function checkIsRealLookingNumber(digits: string): boolean {
  return !/^(?:100)?(\d)\1+$/.test(digits);
}

/**
 * @description The privacy gate of what the site publishes: a path into an account's folder, a real-looking chat or user id, a
 * link into a private chat. `text` is a file's content, or a name the site publishes; the error names its line.
 */
export function checkIdentifiers(text: string, fileName: string): void {
  const [accountPath] = findAccountPaths(text);
  if (accountPath) throw createGuideError(fileName, accountPath.lineNumber, `a path into an account's folder (/${accountPath.rootFolder}/…)`);
  text.split('\n').forEach((line, index) => {
    const isRealId = [...line.matchAll(longNumberPattern)].some((match) => checkIsRealLookingNumber(match[0]));
    if (isRealId || privateChatLinkPattern.test(line)) throw createGuideError(fileName, index + 1, 'a real-looking chat or user id');
  });
}

function getNextLink(value: string, line: number, fileName: string, slug: string): NextLink {
  const external = externalNextPattern.exec(value);
  if (external) return { text: external[1], url: external[2] };
  if (!slugPattern.test(value) || value === slug) throw createGuideError(fileName, line, '«next» takes another guide\'s slug or «[text](https://…)»');
  return { slug: value };
}

/**
 * @description The guide `text` holds, checked on its own: structure, pictures and identifiers. What it points at (versions, entries,
 * other guides) is checked against the site by {@link checkGuideReferences}.
 */
export function parseGuide(slug: string, text: string, fileName: string): Guide {
  if (!slugPattern.test(slug)) throw new SiteError(`${fileName}: a guide's folder is named with lowercase words and dashes`);
  checkIdentifiers(text, fileName);
  const { values, lists, body, bodyLine } = parseFrontMatter(text, fileName);
  for (const key of requiredKeys) {
    if (!values.get(key)?.value) throw createGuideError(fileName, 1, `the front matter has no «${key}»`);
  }
  const read = (key: string): { value: string; line: number } => values.get(key) ?? { value: '', line: 1 };
  const group = guideGroups.find((known) => known === read('group').value);
  if (!group) throw createGuideError(fileName, read('group').line, `unknown group «${read('group').value}»`);
  for (const key of ['published', 'updated']) {
    const { value, line } = read(key);
    if (!datePattern.test(value) || Number.isNaN(Date.parse(value))) throw createGuideError(fileName, line, `«${key}» is a date YYYY-MM-DD`);
  }
  const features = lists.get('features') ?? [];
  for (const feature of features) {
    if (!featurePattern.test(feature.value)) throw createGuideError(fileName, feature.line, 'a feature is «<version>#<entry address>»');
  }
  const next = lists.get('next') ?? [];
  for (const list of [features, next]) {
    const repeated = list.find((item, index) => list.findIndex((other) => other.value === item.value) !== index);
    if (repeated) throw createGuideError(fileName, repeated.line, `«${repeated.value}» is listed twice`);
  }
  if (next.length < 1 || next.length > mostNextLinks) throw createGuideError(fileName, next[0]?.line ?? 1, `«next» names 1 or ${mostNextLinks} links`);
  const blocks = getBodyBlocks(body, bodyLine);
  checkStructure(blocks, fileName, bodyLine);
  return {
    slug,
    fileName,
    title: read('title').value,
    description: read('description').value,
    group,
    published: read('published').value,
    updated: read('updated').value,
    since: values.get('since')?.value ?? null,
    features: features.map((feature) => feature.value),
    next: next.map((link) => getNextLink(link.value, link.line, fileName, slug)),
    body,
    bodyLine,
    pictures: getPictures(blocks, fileName),
  };
}

/** The first line of the file that holds `needle`, for an error about something the front matter names. */
export function findGuideLine(text: string, needle: string): number {
  return Math.max(0, text.split('\n').findIndex((line) => line.includes(needle))) + 1;
}

export interface GuideTargets {
  /** The versions a «since» may name. */
  versions: ReadonlySet<string>;
  /** Every `<version>#<address>` of the changelog pages. */
  entries: ReadonlySet<string>;
  /** Every guide of the site. */
  slugs: ReadonlySet<string>;
}

export function checkGuideReferences(guide: Guide, text: string, targets: GuideTargets): void {
  const fail = (needle: string, message: string): never => {
    throw createGuideError(guide.fileName, findGuideLine(text, needle), message);
  };
  if (guide.since !== null && !targets.versions.has(guide.since)) fail('since:', `«since: ${guide.since}» is no published version`);
  for (const feature of guide.features) {
    if (!targets.entries.has(feature)) fail(feature, `no entry «${feature}» on a changelog page`);
  }
  for (const link of guide.next) {
    if ('slug' in link && !targets.slugs.has(link.slug)) fail(`- ${link.slug}`, `no guide «${link.slug}»`);
  }
}
