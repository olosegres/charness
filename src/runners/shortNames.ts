import * as path from 'path';
import { z } from 'zod';
import { createConfigFileLoader, writeJsonFileAtomically, type ConfigFileLoad } from '../configDirFile';
import { getCaughtErrnoCode } from '../utils/errnoCode';
import { findOtherRunnersJobRecords, type JobRecordsAsker } from '../remoteRun/jobRecords';
import { anyRunnerWord, loadRunnersConfigAt, runnerNamePattern } from '../remoteRun/runnersConfig';
import { hubIdSchema } from './hubIds';
import { withHubLock, ensureHubDir } from './hubLock';
import { getHandMadeRunnersPath, type HubContext } from './hubPaths';
import { readPairedFile, type PairedRunner } from './hubRegistry';

/**
 * @description Runners' SHORT names — what job ids start with (`mac` → `mac-223`) and a second word that names a runner anywhere a runner is named.
 * `~/.config/charness/runners/short-names.json` = `{ paired: { <runner id>: <short> }, handMade: { <runners.json name>: <short> } }`. A file of
 * its own: `paired.json` and `runners.json` are strict objects in every older build, and a new key there would make an older bot or CLI on the
 * same machine reject the whole registry during an upgrade. Written only under the hub lock (`hubLock.ts`), read freely (every write is a rename).
 *
 * A paired runner gets one at pairing (`redeemPairing`) or, paired before short names existed, the first time `charness runners` runs
 * ({@link ensureRunnerShortNames}); a hand-made runner's short name is its name unless set. The catalog (`runnersCatalog.ts`) applies them.
 */

const shortNamesFileName = 'short-names.json';
const shortNamesFileMode = 0o600;
const maxShortNameLength = 12;

/** @description What a short name may be: letters and digits, a letter first, at most 12. */
export const shortNamePattern = /^[a-z][a-z0-9]{0,11}$/;

const fallbackShortName = 'runner';

const shortNameSchema = z.string().regex(shortNamePattern, 'must be letters and digits, a letter first, at most 12').refine((shortName) => shortName !== anyRunnerWord, `must not be "${anyRunnerWord}"`);

const shortNamesFileSchema = z.strictObject({
  paired: z.record(hubIdSchema, shortNameSchema),
  handMade: z.record(z.string().regex(runnerNamePattern, 'is not a runner name'), shortNameSchema),
});

/** @name ShortNamesFile @description `short-names.json`. */
export type ShortNamesFile = z.infer<typeof shortNamesFileSchema>;

function createEmptyShortNames(): ShortNamesFile {
  return { paired: {}, handMade: {} };
}

const loader = createConfigFileLoader<ShortNamesFile>({
  fileName: shortNamesFileName,
  createEmpty: createEmptyShortNames,
  validate: (parsedJson) => {
    const parsed = shortNamesFileSchema.safeParse(parsedJson);
    if (parsed.success) return { ok: true, config: parsed.data };
    return { ok: false, errors: parsed.error.issues.map((issue) => `${shortNamesFileName} ${issue.path.join('.') || '(root)'}: ${issue.message}`) };
  },
});

export function getShortNamesPath(hubDir: string): string {
  return path.join(hubDir, shortNamesFileName);
}

/** @description The short names right now (stamp-cached): missing = none set; invalid = its errors and the last good content of this process, if any. */
export function loadShortNames(hubDir: string): ConfigFileLoad<ShortNamesFile> {
  return loader.load(getShortNamesPath(hubDir));
}

/**
 * The short names of `file` that belong to a runner that is still there — a paired one in `pairedIds`, a hand-made one in `runners.json` beside the registry. An
 * entry a removed runner left behind (it unpaired itself, or a write failed) names nobody and takes no word. While `runners.json` does not load, the hand-made
 * runners' short names count as free too: a pairing may then take one, and the catalog sets the clash aside with a warning once the file is fixed.
 */
function getLiveShortNames(hubDir: string, file: ShortNamesFile, pairedIds: ReadonlySet<string>): string[] {
  const handMadeNames = new Set((loadRunnersConfigAt(getHandMadeRunnersPath(hubDir)).config?.runners ?? []).map((runner) => runner.name));
  return [
    ...Object.entries(file.paired).filter(([runnerId]) => pairedIds.has(runnerId)).map(([, shortName]) => shortName),
    ...Object.entries(file.handMade).filter(([name]) => handMadeNames.has(name)).map(([, shortName]) => shortName),
  ];
}

/** @description The short names of the runners that are still there (`pairedIds`: the paired runners' ids): words a new runner's NAME must not take either. None when the store cannot be read. */
export function readStoredShortNames(hubDir: string, pairedIds: ReadonlySet<string>): string[] {
  const load = loadShortNames(hubDir);
  return load.status === 'invalid' ? [] : getLiveShortNames(hubDir, load.config, pairedIds);
}

/** @description Forget the cached loads (tests that swap files under one path). */
export function resetShortNamesCache(): void {
  loader.resetCache();
}

