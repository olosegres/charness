/**
 * @description The pure decisions of the wake queue (`accountLoad/wakeAdmission.ts`): who made an account pick (and the legacy reading of
 * a pick made before the sources were kept), the two account tests, the source a queue move is recorded with, the accounts a waiting wake
 * may go to (own first; pinned, or auto-switch OFF, keeps it there and goes as soon as it is usable — the five-hour ceiling not counted; a
 * refused own account moves anyway),
 * and one admission pass (the spacing per account, accounts admitting in parallel, the priority rank before the age, a blocked wake that
 * holds back nobody). The service around it — waiters, timers, cancels, the waiting line — is `wakeQueue.test.ts`; the bot's wiring of
 * every bot wake to it is `coldWakeCallers.test.ts`; the whole herd at process level is `wakeQueueE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkCanAccountTakeKeptWake,
  checkCanAccountTakeWake,
  checkIsAccountUsable,
  checkIsWakeMoveAllowed,
  checkIsWakePinned,
  compareWaitingWakes,
  getWakeCandidateAccounts,
  getWakeMoveSource,
  planWakeAdmission,
  resolveClaudeProfileOverrideSource,
  type WaitingWake,
} from '../accountLoad/wakeAdmission';
import type { ClaudeProfileUsageView, ClaudeUsageBucket } from '../utils/claudeUsage';

const nowMs = Date.parse('2026-12-16T10:00:00.000Z');
const minuteMs = 60_000;
const spacingMs = 2 * minuteMs;
const hourAheadIso = new Date(nowMs + 60 * minuteMs).toISOString();
const hourAgoIso = new Date(nowMs - 60 * minuteMs).toISOString();

function createBucket(kind: ClaudeUsageBucket['kind'], percent: number, resetsAt: string | null = hourAheadIso): ClaudeUsageBucket {
  return { kind, percent, resetsAt, scopeModel: kind === 'weekly_scoped' ? 'Fable' : null };
}

function createView(name: string, overrides: Partial<ClaudeProfileUsageView> = {}, buckets: ClaudeUsageBucket[] = [createBucket('session', 10), createBucket('weekly_all', 30)]): ClaudeProfileUsageView {
  return {
    name,
    configDir: null,
    loggedIn: true,
    email: null,
    subscriptionType: 'max',
    usage: { fetchedAt: new Date(nowMs).toISOString(), source: 'api', buckets },
    limitedUntil: null,
    billing: 'subscription',
    creditExhaustedAt: null,
    ...overrides,
  };
}

function createWake(key: string, candidates: string[], overrides: Partial<WaitingWake> = {}): WaitingWake {
  return { key, heldSinceMs: nowMs - minuteMs, rank: 0, candidates, ...overrides };
}

describe('accountLoad/wakeAdmission — who made an account pick', () => {
  it('a stored source is what it says; a pick from before the sources were kept is the operator\'s in a topic and the bot\'s in a tracker issue', () => {
    assert.equal(resolveClaudeProfileOverrideSource('spread', true), 'spread');
    assert.equal(resolveClaudeProfileOverrideSource('operator', false), 'operator');
    assert.equal(resolveClaudeProfileOverrideSource(undefined, true), 'operator');
    assert.equal(resolveClaudeProfileOverrideSource(undefined, false), 'limit');
  });

  it('only the operator\'s pick pins, and only while its account is usable', () => {
    assert.equal(checkIsWakePinned('operator', true), true);
    assert.equal(checkIsWakePinned('operator', false), false, 'a pin on an account that cannot run moves like a sign-in move');
    for (const source of ['limit', 'signIn', 'spread', null] as const) assert.equal(checkIsWakePinned(source, true), false, `${source} is the bot's`);
  });
});

describe('accountLoad/wakeAdmission — the account tests', () => {
  it('usable: signed in, not refused, no limit mark ahead, credit left; a mark that passed is no mark', () => {
    assert.equal(checkIsAccountUsable(createView('a'), nowMs), true);
    assert.equal(checkIsAccountUsable(createView('a', { loggedIn: false }), nowMs), false);
    assert.equal(checkIsAccountUsable(createView('a', { authRefusal: { at: hourAgoIso, reason: 'rejected' } }), nowMs), false);
    assert.equal(checkIsAccountUsable(createView('a', { limitedUntil: hourAheadIso }), nowMs), false);
    assert.equal(checkIsAccountUsable(createView('a', { limitedUntil: hourAgoIso }), nowMs), true);
    assert.equal(checkIsAccountUsable(createView('a', { creditExhaustedAt: hourAgoIso }), nowMs), false);
  });

  it('takes a wake: usable, its five-hour window below 90 % and no weekly window the model drains used up — figures as of now', () => {
    assert.equal(checkCanAccountTakeWake(createView('a', {}, [createBucket('session', 89), createBucket('weekly_all', 99)]), null, nowMs), true);
    assert.equal(checkCanAccountTakeWake(createView('a', {}, [createBucket('session', 90), createBucket('weekly_all', 10)]), null, nowMs), false, 'the ceiling');
    assert.equal(checkCanAccountTakeWake(createView('a', {}, [createBucket('session', 10), createBucket('weekly_all', 100)]), null, nowMs), false, 'a weekly window used up');
    assert.equal(checkCanAccountTakeWake(createView('a', {}, [createBucket('session', 95, hourAgoIso)]), null, nowMs), true, 'a window whose reset passed is empty');
    assert.equal(checkCanAccountTakeWake(createView('a', { usage: undefined }), null, nowMs), true, 'no figures read yet');
    assert.equal(checkCanAccountTakeWake(createView('a', { limitedUntil: hourAheadIso }), null, nowMs), false, 'not usable');
    const fableSpent = createView('a', {}, [createBucket('session', 10), createBucket('weekly_all', 30), createBucket('weekly_scoped', 100)]);
    assert.equal(checkCanAccountTakeWake(fableSpent, 'claude-fable-5-1', nowMs), false, 'Fable\'s own window stops Fable');
    assert.equal(checkCanAccountTakeWake(fableSpent, 'sonnet', nowMs), true, 'and nothing else');
  });

  it('an account a conversation KEEPS (pinned, or auto-switch OFF) takes its wake at the five-hour ceiling, never with a weekly window its model drains used up', () => {
    assert.equal(checkCanAccountTakeKeptWake(createView('a', {}, [createBucket('session', 95), createBucket('weekly_all', 30)]), null, nowMs), true, 'the 90 % bar is lifted');
    assert.equal(checkCanAccountTakeKeptWake(createView('a', {}, [createBucket('session', 10), createBucket('weekly_all', 100)]), null, nowMs), false, 'a limit in all but the mark');
    assert.equal(checkCanAccountTakeKeptWake(createView('a', { limitedUntil: hourAheadIso }), null, nowMs), false, 'limited');
    const fableSpent = createView('a', {}, [createBucket('session', 10), createBucket('weekly_all', 30), createBucket('weekly_scoped', 100)]);
    assert.equal(checkCanAccountTakeKeptWake(fableSpent, 'claude-fable-5-1', nowMs), false);
    assert.equal(checkCanAccountTakeKeptWake(fableSpent, 'sonnet', nowMs), true);
  });

  it('a move off the own account is recorded as a sign-in move when that is signed out or refused, a limit move when limited or out of credit, else spread', () => {
    assert.equal(getWakeMoveSource(createView('a', { loggedIn: false }), nowMs), 'signIn');
    assert.equal(getWakeMoveSource(createView('a', { authRefusal: { at: hourAgoIso, reason: 'signedOut' } }), nowMs), 'signIn');
    assert.equal(getWakeMoveSource(createView('a', { limitedUntil: hourAheadIso }), nowMs), 'limit');
    assert.equal(getWakeMoveSource(createView('a', { creditExhaustedAt: hourAgoIso }), nowMs), 'limit');
    assert.equal(getWakeMoveSource(createView('a'), nowMs), 'spread');
  });
});

describe('accountLoad/wakeAdmission — whether a waiting wake may move at all', () => {
  it('with auto-switch ON; with it OFF only off an account that is signed out or refused — a limited one keeps it (the operator picks)', () => {
    assert.equal(checkIsWakeMoveAllowed(true, createView('a', { limitedUntil: hourAheadIso })), true);
    assert.equal(checkIsWakeMoveAllowed(false, createView('a', { limitedUntil: hourAheadIso })), false);
    assert.equal(checkIsWakeMoveAllowed(false, createView('a')), false);
    assert.equal(checkIsWakeMoveAllowed(false, createView('a', { loggedIn: false })), true);
    assert.equal(checkIsWakeMoveAllowed(false, createView('a', { authRefusal: { at: hourAgoIso, reason: 'orgDisabled' } })), true);
  });
});

describe('accountLoad/wakeAdmission — where a waiting wake may go', () => {
  const allTake = (): boolean => true;
  const base = { ownAccount: 'a', isOwnPinned: false, isMoveAllowed: true, moveOrder: ['c', 'a', 'b'], canTakeKeptWake: allTake, canTakeWake: allTake };

  it('its own account first, then the others in the move order, each once', () => {
    assert.deepEqual(getWakeCandidateAccounts(base), ['a', 'c', 'b']);
    assert.deepEqual(getWakeCandidateAccounts({ ...base, moveOrder: ['b', 'b', 'c'] }), ['a', 'b', 'c']);
  });

  it('an account that cannot take the wake is left out — the own one too', () => {
    assert.deepEqual(getWakeCandidateAccounts({ ...base, canTakeWake: (account) => account !== 'a' }), ['c', 'b']);
    assert.deepEqual(getWakeCandidateAccounts({ ...base, canTakeWake: (account) => account === 'b' }), ['b']);
  });

  it('pinned by the operator: its own account only, never moved — admitted there as soon as it is usable, the five-hour ceiling not counted', () => {
    assert.deepEqual(getWakeCandidateAccounts({ ...base, isOwnPinned: true }), ['a']);
    assert.deepEqual(getWakeCandidateAccounts({ ...base, isOwnPinned: true, canTakeWake: (account) => account !== 'a' }), ['a'], 'at ≥ 90 % it still goes on its own account');
    assert.deepEqual(getWakeCandidateAccounts({ ...base, isOwnPinned: true, canTakeKeptWake: (account) => account !== 'a' }), [], 'limited, or a weekly window used up: it waits for its own');
  });

  it('a move not allowed (auto-switch OFF): its own account only, as soon as it is usable', () => {
    assert.deepEqual(getWakeCandidateAccounts({ ...base, isMoveAllowed: false, canTakeWake: (account) => account !== 'a' }), ['a']);
    assert.deepEqual(getWakeCandidateAccounts({ ...base, isMoveAllowed: false, canTakeKeptWake: (account) => account !== 'a' }), []);
  });
});

describe('accountLoad/wakeAdmission — one admission pass', () => {
  it('the order: the higher priority first, then the oldest, then the key', () => {
    const wakes = [
      createWake('low-old', ['a'], { rank: 1, heldSinceMs: 1 }),
      createWake('top', ['a'], { rank: -2, heldSinceMs: 9 }),
      createWake('mid-b', ['a'], { rank: 0, heldSinceMs: 5 }),
      createWake('mid-a', ['a'], { rank: 0, heldSinceMs: 5 }),
      createWake('mid-old', ['a'], { rank: 0, heldSinceMs: 2 }),
    ];
    assert.deepEqual([...wakes].sort(compareWaitingWakes).map((wake) => wake.key), ['top', 'mid-old', 'mid-a', 'mid-b', 'low-old']);
  });

  it('one wake per account per spacing: four wakes on A admit one at a time, 2 min apart', () => {
    const wakes = ['w1', 'w2', 'w3', 'w4'].map((key, index) => createWake(key, ['a'], { heldSinceMs: nowMs - 10 * minuteMs + index }));
    const lastAdmittedAtMs = new Map<string, number>();
    const admittedAt: Array<[string, number]> = [];
    let waiting = wakes;
    for (let atMs = nowMs; waiting.length > 0; atMs += minuteMs) {
      const plan = planWakeAdmission({ wakes: waiting, lastAdmittedAtMs, nowMs: atMs, spacingMs });
      for (const { key, account } of plan.admissions) {
        lastAdmittedAtMs.set(account, atMs);
        admittedAt.push([key, atMs]);
      }
      waiting = waiting.filter((wake) => !plan.admissions.some((admission) => admission.key === wake.key));
    }
    assert.deepEqual(admittedAt, [['w1', nowMs], ['w2', nowMs + 2 * minuteMs], ['w3', nowMs + 4 * minuteMs], ['w4', nowMs + 6 * minuteMs]]);
  });

  it('several accounts admit in parallel; a wake whose own account is in its spacing goes to the next free one', () => {
    const plan = planWakeAdmission({
      wakes: [createWake('w1', ['a', 'b']), createWake('w2', ['a', 'b']), createWake('w3', ['a', 'b'])],
      lastAdmittedAtMs: new Map(),
      nowMs,
      spacingMs,
    });
    assert.deepEqual(plan.admissions, [{ key: 'w1', account: 'a' }, { key: 'w2', account: 'b' }]);
    assert.deepEqual(plan.waiting, [{ key: 'w3', aheadCount: 0 }]);
    assert.equal(plan.nextSpacingEndMs, nowMs + spacingMs, 'the next pass when the first of its accounts is free again');
  });

  it('a wake none of whose accounts is free holds back nobody: a younger wake another account takes goes now', () => {
    const plan = planWakeAdmission({
      wakes: [createWake('old-on-a', ['a'], { heldSinceMs: 1 }), createWake('young-on-b', ['b'], { heldSinceMs: 2 })],
      lastAdmittedAtMs: new Map([['a', nowMs - minuteMs]]),
      nowMs,
      spacingMs,
    });
    assert.deepEqual(plan.admissions, [{ key: 'young-on-b', account: 'b' }]);
    assert.deepEqual(plan.waiting, [{ key: 'old-on-a', aheadCount: 0 }]);
    assert.equal(plan.nextSpacingEndMs, nowMs + minuteMs, 'A\'s spacing ends a minute from now');
  });

  it('the priority goes first: the Highest wake takes the free account ahead of an older Low one', () => {
    const plan = planWakeAdmission({
      wakes: [createWake('low', ['a'], { rank: 1, heldSinceMs: 1 }), createWake('highest', ['a'], { rank: -2, heldSinceMs: 9 })],
      lastAdmittedAtMs: new Map(),
      nowMs,
      spacingMs,
    });
    assert.deepEqual(plan.admissions, [{ key: 'highest', account: 'a' }]);
  });

  it('a wake with no account to go to waits with a count of those ahead; no spacing end matters to it', () => {
    const plan = planWakeAdmission({
      wakes: [createWake('w1', [], { heldSinceMs: 1 }), createWake('w2', [], { heldSinceMs: 2 }), createWake('w3', ['a'], { heldSinceMs: 3 })],
      lastAdmittedAtMs: new Map([['b', nowMs]]),
      nowMs,
      spacingMs,
    });
    assert.deepEqual(plan.admissions, [{ key: 'w3', account: 'a' }]);
    assert.deepEqual(plan.waiting, [{ key: 'w1', aheadCount: 0 }, { key: 'w2', aheadCount: 1 }]);
    assert.equal(plan.nextSpacingEndMs, null);
  });

  it('an account whose spacing has passed admits again', () => {
    const plan = planWakeAdmission({ wakes: [createWake('w1', ['a'])], lastAdmittedAtMs: new Map([['a', nowMs - spacingMs]]), nowMs, spacingMs });
    assert.deepEqual(plan.admissions, [{ key: 'w1', account: 'a' }]);
  });
});
