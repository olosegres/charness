import * as fs from 'fs';
import { z } from 'zod';
import { writeTextFileAtomically } from '../configDirFile';
import { runCommand, type CommandRunner } from '../selfUpdate/commandRunner';
import type { RunnerHomePaths } from './runnerHome';

import { dataDirFs } from '../dataDirFs';
/**
 * @description Can this runner drive the iOS Simulator? Apple: the Simulator is not available to a LaunchDaemon or a process started as
 * another user — it needs the account's own login session. So the runner does not guess from «Xcode is installed»: it really boots one.
 * A bounded check (create a device → boot it → wait for the boot to finish → delete it) runs when the link starts and whenever Xcode
 * changes, and its result is written to `ios-check.json`, one line, for `runner.sh probe` to turn into the `ios` capability:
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

/**
 * How the reason of a `fail` record that is the Simulator's own boot refusal begins. `runner.sh` tells the operator «needs the runner
 * user's login session» for those — Apple gives no Simulator to a daemon — and shows the reason itself for every other failure (no
 * runtime installed, the device could not be created); a test pins that the script carries this very text.
 */
export const iosBootFailureReasonPrefix = 'the Simulator did not';

const iosCheckSchema = z.strictObject({
  status: z.enum(['pass', 'fail', 'skipped']),
  checkedAtMs: z.number().int().nonnegative(),
  /** `16.2 (16C5032a)`: what Xcode was when this was checked; a different one means check again. */
  xcode: z.string().nullable(),
  reason: z.string().nullable(),
  /** On a `pass` only: the device type and runtime the check booted. A job's own Simulator device (`runner.sh ios-device`) is made of the same pair, which is known to work on this Mac. */
  deviceTypeId: z.string().optional(),
  runtimeId: z.string().optional(),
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
  const xcode = await readXcodeVersion(deps);
  const record = (status: IosCheckRecord['status'], reason: string | null, choice?: SimulatorChoice): IosCheckRecord => ({
    status,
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
  if (!runtimes.ok) return record('fail', describeSimctlFailure('list runtimes', runtimes));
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

export interface IosRefreshOptions {
  /**
   * The link just started (a terminal, a LaunchAgent, a LaunchDaemon): check regardless of what the last result says. Whether the Simulator
   * boots depends on WHO runs the link — a result from an interactive login proves nothing for a daemon that replaced it, and a daemon's
   * «fail» must not outlive a switch to a login session — so the same Xcode version is no reason to trust an older result. Within one run
   * (the hourly look) only a different Xcode starts a check.
   */
  isStartup: boolean;
}

/**
 * @description At the link's start (always) and then once an hour (when Xcode is not what the last result saw): run the boot check and record it.
 * At the start the old record is deleted first: a paired Mac with no record answers «being checked», so an answer given by another account or
 * kind of service is never offered while the new check runs. (`runIosBootCheck` never throws — a failed boot is a `fail` record; what can
 * throw here is writing the record, and the callers log that.)
 */
export async function refreshIosCheck(paths: RunnerHomePaths, deps: IosCheckDeps, options: IosRefreshOptions): Promise<IosCheckRecord | null> {
  if (deps.platform !== 'darwin') return null;
  if (options.isStartup) dataDirFs.rmSync(paths.iosCheck, { force: true });
  const current = await readXcodeVersion(deps);
  if (!options.isStartup && !checkShouldRunIosCheck(readIosCheck(paths), current)) return null;
  const record = await runIosBootCheck(deps);
  writeIosCheck(paths, record);
  return record;
}
