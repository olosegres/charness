/**
 * @description `runner-scripts/runner.sh` against Xcode 27's runtime remount (Apple's known issue 191574717: a simulator whose runtime disk image is remounted is shut down without warning; on 2026-12-16 its app ran on as a
 * child of launchd at 900 % CPU for an hour and the job waited 40 minutes). This file: the apps a dead simulator leaves behind are ended — matched by the device's own folder in their program's path, never by name, never
 * another device's — after the job's shutdown step and before the next boot; the step waits for the runtimes to settle after the Mac started (and for a runtime of the job's that is not ready at any time); `probe` says
 * so; the look at a running job's simulator tells a lost one from a healthy one and from a job that shuts its own device down; the wallpaper extensions are turned off after the boot and a failure there never fails the job.
 * A healthy job under the watch (two real looks) is never stopped; the job that IS stopped because its simulator was lost is `remoteRunRunnerScriptSimulatorLost.test.ts` (its cases wait for the watch's looks, ~10 s each).
 *
 * The Simulator is a stand-in (`remoteRunRunnerJobKit.ts`). The parts that only a real Mac can show — the JSON `simctl runtime list -j` really prints, `simctl getenv <udid> SIMULATOR_ROOT`, the path and parent a real
 * simulator app has in `ps`, `launchctl` inside a simulator — are measured by hand on the Mac (`src/remoteRun/README.md` § A simulator's health).
 *
 * rsync is needed for the jobs (the apply step): a local run without it SKIPS those cases with the reason, CI installs it and fails without.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { addFakeDevice, getRunEnvironment, readFakeCalls, readFakeDevices, runJob, startJob, waitForJobExit, waitUntil } from './remoteRunRunnerJobKit';
import { checkIsProcessAlive } from './processTestKit';
import { scriptPath } from './remoteRunRunnerScriptKit';
import { iosJob, root, rsyncSkip, sims, slugA, state, udidOne, udidTwo, useSimulatorHarness } from './remoteRunRunnerScriptSimulatorKit';

useSimulatorHarness();

const jobRuntime = 'com.apple.CoreSimulator.SimRuntime.iOS-27-1';
const otherRuntime = 'com.apple.CoreSimulator.SimRuntime.iOS-27-0';
const longAgoSec = 5000;
const lateStartSec = 120;
const stableSec = 600;
const programTimeoutMs = 60_000;

/** The folder of a Simulator device in the device set of the jobs' HOME (as a real Mac has it under the account's home). */
const getDeviceFolder = (udid: string): string => path.join(sims.home, 'Library', 'Developer', 'CoreSimulator', 'Devices', udid);
const appContainer = '0A1B2C3D-0000-0000-0000-000000000000';
/** The program of an app installed on device `udid`: its app container is made, as an installed app has one. */
function makeAppProgram(udid: string, appName = 'ExampleApp', container = appContainer): string {
  const containerFolder = path.join(getDeviceFolder(udid), 'data', 'Containers', 'Bundle', 'Application', container);
  fs.mkdirSync(containerFolder, { recursive: true });
  return `${containerFolder}/${appName}.app/${appName}`;
}

interface RuntimeEntry {
  id: string;
  state: string;
  mountPath?: string;
}

