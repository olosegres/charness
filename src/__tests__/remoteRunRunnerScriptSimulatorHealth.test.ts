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
import { addFakeDevice, getRunEnvironment, readFakeCalls, readFakeDevices, runJob, waitUntil } from './remoteRunRunnerJobKit';
import { scriptPath } from './remoteRunRunnerScriptKit';
import { iosJob, root, rsyncSkip, sims, slugA, state, udidOne, udidTwo, useSimulatorHarness } from './remoteRunRunnerScriptSimulatorKit';

useSimulatorHarness();

const jobRuntime = 'com.apple.CoreSimulator.SimRuntime.iOS-27-1';
const otherRuntime = 'com.apple.CoreSimulator.SimRuntime.iOS-27-0';
const longAgoSec = 5000;
const lateStartSec = 120;
const stableSec = 600;
const programTimeoutMs = 60_000;

/** The folder of a Simulator device as a real Mac has it, and the program of an app installed on it. */
const getDeviceFolder = (udid: string): string => `/Users/runner/Library/Developer/CoreSimulator/Devices/${udid}`;
const getAppProgram = (udid: string, appName = 'ExampleApp'): string => `${getDeviceFolder(udid)}/data/Containers/Bundle/Application/0A1B2C3D-0000-0000-0000-000000000000/${appName}.app/${appName}`;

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
  /**
   * Run `look_at_job_simulator` once per entry of `looks`, each with its own process table (`pid ppid args` lines) and with the runtime root there or not; returns what each look said: `-` when the simulator is not
   * lost, else the reason.
   */
  function runLooks(looks: Array<{ processes: string[]; isRootThere?: boolean }>, hasRoot = true): string[] {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    const tableDir = path.join(root, 'ps');
    fs.mkdirSync(tableDir, { recursive: true });
    const steps = looks.map((look, index) => {
      fs.writeFileSync(path.join(tableDir, `${index}`), look.processes.map((line) => `${line}\n`).join(''));
      return [
        look.isRootThere === false ? `rm -rf '${runtimeRoot}'` : `mkdir -p '${runtimeRoot}'`,
        `look=${index}`,
        `if look_at_job_simulator '${udidOne}' '${hasRoot ? runtimeRoot : ''}'; then echo "$simulator_lost_reason"; else echo -; fi`,
      ].join('\n');
    });
    const result = runSourced([
      `list_user_processes() { cat '${tableDir}'/"$look"; }`,
      'simulator_root_missing_looks=0; simulator_orphan_looks=0; simulator_app_parented=0',
      ...steps,
    ]);
    assert.equal(result.stderr, '');
    return result.stdout.trim().split('\n');
  }

  const app = (ppid: number, udid = udidOne): string => `4242 ${ppid} ${getAppProgram(udid)}`;

  it('an app that ran under its simulator and then on its own (launchd its parent) for three looks in a row: lost, naming the app', () => {
    assert.deepEqual(runLooks([{ processes: [app(500)] }, { processes: [app(1)] }, { processes: [app(1)] }, { processes: [app(1)] }]), [
      '-',
      '-',
      '-',
      'it stopped and left its app running on its own (process 4242, now a child of launchd)',
    ]);
  });

  it('never lost: a job that shuts its own device down (its app ends with it), an orphan of another device, a process that only names the device\'s folder, or apps that were never seen under their simulator', () => {
    assert.deepEqual(runLooks([{ processes: [app(500)] }, { processes: [app(1)] }, { processes: [app(1)] }, { processes: [] }, { processes: [] }]), ['-', '-', '-', '-', '-']);
    const otherDevice = [app(500), app(1, udidTwo)];
    assert.deepEqual(runLooks([{ processes: otherDevice }, { processes: otherDevice }, { processes: otherDevice }, { processes: otherDevice }]), ['-', '-', '-', '-']);
    const tail = [app(500), `77 1 tail -F ${getDeviceFolder(udidOne)}/data/tmp/detox.last_launch_app_log.out`];
    assert.deepEqual(runLooks([{ processes: tail }, { processes: tail }, { processes: tail }, { processes: tail }]), ['-', '-', '-', '-']);
    // A Mac where a simulator's apps read as launchd's children all along: the sign would fire on every healthy job, so it is never armed.
    assert.deepEqual(runLooks([{ processes: [app(1)] }, { processes: [app(1)] }, { processes: [app(1)] }, { processes: [app(1)] }]), ['-', '-', '-', '-']);
  });

  it('the runtime it booted from gone for two looks in a row: lost; gone for one look only, or never known: not', () => {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    assert.deepEqual(runLooks([{ processes: [] }, { processes: [], isRootThere: false }, { processes: [], isRootThere: false }]), ['-', '-', `the iOS runtime it was booted from is no longer mounted (${runtimeRoot})`]);
    assert.deepEqual(runLooks([{ processes: [], isRootThere: false }, { processes: [] }, { processes: [], isRootThere: false }, { processes: [] }]), ['-', '-', '-', '-']);
    assert.deepEqual(runLooks([{ processes: [], isRootThere: false }, { processes: [], isRootThere: false }, { processes: [], isRootThere: false }], false), ['-', '-', '-']);
  });
});

