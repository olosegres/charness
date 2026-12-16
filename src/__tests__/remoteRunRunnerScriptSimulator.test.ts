/**
 * @description `runner-scripts/runner.sh`, a job that needs iOS on a Mac runner: its project copy's OWN Simulator device. `ios-device` (a step of the job, after the dependencies) makes `charness-<slug>` of the
 * device type and runtime the runner's last passing iOS check booted, or keeps the device recorded in `p/<slug>/ios-simulator` while `simctl` still lists it as available, and boots it; the command gets
 * its id as REMOTE_RUN_IOS_SIMULATOR_UDID; at the job's end — also after a kill or a timeout — the device is shut down (never erased, never `all`). The devices of copies that were removed (the retired list)
 * are deleted by the next step, and only those whose name starts `charness-`. Anything that goes wrong costs the job its device, not its run: a line in the log and no variable. Every `simctl` call
 * is bounded. The Simulator is a stand-in (`remoteRunRunnerJobKit.ts`) that keeps devices as files, so a test reads their state and the calls made. The cases of the job's END (a timeout, a kill, a TERM at the
 * wrong moment, the shutdown step) are in `remoteRunRunnerScriptSimulatorEnd.test.ts`, those of a device that cannot be had or used the usual way in `remoteRunRunnerScriptSimulatorFallback.test.ts`; they share `remoteRunRunnerScriptSimulatorKit.ts` (one file ran past 80 s alone, and a loaded box cuts a unit file at 2 minutes).
 *
 * rsync is needed for the jobs (the apply step): a local run without it is SKIPPED with the reason, CI installs it and fails without.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  addFakeDevice,
  deviceTypeId,
  getRunEnvironment,
  readFakeCalls,
  readFakeDevices,
  runJob,
  runtimeId,
} from './remoteRunRunnerJobKit';
import { scriptPath, startRunnerStandIn, writeFile } from './remoteRunRunnerScriptKit';
import { getSeenFile, iosJob, rsyncSkip, sims, slugA, slugB, state, udidOne, udidTwo, useSimulatorHarness } from './remoteRunRunnerScriptSimulatorKit';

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
/** The calls of the stand-in that change something (what a test must keep from happening): not the lists (`list`, `runtime list`) nor `getenv`. */
const readChangingCalls = (): string[] => readFakeCalls(sims).filter((call) => !/^simctl (list|runtime list|getenv) /.test(call));

