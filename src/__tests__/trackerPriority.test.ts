/**
 * @description The tracker-neutral priority order of the task-agent wait list (`trackers/priority.ts`): a priority's rank from its
 * place in the tracker's ordered list (counted from the middle), and the order of the waiting places by rank, then their place in the
 * list. What the slots do with it — a new place inserted by rank, a change re-ordering the list, the failed-start move within a rank —
 * is `taskAgentSlots.test.ts` › "the wait list is ordered by priority, then oldest first".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compareWaitPlaces, createTrackerPriority, defaultTrackerPriorityRank, getTrackerPriorityRank, orderWaitPlaces } from '../trackers/priority';

describe('trackers/priority', () => {
  it('a five-level list (Highest … Lowest) ranks from its middle: Medium 0, above it -1 and -2, below it 1 and 2; only the first is the top', () => {
    const names = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
    assert.deepEqual(names.map((name, index) => createTrackerPriority(index, names.length, name)), [
      { rank: -2, label: 'Highest', isTop: true },
      { rank: -1, label: 'High', isTop: false },
      { rank: 0, label: 'Medium', isTop: false },
      { rank: 1, label: 'Low', isTop: false },
      { rank: 2, label: 'Lowest', isTop: false },
    ]);
  });

  it('an even list takes the lower of its two middle levels as 0, so no priority never ranks above an explicit upper-half one; one level is 0 and the top', () => {
    assert.deepEqual([0, 1, 2, 3].map((index) => createTrackerPriority(index, 4, `P${index + 1}`).rank), [-2, -1, 0, 1]);
    assert.deepEqual(createTrackerPriority(0, 1, 'Only'), { rank: 0, label: 'Only', isTop: true });
  });

  it('no priority ranks as the default 0', () => {
    assert.equal(defaultTrackerPriorityRank, 0);
    assert.equal(getTrackerPriorityRank(null), 0);
    assert.equal(getTrackerPriorityRank(undefined), 0);
    assert.equal(getTrackerPriorityRank({ rank: -1 }), -1);
  });

  it('the order: a lower rank first, then the place in the list — so two places of one rank keep the list\'s order', () => {
    assert.ok(compareWaitPlaces({ rank: -1, listIndex: 5 }, { rank: 0, listIndex: 0 }) < 0);
    assert.ok(compareWaitPlaces({ rank: 0, listIndex: 1 }, { rank: 0, listIndex: 2 }) < 0);
    const places = [{ key: 'a', rank: 1 }, { key: 'b', rank: 0 }, { key: 'c', rank: 1 }, { key: 'd', rank: -2 }, { key: 'e', rank: 0 }];
    assert.deepEqual(orderWaitPlaces(places, (place) => place.rank).map((place) => place.key), ['d', 'b', 'e', 'a', 'c']);
    assert.deepEqual(places.map((place) => place.key), ['a', 'b', 'c', 'd', 'e'], 'the list itself is left as it was');
  });
});
