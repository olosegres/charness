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
  releaseLock,
  lockPath,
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
} from '../instanceLock';
import * as crypto from 'crypto';
import { resetLegacyNameState } from '../legacyNames';

let tmpRoot: string;
let savedDataDir: string | undefined;
let savedToken: string | undefined;

/**
 * A pid in the very-high range where reuse is extremely unlikely on a fresh tmp filesystem within the duration of
 * a single test: 4194303, above the default pid_max on most kernels.
 */
const deadPid = 2 ** 22 - 1;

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

  const lp = lockPath();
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
  assert.equal(fs.existsSync(lockPath()), true);

  releaseLock();
  assert.equal(fs.existsSync(lockPath()), false);
});

test('releaseLock is a no-op when no lock file exists', () => {
  // Should not throw.
  releaseLock();
  assert.equal(fs.existsSync(lockPath()), false);
});

test('releaseLock refuses to delete a lockfile owned by a different pid', () => {
  // Plant a foreign lockfile (some other live process owns it — we use pid 1
  // because init is always alive and unsignalable from non-root, which is
  // exactly the EPERM-means-alive case we want to exercise).
  const lp = lockPath();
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
    lockPath(),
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
  fs.mkdirSync(path.dirname(lockPath()), { recursive: true });
  fs.writeFileSync(
    lockPath(),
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
  const data = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
  assert.equal(data.pid, process.pid);
});

test('corrupted lockfile is treated as stale and reclaimed', () => {
  fs.mkdirSync(path.dirname(lockPath()), { recursive: true });
  fs.writeFileSync(lockPath(), '{not valid json');

  const r = tryAcquireLock();
  assert.equal(r.ok, true);

  const data = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
  assert.equal(data.pid, process.pid);
});

test('lockfile without a numeric pid is treated as stale', () => {
  fs.mkdirSync(path.dirname(lockPath()), { recursive: true });
  fs.writeFileSync(lockPath(), JSON.stringify({ pid: 'not-a-number' }));

  const r = tryAcquireLock();
  assert.equal(r.ok, true);
});

test('tokenHash is "no-token" when TELEGRAM_BOT_TOKEN is unset', () => {
  delete process.env.TELEGRAM_BOT_TOKEN;
  const r = tryAcquireLock();
  assert.equal(r.ok, true);

  const data = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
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
  fs.mkdirSync(path.dirname(lockPath()), { recursive: true });
  fs.writeFileSync(lockPath(), JSON.stringify({ cwd: '/elsewhere', startedAt: '2026-01-01T00:00:00.000Z', tokenHash: 'dddddddddddd', ...fields }));
}

test('the lock records the hostname and the pid namespace', () => {
  assert.equal(tryAcquireLock().ok, true);
  const data = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
  assert.equal(data.hostname, os.hostname());
  assert.equal(data.pidNamespace, readOwnPidNamespace());
});

test('same hostname, other pid namespace: the lock is stale even when its pid is alive here (a restarted container)', () => {
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: 'pid:[1]' });
  const r = tryAcquireLock();
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(lockPath(), 'utf8')).pid, process.pid);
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
  assert.equal(r.lockPath, lockPath());
  assert.equal(fs.existsSync(lockPath()), true, 'the foreign lock is left in place');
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
      const holderLock = fs.readFileSync(lockPath(), 'utf8');
      writtenPaths.length = 0;
      assert.equal(tryAcquireLock().ok, false);
      assert.deepEqual(writtenPaths, [], `${holder.hostname}: nothing written`);
      assert.deepEqual(fs.readdirSync(tmpRoot), ['instance.lock']);
      assert.equal(fs.readFileSync(lockPath(), 'utf8'), holderLock);
    }
    writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
    writtenPaths.length = 0;
    assert.equal(tryAcquireLock().ok, true);
    assert.deepEqual(writtenPaths, [`${lockPath()}.${process.pid}.tmp`]);
    assert.deepEqual(fs.readdirSync(tmpRoot), ['instance.lock']);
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
  assert.deepEqual(readInstanceLockHolder(tmpRoot), { pid: livePid, isOnThisHost: true, tokenHash: 'dddddddddddd' });
  writeLock({ pid: deadPid, hostname: 'other-host', pidNamespace: readOwnPidNamespace() });
  assert.deepEqual(readInstanceLockHolder(tmpRoot), { pid: deadPid, isOnThisHost: false, tokenHash: 'dddddddddddd' }, 'another host: held, never probed');
  writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  assert.equal(readInstanceLockHolder(tmpRoot), null, 'a dead holder');
  writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: 'pid:[1]' });
  assert.equal(readInstanceLockHolder(tmpRoot), null, 'a restarted container');
  fs.writeFileSync(lockPath(), '{not json');
  assert.equal(readInstanceLockHolder(tmpRoot), null, 'a corrupt lock');
  assert.equal(fs.readFileSync(lockPath(), 'utf8'), '{not json', 'read-only: the lock is left as it was');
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
  const ownLock = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
  fs.writeFileSync(lockPath(), JSON.stringify({ ...ownLock, hostname: 'other-host' }));
  assert.equal(getOtherInstanceLockHolder(tmpRoot), null, 'the host name changed while the bot ran: still its own lock');
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false);
  assert.equal(checkHoldsDataDir(tmpRoot), true);
  fs.writeFileSync(lockPath(), JSON.stringify({ ...ownLock, hostname: 'other-host', startedAt: '2000-01-01T00:00:00.000Z' }));
  assert.equal(getOtherInstanceLockHolder(tmpRoot)?.isOnThisHost, false, 'the same pid started at another time on another host');
  assert.equal(checkHoldsDataDir(tmpRoot), false);
  fs.writeFileSync(lockPath(), JSON.stringify(ownLock));
  releaseLock();
  assert.equal(fs.existsSync(lockPath()), false);
  writeLock({ pid: process.pid, hostname: 'other-host', pidNamespace: readOwnPidNamespace(), startedAt: ownLock.startedAt });
  assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'released: the old start no longer names this process');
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
    fs.writeFileSync(path.join(otherDataDir, 'instance.lock'), fs.readFileSync(lockPath()));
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

