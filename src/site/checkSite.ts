/**
 * What a release can break by itself and no push of ours did: a command a guide names that the newest published version does not have, a
 * dead link, a version on npm without a page. `yarn site check` and `yarn site pending` feed these; a build never does. Pure.
 */
import { Marked } from 'marked';
import type { Guide } from './guides';
import type { Release, ReleaseRecords } from './releases';

const publishedVersionPattern = /^\d+\.\d+\.\d+$/;
/** `/bind` in «/bind .», not the `/data` of a path nor the `/license` of an address. */
const slashCommandPattern = /(?<![\w./~:-])\/[a-z][a-z0-9_]*(?![\w/.-]*[\w/])/g;
const externalPattern = /^https?:/i;

/** @description The slash commands the code of a Markdown text names (inline code and fenced blocks). */
export function getSlashCommands(markdown: string): Set<string> {
  const commands = new Set<string>();
  const marked = new Marked({ gfm: true });
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type !== 'codespan' && token.type !== 'code') return;
    for (const match of token.text.matchAll(slashCommandPattern)) commands.add(match[0]);
  });
  return commands;
}

/** @description The commands of the guide that `commandsReference` (`docs/commands.md` of the newest published version) does not name. */
export function findUnknownCommands(guide: Guide, commandsReference: string): string[] {
  const known = getSlashCommands(commandsReference);
  return [...getSlashCommands(guide.body)].filter((command) => !known.has(command));
}

/** @description The web addresses a guide points at, its «Read next» included. */
export function getExternalLinks(guide: Guide): string[] {
  const links = new Set<string>();
  const marked = new Marked({ gfm: true });
  marked.walkTokens(marked.lexer(guide.body), (token) => {
    if (token.type === 'link' && externalPattern.test(token.href)) links.add(token.href);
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

export function findVersionsWithoutSummary(releases: readonly Release[], records: ReleaseRecords): string[] {
  return releases.map((release) => release.version).filter((version) => records[version]?.summary === undefined);
}
