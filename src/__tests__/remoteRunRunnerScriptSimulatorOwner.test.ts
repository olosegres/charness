/**
 * @description `runner-scripts/runner.sh`, whose Simulator device a job may touch. A copy's record (`p/<slug>/ios-simulator`) is only a hint: the `ios-device` step keeps the recorded device only when simctl lists it
 * under this copy's own name `charness-<slug>`; a record that names another copy's device is dropped, and that device is never booted, spawned into, swept, shut down or retired. The device chosen is PINNED for the job
 * (`$jd/ios-udid`) before anything is done to it, and the job's end shuts down that pin — not the record read again (which may name another device by then), and also after a boot that failed; a step that failed before
 * choosing pins nothing and shuts nothing down. A removed copy's device is retired with the copy's name and deleted only while it still carries that name.
 *
 * rsync is needed for the jobs (the apply step): a local run without it is SKIPPED with the reason, CI installs it and fails without.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { addFakeDevice, readFakeCalls, readFakeDevices, runJob, waitUntil } from './remoteRunRunnerJobKit';
import { checkIsProcessAlive } from './processTestKit';
import { writeFile } from './remoteRunRunnerScriptKit';
import { iosJob, root, rsyncSkip, sims, slugA, slugB, state, udidOne, useSimulatorHarness } from './remoteRunRunnerScriptSimulatorKit';

useSimulatorHarness();

const getSeenUdid = (): string => fs.readFileSync(path.join(root, 'seen'), 'utf8').trim().replace(/^UDID=/, '');
const readRetired = (): string[] => {
  const file = path.join(state.workDir, 'ios-devices-retired');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '') : [];
};
const recordDevice = (slugName: string, udid: string): void => writeFile(state.workDir, `p/${slugName}/ios-simulator`, `${udid}\n`);

/** Copy B's own device (a random UDID: every file's stand-in hands out `…0001`), with an app of it running — what a job of copy A must never touch. */
interface ForeignDevice {
  udid: string;
  app: ChildProcess;
}

async function addForeignDevice(): Promise<ForeignDevice> {
  const udid = randomUUID().toUpperCase();
  addFakeDevice(sims, udid, `charness-${slugB}`);
  const container = path.join(sims.home, 'Library', 'Developer', 'CoreSimulator', 'Devices', udid, 'data', 'Containers', 'Bundle', 'Application', 'B');
  fs.mkdirSync(container, { recursive: true });
  const app = spawn('sleep', ['300'], { argv0: `${container}/ExampleApp.app/ExampleApp`, stdio: 'ignore' });
  await waitUntil('copy B\'s app to run', () => checkIsProcessAlive(app.pid ?? 0));
  return { udid, app };
}

/** Nothing was done to copy B's device: no call named it, it is as it was, its app runs, it was not retired. */
function assertUntouched(foreign: ForeignDevice): void {
  const calls = readFakeCalls(sims).filter((call) => call.includes(foreign.udid));
  assert.deepEqual(calls, [], 'no boot, spawn, getenv, shutdown or delete of copy B\'s device');
  assert.equal(readFakeDevices(sims)[foreign.udid].state, 'Shutdown');
  assert.ok(checkIsProcessAlive(foreign.app.pid ?? 0), 'copy B\'s app was not signalled');
  assert.ok(!readRetired().some((line) => line.startsWith(foreign.udid)), 'copy B\'s device was not retired');
}