/**
 * @description A short-names store that does not read or validate. It is never replaced: a rewrite would drop every short name set by hand (and job ids would
 * start with other words). The catalog warns, the runners go by their full names, and the person fixes or removes the file.
 */
export class ShortNamesUnusableError extends Error {
  constructor(errors: readonly string[]) {
    super(`${shortNamesFileName} cannot be used (${errors.join('; ')}) — fix or remove it by hand; the runners go by their full names meanwhile`);
    this.name = 'ShortNamesUnusableError';
  }
}

/** The content to change; a store that cannot be used is a {@link ShortNamesUnusableError} (see there). */
function readShortNamesForWrite(hubDir: string): ShortNamesFile {
  const load = loadShortNames(hubDir);
  if (load.status === 'invalid') throw new ShortNamesUnusableError(load.errors);
  return load.config;
}

function writeShortNames(hubDir: string, file: ShortNamesFile): void {
  ensureHubDir(hubDir);
  writeJsonFileAtomically(getShortNamesPath(hubDir), shortNamesFileSchema.parse(file), shortNamesFileMode);
}

/** The OS family of an OS text a runner reported (`macOS 15.1`, `Ubuntu 24.04`, `Linux`), as a short name; `null` when it says none of them. */
function getOsShortName(osText: string): string | null {
  if (/mac\s?os|darwin/i.test(osText)) return 'mac';
  if (/windows/i.test(osText)) return 'win';
  if (/linux|ubuntu|debian|fedora|centos|red hat|rocky|alma|arch|alpine|suse|mint|pop!_os|nixos|gentoo|manjaro/i.test(osText)) return 'linux';
  return null;
}

/** The first `[a-z0-9]+` part of a runner name with its leading digits dropped (a short name starts with a letter). */
function getNameShortName(runnerName: string): string {
  const firstPart = runnerName.split('-').map((part) => part.replace(/^[0-9]+/, '')).find((part) => part !== '');
  return (firstPart ?? fallbackShortName).slice(0, maxShortNameLength);
}

/**
 * @description The short name a runner gets when nobody set one: its OS family (`mac`, `linux`, `win`), else the first part of its name — then
 * `2`, `3`… when that is taken (`taken` holds every runner's name and short name; `any` is never given) or held by kept job records of another runner
 * (`isHeldByJobs`: {@link checkIsShortNameHeldByJobs}).
 */
