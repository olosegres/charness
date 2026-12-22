/**
 * @description `runner-scripts/runner.sh` against Xcode 27's runtime remount (Apple's known issue 191574717) — the boot of a job's device. The step waits for the runtime the job's device runs on (the copy's own device's
 * runtime, or the check's pick for a new one) to be usable and, after the Mac started, to stay on the same mounts for 10 minutes of looks no more than a minute apart: a look that finds it unusable, or a long gap,
 * starts the count again; a wait that began right after the start keeps asking after that window; streaks are kept per start and runtime; the wait keeps to its own deadline, every query and sleep cut to what is left.
 * `probe` puts the hold first, short, only on a runner whose jobs take that step. The wallpaper extensions are turned off after the boot of an iOS 27+ device only, and a failure there never fails the job; the runtime root
 * is written down for the watch. Driven by a clock the test sets (`date +%s`) and a faked start time (`read_system_boot_epoch`).
 *
 * The Simulator is a stand-in (`remoteRunRunnerJobKit.ts`). What only a real Mac can show — the JSON `simctl runtime list -j` and `simctl list devices -j` really print, `simctl getenv <udid> SIMULATOR_ROOT`, `launchctl`
 * inside a simulator — is measured by hand on the Mac (`src/remoteRun/README.md` § A simulator's health).
 *
 * rsync is needed for the jobs (the apply step): a local run without it SKIPS those cases with the reason, CI installs it and fails without.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { addFakeDevice, deviceTypeId, readFakeCalls, runJob, runtimeId as checkRuntime } from './remoteRunRunnerJobKit';
import {
  buildRuntimeJson,
  iosJob,
  jobRuntime,
  lateStartSec,
  longAgoSec,
  nowSec,
  otherRuntime,
  root,
  rsyncSkip,
  runSourced,
  sims,
  slugA,
  stableSec,
  state,
  udidOne,
  useSimulatorHarness,
  writeRuntimeJson,
  type RuntimeEntry,
} from './remoteRunRunnerScriptSimulatorKit';

useSimulatorHarness();

interface Look {
  /** Seconds after the system started. */
  at: number;
  /** The runtimes `simctl runtime list -j` shows at that look; null: simctl cannot list them. */
  runtimes: RuntimeEntry[] | null;
  /** A wait that began in the window keeps asking for stability (the check's second argument). */
  isStabilityKept?: boolean;
  /** How long the look's queries take: the clock reads this much later after its first reading. */
  queriesTakeSec?: number;
}

/** Run `check_ios_runtimes_settled` once per look, on a clock the test drives; returns `<code> <reason>` per look. The first look of a work dir must leave nothing on stderr. */
function runLooksOfRuntimes(bootSec: number, looks: Look[], extraLines: string[] = []): string[] {
  const steps = looks.map((look, index) => {
    const file = path.join(root, `runtimes-${randomUUID()}-${index}.json`);
    if (look.runtimes !== null) fs.writeFileSync(file, buildRuntimeJson(look.runtimes));
    const clock = `export FAKE_CLOCK_MARK='${path.join(root, `clock-${index}`)}' FAKE_QUERY_SEC='${look.queriesTakeSec ?? ''}'`;
    return `${clock}; export FAKE_RUNTIME_JSON='${file}'; FAKE_NOW=${bootSec + look.at}; check_ios_runtimes_settled "$work" ${look.isStabilityKept === true ? 1 : 0}; code=$?; echo "$code\${runtime_settle_reason:+ $runtime_settle_reason}"`;
  });
  const result = runSourced([...extraLines, ...steps], {}, bootSec);
  assert.equal(result.stderr, '', 'no shell error, not even at the first look of a work dir');
  return result.stdout.trim().split('\n');
}

