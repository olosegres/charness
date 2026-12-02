/**
 * @description Coverage for `src/instanceLock.ts` — single-instance lockfile.
 *
 * Tests the pure `tryAcquireLock` core (returns a structured result instead
 * of calling `process.exit`) so we can assert against the failure shape
 * without spawning a child. The `acquireLock` user-facing wrapper layers
 * stderr + exit on top of this and is exercised indirectly via the
 * integration tests for `runBot`.
 *
 * Each test runs against an isolated `DATA_DIR` under a tmp dir to avoid
 * touching the developer's real `~/.charness/instance.lock`.
 */

import { test, beforeEach, afterEach, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import fsModule from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  tryAcquireLock,
  tryAcquireLockWithRetry,
  releaseLock,
  instanceLockFileName,
  readInstanceLockHolder,
  getOtherInstanceLockHolder,
  checkIsDataDirHeldByOtherInstance,
  waitForOtherInstanceToLeave,
  checkHoldsDataDir,
  claimDataDirForHotWorker,
  claimDataDirForInstanceJob,
  createInstanceLockArguments,
  getOwnInstanceLock,
  readInstanceLockArgument,
  holdDataDirForInstance,
  releaseDataDirHold,
  instanceHoldFileName,
  configDirHolderFileName,
  readConfigDirHolderDataDirectory,
} from '../instanceLock';
import { hotSupervisorPidEnvName } from '../legacyNames';
import { assertMayWriteAt, checkMayWriteAt, clearHeldDataDirCache, DataDirHeldError } from '../dataDirFs';
import { spawnSync } from 'child_process';
import * as crypto from 'crypto';

let tmpRoot: string;
let savedDataDir: string | undefined;
let savedToken: string | undefined;

/**
 * A pid in the very-high range where reuse is extremely unlikely on a fresh tmp filesystem within the duration of
 * a single test: 4194303, above the default pid_max on most kernels.
 */
const deadPid = 2 ** 22 - 1;

/** @description The lock file of this test's own data dir. */
function getTestLockPath(): string {
  return path.join(tmpRoot, instanceLockFileName);
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-lock-'));
  savedDataDir = process.env.DATA_DIR;
  savedToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.DATA_DIR = tmpRoot;
  process.env.TELEGRAM_BOT_TOKEN = 'unit-test-token-do-not-use';
});

