import type { CliIo } from '../remoteRun/output';
import { createRunnerClient, readRunnerScript } from '../remoteRun/runnerClient';
import { probeRunners } from '../remoteRun/runners';
import { buildPairedRunnerConfig, PairedRunnerSetupError } from '../remoteRun/pairedRunners';
import { loadRunnersCatalog } from '../remoteRun/runnersCatalog';
import type { RunnerConfig } from '../remoteRun/runnersConfig';
import { ensureRemoteRunCacheDir } from '../remoteRun/ssh';
import type { HubContext } from './hubPaths';
import { sweepExpiredPairings } from './hubPairing';
import { readPendingFile } from './hubRegistry';
import { readRunnersOverview, type OverviewEntry } from './runnersOverview';
import { formatMachineView, type LeftOutRunner, type MachineViewRunner } from './runnersList';
import { ensureRunnerShortNames, ShortNamesUnusableError } from './shortNames';

/**
 * @description `charness runners` (and `ls`): ONE live view of every runner — hand-made (`runners.json`) and paired — each probed under one shared deadline
 * (the probe may start a short disk's background prune: it is a view), with a paired runner's registry facts (when it was paired, its link's trouble, what it
 * reported at pairing when it was never probed) and the pairing codes still open. It also gives the runners paired before short names theirs (`ensureRunnerShortNames`).
 */

/** @name MachineViewDeps @description What the view needs from outside; tests replace the probe and the clock. */
export interface MachineViewDeps {
  ctx: HubContext;
  probe: typeof probeRunners;
  /** How long the view waits for the runners' answers in all (`probeTiming.ts`). */
  probeDeadlineMs: number;
  now: () => number;
}

/** @name ShortNamesState @description What {@link ensureShortNamesOrSay} found: all well; a store that cannot be used (left as it is); the registry or store not read or saved. */
export type ShortNamesState = 'ok' | 'unusable' | 'failed';

/**
 * @description Give the runners paired before short names theirs; a registry or store that cannot be read or written is said once on stderr, and the runners
 * go by their full names meanwhile. `isUnusableStoreShown`: the caller shows a damaged store itself (the machine view's `warning:` line), so it is not said twice.
 */
export async function ensureShortNamesOrSay(io: Pick<CliIo, 'stderr'>, ctx: HubContext, nowMs: number, options: { isUnusableStoreShown?: boolean } = {}): Promise<ShortNamesState> {
  try {
    await ensureRunnerShortNames(ctx, nowMs);
    return 'ok';
  } catch (error) {
    if (error instanceof ShortNamesUnusableError) {
      if (options.isUnusableStoreShown !== true) io.stderr(`runners: ${error.message}\n`);
      return 'unusable';
    }
    io.stderr(`runners: the short names could not be read or saved (${error instanceof Error ? error.message : 'unknown error'}); the runners go by their full names\n`);
    return 'failed';
  }
}

/**
 * The paired runners of the registry the catalog does not offer, with why: a name that is also a `runners.json` entry (the hand-made one wins), or paths of this
 * machine that ssh cannot be given (`buildPairedRunnerConfig` refuses them), or — no catalog loaded at all — the runners files that could not be read.
 */
function listLeftOutRunners(ctx: HubContext, runners: readonly RunnerConfig[], entries: readonly OverviewEntry[], isCatalogLoaded: boolean): LeftOutRunner[] {
  const offeredIds = new Set(runners.flatMap((runner) => (runner.paired === undefined ? [] : [runner.paired.runnerId])));
  const handMadeNames = new Set(runners.filter((runner) => runner.paired === undefined).map((runner) => runner.name));
  const hub = { hubDir: ctx.dir, nodePath: ctx.nodePath, cliPath: ctx.cliPath };
  return entries.filter((entry) => !offeredIds.has(entry.runner.id)).map((entry): LeftOutRunner => {
    if (handMadeNames.has(entry.runner.name)) return { entry, reason: 'its name is also an entry of runners.json, which is used instead — rename that entry (or remove the pairing)' };
    if (!isCatalogLoaded) return { entry, reason: 'the runners could not be loaded (the problems are below)' };
    try {
      buildPairedRunnerConfig(entry.runner, hub);
    } catch (error) {
      if (error instanceof PairedRunnerSetupError) return { entry, reason: `this machine cannot reach it: ${error.message}` };
      throw error;
    }
    return { entry, reason: 'the runners could not be loaded (the problems are below)' };
  });
}

/** @description Print the machine view; resolves with the exit code (1 when a runners file is broken: what loads is still shown, the problems go to stderr). */
export async function runMachineView(io: CliIo, deps: MachineViewDeps): Promise<number> {
  await sweepExpiredPairings(deps.ctx, deps.now());
  await ensureShortNamesOrSay(io, deps.ctx, deps.now(), { isUnusableStoreShown: true });
  const load = loadRunnersCatalog(io.homeDir);
  const runners = load.config?.runners ?? [];
  const overview = await readRunnersOverview(deps.ctx, deps.ctx.cacheDir, deps.now());
  let machines: MachineViewRunner[] = [];
  if (runners.length > 0) {
    ensureRemoteRunCacheDir(deps.ctx.cacheDir);
    const script = readRunnerScript();
    const reports = await deps.probe(runners.map((runner) => createRunnerClient(runner, deps.ctx.cacheDir, script)), deps.now(), deps.probeDeadlineMs, undefined, { isPruneAllowed: true });
    machines = runners.flatMap((runner) => {
      const report = reports.find((candidate) => candidate.name === runner.name);
      if (report === undefined) return [];
      const paired = runner.paired === undefined ? null : overview.entries.find((entry) => entry.runner.id === runner.paired?.runnerId) ?? null;
      return [{ runner, report, paired }];
    });
  }
  const leftOut = listLeftOutRunners(deps.ctx, runners, overview.entries, load.config !== null);
  io.stdout(formatMachineView({ runners: machines, leftOut, pending: readPendingFile(deps.ctx.dir).pending, warnings: load.config?.warnings ?? [], nowMs: deps.now() }));
  if (load.status !== 'invalid') return 0;
  io.stderr(`${load.errors.map((error) => `runners: ${error}`).join('\n')}\n`);
  return 1;
}