export function pickDefaultShortName(runner: { name: string; os: string | null }, taken: ReadonlySet<string>, isHeldByJobs: (word: string) => boolean = () => false): string {
  const isFree = (word: string): boolean => !taken.has(word) && !isHeldByJobs(word);
  const base = (runner.os === null ? null : getOsShortName(runner.os)) ?? getNameShortName(runner.name);
  if (base !== anyRunnerWord && isFree(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const ending = `${suffix}`;
    const candidate = `${base.slice(0, maxShortNameLength - ending.length)}${ending}`;
    if (isFree(candidate)) return candidate;
  }
}

/**
 * @description Does `word` still begin the ids of jobs this machine keeps records of, live at `nowMs`, for a runner other than `asker` (a removed one too;
 * `null`: a runner being paired, for which every record counts)? Such a word must not become the asker's short name: its counter could hand one of those ids
 * out again, and `status`/`wait` of it would reach the wrong runner. The defaults' form (a pairing's, the first view's) of `findOtherRunnersJobRecords`, the
 * one rule the `short-name` verb also asks, with the figures its refusal names.
 */
export function checkIsShortNameHeldByJobs(ctx: HubContext, word: string, asker: JobRecordsAsker | null, nowMs: number): boolean {
  return findOtherRunnersJobRecords(ctx.cacheDir, word, asker, nowMs).count > 0;
}

/**
 * Every word a new short name of `runner` must not repeat: the other runners' names — paired and hand-made (a hand-made one's short name is its name
 * unless set) — and the short names of the runners still there. Its own name is no obstacle: a runner called `mac` may be short-named `mac`.
 */
function getTakenRunnerWords(hubDir: string, runner: PairedRunner, paired: readonly PairedRunner[], file: ShortNamesFile): Set<string> {
  const handMade = loadRunnersConfigAt(getHandMadeRunnersPath(hubDir)).config?.runners ?? [];
  const otherNames = [...paired.filter((candidate) => candidate.id !== runner.id).map((candidate) => candidate.name), ...handMade.map((candidate) => candidate.name)];
  return new Set([anyRunnerWord, ...otherNames, ...getLiveShortNames(hubDir, file, new Set(paired.map((candidate) => candidate.id)))]);
}

/**
 * @description Give `runner` (being paired, not yet in `paired.json`) its default short name; the hub lock must be held (`redeemPairing` calls it in its
 * own transaction). Best effort: a store that cannot be written leaves the runner without one — it then goes by its full name — and says so through `ctx.log`.
 */
export function assignShortNameLocked(ctx: HubContext, runner: PairedRunner, paired: readonly PairedRunner[], nowMs: number): void {
  try {
    const file = readShortNamesForWrite(ctx.dir);
    if (file.paired[runner.id] !== undefined) return;
    // A runner being paired has no jobs yet: every live record holds its word — also one of a removed runner whose name this one got again.
    const shortName = pickDefaultShortName(runner, getTakenRunnerWords(ctx.dir, runner, paired, file), (word) => checkIsShortNameHeldByJobs(ctx, word, null, nowMs));
    writeShortNames(ctx.dir, { ...file, paired: { ...file.paired, [runner.id]: shortName } });
  } catch (error) {
    ctx.log(error instanceof ShortNamesUnusableError ? `${error.message}; runner "${runner.name}" gets no short name` : `${shortNamesFileName} could not be written (${getCaughtErrnoCode(error)}); runner "${runner.name}" goes by its full name in job ids`);
  }
}

/**
 * @description Give every paired runner that has no short name its default one (runners paired before short names existed). The lock is taken only when
 * one is missing; an entry of a runner that is no longer paired is dropped on the way. A store that cannot be used is left as it is and is a
 * {@link ShortNamesUnusableError} (the caller says it). Throws too when the registry cannot be read or the store written: the caller goes on without.
 */
export async function ensureRunnerShortNames(ctx: HubContext, nowMs: number): Promise<void> {
  const isMissing = (file: ShortNamesFile, runners: readonly PairedRunner[]): boolean => runners.some((runner) => file.paired[runner.id] === undefined);
  const load = loadShortNames(ctx.dir);
  if (load.status === 'invalid') throw new ShortNamesUnusableError(load.errors);
  if (!isMissing(load.config, readPairedFile(ctx.dir).runners)) return;
  await withHubLock(ctx.dir, () => {
    const runners = readPairedFile(ctx.dir).runners;
    const reread = loadShortNames(ctx.dir);
    if (reread.status === 'invalid' || !isMissing(reread.config, runners)) return;
    const file = reread.config;
    const pairedIds = new Set(runners.map((runner) => runner.id));
    const kept: ShortNamesFile = { handMade: file.handMade, paired: Object.fromEntries(Object.entries(file.paired).filter(([runnerId]) => pairedIds.has(runnerId))) };
    for (const runner of runners) {
      if (kept.paired[runner.id] !== undefined) continue;
      const asker = { runnerName: runner.name, pairedAtMs: runner.pairedAtMs };
      kept.paired[runner.id] = pickDefaultShortName(runner, getTakenRunnerWords(ctx.dir, runner, runners, kept), (word) => checkIsShortNameHeldByJobs(ctx, word, asker, nowMs));
    }
    writeShortNames(ctx.dir, kept);
  });
}

/** @description Drop the short name of the paired runner `runnerId` (it was removed: the short name is free again). Best effort, as the removal it follows. */
export async function removePairedShortName(ctx: HubContext, runnerId: string): Promise<void> {
  await withHubLock(ctx.dir, () => {
    const load = loadShortNames(ctx.dir);
    // A store that cannot be used is left as it is (the catalog warns); its entry of the removed runner names nobody anyway.
    if (load.status === 'invalid') return;
    const file = load.config;
    if (file.paired[runnerId] === undefined) return;
    const { [runnerId]: removed, ...paired } = file.paired;
    writeShortNames(ctx.dir, { ...file, paired });
  });
}

/** @name ShortNameTarget @description The runner a short name is set for: a paired one by its id, a hand-made one by its name. */
export type ShortNameTarget = { kind: 'paired'; runnerId: string } | { kind: 'handMade'; name: string };

/**
 * @description Set the short name of one runner. `taken` is every OTHER runner's name and short name; a clash, `any`, a bad shape or a store that cannot be
 * used is refused with the reason (nothing written).
 */
export async function setRunnerShortName(ctx: HubContext, target: ShortNameTarget, shortName: string, taken: ReadonlySet<string>): Promise<{ ok: true } | { ok: false; error: string }> {
  const problem = getShortNameProblem(shortName, taken);
  if (problem !== null) return { ok: false, error: problem };
  try {
    await withHubLock(ctx.dir, () => {
      const file = readShortNamesForWrite(ctx.dir);
      writeShortNames(ctx.dir, target.kind === 'paired'
        ? { ...file, paired: { ...file.paired, [target.runnerId]: shortName } }
        : { ...file, handMade: { ...file.handMade, [target.name]: shortName } });
    });
  } catch (error) {
    if (error instanceof ShortNamesUnusableError) return { ok: false, error: error.message };
    throw error;
  }
  return { ok: true };
}

/** @description Why `shortName` cannot be a short name (`taken`: every other runner's name and short name), or `null` when it can. */
export function getShortNameProblem(shortName: string, taken: ReadonlySet<string>): string | null {
  if (shortName === anyRunnerWord) return `"${anyRunnerWord}" is reserved (it means the first runner that fits)`;
  if (!shortNamePattern.test(shortName)) return `"${shortName}" is not a short name: letters and digits, a letter first, at most ${maxShortNameLength}`;
  if (taken.has(shortName)) return `"${shortName}" is already another runner's name or short name`;
  return null;
}
