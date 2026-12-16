/**
 * @description `runner-scripts/runner.sh`, a job that needs iOS on a Mac runner when its own Simulator device cannot be had or used the usual way: a runner with no passing check that names a device type, a `create`, a
 * `boot` or a `bootstatus` that fails (the job runs on, without REMOTE_RUN_IOS_SIMULATOR_UDID, and says why; a device that was made and pinned but did not boot is still shut down), a copy that got no number, a
 * CoreSimulator that sees no runtime (nothing is judged gone or made), and `ios-device` / `ios-device-shutdown` run as steps on their own. The device's own life is `remoteRunRunnerScriptSimulator.test.ts`; split from it
 * because one file of these cases ran past the 2-minute cap of a unit file on a loaded box. The Simulator is a stand-in (`remoteRunRunnerJobKit.ts`).
 *
 * rsync is needed for the jobs (the apply step): a local run without it is SKIPPED with the reason, CI installs it and fails without.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  addFakeDevice,
  getRunEnvironment,
  readFakeCalls,
  readFakeDevices,
  runJob,
} from './remoteRunRunnerJobKit';
import { scriptPath, writeFile } from './remoteRunRunnerScriptKit';
import { getSeenFile, iosJob, root, rsyncSkip, sims, slugA, state, udidOne, udidTwo, useSimulatorHarness } from './remoteRunRunnerScriptSimulatorKit';

useSimulatorHarness();

const readSeenUdid = (): string => fs.readFileSync(getSeenFile(), 'utf8').trim().replace(/^UDID=/, '');
const readRecordedUdid = (slugName: string): string | null => {
  const file = path.join(state.workDir, 'p', slugName, 'ios-simulator');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null;
};
const readRetired = (): string[] => {
  const file = path.join(state.workDir, 'ios-devices-retired');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '') : [];
};

describe('a job that cannot have a device of its own still runs', { skip: rsyncSkip }, () => {
  const noDeviceWords = 'REMOTE_RUN_IOS_SIMULATOR_UDID is not set';

  it('a runner with no passing iOS check that names a device type (a hand-made runner, a failed check, a check of an older utility) runs the job on the simulators that are there — said, with no simctl call', () => {
    const handMade = path.join(root, 'hand-made-work');
    fs.mkdirSync(handMade, { recursive: true });
    const cases: Array<[string, string]> = [['hand-made', handMade], ['failed check', state.workDir], ['pass without a pair', state.workDir]];
    cases.forEach(([title, workDir], index) => {
      if (title === 'failed check') fs.writeFileSync(path.join(state.stateDir, 'ios-check.json'), `${JSON.stringify({ status: 'fail', checkedAtMs: 1, xcode: '16.2', reason: 'the Simulator did not boot' })}\n`);
      if (title === 'pass without a pair') fs.writeFileSync(path.join(state.stateDir, 'ios-check.json'), `${JSON.stringify({ status: 'pass', checkedAtMs: 1, xcode: '16.2', reason: null })}\n`);
      const outcome = runJob(workDir, iosJob(slugA, `box1-aaaaa${index}`), sims.environment);
      assert.equal(outcome.exit, '0', `${title}: ${outcome.log}`);
      assert.equal(readSeenUdid(), 'unset', title);
      assert.ok(outcome.log.includes('remote-run: no simulator of its own for this job: this runner has no passing iOS check that names a device type'), `${title}\n${outcome.log}`);
      assert.equal(fs.readFileSync(path.join(outcome.jobDir, 'runner-env'), 'utf8').includes('REMOTE_RUN_IOS_SIMULATOR_UDID'), false, title);
    });
    assert.deepEqual(readFakeCalls(sims), [], 'no simctl call at all');
  });

  it('a job that does not need iOS never touches the Simulator', () => {
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa', { needsIos: false }), sims.environment);
    assert.equal(outcome.exit, '0', outcome.log);
    assert.equal(readSeenUdid(), 'unset');
    assert.deepEqual(readFakeCalls(sims), []);
  });

  const failures: Array<[string, NodeJS.ProcessEnv, RegExp]> = [
    ['simctl create fails', { FAKE_CREATE_FAIL: '1' }, /no simulator of its own: simctl create charness-app-aaaaaaaaaa failed \(Invalid device type/],
    ['simctl boot fails', { FAKE_BOOT_FAIL: '1' }, /no simulator of its own: simctl boot 00000000-0000-0000-0000-000000000001 failed \(Unable to boot device because no login session\)/],
    ['the device never finishes booting', { FAKE_BOOTSTATUS_FAIL: '1' }, /no simulator of its own: 00000000-0000-0000-0000-000000000001 did not finish booting in 180s/],
  ];
  for (const [title, environment, expected] of failures) {
    it(`${title}: the job runs, exits 0, has no variable, and says why (and the step\'s failure is in its log)`, () => {
      const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), { ...sims.environment, ...environment });
      assert.equal(outcome.exit, '0', outcome.log);
      assert.equal(readSeenUdid(), 'unset');
      assert.match(outcome.log, expected);
      assert.ok(outcome.log.includes(`could not be prepared (exit 1, see above): ${noDeviceWords} for this job`), outcome.log);
      assert.equal(fs.readFileSync(path.join(outcome.jobDir, 'runner-env'), 'utf8').includes('REMOTE_RUN_IOS_SIMULATOR_UDID'), false);
    });
  }

  it('a device that was made but did not boot is shut down at the end all the same — it is not left booting', () => {
    runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), { ...sims.environment, FAKE_BOOT_FAIL: '1' });
    assert.ok(readFakeCalls(sims).includes(`simctl shutdown ${udidOne}`));
  });
});

describe('a job that was given no number for its copy still knows its own device', { skip: rsyncSkip }, () => {
  it('with every number taken there is no TMPDIR and no port block, but REMOTE_RUN_IOS_SIMULATOR_UDID is set - the guard and the tests would otherwise fall back to whichever device is booted', () => {
    for (let number = 0; number < 100; number += 1) writeFile(state.workDir, `p/app-${number.toString().padStart(10, '0')}/index`, `${number}\n`);
    const spec = iosJob(slugA, 'box1-aaaaaa', {
      command: `printf '%s\\n' "UDID=\${REMOTE_RUN_IOS_SIMULATOR_UDID-unset}" "PORTS=\${REMOTE_RUN_PORT_BASE-unset}" > '${getSeenFile()}'`,
    });
    const outcome = runJob(state.workDir, spec, sims.environment);
    assert.equal(outcome.exit, '0', outcome.log);
    const seen = fs.readFileSync(getSeenFile(), 'utf8');
    assert.match(seen, new RegExp(`^UDID=${udidOne}$`, 'm'));
    assert.match(seen, /^PORTS=unset$/m);
    assert.match(outcome.log, /all 100 numbers of project copies are taken/);
  });
});

describe('a CoreSimulator that sees no runtime', { skip: rsyncSkip }, () => {
  it('does not make a job\'s device "gone": the recorded device is neither retired nor replaced, the job runs without one, and says why', () => {
    runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    const callsBefore = readFakeCalls(sims).length;
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-bbbbbb'), { ...sims.environment, FAKE_NO_RUNTIMES: '1' });
    assert.equal(outcome.exit, '0', outcome.log);
    assert.equal(readSeenUdid(), 'unset');
    assert.equal(readRecordedUdid(slugA), udidOne, 'the record stays');
    assert.deepEqual(readRetired(), [], 'nothing is retired, so nothing is deleted later');
    assert.deepEqual(Object.keys(readFakeDevices(sims)), [udidOne], 'no second device was made');
    assert.ok(readFakeCalls(sims).slice(callsBefore).every((call) => !/^simctl (create|delete)\b/.test(call)));
    assert.ok(outcome.log.includes('remote-run: no simulator of its own: this session sees no Simulator runtime, so no device can be told gone or made'), outcome.log);
  });

  it('a session that sees its runtimes judges the device as before (the earlier case of an unavailable device is the test above)', () => {
    runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    addFakeDevice(sims, udidOne, `charness-${slugA}`, 'Shutdown', false);
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-bbbbbb'), sims.environment);
    assert.equal(readSeenUdid(), udidTwo, outcome.log);
    assert.deepEqual(readRetired(), [`${udidOne} ${slugA}`]);
  });
});

describe('`ios-device` and `ios-device-shutdown` as steps', () => {
  /** A subcommand run on its own, the way a job runs it as a step. */
  function runSubcommand(args: string[], extraEnv: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string } {
    const result = spawnSync('bash', [scriptPath, ...args], { encoding: 'utf8', env: getRunEnvironment({ ...sims.environment, ...extraEnv }), timeout: 60_000 });
    return { status: result.status, stdout: result.stdout };
  }

  it('shutdown takes a device id and nothing else: a word that is not one is refused before any simctl call', () => {
    const refused = runSubcommand(['ios-device-shutdown', state.workDir, slugA, 'all']);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /not shutting a simulator down: all is no device id/);
    assert.equal(runSubcommand(['ios-device-shutdown', state.workDir, slugA, "x; echo 'oops'"]).status, 1);
    assert.deepEqual(readFakeCalls(sims), []);
  });

  it('shutting down a device that is shut down is no failure', () => {
    addFakeDevice(sims, udidOne, `charness-${slugA}`, 'Shutdown');
    const done = runSubcommand(['ios-device-shutdown', state.workDir, slugA, udidOne]);
    assert.equal(done.status, 0, done.stdout);
  });

  it('the step leaves nothing behind that holds its output: the watchdog of the bounded `simctl` call is ended although the step ignores TERM - a caller that reads the step\'s pipe is not kept waiting for the limit (60 s)', () => {
    addFakeDevice(sims, udidOne, `charness-${slugA}`, 'Booted');
    const startedAt = Date.now();
    const done = runSubcommand(['ios-device-shutdown', state.workDir, slugA, udidOne]);
    assert.equal(done.status, 0, done.stdout);
    assert.ok(Date.now() - startedAt < 15_000, `it took ${(Date.now() - startedAt) / 1000} s: something still held the pipe`);
  });

  it('every simctl call is bounded: a boot that never finishes is cut at its limit and told, not waited for', () => {
    fs.mkdirSync(path.join(state.workDir, 'p', slugA), { recursive: true });
    const program = [`source ${scriptPath}`, 'ios_device_bootstatus_sec=1', `cmd_ios_device ${state.workDir} ${slugA}`, 'echo "code=$?"'].join('\n');
    const startedAt = Date.now();
    const result = spawnSync('bash', ['-c', program], { encoding: 'utf8', env: getRunEnvironment({ ...sims.environment, FAKE_BOOTSTATUS_SLEEP: '30' }), timeout: 60_000 });
    assert.match(result.stdout, /no simulator of its own: 00000000-0000-0000-0000-000000000001 did not finish booting in 1s/);
    assert.match(result.stdout, /code=1/);
    assert.ok(Date.now() - startedAt < 20_000, `${Date.now() - startedAt} ms`);
  });
});