afterEach(() => {
  releaseLock(); // best-effort, no-op if not held
  if (savedDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = savedDataDir;
  if (savedToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = savedToken;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('happy path: tryAcquireLock writes file with our pid and metadata', () => {
  const r = tryAcquireLock();
  assert.equal(r.ok, true);

  const lp = getTestLockPath();
  assert.equal(fs.existsSync(lp), true);
  const data = JSON.parse(fs.readFileSync(lp, 'utf8'));
  assert.equal(data.pid, process.pid);
  assert.equal(data.cwd, process.cwd());
  assert.match(data.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  // Token hash is the first 12 hex chars of SHA-256 — assert shape, not
  // contents (we don't want test brittleness if the algorithm changes).
  assert.match(data.tokenHash, /^[0-9a-f]{12}$/);
});

test('releaseLock removes the file we own', () => {
  const r = tryAcquireLock();
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(getTestLockPath()), true);

  releaseLock();
  assert.equal(fs.existsSync(getTestLockPath()), false);
});

test('releaseLock is a no-op when no lock file exists', () => {
  // Should not throw.
  releaseLock();
  assert.equal(fs.existsSync(getTestLockPath()), false);
});

test('releaseLock refuses to delete a lockfile owned by a different pid', () => {
  // Plant a foreign lockfile (some other live process owns it — we use pid 1
  // because init is always alive and unsignalable from non-root, which is
  // exactly the EPERM-means-alive case we want to exercise).
  const lp = getTestLockPath();
  fs.mkdirSync(path.dirname(lp), { recursive: true });
  fs.writeFileSync(
    lp,
    JSON.stringify({
      pid: 1,
      cwd: '/somewhere-else',
      startedAt: new Date().toISOString(),
      tokenHash: 'aaaaaaaaaaaa',
    }),
  );

  releaseLock();

  // Defensive: we shouldn't have nuked someone else's lock.
  assert.equal(fs.existsSync(lp), true);
});

test('second tryAcquireLock returns live-holder when first instance is still alive', () => {
  const r1 = tryAcquireLock();
  assert.equal(r1.ok, true);

  // Manually rewrite the lockfile to claim pid 1 (init) is the holder so the
  // second acquisition sees an alive-but-foreign owner. pid 1 is the standard
  // "always alive, never ours" sentinel; non-root processes cannot signal
  // it, which surfaces as EPERM in `process.kill(1, 0)` — our `isAlive`
  // helper treats EPERM as alive.
  fs.writeFileSync(
    getTestLockPath(),
    JSON.stringify({
      pid: 1,
      cwd: '/elsewhere',
      startedAt: '2026-01-01T00:00:00.000Z',
      tokenHash: 'bbbbbbbbbbbb',
    }),
  );

  const r2 = tryAcquireLock();
  assert.equal(r2.ok, false);
  if (r2.ok) return; // type narrow
  assert.equal(r2.reason, 'live-holder');
  if (r2.reason !== 'live-holder') return; // type narrow
  assert.equal(r2.holder.pid, 1);
  assert.equal(r2.holder.cwd, '/elsewhere');
});

test('stale lock (dead pid) is cleared and reclaimed on next tryAcquireLock', () => {
  // Plant a stale lockfile pointing at a guaranteed-dead pid.
  fs.mkdirSync(path.dirname(getTestLockPath()), { recursive: true });
  fs.writeFileSync(
    getTestLockPath(),
    JSON.stringify({
      pid: deadPid,
      cwd: '/long-gone',
      startedAt: '2020-01-01T00:00:00.000Z',
      tokenHash: 'cccccccccccc',
    }),
  );

  const r = tryAcquireLock();
  assert.equal(r.ok, true);

  // Lockfile should now name us, not the stale pid.
  const data = JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8'));
  assert.equal(data.pid, process.pid);
});

test('corrupted lockfile is treated as stale and reclaimed', () => {
  fs.mkdirSync(path.dirname(getTestLockPath()), { recursive: true });
  fs.writeFileSync(getTestLockPath(), '{not valid json');

  const r = tryAcquireLock();
  assert.equal(r.ok, true);

  const data = JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8'));
  assert.equal(data.pid, process.pid);
});

test('lockfile without a numeric pid is treated as stale', () => {
  fs.mkdirSync(path.dirname(getTestLockPath()), { recursive: true });
  fs.writeFileSync(getTestLockPath(), JSON.stringify({ pid: 'not-a-number' }));

  const r = tryAcquireLock();
  assert.equal(r.ok, true);
});

test('tokenHash is "no-token" when TELEGRAM_BOT_TOKEN is unset', () => {
  delete process.env.TELEGRAM_BOT_TOKEN;
  const r = tryAcquireLock();
  assert.equal(r.ok, true);

  const data = JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8'));
  assert.equal(data.tokenHash, 'no-token');
});

// ── A lock written in another pid namespace or on another host (the whole bot in a container, plan S8 C20) ──

/** The pid namespace this process runs in, as the lock records it. */
function readOwnPidNamespace(): string {
  return fs.readlinkSync('/proc/self/ns/pid');
}

/** A live process that is not this one — the parent of the test runner. */
const livePid = process.ppid;

function writeLock(fields: Record<string, string | number>): void {
  fs.mkdirSync(path.dirname(getTestLockPath()), { recursive: true });
  fs.writeFileSync(getTestLockPath(), JSON.stringify({ cwd: '/elsewhere', startedAt: '2026-01-01T00:00:00.000Z', tokenHash: 'dddddddddddd', ...fields }));
}

test('the lock records the hostname, the pid namespace and the config folder (beside the real env file)', () => {
  const configDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-lock-config-')));
  const savedEnvFile = process.env.ENV_FILE;
  process.env.ENV_FILE = path.join(configDirectory, '.env');
  fs.writeFileSync(process.env.ENV_FILE, '');
  try {
    assert.equal(tryAcquireLock().ok, true);
    const data = JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8'));
    assert.equal(data.hostname, os.hostname());
    assert.equal(data.pidNamespace, readOwnPidNamespace());
    assert.equal(data.configDirectory, configDirectory);
  } finally {
    if (savedEnvFile === undefined) delete process.env.ENV_FILE;
    else process.env.ENV_FILE = savedEnvFile;
    fs.rmSync(configDirectory, { recursive: true, force: true });
  }
});

test('same hostname, other pid namespace: the lock is stale even when its pid is alive here (a restarted container)', () => {
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: 'pid:[1]' });
  const r = tryAcquireLock();
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8')).pid, process.pid);
});

test('same hostname and pid namespace: today\'s probe — a live holder is refused', () => {
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  const r = tryAcquireLock();
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.reason, 'live-holder');
});

test('same hostname and pid namespace: a dead holder is taken over', () => {
  writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  assert.equal(tryAcquireLock().ok, true);
});

test('another hostname: refused without a probe, naming the holder\'s host — even when its pid is dead here', () => {
  writeLock({ pid: deadPid, hostname: 'other-host', pidNamespace: readOwnPidNamespace() });
  const r = tryAcquireLock();
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.reason, 'foreign-host');
  if (r.reason !== 'foreign-host') return;
  assert.equal(r.holder.hostname, 'other-host');
  assert.equal(r.lockPath, getTestLockPath());
  assert.equal(fs.existsSync(getTestLockPath()), true, 'the foreign lock is left in place');
});

