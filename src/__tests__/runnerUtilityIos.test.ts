/**
 * @description `runnerUtility/iosCheck.ts`: the bounded boot check of the iOS Simulator (create → boot → bootstatus → delete), the choice
 * of runtime and device type out of `simctl`'s JSON, the one-line result file, and when the check runs again (Xcode changed, a request, a
 * failure retried with a backoff or at once when simctl answers again — TGC-85). A
 * LaunchDaemon cannot use the Simulator, so a runner there must report «no» from a real attempt, not from «Xcode is installed».
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { CommandResult, CommandRunner } from '../selfUpdate/commandRunner';
import {
  checkShouldRunIosCheck,
  chooseSimulator,
  createIosCheckLook,
  getIosRetryDelayMs,
  iosRetryFirstDelayMs,
  iosRetryMaxDelayMs,
  iosXcodeLookIntervalMs,
  planIosRecheck,
  readIosCheckRequest,
  readIosCheckRequestId,
  requestIosCheck,
  takeIosCheckRequest,
  parseXcodeVersion,
  readIosCheck,
  refreshIosCheck,
  runIosBootCheck,
  writeIosCheck,
  type IosCheckDeps,
  type IosCheckRecord,
} from '../runnerUtility/iosCheck';
import { getRunnerHomePaths, type RunnerHomePaths } from '../runnerUtility/runnerHome';

const runtimesJson = JSON.stringify({
  runtimes: [
    { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-17-5', version: '17.5', platform: 'iOS', isAvailable: true },
    { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2', version: '18.2', platform: 'iOS', isAvailable: true },
    { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-4', version: '18.4', platform: 'iOS', isAvailable: false },
    { identifier: 'com.apple.CoreSimulator.SimRuntime.watchOS-11-2', version: '11.2', platform: 'watchOS', isAvailable: true },
  ],
});
const deviceTypesJson = JSON.stringify({
  devicetypes: [
    { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15', productFamily: 'iPhone' },
    { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro', productFamily: 'iPad' },
    { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', productFamily: 'iPhone' },
  ],
});
const xcodeText = 'Xcode 16.2\nBuild version 16C5032a\n';

let calls: string[] = [];

/** A runner that answers `xcrun simctl <step>` from `steps` (default: success with `udid-1` for create). */
function createRunner(steps: Record<string, Partial<CommandResult>> = {}): CommandRunner {
  return async (file, args) => {
    const line = `${file} ${args.join(' ')}`;
    calls.push(line);
    if (file === 'xcodebuild') return { ok: true, exitCode: 0, stdout: xcodeText, stderr: '', isTimedOut: false };
    const step = args[1] === 'list' ? `list ${args[2]}` : args[1];
    const defaults: Record<string, Partial<CommandResult>> = { 'list runtimes': { stdout: runtimesJson }, 'list devicetypes': { stdout: deviceTypesJson }, create: { stdout: 'udid-1\n' } };
    return { ok: true, exitCode: 0, stdout: '', stderr: '', isTimedOut: false, ...defaults[step], ...steps[step] };
  };
}

function createDeps(overrides: Partial<IosCheckDeps> = {}): IosCheckDeps {
  return { runner: createRunner(), platform: 'darwin', now: () => 1_000, ...overrides };
}

beforeEach(() => {
  calls = [];
});

