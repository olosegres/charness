/**
 * @description The per-project balancer's pure rules (`trackers/projectBalance.ts`, S4c): the fair order, which places get an offer,
 * the victim an offer names, and the queue request kinds. The slots' use of them is `taskAgentSlots.test.ts`; the process-level
 * balancer `jiraProjectBalanceE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findOfferPlaces, getQueueRequestKind, getStarvedProjects, orderBalancedWaitPlaces, pickBalanceVictim, pickOfferedBalanceVictim, type OfferCandidatePlace } from '../trackers/projectBalance';
import type { PauseHolder } from '../trackers/priorityPause';

const nowMs = 10 * 60 * 60 * 1000;
const minuteMs = 60 * 1000;
const protectionMs = 30 * minuteMs;

interface TestPlace {
  name: string;
  rank: number;
  project: string;
}

function order(places: TestPlace[], starved: string[], isOn = true): string[] {
  return orderBalancedWaitPlaces(places, (place) => place.rank, (place) => place.project, new Set(starved), isOn).map((place) => place.name);
}

function createHolder(conversationKey: string, overrides: Partial<PauseHolder> = {}): PauseHolder {
  return { conversationKey, project: `jira:${conversationKey.split('-')[0]}`, rank: 0, isTop: false, startedAt: nowMs - 60 * minuteMs, lastPersonWordAt: null, resumedAt: null, isHandOverHeld: true, ...overrides };
}

function createCandidate(conversationKey: string, overrides: Partial<OfferCandidatePlace> = {}): OfferCandidatePlace {
  return { conversationKey, project: `jira:${conversationKey.split('-')[0]}`, isHandOverPlace: true, isHanded: true, ...overrides };
}

describe('orderBalancedWaitPlaces', () => {
  it('within a rank a starved project\'s place goes first; priority stays first; off — today\'s order exactly', () => {
    const places: TestPlace[] = [
      { name: 'ABC-9', rank: 0, project: 'jira:ABC' },
      { name: 'XYZ-1', rank: 0, project: 'jira:XYZ' },
      { name: 'MNO-3', rank: -1, project: 'jira:MNO' },
    ];
    assert.deepEqual(order(places, ['jira:XYZ']), ['MNO-3', 'XYZ-1', 'ABC-9']);
    assert.deepEqual(order(places, ['jira:XYZ'], false), ['MNO-3', 'ABC-9', 'XYZ-1']);
  });

  it('a starved project\'s Medium waits behind another project\'s High', () => {
    assert.deepEqual(order([{ name: 'XYZ-1', rank: 0, project: 'jira:XYZ' }, { name: 'ABC-2', rank: -1, project: 'jira:ABC' }], ['jira:XYZ']), ['ABC-2', 'XYZ-1']);
  });
});

describe('getStarvedProjects', () => {
  it('a waiting project with nothing running', () => {
    assert.deepEqual([...getStarvedProjects(['jira:A', 'jira:B', 'jira:A'], new Map([['jira:A', 2]]))], ['jira:B']);
  });
});

describe('findOfferPlaces', () => {
  it('one per starved project: its first hand-over place of a handed issue', () => {
    const places = [createCandidate('XYZ-1', { isHandOverPlace: false }), createCandidate('XYZ-2'), createCandidate('XYZ-3'), createCandidate('GHI-1', { isHanded: false })];
    assert.deepEqual(findOfferPlaces(places, new Set(['jira:XYZ', 'jira:GHI'])), ['XYZ-2']);
  });

  it('none while another place of the project has an unanswered offer; a «wait» passes it on; a failed offer is never offered again', () => {
    const open = createCandidate('XYZ-1', { offer: { offeredAt: 1, state: 'open' } });
    assert.deepEqual(findOfferPlaces([open, createCandidate('XYZ-2')], new Set(['jira:XYZ'])), []);
    const waited = createCandidate('XYZ-1', { offer: { offeredAt: 1, state: 'open', decision: 'wait' } });
    assert.deepEqual(findOfferPlaces([waited, createCandidate('XYZ-2')], new Set(['jira:XYZ'])), ['XYZ-2']);
    const failed = createCandidate('XYZ-1', { offer: { offeredAt: 1, state: 'failed' } });
    assert.deepEqual(findOfferPlaces([failed, createCandidate('XYZ-2')], new Set(['jira:XYZ'])), ['XYZ-2']);
    const ended = createCandidate('XYZ-1', { offer: { offeredAt: 1, state: 'ended' } });
    assert.deepEqual(findOfferPlaces([ended], new Set(['jira:XYZ'])), ['XYZ-1'], 'an offer that ended may be followed by a new one');
  });

  it('a project that is not starved gets none', () => {
    assert.deepEqual(findOfferPlaces([createCandidate('ABC-1')], new Set()), []);
  });
});

describe('pickBalanceVictim', () => {
  const pick = (holders: PauseHolder[], takerRank = 0): string | null => pickBalanceVictim({ holders, takerRank, nowMs, protectionMs });

  it('the newest start of a crowded project; a project\'s only issue never', () => {
    assert.equal(pick([createHolder('ABC-1'), createHolder('ABC-2', { startedAt: nowMs - 10 * minuteMs }), createHolder('DEF-1', { startedAt: nowMs - minuteMs })]), 'ABC-2');
    assert.equal(pick([createHolder('ABC-1'), createHolder('DEF-1')]), null, 'one running each: no offer');
  });

  it('protected, top, of a higher priority than the waiting issue, or held by a mention only: skipped', () => {
    const base = [createHolder('ABC-1', { startedAt: nowMs - 50 * minuteMs })];
    assert.equal(pick([...base, createHolder('ABC-2', { startedAt: nowMs - 20 * minuteMs, lastPersonWordAt: nowMs - 10 * minuteMs })]), 'ABC-1');
    assert.equal(pick([...base, createHolder('ABC-2', { isTop: true, rank: -2 })]), 'ABC-1');
    assert.equal(pick([createHolder('ABC-1', { rank: 0 }), createHolder('ABC-2', { rank: 0 })], 1), null, 'a Low waiting issue never stops Medium ones');
    assert.equal(pick([...base, createHolder('ABC-2', { isHandOverHeld: false, startedAt: nowMs })]), 'ABC-1');
  });
});

describe('pickOfferedBalanceVictim', () => {
  const holders = [createHolder('ABC-1', { startedAt: nowMs - 50 * minuteMs }), createHolder('ABC-2', { startedAt: nowMs - 10 * minuteMs })];
  const pick = (current: PauseHolder[], offered: string | undefined): string | null => pickOfferedBalanceVictim({ holders: current, takerRank: 0, nowMs, protectionMs }, offered);

  it('the offered issue while it may still be paused, though a fresh pick would name a newer one', () => {
    assert.equal(pick(holders, 'ABC-1'), 'ABC-1');
  });

  it('none offered, or the offered one no longer qualifies (a person\'s word since, or gone): the fresh pick', () => {
    assert.equal(pick(holders, undefined), 'ABC-2');
    assert.equal(pick([createHolder('ABC-1', { startedAt: nowMs - 50 * minuteMs, lastPersonWordAt: nowMs - minuteMs }), holders[1]], 'ABC-1'), 'ABC-2');
    assert.equal(pick(holders, 'ABC-9'), 'ABC-2');
  });
});

describe('getQueueRequestKind', () => {
  it('reads the queue attribute; any other request is none', () => {
    assert.equal(getQueueRequestKind({ attributes: { queue: 'offer' } }), 'offer');
    assert.equal(getQueueRequestKind({ attributes: { queue: 'reply' } }), 'reply');
    assert.equal(getQueueRequestKind({ attributes: {} }), null);
    assert.equal(getQueueRequestKind({ attributes: { queue: 'other' } }), null);
  });
});