test('a live or foreign holder is refused before anything is written beside its lock; a stale lock is replaced through the temp file', () => {
  const writeFileSync = fsModule.writeFileSync;
  const writtenPaths: string[] = [];
  // The module object itself: the namespace import above is a copy the code under test does not read.
  mock.method(fsModule, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    writtenPaths.push(args[0].toString());
    return writeFileSync(...args);
  });
  try {
    for (const holder of [{ pid: livePid, hostname: os.hostname() }, { pid: deadPid, hostname: 'other-host' }]) {
      writeLock({ ...holder, pidNamespace: readOwnPidNamespace() });
      const holderLock = fs.readFileSync(getTestLockPath(), 'utf8');
      writtenPaths.length = 0;
      assert.equal(tryAcquireLock().ok, false);
      assert.deepEqual(writtenPaths, [], `${holder.hostname}: nothing written`);
      assert.deepEqual(fs.readdirSync(tmpRoot), ['instance.lock']);
      assert.equal(fs.readFileSync(getTestLockPath(), 'utf8'), holderLock);
    }
    writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
    writtenPaths.length = 0;
    assert.equal(tryAcquireLock().ok, true);
    assert.deepEqual(writtenPaths.filter((writtenPath) => writtenPath.startsWith(tmpRoot)), [`${getTestLockPath()}.${process.pid}.tmp`]);
    assert.deepEqual(fs.readdirSync(tmpRoot), ['instance.lock']);
    assert.ok(writtenPaths.some((writtenPath) => path.basename(writtenPath).startsWith(configDirHolderFileName)), 'the instance record in its config folder');
  } finally {
    mock.restoreAll();
  }
});

test('a lock without the new fields keeps today\'s logic', () => {
  writeLock({ pid: livePid });
  const live = tryAcquireLock();
  assert.equal(live.ok, false);
  if (!live.ok) assert.equal(live.reason, 'live-holder');
  writeLock({ pid: deadPid });
  assert.equal(tryAcquireLock().ok, true);
});

// ── readInstanceLockHolder: who holds a data dir, read without touching it (the OpenCode server files' guard) ──

test('readInstanceLockHolder: a live holder here, one on another host, none for a dead, foreign-namespace, corrupt or missing lock — and it never clears a lock', () => {
  assert.equal(readInstanceLockHolder(tmpRoot), null, 'no lock');
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  assert.deepEqual(readInstanceLockHolder(tmpRoot), { pid: livePid, isOnThisHost: true, tokenHash: 'dddddddddddd', configDirectory: null, recordFileName: 'instance.lock' }, 'a lock that names no config folder');
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), configDirectory: '/srv/bot-config' });
  assert.equal(readInstanceLockHolder(tmpRoot)?.configDirectory, '/srv/bot-config');
  writeLock({ pid: deadPid, hostname: 'other-host', pidNamespace: readOwnPidNamespace() });
  assert.deepEqual(readInstanceLockHolder(tmpRoot), { pid: deadPid, isOnThisHost: false, tokenHash: 'dddddddddddd', configDirectory: null, recordFileName: 'instance.lock' }, 'another host: held, never probed');
  writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  assert.equal(readInstanceLockHolder(tmpRoot), null, 'a dead holder');
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: 'pid:[1]' });
  assert.equal(readInstanceLockHolder(tmpRoot), null, 'a restarted container');
  fs.writeFileSync(getTestLockPath(), '{not json');
  assert.equal(readInstanceLockHolder(tmpRoot), null, 'a corrupt lock');
  assert.equal(fs.readFileSync(getTestLockPath(), 'utf8'), '{not json', 'read-only: the lock is left as it was');
});

