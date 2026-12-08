/**
 * @description The I/O half of `/sleep`'s worker stop (`utils/sleepPlan.ts` decides which process may be signalled): read a live
 * process by pid — command line, process group, start time, working folder — and terminate a worker. Linux and macOS: `ps` gives
 * the first three, `/proc/<pid>/cwd` (Linux) or `lsof` (macOS) the folder.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import { promisify } from 'util';
import { getWorkerStopTarget, type WorkerProcess } from '../utils/sleepPlan';
import { waitForPidExitOrKill, type PidStopOutcome } from '../utils/jsonStreamHost';

const execFileAsync = promisify(execFile);

/** A `ps` / `lsof` call that takes longer is given up on: the process then reads as gone or its folder as unknown. */
const processProbeTimeoutMs = 3000;
/** How long a worker has to leave after SIGTERM before its group is killed: a Claude Code worker writes its transcript back first. */
const workerExitTimeoutMs = 10_000;
const msPerSecond = 1000;
const secondsPerMinute = 60;
const secondsPerHour = 60 * secondsPerMinute;
const secondsPerDay = 24 * secondsPerHour;

/**
 * @description Seconds of a `ps` `etime` value — `[[dd-]hh:]mm:ss` (POSIX; macOS has no `etimes`); `null` for anything else.
 */
export function parseElapsedSeconds(etime: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!match) return null;
  const [, days = '0', hours = '0', minutes, seconds] = match;
  return Number(days) * secondsPerDay + Number(hours) * secondsPerHour + Number(minutes) * secondsPerMinute + Number(seconds);
}

/**
 * @description A `ps -o pgid=,etime=,args=` line read at `nowMs`: process group, start time and command line; `null` when it does
 * not parse.
 */
export function parseWorkerPsLine(line: string, nowMs: number): Pick<WorkerProcess, 'processGroupId' | 'startedAtMs' | 'commandLine'> | null {
  const match = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
  if (!match) return null;
  const elapsedSeconds = parseElapsedSeconds(match[2]);
  if (elapsedSeconds === null) return null;
  return { processGroupId: Number.parseInt(match[1], 10), startedAtMs: nowMs - elapsedSeconds * msPerSecond, commandLine: match[3].trim() };
}

/** @description The folder `pid` runs in, `null` when it cannot be read. */
async function readProcessWorkDir(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') return await fs.promises.readlink(`/proc/${pid}/cwd`);
    // `-Fn`: one field per line, the name lines start with `n`.
    const { stdout } = await execFileAsync('lsof', ['-a', '-p', pid.toString(), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: processProbeTimeoutMs });
    return stdout.split('\n').find((line) => line.startsWith('n'))?.slice(1) ?? null;
  } catch {
    return null;
  }
}

/** @description A live process by pid, as `/sleep` decides on it; `null` when it is gone or cannot be read. */
async function readWorkerProcess(pid: number): Promise<WorkerProcess | null> {
  let line: string;
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'pgid=,etime=,args=', '-p', pid.toString()], { encoding: 'utf8', timeout: processProbeTimeoutMs, env: { ...process.env, LC_ALL: 'C' } });
    line = stdout.trim();
  } catch {
    // `ps` exits 1 for a pid that is gone.
    return null;
  }
  const parsed = parseWorkerPsLine(line, Date.now());
  return parsed === null ? null : { pid, ...parsed, workDir: await readProcessWorkDir(pid) };
}

/** @description The live processes among `pids`, read side by side; a pid that is gone or unreadable is not in the map. */
export async function readWorkerProcesses(pids: readonly number[]): Promise<ReadonlyMap<number, WorkerProcess>> {
  const read = await Promise.all(pids.map(readWorkerProcess));
  return new Map(read.filter((workerProcess): workerProcess is WorkerProcess => workerProcess !== null).map((workerProcess) => [workerProcess.pid, workerProcess]));
}

/**
 * @description Terminate a worker: SIGTERM to its process group when it leads one (else to it alone — `getWorkerStopTarget`), and,
 * when it is still there after {@link workerExitTimeoutMs}, SIGKILL to the same target.
 */
export async function stopWorkerProcess(workerProcess: WorkerProcess): Promise<PidStopOutcome> {
  const target = getWorkerStopTarget(workerProcess);
  try {
    process.kill(target, 'SIGTERM');
  } catch (error) {
    // Gone meanwhile (ESRCH); any other refusal (EPERM: not ours to signal) leaves it running.
    return error instanceof Error && 'code' in error && error.code === 'ESRCH' ? 'exited' : 'stuck';
  }
  return waitForPidExitOrKill(workerProcess.pid, { exitTimeoutMs: workerExitTimeoutMs, kill: () => process.kill(target, 'SIGKILL') });
}
