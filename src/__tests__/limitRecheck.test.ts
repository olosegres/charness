/**
 * @description The 30-minute re-check of the limit marks (`accountLoad/limitRecheck.ts`): which marks fresh figures clear (only figures
 * read after the mark, fresh, every shared window known and below 100 % as of now; an older mark without its moment counts as set at the
 * boot) and which armed limit waits fire then (on a cleared account, aimed at one, or — auto-switch ON — with one in their chain; OFF
 * keeps its own account). The bot's wiring (a usage poll runs it at most every 30 minutes, the fired waits join the wake queue) is
 * `coldWakeCallers.test.ts`; the whole loop at process level is `wakeQueueE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { listLimitMarksToClear, listLimitWaitsToFire, type ArmedLimitWait, type LimitRecheckAccount } from '../accountLoad/limitRecheck';
import type { ClaudeUsageBucket, ClaudeUsageSnapshot } from '../utils/claudeUsage';

const nowMs = Date.parse('2026-12-16T10:00:00.000Z');
const minuteMs = 60_000;
const isoAt = (offsetMinutes: number): string => new Date(nowMs + offsetMinutes * minuteMs).toISOString();
const bootMs = nowMs - 120 * minuteMs;

function createUsage(fetchedAtOffsetMinutes: number, sessionPercent: number, weeklyPercent: number, overrides: Partial<ClaudeUsageSnapshot> = {}): ClaudeUsageSnapshot {
  const buckets: ClaudeUsageBucket[] = [
    { kind: 'session', percent: sessionPercent, resetsAt: isoAt(60), scopeModel: null },
    { kind: 'weekly_all', percent: weeklyPercent, resetsAt: isoAt(3_000), scopeModel: null },
  ];
  return { fetchedAt: isoAt(fetchedAtOffsetMinutes), source: 'api', buckets, ...overrides };
}

function createAccount(overrides: Partial<LimitRecheckAccount>): LimitRecheckAccount {
  return { name: 'a', limitedUntil: isoAt(90), limitedAt: isoAt(-40), usage: createUsage(-5, 40, 60), ...overrides };
}

function listCleared(accounts: LimitRecheckAccount[]): string[] {
  return listLimitMarksToClear({ accounts, nowMs, markTimeFallbackMs: bootMs });
}

describe('accountLoad/limitRecheck — which limit marks the re-check clears', () => {
  it('a mark ahead, fresh figures read after it, every shared window below 100 %: cleared', () => {
    assert.deepEqual(listCleared([createAccount({})]), ['a']);
  });

  it('figures read before the mark (they may lag the limit) never clear it', () => {
    assert.deepEqual(listCleared([createAccount({ limitedAt: isoAt(-3), usage: createUsage(-5, 40, 60) })]), []);
  });

  it('stale figures, no figures, or a window that is used up or unknown keep the mark', () => {
    assert.deepEqual(listCleared([createAccount({ usage: createUsage(-5, 40, 60, { isStale: true }) })]), []);
    assert.deepEqual(listCleared([createAccount({ usage: undefined })]), []);
    assert.deepEqual(listCleared([createAccount({ usage: createUsage(-5, 100, 60) })]), [], 'the five-hour window is full');
    assert.deepEqual(listCleared([createAccount({ usage: createUsage(-5, 40, 100) })]), [], 'the weekly one is');
    const sessionOnly = createUsage(-5, 40, 60);
    assert.deepEqual(listCleared([createAccount({ usage: { ...sessionOnly, buckets: sessionOnly.buckets.slice(0, 1) } })]), [], 'the weekly window is unknown');
  });

  it('a full window whose reset has passed reads as empty', () => {
    const usage = createUsage(-5, 100, 60);
    usage.buckets[0] = { ...usage.buckets[0], resetsAt: isoAt(-1) };
    assert.deepEqual(listCleared([createAccount({ usage })]), ['a']);
  });

  it('a mark that is no longer ahead, or none, is nothing to clear', () => {
    assert.deepEqual(listCleared([createAccount({ limitedUntil: isoAt(-1) }), createAccount({ name: 'b', limitedUntil: null })]), []);
  });

  it('an older mark without its own moment counts as set at the boot: only figures read since the boot clear it', () => {
    assert.deepEqual(listCleared([createAccount({ limitedAt: null, usage: createUsage(-5, 40, 60) })]), ['a']);
    assert.deepEqual(listCleared([createAccount({ limitedAt: null, usage: createUsage(-150, 40, 60) })]), []);
  });
});

describe('accountLoad/limitRecheck — which armed limit waits fire once marks are cleared', () => {
  const waits: ArmedLimitWait[] = [
    { key: 'on-b', ownAccount: 'b', resumeOnAccount: null, isAutoSwitchOn: false },
    { key: 'aimed-at-b', ownAccount: 'a', resumeOnAccount: 'b', isAutoSwitchOn: false },
    { key: 'switch-on', ownAccount: 'a', resumeOnAccount: null, isAutoSwitchOn: true },
    { key: 'switch-off', ownAccount: 'a', resumeOnAccount: null, isAutoSwitchOn: false },
  ];

  it('on the cleared account, aimed at it, or with it in the chain and auto-switch ON — never a wait whose switch is OFF on another account', () => {
    assert.deepEqual(listLimitWaitsToFire({ waits, clearedAccounts: new Set(['b']), chainAccounts: new Set(['a', 'b']) }), ['on-b', 'aimed-at-b', 'switch-on']);
  });

  it('a cleared account the chain does not hold moves no wait whose own it is not', () => {
    assert.deepEqual(listLimitWaitsToFire({ waits, clearedAccounts: new Set(['b']), chainAccounts: new Set(['a']) }), ['on-b', 'aimed-at-b']);
  });

  it('nothing cleared, nothing fires', () => {
    assert.deepEqual(listLimitWaitsToFire({ waits, clearedAccounts: new Set(), chainAccounts: new Set(['a', 'b']) }), []);
  });
});