test('getOtherInstanceLockHolder / checkIsDataDirHeldByOtherInstance: held by another live process, not by this one or by nobody', () => {
  assert.equal(getOtherInstanceLockHolder(tmpRoot), null, 'no lock');
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false);
  writeLock({ pid: process.pid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  assert.equal(getOtherInstanceLockHolder(tmpRoot), null, 'this process is the instance');
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false);
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  assert.equal(getOtherInstanceLockHolder(tmpRoot)?.pid, livePid);
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true);
  writeLock({ pid: process.pid, hostname: 'other-host', pidNamespace: readOwnPidNamespace() });
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'the same pid, another start, on another host is another instance');
});

test('the lock this process took stays its own when the host is renamed under it; another start of the same pid elsewhere does not', () => {
  assert.equal(tryAcquireLock().ok, true);
  const ownLock = JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8'));
  fs.writeFileSync(getTestLockPath(), JSON.stringify({ ...ownLock, hostname: 'other-host' }));
  assert.equal(getOtherInstanceLockHolder(tmpRoot), null, 'the host name changed while the bot ran: still its own lock');
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false);
  assert.equal(checkHoldsDataDir(tmpRoot), true);
  fs.writeFileSync(getTestLockPath(), JSON.stringify({ ...ownLock, hostname: 'other-host', startedAt: '2000-01-01T00:00:00.000Z', processStart: 'another-start' }));
  assert.equal(getOtherInstanceLockHolder(tmpRoot)?.isOnThisHost, false, 'the same pid started at another time on another host');
  assert.equal(checkHoldsDataDir(tmpRoot), false);
  fs.writeFileSync(getTestLockPath(), JSON.stringify(ownLock));
  releaseLock();
  assert.equal(fs.existsSync(getTestLockPath()), false);
  writeLock({ pid: process.pid, hostname: 'other-host', pidNamespace: readOwnPidNamespace(), startedAt: ownLock.startedAt });
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'released: the old start no longer names this process');
});

test('a record this very process wrote (its pid and process start) is its own whatever host name it records: a kept lock is taken again, a hold stays its own', async () => {
  assert.equal(tryAcquireLock().ok, true);
  const ownLock = JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8'));
  assert.equal(typeof ownLock.processStart, 'string', 'the lock records when this process started');
  // The restarted image of a renamed host: the kept lock names the old host name.
  fs.writeFileSync(getTestLockPath(), JSON.stringify({ ...ownLock, hostname: 'host-before-rename' }));
  assert.deepEqual(tryAcquireLock(), { ok: true }, 'the bot is not refused by its own kept lock');

  releaseLock();
  holdDataDirForInstance(tmpRoot);
  try {
    const holdPath = path.join(tmpRoot, instanceHoldFileName);
    const ownHold = JSON.parse(fs.readFileSync(holdPath, 'utf8'));
    assert.equal(typeof ownHold.processStart, 'string');
    // The re-exec'd supervisor of a renamed host reads its own hold first.
    fs.writeFileSync(holdPath, JSON.stringify({ ...ownHold, hostname: 'host-before-rename' }));
    assert.equal(getOtherInstanceLockHolder(tmpRoot), null, 'its own hold');
    assert.equal(await waitForOtherInstanceToLeave(tmpRoot, { maxWaitMs: 0 }), null, 'nothing to wait for: the supervisor starts');
    assert.equal(checkHoldsDataDir(tmpRoot), true);
    fs.writeFileSync(holdPath, JSON.stringify({ ...ownHold, hostname: 'host-before-rename', processStart: 'another-start' }));
    assert.equal(getOtherInstanceLockHolder(tmpRoot)?.isOnThisHost, false, 'another start of the same pid on another host is not this process');
  } finally {
    releaseDataDirHold();
  }
});