/**
 * The devices of the stand-in apps. Never the stand-in Simulator's own UDIDs (`…0001`, `…0002`): every test file's stand-in hands those out, and a job of a file that runs beside this one ends the apps of «its» device —
 * the stand-ins of this file, if they carried its UDID. A real Mac's UDIDs are unique; these are made so.
 */
const createUdid = (): string => randomUUID().toUpperCase();

/** Real processes whose program path is an app of a simulator device (`argv0`), so `ps` shows them as a Mac shows a simulator's app. */
const startedProcesses: ChildProcess[] = [];

function startAppProcess(program: string, isDeafToTerm = false): number {
  const child = isDeafToTerm
    ? spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { argv0: program, stdio: 'ignore' })
    : spawn('sleep', ['300'], { argv0: program, stdio: 'ignore' });
  startedProcesses.push(child);
  if (child.pid === undefined) throw new Error('the stand-in app did not start');
  return child.pid;
}

function checkIsAlive(pid: number): boolean {
  const status = spawnSync('ps', ['-o', 'stat=', '-p', `${pid}`], { encoding: 'utf8' }).stdout.trim();
  return status !== '' && !status.startsWith('Z');
}

function stopStartedProcesses(): void {
  for (const child of startedProcesses.splice(0)) child.kill('SIGKILL');
}

describe('the apps a dead simulator leaves behind', () => {
  it('are ended — TERM, and KILL for one deaf to it — by the device\'s own folder in their program path; another device\'s app and a process that only names the folder stay', async () => {
    const ownUdid = createUdid();
    const strangerUdid = createUdid();
    try {
      const plain = startAppProcess(getAppProgram(ownUdid));
      const deaf = startAppProcess(getAppProgram(ownUdid, 'Example Widget'), true);
      const otherDevice = startAppProcess(getAppProgram(strangerUdid));
      const namesFolder = spawn('bash', ['-c', 'sleep 300', 'tail', `${getDeviceFolder(ownUdid)}/data/tmp/log`], { stdio: 'ignore' });
      startedProcesses.push(namesFolder);
      await waitUntil('the stand-ins to show in ps', () => [plain, deaf, otherDevice].every(checkIsAlive));
      const result = runSourced([`end_device_leftover_processes '${ownUdid}'`]);
      assert.match(result.stdout, new RegExp(`remote-run: ending what the simulator ${ownUdid} left running: process (${plain} ${deaf}|${deaf} ${plain})\\n`), result.stderr);
      assert.match(result.stdout, new RegExp(`remote-run: process ${deaf} of the simulator ${ownUdid} did not end on TERM: killed\\n`));
      await waitUntil('the device\'s apps to be gone', () => !checkIsAlive(plain) && !checkIsAlive(deaf), 10_000);
      assert.ok(checkIsAlive(otherDevice), 'another device\'s app is never touched');
      assert.ok(namesFolder.pid !== undefined && checkIsAlive(namesFolder.pid), 'a process that only names the folder is not the device\'s app');
      assert.equal(runSourced([`end_device_leftover_processes '${ownUdid}'`]).stdout, '', 'nothing left: nothing said');
      assert.equal(runSourced(['end_device_leftover_processes not-a-udid']).stdout, '');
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
      const before = startAppProcess(getAppProgram(ownUdid));
      const otherDevice = startAppProcess(getAppProgram(strangerUdid));
      const pidFile = path.join(root, 'left.pid');
      const appInCommand = `/Users/runner/Library/Developer/CoreSimulator/Devices/$REMOTE_RUN_IOS_SIMULATOR_UDID/data/Containers/Bundle/Application/A/Left.app/Left`;
      const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa', { command: `( exec -a "${appInCommand}" sleep 300 ) & echo $! > '${pidFile}'` }), sims.environment);
      assert.equal(outcome.exit, '0', outcome.log);
      const left = Number(fs.readFileSync(pidFile, 'utf8').trim());
      await waitUntil('both of the device\'s apps to be gone', () => !checkIsAlive(before) && !checkIsAlive(left), 10_000);
      assert.ok(checkIsAlive(otherDevice));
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
  it('a healthy job is never stopped by the watch: its runtime stays, two looks pass, the command\'s own code stands', () => {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    fs.mkdirSync(runtimeRoot);
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa', { command: 'sleep 22; exit 4' }), { ...sims.environment, FAKE_SIM_ROOT: runtimeRoot });
    assert.equal(outcome.exit, '4', outcome.log);
    assert.ok(!outcome.log.includes('was lost'), outcome.log);
    assert.equal(fs.existsSync(path.join(outcome.jobDir, 'simulator-lost')), false);
    assert.equal(readFakeDevices(sims)[udidOne].state, 'Shutdown');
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
