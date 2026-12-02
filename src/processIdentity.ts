import * as fs from 'fs';
import { execFileSync } from 'child_process';

/**
 * @description How a process is told apart from another one with the same pid: its start time, which `execve` keeps (a restart
 * in place, the hot supervisor's re-exec) and a host rename never changes. Reads nothing at load time: the connector guards load
 * it through the instance lock.
 */

const processProbeTimeoutMs = 3_000;
const linuxBootIdPath = '/proc/sys/kernel/random/boot_id';

/** @description `Threads:` of `/proc/<pid>/status` (Linux); `0` when it cannot be read — the process is gone. */
function readProcessThreadCount(pid: number): number {
  try {
    const threadsLine = fs.readFileSync(`/proc/${pid}/status`, 'utf8').split('\n').find((line) => line.startsWith('Threads:'));
    return Number.parseInt(threadsLine?.split(/\s+/)[1] ?? '0', 10) || 0;
  } catch {
    return 0;
  }
}

/** @description Linux: the start time of `pid` in clock ticks since boot (`/proc/<pid>/stat` field 22); null for a process that is gone. */
function readLinuxProcessStartTicks(pid: number): string | null {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const commandEndIndex = stat.lastIndexOf(')');
  if (commandEndIndex < 0) return null;
  // Fields after the command start at #3 (state); process start time is #22.
  const processFields = stat.slice(commandEndIndex + 1).trim().split(/\s+/);
  // A zombie is gone only once its whole thread group is: the leader of a multi-threaded process (Node's libuv
  // pool) reads `Z` while other threads still exit and still hold its sockets — a listening port then accepts
  // connections and resets them. Measured under load: 35 of 40 Node exits passed through that window.
  if (processFields[0] === 'Z' && readProcessThreadCount(pid) <= 1) return null;
  return processFields[19] ?? null;
}

/** @description Windows: the start time of `pid` in ticks. */
function readWindowsProcessStartTicks(pid: number): string | null {
  const output = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
    { encoding: 'utf8', timeout: processProbeTimeoutMs },
  );
  return output.trim() || null;
}

/** @description `ps` columns of `pid` (macOS, BSD), or null when it is gone. */
function readPsColumns(pid: number, columns: readonly string[]): string | null {
  const output = execFileSync('ps', [...columns.flatMap((column) => ['-o', `${column}=`]), '-p', pid.toString()], {
    encoding: 'utf8',
    timeout: processProbeTimeoutMs,
  });
  return output.trim() || null;
}

/**
 * @description A token that changes when `pid` names another process: its start time — on macOS with its command line, which a
 * reused pid also changes. Null when the process is gone or cannot be read. A re-exec with other arguments changes it on macOS:
 * to tell a process's own record across `execve`, use {@link getProcessStartStamp}.
 */
export function getProcessStartToken(pid: number): string | null {
  try {
    if (process.platform === 'linux') return readLinuxProcessStartTicks(pid);
    if (process.platform === 'win32') return readWindowsProcessStartTicks(pid);
    return readPsColumns(pid, ['lstart', 'command']);
  } catch {
    return null;
  }
}

/**
 * @description When `pid` started, unique on this machine since its boot (Linux: the boot id with the start ticks) and kept by
 * `execve` — what a lock stores to know the process that wrote it after a restart in place or a host rename.
 * Null when it cannot be read.
 */
export function getProcessStartStamp(pid: number): string | null {
  try {
    if (process.platform === 'linux') {
      const startTicks = readLinuxProcessStartTicks(pid);
      return startTicks === null ? null : `${fs.readFileSync(linuxBootIdPath, 'utf8').trim()}:${startTicks}`;
    }
    if (process.platform === 'win32') return readWindowsProcessStartTicks(pid);
    return readPsColumns(pid, ['lstart']);
  } catch {
    return null;
  }
}

/**
 * @description Was a {@link getProcessStartStamp} written on this machine since its last boot? Linux only: its stamp starts with
 * the boot id. Elsewhere (macOS `lstart`, Windows ticks) a stamp names no boot, so this is false.
 */
export function checkIsStampOfThisBoot(stamp: string): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return stamp.startsWith(`${fs.readFileSync(linuxBootIdPath, 'utf8').trim()}:`);
  } catch {
    return false;
  }
}
