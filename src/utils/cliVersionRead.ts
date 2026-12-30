import { execFile } from 'child_process';
import { promisify } from 'util';
import { getProcessFailureReason } from './claudeProfiles';

const execFileAsync = promisify(execFile);

/**
 * @name CliVersionReading
 * @description What a CLI's `--version` gave: its version, or `null` with why the read gave none — `timed out after 20000 ms`,
 * `exit 1`, `exit ENOENT` (no such binary), `printed nothing` — for the log and `/doctor`, never the output (keep a reason free of
 * `_`, `*` and backticks: `/doctor` replies in legacy Markdown); `isBinaryMissing`: the binary is not there at all (ENOENT), rather
 * than there and silent; `isEndedByItself`: it ran and ended with no version — not stopped at the deadline or from outside, nor
 * impossible to start.
 */
export type CliVersionReading = { version: string } | { version: null; failureReason: string; isBinaryMissing: boolean; isEndedByItself: boolean };

/**
 * @description What `/version` and `/doctor` show of a CLI: its version, `reading` (a shared read still runs after the command's
 * wait — Claude Code only, `utils/agentPlugin.ts`), `missing` (no such binary), or `unreadable` (the binary is there but gave no
 * version, with why).
 */
export type CliVersionDisplay =
  | { kind: 'read'; version: string }
  | { kind: 'reading' }
  | { kind: 'missing' }
  | { kind: 'unreadable'; failureReason: string };

/** How a CLI is started for its `--version` (Windows runs npm's `.cmd` shims through `cmd.exe`: `installManager.getToolLaunch`). */
export interface CliVersionLaunch {
  command: string;
  args: readonly string[];
  /** The bot's own folder when absent. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
}

const emptyOutputReason = 'printed nothing';
/** The signals a program brings on itself; every other one was sent to it. */
const faultSignals: ReadonlySet<string> = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGSEGV', 'SIGSYS', 'SIGTRAP']);

/** @description Whether a failed spawn is a binary that does not exist (rather than one that ran and failed). */
function checkIsMissingBinaryError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}

function checkIsEndedByItself(error: unknown): boolean {
  if (!error || typeof error !== 'object' || ('killed' in error && error.killed === true)) return false;
  if ('code' in error && typeof error.code === 'number') return true;
  return 'signal' in error && typeof error.signal === 'string' && faultSignals.has(error.signal);
}

/**
 * @description Run a CLI's `--version` once and read its version out of the output with `getVersion` (the first line by default);
 * never rejects.
 */
export async function readCliVersionOnce(
  launch: CliVersionLaunch,
  timeoutMs: number,
  getVersion: (stdout: string) => string | null = getFirstOutputLine,
): Promise<CliVersionReading> {
  try {
    const { stdout } = await execFileAsync(launch.command, [...launch.args], {
      timeout: timeoutMs,
      encoding: 'utf8',
      cwd: launch.cwd,
      env: launch.env,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    const version = getVersion(stdout);
    return version ? { version } : { version: null, failureReason: emptyOutputReason, isBinaryMissing: false, isEndedByItself: true };
  } catch (e) {
    return { version: null, failureReason: getProcessFailureReason(e, timeoutMs), isBinaryMissing: checkIsMissingBinaryError(e), isEndedByItself: checkIsEndedByItself(e) };
  }
}

function getFirstOutputLine(stdout: string): string | null {
  return stdout.split('\n')[0].trim() || null;
}

/** @description The display of a finished read: its version, `missing`, or `unreadable` with the reason. */
export function getCliVersionDisplay(reading: CliVersionReading): CliVersionDisplay {
  if (reading.version !== null) return { kind: 'read', version: reading.version };
  return reading.isBinaryMissing ? { kind: 'missing' } : { kind: 'unreadable', failureReason: reading.failureReason };
}
