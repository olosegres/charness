import * as fs from 'fs';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { writeTextFileAtomically } from '../configDirFile';
import { runCommand, type CommandRunner } from '../selfUpdate/commandRunner';
import { getErrnoCode } from '../utils/errnoCode';
import type { RunnerHomePaths } from './runnerHome';

import { dataDirFs } from '../dataDirFs';
/**
 * @description Can this runner drive the iOS Simulator? Apple: the Simulator is not available to a LaunchDaemon or a process started as
 * another user — it needs the account's own login session. So the runner does not guess from «Xcode is installed»: it really boots one.
 * A bounded check (create a device → boot it → wait for the boot to finish → delete it) runs when the link starts, whenever Xcode
 * changes, when asked (`ios-check-request`: an always-on Mac's link start, `charness-runner ios-check`) and again by itself after a
 * failure ({@link planIosRecheck}), and its result is written to `ios-check.json`, one line, for `runner.sh probe` to turn into the `ios` capability:
 *
 *   pass     the Simulator boots here → `ios` (the record names the device type and runtime that booted: `runner.sh` makes a job's own device of them)
 *   fail     it does not → «ios: no — needs the runner user's login session» (on an always-on Mac the check is the login session's agent's: `guiAgent.ts`)
 *   skipped  not macOS, or no Xcode → nothing to say
 *
 * Whatever happens, the simulator device the check made is deleted again.
 */

const stepTimeoutMs = 60 * 1000;
export const iosCheckBudgetMs = 180 * 1000;
const checkDeviceName = 'charness-runner-boot-check';
/** After the first failed check the next try waits this long, doubling with every failure in a row, up to {@link iosRetryMaxDelayMs}: a boot check boots a device, never all day in a loop. */
export const iosRetryFirstDelayMs = 10 * 60 * 1000;
export const iosRetryMaxDelayMs = 3 * 60 * 60 * 1000;
/** How often the owner of the check (the link, or the login session's agent) looks whether to check again. */
export const iosLookIntervalMs = 2 * 60 * 1000;
/** How often a look also asks Xcode its version (a new one is checked again). */
export const iosXcodeLookIntervalMs = 60 * 60 * 1000;
/**
 * The longest one check can take: `xcodebuild -version` (its own step time), the steps' budget, and the cleanup steps that may each overrun the
 * budget by their 1-second floor (shutdown, delete), with a margin.
 */
export const iosCheckLongestMs = stepTimeoutMs + iosCheckBudgetMs + 10 * 1000;

/**
 * How the reason of a `fail` record that is the Simulator's own boot refusal begins. `runner.sh` tells the operator «needs the runner
 * user's login session» for those — Apple gives no Simulator to a daemon — and shows the reason itself for every other failure (no
 * runtime installed, the device could not be created); a test pins that the script carries this very text.
 */
export const iosBootFailureReasonPrefix = 'the Simulator did not';

const iosCheckSchema = z.strictObject({
  status: z.enum(['pass', 'fail', 'skipped']),
  /** When this check started (absent in an older runner's record). */
  startedAtMs: z.number().int().nonnegative().optional(),
  /** The request this check took as it started ({@link takeIosCheckRequest}): `charness-runner ios-check` takes only the record that names ITS request. */
  answersRequest: z.string().optional(),
  checkedAtMs: z.number().int().nonnegative(),
  /** `16.2 (16C5032a)`: what Xcode was when this was checked; a different one means check again. */
  xcode: z.string().nullable(),
  reason: z.string().nullable(),
  /** On a `pass` only: the device type and runtime the check booted. A job's own Simulator device (`runner.sh ios-device`) is made of the same pair, which is known to work on this Mac. */
  deviceTypeId: z.string().optional(),
  runtimeId: z.string().optional(),
  /** On a `fail` only: how many checks in a row failed — the wait before the next try grows with it ({@link getIosRetryDelayMs}). */
  failures: z.number().int().positive().optional(),
  /** On a `fail` only: simctl itself could not run — its runtimes list failed (CoreSimulator not installed yet, not reachable): a look that finds that list answering checks at once. */
  isSimctlUnanswered: z.boolean().optional(),
});

/** @name IosCheckRecord @description `ios-check.json`. */
export type IosCheckRecord = z.infer<typeof iosCheckSchema>;