/** What `xcrun simctl runtime list -j` prints, in its shape: one key per line, slashes escaped, a nested array and object the reader must not take for the entry's own fields. */
function buildRuntimeJson(entries: RuntimeEntry[]): string {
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

function writeRuntimeJson(entries: RuntimeEntry[]): string {
  const file = path.join(root, 'runtimes.json');
  fs.writeFileSync(file, buildRuntimeJson(entries));
  return file;
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

/** `runner.sh` sourced in one bash, the system's start time faked (`read_system_boot_epoch`), the work dir and the job's runtime set, then `lines`. */
function runSourced(lines: string[], env: NodeJS.ProcessEnv = {}, bootSec: number | null = null): { status: number | null; stdout: string; stderr: string } {
  const preamble = [
    `source '${scriptPath}'`,
    `read_system_boot_epoch() { ${bootSec === null ? ':' : `printf '%s' '${bootSec}'`}; }`,
    `work='${state.workDir}'`,
    `ios_runtime='${jobRuntime}'`,
  ];
  const result = spawnSync('bash', ['-c', [...preamble, ...lines].join('\n')], { encoding: 'utf8', env: getRunEnvironment({ ...sims.environment, ...env }), timeout: programTimeoutMs });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function checkSettled(runtimeJson: string | null, bootSec: number | null, extraLines: string[] = []): { code: string; reason: string } {
  const result = runSourced([...extraLines, 'check_ios_runtimes_settled "$work"; printf "code=%s\\nreason=%s\\n" "$?" "$runtime_settle_reason"'], runtimeJson === null ? {} : { FAKE_RUNTIME_JSON: runtimeJson }, bootSec);
  const code = /^code=(.*)$/m.exec(result.stdout)?.[1] ?? `none: ${result.stderr}`;
  return { code, reason: /^reason=(.*)$/m.exec(result.stdout)?.[1] ?? '' };
}

const getRecordFile = (): string => path.join(state.workDir, 'ios-runtimes.seen');
const readRecord = (): string[] => fs.readFileSync(getRecordFile(), 'utf8').trim().split(' ');

describe('reading `simctl runtime list -j`', () => {
  it('gives each runtime with its state and mount, unescaped, from the entry\'s own fields only; only the job\'s runtime when it is named', () => {
    const file = writeRuntimeJson([
      { id: jobRuntime, state: 'Ready', mountPath: '/Library/Developer/CoreSimulator/Volumes/iOS_23B5050a' },
      { id: otherRuntime, state: 'Unusable' },
    ]);
    const all = runSourced([`list_simulator_runtime_mounts '${file}'`]);
    assert.equal(all.stdout, `${jobRuntime}\tReady\t/Library/Developer/CoreSimulator/Volumes/iOS_23B5050a\n${otherRuntime}\tUnusable\t-\n`, all.stderr);
    assert.equal(runSourced([`list_simulator_runtime_mounts '${file}' '${otherRuntime}'`]).stdout, `${otherRuntime}\tUnusable\t-\n`);
  });
});

describe('the runtimes settle before a simulator boots', () => {
  const readyMount = '/Library/Developer/CoreSimulator/Volumes/iOS_23B5050a';

  it('a Mac that started long ago: a Ready, mounted runtime lets the job go at once, and nothing is recorded', () => {
    assert.deepEqual(checkSettled(writeRuntimeJson([{ id: jobRuntime, state: 'Ready', mountPath: readyMount }]), nowSec() - longAgoSec), { code: '0', reason: '' });
    assert.equal(fs.existsSync(getRecordFile()), false);
  });

  it('right after a start the first look waits and records since when; the same mounts seen the stable time later let the job go', () => {
    const boot = nowSec() - lateStartSec;
    const runtimes = writeRuntimeJson([{ id: jobRuntime, state: 'Ready', mountPath: readyMount }]);
    const first = checkSettled(runtimes, boot);
    assert.equal(first.code, '1');
    assert.match(first.reason, /^the Mac started 2 min ago and its Simulator runtimes were last \(re\)mounted 0 s ago - waiting until they stay mounted for 10 min \(Xcode known issue 191574717\)$/);
    const [recordBoot, , fingerprint] = readRecord();
    assert.equal(recordBoot, `${boot}`);
    assert.equal(checkSettled(runtimes, boot).code, '1', 'a second look a moment later still waits');
    fs.writeFileSync(getRecordFile(), `${boot} ${nowSec() - stableSec - 5} ${fingerprint}\n`);
    assert.deepEqual(checkSettled(runtimes, boot), { code: '0', reason: '' });
  });

  it('a remount (the runtime on a new mount path), or a record of an earlier start, starts the count again', () => {
    const boot = nowSec() - lateStartSec;
    checkSettled(writeRuntimeJson([{ id: jobRuntime, state: 'Ready', mountPath: readyMount }]), boot);
    const [, , oldFingerprint] = readRecord();
    const longStableSince = nowSec() - stableSec - 5;
    fs.writeFileSync(getRecordFile(), `${boot} ${longStableSince} ${oldFingerprint}\n`);
    const remounted = writeRuntimeJson([{ id: jobRuntime, state: 'Ready', mountPath: '/Library/Developer/CoreSimulator/Volumes/iOS_23B5050a_GkIv90' }]);
    assert.equal(checkSettled(remounted, boot).code, '1');
    const [, since, newFingerprint] = readRecord();
    assert.notEqual(newFingerprint, oldFingerprint);
    assert.ok(Number(since) > longStableSince, 'counted from this look');
    fs.writeFileSync(getRecordFile(), `${boot - 3600} ${longStableSince} ${newFingerprint}\n`);
    assert.equal(checkSettled(remounted, boot).code, '1', 'the record of an earlier start');
  });

  it('a runtime of the job\'s that is listed but has no image ready and mounted holds the job at any time; a stale second image of it, or a broken runtime the job does not use, never does', () => {
    const longAgo = nowSec() - longAgoSec;
    const unusable = checkSettled(writeRuntimeJson([{ id: jobRuntime, state: 'Unusable', mountPath: readyMount }]), longAgo);
    assert.deepEqual(unusable, { code: '1', reason: `the Simulator runtime ${jobRuntime} (Unusable) is not ready yet` });
    const unmounted = checkSettled(writeRuntimeJson([{ id: jobRuntime, state: 'Ready' }]), longAgo);
    assert.deepEqual(unmounted, { code: '1', reason: `the Simulator runtime ${jobRuntime} (Ready, not mounted) is not ready yet` });
    const staleSecondImage = writeRuntimeJson([{ id: jobRuntime, state: 'Unusable' }, { id: jobRuntime, state: 'Ready', mountPath: readyMount }]);
    assert.equal(checkSettled(staleSecondImage, longAgo).code, '0', 'one usable image of the runtime is enough: a stale second one never holds every job');
    const otherBroken = writeRuntimeJson([{ id: jobRuntime, state: 'Ready', mountPath: readyMount }, { id: otherRuntime, state: 'Unusable' }]);
    assert.equal(checkSettled(otherBroken, longAgo).code, '0');
    assert.equal(checkSettled(otherBroken, null, ['ios_runtime=']).code, '0', 'no runtime of the job named, and no start time to go by: nothing holds it');
  });

  it('a runtime that is not listed, or a simctl that cannot list them: no reason to wait long after a start (nor without a start time), a reason right after one', () => {
    const missing = path.join(root, 'no-such.json');
    const notListed = writeRuntimeJson([{ id: otherRuntime, state: 'Ready', mountPath: readyMount }]);
    assert.equal(checkSettled(notListed, nowSec() - longAgoSec).code, '0');
    assert.equal(checkSettled(missing, nowSec() - longAgoSec).code, '0');
    assert.equal(checkSettled(missing, null).code, '0');
    assert.deepEqual(checkSettled(notListed, nowSec() - lateStartSec), { code: '1', reason: `the Simulator runtime ${jobRuntime} is not mounted yet` });
    assert.deepEqual(checkSettled(missing, nowSec() - lateStartSec), { code: '1', reason: 'simctl cannot list the Simulator runtimes yet' });
  });

  it('the wait: says why once, keeps a note for the probe while it waits, goes on when they settle, and the note goes', () => {
    const runtimes = writeRuntimeJson([{ id: jobRuntime, state: 'Ready', mountPath: readyMount }]);
    const result = runSourced(
      [
        'ios_runtime_stable_sec=1; ios_runtime_poll_sec=0.4',
        // The note as it is while the step sleeps between two looks.
        `sleep() { cat "$work/ios-runtimes.wait" >> '${root}/note-seen'; command sleep "$@"; }`,
        'wait_for_ios_runtimes "$work"; echo "code=$?"',
      ],
      { FAKE_RUNTIME_JSON: runtimes },
      nowSec() - lateStartSec,
    );
    assert.match(result.stdout, /code=0/, result.stderr);
    assert.equal(result.stdout.match(/remote-run: waiting before the simulator boots: the Mac started 2 min ago/g)?.length, 1, result.stdout);
    assert.match(result.stdout, /remote-run: the Simulator runtimes have settled after \d+ s: booting the simulator\n/);
    assert.match(fs.readFileSync(path.join(root, 'note-seen'), 'utf8'), /^the Mac started 2 min ago and its Simulator runtimes were last \(re\)mounted/);
    assert.equal(fs.existsSync(path.join(state.workDir, 'ios-runtimes.wait')), false);
  });

  it('the wait is bounded: runtimes that never settle let the job go after the limit, and it says so', () => {
    const startedAt = Date.now();
    const result = runSourced(
      ['ios_runtime_settle_max_sec=1; ios_runtime_poll_sec=0.3', 'wait_for_ios_runtimes "$work"; echo "code=$?"'],
      { FAKE_RUNTIME_JSON: writeRuntimeJson([{ id: jobRuntime, state: 'Unusable', mountPath: readyMount }]) },
      nowSec() - longAgoSec,
    );
    assert.match(result.stdout, /code=0/, result.stderr);
    assert.match(result.stdout, new RegExp(`remote-run: the Simulator runtimes did not settle in 0 min \\(the Simulator runtime ${jobRuntime.replace(/\./g, '\\.')} \\(Unusable\\) is not ready yet\\): booting the simulator anyway`));
    assert.ok(Date.now() - startedAt < 20_000, 'bounded by the limit, not by the runtimes');
    assert.equal(fs.existsSync(path.join(state.workDir, 'ios-runtimes.wait')), false);
  });
});

describe('what `probe` says while iOS jobs are held', () => {
  const describeWait = (bootSec: number | null): string => runSourced(['describe_ios_runtime_wait'], {}, bootSec).stdout;
  const notePath = (): string => path.join(state.workDir, 'ios-runtimes.wait');

  it('a step that is waiting: its reason; a note a kill left behind minutes ago: nothing', () => {
    fs.writeFileSync(notePath(), 'the Simulator runtime X (Unusable) is not ready yet\n');
    assert.equal(describeWait(nowSec() - longAgoSec), 'iOS jobs wait: the Simulator runtime X (Unusable) is not ready yet');
    const staleSec = nowSec() - 10 * 60;
    fs.utimesSync(notePath(), staleSec, staleSec);
    assert.equal(describeWait(nowSec() - longAgoSec), '');
  });

  it('the Mac started lately and its runtimes were not seen settled since: a job would wait, and up to how long; seen settled, or started long ago: nothing', () => {
    const boot = nowSec() - lateStartSec;
    assert.equal(describeWait(boot), 'iOS jobs wait up to 18 min more: the Mac started 2 min ago and its Simulator runtimes may still be remounted');
    fs.writeFileSync(getRecordFile(), `${boot} ${nowSec() - stableSec - 5} 12345\n`);
    assert.equal(describeWait(boot), '');
    assert.equal(describeWait(nowSec() - longAgoSec), '');
    assert.equal(describeWait(null), '', 'off a Mac, or no start time to read');
  });
});

describe('a look at the job\'s simulator while its command runs', () => {
  /** A start as `ps -o lstart` prints it; `second` tells two processes that had the same pid apart. */
  const startAt = (second: number): string => `Wed Dec 16 01:00:${`${second}`.padStart(2, '0')} 2026`;
  const launchdSim = (pid: number, second = 0): string =>
    `${pid} 1 ${startAt(second)} /Library/Developer/CoreSimulator/Volumes/iOS_23B5050a/Library/Developer/CoreSimulator/Profiles/Runtimes/iOS 27.1.simruntime/Contents/Resources/RuntimeRoot/sbin/launchd_sim ${getDeviceFolder(udidOne)}/data/var/run/launchd_bootstrap.plist`;
  const app = (pid: number, ppid: number, options: { second?: number; udid?: string } = {}): string => `${pid} ${ppid} ${startAt(options.second ?? 30)} ${makeAppProgram(options.udid ?? udidOne)}`;

  /**
   * Run `look_at_job_simulator` once per entry of `looks`, each with its own process table and with the runtime root there or not. Returns what each look said (`-` when the simulator is not lost, else the reason) and
   * the job-log lines the looks wrote.
   */
  function runLooks(looks: Array<{ processes: string[]; isRootThere?: boolean }>, hasRoot = true): { verdicts: string[]; said: string[] } {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    const tableDir = path.join(root, `ps-${randomUUID()}`);
    fs.mkdirSync(tableDir, { recursive: true });
    const steps = looks.map((look, index) => {
      fs.writeFileSync(path.join(tableDir, `${index}`), look.processes.map((line) => `${line}\n`).join(''));
      return [
        look.isRootThere === false ? `rm -rf '${runtimeRoot}'` : `mkdir -p '${runtimeRoot}'`,
        `look=${index}`,
        `if look_at_job_simulator '${udidOne}' '${hasRoot ? runtimeRoot : ''}'; then echo "verdict: $simulator_lost_reason"; else echo "verdict: -"; fi`,
      ].join('\n');
    });
    const result = runSourced([
      `list_user_processes() { cat '${tableDir}'/"$look"; }`,
      'simulator_root_missing_looks=0; simulator_orphan_looks=0; simulator_suspicion_said=0; tracked_app=; tracked_parent=',
      ...steps,
    ]);
    assert.equal(result.stderr, '');
    const lines = result.stdout.trim().split('\n');
    return { verdicts: lines.filter((line) => line.startsWith('verdict: ')).map((line) => line.slice('verdict: '.length)), said: lines.filter((line) => line.startsWith('remote-run: ')) };
  }

  it('ONE app seen under its live launchd_sim, then on its own with that launchd_sim gone and launchd its parent, for three looks in a row: lost, naming both', () => {
    const { verdicts, said } = runLooks([
      { processes: [launchdSim(500), app(4242, 500)] },
      { processes: [app(4242, 1)] },
      { processes: [app(4242, 1)] },
      { processes: [app(4242, 1)] },
    ]);
    assert.deepEqual(verdicts, ['-', '-', '-', 'its launchd_sim (process 500) is gone and its app (process 4242) has run on alone for 3 looks']);
    assert.deepEqual(said, [], 'a tracked orphan is counted, not a suspicion');
  });

  it('a healthy app under its live launchd_sim beside a different orphan at every look (the reviewer\'s mixed tables): never lost, said once as a suspicion', () => {
    const { verdicts, said } = runLooks([
      { processes: [launchdSim(500), app(4242, 500), app(601, 1)] },
      { processes: [launchdSim(500), app(4242, 500), app(602, 1)] },
      { processes: [launchdSim(500), app(4242, 500), app(603, 1)] },
      { processes: [launchdSim(500), app(4242, 500), app(604, 1)] },
    ]);
    assert.deepEqual(verdicts, ['-', '-', '-', '-']);
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /runs with launchd as its parent \(process 601\), but it was not seen leaving a live simulator: the job is not stopped for it$/);
  });

  it('never lost: successive different orphans after the simulator went, an app that was never seen under its simulator, a pid reused by another process, an app taken over by another parent', () => {
    assert.deepEqual(runLooks([{ processes: [launchdSim(500), app(4242, 500)] }, { processes: [app(601, 1)] }, { processes: [app(602, 1)] }, { processes: [app(603, 1)] }, { processes: [app(604, 1)] }]).verdicts, ['-', '-', '-', '-', '-']);
    assert.deepEqual(runLooks([{ processes: [app(4242, 1)] }, { processes: [app(4242, 1)] }, { processes: [app(4242, 1)] }, { processes: [app(4242, 1)] }]).verdicts, ['-', '-', '-', '-']);
    const reused = { processes: [app(4242, 1, { second: 59 })] };
    assert.deepEqual(runLooks([{ processes: [launchdSim(500), app(4242, 500)] }, reused, reused, reused]).verdicts, ['-', '-', '-', '-']);
    const subreaper = { processes: [app(4242, 777)] };
    assert.deepEqual(runLooks([{ processes: [launchdSim(500), app(4242, 500)] }, subreaper, { processes: [app(4242, 1)] }, { processes: [app(4242, 1)] }, { processes: [app(4242, 1)] }]).verdicts, ['-', '-', '-', '-', '-']);
  });

  it('a job that shuts its own device down and boots it again: the old app ends, or the device is up again under a new launchd_sim — never lost', () => {
    const rebooted = [launchdSim(900, 50), app(4300, 900, { second: 55 })];
    assert.deepEqual(runLooks([{ processes: [launchdSim(500), app(4242, 500)] }, { processes: [app(4242, 1)] }, { processes: [app(4242, 1)] }, { processes: rebooted }, { processes: rebooted }]).verdicts, ['-', '-', '-', '-', '-']);
    // The old app still lingering while the device is up again under another launchd_sim: contradictory evidence, the count starts over.
    const lingering = [app(4242, 1), ...rebooted];
    assert.deepEqual(runLooks([{ processes: [launchdSim(500), app(4242, 500)] }, { processes: [app(4242, 1)] }, { processes: [app(4242, 1)] }, { processes: lingering }, { processes: lingering }]).verdicts, ['-', '-', '-', '-', '-']);
  });

  it('only the device\'s own apps count: not another device\'s orphan, nor a process that only names the device\'s folder', () => {
    const otherDevice = [launchdSim(500), app(4242, 500), app(601, 1, { udid: udidTwo })];
    const looks = runLooks([{ processes: otherDevice }, { processes: otherDevice }, { processes: otherDevice }, { processes: otherDevice }]);
    assert.deepEqual(looks.verdicts, ['-', '-', '-', '-']);
    assert.deepEqual(looks.said, []);
    const tail = [launchdSim(500), app(4242, 500), `77 1 ${startAt(9)} tail -F ${getDeviceFolder(udidOne)}/data/tmp/detox.last_launch_app_log.out`];
    assert.deepEqual(runLooks([{ processes: tail }, { processes: tail }, { processes: tail }, { processes: tail }]).said, []);
  });

  it('the runtime it booted from gone for two looks in a row: lost; gone for one look only, or never known: not', () => {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    assert.deepEqual(runLooks([{ processes: [] }, { processes: [], isRootThere: false }, { processes: [], isRootThere: false }]).verdicts, ['-', '-', `the iOS runtime it was booted from is no longer mounted (${runtimeRoot})`]);
    assert.deepEqual(runLooks([{ processes: [], isRootThere: false }, { processes: [] }, { processes: [], isRootThere: false }, { processes: [] }]).verdicts, ['-', '-', '-', '-']);
    assert.deepEqual(runLooks([{ processes: [], isRootThere: false }, { processes: [], isRootThere: false }, { processes: [], isRootThere: false }], false).verdicts, ['-', '-', '-']);
  });
});

describe('which processes are a device\'s apps', () => {
  it('a program in an existing app container of that device under this account\'s own device set; not a mirrored tree elsewhere, a container that does not exist, another device, or the folder only named in the arguments', () => {
    const program = makeAppProgram(udidOne);
    const mirrored = path.join(root, 'mirror', 'Library', 'Developer', 'CoreSimulator', 'Devices', udidOne, 'data', 'Containers', 'Bundle', 'Application', appContainer);
    fs.mkdirSync(mirrored, { recursive: true });
    const table = [
      `11 500 Wed Dec 16 01:00:01 2026 ${program} -AppleLanguages (en)`,
      `12 500 Wed Dec 16 01:00:02 2026 ${mirrored}/ExampleApp.app/ExampleApp`,
      `13 500 Wed Dec 16 01:00:03 2026 ${getDeviceFolder(udidOne)}/data/Containers/Bundle/Application/FFFFFFFF-0000-0000-0000-000000000000/Gone.app/Gone`,
      `14 500 Wed Dec 16 01:00:04 2026 ${makeAppProgram(udidTwo)}`,
      `15 1 Wed Dec 16 01:00:05 2026 tail -F ${program}`,
      `16 500 Wed Dec 16 01:00:06 2026 ${getDeviceFolder(udidOne)}/data/Containers/Bundle/Application/../../../../../../x`,
    ];
    const tableFile = path.join(root, 'table');
    fs.writeFileSync(tableFile, `${table.join('\n')}\n`);
    const result = runSourced([`filter_device_apps '${udidOne}' < '${tableFile}'`]);
    assert.equal(result.stdout, '11 500 Wed Dec 16 01:00:01 2026\n', result.stderr);
  });

  it('a pid is only taken for the same process while it has the start it was seen with', () => {
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    try {
      const pid = child.pid ?? 0;
      const start = spawnSync('ps', ['-o', 'lstart=', '-p', `${pid}`], { encoding: 'utf8' }).stdout.trim().split(/\s+/).join(' ');
      assert.equal(runSourced([`select_live_processes '${pid} ${start}'`]).stdout, `${pid}\n`);
      assert.equal(runSourced([`select_live_processes '${pid} Thu Jan  1 00:00:00 1970'`]).stdout, '', 'the same pid with another start is another process');
      assert.equal(runSourced(["select_live_processes ''"]).stdout, '');
    } finally {
      child.kill('SIGKILL');
    }
  });
});

/**
 * The devices of the stand-in apps. Never the stand-in Simulator's own UDIDs (`…0001`, `…0002`): every test file's stand-in hands those out, and a job of a file that runs beside this one ends the apps of «its» device —
 * the stand-ins of this file, if they carried its UDID. A real Mac's UDIDs are unique; these are made so.
 */
const createUdid = (): string => randomUUID().toUpperCase();

/** Real processes whose program path is an app of a simulator device (`argv0`), so `ps` shows them as a Mac shows a simulator's app. */
const startedProcesses: ChildProcess[] = [];

/** Start a stand-in app; one deaf to TERM says it is ready (its handler in place) by writing a file, and is waited for. */
async function startAppProcess(program: string, isDeafToTerm = false): Promise<number> {
  const readyFile = path.join(root, `ready-${randomUUID()}`);
  const child = isDeafToTerm
    ? spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); require("fs").writeFileSync(process.argv[1], "ready"); setInterval(() => {}, 1000);', readyFile], { argv0: program, stdio: 'ignore' })
    : spawn('sleep', ['300'], { argv0: program, stdio: 'ignore' });
  startedProcesses.push(child);
  if (child.pid === undefined) throw new Error('the stand-in app did not start');
  const pid = child.pid;
  await waitUntil('the stand-in app to be ready and listed', () => (!isDeafToTerm || fs.existsSync(readyFile)) && readProcessCommand(pid).startsWith(program));
  return pid;
}

const readProcessCommand = (pid: number): string => spawnSync('ps', ['-ww', '-o', 'args=', '-p', `${pid}`], { encoding: 'utf8' }).stdout.trim();

function stopStartedProcesses(): void {
  for (const child of startedProcesses.splice(0)) child.kill('SIGKILL');
}

describe('the apps a dead simulator leaves behind', () => {
  it('are ended — TERM, and KILL for one deaf to it — by the device\'s own folder in their program path; another device\'s app, a mirrored tree, a container that does not exist and a process that only names the folder stay', async () => {
    const ownUdid = createUdid();
    const strangerUdid = createUdid();
    try {
      const plain = await startAppProcess(makeAppProgram(ownUdid));
      const deaf = await startAppProcess(makeAppProgram(ownUdid, 'Example Widget'), true);
      const otherDevice = await startAppProcess(makeAppProgram(strangerUdid));
      const mirroredFolder = path.join(root, 'mirror', 'Library', 'Developer', 'CoreSimulator', 'Devices', ownUdid, 'data', 'Containers', 'Bundle', 'Application', appContainer);
      fs.mkdirSync(mirroredFolder, { recursive: true });
      const mirrored = await startAppProcess(`${mirroredFolder}/ExampleApp.app/ExampleApp`);
      const noContainer = await startAppProcess(`${getDeviceFolder(ownUdid)}/data/Containers/Bundle/Application/FFFFFFFF-0000-0000-0000-000000000000/Gone.app/Gone`);
      const logFile = path.join(getDeviceFolder(ownUdid), 'data', 'tmp', 'log');
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, '');
      const namesFolder = spawn('tail', ['-f', logFile], { stdio: 'ignore' });
      startedProcesses.push(namesFolder);
      await waitUntil('the tail to show with the folder in its arguments', () => readProcessCommand(namesFolder.pid ?? 0).includes(logFile));
      const result = runSourced([`end_device_leftover_processes '${ownUdid}'`]);
      assert.match(result.stdout, new RegExp(`remote-run: ending what the simulator ${ownUdid} left running: process (${plain} ${deaf}|${deaf} ${plain})\\n`), result.stderr);
      assert.match(result.stdout, new RegExp(`remote-run: process ${deaf} of the simulator ${ownUdid} did not end on TERM: killed\\n`));
      await waitUntil('the device\'s apps to be gone', () => !checkIsProcessAlive(plain) && !checkIsProcessAlive(deaf), 10_000);
      for (const [pid, what] of [[otherDevice, 'another device\'s app'], [mirrored, 'a mirrored tree outside the account\'s device set'], [noContainer, 'a container that does not exist'], [namesFolder.pid ?? 0, 'a process that only names the folder']] as const) {
        assert.ok(checkIsProcessAlive(pid), `${what} is never touched`);
      }
      assert.equal(runSourced([`end_device_leftover_processes '${ownUdid}'`]).stdout, '', 'nothing left: nothing said');
      assert.equal(runSourced(['end_device_leftover_processes not-a-udid']).stdout, '');
    } finally {
      stopStartedProcesses();
    }
  });

  it('the KILL goes only to the processes that got the TERM: an app that started during the grace is not killed without one', async () => {
    const ownUdid = createUdid();
    const lateFile = path.join(root, 'late.pid');
    try {
      const deaf = await startAppProcess(makeAppProgram(ownUdid), true);
      const lateProgram = makeAppProgram(ownUdid, 'Late');
      // The first nap of the grace starts a new app of the device, deaf to TERM too.
      const result = runSourced([
        `nap() { if [ ! -s '${lateFile}' ]; then ( trap '' TERM; exec -a '${lateProgram}' sleep 300 ) & echo $! > '${lateFile}'; fi; command sleep "$1"; }`,
        `end_device_leftover_processes '${ownUdid}'`,
      ]);
      const late = Number(fs.readFileSync(lateFile, 'utf8').trim());
      assert.match(result.stdout, new RegExp(`remote-run: process ${deaf} of the simulator ${ownUdid} did not end on TERM: killed\\n`), result.stdout);
      await waitUntil('the TERM recipient to be gone', () => !checkIsProcessAlive(deaf), 10_000);
      assert.ok(checkIsProcessAlive(late), 'the late app was not killed');
      process.kill(late, 'SIGKILL');
    } finally {
      stopStartedProcesses();
    }
  });

  it('a job: the app left before it is ended before the device boots, the one its command leaves is ended after the shutdown — the job passes, another device\'s app stays', { skip: rsyncSkip }, async () => {
    const ownUdid = createUdid();
    const strangerUdid = createUdid();
    // The copy's device is one of this file's own (see createUdid), recorded as an earlier job would have left it.
    addFakeDevice(sims, ownUdid, `charness-${slugA}`);
    fs.mkdirSync(path.join(state.workDir, 'p', slugA), { recursive: true });
    fs.writeFileSync(path.join(state.workDir, 'p', slugA, 'ios-simulator'), `${ownUdid}\n`);
    try {
      const before = await startAppProcess(makeAppProgram(ownUdid));
      const otherDevice = await startAppProcess(makeAppProgram(strangerUdid));
      const pidFile = path.join(root, 'left.pid');
      makeAppProgram(ownUdid, 'Left', 'A');
      const appInCommand = '$HOME/Library/Developer/CoreSimulator/Devices/$REMOTE_RUN_IOS_SIMULATOR_UDID/data/Containers/Bundle/Application/A/Left.app/Left';
      const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa', { command: `( exec -a "${appInCommand}" sleep 300 ) & echo $! > '${pidFile}'` }), sims.environment);
      assert.equal(outcome.exit, '0', outcome.log);
      const left = Number(fs.readFileSync(pidFile, 'utf8').trim());
      await waitUntil('both of the device\'s apps to be gone', () => !checkIsProcessAlive(before) && !checkIsProcessAlive(left), 10_000);
      assert.ok(checkIsProcessAlive(otherDevice));
      const endings = outcome.log.match(new RegExp(`remote-run: ending what the simulator ${ownUdid} left running: process \\d+`, 'g')) ?? [];
      assert.deepEqual(endings, [`remote-run: ending what the simulator ${ownUdid} left running: process ${before}`, `remote-run: ending what the simulator ${ownUdid} left running: process ${left}`], outcome.log);
      assert.ok(outcome.log.indexOf(`process ${before}`) < outcome.log.indexOf(`simulator charness-${slugA} (${ownUdid}) is booted`), 'ended before the boot');
      assert.ok(outcome.log.indexOf(`shut the simulator ${ownUdid} down`) < outcome.log.indexOf(`process ${left}`), 'ended after the shutdown');
      assert.equal(readFakeDevices(sims)[ownUdid].state, 'Shutdown');
    } finally {
      stopStartedProcesses();
    }
  });
});