test('a job the instance started claims the data dir only with the instance\'s live lock it was handed, then keeps it across a reload of that instance — same bot token, a live pid, only in that data dir', () => {
  const handedLock = { pid: livePid, startedAt: '2026-01-01T00:00:00.000Z' };
  const otherDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-lock-other-'));
  try {
    writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: '2026-02-02T00:00:00.000Z' });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), false, 'another start of that pid: not the handed lock');
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true);
    writeLock({ pid: deadPid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: handedLock.startedAt });
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: { pid: deadPid, startedAt: handedLock.startedAt } }), false, 'the instance is gone');
    assert.equal(checkHoldsDataDir(tmpRoot), false, 'the instance is gone: the job holds nothing');

    writeLock({ pid: livePid, hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), startedAt: handedLock.startedAt });
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), true, 'before the claim');
    assert.equal(claimDataDirForInstanceJob({ directory: tmpRoot, lock: handedLock }), true);
    assert.equal(checkIsDataDirHeldByOtherInstance(tmpRoot), false, 'the instance that started the job');
    fs.writeFileSync(path.join(otherDataDir, 'instance.lock'), fs.readFileSync(lockPath()));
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
  const lockOnDisk = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
  assert.deepEqual(ownLock, { pid: process.pid, startedAt: lockOnDisk.startedAt });
  assert.ok(ownLock);
  assert.deepEqual(readInstanceLockArgument(['node', 'job.js', tmpRoot, '--force', ...createInstanceLockArguments(ownLock)]), ownLock);
  for (const malformed of [[], ['--instance-lock'], ['--instance-lock', 'abc:2026'], ['--instance-lock', '12'], ['--instance-lock', '12:'], ['--instance-lock', ':2026']]) {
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
      if (sleeps.length === 2) fs.rmSync(lockPath());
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

test('lockPath: without DATA_DIR the lock lives in ~/.charness, or in a pre-rename ~/.telegramCode that exists', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-lock-home-'));
  const savedHome = process.env.HOME;
  delete process.env.DATA_DIR;
  process.env.HOME = fakeHome;
  try {
    assert.equal(lockPath(), path.join(fakeHome, '.charness', 'instance.lock'));

    // The default is decided once per process and home dir, so each case forgets the earlier decision.
    resetLegacyNameState();
    fs.mkdirSync(path.join(fakeHome, '.telegramCode'));
    assert.equal(lockPath(), path.join(fakeHome, '.telegramCode', 'instance.lock'));

    fs.mkdirSync(path.join(fakeHome, '.charness'));
    assert.equal(
      lockPath(),
      path.join(fakeHome, '.telegramCode', 'instance.lock'),
      'a ~/.charness that appears later does not move a running process',
    );
    resetLegacyNameState();
    assert.equal(lockPath(), path.join(fakeHome, '.charness', 'instance.lock'), 'the new dir wins at the next start');
  } finally {
    resetLegacyNameState();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