test('a hot supervisor reads its worker\'s lock (same bot token, a live pid here, any host name) in the claimed data dir as its own, never another bot\'s', () => {
  const ownTokenHash = crypto.createHash('sha256').update('unit-test-token-do-not-use').digest('hex').slice(0, 12);
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), tokenHash: ownTokenHash });
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'before the claim');
  const otherDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-lock-other-'));
  try {
    claimDataDirForHotWorker(tmpRoot);
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false, 'its worker');
    assert.equal(checkHoldsDataDir(tmpRoot), true);
    fs.writeFileSync(path.join(otherDataDir, 'instance.lock'), fs.readFileSync(getTestLockPath()));
    assert.equal(checkIsDataDirHeldByOtherInstance(otherDataDir), true, 'the same token in another data dir');
    writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), tokenHash: 'eeeeeeeeeeee' });
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'another bot in the claimed data dir');
    writeLock({ pid: livePid, hostname: 'renamed-host', pidNamespace: readOwnPidNamespace(), tokenHash: ownTokenHash });
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false, 'its worker\'s lock still, after the host was renamed');
    writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), tokenHash: ownTokenHash });
    assert.equal(checkHoldsDataDir(tmpRoot), false, 'its worker is gone');
  } finally {
    claimDataDirForHotWorker(null);
    fs.rmSync(otherDataDir, { recursive: true, force: true });
  }
});

test('a job the instance started claims the data dir only with the instance\'s live lock it was handed or a later one of the same bot, then keeps it across a reload of that instance — same bot token, a live pid, only in that data dir', () => {
  const handedLock = { pid: livePid, startedAt: '2026-01-01T00:00:00.000Z', tokenHash: 'dddddddddddd' };
  const otherDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-lock-other-'));
  try {
    writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: '2025-12-12T00:00:00.000Z' });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), false, 'a lock older than the handed one: not that instance');
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true);
    writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: '2026-02-02T00:00:00.000Z', tokenHash: 'eeeeeeeeeeee' });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), false, 'a later lock of another bot');
    writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: handedLock.startedAt });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: { ...handedLock, pid: deadPid } }), false, 'the instance is gone');
    assert.equal(checkHoldsDataDir(tmpRoot), false, 'the instance is gone: the job holds nothing');
    writeLock({ pid: process.pid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: '2026-02-02T00:00:00.000Z' });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), true, 'the bot reloaded before the job\'s first line: a later lock of the same bot');
    claimDataDirForInstanceJob(null);

    // The job's first line runs while the bot reloads: no lock, its supervisor's hold.
    fs.rmSync(getTestLockPath());
    writeHold({ pid: livePid, tokenHash: handedLock.tokenHash, startedAt: '2025-12-12T00:00:00.000Z' });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), true, 'the same bot\'s hold between two workers');
    clearHeldDataDirCache();
    assert.equal(checkMayWriteAt(path.join(tmpRoot, 'stt')), true, 'the job writes under the hold');
    claimDataDirForInstanceJob(null);
    writeHold({ pid: livePid, tokenHash: 'eeeeeeeeeeee' });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), false, 'another bot\'s hold');
    writeHold({ pid: deadPid, tokenHash: handedLock.tokenHash });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), false, 'a hold a crash left behind');
    fs.rmSync(path.join(tmpRoot, instanceHoldFileName));

    writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: handedLock.startedAt });
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'before the claim');
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), true);
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false, 'the instance that started the job');
    fs.writeFileSync(path.join(otherDataDir, 'instance.lock'), fs.readFileSync(getTestLockPath()));
    assert.equal(checkIsDataDirHeldByOtherInstance(otherDataDir), true, 'the same lock in another data dir');
    writeLock({ pid: livePid, hostname: 'renamed-host', pidNamespace: readOwnPidNamespace(), startedAt: handedLock.startedAt });
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false, 'the instance\'s host was renamed while it ran');
    writeLock({ pid: process.pid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: '2026-03-03T00:00:00.000Z' });
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false, 'the bot reloaded: a new pid and start, the same bot token');
    writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: handedLock.startedAt, tokenHash: 'eeeeeeeeeeee' });
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'another bot in the claimed data dir');
    writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: handedLock.startedAt });
    assert.equal(checkHoldsDataDir(tmpRoot), false, 'the claimed instance\'s lock with a dead pid');
    assert.equal(claimDataDirForInstanceJob(null), false);
    writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: handedLock.startedAt });
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'the claim dropped');
  } finally {
    claimDataDirForInstanceJob(null);
    fs.rmSync(otherDataDir, { recursive: true, force: true });
  }
});