describe('the watch over a healthy job', { skip: rsyncSkip }, () => {
  it('is never stopped by the watch (its runtime stays, two looks pass, the command\'s own code stands), and the watch is gone before the device is shut down', async () => {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    fs.mkdirSync(runtimeRoot);
    const shutdownStarted = path.join(root, 'shutdown-started');
    const spec = iosJob(slugA, 'box1-aaaaaa', { command: 'sleep 22; exit 4' });
    const child = startJob(state.workDir, spec, { ...sims.environment, FAKE_SIM_ROOT: runtimeRoot, FAKE_SHUTDOWN_STARTED_FILE: shutdownStarted, FAKE_SHUTDOWN_SLEEP: '2' });
    try {
      await waitUntil('the shutdown to start', () => fs.existsSync(shutdownStarted), 60_000);
      const jobDir = path.join(state.workDir, 'p', slugA, 'jobs', spec.jobId);
      const watchPid = Number(fs.readFileSync(path.join(jobDir, 'simulator-watch.pid'), 'utf8').trim());
      assert.ok(watchPid > 1);
      assert.equal(checkIsProcessAlive(watchPid), false, 'the watch was stopped and reaped before the shutdown step');
      assert.equal(await waitForJobExit(state.workDir, spec, 30_000), '4');
      const log = fs.readFileSync(path.join(jobDir, 'log'), 'utf8');
      assert.ok(!log.includes('was lost'), log);
      assert.equal(fs.existsSync(path.join(jobDir, 'simulator-lost')), false);
      assert.equal(readFakeDevices(sims)[udidOne].state, 'Shutdown');
    } finally {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
  });
});

describe('stopping the watch', () => {
  /** A stand-in watch started from the sourced script, then `stop_simulator_watch`; returns how long the stop took and whether the stand-in finished its own way. */
  function runStop(watchBody: string): { elapsedMs: number; isFinished: boolean; isGone: boolean } {
    const jobDir = path.join(root, `job-${randomUUID()}`);
    fs.mkdirSync(jobDir, { recursive: true });
    const startedAt = Date.now();
    const result = runSourced([
      `jd='${jobDir}'; simulator_watch_stop_sec=2`,
      `( trap '' TERM INT HUP; ${watchBody} ) &`,
      'simulator_watch_pid=$!; pid=$simulator_watch_pid',
      'stop_simulator_watch',
      'echo "left=$(ps -o stat= -p "$pid" | tr -d " ")"',
    ]);
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.stderr, '', 'a watch it had to KILL is reaped without a report in the job\'s log');
    return { elapsedMs, isFinished: fs.existsSync(path.join(jobDir, 'finished')), isGone: /^left=$/m.test(result.stdout) };
  }

  it('a watch that takes a moment to see the stop finishes its own way, and is reaped before the stop returns', () => {
    const stop = runStop('while [ ! -f "$jd/simulator-watch.stop" ]; do sleep 0.1; done; sleep 0.8; : > "$jd/finished"');
    assert.ok(stop.isFinished, 'it was given its time, not killed');
    assert.ok(stop.isGone, 'not left as a zombie');
  });

  it('a watch that ignores the stop is killed after the bound and reaped: the stop never hangs on it', () => {
    const stop = runStop('while :; do sleep 0.2; done; : > "$jd/finished"');
    assert.equal(stop.isFinished, false);
    assert.ok(stop.isGone);
    assert.ok(stop.elapsedMs < 15_000, `bounded (${stop.elapsedMs} ms)`);
  });
});

