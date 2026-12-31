/**
 * `yarn site`: the Changelog and Guides pages (README beside this file).
 *
 *   build [--out <dir>]   write the site to <dir> (default `_site`); asks neither npm nor the web
 *   check [<slug> …]      build in memory, then what a release can break: commands and links of the named guides (all without a slug),
 *                         and, without a slug, versions on npm without a page
 *   pending               versions on npm with no live page (or whose page could not be asked for), and versions not yet curated
 */
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { findUncuratedVersions, findUnknownCommands, findVersionsWithoutPage, getExternalLinks, getPublishedVersions } from './checkSite';
import { getVersionPagePath } from './changelogPages';
import { askForPage, mapWithLimit, networkTimeoutMs, readLimitedText, requestsAtOnce } from './network';
import { planSite } from './planSite';
import { npmPackageName, siteBaseUrl, SiteError } from './siteFacts';
import { docsDir, readSiteSources, repositoryRoot } from './siteSources';
import { writeSite } from './writeSite';

const defaultOutputDir = '_site';
const registryUrl = `https://registry.npmjs.org/${npmPackageName}`;
const commandsReferencePath = 'docs/commands.md';
/** The abbreviated record of the package, far under this for hundreds of versions. */
const registryMaxBytes = 10 * 1024 * 1024;
const registryAccept = 'application/vnd.npm.install-v1+json';
const gitTimeoutMs = 30_000;

const usage = `usage:
  yarn site build [--out <dir>]
  yarn site check [<guide slug> …]
  yarn site pending`;

class UsageError extends Error {}

const registrySchema = z.object({ versions: z.record(z.string(), z.unknown()) });

function runGit(args: readonly string[]): string {
  const result = spawnSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', timeout: gitTimeoutMs });
  if (result.status !== 0) throw new SiteError(`git ${args.join(' ')} failed: ${result.stderr || result.error?.message}`);
  return result.stdout;
}

/** `docs/commands.md` of the newest `v*` tag: what the newest published version has, whatever `main` has already. */
function readPublishedCommandsReference(): string {
  const [tag] = runGit(['tag', '--list', 'v*', '--sort=-version:refname']).split('\n');
  if (!tag) throw new SiteError('no v* tag: fetch the tags');
  return runGit(['show', `${tag}:${commandsReferencePath}`]);
}

async function readRegistryVersions(): Promise<string[]> {
  const response = await fetch(registryUrl, { headers: { accept: registryAccept }, signal: AbortSignal.timeout(networkTimeoutMs) });
  if (!response.ok) throw new SiteError(`${registryUrl} answered ${response.status}`);
  const text = await readLimitedText(response, registryMaxBytes);
  return Object.keys(registrySchema.parse(JSON.parse(text)).versions);
}

async function checkSite(slugs: readonly string[]): Promise<string[]> {
  const plan = planSite(readSiteSources());
  const unknownSlugs = slugs.filter((slug) => !plan.guides.some((guide) => guide.slug === slug));
  if (unknownSlugs.length > 0) throw new UsageError(`no guide ${unknownSlugs.join(', ')}`);
  const guides = slugs.length === 0 ? plan.guides : plan.guides.filter((guide) => slugs.includes(guide.slug));
  const problems: string[] = [];
  const commandsReference = guides.length > 0 ? readPublishedCommandsReference() : '';
  for (const guide of guides) {
    for (const command of findUnknownCommands(guide, commandsReference)) {
      problems.push(`${guide.fileName}: the newest published version has no command ${command}`);
    }
    const answers = await mapWithLimit(getExternalLinks(guide), requestsAtOnce, async (url) => {
      const answer = await askForPage(url);
      return { url, answer };
    });
    for (const { url, answer } of answers) {
      if (answer.state === 'missing') problems.push(`${guide.fileName}: ${url} ${answer.reason}`);
      if (answer.state === 'unknown') problems.push(`${guide.fileName}: ${url} could not be checked (${answer.reason}): try again`);
    }
  }
  if (slugs.length === 0) {
    const registryVersions = await readRegistryVersions();
    for (const version of findVersionsWithoutPage(registryVersions, plan.releases)) {
      problems.push(`${version} is on npm and has no page`);
    }
  }
  return problems;
}

async function printPending(): Promise<void> {
  const plan = planSite(readSiteSources());
  const registryVersions = await readRegistryVersions();
  const answers = await mapWithLimit(getPublishedVersions(registryVersions), requestsAtOnce, async (version) => {
    const answer = await askForPage(`${siteBaseUrl}${getVersionPagePath(version)}`);
    return { version, answer };
  });
  const getVersionsInState = (state: 'missing' | 'unknown'): string =>
    answers.filter(({ answer }) => answer.state === state).map(({ version }) => version).join(', ') || 'none';
  process.stdout.write(`no live page: ${getVersionsInState('missing')}\n`);
  process.stdout.write(`could not be checked (ask again later, this says nothing about the page): ${getVersionsInState('unknown')}\n`);
  process.stdout.write(`not curated (no summary or no «new» list): ${findUncuratedVersions(plan.releases, plan.records).join(', ') || 'none'}\n`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' } } });
  const [subcommand, ...rest] = positionals;
  if (subcommand === 'build' && rest.length === 0) {
    const outputDir = path.resolve(values.out ?? path.join(repositoryRoot, defaultOutputDir));
    const plan = planSite(readSiteSources());
    writeSite(plan, { outputDir, repositoryRoot, docsDir });
    process.stdout.write(`${outputDir}: ${plan.releases.length} version pages, ${plan.guides.length} guides, ${plan.pages.size + plan.copiedFiles.length} files\n`);
  } else if (subcommand === 'check') {
    const problems = await checkSite(rest);
    for (const problem of problems) process.stdout.write(`${problem}\n`);
    if (problems.length > 0) process.exitCode = 1;
    else process.stdout.write('nothing to correct\n');
  } else if (subcommand === 'pending' && rest.length === 0) {
    await printPending();
  } else {
    throw new UsageError(usage);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