const getRecordFile = (runtime = jobRuntime): string => path.join(state.workDir, 'ios-runtimes', `${runtime}.seen`);
const readRecord = (runtime = jobRuntime): string[] => fs.readFileSync(getRecordFile(runtime), 'utf8').trim().split(' ');
/** The look at `at` of a sequence that sees the same mounts every 15 s from `from` to `to` (seconds after the start). */
const lookEvery15s = (from: number, to: number, runtimes: RuntimeEntry[], isStabilityKept?: (at: number) => boolean): Look[] => {
  const looks: Look[] = [];
  for (let at = from; at <= to; at += 15) looks.push({ at, runtimes, isStabilityKept: isStabilityKept?.(at) ?? false });
  return looks;
};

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
  const ready: RuntimeEntry[] = [{ id: jobRuntime, state: 'Ready', mountPath: readyMount }];
  const boot = 1_800_000_000;

  it('a Mac that started long ago: a Ready, mounted runtime lets the job go at once, and nothing is recorded', () => {
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: ready }]), ['0']);
    assert.equal(fs.existsSync(getRecordFile()), false);
  });

  it('right after a start: the first look waits and records the streak; looks every 15 s on the same mounts let the job go after 10 minutes, not before', () => {
    const verdicts = runLooksOfRuntimes(boot, lookEvery15s(120, 720, ready));
    assert.equal(verdicts[0], '1 runtime iOS-27-1 mounted 0 s ago, needs 10 min stable');
    assert.equal(verdicts.at(-2), '1 runtime iOS-27-1 mounted 585 s ago, needs 10 min stable', 'at 705 s');
    assert.equal(verdicts.at(-1), '0', 'at 720 s: 600 s of looks on the same mounts');
    assert.deepEqual(readRecord().slice(0, 3), [`${boot}`, `${boot + 120}`, `${boot + 720}`], '<boot> <since> <last>');
  });

  it('a look that found the runtime unusable breaks the streak: Ready from 2 min, Unusable at 11, Ready again 15 s later — the gate opens 10 minutes after that, not at once', () => {
    // Looks 15 s apart throughout, so only the unusable look — not a gap between looks — can break the streak.
    const verdicts = runLooksOfRuntimes(boot, [
      ...lookEvery15s(120, 645, ready),
      { at: 660, runtimes: [{ id: jobRuntime, state: 'Unusable', mountPath: readyMount }] },
      ...lookEvery15s(675, 1290, ready, () => true),
    ]);
    const at = (seconds: number): string => verdicts[seconds <= 645 ? (seconds - 120) / 15 : seconds === 660 ? 36 : 37 + (seconds - 675) / 15];
    assert.equal(at(660), '1 runtime iOS-27-1 not ready (Unusable)');
    assert.equal(at(675), '1 runtime iOS-27-1 mounted 0 s ago, needs 10 min stable', 'counted from this look, not from 2 min');
    assert.equal(at(1260), '1 runtime iOS-27-1 mounted 585 s ago, needs 10 min stable', 'still held after the window closed: the wait began in it');
    assert.equal(at(1275), '0');
  });

  it('a wait that began in the window keeps asking for stability after it closes; a fresh look after the window asks only for a usable runtime', () => {
    const remounted: RuntimeEntry[] = [{ id: jobRuntime, state: 'Ready', mountPath: `${readyMount}_GkIv90` }];
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: 1185, runtimes: ready }, { at: 1199, runtimes: remounted }, { at: 1214, runtimes: remounted, isStabilityKept: true }]), [
      '1 runtime iOS-27-1 mounted 0 s ago, needs 10 min stable',
      '1 runtime iOS-27-1 mounted 0 s ago, needs 10 min stable',
      '1 runtime iOS-27-1 mounted 15 s ago, needs 10 min stable',
    ]);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: 1214, runtimes: remounted }]), ['0']);
  });

  it('looks whose queries take their whole budgets (2 × 30 s, then the 15 s sleep: 75 s from start to start) still make one streak — the gap is the time nobody looked, from the end of one look to the start of the next', () => {
    const looks: Look[] = [];
    for (let at = 120; at <= 720; at += 75) looks.push({ at, runtimes: ready, queriesTakeSec: 60 });
    const verdicts = runLooksOfRuntimes(boot, looks);
    assert.equal(verdicts[0], '1 runtime iOS-27-1 mounted 60 s ago, needs 10 min stable');
    assert.equal(verdicts[1], '1 runtime iOS-27-1 mounted 135 s ago, needs 10 min stable', 'the streak goes on: not «0 s ago»');
    assert.equal(verdicts.at(-2), '1 runtime iOS-27-1 mounted 585 s ago, needs 10 min stable', 'the look at 645 s ended at 705 s');
    assert.equal(verdicts.at(-1), '0', 'the look at 720 s ended at 780 s: 660 s of looks on the same mounts');
  });

  it('a long gap between two looks (a wait that was cancelled, the next job much later) starts the streak again, and so do a remount and a record of an earlier start', () => {
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: 120, runtimes: ready }, { at: 800, runtimes: ready }]), ['1 runtime iOS-27-1 mounted 0 s ago, needs 10 min stable', '1 runtime iOS-27-1 mounted 0 s ago, needs 10 min stable']);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: 815, runtimes: ready }, { at: 830, runtimes: [{ id: jobRuntime, state: 'Ready', mountPath: `${readyMount}_x` }] }]), ['1 runtime iOS-27-1 mounted 15 s ago, needs 10 min stable', '1 runtime iOS-27-1 mounted 0 s ago, needs 10 min stable']);
    const [, , , fingerprint] = readRecord();
    fs.writeFileSync(getRecordFile(), `${boot - 3600} ${boot + 100} ${boot + 840} ${fingerprint}\n`);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: 845, runtimes: [{ id: jobRuntime, state: 'Ready', mountPath: `${readyMount}_x` }] }]), ['1 runtime iOS-27-1 mounted 0 s ago, needs 10 min stable']);
  });

  it('a runtime of the job\'s with no image ready and mounted holds the job at any time; a stale second image of it, or a broken runtime the job does not use, never does', () => {
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: [{ id: jobRuntime, state: 'Unusable', mountPath: readyMount }] }]), ['1 runtime iOS-27-1 not ready (Unusable)']);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: [{ id: jobRuntime, state: 'Ready' }] }]), ['1 runtime iOS-27-1 not ready (Ready, unmounted)']);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: [{ id: jobRuntime, state: 'Unusable' }, ...ready] }]), ['0'], 'one usable image is enough');
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: [...ready, { id: otherRuntime, state: 'Unusable' }] }]), ['0']);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: [{ id: otherRuntime, state: 'Unusable' }] }], ['ios_runtime=']), ['0'], 'no runtime of the job named, long after a start: nothing holds it');
  });

  it('a runtime that is not listed, or a simctl that cannot list: no reason to wait long after a start, a reason right after one', () => {
    const other: RuntimeEntry[] = [{ id: otherRuntime, state: 'Ready', mountPath: readyMount }];
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: other }, { at: longAgoSec, runtimes: null }]), ['0', '0']);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: 120, runtimes: other }, { at: 135, runtimes: null }]), ['1 runtime iOS-27-1 not mounted yet', '1 simctl cannot list the runtimes yet']);
    const noStart = runSourced(['export FAKE_RUNTIME_JSON=/nonexistent; check_ios_runtimes_settled "$work" 0; echo "$?"']);
    assert.equal(noStart.stdout, '0\n', 'no start time to go by: never held for a list that fails');
  });

  it('the runtime looked at is the one the job will boot: the copy\'s own device keeps its runtime after a newer one is installed; a new device — or a record naming another copy\'s device — gets the check\'s pick', () => {
    const ownUdid = randomUUID().toUpperCase();
    addFakeDevice(sims, ownUdid, `charness-${slugA}`, 'Shutdown', true, otherRuntime);
    fs.mkdirSync(path.join(state.workDir, 'p', slugA), { recursive: true });
    fs.writeFileSync(path.join(state.workDir, 'p', slugA, 'ios-simulator'), `${ownUdid}\n`);
    const olderReady: RuntimeEntry[] = [{ id: otherRuntime, state: 'Ready', mountPath: readyMount }, { id: jobRuntime, state: 'Unusable' }];
    const newerReady: RuntimeEntry[] = [{ id: otherRuntime, state: 'Unusable' }, { id: jobRuntime, state: 'Ready', mountPath: readyMount }];
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: olderReady }, { at: longAgoSec, runtimes: newerReady }]), ['0', '1 runtime iOS-27-0 not ready (Unusable, unmounted)']);
    // Another copy's device in the record: the check's pick, as for a new device.
    addFakeDevice(sims, ownUdid, 'charness-app-bbbbbbbbbb', 'Shutdown', true, otherRuntime);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: olderReady }, { at: longAgoSec, runtimes: newerReady }]), ['1 runtime iOS-27-1 not ready (Unusable, unmounted)', '0']);
    fs.rmSync(path.join(state.workDir, 'p', slugA, 'ios-simulator'));
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: longAgoSec, runtimes: olderReady }]), ['1 runtime iOS-27-1 not ready (Unusable, unmounted)']);
  });

  it('streaks are kept per runtime: a job on one runtime never resets another\'s; a device list that fails right after a start is a wait', () => {
    runLooksOfRuntimes(boot, [{ at: 120, runtimes: ready }]);
    const before = fs.readFileSync(getRecordFile(), 'utf8');
    const ownUdid = randomUUID().toUpperCase();
    addFakeDevice(sims, ownUdid, `charness-${slugA}`, 'Shutdown', true, otherRuntime);
    fs.mkdirSync(path.join(state.workDir, 'p', slugA), { recursive: true });
    fs.writeFileSync(path.join(state.workDir, 'p', slugA, 'ios-simulator'), `${ownUdid}\n`);
    assert.deepEqual(runLooksOfRuntimes(boot, [{ at: 135, runtimes: [{ id: otherRuntime, state: 'Ready', mountPath: `${readyMount}_0` }] }]), ['1 runtime iOS-27-0 mounted 0 s ago, needs 10 min stable']);
    assert.equal(fs.readFileSync(getRecordFile(), 'utf8'), before, 'the other runtime\'s streak is untouched');
    assert.ok(fs.existsSync(getRecordFile(otherRuntime)));
    const failed = runSourced([`export FAKE_RUNTIME_JSON='${writeRuntimeJson(ready)}'; FAKE_NOW=${boot + 150}; check_ios_runtimes_settled "$work" 0; echo "$? $runtime_settle_reason"`], { FAKE_DEVICE_LIST_FAIL: '1' }, boot);
    assert.equal(failed.stdout, '1 simctl cannot list the devices yet\n');
  });

  it('the wait: says why once, keeps a note for the probe while it waits, goes on when they settle, and the note goes', () => {
    const runtimes = writeRuntimeJson(ready);
    const result = runSourced(
      [
        // The clock is whole seconds and a new streak starts when the first look STARTS: a first look that crosses a second
        // boundary already counts 1 s, so 1 s of stability would let the runtime settle at once, with no wait to say.
        'ios_runtime_stable_sec=3; ios_runtime_poll_sec=0.4',
        // The note as it is while the step sleeps between two looks.
        `sleep() { cat "$work/ios-runtimes.wait" >> '${root}/note-seen'; command sleep "$@"; }`,
        'wait_for_ios_runtimes "$work"; echo "code=$?"',
      ],
      { FAKE_RUNTIME_JSON: runtimes },
      nowSec() - lateStartSec,
    );
    assert.match(result.stdout, /code=0/, result.stderr);
    assert.equal(result.stdout.match(/remote-run: waiting before the simulator boots: runtime iOS-27-1 mounted/g)?.length, 1, result.stdout);
    assert.match(result.stdout, /remote-run: the Simulator runtimes have settled after \d+ s: booting the simulator\n/);
    assert.match(fs.readFileSync(path.join(root, 'note-seen'), 'utf8'), /^runtime iOS-27-1 mounted \d+ s ago, needs 0 min stable/);
    assert.equal(fs.existsSync(path.join(state.workDir, 'ios-runtimes.wait')), false);
  });

  it('the wait keeps to its deadline: the sleep between looks and a query that hangs are cut to what is left — and an expired wait says so in other words than a settled one', () => {
    const unusable = writeRuntimeJson([{ id: jobRuntime, state: 'Unusable', mountPath: readyMount }]);
    let startedAt = Date.now();
    const slowSleep = runSourced(['ios_runtime_settle_max_sec=2', 'wait_for_ios_runtimes "$work"; echo "code=$?"'], { FAKE_RUNTIME_JSON: unusable }, nowSec() - longAgoSec);
    assert.match(slowSleep.stdout, /code=0/, slowSleep.stderr);
    assert.match(slowSleep.stdout, /remote-run: the Simulator runtimes did not settle in 0 min \(runtime iOS-27-1 not ready \(Unusable\)\): booting the simulator anyway/);
    assert.ok(!slowSleep.stdout.includes('have settled'));
    assert.ok(Date.now() - startedAt < 8000, `the 15 s sleep was cut to the deadline (${Date.now() - startedAt} ms)`);
    startedAt = Date.now();
    const hung = runSourced(['ios_runtime_settle_max_sec=2', 'wait_for_ios_runtimes "$work"; echo "code=$?"'], { FAKE_RUNTIME_JSON: unusable, FAKE_RUNTIME_LIST_SLEEP: '30' }, nowSec() - longAgoSec);
    assert.match(hung.stdout, /code=0/, hung.stderr);
    assert.ok(Date.now() - startedAt < 10_000, `the 30 s query was cut to the deadline (${Date.now() - startedAt} ms)`);
    assert.equal(fs.existsSync(path.join(state.workDir, 'ios-runtimes.wait')), false);
  });
});

