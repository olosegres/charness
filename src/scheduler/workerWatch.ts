import type { CheckRunResult } from './checkRun';
import { checkIsCheckSchedule } from './deliveryKind';
import type { ScheduleRecord } from './types';

/**
 * @description The one recipe for watching a detached worker (an agent process an orchestrating agent launched) with a
 * bot check (`schedule_create` + `checkCommand`). The bot's own texts (`mcpSurface.ts`: the Telegram instructions and
 * the `schedule_create` description) and the `charness-orchestration` skill (`agent-plugin/`, verbatim —
 * `agentPluginSkills.test.ts` holds them equal) all name these. Kept apart from the MCP surface so a test's fake agent
 * can arm the real recipe without loading the server.
 */

/** Minutes without any change in the run directory after which the recipe calls a worker hung. */
export const workerWatchSilenceMinutes = 45;

/**
 * Minutes after the watch was armed at which the recipe calls a worker «running without a report»: 2 h 30 min, the point
 * where a run far over its normal time stops being something to wait out. Counted from {@link workerWatchArmedFileName},
 * not from the worker's process, so an agent that looked and found the worker fine restarts the clock by touching the file
 * again: the SAME check then passes at its next run (the topic reads «working again») and watches on.
 */
export const workerWatchUnreportedMinutes = 150;

/**
 * The file in the worker's run directory that the orchestrating agent `touch`es right before it arms the watch, on a resume
 * too (the run directory is reused, so the first run's file is old), and again when it looked and found the worker fine. Its
 * age is the third signal's clock. A run directory without it fails the recipe at the first run with its OWN exit code
 * ({@link workerWatchExitCode}.markerMissing): a forgotten `touch` shows up at once, never as a signal that silently does
 * not exist — and the topic does not call a worker started minutes ago «running 2 h 30 min without a report».
 */
export const workerWatchArmedFileName = 'watch-armed';

/**
 * The exit codes the recipe's `checkCommand` ends with. The bot reads them back (`getWorkerWatchEnd`) to say in the topic
 * whether the worker finished, went silent or has run too long without a report, so the command below and the reader
 * share these. `markerMissing` is none of the three: it says nothing about the worker, so the topic gets the ordinary
 * «Check fired» with the recipe's own line folded under it.
 */
export const workerWatchExitCode = { processGone: 1, runDirSilent: 2, unreported: 3, markerMissing: 4 } as const;

const minutesPerHour = 60;
/** The window of the third signal as the recipe's own output says it: `2 h 30 min`. */
export const workerWatchUnreportedWindowText = `${Math.floor(workerWatchUnreportedMinutes / minutesPerHour)} h ${workerWatchUnreportedMinutes % minutesPerHour} min`;

/**
 * The `checkCommand` that watches a detached worker (an agent process an orchestrating agent launched), with `<pid>`
 * and `<run-dir>` (an absolute path: the check runs in the topic's folder) for the agent to fill in. It fails on any of
 * THREE signals, in this order: the worker's process is gone; nothing in its run directory changed for
 * {@link workerWatchSilenceMinutes} minutes; the watch was armed {@link workerWatchUnreportedMinutes} minutes ago or
 * more (the age of `<run-dir>/`{@link workerWatchArmedFileName}) — and before that third test it fails on a marker that
 * is not there (its own exit code, a mistake of the agent that armed it). A check of `kill -0 <pid>` alone stays green while a
 * worker hangs — the reason this recipe exists. The run dir is quoted: a path with a space would otherwise read as two
 * folders and fire at once as "no change". Every failure line names the run directory: the agent's wake carries the output, never
 * the command, so a worker's end alone tells it where that worker's result is. The third test uses `find -mmin` on the marker, not `ps -o etimes=`, whose
 * `etimes` field a macOS `ps` may lack. The `charness-orchestration` skill (`agent-plugin/`) carries the command
 * verbatim (a unit test holds them equal).
 */
export const workerWatchCheckCommand =
  `kill -0 <pid> 2>/dev/null || { echo "worker <pid> exited (<run-dir>)"; exit ${workerWatchExitCode.processGone}; }; [ -n "$(find "<run-dir>" -mmin -${workerWatchSilenceMinutes} -print -quit)" ] || { echo "<run-dir>: no change for ${workerWatchSilenceMinutes} min"; exit ${workerWatchExitCode.runDirSilent}; }; [ -e "<run-dir>/${workerWatchArmedFileName}" ] || { echo "<run-dir>/${workerWatchArmedFileName}: missing, touch it when you arm the watch"; exit ${workerWatchExitCode.markerMissing}; }; [ -n "$(find "<run-dir>/${workerWatchArmedFileName}" -mmin -${workerWatchUnreportedMinutes} -print -quit)" ] || { echo "<run-dir>/${workerWatchArmedFileName}: older than ${workerWatchUnreportedWindowText}"; exit ${workerWatchExitCode.unreported}; }`;
/**
 * How often a worker watch runs: a hang or an exit is noticed within five minutes. The status line rides the passing runs
 * (`workerWatchStatusArguments`), so a slower tick would stretch its 15-minute rhythm (a 10-minute tick posts every 20).
 */
export const workerWatchCheckCron = '*/5 * * * *';
/** Minutes between the bot's status lines of a worker watch (the recipe passes it, whatever the default is). */
export const workerWatchStatusEveryMinutes = 15;
/**
 * The arguments that make the BOT post a silent status line into the topic every 15 minutes while the worker lives
 * (`scheduler/checkStatus.ts`): no agent wake, no tokens, so a topic whose agent is idle, compacting or stopped never looks
 * frozen. `<run-dir>` is the worker's run directory, where its `events*.jsonl` log is. An agent never arms a status
 * schedule of its own.
 */