test('the instance\'s lock goes to a job on its command line and back: what it took, nothing before or after', () => {
  assert.equal(getOwnInstanceLock(), null, 'no lock taken');
  assert.equal(tryAcquireLock().ok, true);
  const ownLock = getOwnInstanceLock();
  const lockOnDisk = JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8'));
  assert.deepEqual(ownLock, { pid: process.pid, startedAt: lockOnDisk.startedAt, tokenHash: lockOnDisk.tokenHash });
  assert.ok(ownLock);
  assert.deepEqual(readInstanceLockArgument(['node', 'job.js', tmpRoot, '--force', ...createInstanceLockArguments(ownLock)]), ownLock);
  for (const malformed of [[], ['--instance-lock'], ['--instance-lock', 'abc:2026'], ['--instance-lock', '12'], ['--instance-lock', '12:'], ['--instance-lock', ':2026'],
    ['--instance-lock', '12:2026-01-01T00:00:00.000Z'], ['--instance-lock', '12::dddddddddddd'], ['--instance-lock', '12:2026:not-a-hash']]) {
    assert.equal(readInstanceLockArgument(malformed), null, malformed.join(' '));
  }
  releaseLock();
  assert.equal(getOwnInstanceLock(), null, 'released');
});

test('waitForOtherInstanceToLeave: waits out its own predecessor (same bot token), never another bot, and gives up after its bound', async () => {
  const ownTokenHash = crypto.createHash('sha256').update('unit-test-token-do-not-use').digest('hex').slice(0, 12);
  const sleeps: number[] = [];
  // The predecessor leaves after two polls.
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), tokenHash: ownTokenHash });
  const leaving = await waitForOtherInstanceToLeave(tmpRoot, {
    intervalMs: 5,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (sleeps.length === 2) fs.rmSync(getTestLockPath());
    },
  });
  assert.equal(leaving, null);
  assert.deepEqual(sleeps, [5, 5]);

  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), tokenHash: 'dddddddddddd' });
  let otherBotSleeps = 0;
  const otherBot = await waitForOtherInstanceToLeave(tmpRoot, { sleep: async () => { otherBotSleeps += 1; } });
  assert.equal(otherBot?.pid, livePid);
  assert.equal(otherBotSleeps, 0, 'another bot\'s instance is refused at once');

  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), tokenHash: ownTokenHash });
  const stuck = await waitForOtherInstanceToLeave(tmpRoot, { maxWaitMs: 30, intervalMs: 10 });
  assert.equal(stuck?.pid, livePid, 'a predecessor that outlives the bound is returned');
});


/** @description Write a hot supervisor's hold record into this test's data dir. */
function writeHold(fields: Record<string, string | number>): void {
  fs.writeFileSync(
    path.join(tmpRoot, instanceHoldFileName),
    JSON.stringify({ cwd: '/elsewhere', startedAt: '2026-01-01T00:00:00.000Z', tokenHash: 'dddddddddddd', hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), ...fields }),
  );
}

test('a supervisor\'s hold record holds the data dir with no instance.lock in it: another process is refused, a claimant with its bot token is not, a dead one holds nothing', () => {
  const ownTokenHash = crypto.createHash('sha256').update('unit-test-token-do-not-use').digest('hex').slice(0, 12);
  const target = path.join(tmpRoot, 'state.json');
  try {
    writeHold({ pid: livePid, tokenHash: ownTokenHash });
    clearHeldDataDirCache();
    assert.equal(getOtherInstanceLockHolder(tmpRoot)?.pid, livePid, 'the hold names the instance');
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true);
    assert.throws(() => assertMayWriteAt(target), /\(its instance\.hold\)/, 'a foreign process writes nothing there, told which file holds it');
    assert.throws(() => assertMayWriteAt(tmpRoot), DataDirHeldError, 'nor into the folder itself');

    claimDataDirForHotWorker(tmpRoot);
    clearHeldDataDirCache();
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false, 'its worker (the same bot token, claimed) is the instance');
    assert.equal(checkMayWriteAt(target), true);
    claimDataDirForHotWorker(null);

    writeHold({ pid: livePid, tokenHash: 'eeeeeeeeeeee' });
    claimDataDirForHotWorker(tmpRoot);
    clearHeldDataDirCache();
    assert.equal(checkMayWriteAt(target), false, 'a claim with another bot token is not its worker');
    claimDataDirForHotWorker(null);

    writeHold({ pid: deadPid, tokenHash: ownTokenHash });
    clearHeldDataDirCache();
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false, 'a hold a crash left behind holds nothing');
    assert.equal(checkMayWriteAt(target), true);

    writeHold({ pid: livePid });
    writeLock({ pid: process.pid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
    clearHeldDataDirCache();
    assert.equal(checkMayWriteAt(target), true, 'a live lock speaks first: the hold counts only while no live lock is there');
  } finally {
    claimDataDirForHotWorker(null);
    clearHeldDataDirCache();
  }
});

