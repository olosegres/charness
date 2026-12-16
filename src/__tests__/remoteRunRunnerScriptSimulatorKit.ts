/**
 * @description What the Simulator cases of `runner-scripts/runner.sh` share (`remoteRunRunnerScriptSimulator.test.ts`, `remoteRunRunnerScriptSimulatorEnd.test.ts`, and the Health, Boot, Lost and Owner files: one file ran past 80 s alone, and a loaded box cuts a unit file
 * at the 2-minute cap): the per-test root, the runner state, the stand-in for `xcrun simctl`, and a job that needs iOS. `root`, `state` and `sims` are live bindings: `useSimulatorHarness()` assigns them before every test.
 * Also the helpers of the cases that source the script (`runSourced`) and stand in for `simctl runtime list -j` (`buildRuntimeJson`). Matches no test glob.
 */

import { afterEach, beforeEach } from 'node:test';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { checkIsRsyncAvailable, createFakeSimulators, createRunnerState, getRunEnvironment, passingIosCheck, type FakeSimulators, type JobSpec, type RunnerState } from './remoteRunRunnerJobKit';
import { scriptPath, stopRunnerStandIns, removeTestRoot } from './remoteRunRunnerScriptKit';

const isCi = process.env.CI === 'true' || process.env.CI === '1';
export const rsyncSkip = !checkIsRsyncAvailable() && !isCi ? 'rsync is not installed here (CI installs it)' : false;
export const slugA = 'app-aaaaaaaaaa';
export const slugB = 'app-bbbbbbbbbb';
export const udidOne = '00000000-0000-0000-0000-000000000001';
export const udidTwo = '00000000-0000-0000-0000-000000000002';

export let root = '';
export let state: RunnerState;
export let sims: FakeSimulators;

/** Registers the per-test setup and teardown of the file that calls it. */
export function useSimulatorHarness(): void {
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'simdev-')));
    state = createRunnerState(root, passingIosCheck);
    sims = createFakeSimulators(root);
  });
  afterEach(() => {
    stopRunnerStandIns();
    removeTestRoot(root);
  });
}

export const getSeenFile = (): string => path.join(root, 'seen');
export const iosJob = (slugName: string, jobId: string, extra: Partial<JobSpec> = {}): JobSpec => ({
  slug: slugName,
  jobId,
  needsIos: true,
  command: `printf '%s\\n' "UDID=\${REMOTE_RUN_IOS_SIMULATOR_UDID-unset}" > '${getSeenFile()}'`,
  ...extra,
});

/** The runtimes of the settling cases: the one the job's device runs on, and an older one beside it. */
export const jobRuntime = 'com.apple.CoreSimulator.SimRuntime.iOS-27-1';
export const otherRuntime = 'com.apple.CoreSimulator.SimRuntime.iOS-27-0';
/** Seconds after the system started: long ago (outside the settling window), lately (inside it); the stable time the settling asks for. */
export const longAgoSec = 5000;
export const lateStartSec = 120;
export const stableSec = 600;
const programTimeoutMs = 60_000;


export interface RuntimeEntry {
  id: string;
  state: string;
  mountPath?: string;
}

/** What `xcrun simctl runtime list -j` prints, in its shape: one key per line, slashes escaped, a nested array and object the reader must not take for the entry's own fields. */
export function buildRuntimeJson(entries: RuntimeEntry[]): string {
  const body = entries.map((entry, index) => {
    const lines = [
      `  "8F7B2C0E-0000-0000-0000-00000000000${index}" : {`,
      '    "build" : "23B5050a",',
      '    "kind" : "Disk Image",',
      ...(entry.mountPath === undefined ? [] : [`    "mountPath" : "${entry.mountPath.replace(/\//g, '\\/')}",`]),
      `    "runtimeIdentifier" : "${entry.id}",`,
      '    "signatureState" : { "state" : "Verified" },',
      `    "state" : "${entry.state}",`,
      '    "supportedArchitectures" : [',
      '      "arm64"',
      '    ]',
      '  }',
    ];
    return lines.join('\n');
  });
  return `{\n${body.join(',\n')}\n}\n`;
}

export function writeRuntimeJson(entries: RuntimeEntry[]): string {
  const file = path.join(root, 'runtimes.json');
  fs.writeFileSync(file, buildRuntimeJson(entries));
  return file;
}

export const nowSec = (): number => Math.floor(Date.now() / 1000);

/** `runner.sh` sourced in one bash — the system's start time faked (`read_system_boot_epoch`), `date +%s` answering $FAKE_NOW when it is set (later by $FAKE_QUERY_SEC after a look's first reading), the work dir, the copy and the job's runtime set — then `lines`. */
export function runSourced(lines: string[], env: NodeJS.ProcessEnv = {}, bootSec: number | null = null): { status: number | null; stdout: string; stderr: string } {
  const preamble = [
    `source '${scriptPath}'`,
    `read_system_boot_epoch() { ${bootSec === null ? ':' : `printf '%s' '${bootSec}'`}; }`,
    // With FAKE_QUERY_SEC, the second and later `date +%s` of one look (after the marker file $FAKE_CLOCK_MARK exists) read that much later: the look's queries took that long.
    'date() { if [ "$1" = +%s ] && [ -n "${FAKE_NOW:-}" ]; then if [ -n "${FAKE_QUERY_SEC:-}" ] && [ -e "${FAKE_CLOCK_MARK:-/nonexistent}" ]; then printf \'%s\\n\' "$((FAKE_NOW + FAKE_QUERY_SEC))"; else [ -z "${FAKE_CLOCK_MARK:-}" ] || : > "$FAKE_CLOCK_MARK"; printf \'%s\\n\' "$FAKE_NOW"; fi; else command date "$@"; fi; }',
    `work='${state.workDir}'; slug='${slugA}'; proj="$work/p/$slug"`,
    `ios_runtime='${jobRuntime}'`,
  ];
  const result = spawnSync('bash', ['-c', [...preamble, ...lines].join('\n')], { encoding: 'utf8', env: getRunEnvironment({ ...sims.environment, ...env }), timeout: programTimeoutMs });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