describe('the device of a project copy, job after job', { skip: rsyncSkip }, () => {
  it('a first iOS job makes `charness-<slug>` of the pair the iOS check booted, records it, boots it and waits, gives the command its id, and shuts it down at the end — never erasing, never `all`', () => {
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    assert.equal(outcome.exit, '0', outcome.log);
    assert.equal(readSeenUdid(), udidOne);
    assert.equal(readRecordedUdid(slugA), udidOne);
    assert.deepEqual(readChangingCalls(), [
      `simctl create charness-${slugA} ${deviceTypeId} ${runtimeId}`,
      `simctl boot ${udidOne}`,
      `simctl bootstatus ${udidOne}`,
      // No wallpaper calls: the check's runtime here is iOS 18.2 (they are for iOS 27 and newer — `remoteRunRunnerScriptSimulatorHealth.test.ts`).
      `simctl shutdown ${udidOne}`,
    ]);
    const allCalls = readFakeCalls(sims);
    assert.equal(allCalls[0], 'simctl runtime list -j', 'the runtimes are looked at (and waited for after a restart) before anything else');
    assert.ok(allCalls.indexOf(`simctl getenv ${udidOne} SIMULATOR_ROOT`) > allCalls.indexOf(`simctl bootstatus ${udidOne}`), 'the runtime root is asked of the booted device');
    assert.deepEqual(readFakeDevices(sims), { [udidOne]: { name: `charness-${slugA}`, state: 'Shutdown', isAvailable: true } }, 'the device stays, shut down: its installed app is what the next job reuses');
    assert.match(fs.readFileSync(path.join(outcome.jobDir, 'runner-env'), 'utf8'), new RegExp(`^TMPDIR=.*\\nREMOTE_RUN_PORT_BASE=20000\\nREMOTE_RUN_IOS_SIMULATOR_UDID=${udidOne}\\n$`));
    for (const line of [`made the simulator charness-${slugA} (${udidOne}) for this project's copy`, `the simulator charness-${slugA} (${udidOne}) is booted`, `shut the simulator ${udidOne} down`]) {
      assert.ok(outcome.log.includes(`remote-run: ${line}`), `${line}\n${outcome.log}`);
    }
    assert.ok(!readFakeCalls(sims).some((call) => /\b(erase|all)\b/.test(call)), 'nothing erased, no «all»');
  });

  it('the next job of the copy keeps the device (no `create`), whether it was shut down or is still booted — booting a booted device is no failure', () => {
    runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    const second = runJob(state.workDir, iosJob(slugA, 'box1-bbbbbb'), sims.environment);
    assert.equal(second.exit, '0', second.log);
    assert.equal(readSeenUdid(), udidOne);
    assert.equal(readFakeCalls(sims).filter((call) => call.startsWith('simctl create')).length, 1, 'made once');
    assert.ok(second.log.includes(`remote-run: using the simulator charness-${slugA} (${udidOne}) of this project's copy`), second.log);
    addFakeDevice(sims, udidOne, `charness-${slugA}`, 'Booted');
    const third = runJob(state.workDir, iosJob(slugA, 'box1-cccccc'), sims.environment);
    assert.equal(third.exit, '0', third.log);
    assert.equal(readSeenUdid(), udidOne, 'a device that is booted already still goes to the job');
  });

  it('another project gets a device of its own — and finishing shuts down THAT device only: the first project\'s, booted, stays booted', () => {
    runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    addFakeDevice(sims, udidOne, `charness-${slugA}`, 'Booted');
    const second = runJob(state.workDir, iosJob(slugB, 'box1-bbbbbb'), sims.environment);
    assert.equal(second.exit, '0', second.log);
    assert.equal(readSeenUdid(), udidTwo);
    assert.deepEqual(readFakeDevices(sims), {
      [udidOne]: { name: `charness-${slugA}`, state: 'Booted', isAvailable: true },
      [udidTwo]: { name: `charness-${slugB}`, state: 'Shutdown', isAvailable: true },
    });
  });

  it('a device whose runtime is gone (no longer listed as available) is replaced by a new one and retired; the NEXT iOS step deletes it', () => {
    runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    addFakeDevice(sims, udidOne, `charness-${slugA}`, 'Shutdown', false);
    const second = runJob(state.workDir, iosJob(slugA, 'box1-bbbbbb'), sims.environment);
    assert.equal(second.exit, '0', second.log);
    assert.equal(readSeenUdid(), udidTwo);
    assert.equal(readRecordedUdid(slugA), udidTwo);
    assert.deepEqual(readRetired(), [`${udidOne} ${slugA}`], 'retired with the copy it belongs to');
    assert.ok(second.log.includes(`remote-run: the simulator of this project's copy (${udidOne}) is unavailable: making a new one`), second.log);
    const third = runJob(state.workDir, iosJob(slugA, 'box1-cccccc'), sims.environment);
    assert.equal(third.exit, '0', third.log);
    assert.ok(readFakeCalls(sims).includes(`simctl delete ${udidOne}`));
    assert.deepEqual(Object.keys(readFakeDevices(sims)), [udidTwo]);
    assert.deepEqual(readRetired(), [], 'the line is dropped once the device is gone');
  });
});