test('the supervisor holds its data dir by its own pid and removes only its own hold record', () => {
  holdDataDirForInstance(tmpRoot);
  const holdPath = path.join(tmpRoot, instanceHoldFileName);
  const hold = JSON.parse(fs.readFileSync(holdPath, 'utf8'));
  assert.equal(hold.pid, process.pid);
  assert.equal(checkHoldsDataDir(tmpRoot), true, 'the supervisor itself holds it');
  assert.equal(getOtherInstanceLockHolder(tmpRoot), null);
  releaseDataDirHold();
  assert.equal(fs.existsSync(holdPath), false, 'removed at exit');

  holdDataDirForInstance(tmpRoot);
  writeHold({ pid: livePid });
  releaseDataDirHold();
  assert.equal(JSON.parse(fs.readFileSync(holdPath, 'utf8')).pid, livePid, 'a hold another process rewrote is left');
});

test('tryAcquireLock under a hold record: only the supervisor\'s own worker (its handshake, any bot token) takes the lock; another bot, or the same bot without the handshake, is refused before writing anything', async () => {
  const ownTokenHash = crypto.createHash('sha256').update('unit-test-token-do-not-use').digest('hex').slice(0, 12);
  const savedHandshake = process.env[hotSupervisorPidEnvName];
  delete process.env[hotSupervisorPidEnvName];
  try {
    writeHold({ pid: livePid, tokenHash: 'eeeeeeeeeeee' });
    const refused = tryAcquireLock();
    assert.equal(refused.ok, false);
    if (refused.ok) return;
    assert.equal(refused.reason, 'live-holder');
    assert.deepEqual(fs.readdirSync(tmpRoot), [instanceHoldFileName], 'no lock and no temp file');

    writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
    assert.equal(tryAcquireLock().ok, false, 'nor over a stale lock');
    fs.rmSync(getTestLockPath());

    // A manual run from an agent's shell: the bot's own .env (the same bot token), no handshake.
    writeHold({ pid: livePid, tokenHash: ownTokenHash });
    const sameTokenRefusal = tryAcquireLock();
    assert.equal(sameTokenRefusal.ok, false, 'the same bot token without the handshake');
    if (sameTokenRefusal.ok) return;
    assert.equal(path.basename(sameTokenRefusal.lockPath), instanceHoldFileName, 'named by the hold record');
    const retried = await tryAcquireLockWithRetry({ maxWaitMs: 60_000, sleep: () => Promise.reject(new Error('waited on a hold')) });
    assert.equal(retried.ok, false, 'refused at once: a hold lasts its supervisor\'s life, nothing to wait out');
    assert.deepEqual(fs.readdirSync(tmpRoot), [instanceHoldFileName]);

    // The supervisor's worker after the operator rotated the bot token: its handshake names the hold's pid.
    process.env[hotSupervisorPidEnvName] = livePid.toString();
    process.env.TELEGRAM_BOT_TOKEN = 'rotated-unit-test-token';
    assert.deepEqual(tryAcquireLock(), { ok: true }, 'its worker');
    const workerLock = JSON.parse(fs.readFileSync(getTestLockPath(), 'utf8'));
    assert.equal(workerLock.pid, process.pid);
    assert.equal(workerLock.hotSupervisorPid, livePid, 'the lock names the supervisor whose worker took it');
    releaseLock();

    process.env[hotSupervisorPidEnvName] = deadPid.toString();
    assert.equal(tryAcquireLock().ok, false, 'a handshake naming another supervisor');
  } finally {
    if (savedHandshake === undefined) delete process.env[hotSupervisorPidEnvName];
    else process.env[hotSupervisorPidEnvName] = savedHandshake;
  }
});

test('a hot supervisor reads the lock its own worker took (the worker names it) as its own, whatever bot token the worker runs with', () => {
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), tokenHash: 'eeeeeeeeeeee', hotSupervisorPid: process.pid });
  assert.equal(getOtherInstanceLockHolder(tmpRoot), null, 'its worker after a token rotation');
  assert.equal(checkHoldsDataDir(tmpRoot), true);
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), tokenHash: 'eeeeeeeeeeee', hotSupervisorPid: deadPid });
  assert.equal(getOtherInstanceLockHolder(tmpRoot)?.pid, livePid, 'another supervisor\'s worker');
  writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), hotSupervisorPid: process.pid });
  assert.equal(checkHoldsDataDir(tmpRoot), false, 'a worker that is gone holds nothing');
});