describe('ending a job whose simulator was lost', () => {
  /** `end_job_for_lost_simulator` with the signals stubbed into a call log; the job stays in phase `running` (nothing ends it), the graces are 1 s. */
  function runEnd(options: { isAgentPath: boolean; isStopAsked?: boolean }): { calls: string[]; jobDir: string; stdout: string } {
    const jobDir = path.join(root, `job-${randomUUID()}`);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, 'phase'), 'running\n');
    if (options.isStopAsked === true) fs.writeFileSync(path.join(jobDir, 'simulator-watch.stop'), '');
    const calls = path.join(jobDir, 'calls');
    const result = runSourced([
      `jd='${jobDir}'; kill_grace_sec=1; simulator_shutdown_slack_sec=0; simulator_lost_reason='the iOS runtime it was booted from is no longer mounted (/x)'`,
      `gui_step_uses_agent() { return ${options.isAgentPath ? 0 : 1}; }`,
      `signal_job_group() { echo "TERM $1" >> '${calls}'; }`,
      `list_job_command_processes() { echo "LIST $1 $2" >> '${calls}'; }`,
      `hard_kill_job() { echo HARD >> '${calls}'; }`,
      `end_job_for_lost_simulator '${udidOne}' 4100 4200`,
    ]);
    return { calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [], jobDir, stdout: result.stdout };
  }

  it('the login-session path: TERM, then the agent ends its step itself — never a KILL of the command, never a hard kill', () => {
    const { calls, jobDir, stdout } = runEnd({ isAgentPath: true });
    assert.deepEqual(calls, ['TERM TERM']);
    assert.equal(fs.readFileSync(path.join(jobDir, 'failed-step'), 'utf8'), 'simulator\n');
    assert.match(stdout, /That is consistent with Xcode's known issue 191574717/);
  });

  it('the daemon path: TERM, then the command\'s own processes, and only a job script still stuck after another grace is hard-killed', () => {
    assert.deepEqual(runEnd({ isAgentPath: false }).calls, ['TERM TERM', 'LIST 4100 4200', 'HARD']);
  });

  it('a watch told to stop (the job is finishing) does nothing: no reason written, no signal', () => {
    const { calls, jobDir } = runEnd({ isAgentPath: false, isStopAsked: true });
    assert.deepEqual(calls, []);
    assert.equal(fs.existsSync(path.join(jobDir, 'simulator-lost')), false);
  });

  it('the command\'s processes are the step and what it started — not the job script, its watchdog, nor the watch', async () => {
    const pidsDir = path.join(root, `pids-${randomUUID()}`);
    fs.mkdirSync(pidsDir);
    const job = spawn('bash', ['-c', `( sleep 300 ) & echo $! > watch; ( sleep 300 ) & echo $! > watchdog; ( sleep 300 & echo $! > step-child; wait ) & echo $! > step.pid; wait`], { cwd: pidsDir, detached: true, stdio: 'ignore' });
    try {
      await waitUntil('the stand-in job to write its pids', () => ['watch', 'watchdog', 'step-child', 'step.pid'].every((name) => fs.existsSync(path.join(pidsDir, name)) && fs.readFileSync(path.join(pidsDir, name), 'utf8').trim() !== ''));
      const read = (name: string): string => fs.readFileSync(path.join(pidsDir, name), 'utf8').trim();
      const result = runSourced([`jd='${pidsDir}'`, `list_job_command_processes ${job.pid ?? 0} ${read('watch')} | sort -n`]);
      assert.deepEqual(result.stdout.trim().split('\n'), [read('step.pid'), read('step-child')].sort((left, right) => Number(left) - Number(right)), result.stderr);
    } finally {
      if (job.pid !== undefined) process.kill(-job.pid, 'SIGKILL');
    }
  });
});