describe('the retired list', { skip: rsyncSkip }, () => {
  it('deletes the devices this runner made, and only those: a device that is not named charness-… is never deleted, whatever the list says; lines of devices that are gone or not ids are dropped', () => {
    const ours = '00000000-0000-0000-0000-0000000000a1';
    const operators = '00000000-0000-0000-0000-0000000000b2';
    const goneUdid = '00000000-0000-0000-0000-0000000000ff';
    addFakeDevice(sims, ours, 'charness-app-old0000000');
    addFakeDevice(sims, operators, 'iPhone 15 Pro (my own)');
    writeFile(state.workDir, 'ios-devices-retired', `${ours}\n${operators}\n${goneUdid}\nnot a udid; rm -rf /\n`);
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), sims.environment);
    assert.equal(outcome.exit, '0', outcome.log);
    assert.deepEqual(Object.keys(readFakeDevices(sims)).sort(), [operators, udidOne].sort(), 'the operator\'s own device stays, ours is gone, and the job\'s new device is there');
    assert.ok(readFakeCalls(sims).includes(`simctl delete ${ours}`));
    assert.ok(!readFakeCalls(sims).includes(`simctl delete ${operators}`));
    assert.ok(!readFakeCalls(sims).includes(`simctl delete ${goneUdid}`));
    assert.deepEqual(readRetired(), []);
  });

  it('a deletion that failed leaves its line for the next time, with a line in the log', () => {
    addFakeDevice(sims, udidOne, 'charness-app-old0000000');
    writeFile(state.workDir, 'ios-devices-retired', `${udidOne}\n`);
    // A stand-in whose delete fails: the device file cannot be removed (its folder is read-only).
    const deviceFile = path.join(sims.simDir, 'dev', udidOne);
    fs.chmodSync(path.dirname(deviceFile), 0o555);
    try {
      if (spawnSync('sh', ['-c', `rm -f '${deviceFile}.probe' 2>/dev/null; touch '${deviceFile}.probe' 2>/dev/null`]).status === 0) {
        fs.rmSync(`${deviceFile}.probe`, { force: true });
        return; // a user who can write into a read-only folder (root): the failure cannot be staged here
      }
      const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa'), { ...sims.environment, FAKE_CREATE_FAIL: '1' });
      assert.equal(outcome.exit, '0', outcome.log);
      assert.deepEqual(readRetired(), [udidOne]);
      assert.ok(outcome.log.includes(`could not be deleted now; it is tried again at the next job that needs iOS`), outcome.log);
    } finally {
      fs.chmodSync(path.dirname(deviceFile), 0o755);
    }
  });
});

describe('the retired list is appended to under the lock that rewrites it', () => {
  it('a device is put on the list only once nobody holds the index lock: a rewrite in progress cannot drop the line', async () => {
    writeFile(state.workDir, `p/${slugA}/ios-simulator`, `${udidOne}\n`);
    const holderPid = startRunnerStandIn();
    writeFile(state.workDir, 'tmp/index.lock', `${holderPid}\nsome-job\n`);
    const retiring = new Promise<string>((resolve) => {
      const child = spawn('bash', ['-c', `source ${scriptPath}; index_lock_wait_sec=30; retire_copy_simulator ${state.workDir} ${state.workDir}/p/${slugA}; echo retired`], { env: getRunEnvironment(), stdio: ['ignore', 'pipe', 'ignore'] });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.on('close', () => resolve(output));
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(readRetired(), [], 'the lock is held: nothing is appended behind the holder\'s back');
    fs.rmSync(path.join(state.workDir, 'tmp', 'index.lock'));
    assert.match(await retiring, /^retired$/m);
    assert.deepEqual(readRetired(), [`${udidOne} ${slugA}`]);
    assert.equal(fs.existsSync(path.join(state.workDir, 'tmp', 'index.lock')), false, 'the lock is given back');
  });

  it('a caller that already holds the lock (the removal of a copy) is not made to wait for it a second time: a `clean` that retires a device is quick', () => {
    const outcome = runJob(state.workDir, iosJob(slugA, 'box1-aaaaaa', { needsIos: false, command: 'true' }), sims.environment);
    assert.equal(outcome.exit, '0', outcome.log);
    writeFile(state.workDir, `p/${slugA}/ios-simulator`, `${udidOne}\n`);
    fs.utimesSync(path.join(outcome.jobDir, 'exit'), new Date(0), new Date(0));
    const startedAt = Date.now();
    const cleaned = spawnSync('bash', [scriptPath, 'clean', state.workDir, slugA], { encoding: 'utf8', env: getRunEnvironment(sims.environment), timeout: 60_000 });
    assert.match(cleaned.stdout, /^removed=/m, cleaned.stdout);
    assert.deepEqual(readRetired(), [`${udidOne} ${slugA}`]);
    assert.ok(Date.now() - startedAt < 10_000, `${Date.now() - startedAt} ms`);
  });
});