describe('what `probe` says while iOS jobs are held', () => {
  const describeWait = (bootSec: number | null, workDir = state.workDir): string => runSourced([`work='${workDir}'`, 'read_runner_state', 'describe_ios_runtime_wait'], {}, bootSec).stdout;
  const notePath = (): string => path.join(state.workDir, 'ios-runtimes.wait');

  it('a step that is waiting: its reason, short; a note a kill left behind minutes ago: nothing', () => {
    fs.writeFileSync(notePath(), 'runtime iOS-27-1 not ready (Unusable)\n');
    assert.equal(describeWait(nowSec() - longAgoSec), 'iOS jobs held: runtime iOS-27-1 not ready (Unusable)');
    const staleSec = nowSec() - 10 * 60;
    fs.utimesSync(notePath(), staleSec, staleSec);
    assert.equal(describeWait(nowSec() - longAgoSec), '');
  });

  it('the Mac started lately and the check\'s runtime was not seen settled since: a job would be held, and up to how long, in a line that fits 80 characters; seen settled, or started long ago: nothing', () => {
    const boot = nowSec() - lateStartSec;
    const held = describeWait(boot);
    assert.equal(held, 'iOS jobs held up to 18 min: Mac restarted 2 min ago');
    assert.ok(held.length + '; Xcode 27.2, 6 simulators'.length <= 80);
    fs.mkdirSync(path.join(state.workDir, 'ios-runtimes'), { recursive: true });
    // The probe looks at the runtime the check picks (the harness's: iOS 18.2).
    fs.writeFileSync(getRecordFile(checkRuntime), `${boot} ${boot + 30} ${boot + 30 + stableSec} 12345\n`);
    assert.equal(describeWait(boot), '');
    assert.equal(describeWait(nowSec() - longAgoSec), '');
    assert.equal(describeWait(null), '', 'off a Mac, or no start time to read');
  });

  it('only a runner whose iOS jobs go through that step says it: not a hand-made runner, not one whose check names no device type', () => {
    const boot = nowSec() - lateStartSec;
    const plainWork = path.join(root, 'plain-work');
    fs.mkdirSync(plainWork);
    assert.equal(describeWait(boot, plainWork), '', 'no runner state: its iOS jobs run on whatever simulators are there, with no wait');
    fs.writeFileSync(path.join(state.stateDir, 'ios-check.json'), `${JSON.stringify({ status: 'pass', checkedAtMs: 1, xcode: '16.2', reason: null })}\n`);
    assert.equal(describeWait(boot), '', 'a check of an older utility, with no device type');
  });
});