export interface SimulatorChoice {
  deviceTypeId: string;
  runtimeId: string;
}

interface SimctlRuntime {
  identifier: string;
  version: string;
  platform?: string;
  isAvailable?: boolean;
  /** The device types THIS runtime can run (`simctl list runtimes -j`); absent in an older simctl. */
  supportedDeviceTypes?: SimctlDeviceType[];
}

interface SimctlDeviceType {
  identifier: string;
  productFamily?: string;
}

function compareVersions(left: string, right: string): number {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function parseJsonObject<TValue>(text: string): TValue | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @description The newest available iOS runtime that can run an iPhone, and an iPhone device type THAT RUNTIME supports (its own `supportedDeviceTypes` in
 * `simctl list runtimes -j`; the newest iPhone the list names). The pair of the newest runtime and the last iPhone of `list devicetypes -j` is no pair:
 * a new runtime runs few device types (iOS 27.1 ran only «iPhone Duo»), and the last of the list was an iPod touch it does not support — `simctl create`
 * said «Incompatible device» and the runner reported `ios: no` on a Mac whose Simulator works. A simctl that names no supported types per runtime (an older
 * one) is read as before: every iPhone device type of `list devicetypes -j`. A runtime with no iPhone is passed over for the next one.
 */
export function chooseSimulator(runtimesJson: string, deviceTypesJson: string): SimulatorChoice | null {
  const runtimes = parseJsonObject<{ runtimes?: SimctlRuntime[] }>(runtimesJson)?.runtimes ?? [];
  const deviceTypes = parseJsonObject<{ devicetypes?: SimctlDeviceType[] }>(deviceTypesJson)?.devicetypes ?? [];
  const ios = runtimes.filter((runtime) => runtime.platform === 'iOS' && runtime.isAvailable !== false).sort((left, right) => compareVersions(right.version, left.version));
  for (const runtime of ios) {
    const iphone = (runtime.supportedDeviceTypes ?? deviceTypes).filter((deviceType) => deviceType.productFamily === 'iPhone').at(-1);
    if (iphone !== undefined) return { runtimeId: runtime.identifier, deviceTypeId: iphone.identifier };
  }
  return null;
}

/** @description `16.2 (16C5032a)` out of `xcodebuild -version`, or `null`. */
export function parseXcodeVersion(output: string): string | null {
  const version = /Xcode\s+(\S+)/.exec(output)?.[1];
  const build = /Build version\s+(\S+)/.exec(output)?.[1];
  return version === undefined ? null : build === undefined ? version : `${version} (${build})`;
}

export interface IosCheckDeps {
  runner: CommandRunner;
  platform: NodeJS.Platform;
  now: () => number;
}

export function createIosCheckDeps(): IosCheckDeps {
  return { runner: runCommand, platform: process.platform, now: Date.now };
}

export async function readXcodeVersion(deps: IosCheckDeps): Promise<string | null> {
  if (deps.platform !== 'darwin') return null;
  const result = await deps.runner('xcodebuild', ['-version'], { timeoutMs: stepTimeoutMs });
  return result.ok ? parseXcodeVersion(result.stdout) : null;
}

/** `simctl <step> failed: <last line of its stderr>` (or how it ended): the reason for a simctl command that did not work at all, which is not the same as «nothing installed». */
function describeSimctlFailure(stepName: string, result: Awaited<ReturnType<CommandRunner>>): string {
  const lastErrorLine = result.stderr.trim().split('\n').slice(-1)[0];
  return `simctl ${stepName} failed: ${lastErrorLine !== '' ? lastErrorLine : result.isTimedOut ? 'no answer in time' : `exit ${result.exitCode ?? 'none'}`}`;
}

/** @description Run the boot check: create → boot → bootstatus → delete. Never throws; the device is deleted whatever happened. */
export async function runIosBootCheck(deps: IosCheckDeps): Promise<IosCheckRecord> {
  const startedAtMs = deps.now();
  const xcode = await readXcodeVersion(deps);
  const record = (status: IosCheckRecord['status'], reason: string | null, choice?: SimulatorChoice): IosCheckRecord => ({
    status,
    startedAtMs,
    checkedAtMs: deps.now(),
    xcode,
    reason,
    ...(choice === undefined ? {} : { deviceTypeId: choice.deviceTypeId, runtimeId: choice.runtimeId }),
  });
  if (deps.platform !== 'darwin') return record('skipped', 'not macOS');
  if (xcode === null) return record('skipped', 'no Xcode');
  const deadline = deps.now() + iosCheckBudgetMs;
  const step = (args: string[]): ReturnType<CommandRunner> => deps.runner('xcrun', ['simctl', ...args], { timeoutMs: Math.max(1000, Math.min(stepTimeoutMs, deadline - deps.now())) });
  const runtimes = await step(['list', 'runtimes', '-j']);
  const deviceTypes = await step(['list', 'devicetypes', '-j']);
  // A simctl that cannot be run (it cannot reach CoreSimulator, for one) is told as that — «no runtime installed» is only for a list that worked.
  // Only a failed runtimes list marks simctl as not answering (the early probe asks that list): a device-type list that fails after it worked follows the backoff.
  if (!runtimes.ok) return { ...record('fail', describeSimctlFailure('list runtimes', runtimes)), isSimctlUnanswered: true };
  if (!deviceTypes.ok) return record('fail', describeSimctlFailure('list devicetypes', deviceTypes));
  const choice = chooseSimulator(runtimes.stdout, deviceTypes.stdout);
  if (choice === null) return record('fail', 'no iOS simulator runtime and iPhone device type are installed');
  const created = await step(['create', checkDeviceName, choice.deviceTypeId, choice.runtimeId]);
  if (!created.ok) return record('fail', describeSimctlFailure('create', created));
  const udid = created.stdout.trim();
  if (udid === '') return record('fail', 'the Simulator device could not be created');
  try {
    const boot = await step(['boot', udid]);
    if (!boot.ok) return record('fail', `${iosBootFailureReasonPrefix} boot: ${boot.stderr.trim().split('\n').slice(-1)[0]}`);
    const status = await step(['bootstatus', udid, '-b']);
    return status.ok ? record('pass', null, choice) : record('fail', `${iosBootFailureReasonPrefix} finish booting: ${status.stderr.trim().split('\n').slice(-1)[0]}`);
  } finally {
    await step(['shutdown', udid]);
    await step(['delete', udid]);
  }
}

export function readIosCheck(paths: RunnerHomePaths): IosCheckRecord | null {
  try {
    const parsed = iosCheckSchema.safeParse(JSON.parse(fs.readFileSync(paths.iosCheck, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** @description One line, so `runner.sh probe` can read it with `grep`. */
export function writeIosCheck(paths: RunnerHomePaths, record: IosCheckRecord): void {
  writeTextFileAtomically(paths.iosCheck, `${JSON.stringify(iosCheckSchema.parse(record))}\n`, 0o644);
}

/** @description Check again when there is no result yet or Xcode is another one than the last result saw (a version, a build, gone). */
export function checkShouldRunIosCheck(last: IosCheckRecord | null, currentXcode: string | null): boolean {
  if (currentXcode === null) return last === null || last.status !== 'skipped' || last.xcode !== null;
  return last === null || last.xcode !== currentXcode;
}

/** @description The wait after `failures` checks in a row failed: 10 minutes after the first, doubling, never over 3 hours. */
export function getIosRetryDelayMs(failures: number): number {
  return Math.min(iosRetryMaxDelayMs, iosRetryFirstDelayMs * 2 ** Math.max(0, failures - 1));
}

/** @name IosRecheckReason @description Why a look runs the check: none on disk yet, someone asked for one, a failure's wait is over. */
export type IosRecheckReason = 'no-result' | 'requested' | 'retry-due';

/**
 * @description Whether a look (not the start-up check) runs the check, from what is on disk alone. A `pass` and a `skipped` stay until Xcode changes
 * (looked at apart, {@link checkShouldRunIosCheck}); a `fail` is tried again once its wait is over — one failure does not keep a Mac off iOS jobs after
 * whatever stopped it (Xcode's first-launch install waiting for a password) is gone. A record of an older runner (no count) is one failure.
 */
export function planIosRecheck(last: IosCheckRecord | null, isRequested: boolean, nowMs: number): IosRecheckReason | null {
  if (last === null) return 'no-result';
  if (isRequested) return 'requested';
  if (last.status === 'fail' && nowMs >= last.checkedAtMs + getIosRetryDelayMs(last.failures ?? 1)) return 'retry-due';
  return null;
}

/** How many times an asking tries again when the pending request it found was taken in between (one retry is the usual case). */
const requestCreateAttempts = 5;

/**
 * @description Ask whoever owns the check here (the link, or on an always-on Mac the login session's agent) for a new one at its next look, and return the
 * id of the request that will answer it. The file holds the request's id — when it was asked and a random part (`<ms>-<8 hex>`) — and the check that
 * takes it names it in its record (`answersRequest`). A request that is still PENDING is joined, never replaced: the check that has not started yet
 * answers every asker, so a second asking (an always-on Mac's link restart, `ios-check` in another terminal) cannot leave the first waiting for an
 * id nobody answers. The file is created whole and exclusively — a full temporary file hard-linked into place, which fails if one is there — and a
 * pending request that was taken between that failure and its read is asked for again. Written by an always-on Mac's link as it starts (the agent
 * outlives a link restart) and by `charness-runner ios-check`, which waits for the record that names the id returned here.
 */
export function requestIosCheck(paths: RunnerHomePaths, nowMs: number): string {
  const id = `${nowMs}-${randomBytes(4).toString('hex')}`;
  const temporaryPath = `${paths.iosCheckRequest}.${id}.tmp`;
  dataDirFs.writeFileSync(temporaryPath, `${id}\n`, { mode: 0o644 });
  try {
    for (let attempt = 0; attempt < requestCreateAttempts; attempt += 1) {
      try {
        dataDirFs.linkSync(temporaryPath, paths.iosCheckRequest);
        return id;
      } catch (error) {
        if (getErrnoCode(error) !== 'EEXIST') throw error;
      }
      try {
        return fs.readFileSync(paths.iosCheckRequest, 'utf8').trim();
      } catch (error) {
        if (getErrnoCode(error) !== 'ENOENT') throw error;
      }
    }
    throw new Error('the pending iOS check request kept changing while it was being joined');
  } finally {
    dataDirFs.rmSync(temporaryPath, { force: true });
  }
}

/** @description The pending request's id as it is written (`<ms>-<8 hex>`, or an older runner's `<ms>`), or `null` when there is none. */
export function readIosCheckRequestId(paths: RunnerHomePaths): string | null {
  try {
    return fs.readFileSync(paths.iosCheckRequest, 'utf8').trim();
  } catch {
    return null;
  }
}

/** @description When the pending request was made, or `null` when there is none (a damaged file still counts as asked: its time reads as 0). */
export function readIosCheckRequest(paths: RunnerHomePaths): number | null {
  try {
    const value = Number.parseInt(fs.readFileSync(paths.iosCheckRequest, 'utf8').trim(), 10);
    return Number.isFinite(value) ? value : 0;
  } catch {
    return null;
  }
}

/**
 * @description Take the pending request, if any, and return its id: the file is first RENAMED aside (atomic), so a request written a moment later is a new
 * file that stays pending — never deleted unanswered — and only then read and removed.
 */
export function takeIosCheckRequest(paths: RunnerHomePaths): string | null {
  const takenPath = `${paths.iosCheckRequest}.taken`;
  try {
    dataDirFs.renameSync(paths.iosCheckRequest, takenPath);
  } catch {
    return null;
  }
  try {
    return fs.readFileSync(takenPath, 'utf8').trim();
  } catch {
    return null;
  } finally {
    dataDirFs.rmSync(takenPath, { force: true });
  }
}

export interface IosRefreshOptions {
  /**
   * The link just started (a terminal, a LaunchAgent, a LaunchDaemon): check regardless of what the last result says. Whether the Simulator
   * boots depends on WHO runs the link — a result from an interactive login proves nothing for a daemon that replaced it, and a daemon's
   * «fail» must not outlive a switch to a login session — so the same Xcode version is no reason to trust an older result. Within one run
   * a look checks when {@link planIosRecheck} says so, or (on `isXcodeLookDue`) when Xcode is not the one the result saw.
   */
  isStartup: boolean;
  /** This look also asks `xcodebuild` which Xcode is there (once an hour; default: yes). */
  isXcodeLookDue?: boolean;
}

/**
 * One check, recorded: a request is taken as it STARTS and named in its record (one made while it runs is answered by the next), and a failure in a
 * row counts on.
 */
async function runAndRecordIosCheck(paths: RunnerHomePaths, deps: IosCheckDeps, last: IosCheckRecord | null): Promise<IosCheckRecord> {
  const takenRequest = takeIosCheckRequest(paths);
  const checked = await runIosBootCheck(deps);
  const record = takenRequest === null ? checked : { ...checked, answersRequest: takenRequest };
  const counted = record.status === 'fail' ? { ...record, failures: last?.status === 'fail' ? (last.failures ?? 1) + 1 : 1 } : record;
  writeIosCheck(paths, counted);
  return counted;
}

/** A failure because simctl could not run: does the list that failed (runtimes) answer now? One `simctl list`, no device booted. */
async function checkDoesSimctlAnswer(deps: IosCheckDeps): Promise<boolean> {
  return (await deps.runner('xcrun', ['simctl', 'list', 'runtimes', '-j'], { timeoutMs: stepTimeoutMs })).ok;
}

/**
 * @description At the start (always), and at each look when {@link planIosRecheck} says so, when a failure because simctl could not run finds simctl
 * answering, or (on an hourly look) when Xcode is not what the last result saw: run the boot check and record it.
 * At the start the old record is deleted first: a paired Mac with no record answers «being checked», so an answer given by another account or
 * kind of service is never offered while the new check runs. (`runIosBootCheck` never throws — a failed boot is a `fail` record; what can
 * throw here is writing the record, and the callers log that.)
 */
export async function refreshIosCheck(paths: RunnerHomePaths, deps: IosCheckDeps, options: IosRefreshOptions): Promise<IosCheckRecord | null> {
  if (deps.platform !== 'darwin') return null;
  if (options.isStartup) {
    dataDirFs.rmSync(paths.iosCheck, { force: true });
    return runAndRecordIosCheck(paths, deps, null);
  }
  const last = readIosCheck(paths);
  if (planIosRecheck(last, readIosCheckRequest(paths) !== null, deps.now()) !== null) return runAndRecordIosCheck(paths, deps, last);
  if (last?.status === 'fail' && last.isSimctlUnanswered === true && (await checkDoesSimctlAnswer(deps))) return runAndRecordIosCheck(paths, deps, last);
  if (options.isXcodeLookDue !== false && checkShouldRunIosCheck(last, await readXcodeVersion(deps))) return runAndRecordIosCheck(paths, deps, last);
  return null;
}

/** What a look reports to: the clock, a check it ran (not the start-up one), a record it could not write. */
export interface IosCheckLookPorts {
  now: () => number;
  onChecked: (record: IosCheckRecord) => void;
  onError: (error: unknown) => void;
}

/**
 * @description The owner's look (the link, or the login session's agent; called at the start and then on a timer): one check at a time — a look while
 * one runs (up to 3 minutes) does nothing; Xcode's version is asked once an hour ({@link iosXcodeLookIntervalMs}); and after a record that could not be
 * written the looks rest for {@link iosRetryFirstDelayMs} — no record on disk would otherwise ask for a check, and boot a device, at every look.
 */
export function createIosCheckLook(refresh: (options: IosRefreshOptions) => Promise<IosCheckRecord | null>, ports: IosCheckLookPorts): (isStartup: boolean) => Promise<void> {
  const state = { isRunning: false, lastXcodeLookAtMs: ports.now(), restUntilMs: 0 };
  return async (isStartup) => {
    if (state.isRunning || ports.now() < state.restUntilMs) return;
    const isXcodeLookDue = ports.now() - state.lastXcodeLookAtMs >= iosXcodeLookIntervalMs;
    if (isXcodeLookDue) state.lastXcodeLookAtMs = ports.now();
    state.isRunning = true;
    try {
      const record = await refresh({ isStartup, isXcodeLookDue });
      if (record !== null && !isStartup) ports.onChecked(record);
    } catch (error) {
      state.restUntilMs = ports.now() + iosRetryFirstDelayMs;
      ports.onError(error);
    } finally {
      state.isRunning = false;
    }
  };
}
