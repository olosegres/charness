/**
 * @description Subprocess integration coverage for the compiled hot supervisor.
 *
 * A temporary copy of dist uses deterministic fake tsc/nodemon children, so the
 * test exercises the real runHot wiring without touching Telegram, OpenCode, or
 * the running development service.
 *
 * Test case: N/A - Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import * as net from 'net';
import { setTimeout as sleep } from 'node:timers/promises';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  checkIsProcessIdentityCurrent,
  getProcessIdentity,
  startExternallyParentedProcess,
  type ExternalProcessIdentity,
} from '../installManager';
import { writeLiveInstanceLock } from './testOwnedDirectory';
import { instanceHoldFileName, instanceLockFileName } from '../instanceLock';
import { checkMayWriteAt, clearHeldDataDirCache } from '../dataDirFs';

const subprocessTimeoutMs = 10_000;

/**
 * What a child process wrote, kept per stream: stdout and stderr are two pipes, and the order in which a reader sees data of
 * different pipes is the OS's, not the order it was written in. Order is therefore only ever read within one stream. The waits
 * resolve on the data, not on a clock.
 */
interface OutputWatch {
  getStdoutText: () => string;
  getStderrText: () => string;
  /** Both streams, for a failure message. */
  getText: () => string;
  /** Resolves once `text` occurs `occurrences` times in the output of either stream (counted per stream: a piece is never split by the other pipe). */
  waitFor: (text: string, occurrences?: number) => Promise<void>;
}

function getOccurrenceCount(text: string, part: string): number {
  return text.split(part).length - 1;
}

/** Fails with the output so far when `promise` does not settle in {@link subprocessTimeoutMs}: a hang guard, never a deadline the scenario depends on. */
async function awaitWithinBound<Value>(promise: Promise<Value>, what: string, watch: OutputWatch): Promise<Value> {
  const bound = new AbortController();
  try {
    return await Promise.race([
      promise,
      sleep(subprocessTimeoutMs, undefined, { signal: bound.signal }).then(() => { throw new Error(`${what} did not happen; the output so far:\n${watch.getText()}`); }),
    ]);
  } finally {
    bound.abort();
  }
}

function createOutputWatch(child: ChildProcess): OutputWatch {
  let stdoutText = '';
  let stderrText = '';
  const waiters: Array<{ part: string; occurrences: number; resolve: () => void }> = [];
  const getCount = (part: string): number => getOccurrenceCount(stdoutText, part) + getOccurrenceCount(stderrText, part);
  const notifyWaiters = (): void => {
    for (const waiter of waiters) if (getCount(waiter.part) >= waiter.occurrences) waiter.resolve();
  };
  child.stdout?.on('data', (chunk: Buffer) => { stdoutText += chunk.toString(); notifyWaiters(); });
  child.stderr?.on('data', (chunk: Buffer) => { stderrText += chunk.toString(); notifyWaiters(); });
  const watch: OutputWatch = {
    getStdoutText: () => stdoutText,
    getStderrText: () => stderrText,
    getText: () => `[stdout]\n${stdoutText}\n[stderr]\n${stderrText}`,
    waitFor: (part, occurrences = 1) => awaitWithinBound(
      getCount(part) >= occurrences ? Promise.resolve() : new Promise<void>((resolve) => { waiters.push({ part, occurrences, resolve }); }),
      `${JSON.stringify(part)} (x${occurrences}) in the output`,
      watch,
    ),
  };
  return watch;
}

