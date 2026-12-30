/**
 * `yarn site`: the Changelog and Guides pages (README beside this file).
 *
 *   build [--out <dir>]   write the site to <dir> (default `_site`); asks neither npm nor the web
 *   check [<slug> …]      build in memory, then what a release can break: commands and links of the named guides (all without a slug),
 *                         and, without a slug, versions on npm without a page
 *   pending               versions on npm with no live page, and versions with no summary
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { dataDirFs } from '../dataDirFs';
import { findUnknownCommands, findVersionsWithoutPage, findVersionsWithoutSummary, getExternalLinks, getPublishedVersions } from './checkSite';
import { getVersionPagePath } from './changelogPages';
import { planSite, type SitePlan } from './planSite';
import { npmPackageName, siteBaseUrl, SiteError } from './siteFacts';
import { docsDir, readSiteSources, repositoryRoot } from './siteSources';

const defaultOutputDir = '_site';
const sitemapFileName = 'sitemap.xml';
const registryUrl = `https://registry.npmjs.org/${npmPackageName}`;
const commandsReferencePath = 'docs/commands.md';
const networkTimeoutMs = 30_000;
const gitTimeoutMs = 30_000;

const usage = `usage:
  yarn site build [--out <dir>]
  yarn site check [<guide slug> …]
  yarn site pending`;

class UsageError extends Error {}

const registrySchema = z.object({ versions: z.record(z.string(), z.unknown()) });

/** An earlier build is replaced; any other folder with something in it is left alone. */
function prepareOutputDir(outputDir: string): void {
  const checkHolds = (folder: string, inner: string): boolean => !path.relative(folder, inner).startsWith('..');
  if (checkHolds(docsDir, outputDir) || checkHolds(outputDir, repositoryRoot)) throw new UsageError(`${outputDir} is no folder to build into`);
  if (fs.existsSync(outputDir) && fs.readdirSync(outputDir).length > 0) {
    if (!fs.existsSync(path.join(outputDir, sitemapFileName))) throw new UsageError(`${outputDir} holds something that is no earlier build: remove it first`);
    dataDirFs.rmSync(outputDir, { recursive: true, force: true });
  }
  dataDirFs.mkdirSync(outputDir, { recursive: true });
}

function writeSite(plan: SitePlan, outputDir: string): void {
  prepareOutputDir(outputDir);
  const getTarget = (sitePath: string): string => {
    const target = path.join(outputDir, sitePath);
    dataDirFs.mkdirSync(path.dirname(target), { recursive: true });
    return target;
  };
  for (const sitePath of plan.copiedFiles) dataDirFs.copyFileSync(path.join(docsDir, sitePath), getTarget(sitePath));
  for (const [sitePath, content] of plan.pages) dataDirFs.writeFileSync(getTarget(sitePath), content);
}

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
  const response = await fetch(registryUrl, { signal: AbortSignal.timeout(networkTimeoutMs) });
  if (!response.ok) throw new SiteError(`${registryUrl} answered ${response.status}`);
  return Object.keys(registrySchema.parse(await response.json()).versions);
}

/** Why `url` cannot be read, `null` when it can. A server that refuses HEAD is asked again with GET. */
async function getLinkFailure(url: string): Promise<string | null> {
  try {
    const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(networkTimeoutMs) });
    if (head.ok) return null;
    const read = await fetch(url, { signal: AbortSignal.timeout(networkTimeoutMs) });
    await read.body?.cancel();
    return read.ok ? null : `answers ${read.status}`;
  } catch (error) {
    return error instanceof Error ? error.message : 'cannot be reached';
  }
}

async function check(slugs: readonly string[]): Promise<string[]> {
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
    const failures = await Promise.all(getExternalLinks(guide).map(async (url) => ({ url, failure: await getLinkFailure(url) })));
    for (const { url, failure } of failures) {
      if (failure !== null) problems.push(`${guide.fileName}: ${url} ${failure}`);
    }
  }
  if (slugs.length === 0) {
    for (const version of findVersionsWithoutPage(await readRegistryVersions(), plan.releases)) {
      problems.push(`${version} is on npm and has no page`);
    }
  }
  return problems;
}

async function printPending(): Promise<void> {
  const plan = planSite(readSiteSources());
  const published = getPublishedVersions(await readRegistryVersions());
  const failures = await Promise.all(published.map(async (version) => ({ version, failure: await getLinkFailure(`${siteBaseUrl}${getVersionPagePath(version)}`) })));
  const unpublished = failures.filter(({ failure }) => failure !== null).map(({ version }) => version);
  process.stdout.write(`no live page: ${unpublished.join(', ') || 'none'}\n`);
  process.stdout.write(`no summary: ${findVersionsWithoutSummary(plan.releases, plan.records).join(', ') || 'none'}\n`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' } } });
  const [subcommand, ...rest] = positionals;
  if (subcommand === 'build' && rest.length === 0) {
    const outputDir = path.resolve(values.out ?? path.join(repositoryRoot, defaultOutputDir));
    const plan = planSite(readSiteSources());
    writeSite(plan, outputDir);
    process.stdout.write(`${outputDir}: ${plan.releases.length} version pages, ${plan.guides.length} guides, ${plan.pages.size + plan.copiedFiles.length} files\n`);
  } else if (subcommand === 'check') {
    const problems = await check(rest);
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