describe('the wallpaper extensions of a booted device', { skip: rsyncSkip }, () => {
  /** The runner's iOS check, as it would read with the given runtime picked for new devices. */
  const writeIosCheck = (runtime: string): void => {
    fs.writeFileSync(path.join(state.stateDir, 'ios-check.json'), `${JSON.stringify({ status: 'pass', checkedAtMs: 1, xcode: '27.2', reason: null, deviceTypeId, runtimeId: runtime })}\n`);
  };
  const countLaunchctlCalls = (): number => readFakeCalls(sims).filter((call) => call.includes(' launchctl ')).length;

  it('are left alone on a device older than iOS 27 (where the burst was not measured) — also a kept device on iOS 18 after the check picked iOS 27 for new ones', () => {
    const older = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    assert.equal(older.exit, '0', older.log);
    assert.equal(countLaunchctlCalls(), 0);
    assert.ok(!older.log.includes('wallpaper'), older.log);
    writeIosCheck(jobRuntime);
    const kept = runJob(state.workDir, iosJob(slugA, 'box1-bbbbbb'), sims.environment);
    assert.equal(kept.exit, '0', kept.log);
    assert.ok(kept.log.includes(`using the simulator charness-${slugA} (${udidOne})`), kept.log);
    assert.equal(countLaunchctlCalls(), 0, 'the device it boots is still iOS 18.2');
  });

  it('are left alone on a device newer than iOS 27 (iOS 28: not measured there, and the setting would persist on the device)', () => {
    writeIosCheck('com.apple.CoreSimulator.SimRuntime.iOS-28-0');
    const newer = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    assert.equal(newer.exit, '0', newer.log);
    assert.ok(newer.log.includes(`made the simulator charness-${slugA} (${udidOne})`), newer.log);
    assert.equal(countLaunchctlCalls(), 0);
    const scope = runSourced(['for runtime in iOS-27-0 iOS-27-1 iOS-28-0 iOS-26-4 iOS-18-2 watchOS-27-1 iOS-x; do check_runtime_gets_quiet_wallpaper "com.apple.CoreSimulator.SimRuntime.$runtime" && echo "$runtime"; done']);
    assert.equal(scope.stdout, 'iOS-27-0\niOS-27-1\n');
  });

  it('a kept device whose runtime the wait could not read (its device list failed) is left as it is, even when the check picked iOS 27 for new devices: the runtime is never guessed from the check', () => {
    runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    writeIosCheck(jobRuntime);
    const kept = runJob(state.workDir, iosJob(slugA, 'box1-bbbbbb'), { ...sims.environment, FAKE_DEVICE_LIST_FAIL: '1' });
    assert.equal(kept.exit, '0', kept.log);
    assert.ok(kept.log.includes(`using the simulator charness-${slugA} (${udidOne})`), kept.log);
    assert.ok(kept.log.includes('remote-run: the runtime of the kept simulator could not be read: its wallpaper extensions are left as they are'), kept.log);
    assert.equal(countLaunchctlCalls(), 0);
  });

  it('are turned off after `bootstatus` on an iOS 27 device; a refusal never costs the job its device or its run, and says what it was', () => {
    writeIosCheck(jobRuntime);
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
