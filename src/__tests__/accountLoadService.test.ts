/**
 * @description The live count of S3 (`accountLoad/service.ts`): the caps off read no process listing; a count change is logged
 * (`[account-load] places …` / `workers …`) and rewrites the snapshot; a place that frees — a turn ended, a worker gone, a reservation
 * lapsed — tells the wake queue; a reservation counts until the worker it was asked for is listed, then the worker counts instead; a
 * person's start holds its place until its turn is listed running, its turn ends, or the hold lapses.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AccountLoadSettings } from '../instanceSettings';
import { getConversationMark, conversationMarkEnvName } from '../accountLoad/conversationMark';
import { createAccountLoadService, personStartHoldMs } from '../accountLoad/service';
import type { AccountLoadSnapshot } from '../accountLoad/snapshot';
import type { ProcProcess } from '../accountLoad/workerProcesses';

const markX = getConversationMark('telegram:-1001111111111:7');

function createFixture(settings: AccountLoadSettings) {
  let nowMs = 1_000_000;
  const turns: Array<{ conversation: string; account: string }> = [];
  let processes: ProcProcess[] = [];
  let processReads = 0;
  const logs: string[] = [];
  const snapshots: AccountLoadSnapshot[] = [];
  let freedCount = 0;
  let tick: (() => void) | null = null;
  const service = createAccountLoadService({
    now: () => nowMs,
    readSettings: () => settings,
    listRunningTurns: () => turns,
    readProcesses: () => {
      processReads += 1;
      return processes;
    },
    isBotProcess: () => false,
    resolveAccount: (configDir) => (configDir === null ? 'default' : configDir.split('/').pop() ?? null),
    describeMark: (mark) => (mark === markX ? 'topic-7' : mark),
    writeSnapshot: (snapshot) => snapshots.push(snapshot),
    onFreed: () => {
      freedCount += 1;
    },
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
    reservationMs: 180_000,
    setRepeating: (run) => {
      tick = run;
      return () => {
        tick = null;
      };
    },
  });
  return {
    service,
    turns,
    logs,
    snapshots,
    setProcesses: (next: ProcProcess[]) => {
      processes = next;
    },
    advance: (ms: number) => {
      nowMs += ms;
    },
    runTick: () => tick?.(),
    getFreedCount: () => freedCount,
    getProcessReads: () => processReads,
  };
}

const worker = (pid: number, sessionId: string, account: string, mark: string | null): ProcProcess => ({
  pid,
  ppid: 1,
  argv: ['claude', '-p', '--session-id', sessionId],
  env: { CLAUDE_CONFIG_DIR: `/p/${account}`, ...(mark === null ? {} : { [conversationMarkEnvName]: mark }) },
});

describe('accountLoad/service', () => {
  it('both caps off: no process listing is read, the snapshot still says the caps are off', () => {
    const fixture = createFixture({ maxPerAccount: 0, maxWorkersPerConversation: 0 });
    fixture.setProcesses([worker(10, 'u-1', 'work', markX)]);
    fixture.service.start();
    assert.equal(fixture.getProcessReads(), 0);
    assert.deepEqual(fixture.snapshots.at(-1)?.workers, []);
    assert.equal(fixture.snapshots.at(-1)?.maxPerAccount, 0);
  });

  it('a count change is logged and written; a turn that ends frees a place and tells the queue', () => {
    const fixture = createFixture({ maxPerAccount: 3, maxWorkersPerConversation: 2 });
    fixture.turns.push({ conversation: 'telegram:-1001111111111:7', account: 'work' });
    fixture.setProcesses([worker(10, 'u-1', 'work', markX)]);
    fixture.service.start();
    assert.ok(fixture.logs.includes('[account-load] places work 2/3'));
    assert.ok(fixture.logs.includes('[account-load] workers topic-7 1/2'));
    assert.deepEqual(fixture.snapshots.at(-1)?.turns, [{ account: 'work' }]);
    fixture.turns.length = 0;
    fixture.service.noteTurnEnded('telegram:-1001111111111:7');
    assert.ok(fixture.logs.includes('[account-load] places work 1/3'));
    assert.equal(fixture.getFreedCount(), 1);
  });

  it('a reservation counts until its worker is listed, then the worker counts instead; an unused one lapses and frees its place', () => {
    const fixture = createFixture({ maxPerAccount: 3, maxWorkersPerConversation: 3 });
    fixture.service.start();
    fixture.service.reserve({ account: 'work', mark: markX, replaces: null });
    assert.equal(fixture.service.count().placesByAccount.get('work'), 1);
    assert.equal(fixture.service.count().workersByMark.get(markX), 1);
    fixture.setProcesses([worker(10, 'u-1', 'work', markX)]);
    fixture.advance(11_000);
    const counted = fixture.service.count();
    assert.equal(counted.placesByAccount.get('work'), 1, 'one worker counts once: the process, not the reservation beside it');
    assert.equal(counted.workersByMark.get(markX), 1);
    fixture.service.reserve({ account: 'work', mark: markX, replaces: null });
    fixture.advance(180_001);
    fixture.runTick();
    assert.equal(fixture.service.count().placesByAccount.get('work'), 1, 'the second reservation lapsed: only the worker');
    assert.ok(fixture.getFreedCount() >= 1, 'a lapse tells the queue');
  });

  it('person starts that come together each see the places the ones before them took; a start\'s hold gives way to its running turn', () => {
    const fixture = createFixture({ maxPerAccount: 3, maxWorkersPerConversation: 0 });
    fixture.service.start();
    fixture.service.holdStart('jira:PROJ:PROJ-1', 'second');
    fixture.service.holdStart('jira:PROJ:PROJ-2', 'second');
    assert.equal(fixture.service.count().placesByAccount.get('second'), 2, 'held before either turn runs');
    assert.ok(fixture.logs.includes('[account-load] places second 2/3'));
    fixture.turns.push({ conversation: 'jira:PROJ:PROJ-1', account: 'second' });
    assert.equal(fixture.service.count().placesByAccount.get('second'), 2, 'PROJ-1 counts once: its turn, its hold gone');
    fixture.turns.length = 0;
    fixture.service.noteTurnEnded('jira:PROJ:PROJ-1');
    assert.equal(fixture.service.count().placesByAccount.get('second'), 1, 'its turn ended: only PROJ-2\'s hold');
    assert.ok(fixture.getFreedCount() >= 1, 'a freed place tells the queue');
  });

  it('a conversation\'s own start hold is left out of the count that decides its own next start; another conversation\'s still counts, and the hold itself stays', () => {
    const fixture = createFixture({ maxPerAccount: 3, maxWorkersPerConversation: 0 });
    fixture.service.start();
    fixture.turns.push({ conversation: 'jira:PROJ:PROJ-9', account: 'default' }, { conversation: 'jira:PROJ:PROJ-8', account: 'default' });
    // `/new` in topic X stays on `default` and holds a place there: 3 of 3.
    fixture.service.holdStart('telegram:-1001111111111:7', 'default');
    assert.equal(fixture.service.count().placesByAccount.get('default'), 3, 'everyone else sees X\'s start held');
    assert.equal(fixture.service.count({}, { leaveOutStartHoldOf: 'telegram:-1001111111111:7' }).placesByAccount.get('default'), 2, 'X\'s own `/resume` back is judged with a free place on its account');
    fixture.service.holdStart('jira:PROJ:PROJ-1', 'default');
    assert.equal(fixture.service.count({}, { leaveOutStartHoldOf: 'telegram:-1001111111111:7' }).placesByAccount.get('default'), 3, 'another conversation\'s hold still counts for X');
    assert.equal(fixture.service.count().placesByAccount.get('default'), 4, 'leaving it out of one reading never dropped X\'s hold');
  });

  it('a start whose turn is never seen running holds its place no longer than the hold, then frees it', () => {
    const fixture = createFixture({ maxPerAccount: 3, maxWorkersPerConversation: 0 });
    fixture.service.start();
    fixture.service.holdStart('jira:PROJ:PROJ-1', 'default');
    fixture.advance(personStartHoldMs - 1);
    assert.equal(fixture.service.count().placesByAccount.get('default'), 1);
    fixture.advance(1);
    fixture.runTick();
    assert.equal(fixture.service.count().placesByAccount.get('default') ?? 0, 0);
    assert.ok(fixture.logs.includes('[account-load] places default 0/3'));
  });

  it('an unmarked worker is logged once, counted for its account only', () => {
    const fixture = createFixture({ maxPerAccount: 3, maxWorkersPerConversation: 3 });
    fixture.setProcesses([worker(10, 'u-1', 'work', null)]);
    fixture.service.start();
    fixture.runTick();
    assert.equal(fixture.logs.filter((line) => line.includes('carries no conversation mark')).length, 1);
    assert.equal(fixture.service.count().placesByAccount.get('work'), 1);
    assert.equal(fixture.service.count().workersByMark.size, 0);
  });
});