describe('choosing a simulator', () => {
  it('takes the newest AVAILABLE iOS runtime and an iPhone device type', () => {
    assert.deepEqual(chooseSimulator(runtimesJson, deviceTypesJson), { runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2', deviceTypeId: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16' });
  });

  describe('with the device types each runtime supports (the first real run on a Mac)', () => {
    const iphone = (name: string): { identifier: string; name: string; productFamily: string } => ({ identifier: `com.apple.CoreSimulator.SimDeviceType.${name}`, name, productFamily: 'iPhone' });
    const deviceTypesOfTheMac = JSON.stringify({ devicetypes: [iphone('iPhone-17'), iphone('iPhone-Duo'), iphone('iPod-touch--7th-generation-')] });

    it('takes the newest runtime together with a device type IT supports — not the last iPhone of the whole list, an iPod touch iOS 27.1 cannot run', () => {
      const runtimes = JSON.stringify({
        runtimes: [
          { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5', version: '26.5', platform: 'iOS', isAvailable: true, supportedDeviceTypes: [iphone('iPhone-17'), iphone('iPod-touch--7th-generation-')] },
          { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1', version: '27.1', platform: 'iOS', isAvailable: true, supportedDeviceTypes: [iphone('iPhone-Duo')] },
        ],
      });
      assert.deepEqual(chooseSimulator(runtimes, deviceTypesOfTheMac), { runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-27-1', deviceTypeId: 'com.apple.CoreSimulator.SimDeviceType.iPhone-Duo' });
    });

    it('passes over a runtime that supports no iPhone, and an unavailable one, for the next', () => {
      const runtimes = JSON.stringify({
        runtimes: [
          { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-28-0', version: '28.0', platform: 'iOS', isAvailable: true, supportedDeviceTypes: [{ identifier: 'ipad', productFamily: 'iPad' }] },
          { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-9', version: '27.9', platform: 'iOS', isAvailable: false, supportedDeviceTypes: [iphone('iPhone-18')] },
          { identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5', version: '26.5', platform: 'iOS', isAvailable: true, supportedDeviceTypes: [iphone('iPhone-16'), iphone('iPhone-17')] },
        ],
      });
      assert.deepEqual(chooseSimulator(runtimes, deviceTypesOfTheMac), { runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5', deviceTypeId: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17' });
    });

    it('is null when no runtime supports an iPhone — the list of device types of the whole machine is no answer for a runtime that names its own', () => {
      const runtimes = JSON.stringify({ runtimes: [{ identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-28-0', version: '28.0', platform: 'iOS', isAvailable: true, supportedDeviceTypes: [] }] });
      assert.equal(chooseSimulator(runtimes, deviceTypesOfTheMac), null);
    });
  });

  it('is null when there is no iOS runtime or no iPhone, or the JSON is not JSON', () => {
    assert.equal(chooseSimulator(JSON.stringify({ runtimes: [] }), deviceTypesJson), null);
    assert.equal(chooseSimulator(runtimesJson, JSON.stringify({ devicetypes: [{ identifier: 'x', productFamily: 'iPad' }] })), null);
    assert.equal(chooseSimulator('nope', 'nope'), null);
  });

  it('reads Xcode\'s version and build', () => {
    assert.equal(parseXcodeVersion(xcodeText), '16.2 (16C5032a)');
    assert.equal(parseXcodeVersion('Xcode 15.0'), '15.0');
    assert.equal(parseXcodeVersion('xcode-select: error'), null);
  });
});

describe('the boot check', () => {
  it('passes when the Simulator boots: create, boot, bootstatus, then shutdown and delete', async () => {
    const record = await runIosBootCheck(createDeps({ runner: createRunner() }));
    const createCall = calls.find((line) => line.startsWith('xcrun simctl create'));
    const [, , , , deviceTypeId, runtimeId] = (createCall ?? '').split(' ');
    assert.ok(deviceTypeId !== undefined && runtimeId !== undefined, createCall);
    // A job's own Simulator device is made of the pair the check booted: it is recorded with the pass, and with nothing else.
    assert.deepEqual(record, { status: 'pass', startedAtMs: 1_000, checkedAtMs: 1_000, xcode: '16.2 (16C5032a)', reason: null, deviceTypeId, runtimeId });
    const steps = calls.filter((line) => line.startsWith('xcrun')).map((line) => line.split(' ').slice(2, 3).join(''));
    assert.deepEqual(steps, ['list', 'list', 'create', 'boot', 'bootstatus', 'shutdown', 'delete']);
    assert.ok(calls.includes('xcrun simctl bootstatus udid-1 -b'));
    assert.ok(calls.includes('xcrun simctl delete udid-1'));
  });

  it('fails — the Simulator needs the user\'s login session — when it cannot boot, and still deletes the device it made', async () => {
    const record = await runIosBootCheck(createDeps({ runner: createRunner({ boot: { ok: false, exitCode: 1, stderr: 'Unable to boot device in current state: Shutdown\nbootstrap failed' } }) }));
    assert.equal(record.status, 'fail');
    assert.ok(!('deviceTypeId' in record) && !('runtimeId' in record), 'only a pass names the pair');
    assert.match(record.reason ?? '', /did not boot: bootstrap failed/);
    assert.ok(calls.includes('xcrun simctl shutdown udid-1') && calls.includes('xcrun simctl delete udid-1'), 'cleanup runs on a failure');
    assert.ok(!calls.some((line) => line.includes('bootstatus')), 'no bootstatus after a boot that failed');
  });

  it('fails when the boot never finishes, when no device can be made, and when no runtime is installed', async () => {
    const unfinished = await runIosBootCheck(createDeps({ runner: createRunner({ bootstatus: { ok: false, stderr: 'timed out' } }) }));
    assert.equal(unfinished.status, 'fail');
    assert.match(unfinished.reason ?? '', /did not finish booting/);
    calls = [];
    const noDevice = await runIosBootCheck(createDeps({ runner: createRunner({ create: { ok: true, stdout: '' } }) }));
    assert.equal(noDevice.status, 'fail');
    assert.equal(noDevice.reason, 'the Simulator device could not be created');
    assert.ok(!calls.some((line) => line.includes('simctl boot')), 'nothing to boot');
    const noRuntime = await runIosBootCheck(createDeps({ runner: createRunner({ 'list runtimes': { stdout: JSON.stringify({ runtimes: [] }) } }) }));
    assert.equal(noRuntime.status, 'fail');
    assert.match(noRuntime.reason ?? '', /no iOS simulator runtime/);
  });

  it('a simctl that does not work at all says so with its own error — it is not «no runtime installed», which would send the operator to install one', async () => {
    const noCoreSimulator = 'CoreSimulatorService connection became invalid\nUnable to locate device set';
    const listFails = await runIosBootCheck(createDeps({ runner: createRunner({ 'list runtimes': { ok: false, exitCode: 1, stderr: noCoreSimulator } }) }));
    assert.equal(listFails.status, 'fail');
    assert.equal(listFails.reason, 'simctl list runtimes failed: Unable to locate device set');
    assert.equal(listFails.isSimctlUnanswered, true, 'marked: a simctl that answers again is worth a check at once');
    const deviceTypesFail = await runIosBootCheck(createDeps({ runner: createRunner({ 'list devicetypes': { ok: false, exitCode: 1, stderr: '', isTimedOut: true } }) }));
    assert.equal(deviceTypesFail.reason, 'simctl list devicetypes failed: no answer in time');
    assert.equal(deviceTypesFail.isSimctlUnanswered, undefined, 'simctl ran (its runtimes list worked): this failure only follows the backoff');
    calls = [];
    const createFails = await runIosBootCheck(createDeps({ runner: createRunner({ create: { ok: false, exitCode: 164, stderr: 'Invalid runtime: com.apple.CoreSimulator.SimRuntime.iOS-18-2' } }) }));
    assert.equal(createFails.reason, 'simctl create failed: Invalid runtime: com.apple.CoreSimulator.SimRuntime.iOS-18-2');
    assert.equal(createFails.isSimctlUnanswered, undefined, 'simctl answered: only the backoff retries it');
    assert.ok(!calls.some((line) => line.includes('simctl boot')), 'nothing to boot');
    const emptyButWorking = await runIosBootCheck(createDeps({ runner: createRunner({ 'list devicetypes': { stdout: JSON.stringify({ devicetypes: [] }) } }) }));
    assert.match(emptyButWorking.reason ?? '', /no iOS simulator runtime and iPhone device type are installed/, 'a list that worked and came back empty is the «not installed» case');
  });

  it('is skipped — and runs nothing — off macOS and without Xcode', async () => {
    const linux = await runIosBootCheck(createDeps({ platform: 'linux' }));
    assert.deepEqual({ status: linux.status, reason: linux.reason, xcode: linux.xcode }, { status: 'skipped', reason: 'not macOS', xcode: null });
    assert.deepEqual(calls, []);
    const noXcode = await runIosBootCheck(createDeps({ runner: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'no xcode', isTimedOut: false }) }));
    assert.deepEqual({ status: noXcode.status, reason: noXcode.reason }, { status: 'skipped', reason: 'no Xcode' });
  });
});

describe('when the check runs again', () => {
  const pass: IosCheckRecord = { status: 'pass', checkedAtMs: 1, xcode: '16.2 (16C5032a)', reason: null };

  it('when there is no result, or Xcode is not the one the result saw (updated, changed, gone)', () => {
    assert.equal(checkShouldRunIosCheck(null, '16.2 (16C5032a)'), true);
    assert.equal(checkShouldRunIosCheck(pass, '16.2 (16C5032a)'), false);
    assert.equal(checkShouldRunIosCheck(pass, '16.3 (16E140)'), true);
    assert.equal(checkShouldRunIosCheck(pass, null), true);
    assert.equal(checkShouldRunIosCheck({ ...pass, status: 'skipped', xcode: null }, null), false);
  });

  describe('against the result file', () => {
    let home = '';
    let paths: RunnerHomePaths;
    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-'));
      paths = getRunnerHomePaths(home);
      fs.mkdirSync(paths.root, { recursive: true });
    });
    afterEach(() => {
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('writes one line that `grep` can read, and reads it back; a damaged file reads as none', () => {
      writeIosCheck(paths, pass);
      const text = fs.readFileSync(paths.iosCheck, 'utf8');
      assert.equal(text.trim().split('\n').length, 1);
      assert.match(text, /"status":"pass"/);
      assert.deepEqual(readIosCheck(paths), pass);
      // The pair a pass names is on the same line, for `runner.sh` to read with `sed`; a record without it (an older runner utility's) still reads.
      writeIosCheck(paths, { ...pass, deviceTypeId: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2' });
      const withPair = fs.readFileSync(paths.iosCheck, 'utf8');
      assert.equal(withPair.trim().split('\n').length, 1);
      assert.match(withPair, /"deviceTypeId":"com\.apple\.CoreSimulator\.SimDeviceType\.iPhone-16","runtimeId":"com\.apple\.CoreSimulator\.SimRuntime\.iOS-18-2"/);
      assert.equal(readIosCheck(paths)?.deviceTypeId, 'com.apple.CoreSimulator.SimDeviceType.iPhone-16');
      fs.writeFileSync(paths.iosCheck, '{broken');
      assert.equal(readIosCheck(paths), null);
    });

    it('a new start always checks again; within a run a pass stays until Xcode changes; off macOS nothing runs', async () => {
      const first = await refreshIosCheck(paths, createDeps(), { isStartup: true });
      assert.equal(first?.status, 'pass');
      assert.deepEqual(readIosCheck(paths), first);
      calls = [];
      assert.equal(await refreshIosCheck(paths, createDeps(), { isStartup: false }), null, 'the hourly look: same Xcode, nothing to do');
      assert.ok(!calls.some((line) => line.includes('simctl')), 'no second boot within the run');
      assert.equal(await refreshIosCheck(paths, createDeps({ platform: 'linux' }), { isStartup: true }), null);
    });

    it('while the start-up check runs the old answer is gone, so the probe cannot offer it — and a failed start-up check leaves the new answer', async () => {
      writeIosCheck(paths, { status: 'pass', checkedAtMs: 1, xcode: '16.2 (16C5032a)', reason: null });
      const seenDuringCheck: Array<IosCheckRecord | null> = [];
      const inner = createRunner();
      const observing: CommandRunner = async (file, args, options) => {
        if (args.includes('boot')) seenDuringCheck.push(readIosCheck(paths));
        return inner(file, args, options);
      };
      const record = await refreshIosCheck(paths, createDeps({ runner: observing }), { isStartup: true });
      assert.deepEqual(seenDuringCheck, [null], 'the boot ran with no record on disk: the earlier «pass» was not offered');
      assert.deepEqual(readIosCheck(paths), record);
    });

    it('a persisted result does not survive a change of who runs the link: the same Xcode, a different boot outcome', async () => {
      // A result from an interactive login ...
      writeIosCheck(paths, { status: 'pass', checkedAtMs: 1, xcode: '16.2 (16C5032a)', reason: null });
      // ... then the link starts as a daemon: the Simulator does not boot there, with the very same Xcode.
      const asDaemon = await refreshIosCheck(paths, createDeps({ runner: createRunner({ boot: { ok: false, stderr: 'no login session' } }) }), { isStartup: true });
      assert.equal(asDaemon?.status, 'fail');
      assert.equal(readIosCheck(paths)?.status, 'fail');
      // ... and back to a login session: the stale «fail» is replaced by a real answer.
      const asLogin = await refreshIosCheck(paths, createDeps(), { isStartup: true });
      assert.equal(asLogin?.status, 'pass');
      assert.equal(readIosCheck(paths)?.status, 'pass');
    });
  });
});

describe('a failed check is tried again by itself (TGC-85)', () => {
  const minute = 60 * 1000;
  // What the Mac wrote after a reboot while Xcode's first-launch CoreSimulator install still waited for the admin password.
  const simctlMissing: IosCheckRecord = {
    status: 'fail',
    checkedAtMs: 1_000,
    xcode: '16.2 (16C5032a)',
    reason: 'simctl list runtimes failed: xcrun: error: simctl: cannot execute: No such file or directory',
    failures: 1,
    isSimctlUnanswered: true,
  };
  const bootRefused: IosCheckRecord = { status: 'fail', checkedAtMs: 1_000, xcode: '16.2 (16C5032a)', reason: 'the Simulator did not boot: no login session', failures: 1 };
  const pass: IosCheckRecord = { status: 'pass', checkedAtMs: 1_000, xcode: '16.2 (16C5032a)', reason: null };

  it('waits 10 minutes after the first failure, doubling while it keeps failing, never longer than 3 hours', () => {
    assert.equal(iosRetryFirstDelayMs, 10 * minute);
    assert.equal(iosRetryMaxDelayMs, 180 * minute);
    assert.deepEqual([1, 2, 3, 4, 5, 6, 40].map(getIosRetryDelayMs), [10, 20, 40, 80, 160, 180, 180].map((value) => value * minute));
  });

  it('plans: no result → check; a request → check; a failure whose wait is over → check; a pass, a skip, a failure still waiting → nothing', () => {
    assert.equal(planIosRecheck(null, false, 1_000), 'no-result');
    assert.equal(planIosRecheck(pass, true, 1_000), 'requested');
    assert.equal(planIosRecheck(pass, false, 1_000 + 999 * minute), null, 'a pass stays until Xcode changes');
    assert.equal(planIosRecheck({ status: 'skipped', checkedAtMs: 1_000, xcode: null, reason: 'no Xcode' }, false, 1_000 + 999 * minute), null);
    assert.equal(planIosRecheck(bootRefused, false, 1_000 + 9 * minute), null);
    assert.equal(planIosRecheck(bootRefused, false, 1_000 + 10 * minute), 'retry-due');
    assert.equal(planIosRecheck({ ...bootRefused, failures: 3 }, false, 1_000 + 39 * minute), null, 'the third failure waits 40 minutes');
    assert.equal(planIosRecheck({ ...bootRefused, failures: undefined }, false, 1_000 + 10 * minute), 'retry-due', 'a record of an older runner counts as one failure');
  });

  describe('against the result file', () => {
    let home = '';
    let paths: RunnerHomePaths;
    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-retry-'));
      paths = getRunnerHomePaths(home);
      fs.mkdirSync(paths.root, { recursive: true });
    });
    afterEach(() => {
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('the reported Mac: simctl was missing, now it answers — the next look checks at once and the Mac says `ios` again, with no link restart', async () => {
      writeIosCheck(paths, simctlMissing);
      const record = await refreshIosCheck(paths, createDeps({ now: () => 1_000 + 2 * minute }), { isStartup: false, isXcodeLookDue: false });
      assert.equal(record?.status, 'pass');
      assert.equal(readIosCheck(paths)?.status, 'pass');
      assert.equal(readIosCheck(paths)?.failures, undefined, 'a pass carries no failure count');
    });

    it('while simctl still cannot run, the look only asks simctl — it boots nothing and keeps the record', async () => {
      writeIosCheck(paths, simctlMissing);
      const runner = createRunner({ 'list runtimes': { ok: false, exitCode: 1, stderr: 'xcrun: error: simctl: cannot execute' } });
      assert.equal(await refreshIosCheck(paths, createDeps({ runner, now: () => 1_000 + 2 * minute }), { isStartup: false, isXcodeLookDue: false }), null);
      assert.deepEqual(calls, ['xcrun simctl list runtimes -j'], 'exactly the one list that failed — no Xcode look, no device');
      assert.deepEqual(readIosCheck(paths), simctlMissing);
    });

    it('a device-type list that keeps failing is not probed early (simctl itself runs): no look before the wait does anything, then one check counts on (review finding 2)', async () => {
      const deviceTypesTimeout = createRunner({ 'list devicetypes': { ok: false, exitCode: 1, stderr: '', isTimedOut: true } });
      const first = await refreshIosCheck(paths, createDeps({ runner: deviceTypesTimeout }), { isStartup: true });
      assert.equal(first?.reason, 'simctl list devicetypes failed: no answer in time');
      calls = [];
      for (const look of [2, 4, 6, 8]) assert.equal(await refreshIosCheck(paths, createDeps({ runner: deviceTypesTimeout, now: () => 1_000 + look * minute }), { isStartup: false, isXcodeLookDue: false }), null);
      assert.equal(calls.join('\n'), '', 'no list, no boot before the wait is over');
      assert.equal(readIosCheck(paths)?.failures, 1);
      const due = await refreshIosCheck(paths, createDeps({ runner: deviceTypesTimeout, now: () => 1_000 + 10 * minute }), { isStartup: false, isXcodeLookDue: false });
      assert.equal(due?.failures, 2);
      assert.ok(!calls.some((line) => line.includes('simctl boot')));
    });

    it('a boot refusal is not probed (simctl answers there all day): it waits out its backoff, then checks again and counts the failure', async () => {
      writeIosCheck(paths, bootRefused);
      const refusing = createRunner({ boot: { ok: false, stderr: 'no login session' } });
      assert.equal(await refreshIosCheck(paths, createDeps({ runner: refusing, now: () => 1_000 + 9 * minute }), { isStartup: false, isXcodeLookDue: false }), null);
      assert.ok(!calls.some((line) => line.includes('simctl')), 'no simctl call before the wait is over');
      const again = await refreshIosCheck(paths, createDeps({ runner: refusing, now: () => 1_000 + 10 * minute }), { isStartup: false, isXcodeLookDue: false });
      assert.equal(again?.status, 'fail');
      assert.equal(again?.failures, 2, 'the next wait is 20 minutes');
      calls = [];
      assert.equal(await refreshIosCheck(paths, createDeps({ runner: refusing, now: () => 1_000 + 29 * minute }), { isStartup: false, isXcodeLookDue: false }), null);
      assert.ok(!calls.some((line) => line.includes('simctl')));
    });

    it('a request (a link start on an always-on Mac, `charness-runner ios-check`) checks at the next look and is used up; a start-up check uses it up too', async () => {
      writeIosCheck(paths, pass);
      requestIosCheck(paths, 5_000);
      assert.equal(readIosCheckRequest(paths), 5_000);
      const seenDuringCheck: Array<number | null> = [];
      const inner = createRunner();
      const observing: CommandRunner = async (file, args, options) => {
        if (args.includes('boot')) seenDuringCheck.push(readIosCheckRequest(paths));
        return inner(file, args, options);
      };
      const firstId = fs.readFileSync(paths.iosCheckRequest, 'utf8').trim();
      const record = await refreshIosCheck(paths, createDeps({ runner: observing, now: () => 6_000 }), { isStartup: false, isXcodeLookDue: false });
      assert.equal(record?.status, 'pass');
      assert.equal(record?.answersRequest, firstId, 'the record names the request it took');
      assert.deepEqual(seenDuringCheck, [null], 'taken when the check starts: a request made while it runs is answered by the next one');
      assert.equal(await refreshIosCheck(paths, createDeps({ now: () => 7_000 }), { isStartup: false, isXcodeLookDue: false }), null, 'used up');
      // A request made WHILE a check runs is not used up by it: the next look checks again.
      const asking: CommandRunner = async (file, args, options) => {
        if (args.includes('boot')) requestIosCheck(paths, 7_500);
        return inner(file, args, options);
      };
      writeIosCheck(paths, { ...pass, checkedAtMs: 1 });
      const takenId = requestIosCheck(paths, 7_100);
      const during = await refreshIosCheck(paths, createDeps({ runner: asking, now: () => 7_600 }), { isStartup: false, isXcodeLookDue: false });
      assert.equal(during?.startedAtMs, 7_600);
      assert.equal(during?.answersRequest, takenId, 'it answers the request it took — not the one made while it ran');
      assert.equal(readIosCheckRequest(paths), 7_500, 'the request made during the check waits');
      assert.equal(requestIosCheck(paths, 7_700), fs.readFileSync(paths.iosCheckRequest, 'utf8').trim(), 'a second asking while one is pending joins it (review 3, warning 1)');
      calls = [];
      assert.equal((await refreshIosCheck(paths, createDeps({ now: () => 9_000 }), { isStartup: false, isXcodeLookDue: false }))?.status, 'pass');
      assert.ok(calls.some((line) => line.includes('simctl boot')), 'the next look checked again');
      requestIosCheck(paths, 8_000);
      await refreshIosCheck(paths, createDeps(), { isStartup: true });
      assert.equal(readIosCheckRequest(paths), null);
    });
  });
});

describe('the owner\'s look', () => {
  const pass: IosCheckRecord = { status: 'pass', checkedAtMs: 1, xcode: '16.2 (16C5032a)', reason: null };

  it('runs one check at a time, asks Xcode once an hour, tells a check it ran (not the start-up one)', async () => {
    let clock = 0;
    const seen: Array<{ isStartup: boolean; isXcodeLookDue?: boolean }> = [];
    const checked: IosCheckRecord[] = [];
    let release: () => void = () => undefined;
    const look = createIosCheckLook(async (options) => {
      seen.push(options);
      if (options.isStartup) await new Promise<void>((resolve) => { release = resolve; });
      return pass;
    }, { now: () => clock, onChecked: (record) => { checked.push(record); }, onError: () => assert.fail('no error') });
    const startup = look(true);
    clock = 2 * 60 * 1000;
    await look(false);
    assert.equal(seen.length, 1, 'a look while the start-up check runs does nothing');
    release();
    await startup;
    assert.deepEqual(checked, [], 'the start-up check is not announced as «checked again»');
    await look(false);
    clock = iosXcodeLookIntervalMs;
    await look(false);
    assert.deepEqual(seen.map((options) => options.isXcodeLookDue), [false, false, true]);
    assert.equal(checked.length, 2);
  });

  it('a record that cannot be written rests the looks for the first retry\'s wait — no boot every two minutes on a full disk', async () => {
    let clock = 0;
    let calls = 0;
    const errors: unknown[] = [];
    const look = createIosCheckLook(async () => {
      calls += 1;
      throw new Error('ENOSPC');
    }, { now: () => clock, onChecked: () => undefined, onError: (error) => { errors.push(error); } });
    await look(true);
    clock = iosRetryFirstDelayMs - 1;
    await look(false);
    assert.equal(calls, 1);
    clock = iosRetryFirstDelayMs;
    await look(false);
    assert.equal(calls, 2);
    assert.equal(errors.length, 2);
  });
});

describe('asking while a request is pending (review 3, warning 1)', () => {
  let home = '';
  let paths: RunnerHomePaths;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-ask-'));
    paths = getRunnerHomePaths(home);
    fs.mkdirSync(paths.root, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('joins the pending request instead of replacing it — the check that has not started yet answers every asker; once taken, a new asking is a new request', () => {
    const first = requestIosCheck(paths, 5_000);
    assert.equal(requestIosCheck(paths, 5_000), first, 'same millisecond, still one request');
    assert.equal(requestIosCheck(paths, 6_000), first, 'a later asking (a link restart) joins it too');
    assert.equal(readIosCheckRequestId(paths), first);
    assert.equal(takeIosCheckRequest(paths), first);
    assert.equal(readIosCheckRequestId(paths), null);
    const second = requestIosCheck(paths, 7_000);
    assert.notEqual(second, first);
    assert.match(second, /^7000-[0-9a-f]{8}$/);
    assert.deepEqual(fs.readdirSync(paths.root).filter((name) => name.startsWith('ios-check-request')), ['ios-check-request'], 'no temporary file left behind');
  });

  it('a pending request taken between the failed create and its read is asked for again: the asker gets a NEW request, not a vanished one', () => {
    const taken = requestIosCheck(paths, 5_000);
    const realRead = fs.readFileSync;
    let isFirstRead = true;
    // The owner takes the request in exactly that moment: the first read finds it gone.
    const read = mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      if (isFirstRead && args[0] === paths.iosCheckRequest) {
        isFirstRead = false;
        assert.equal(takeIosCheckRequest(paths), taken);
      }
      return realRead(...args);
    });
    try {
      const again = requestIosCheck(paths, 6_000);
      assert.equal(isFirstRead, false, 'the race was really staged');
      assert.notEqual(again, taken);
      assert.equal(fs.readFileSync(paths.iosCheckRequest, 'utf8').trim(), again);
    } finally {
      read.mock.restore();
    }
  });

  it('an older runner\'s pending request (`<ms>` only) is joined as it is', () => {
    fs.writeFileSync(paths.iosCheckRequest, '4000\n');
    assert.equal(requestIosCheck(paths, 5_000), '4000');
  });
});