export const workerWatchStatusArguments = `statusWorkerRunDir: "<run-dir>", statusEveryMinutes: ${workerWatchStatusEveryMinutes}`;

/** How a worker watch ended: the worker's process is gone, its run directory went quiet, or it has run too long without a report. */
export type WorkerWatchEnd = 'finished' | 'silent' | 'unreported';

/**
 * @description Which of the recipe's three signals a failed run was, or `null` when it was none (a timeout, a signal, a
 * start error, any other exit code — a watch the agent armed with a command of its own). Only a run that exited by itself
 * counts: a timed-out run's exit code says nothing about the worker.
 */
export function getWorkerWatchEnd(result: CheckRunResult): WorkerWatchEnd | null {
  if (result.isTimedOut || result.startError !== undefined) return null;
  if (result.exitCode === workerWatchExitCode.processGone) return 'finished';
  if (result.exitCode === workerWatchExitCode.runDirSilent) return 'silent';
  if (result.exitCode === workerWatchExitCode.unreported) return 'unreported';
  return null;
}

/** A process test of the recipe (and of every older recipe since 2026-10-24): `kill -0 <pid>` with a literal process id. */
const killZeroPidPattern = /\bkill\s+-0\s+(\d+)\b/g;

/**
 * @description The distinct process ids a check command tests with `kill -0 <pid>`, in order of first appearance: one watch
 * over two parallel reviewers tests two. A pid given through a variable (`kill -0 $PID`) is not read.
 */
export function getWorkerWatchPids(command: string): number[] {
  const pids = [...command.matchAll(killZeroPidPattern)].map((match) => Number.parseInt(match[1], 10));
  return [...new Set(pids)];
}

/**
 * The first folder a check command hands to `find`: double-quoted, single-quoted or bare. The recipe's silence test is
 * `find "<run-dir>" -mmin …`; an option (`find -L …`) is no folder.
 */
const findFolderPattern = /(?:^|[\s;&|({`])find\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|()"'`-][^\s;&|()"'`]*))/;

/**
 * A folder the shell expands before `find` sees it — a variable or a command substitution (`$`, a backtick), a glob (`*`, `?`,
 * `[`) or a home `~` at its start: the bot reads the folder as written, so such a one would be a folder that does not exist. A glob
 * character inside double quotes is literal to the shell, yet skipped all the same (conservatively: it only costs the «now» part).
 */
const shellExpandedFolderPattern = /[$`*?[]|^~/;

/**
 * @description The run directory of a check command shaped like the worker-watch recipe — it tests a worker's process
 * (`kill -0 <pid>`) AND hands a folder to `find` — read from its first `find`; `null` for any other command and for a folder
 * the shell would expand (it still counts as a worker watch through its `kill -0`). A watch armed
 * without status arguments (an older recipe) gets its status line from it (`schedule_create`).
 */
export function getWorkerWatchRunDir(command: string): string | null {
  if (getWorkerWatchPids(command).length === 0) return null;
  const match = findFolderPattern.exec(command);
  if (match === null) return null;
  const folder = match[1] ?? match[2] ?? match[3];
  return shellExpandedFolderPattern.test(folder) ? null : folder;
}

/**
 * @description Whether `record` watches a detached worker: a check with a worker's run directory (the recipe's status source),
 * OR whose command tests a worker's process with `kill -0 <pid>` — an older recipe armed without status arguments. A
 * generic watchdog (free disk space, a login keep-alive) is neither, so it never makes its topic look at work.
 */
export function checkIsWorkerWatch(record: ScheduleRecord): boolean {
  if (!checkIsCheckSchedule(record)) return false;
  return record.statusWorkerRunDir !== undefined || getWorkerWatchPids(record.checkCommand ?? '').length > 0;
}

/**
 * @description Whether `record` is a worker watch ({@link checkIsWorkerWatch}) whose worker still runs: not parked, with a
 * next run, and not failing — a failing watch IS the worker's end (it exited, went silent or ran too long unreported).
 */
export function checkIsWorkerWatchRunning(record: ScheduleRecord): boolean {
  return checkIsWorkerWatch(record) && record.isPaused !== true && record.nextRunAt !== null && record.isCheckFailing !== true;
}

/** One running worker watch as the topic's surfaces name it. */
export interface TopicWorkerWatch {
  /** The watch's own name (a surface drops the recipe's leading `watch `). */
  name: string;
  /** When the watch was armed (`createdAt`): the clock the status line's «works …» counts from. */
  armedAtMs: number;
}

/** The workers a topic's agent watches that still run, for every surface that says the topic is at work. */
export interface TopicWorkers {
  /** Distinct process ids over the running watches; a watch with no pid to read counts one. */
  count: number;
  /** The running watches, oldest first. */
  watches: TopicWorkerWatch[];
}

/**
 * @description The running worker watches among a topic's schedules ({@link checkIsWorkerWatchRunning}) and how many workers
 * they watch: the one reading behind the name mark, the pinned banner, `/status`, `/list` and the project board.
 */
export function getRunningWorkerWatches(records: readonly ScheduleRecord[]): TopicWorkers {
  const running = records.filter(checkIsWorkerWatchRunning);
  const pids = new Set<number>();
  let watchesWithoutPid = 0;
  for (const record of running) {
    const recordPids = getWorkerWatchPids(record.checkCommand ?? '');
    if (recordPids.length === 0) watchesWithoutPid += 1;
    for (const pid of recordPids) pids.add(pid);
  }
  const watches = running
    .map((record) => ({ name: record.name, armedAtMs: Date.parse(record.createdAt) }))
    .sort((left, right) => left.armedAtMs - right.armedAtMs);
  return { count: pids.size + watchesWithoutPid, watches };
}