for (const isHostRenamed of [false, true]) {
  test(`a plain process keeps its lock across an in-place restart: the new image (same pid) replaces it in one step${isHostRenamed ? ' — after the host was renamed too' : ''}`, { skip: process.platform === 'win32' || typeof process.execve !== 'function' }, () => {
    // A child that takes the lock, then execve's into a second image of itself that takes it again without releasing it first.
    // The renamed host: the kept lock names the host name from before the rename (macOS renames with the network).
    const script = `
      const fs = require('fs');
      const lock = require(${JSON.stringify(path.resolve(__dirname, '..', 'instanceLock.ts'))});
      const lockPath = require('path').join(process.env.DATA_DIR, 'instance.lock');
      if (process.env.LOCK_STAGE !== 'after') {
        if (!lock.tryAcquireLock().ok) process.exit(3);
        if (process.env.RENAME_HOST) fs.writeFileSync(lockPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(lockPath, 'utf8')), hostname: 'host-before-rename' }));
        fs.writeFileSync(lockPath + '.before', fs.readFileSync(lockPath));
        process.execve(process.execPath, [process.execPath, ...process.execArgv, __filename], { ...process.env, LOCK_STAGE: 'after' });
      }
      const result = lock.tryAcquireLock();
      fs.writeFileSync(lockPath + '.after', JSON.stringify({ result, lock: JSON.parse(fs.readFileSync(lockPath, 'utf8')), pid: process.pid }));
    `;
    const scriptDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-lock-execve-'));
    const scriptPath = path.join(scriptDirectory, 'restartInPlace.cjs');
    fs.writeFileSync(scriptPath, script);
    let child: ReturnType<typeof spawnSync>;
    try {
      const env = { ...process.env, DATA_DIR: tmpRoot, ...(isHostRenamed ? { RENAME_HOST: '1' } : {}) };
      child = spawnSync(process.execPath, ['--import', 'tsx', scriptPath], { env, encoding: 'utf8', timeout: 60_000 });
    } finally {
      fs.rmSync(scriptDirectory, { recursive: true, force: true });
    }
    assert.equal(child.status, 0, String(child.stderr));
    const before = JSON.parse(fs.readFileSync(`${getTestLockPath()}.before`, 'utf8'));
    const after = JSON.parse(fs.readFileSync(`${getTestLockPath()}.after`, 'utf8'));
    assert.equal(before.hostname, isHostRenamed ? 'host-before-rename' : os.hostname());
    assert.deepEqual(after.result, { ok: true }, 'the new image takes its own kept lock');
    assert.equal(after.lock.pid, before.pid, 'the same pid');
    assert.equal(after.pid, before.pid);
    assert.notEqual(after.lock.startedAt, before.startedAt, 'the new image\'s lock');
    assert.equal(after.lock.hostname, os.hostname());
    assert.equal(fs.readdirSync(tmpRoot).some((name) => name.endsWith('.tmp')), false, 'no temp file left');
  });
}

test('taking the lock or the hold records the data dir in the instance\'s config folder (beside its real env file)', () => {
  const configDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-lock-config-record-')));
  const savedEnvFile = process.env.ENV_FILE;
  process.env.ENV_FILE = path.join(configDirectory, '.env');
  fs.writeFileSync(process.env.ENV_FILE, '');
  try {
    assert.equal(tryAcquireLock().ok, true);
    assert.equal(readConfigDirHolderDataDirectory(configDirectory), path.resolve(tmpRoot));
    releaseLock();
    assert.equal(readConfigDirHolderDataDirectory(configDirectory), path.resolve(tmpRoot), 'kept at release: judged by the data dir\'s holder');
    fs.rmSync(path.join(configDirectory, configDirHolderFileName));
    holdDataDirForInstance(tmpRoot);
    assert.equal(readConfigDirHolderDataDirectory(configDirectory), path.resolve(tmpRoot));
    releaseDataDirHold();
  } finally {
    if (savedEnvFile === undefined) delete process.env.ENV_FILE;
    else process.env.ENV_FILE = savedEnvFile;
    fs.rmSync(configDirectory, { recursive: true, force: true });
  }
});
