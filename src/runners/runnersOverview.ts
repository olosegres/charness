import { buildPairedRunnerConfig, PairedRunnerSetupError } from '../remoteRun/pairedRunners';
import { probeAllTimeoutMs } from '../remoteRun/probeTiming';
import { probeRunners, readLastProbe } from '../remoteRun/runners';
import { getPairedRunnerShortNames } from '../remoteRun/runnersCatalog';
import { createRunnerClient } from '../remoteRun/runnerClient';
import { ensureRemoteRunCacheDir } from '../remoteRun/ssh';
import type { RunnerReport } from '../remoteRun/probe';
import type { RunnerScreenEntry } from '../utils/runnersScreenPlan';
import type { HubContext } from './hubPaths';
import { readPairedFile, readPendingFile, type PairedRunner } from './hubRegistry';
import { getRunnerLinkStatus } from './linkControl';


/**
 * @description What the `/runners` screen shows, read in two steps so it can open at once: {@link readRunnersOverview} is the registry,
 * the links (does the socket accept?) and the last snapshot each machine left — no ssh, milliseconds — and
 * {@link probeRunnersOverview} asks the machines that are online what they are like right now (one shared 20 s deadline, the phase-1
 * probe), keeping the snapshot of a machine that does not answer.
 */

/** One machine of the overview. */
export type OverviewEntry = RunnerScreenEntry;

export interface RunnersOverview {
  /** The registry revision (`paired.json` `rev`): what a keyboard built from this overview is valid for. */
  revision: number;
  entries: OverviewEntry[];
  /** Expiry of every pairing code that is still open. */
  openPairingExpiries: number[];
}

async function readEntry(ctx: HubContext, runner: PairedRunner, cacheDir: string, shortNames: ReadonlyMap<string, string>): Promise<OverviewEntry> {
  const status = await getRunnerLinkStatus(ctx.dir, runner.id);
  // Only a report taken since this machine was paired is its own: its name may have belonged to a machine that was removed.
  const snapshot = readLastProbe(cacheDir, runner.name, runner.pairedAtMs);
  const shortName = shortNames.get(runner.id);
  return {
    runner,
    ...(shortName === undefined ? {} : { shortName }),
    isOnline: status.isOnline,
    lastSeenMs: status.lastSeenMs ?? snapshot?.seenAtMs ?? null,
    probe: snapshot?.probe ?? null,
    linkConcern: status.concern,
    isLidClosed: status.isOnline && status.isLidClosed,
  };
}

/** @description The overview without any ssh call: the registry, which links are up, the last snapshots. */
export async function readRunnersOverview(ctx: HubContext, cacheDir: string, nowMs: number): Promise<RunnersOverview> {
  const paired = readPairedFile(ctx.dir);
  // Read by the catalog's rule, so `/runners` heads a machine as `charness runners` does (a stored short name that clashes is set aside there too).
  const pairedShortNames = getPairedRunnerShortNames(ctx.dir, paired.runners);
  return {
    revision: paired.rev,
    entries: await Promise.all(paired.runners.map((runner) => readEntry(ctx, runner, cacheDir, pairedShortNames))),
    openPairingExpiries: readPendingFile(ctx.dir).pending.filter((pairing) => pairing.expiresAtMs > nowMs).map((pairing) => pairing.expiresAtMs),
  };
}

function applyReport(entry: RunnerScreenEntry, report: RunnerReport | undefined): RunnerScreenEntry {
  if (report === undefined) return entry;
  if (report.status === 'online') return { ...entry, probe: report.probe };
  // Linked, but its Mac's lid is shut: it was not asked, so what is shown is the snapshot the entry already holds (a fresh one would pass for an answer).
  if (report.status === 'lid-closed') return { ...entry, isLidClosed: true, probe: entry.probe ?? report.lastProbe };
  // Its link is up and its ssh answered, but its probe did not finish in time: it is BUSY, not gone — still online, shown as it was last probed (a job in flight must never read as «offline»).
  if (report.status === 'busy') return { ...entry, isBusy: true };
  // It answered the socket probe but not the ssh one: it is shown as it was, offline.
  return { ...entry, isOnline: false, lastSeenMs: report.lastSeenAtMs ?? entry.lastSeenMs, probe: report.lastProbe ?? entry.probe };
}

/** @description `overview` with the machines that are online asked for their live state, all under one `deadlineMs`. Offline ones are not called. */
export async function probeRunnersOverview(ctx: HubContext, overview: RunnersOverview, cacheDir: string, nowMs: number, deadlineMs: number = probeAllTimeoutMs): Promise<RunnersOverview> {
  const hub = { hubDir: ctx.dir, nodePath: ctx.nodePath, cliPath: ctx.cliPath };
  const clients = overview.entries
    .filter((entry) => entry.isOnline)
    .flatMap((entry) => {
      try {
        return [createRunnerClient(buildPairedRunnerConfig(entry.runner, hub), cacheDir)];
      } catch (error) {
        // A path of this machine that ssh cannot be given safely: that machine is shown as its last snapshot says, not probed.
        if (error instanceof PairedRunnerSetupError) return [];
        throw error;
      }
    });
  if (clients.length === 0) return overview;
  ensureRemoteRunCacheDir(cacheDir);
  const reports = await probeRunners(clients, nowMs, deadlineMs, undefined, { isPruneAllowed: true });
  return { ...overview, entries: overview.entries.map((entry) => applyReport(entry, reports.find((report) => report.name === entry.runner.name))) };
}