test('hot supervisor waits for a clean compile, starts nodemon once, and propagates WORK_ROOT', async () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-hot-e2e-'));
  const projectRoot = path.join(temporaryRoot, 'telegram-code');
  const launchRoot = path.join(temporaryRoot, 'projects');
  const homeDirectory = path.join(temporaryRoot, 'home');
  const emptyBinDirectory = path.join(temporaryRoot, 'empty-bin');
  const localBinDirectory = path.join(projectRoot, 'node_modules', '.bin');
  const sourceDist = path.resolve(__dirname, '..', '..', 'dist');
  const copiedDist = path.join(projectRoot, 'dist');
  const copiedBotEntry = path.join(copiedDist, 'cli', 'botEntry.js');
  const fakeTscPath = path.join(localBinDirectory, 'tsc');
  const fakeNodemonPath = path.join(localBinDirectory, 'nodemon');
  const dataDirectory = path.join(temporaryRoot, 'data');
  // The fake `tsc -w` writes what the test tells it to, when it tells it: the supervisor's reading of the output is the thing
  // under test, and a fake that wrote on its own timetable would race the supervisor's scheduling (a supervisor that gets the
  // CPU late reads several pieces at once, and the «clean compile, no worker entry yet» moment never happens).
  const controlServer = net.createServer();
  let supervisor: ChildProcess | null = null;
  let fakeTsc: net.Socket | null = null;

  try {
    fs.mkdirSync(localBinDirectory, { recursive: true });
    fs.mkdirSync(launchRoot, { recursive: true });
    fs.mkdirSync(homeDirectory, { recursive: true });
    fs.mkdirSync(emptyBinDirectory, { recursive: true });
    fs.cpSync(sourceDist, copiedDist, { recursive: true });
    fs.rmSync(copiedBotEntry, { force: true });

    fs.writeFileSync(
      fakeTscPath,
      [
        "const fs = require('fs');",
        "const net = require('net');",
        "const socket = net.connect(Number(process.env.FAKE_TSC_CONTROL_PORT), '127.0.0.1');",
        "socket.setEncoding('utf8');",
        "let pending = '';",
        "socket.on('data', (chunk) => {",
        '  pending += chunk;',
        '  for (let newline = pending.indexOf("\\n"); newline >= 0; newline = pending.indexOf("\\n")) {',
        '    const command = JSON.parse(pending.slice(0, newline));',
        '    pending = pending.slice(newline + 1);',
        "    if (command.writeFile) fs.writeFileSync(command.writeFile, '');",
        '    if (command.stdout) process.stdout.write(command.stdout);',
        '  }',
        '});',
        "process.on('SIGTERM', () => process.exit(0));",
        // Never outlive the test that drives it, whatever way that ended.
        "socket.on('close', () => process.exit(0));",
      ].join('\n'),
    );
    fs.writeFileSync(
      fakeNodemonPath,
      [
        "process.stdout.write('FAKE_NODEMON_STARTED WORK_ROOT=' + process.env.WORK_ROOT + '\\n');",
        'process.exit(0);',
      ].join('\n'),
    );

    const fakeTscConnection = new Promise<net.Socket>((resolve) => controlServer.once('connection', resolve));
    await new Promise<void>((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
    const controlAddress = controlServer.address();
    assert.ok(controlAddress && typeof controlAddress === 'object', 'the control server has a port');

    supervisor = spawn(process.execPath, [path.join(copiedDist, 'cli.js'), 'hot'], {
      cwd: launchRoot,
      env: {
        DATA_DIR: dataDirectory,
        HOME: homeDirectory,
        NODE_PATH: path.resolve(__dirname, '..', '..', 'node_modules'),
        PATH: emptyBinDirectory,
        FAKE_TSC_CONTROL_PORT: controlAddress.port.toString(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const supervisorOutput = createOutputWatch(supervisor);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      supervisor?.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const connectedFakeTsc = await awaitWithinBound(fakeTscConnection, 'the fake tsc connecting to the test', supervisorOutput);
    fakeTsc = connectedFakeTsc;
    const release = (command: { stdout?: string; writeFile?: string }): void => { connectedFakeTsc.write(`${JSON.stringify(command)}\n`); };
    const failingMarkerStart = 'Found 1 error. Watching for file cha';
    const cleanMarkerStart = 'Found 0 errors. Watching for file cha';
    const markerEnd = 'nges.\n';

    // Each piece is released only once the supervisor has reacted to the one before: it echoes a chunk first thing, and says
    // what it made of a completed compile on stderr.
    release({ stdout: failingMarkerStart });
    await supervisorOutput.waitFor(failingMarkerStart);
    // The first compile runs with no worker and so no instance.lock: the supervisor's hold record keeps the data dir held.
    const holdPath = path.join(dataDirectory, instanceHoldFileName);
    assert.equal(JSON.parse(fs.readFileSync(holdPath, 'utf8')).pid, supervisor.pid, 'the supervisor holds its data dir from its start');
    assert.equal(fs.existsSync(path.join(dataDirectory, instanceLockFileName)), false, 'no worker, no lock yet');
    clearHeldDataDirCache();
    assert.equal(checkMayWriteAt(path.join(dataDirectory, 'state.json')), false, 'another process writes nothing there meanwhile');
    release({ stdout: markerEnd });
    await supervisorOutput.waitFor('compile has TypeScript errors; nodemon is waiting for a clean build');
    release({ stdout: cleanMarkerStart });
    await supervisorOutput.waitFor(cleanMarkerStart);
    release({ stdout: markerEnd });
    await supervisorOutput.waitFor('clean compile produced no dist worker entry');
    release({ writeFile: copiedBotEntry, stdout: cleanMarkerStart });
    await supervisorOutput.waitFor(cleanMarkerStart, 2);
    release({ stdout: markerEnd });
    await supervisorOutput.waitFor('FAKE_NODEMON_STARTED');
    const result = await awaitWithinBound(exited, 'the supervisor exiting after its nodemon did', supervisorOutput);

    // Order is read within stdout only (tsc's echo and the fake nodemon's line are written to the one pipe, in order); the
    // supervisor's own notices are on stderr, and that each came at its moment is what the waits above proved.
    const stdoutText = supervisorOutput.getStdoutText();
    const stderrText = supervisorOutput.getStderrText();
    const failedCompileIndex = stdoutText.indexOf('Found 1 error. Watching for file changes.');
    const cleanCompileIndex = stdoutText.indexOf('Found 0 errors. Watching for file changes.');
    const recoveredCompileIndex = stdoutText.indexOf(
      'Found 0 errors. Watching for file changes.',
      cleanCompileIndex + 1,
    );
    const nodemonStartIndex = stdoutText.indexOf('FAKE_NODEMON_STARTED');

    assert.equal(result.signal, null);
    assert.equal(result.code, 1, 'a clean unexpected nodemon exit must fail the wrapper');
    assert.equal(fs.existsSync(holdPath), false, 'the supervisor removes its hold record at exit');
    assert.ok(failedCompileIndex >= 0);
    assert.ok(cleanCompileIndex > failedCompileIndex);
    assert.ok(recoveredCompileIndex > cleanCompileIndex);
    assert.ok(nodemonStartIndex > recoveredCompileIndex, 'nodemon starts after the recovered compile, not at the first clean one');
    assert.match(stderrText, /compile has TypeScript errors; nodemon is waiting for a clean build/);
    assert.match(stderrText, /clean compile produced no dist worker entry/);
    assert.match(stdoutText, new RegExp(`FAKE_NODEMON_STARTED WORK_ROOT=${launchRoot}`));
    assert.equal(stdoutText.match(/FAKE_NODEMON_STARTED/g)?.length, 1);
  } finally {
    // A failed wait leaves the supervisor and its fake tsc running: stop them, so the test process can end.
    fakeTsc?.destroy();
    if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) {
      const stopped = new Promise<void>((resolve) => { supervisor?.once('exit', () => resolve()); });
      supervisor.kill('SIGTERM');
      await Promise.race([stopped, sleep(subprocessTimeoutMs)]);
      if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGKILL');
    }
    controlServer.close();
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('nodemon config launches the dedicated internal worker entry', () => {
  const nodemonConfigSource = fs.readFileSync(
    path.resolve(__dirname, '..', '..', 'nodemon.json'),
    'utf8',
  );
  assert.match(nodemonConfigSource, /"exec"\s*:\s*"node dist\/cli\/botEntry\.js"/);
  assert.doesNotMatch(nodemonConfigSource, /dist\/cli\.js bot/);
});

interface HotSttFixture {
  projectRoot: string;
  launchRoot: string;
  homeDirectory: string;
  dataDir: string;
  emptyBinDirectory: string;
  copiedDist: string;
  recordPath: string;
  sidecarIdentity: ExternalProcessIdentity;
}

/**
 * @description A copy of `dist` with a fake `tsc` (one clean compile) and a fake `nodemon` that prints the speech-engine owner it
 * was handed, plus a data dir whose speech sidecar is running and recorded the way an earlier worker leaves it. The test process
 * is the sidecar's owner, so only a supervisor's shutdown can end it. The sidecar goes into `startedSidecars` before anything can
 * fail, so the caller's `finally` always reaches it.
 */
async function prepareHotSttFixture(
  temporaryRoot: string,
  startedSidecars: ExternalProcessIdentity[],
): Promise<HotSttFixture> {
  const projectRoot = path.join(temporaryRoot, 'telegram-code');
  const launchRoot = path.join(temporaryRoot, 'projects');
  const homeDirectory = path.join(temporaryRoot, 'home');
  const dataDir = path.join(temporaryRoot, 'data');
  const emptyBinDirectory = path.join(temporaryRoot, 'empty-bin');
  const localBinDirectory = path.join(projectRoot, 'node_modules', '.bin');
  const copiedDist = path.join(projectRoot, 'dist');
  const fakeSidecarPath = path.join(__dirname, 'fixtures', 'fakeSttSidecar.cjs');
  const sttRoot = path.join(dataDir, 'stt');
  const recordPath = path.join(sttRoot, 'sidecar.json');
  fs.mkdirSync(localBinDirectory, { recursive: true });
  fs.mkdirSync(launchRoot, { recursive: true });
  fs.mkdirSync(homeDirectory, { recursive: true });
  fs.mkdirSync(emptyBinDirectory, { recursive: true });
  fs.mkdirSync(sttRoot, { recursive: true });
  fs.cpSync(path.resolve(__dirname, '..', '..', 'dist'), copiedDist, { recursive: true });
  fs.writeFileSync(
    path.join(localBinDirectory, 'tsc'),
    [
      "const fs = require('fs');",
      "const path = require('path');",
      "fs.writeFileSync(path.join(process.cwd(), 'dist', 'cli', 'botEntry.js'), '');",
      "process.stdout.write('Found 0 errors. Watching for file changes.\\n');",
      'setInterval(() => {}, 1000);',
      "process.on('SIGTERM', () => process.exit(0));",
    ].join('\n'),
  );
  // The worker stand-in takes the data dir's lock the way the bot does (its own pid, the supervisor's bot token — none here), under
  // a host name that is not this one's (the host was renamed while they ran), and keeps it after its SIGINT until the supervisor
  // removed the sidecar record (bounded): the supervisor tidies up while its worker still holds the lock.
  const workerLock = { cwd: projectRoot, startedAt: new Date().toISOString(), tokenHash: 'no-token', hostname: 'renamed-host', pidNamespace: fs.existsSync('/proc/self/ns/pid') ? fs.readlinkSync('/proc/self/ns/pid') : undefined };
  fs.writeFileSync(
    path.join(localBinDirectory, 'nodemon'),
    [
      "const fs = require('fs');",
      `const lockPath = ${JSON.stringify(path.join(dataDir, 'instance.lock'))};`,
      `const recordPath = ${JSON.stringify(recordPath)};`,
      `fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ...${JSON.stringify(workerLock)} }));`,
      "process.stdout.write('FAKE_NODEMON_STARTED OWNER_PID=' + process.env.CHARNESS_STT_OWNER_PID + ' OWNER_TOKEN=' + process.env.CHARNESS_STT_OWNER_START_TOKEN + ' SUPERVISOR_PID=' + process.env.CHARNESS_HOT_SUPERVISOR_PID + '\\n');",
      'setInterval(() => {}, 1000);',
      "process.on('SIGINT', () => {",
      '  const releaseAtMs = Date.now() + 5000;',
      "  const release = () => { if (fs.existsSync(recordPath) && Date.now() < releaseAtMs) { setTimeout(release, 25); return; } fs.rmSync(lockPath, { force: true }); process.exit(0); };",
      '  release();',
      '});',
    ].join('\n'),
  );

  const ownerIdentity = getProcessIdentity(process.pid);
  assert.ok(ownerIdentity);
  const sidecarIdentity = await startExternallyParentedProcess(
    process.execPath,
    [fakeSidecarPath, '--ready-file', path.join(sttRoot, 'ready.json'), '--record-file', recordPath, '--owner-pid', process.pid.toString(), '--owner-start-token', ownerIdentity.startToken, '--config-hash', 'hot-test-hash'],
    { ...process.env, CHARNESS_STT_SIDECAR_TOKEN: 'hot-test-token' },
  );
  startedSidecars.push(sidecarIdentity);
  const recordDeadlineMs = Date.now() + subprocessTimeoutMs;
  while (!fs.existsSync(recordPath) && Date.now() < recordDeadlineMs) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(fs.existsSync(recordPath), 'the sidecar recorded itself');
  return { projectRoot, launchRoot, homeDirectory, dataDir, emptyBinDirectory, copiedDist, recordPath, sidecarIdentity };
}

/**
 * @description Start the copied `charness hot` the way an operator does, collecting both streams into one text. It leads a process
 * group of its own, so a test that fails half-way can end it with its watchers (`stopHotSupervisorGroup`).
 */
function startHotSupervisor(fixture: HotSttFixture): { supervisor: ChildProcess; getOutput: () => string; exited: Promise<number | null> } {
  const supervisor = spawn(process.execPath, [path.join(fixture.copiedDist, 'cli.js'), 'hot'], {
    cwd: fixture.launchRoot,
    env: { DATA_DIR: fixture.dataDir, HOME: fixture.homeDirectory, NODE_PATH: path.resolve(__dirname, '..', '..', 'node_modules'), PATH: fixture.emptyBinDirectory },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  supervisor.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  supervisor.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const exited = new Promise<number | null>((resolve) => supervisor.once('exit', (code) => resolve(code)));
  return { supervisor, getOutput: () => output, exited };
}

/** @description End a supervisor started by `startHotSupervisor` and every watcher it started; quiet when they are gone. */
function stopHotSupervisorGroup(supervisor: ChildProcess): void {
  if (!supervisor.pid) return;
  try {
    process.kill(-supervisor.pid, 'SIGKILL');
  } catch {
    // The group already ended.
  }
}

test('hot supervisor hands its worker the speech-engine owner env, and stops the recorded sidecar when it shuts down — while its worker, recorded under another host name, still holds the lock', async () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-hot-stt-'));
  const startedSidecars: ExternalProcessIdentity[] = [];

  try {
    const fixture = await prepareHotSttFixture(temporaryRoot, startedSidecars);
    const { sidecarIdentity } = fixture;
    const { supervisor, getOutput, exited } = startHotSupervisor(fixture);

    const deadlineMs = Date.now() + subprocessTimeoutMs;
    while (!getOutput().includes('FAKE_NODEMON_STARTED') && Date.now() < deadlineMs) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(supervisor.pid && getOutput().includes('FAKE_NODEMON_STARTED'), getOutput());
    const supervisorIdentity = getProcessIdentity(supervisor.pid);
    assert.ok(supervisorIdentity);
    assert.match(getOutput(), new RegExp(`FAKE_NODEMON_STARTED OWNER_PID=${supervisor.pid} OWNER_TOKEN=${supervisorIdentity.startToken}`));
    assert.ok(checkIsProcessIdentityCurrent(sidecarIdentity), 'the worker starting does not touch a sidecar');

    supervisor.kill('SIGTERM');
    assert.equal(await exited, 0, getOutput());
    assert.equal(checkIsProcessIdentityCurrent(sidecarIdentity), false, 'the supervisor\'s shutdown stopped the recorded sidecar');
    assert.equal(fs.existsSync(fixture.recordPath), false, 'and removed its record');
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'instance.lock')), false, 'the worker held the lock until then');
  } finally {
    for (const sidecar of startedSidecars) if (checkIsProcessIdentityCurrent(sidecar)) process.kill(sidecar.pid, 'SIGKILL');
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('hot supervisor re-executes itself after the host was renamed: its own hold, under the old host name, does not refuse it', { skip: typeof process.execve !== 'function' }, async () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-hot-rename-'));
  const startedSidecars: ExternalProcessIdentity[] = [];
  const startedSupervisors: ChildProcess[] = [];

  try {
    const fixture = await prepareHotSttFixture(temporaryRoot, startedSidecars);
    const { supervisor, getOutput, exited } = startHotSupervisor(fixture);
    startedSupervisors.push(supervisor);
    const countWorkerStarts = (): number => getOutput().split('FAKE_NODEMON_STARTED').length - 1;
    const waitForWorkerStarts = async (count: number): Promise<void> => {
      const deadlineMs = Date.now() + subprocessTimeoutMs;
      while (countWorkerStarts() < count && Date.now() < deadlineMs) await sleep(25);
      assert.equal(countWorkerStarts(), count, getOutput());
    };
    await waitForWorkerStarts(1);
    assert.match(getOutput(), new RegExp(`SUPERVISOR_PID=${supervisor.pid}\\n`), 'its worker is handed the supervisor\'s pid');
    const holdPath = path.join(fixture.dataDir, 'instance.hold');
    const hold = JSON.parse(fs.readFileSync(holdPath, 'utf8'));
    assert.equal(hold.pid, supervisor.pid);
    fs.writeFileSync(holdPath, JSON.stringify({ ...hold, hostname: 'host-before-rename' }));

    assert.ok(supervisor.pid);
    process.kill(supervisor.pid, 'SIGUSR2');
    await waitForWorkerStarts(2);
    assert.doesNotMatch(getOutput(), /belongs to the running instance/, 'the re-executed supervisor is not refused by its own hold');
    assert.equal(JSON.parse(fs.readFileSync(holdPath, 'utf8')).pid, supervisor.pid, 'the same pid holds the data dir again');

    supervisor.kill('SIGTERM');
    assert.equal(await exited, 0, getOutput());
    assert.equal(fs.existsSync(holdPath), false, 'released at exit');
  } finally {
    for (const supervisor of startedSupervisors) stopHotSupervisorGroup(supervisor);
    for (const sidecar of startedSidecars) if (checkIsProcessIdentityCurrent(sidecar)) process.kill(sidecar.pid, 'SIGKILL');
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('hot supervisor refuses a data dir another running instance holds, before it writes there or touches its sidecar', async () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-hot-held-'));
  const startedSidecars: ExternalProcessIdentity[] = [];
  const startedSupervisors: ChildProcess[] = [];

  try {
    const fixture = await prepareHotSttFixture(temporaryRoot, startedSidecars);
    const { sidecarIdentity } = fixture;
    // The running instance: this test process holds the data dir's lock, under another bot's token.
    writeLiveInstanceLock(fixture.dataDir, process.pid);
    const entriesBefore = fs.readdirSync(fixture.dataDir).sort();
    const { supervisor, getOutput, exited } = startHotSupervisor(fixture);
    startedSupervisors.push(supervisor);
    const exitCode = await Promise.race([exited, sleep(subprocessTimeoutMs).then(() => 'hung' as const)]);

    assert.equal(exitCode, 1, getOutput());
    assert.match(getOutput(), new RegExp(`charness hot: .* belongs to the running instance pid ${process.pid} \\(its instance\\.lock\\); this supervisor does not start on it`));
    assert.doesNotMatch(getOutput(), /FAKE_NODEMON_STARTED/, 'no worker was started');
    assert.deepEqual(fs.readdirSync(fixture.dataDir).sort(), entriesBefore, 'nothing was written into the held data dir (no hot-supervisor.json)');
    assert.ok(checkIsProcessIdentityCurrent(sidecarIdentity), 'the running instance\'s sidecar still runs');
    assert.ok(fs.existsSync(fixture.recordPath), 'and its record is in place');
  } finally {
    for (const supervisor of startedSupervisors) stopHotSupervisorGroup(supervisor);
    for (const sidecar of startedSidecars) if (checkIsProcessIdentityCurrent(sidecar)) process.kill(sidecar.pid, 'SIGKILL');
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