describe('the wallpaper extensions of a booted device', { skip: rsyncSkip }, () => {
  it('are turned off after `bootstatus`; a refusal never costs the job its device or its run, and says what it was', () => {
    const refused = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), { ...sims.environment, FAKE_SPAWN_FAIL: 'launchctl' });
    assert.equal(refused.exit, '0', refused.log);
    assert.equal(fs.readFileSync(path.join(root, 'seen'), 'utf8').trim(), `UDID=${udidOne}`);
    assert.ok(refused.log.includes("remote-run: could not turn the simulator's wallpaper extensions (PosterBoard) off (launchctl: Operation not permitted): the job goes on with them"), refused.log);
    assert.ok(!readFakeCalls(sims).some((call) => call.includes('launchctl bootout')), 'no bootout after a refused disable');

    const notRunning = runJob(state.workDir, iosJob(slugA, 'box1-bbbbbb'), { ...sims.environment, FAKE_SPAWN_FAIL: 'bootout' });
    assert.equal(notRunning.exit, '0', notRunning.log);
    assert.ok(notRunning.log.includes("remote-run: turned the simulator's wallpaper extensions (PosterBoard) off for its next boots; stopping them in this one said: launchctl: Operation not permitted"), notRunning.log);

    const done = runJob(state.workDir, iosJob(slugA, 'box1-cccccc'), sims.environment);
    assert.ok(done.log.includes("remote-run: turned the simulator's wallpaper extensions (PosterBoard) off\n"), done.log);
    const calls = readFakeCalls(sims);
    assert.ok(calls.lastIndexOf(`simctl bootstatus ${udidOne}`) < calls.lastIndexOf(`simctl spawn ${udidOne} launchctl disable user/foreground/com.apple.PosterBoard`), 'after the boot finished');
  });
});

describe('the runtime root of a booted device', { skip: rsyncSkip }, () => {
  it('the runtime root the device runs from is written down for the watch, and a device that cannot tell it leaves no file and a line', () => {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    fs.mkdirSync(runtimeRoot);
    const told = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), { ...sims.environment, FAKE_SIM_ROOT: runtimeRoot });
    assert.equal(told.exit, '0', told.log);
    assert.equal(fs.readFileSync(path.join(told.projectDir, 'ios-simulator-root'), 'utf8'), `${runtimeRoot}\n`);
    const untold = runJob(state.workDir, iosJob(slugA, 'box1-bbbbbb'), sims.environment);
    assert.equal(fs.existsSync(path.join(untold.projectDir, 'ios-simulator-root')), false);
    assert.ok(untold.log.includes('remote-run: the runtime the simulator runs from could not be told'), untold.log);
  });
});