describe('a record that names another copy\'s device', { skip: rsyncSkip }, () => {
  it('is dropped: the job makes its own device, and copy B\'s is never booted, spawned into, swept, shut down or retired', async () => {
    const foreign = await addForeignDevice();
    try {
      recordDevice(slugA, foreign.udid);
      const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
      assert.equal(outcome.exit, '0', outcome.log);
      assert.equal(getSeenUdid(), udidOne, 'a device of its own');
      assert.ok(outcome.log.includes(`remote-run: the recorded simulator (${foreign.udid}) is charness-${slugB}, not this copy's: it is left alone, and a new one is made`), outcome.log);
      assert.equal(fs.readFileSync(path.join(state.workDir, 'p', slugA, 'ios-simulator'), 'utf8').trim(), udidOne);
      assertUntouched(foreign);
    } finally {
      foreign.app.kill('SIGKILL');
    }
  });

  it('written into the record while the command runs: the job\'s end shuts down the device it pinned, not the one the record names now', async () => {
    const foreign = await addForeignDevice();
    try {
      const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa', { command: `printf '%s\\n' '${foreign.udid}' > "$PWD/../ios-simulator"; printf 'UDID=%s\\n' "$REMOTE_RUN_IOS_SIMULATOR_UDID" > '${path.join(root, 'seen')}'` }), sims.environment);
      assert.equal(outcome.exit, '0', outcome.log);
      assert.equal(fs.readFileSync(path.join(state.workDir, 'p', slugA, 'ios-simulator'), 'utf8').trim(), foreign.udid, 'the command did replace the record');
      assert.ok(readFakeCalls(sims).includes(`simctl shutdown ${udidOne}`), 'the pinned device is shut down');
      assert.equal(readFakeDevices(sims)[udidOne].state, 'Shutdown');
      assertUntouched(foreign);
    } finally {
      foreign.app.kill('SIGKILL');
    }
  });

  it('with a step that fails before it chose a device: nothing is pinned and nothing is shut down — copy B\'s device least of all', async () => {
    const foreign = await addForeignDevice();
    try {
      recordDevice(slugA, foreign.udid);
      const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), { ...sims.environment, FAKE_CREATE_FAIL: '1' });
      assert.equal(outcome.exit, '0', outcome.log);
      assert.equal(getSeenUdid(), 'unset');
      assert.equal(fs.existsSync(path.join(outcome.jobDir, 'ios-udid')), false);
      assert.ok(!readFakeCalls(sims).some((call) => call.startsWith('simctl shutdown')), 'no shutdown at all');
      assertUntouched(foreign);
    } finally {
      foreign.app.kill('SIGKILL');
    }
  });
});

describe('the pin of the job\'s device', { skip: rsyncSkip }, () => {
  it('is written before the boot: a boot that fails still has its device shut down at the job\'s end, and the command runs without the variable', () => {
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), { ...sims.environment, FAKE_BOOT_FAIL: '1' });
    assert.equal(outcome.exit, '0', outcome.log);
    assert.equal(getSeenUdid(), 'unset');
    assert.equal(fs.readFileSync(path.join(outcome.jobDir, 'ios-udid'), 'utf8').trim(), udidOne);
    assert.ok(readFakeCalls(sims).includes(`simctl shutdown ${udidOne}`), readFakeCalls(sims).join('\n'));
  });
});

describe('the retired devices of removed copies', { skip: rsyncSkip }, () => {
  it('are deleted only while they carry the name of the copy that retired them; a line of an older runner (a UDID alone) keeps the old rule, any `charness-` name', () => {
    const otherCopys = randomUUID().toUpperCase();
    const ownRetired = randomUUID().toUpperCase();
    const oldLine = randomUUID().toUpperCase();
    addFakeDevice(sims, otherCopys, `charness-${slugB}`);
    addFakeDevice(sims, ownRetired, 'charness-app-cccccccccc');
    addFakeDevice(sims, oldLine, 'charness-app-dddddddddd');
    // The removed copy app-old0000000 had a record naming copy B's device.
    writeFile(state.workDir, 'ios-devices-retired', `${otherCopys} app-old0000000\n${ownRetired} app-cccccccccc\n${oldLine}\n`);
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    assert.equal(outcome.exit, '0', outcome.log);
    const devices = readFakeDevices(sims);
    assert.ok(otherCopys in devices, 'copy B\'s device stays');
    assert.equal(ownRetired in devices, false);
    assert.equal(oldLine in devices, false);
    assert.ok(!readFakeCalls(sims).includes(`simctl delete ${otherCopys}`));
    assert.deepEqual(readRetired(), [], 'every line is settled: two deleted, one not that copy\'s device');
  });
});
