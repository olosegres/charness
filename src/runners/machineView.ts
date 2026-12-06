import type { CliIo } from '../remoteRun/output';
import { createRunnerClient, readRunnerScript } from '../remoteRun/runnerClient';
import { probeRunners } from '../remoteRun/runners';
import { loadRunnersCatalog } from '../remoteRun/runnersCatalog';
import { ensureRemoteRunCacheDir } from '../remoteRun/ssh';
import type { HubContext } from './hubPaths';
import { sweepExpiredPairings } from './hubPairing';
import { readPendingFile } from './hubRegistry';
import { readRunnersOverview } from './runnersOverview';
import { formatMachineView, type MachineViewRunner } from './runnersList';
import { ensureRunnerShortNames } from './shortNames';

/**
 * @description `charness runners` (and `ls`): ONE live view of every runner — hand-made (`runners.json`) and paired — each probed under one shared deadline
 * (the probe may start a short disk's background prune: it is a view), with a paired runner's registry facts (when it was paired, its link's trouble, what it
 * reported at pairing when it was never probed) and the pairing codes still open. It also gives the runners paired before short names theirs (`ensureRunnerShortNames`).
 */

/** @name MachineViewDeps @description What the view needs from outside; tests replace the probe and the clock. */
export interface MachineViewDeps {
  ctx: HubContext;
  /** Where remote-run keeps each runner's last report (an offline runner is shown as it was). */
  cacheDir: string;
  probe: typeof probeRunners;
  /** How long the view waits for the runners' answers in all (`probeTiming.ts`). */
  probeDeadlineMs: number;
  now: () => number;
}

/** @description Give the runners paired before short names theirs; a store that cannot be written is said once, and they go by their full names meanwhile. */
export async function ensureShortNamesOrSay(io: Pick<CliIo, 'stderr'>, ctx: HubContext): Promise<void> {
  try {
    await ensureRunnerShortNames(ctx);
  } catch (error) {
    io.stderr(`runners: the short names could not be saved (${error instanceof Error ? error.message : 'unknown error'}); the runners go by their full names\n`);
  }
}

/** @description Print the machine view; resolves with the exit code (1 when a runners file is broken: what loads is still shown, the problems go to stderr). */
export async function runMachineView(io: CliIo, deps: MachineViewDeps): Promise<number> {
  await sweepExpiredPairings(deps.ctx, deps.now());
  await ensureShortNamesOrSay(io, deps.ctx);
  const load = loadRunnersCatalog(io.homeDir);
  const runners = load.config?.runners ?? [];
  const overview = await readRunnersOverview(deps.ctx, deps.cacheDir, deps.now());
  let machines: MachineViewRunner[] = [];
  if (runners.length > 0) {
    ensureRemoteRunCacheDir(deps.cacheDir);
    const script = readRunnerScript();
    const reports = await deps.probe(runners.map((runner) => createRunnerClient(runner, deps.cacheDir, script)), deps.now(), deps.probeDeadlineMs, undefined, { isPruneAllowed: true });
    machines = runners.flatMap((runner) => {
      const report = reports.find((candidate) => candidate.name === runner.name);
      if (report === undefined) return [];
      const paired = runner.paired === undefined ? null : overview.entries.find((entry) => entry.runner.id === runner.paired?.runnerId) ?? null;
      return [{ runner, report, paired }];
    });
  }
  io.stdout(formatMachineView({ runners: machines, pending: readPendingFile(deps.ctx.dir).pending, warnings: load.config?.warnings ?? [], nowMs: deps.now() }));
  if (load.status !== 'invalid') return 0;
  io.stderr(`${load.errors.map((error) => `runners: ${error}`).join('\n')}\n`);
  return 1;
}
