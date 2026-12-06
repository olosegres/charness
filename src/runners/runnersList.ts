import { formatRunnerBlock, type RunnerReport } from '../remoteRun/probe';
import { formatRunnerTitle, getJobsAtOnce, type RunnerConfig } from '../remoteRun/runnersConfig';
import type { PendingPairing } from './hubRegistry';
import { formatLinkConcernNote } from './linkConcern';
import { getCurrentServiceKind, serviceKindLabels } from './runnerServiceKind';
import type { OverviewEntry } from './runnersOverview';

/**
 * @description The text of `charness runners` (one machine view): every runner's live block — the probe's — with a paired runner's pairing facts under it, and the
 * pairing codes still open. Pure: the reports and registry entries are read by the caller; how a runner is kept running is the one rule of `getCurrentServiceKind`.
 */

/** @description `2026-11-01 14:05` in the zone of this process. */
export function formatListTimestamp(epochMs: number): string {
  const date = new Date(epochMs);
  const pad = (value: number): string => value.toString().padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** @name MachineViewRunner @description One runner of the machine view: its catalog entry, its probe report, and — a paired one — its registry entry and link. */
export interface MachineViewRunner {
  runner: RunnerConfig;
  report: RunnerReport;
  /** `null` for a hand-made runner. */
  paired: OverviewEntry | null;
}

/** @name LeftOutRunner @description A paired runner the catalog could not offer (its name is also a `runners.json` entry, or this machine cannot reach it), and why: still listed, so no registry entry disappears from the view. */
export interface LeftOutRunner {
  entry: OverviewEntry;
  reason: string;
}

/** @name MachineViewInput @description Everything `charness runners` shows. */
export interface MachineViewInput {
  runners: readonly MachineViewRunner[];
  leftOut: readonly LeftOutRunner[];
  pending: readonly PendingPairing[];
  /** What the catalog set aside without failing (a short name that clashes). */
  warnings: readonly string[];
  nowMs: number;
}

/** What `charness runners` says when there is no runner at all. */
const noRunnersText = 'No runners yet. `charness runners pair --host <address>` makes a pairing line; a machine reached by plain ssh goes\ninto ~/.config/charness/runners.json (docs/remote-run.md).';

/**
 * The lines a PAIRED runner adds under its block: when it was never probed (`hasProbe` false), what it reported at pairing and its jobs-at-once setting (a probe's
 * block names that number itself); when it was paired; the trouble of its link.
 */
function formatPairedLines(entry: OverviewEntry, hasProbe: boolean): string[] {
  const { runner } = entry;
  return [
    ...(hasProbe ? [] : [`  ${runner.os} (${runner.arch}) · ${serviceKindLabels[getCurrentServiceKind(runner, null)]} · charness-runner ${runner.version} (as it reported at pairing) · jobs at once: ${getJobsAtOnce(runner)}`]),
    `  paired ${formatListTimestamp(runner.pairedAtMs)}`,
    ...(entry.linkConcern == null ? [] : [`  ${formatLinkConcernNote(entry.linkConcern, formatListTimestamp)}`]),
  ];
}

/**
 * @description The text of `charness runners`: one block per runner — hand-made and paired alike, live (the probe's block, headed `name (short)`) — with the
 * pairing facts of a paired one under it; then every paired runner the catalog could not offer, with why (no registry entry drops out of the view); the pairing
 * codes still open; what the catalog set aside. No runner at all: how to get one.
 */
export function formatMachineView(input: MachineViewInput): string {
  const blocks = [
    ...input.runners.map(({ runner, report, paired }) => {
      const hasProbe = report.status === 'online' || report.lastProbe !== null;
      return [formatRunnerBlock(report, formatRunnerTitle(runner)), ...(paired === null ? [] : formatPairedLines(paired, hasProbe))].join('\n');
    }),
    ...input.leftOut.map(({ entry, reason }) => [`${entry.runner.name} — not used: ${reason}`, ...formatPairedLines(entry, false)].join('\n')),
  ];
  const sections = blocks.length === 0 ? [noRunnersText] : [...blocks];
  const open = input.pending.filter((pairing) => pairing.expiresAtMs > input.nowMs);
  if (open.length > 0) sections.push(open.map((pairing) => `Pairing code open until ${formatListTimestamp(pairing.expiresAtMs)} (${pairing.host}:${pairing.port})`).join('\n'));
  if (input.warnings.length > 0) sections.push(input.warnings.map((warning) => `warning: ${warning}`).join('\n'));
  return `${sections.join('\n\n')}\n`;
}
