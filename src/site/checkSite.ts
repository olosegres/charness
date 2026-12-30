/**
 * What a release can break by itself and no push of ours did: a command a guide names that the newest published version does not have, a
 * dead link, a version on npm without a page. `yarn site check` and `yarn site pending` feed these; a build never does. Pure.
 */
import { Marked, type Token } from 'marked';
import type { Guide } from './guides';
import { checkIsWebAddress } from './markdown';
import type { Release, ReleaseRecords } from './releases';

const publishedVersionPattern = /^\d+\.\d+\.\d+$/;
/** `/bind` in «/bind .», not the `/data` of a path nor the `/license` of an address. */
const slashCommandPattern = /(?<![\w./~:-])\/[a-z][a-z0-9_]*(?![\w/.-]*[\w/])/g;

/** A token of the text a reader sees that holds no token of its own: prose, code, a picture's description. */
function getVisibleText(token: Token): string {
  if (token.type === 'codespan' || token.type === 'code' || token.type === 'image') return token.text;
  if (token.type === 'text' && !('tokens' in token && token.tokens)) return token.text;
  return '';
}

/**
 * @description The slash commands a Markdown text names: in code alone (`isProseRead: false`, for a reference whose commands are
 * all marked as code) or in everything a reader sees, link addresses left out.
 */
export function getSlashCommands(markdown: string, { isProseRead = true } = {}): Set<string> {
  const commands = new Set<string>();
  const marked = new Marked({ gfm: true });
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (!isProseRead && token.type !== 'codespan' && token.type !== 'code') return;
    for (const match of getVisibleText(token).matchAll(slashCommandPattern)) commands.add(match[0]);
  });
  return commands;
}

/** @description The commands of the guide that `commandsReference` (`docs/commands.md` of the newest published version) does not name. */
export function findUnknownCommands(guide: Guide, commandsReference: string): string[] {
  const known = getSlashCommands(commandsReference, { isProseRead: false });
  const nextTexts = guide.next.flatMap((link) => ('text' in link ? [link.text] : []));
  const texts = [guide.title, guide.description, guide.body, ...nextTexts];
  return [...new Set(texts.flatMap((text) => [...getSlashCommands(text)]))].filter((command) => !known.has(command));
}

/** @description The web addresses a guide points at, its «Read next» included. */
export function getExternalLinks(guide: Guide): string[] {
  const links = new Set<string>();
  const marked = new Marked({ gfm: true });
  marked.walkTokens(marked.lexer(guide.body), (token) => {
    if (token.type === 'link' && checkIsWebAddress(token.href)) links.add(token.href);
  });
  for (const link of guide.next) {
    if ('url' in link) links.add(link.url);
  }
  return [...links];
}

/** @description The released versions among the registry's (a prerelease such as `0.0.0-stage` is none). */
export function getPublishedVersions(registryVersions: readonly string[]): string[] {
  return registryVersions.filter((version) => publishedVersionPattern.test(version));
}

export function findVersionsWithoutPage(registryVersions: readonly string[], releases: readonly Release[]): string[] {
  const pages = new Set(releases.map((release) => release.version));
  return getPublishedVersions(registryVersions).filter((version) => !pages.has(version));
}

/** @description The versions whose record still lacks its summary or its «New» list (an empty list says «nothing new»). */
export function findUncuratedVersions(releases: readonly Release[], records: ReleaseRecords): string[] {
  return releases
    .map((release) => release.version)
    .filter((version) => records[version]?.summary === undefined || records[version]?.new === undefined);
}
