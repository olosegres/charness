/**
 * @description The install job manager: it launches the detached job (or attaches to a running one), forwards
 * every progress report, ends on the job's own `done` / `failed` line, never retries, and notices a job that
 * vanished. The logic runs on in-memory dependencies; one case drives a REAL detached process through the
 * production process host.
 */

import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync } from 'node:child_process';
import { signalExternallyHostedProcess, startExternallyParentedProcess, type ExternalProcessIdentity } from '../installManager';
import { heldDataDirCacheMs } from '../dataDirFs';
import { createInstanceLockArguments, getOwnInstanceLock, releaseLock, tryAcquireLock } from '../instanceLock';
import { getSttPaths, isGigaamInstalling, missingPythonToolError, readSttInstallProgress, type SttInstallProgress } from '../stt/sttInstall';
import {
  createDefaultSttInstallJobDeps,
  createSttInstallJobManager,
  getSttInstallEntryPath,
  type SttInstallJobDeps,
} from '../stt/sttAutoInstall';

const fakeEntryPath = path.join(__dirname, 'fixtures', 'fakeSttInstallEntry.cjs');

let dataDir = '';
const launchedIdentities: ExternalProcessIdentity[] = [];

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-auto-install-'));
});

afterEach(() => {
  for (const identity of launchedIdentities.splice(0)) signalExternallyHostedProcess(identity, 'SIGKILL');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const downloading: SttInstallProgress = { phase: 'downloadingModel', detail: '50/216 MB', bytesDownloaded: 50 };
const done: SttInstallProgress = { phase: 'done', detail: '', bytesDownloaded: 216 };

/** In-memory dependencies: `progressScript` is what each poll reads; `isInstalling` is read as a flag. */
function createFakeDeps(progressScript: Array<SttInstallProgress | null>, overrides: Partial<SttInstallJobDeps> = {}) {
  const calls = { launched: [] as string[][], cleared: 0, logs: [] as string[] };
  let pollIndex = 0;
  const state = { isInstalling: false, isLaunchedAlive: true };
  const deps: SttInstallJobDeps = {
    launchEntry: async (extraArgs) => {
      calls.launched.push(extraArgs);
      state.isInstalling = true;
      return { pid: 1, startToken: 't' };
    },
    checkIsLaunchedAlive: () => state.isLaunchedAlive,
    checkIsInstalling: () => state.isInstalling,
    readProgress: () => {
      const progress = progressScript[Math.min(pollIndex, progressScript.length - 1)] ?? null;
      pollIndex++;
      // A finished job has released its lock.
      if (progress && (progress.phase === 'done' || progress.phase === 'failed')) state.isInstalling = false;
      return progress;
    },
    clearProgress: () => { calls.cleared++; },
    sleep: async () => {},
    pollIntervalMs: 0,
    log: (line) => calls.logs.push(line),
    ...overrides,
  };
  return { deps, calls, state };
}

test('start launches the job once, forwards every report in order and resolves with the final one', async () => {
  const { deps, calls } = createFakeDeps([
    { phase: 'creatingEnvironment', detail: '', bytesDownloaded: 0 },
    downloading,
    done,
  ]);
  const reports: SttInstallProgress[] = [];
  const result = await createSttInstallJobManager(deps).start({ reportTo: (progress) => { reports.push(progress); } });
  assert.deepEqual(result, done);
  assert.deepEqual(reports.map((report) => report.phase), ['creatingEnvironment', 'downloadingModel', 'done']);
  assert.deepEqual(calls.launched, [[]]);
  assert.equal(calls.cleared, 1, 'the previous run\'s progress is cleared before the job starts');
});

test('success spawns nothing else: the engine starts with the next voice, not with the install', async () => {
  const { deps, calls } = createFakeDeps([done]);
  await createSttInstallJobManager(deps).start({ reportTo: () => {} });
  assert.equal(calls.launched.length, 1, 'only the install job was launched');
});

test('force is passed to the job', async () => {
  const { deps, calls } = createFakeDeps([done]);
  await createSttInstallJobManager(deps).start({ reportTo: () => {}, force: true });
  assert.deepEqual(calls.launched, [['--force']]);
});

test('a second start while one runs attaches to it — one launch, both reporters hear the end', async () => {
  const gate: { release: () => void } = { release: () => {} };
  const waitForRelease = new Promise<void>((resolve) => { gate.release = resolve; });
  let polls = 0;
  const { deps, calls } = createFakeDeps([downloading, done], {
    sleep: async () => { if (polls++ === 0) await waitForRelease; },
  });
  const manager = createSttInstallJobManager(deps);
  const heardByFirst: string[] = [];
  const heardBySecond: string[] = [];
  const first = manager.start({ reportTo: (progress) => { heardByFirst.push(progress.phase); } });
  const second = manager.start({ reportTo: (progress) => { heardBySecond.push(progress.phase); } });
  gate.release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(firstResult, done);
  assert.strictEqual(secondResult, firstResult);
  assert.equal(calls.launched.length, 1);
  assert.deepEqual(heardByFirst, heardBySecond);
  assert.equal(heardBySecond.at(-1), 'done');
});

test('after the job ends, the next start launches a fresh one', async () => {
  const { deps, calls } = createFakeDeps([done]);
  const manager = createSttInstallJobManager(deps);
  await manager.start({ reportTo: () => {} });
  await manager.start({ reportTo: () => {} });
  assert.equal(calls.launched.length, 2);
});

test('a failure is reported once with the error and the log tail, and the job is not relaunched', async () => {
  const failed: SttInstallProgress = { phase: 'failed', detail: '', bytesDownloaded: 0, error: 'the model check failed', logTail: ['boom'] };
  const { deps, calls } = createFakeDeps([downloading, failed]);
  const reports: SttInstallProgress[] = [];
  const result = await createSttInstallJobManager(deps).start({ reportTo: (progress) => { reports.push(progress); } });
  assert.deepEqual(result, failed);
  assert.deepEqual(reports.at(-1)?.logTail, ['boom']);
  assert.equal(calls.launched.length, 1, 'no retry loop');
});

test('the result is handed on only once the job released its lock: a start right after a failure launches a fresh job, not the ended one', async () => {
  const failed: SttInstallProgress = { phase: 'failed', detail: '', bytesDownloaded: 0, error: 'uv venv failed (exit 3)', logTail: [] };
  let lockLooksLeft = 0;
  const { deps, calls, state } = createFakeDeps([failed, done]);
  const readScripted = deps.readProgress;
  // The job wrote its last line, and its lock is still there for three more looks (the job's `finally` has not run yet).
  deps.readProgress = () => {
    const progress = readScripted();
    if (progress?.phase === 'failed') lockLooksLeft = 3;
    return progress;
  };
  deps.checkIsInstalling = () => {
    if (lockLooksLeft === 0) return state.isInstalling;
    lockLooksLeft--;
    return true;
  };
  const manager = createSttInstallJobManager(deps);
  assert.deepEqual(await manager.start({ reportTo: () => {} }), failed);
  assert.equal(lockLooksLeft, 0, 'the failure was handed on after the lock went');
  assert.deepEqual(await manager.start({ reportTo: () => {} }), done, 'the retry ran a job of its own');
  assert.equal(calls.launched.length, 2, 'the retry launched a fresh job instead of attaching to the ended one');
});

test('re-attach after a reload: a job already running is not launched again, only polled', async () => {
  const { deps, calls, state } = createFakeDeps([downloading, done]);
  state.isInstalling = true;
  const reports: string[] = [];
  const result = await createSttInstallJobManager(deps).start({ reportTo: (progress) => { reports.push(progress.phase); } });
  assert.deepEqual(result, done);
  assert.deepEqual(calls.launched, []);
  assert.equal(calls.cleared, 0, 'the running job\'s progress is left alone');
  assert.deepEqual(reports, ['downloadingModel', 'done']);
});

test('a job that vanishes without a result is reported as failed — also when it wrote its last line just before leaving', async () => {
  const lost = createFakeDeps([downloading], {});
  lost.state.isInstalling = true;
  lost.deps.launchEntry = async () => ({ pid: 1, startToken: 't' });
  let polls = 0;
  lost.deps.checkIsInstalling = () => polls++ < 2;
  lost.deps.checkIsLaunchedAlive = () => false;
  const reports: SttInstallProgress[] = [];
  const result = await createSttInstallJobManager(lost.deps).start({ reportTo: (progress) => { reports.push(progress); } });
  assert.equal(result.phase, 'failed');
  assert.match(result.error ?? '', /ended without a result/);
  assert.equal(reports.at(-1)?.phase, 'failed');

  // The terminal line lands between the poll and the liveness check.
  let reads = 0;
  const lateLine = createFakeDeps([], {
    readProgress: () => (reads++ < 1 ? downloading : done),
    checkIsInstalling: () => false,
    checkIsLaunchedAlive: () => false,
  });
  assert.deepEqual(await createSttInstallJobManager(lateLine.deps).start({ reportTo: () => {} }), done);
});

test('a launch that fails is a failed report, not a hang', async () => {
  const { deps } = createFakeDeps([], {
    launchEntry: async () => { throw new Error('spawn ENOENT'); },
  });
  const reports: SttInstallProgress[] = [];
  const result = await createSttInstallJobManager(deps).start({ reportTo: (progress) => { reports.push(progress); } });
  assert.equal(result.phase, 'failed');
  assert.match(result.error ?? '', /could not be started: spawn ENOENT/);
  assert.deepEqual(reports, [result]);
});

test('a reporter that throws never stops the job or the other reporters', async () => {
  const { deps, calls } = createFakeDeps([downloading, done]);
  const manager = createSttInstallJobManager(deps);
  const heard: string[] = [];
  const result = manager.start({ reportTo: () => { throw new Error('telegram is down'); } });
  void manager.start({ reportTo: (progress) => { heard.push(progress.phase); } });
  assert.deepEqual(await result, done);
  assert.deepEqual(heard, ['downloadingModel', 'done']);
  assert.ok(calls.logs.some((line) => line.includes('install report failed: telegram is down')));
});

test('production wiring: a real detached job is launched, followed through its progress file and ends on done', { timeout: 30_000 }, async () => {
  const productionDeps = createDefaultSttInstallJobDeps(() => dataDir);
  // The job writes its next line only after the previous phase was reported (an ack file per phase), so every phase must be seen
  // however late the poller runs — a free-running job outran a poller starved on a busy machine and skipped the first phase.
  const ackDir = fs.mkdtempSync(path.join(dataDir, 'acks-'));
  const deps: SttInstallJobDeps = {
    ...productionDeps,
    launchEntry: async () => {
      const identity = await startExternallyParentedProcess(process.execPath, [fakeEntryPath, dataDir, 'done', '--step-ms', '150', '--ack-dir', ackDir], process.env);
      launchedIdentities.push(identity);
      return identity;
    },
    pollIntervalMs: 60,
    log: () => {},
  };
  const reports: SttInstallProgress[] = [];
  const result = await createSttInstallJobManager(deps).start({ reportTo: (progress) => { reports.push(progress); fs.writeFileSync(path.join(ackDir, progress.phase), ''); } });
  assert.equal(result.phase, 'done');
  assert.deepEqual([...new Set(reports.map((report) => report.phase))], ['creatingEnvironment', 'installingPackages', 'downloadingModel', 'done']);
  assert.equal(fs.readFileSync(getSttPaths(dataDir).progressFile, 'utf8').trim().split('\n').length, 4, 'the job\'s own lines are what was followed');
});

test('production wiring: a real job that dies without a result is a failed report; one that fails keeps its tail', { timeout: 30_000 }, async () => {
  const run = async (outcome: string): Promise<SttInstallProgress> => {
    // The previous fake releases its lock a moment after its last line; a start in that gap would attach to it.
    const deadlineMs = Date.now() + 5_000;
    while (isGigaamInstalling(dataDir) && Date.now() < deadlineMs) await new Promise((resolve) => setTimeout(resolve, 20));
    const deps: SttInstallJobDeps = {
      ...createDefaultSttInstallJobDeps(() => dataDir),
      launchEntry: async () => {
        const identity = await startExternallyParentedProcess(process.execPath, [fakeEntryPath, dataDir, outcome, '--step-ms', '100'], process.env);
        launchedIdentities.push(identity);
        return identity;
      },
      pollIntervalMs: 60,
      log: () => {},
    };
    return createSttInstallJobManager(deps).start({ reportTo: () => {} });
  };
  const failed = await run('failed');
  assert.equal(failed.phase, 'failed');
  assert.deepEqual(failed.logTail, ['line one', 'line two']);

  const vanished = await run('vanish');
  assert.equal(vanished.phase, 'failed');
  assert.match(vanished.error ?? '', /ended without a result/);
});

/** @description Every file under `directory` with its content: what a job that may not write there must leave as it was. */
function readDirectorySnapshot(directory: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    const entryPath = path.join(entry.parentPath, entry.name);
    snapshot[path.relative(directory, entryPath)] = entry.isFile() ? fs.readFileSync(entryPath, 'utf8') : '<dir>';
  }
  return snapshot;
}

/**
 * @description Run `body` while this test process is the running instance of `dataDir` (it holds the lock, the way the bot does)
 * and `PATH` and `HOME` name an empty folder, so the real job's install plan fails at once (no uv, no python3 — the plan also looks
 * in `~/.local/bin`) instead of downloading.
 */
async function runAsInstanceWithEmptyPath(body: () => Promise<void>): Promise<void> {
  const savedDataDir = process.env.DATA_DIR;
  const savedPath = process.env.PATH;
  const savedHome = process.env.HOME;
  const emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-empty-path-'));
  process.env.DATA_DIR = dataDir;
  try {
    assert.equal(tryAcquireLock().ok, true, 'the test process holds the data dir like the running bot');
    process.env.PATH = emptyPathDir;
    process.env.HOME = emptyPathDir;
    await body();
  } finally {
    process.env.PATH = savedPath;
    process.env.HOME = savedHome;
    releaseLock();
    if (savedDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedDataDir;
    fs.rmSync(emptyPathDir, { recursive: true, force: true });
  }
}

test('the real install job the running instance starts may write its data dir: it fails on its own install plan, not on the data-dir guard', { timeout: 30_000 }, async () => {
  await runAsInstanceWithEmptyPath(async () => {
    const deps: SttInstallJobDeps = { ...createDefaultSttInstallJobDeps(() => dataDir), pollIntervalMs: 60, log: () => {} };
    const result = await createSttInstallJobManager(deps).start({ reportTo: () => {} });
    assert.equal(result.phase, 'failed');
    assert.equal(result.error, missingPythonToolError, 'the job wrote the plan\'s own error (no uv, no python3) into the data dir');
  });
});

/** @description Poll until `filePath` exists, failing after `timeoutMs`. */
async function waitForFile(filePath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    assert.ok(Date.now() < deadline, `${filePath} never appeared`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('the real install job keeps writing its data dir across a reload of the bot: a new lock with the same bot token, another pid and start', { timeout: 30_000 }, async () => {
  await runAsInstanceWithEmptyPath(async () => {
    const toolDir = process.env.PATH ?? '';
    const sleepBinary = fs.existsSync('/bin/sleep') ? '/bin/sleep' : '/usr/bin/sleep';
    const stepStartedFile = path.join(toolDir, 'step-started');
    const stepMayEndFile = path.join(toolDir, 'step-may-end');
    // The first step of the uv plan: it says it started, waits for the test to reload the bot, then fails with its own code.
    fs.writeFileSync(path.join(toolDir, 'uv'), [
      '#!/bin/sh',
      `: > '${stepStartedFile}'`,
      `while [ ! -e '${stepMayEndFile}' ]; do ${sleepBinary} 0.05; done`,
      'exit 3',
      '',
    ].join('\n'), { mode: 0o755 });
    const reloadedInstance = spawn(sleepBinary, ['60'], { stdio: 'ignore' });
    try {
      const deps: SttInstallJobDeps = { ...createDefaultSttInstallJobDeps(() => dataDir), pollIntervalMs: 60, log: () => {} };
      const resultPromise = createSttInstallJobManager(deps).start({ reportTo: () => {} });
      await waitForFile(stepStartedFile, 20_000);
      // The reload: the old instance leaves, the new one takes the data dir with the same bot token under another pid and start.
      const oldLock = JSON.parse(fs.readFileSync(path.join(dataDir, 'instance.lock'), 'utf8'));
      releaseLock();
      assert.ok(reloadedInstance.pid !== undefined);
      fs.writeFileSync(path.join(dataDir, 'instance.lock'), JSON.stringify({ ...oldLock, pid: reloadedInstance.pid, startedAt: new Date(Date.now() + 1000).toISOString() }));
      // The step ends only after the guard's per-folder answer from before the reload has expired: its next writes read the new lock.
      await new Promise((resolve) => setTimeout(resolve, heldDataDirCacheMs * 2));
      fs.writeFileSync(stepMayEndFile, '');
      const result = await resultPromise;
      assert.equal(result.phase, 'failed');
      assert.match(result.error ?? '', /^uv venv failed \(exit 3\)$/, 'the step\'s own error, written into the data dir after the reload');
      assert.equal(fs.existsSync(getSttPaths(dataDir).lockDir), false, 'the job removed its install lock after the reload');
    } finally {
      reloadedInstance.kill('SIGKILL');
    }
  });
});

/**
 * @description Stand in for the bot's reload between launching the job and its first line: the lock it handed the job is gone, a
 * live process (a `sleep` the caller ends) holds the data dir under `tokenHash` with a later start.
 */
function replaceInstanceLock(livePid: number, tokenHash: string): void {
  const oldLock = JSON.parse(fs.readFileSync(path.join(dataDir, 'instance.lock'), 'utf8'));
  releaseLock();
  fs.writeFileSync(path.join(dataDir, 'instance.lock'), JSON.stringify({ ...oldLock, pid: livePid, tokenHash, startedAt: new Date(Date.now() + 1000).toISOString() }));
}

test('the real install job claims the data dir when the bot reloaded before its first line: a later lock of the same bot', { timeout: 30_000 }, async () => {
  await runAsInstanceWithEmptyPath(async () => {
    const sleepBinary = fs.existsSync('/bin/sleep') ? '/bin/sleep' : '/usr/bin/sleep';
    const reloadedInstance = spawn(sleepBinary, ['60'], { stdio: 'ignore' });
    try {
      const handedLock = getOwnInstanceLock();
      assert.ok(handedLock && reloadedInstance.pid !== undefined);
      replaceInstanceLock(reloadedInstance.pid, handedLock.tokenHash);
      const job = spawnSync(process.execPath, [getSttInstallEntryPath(), dataDir, ...createInstanceLockArguments(handedLock)], { env: process.env, encoding: 'utf8', timeout: 20_000 });
      assert.equal(job.status, 1, job.stderr);
      assert.equal(readSttInstallProgress(dataDir)?.error, missingPythonToolError, 'the job ran its plan and wrote its own error into the data dir');
    } finally {
      reloadedInstance.kill('SIGKILL');
    }
  });
});

test('the real install job claims the data dir when its first line runs between two hot workers: no lock there', { timeout: 30_000 }, async () => {
  await runAsInstanceWithEmptyPath(async () => {
    const handedLock = getOwnInstanceLock();
    assert.ok(handedLock);
    fs.rmSync(path.join(dataDir, 'instance.lock'));
    const job = spawnSync(process.execPath, [getSttInstallEntryPath(), dataDir, ...createInstanceLockArguments(handedLock)], { env: process.env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(job.status, 1, job.stderr);
    assert.equal(readSttInstallProgress(dataDir)?.error, missingPythonToolError, 'the job ran its plan and wrote its own error into the data dir');
  });
});

test('the real install job installs nothing and exits with its own code when the data dir is not the handed instance\'s any more: another bot holds it', { timeout: 30_000 }, async () => {
  await runAsInstanceWithEmptyPath(async () => {
    const sleepBinary = fs.existsSync('/bin/sleep') ? '/bin/sleep' : '/usr/bin/sleep';
    const otherInstance = spawn(sleepBinary, ['60'], { stdio: 'ignore' });
    try {
      const handedLock = getOwnInstanceLock();
      assert.ok(handedLock && otherInstance.pid !== undefined);
      replaceInstanceLock(otherInstance.pid, 'eeeeeeeeeeee');
      const before = readDirectorySnapshot(dataDir);
      const job = spawnSync(process.execPath, [getSttInstallEntryPath(), dataDir, ...createInstanceLockArguments(handedLock)], { env: process.env, encoding: 'utf8', timeout: 20_000 });
      assert.equal(job.status, 4, job.stderr);
      assert.match(job.stderr, /is not held by the instance that started this job/);
      assert.deepEqual(readDirectorySnapshot(dataDir), before, 'nothing written');
    } finally {
      otherInstance.kill('SIGKILL');
    }
  });
});

test('the real install job installs nothing and exits with its own code when another host took the data dir in the reload gap (a shared disk)', { timeout: 30_000 }, async () => {
  await runAsInstanceWithEmptyPath(async () => {
    const handedLock = getOwnInstanceLock();
    assert.ok(handedLock);
    const oldLock = JSON.parse(fs.readFileSync(path.join(dataDir, 'instance.lock'), 'utf8'));
    releaseLock();
    // The same bot's lock written by another host: its pid names no process here and its start stamp is of another machine's boot
    // (left out: a stamp of this boot would mark it as written here). The write guard counts it held.
    const { processStart: _ownProcessStart, ...otherHostLock } = oldLock;
    fs.writeFileSync(path.join(dataDir, 'instance.lock'), JSON.stringify({ ...otherHostLock, pid: 2 ** 22 - 1, hostname: `${os.hostname()}-other`, startedAt: new Date(Date.now() + 1000).toISOString() }));
    const before = readDirectorySnapshot(dataDir);
    const job = spawnSync(process.execPath, [getSttInstallEntryPath(), dataDir, ...createInstanceLockArguments(handedLock)], { env: process.env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(job.status, 4, job.stderr);
    assert.match(job.stderr, /is not held by the instance that started this job/);
    assert.deepEqual(readDirectorySnapshot(dataDir), before, 'nothing written');
  });
});

test('the real install job started without the instance\'s lock leaves a data dir a running instance holds unchanged', { timeout: 30_000 }, async () => {
  await runAsInstanceWithEmptyPath(async () => {
    const before = readDirectorySnapshot(dataDir);
    const job = spawnSync(process.execPath, [getSttInstallEntryPath(), dataDir], { env: process.env, encoding: 'utf8', timeout: 20_000 });
    assert.notEqual(job.status, 0, 'the job did not install');
    assert.deepEqual(readDirectorySnapshot(dataDir), before);
  });
});

test('the entry path resolves to the compiled job beside the module, or the build output from sources', () => {
  const entryPath = getSttInstallEntryPath();
  assert.ok(entryPath.endsWith(path.join('stt', 'sttInstallEntry.js')), entryPath);
});
