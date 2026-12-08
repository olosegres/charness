/**
 * @description The one reading of a worker watch (`scheduler/workerWatch.ts`): which checks watch a detached worker, which of them
 * still run, the process ids they test and the workers a topic's surfaces count. The surfaces themselves are proved end to end by
 * `topicStatusIdleE2e.test.ts` (the name mark, the banner, `/status`, `/list`).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ScheduleRecord } from '../scheduler/types';
import { checkIsWorkerWatch, checkIsWorkerWatchRunning, getRunningWorkerWatches, getWorkerWatchPids, getWorkerWatchRunDir, workerWatchCheckCommand } from '../scheduler/workerWatch';

/** A check that watches a worker's run directory, armed and passing — the recipe of `scheduler/workerWatch.ts`. */
function createWorkerWatch(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'watch-1',
    threadKey: 'telegram:-1001234567890:11',
    name: 'watch builder',
    spec: { kind: 'cron', cronExpr: '*/5 * * * *' },
    prompt: 'the builder ended',
    createdBy: 'agent',
    createdAt: '2026-11-18T10:00:00.000Z',
    updatedAt: '2026-11-18T10:00:00.000Z',
    nextRunAt: 1_800_000_000_000,
    deliveryKind: 'check',
    checkCommand: 'kill -0 123',
    statusWorkerRunDir: '/tmp/run',
    ...overrides,
  };
}

describe('getWorkerWatchPids', () => {
  it('reads every literal `kill -0 <pid>` once, in order', () => {
    assert.deepEqual(getWorkerWatchPids(workerWatchCheckCommand.replaceAll('<pid>', '4242').replaceAll('<run-dir>', '/runs/b')), [4242]);
    assert.deepEqual(getWorkerWatchPids('kill -0 11 && kill  -0 22 || kill -0 11'), [11, 22]);
  });

  it('reads nothing from a pid in a variable, a placeholder or another signal', () => {
    assert.deepEqual(getWorkerWatchPids('kill -0 $PID'), []);
    assert.deepEqual(getWorkerWatchPids(workerWatchCheckCommand), []);
    assert.deepEqual(getWorkerWatchPids('kill -9 123; pkill -0 456x'), []);
  });
});

describe('getWorkerWatchRunDir', () => {
  it('reads the run directory of the recipe: its first `find` folder, quoted or bare', () => {
    assert.equal(getWorkerWatchRunDir(workerWatchCheckCommand.replaceAll('<pid>', '4242').replaceAll('<run-dir>', '/runs/a b')), '/runs/a b');
    assert.equal(getWorkerWatchRunDir("kill -0 1 || exit 1; [ -n \"$(find '/runs/single' -mmin -45)\" ]"), '/runs/single');
    assert.equal(getWorkerWatchRunDir('kill -0 1 && find runs/rel -mmin -45 | grep -q .'), 'runs/rel', 'a relative folder (read from the bound folder)');
  });

  it('takes the first of two folders and skips an option', () => {
    assert.equal(getWorkerWatchRunDir('kill -0 1; find "/runs/first" -mmin -45; find "/runs/second" -mmin -45'), '/runs/first');
    assert.equal(getWorkerWatchRunDir('kill -0 1; find -L /runs/x -mmin -45'), null, 'an option is no folder');
  });

  it('reads nothing from a folder the shell would expand — a variable, a command substitution, a glob, a home `~` — which the bot cannot read as written', () => {
    assert.equal(getWorkerWatchRunDir('kill -0 1; find "$RUN_DIR" -mmin -45'), null);
    assert.equal(getWorkerWatchRunDir('kill -0 1; find "$HOME/runs/x" -mmin -45'), null);
    assert.equal(getWorkerWatchRunDir('kill -0 1; find "`cat dir.txt`" -mmin -45'), null);
    assert.equal(getWorkerWatchRunDir('kill -0 1; find ~/runs/x -mmin -45'), null);
    assert.equal(getWorkerWatchRunDir('kill -0 1; find /runs/*/x -mmin -45'), null, 'a `*` glob');
    assert.equal(getWorkerWatchRunDir('kill -0 1; find /runs/run-? -mmin -45'), null, 'a `?` glob');
    assert.equal(getWorkerWatchRunDir('kill -0 1; find /runs/[ab] -mmin -45'), null, 'a `[` glob');
    // Inside double quotes a glob is literal to the shell; it is skipped all the same, conservatively: all it costs is the «now» part.
    assert.equal(getWorkerWatchRunDir('kill -0 1; find "/runs/[ab]" -mmin -45'), null, 'a quoted glob character, skipped conservatively');
    assert.equal(getWorkerWatchRunDir('kill -0 1; find "/runs/a~b" -mmin -45'), '/runs/a~b', 'a tilde inside a name is literal');
  });

  it('reads nothing without both the process test and a `find`', () => {
    assert.equal(getWorkerWatchRunDir('kill -0 1'), null);
    assert.equal(getWorkerWatchRunDir('find /runs/x -mmin -45 | grep -q .'), null);
    assert.equal(getWorkerWatchRunDir('kill -0 1; refind /runs/x'), null, 'a word that only ends in find');
  });
});

