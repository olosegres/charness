/**
 * @description `runner-scripts/runner.sh`, a job whose iOS Simulator is lost under its running command (Apple's known issue 191574717: Xcode 27 unmounts the runtime disk image under a running simulator, which then dies; on
 * 2026-12-16 the job then waited 40 minutes for an app that no longer answered). The watch over the job's simulator stops it within a few looks: the job ends with 125, says why, marks `failed-step` `simulator` (the hub's
 * «simulator lost»), and its device is still shut down — also when the command ignores the TERM: its processes are killed and the job still finishes its own way, its leftover app ended. That a healthy job under the watch is never stopped, the look itself and the other signs are `remoteRunRunnerScriptSimulatorHealth.test.ts`;
 * these cases wait for the watch's real looks (every 10 s), so they have a file of their own (a loaded box cuts a unit file at 2 minutes).
 *
 * rsync is needed for the jobs (the apply step): a local run without it is SKIPPED with the reason, CI installs it and fails without.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describeJobOutcome, parseJobFacts } from '../remoteRun/jobState';
import { addFakeDevice, getRunEnvironment, readFakeDevices, startJob, waitForJobExit, waitUntil } from './remoteRunRunnerJobKit';
import { checkIsProcessAlive } from './processTestKit';
import { scriptPath } from './remoteRunRunnerScriptKit';
import { iosJob, root, rsyncSkip, sims, slugA, state, udidOne, useSimulatorHarness } from './remoteRunRunnerScriptSimulatorKit';

useSimulatorHarness();

const lostExitWaitMs = 60_000;

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* gone */
  }
}

describe('a job whose simulator is lost under its command', { skip: rsyncSkip }, () => {
  it('is stopped soon after the runtime it booted from is unmounted: 125, the reason in its log, `failed-step` simulator (the hub reads «simulator lost»), and its device still shut down', async () => {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    fs.mkdirSync(runtimeRoot);
    const spec = iosJob(slugA, 'box1-aaaaaa', { command: `touch '${root}/started'; sleep 120` });
    const child = startJob(state.workDir, spec, { ...sims.environment, FAKE_SIM_ROOT: runtimeRoot });
    try {
      await waitUntil('the command to start', () => fs.existsSync(path.join(root, 'started')), 60_000);
      const projectDir = path.join(state.workDir, 'p', slugA);
      assert.equal(fs.readFileSync(path.join(projectDir, 'ios-simulator-root'), 'utf8'), `${runtimeRoot}\n`);
      const unmountedAt = Date.now();
      fs.rmSync(runtimeRoot, { recursive: true });
      assert.equal(await waitForJobExit(state.workDir, spec, lostExitWaitMs), '125');
      assert.ok(Date.now() - unmountedAt < 45_000, 'stopped within a few looks, not at the end of the command');
      const jobDir = path.join(projectDir, 'jobs', spec.jobId);
      const log = fs.readFileSync(path.join(jobDir, 'log'), 'utf8');
      assert.ok(log.includes(`remote-run: the iOS Simulator of this job (${udidOne}) was lost: the iOS runtime it was booted from is no longer mounted (${runtimeRoot}). That is consistent with Xcode's known issue 191574717`), log);
      assert.ok(log.includes('remote-run: the job was stopped because its iOS Simulator was lost: the iOS runtime it was booted from is no longer mounted'), log);
      assert.ok(!log.includes('remote-run: job killed'), 'a stop for the simulator is not reported as a kill');
      assert.equal(fs.readFileSync(path.join(jobDir, 'failed-step'), 'utf8').trim(), 'simulator');
      await waitUntil('the device to be shut down', () => readFakeDevices(sims)[udidOne].state === 'Shutdown', 20_000);
      const result = spawnSync('bash', [scriptPath, 'result', state.workDir, slugA, spec.jobId], { encoding: 'utf8', env: getRunEnvironment(sims.environment) });
      assert.deepEqual(describeJobOutcome(parseJobFacts(result.stdout), null), { state: 'done', code: 125, reason: 'simulator-lost' }, result.stdout);
    } finally {
      killGroup(child.pid);
    }
  });

  it('whose command ignores the TERM: its processes are killed after the grace, the job still finishes its own way under its lock — device shut down, the app left outside its group ended — and ends with 125; another process group is not touched', async () => {
    const runtimeRoot = path.join(root, 'RuntimeRoot');
    fs.mkdirSync(runtimeRoot);
    // The copy's device is one of this file's own (a random UDID: every file's stand-in hands out `…0001`, and another file's job would end the apps of «its» device).
    const ownUdid = randomUUID().toUpperCase();
    addFakeDevice(sims, ownUdid, `charness-${slugA}`);
    fs.mkdirSync(path.join(state.workDir, 'p', slugA), { recursive: true });
    fs.writeFileSync(path.join(state.workDir, 'p', slugA, 'ios-simulator'), `${ownUdid}\n`);
    const appFolder = path.join(sims.home, 'Library', 'Developer', 'CoreSimulator', 'Devices', ownUdid, 'data', 'Containers', 'Bundle', 'Application', 'A');
    fs.mkdirSync(appFolder, { recursive: true });
    // The app a dead simulator leaves: a process group of its own, outside the job's.
    const leftApp = spawn('sleep', ['300'], { argv0: `${appFolder}/ExampleApp.app/ExampleApp`, detached: true, stdio: 'ignore' });
    const stranger = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
    const commandPidFile = path.join(root, 'command.pid');
    const spec = iosJob(slugA, 'box1-aaaaaa', { command: `trap '' TERM; echo $$ > '${commandPidFile}'; touch '${root}/started'; sleep 120` });
    const child = startJob(state.workDir, spec, { ...sims.environment, FAKE_SIM_ROOT: runtimeRoot });
    const childExit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    try {
      await waitUntil('the command to start', () => fs.existsSync(path.join(root, 'started')), 60_000);
      const commandPid = Number(fs.readFileSync(commandPidFile, 'utf8').trim());
      fs.rmSync(runtimeRoot, { recursive: true });
      assert.equal(await waitForJobExit(state.workDir, spec, lostExitWaitMs + 20_000), '125');
      assert.equal(await childExit, 125, 'the job script finished itself (exit 125), it was not SIGKILLed');
      await waitUntil('the command to be gone', () => !checkIsProcessAlive(commandPid), 10_000);
      const jobDir = path.join(state.workDir, 'p', slugA, 'jobs', spec.jobId);
      const log = fs.readFileSync(path.join(jobDir, 'log'), 'utf8');
      assert.match(log, /remote-run: the command ignored the TERM: killing its processes \(\d+/, log);
      assert.equal(fs.readFileSync(path.join(jobDir, 'failed-step'), 'utf8').trim(), 'simulator');
      assert.equal(fs.readFileSync(path.join(jobDir, 'simulator-lost'), 'utf8').trim(), `the iOS runtime it was booted from is no longer mounted (${runtimeRoot})`);
      assert.equal(readFakeDevices(sims)[ownUdid].state, 'Shutdown', 'the shutdown step ran');
      assert.ok(log.includes(`remote-run: ending what the simulator ${ownUdid} left running: process ${leftApp.pid}`), log);
      await waitUntil('the left app to be gone', () => !checkIsProcessAlive(leftApp.pid ?? 0), 10_000);
      assert.ok(checkIsProcessAlive(stranger.pid ?? 0), 'another process group is never touched');
    } finally {
      killGroup(child.pid);
      for (const process_ of [leftApp, stranger]) process_.kill('SIGKILL');
    }
  });
});
