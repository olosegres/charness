/**
 * @description Which working tracker conversation a top-priority issue pauses (`trackers/priorityPause.ts`): pure. The slots' own use
 * of it — the pause in `checkIn`, the stamps it reads off the requests — is `taskAgentSlots.test.ts`; the process-level pause is
 * `jiraPriorityPauseE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkIsPauseProtected, countRunningByProject, getTrackerProject, getTrackerProjectSpace, pickPauseVictim, type PauseHolder } from '../trackers/priorityPause';

const protectionMs = 30 * 60 * 1000;
const nowMs = 10 * 60 * 60 * 1000;
const minuteMs = 60 * 1000;
/** Ranks of a five-level list (Highest … Lowest), as the Jira connector maps them. */
const rank = { Highest: -2, High: -1, Medium: 0, Low: 1, Lowest: 2 } as const;

function createHolder(conversationKey: string, overrides: Partial<PauseHolder> = {}): PauseHolder {
  return {
    conversationKey,
    project: `jira:${conversationKey.split('-')[0]}`,
    rank: rank.Low,
    isTop: false,
    startedAt: nowMs - 60 * minuteMs,
    lastPersonWordAt: null,
    resumedAt: null,
    isHandOverHeld: true,
    ...overrides,
  };
}

function pick(holders: PauseHolder[], takerRank: number = rank.Highest): string | null {
  return pickPauseVictim({ holders, takerRank, nowMs, protectionMs });
}

describe('getTrackerProject / countRunningByProject', () => {
  it('a conversation\'s project is its platform and space; the count is per project', () => {
    assert.equal(getTrackerProject({ platform: 'jira', space: 'ABC' }), 'jira:ABC');
    assert.equal(getTrackerProjectSpace('jira:ABC'), 'ABC');
    const counts = countRunningByProject([{ project: 'jira:A' }, { project: 'jira:A' }, { project: 'jira:B' }]);
    assert.deepEqual([...counts], [['jira:A', 2], ['jira:B', 1]]);
  });
});

describe('checkIsPauseProtected', () => {
  it('its own start never protects it, however new', () => {
    assert.equal(checkIsPauseProtected({ startedAt: nowMs - 5 * minuteMs, lastPersonWordAt: null, resumedAt: null }, nowMs, protectionMs), false);
  });

  it('a person\'s word AFTER its start protects it for 30 min; one at its start does not', () => {
    const startedAt = nowMs - 60 * minuteMs;
    assert.equal(checkIsPauseProtected({ startedAt, lastPersonWordAt: nowMs - 10 * minuteMs, resumedAt: null }, nowMs, protectionMs), true);
    assert.equal(checkIsPauseProtected({ startedAt, lastPersonWordAt: nowMs - 31 * minuteMs, resumedAt: null }, nowMs, protectionMs), false);
    assert.equal(checkIsPauseProtected({ startedAt, lastPersonWordAt: startedAt, resumedAt: null }, nowMs, protectionMs), false);
  });

  it('a resume protects it for 30 min', () => {
    assert.equal(checkIsPauseProtected({ startedAt: 0, lastPersonWordAt: null, resumedAt: nowMs - 29 * minuteMs }, nowMs, protectionMs), true);
    assert.equal(checkIsPauseProtected({ startedAt: 0, lastPersonWordAt: null, resumedAt: nowMs - 30 * minuteMs }, nowMs, protectionMs), false);
  });
});

describe('pickPauseVictim', () => {
  it('two Low issues: the one started later, also when it started 5 min ago', () => {
    const victim = pick([createHolder('PROJ-1', { startedAt: nowMs - 60 * minuteMs }), createHolder('PROJ-2', { startedAt: nowMs - 5 * minuteMs })]);
    assert.equal(victim, 'PROJ-2');
  });

  it('the lowest priority goes before a later start of a higher one', () => {
    const victim = pick([createHolder('PROJ-1', { rank: rank.Low, startedAt: nowMs - 60 * minuteMs }), createHolder('PROJ-2', { rank: rank.Medium, startedAt: nowMs - minuteMs })]);
    assert.equal(victim, 'PROJ-1');
  });

  it('a protected issue is skipped: a word after its start, or a resume, within 30 min', () => {
    assert.equal(pick([createHolder('PROJ-1'), createHolder('PROJ-2', { startedAt: nowMs - 20 * minuteMs, lastPersonWordAt: nowMs - 10 * minuteMs })]), 'PROJ-1');
    assert.equal(pick([createHolder('PROJ-1'), createHolder('PROJ-2', { startedAt: nowMs - 5 * minuteMs, resumedAt: nowMs - 10 * minuteMs })]), 'PROJ-1');
  });

  it('an issue held only by an acting mention, a top-level one and one not below the taker are never picked', () => {
    assert.equal(pick([createHolder('PROJ-1', { isHandOverHeld: false })]), null);
    assert.equal(pick([createHolder('PROJ-1', { isTop: true, rank: rank.Highest })]), null);
    assert.equal(pick([createHolder('PROJ-1', { rank: rank.High })], rank.High), null);
  });

  it('all protected or top-level → nothing', () => {
    assert.equal(pick([createHolder('PROJ-1', { resumedAt: nowMs - minuteMs }), createHolder('PROJ-2', { isTop: true, rank: rank.Highest })]), null);
  });

  it('a crowded project\'s issue first, even of a higher priority: ABC runs 3 Medium, DEF runs 1 Low → ABC\'s newest Medium', () => {
    const holders = [
      createHolder('ABC-1', { rank: rank.Medium, startedAt: nowMs - 50 * minuteMs }),
      createHolder('ABC-2', { rank: rank.Medium, startedAt: nowMs - 40 * minuteMs }),
      createHolder('ABC-3', { rank: rank.Medium, startedAt: nowMs - 30 * minuteMs }),
      createHolder('DEF-1', { rank: rank.Low, startedAt: nowMs - 10 * minuteMs }),
    ];
    assert.equal(pick(holders), 'ABC-3');
  });

  it('no crowded project: the lowest priority — ABC, DEF, GHI, MNO one each, DEF\'s is Low → DEF', () => {
    const holders = [
      createHolder('ABC-1', { rank: rank.Medium }),
      createHolder('DEF-1', { rank: rank.Low, startedAt: nowMs - 90 * minuteMs }),
      createHolder('GHI-1', { rank: rank.Medium, startedAt: nowMs - minuteMs }),
      createHolder('MNO-1', { rank: rank.Medium }),
    ];
    assert.equal(pick(holders), 'DEF-1');
  });

  it('a reservation counts for its project\'s running issues though it is never a victim itself', () => {
    const holders = [
      createHolder('ABC-1', { rank: rank.Medium, startedAt: nowMs - 50 * minuteMs }),
      createHolder('ABC-2', { isHandOverHeld: false, startedAt: nowMs }),
      createHolder('DEF-1', { rank: rank.Low }),
    ];
    assert.equal(pick(holders), 'ABC-1', 'ABC runs two (one a reservation): its eligible issue goes before DEF\'s only one');
  });
});