describe('checkIsWorkerWatch', () => {
  it('is a check with a worker\'s run directory, or one whose command tests a process with `kill -0 <pid>`', () => {
    assert.equal(checkIsWorkerWatch(createWorkerWatch()), true);
    assert.equal(checkIsWorkerWatch(createWorkerWatch({ checkCommand: 'test -d /data' })), true, 'the run directory alone');
    assert.equal(checkIsWorkerWatch(createWorkerWatch({ statusWorkerRunDir: undefined })), true, 'an older recipe armed without status arguments');
  });

  it('is not a generic watchdog (neither), a prompt job or a reminder', () => {
    assert.equal(checkIsWorkerWatch(createWorkerWatch({ statusWorkerRunDir: undefined, checkCommand: 'test "$(df --output=avail / | tail -1)" -gt 1000' })), false);
    assert.equal(checkIsWorkerWatch(createWorkerWatch({ statusWorkerRunDir: undefined, statusCommand: 'echo ok', checkCommand: 'curl -sf localhost:8080' })), false);
    assert.equal(checkIsWorkerWatch(createWorkerWatch({ deliveryKind: undefined })), false);
    assert.equal(checkIsWorkerWatch(createWorkerWatch({ deliveryKind: 'reminder' })), false);
  });
});

describe('checkIsWorkerWatchRunning', () => {
  it('is a passing, armed worker watch', () => {
    assert.equal(checkIsWorkerWatchRunning(createWorkerWatch()), true);
    assert.equal(checkIsWorkerWatchRunning(createWorkerWatch({ statusWorkerRunDir: undefined })), true);
  });

  it('stops being one when it is parked, has no next run, or is failing (a failing watch IS the worker\'s end)', () => {
    assert.equal(checkIsWorkerWatchRunning(createWorkerWatch({ isPaused: true })), false);
    assert.equal(checkIsWorkerWatchRunning(createWorkerWatch({ nextRunAt: null })), false);
    assert.equal(checkIsWorkerWatchRunning(createWorkerWatch({ isCheckFailing: true })), false);
  });
});

describe('getRunningWorkerWatches', () => {
  it('counts distinct process ids over the running watches, a watch with no pid as one, and lists the watches oldest first', () => {
    const workers = getRunningWorkerWatches([
      createWorkerWatch({ id: 'a', name: 'watch reviewers', checkCommand: 'kill -0 11 && kill -0 22', createdAt: '2026-11-18T11:00:00.000Z' }),
      createWorkerWatch({ id: 'b', name: 'watch builder', checkCommand: 'kill -0 22', createdAt: '2026-11-18T10:00:00.000Z' }),
      createWorkerWatch({ id: 'c', name: 'watch docs', checkCommand: 'test -d /runs/docs', createdAt: '2026-11-18T12:00:00.000Z' }),
    ]);
    assert.equal(workers.count, 3, 'pids 11 and 22 (22 watched twice) plus the watch without a pid');
    assert.deepEqual(workers.watches, [
      { name: 'watch builder', armedAtMs: Date.parse('2026-11-18T10:00:00.000Z') },
      { name: 'watch reviewers', armedAtMs: Date.parse('2026-11-18T11:00:00.000Z') },
      { name: 'watch docs', armedAtMs: Date.parse('2026-11-18T12:00:00.000Z') },
    ]);
  });

  it('leaves out ended watches and generic watchdogs: nothing runs → zero', () => {
    assert.deepEqual(getRunningWorkerWatches([
      createWorkerWatch({ id: 'a', isCheckFailing: true }),
      createWorkerWatch({ id: 'b', statusWorkerRunDir: undefined, checkCommand: 'df -h /' }),
    ]), { count: 0, watches: [] });
    assert.deepEqual(getRunningWorkerWatches([]), { count: 0, watches: [] });
  });
});
