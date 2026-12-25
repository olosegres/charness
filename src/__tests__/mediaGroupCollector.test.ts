import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createMediaGroupCollector } from '../utils/mediaGroupCollector';

/** Resolve after `ms` real milliseconds — drives the debounce with real timers. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Short debounce so the suite stays fast while exercising real timers. */
const testDebounceMs = 50;
/** The most a group waits for one expected item: far beyond what a test that does not test it lets pass. */
const testMaxExpectMs = 10_000;

describe('createMediaGroupCollector — debounced batching', () => {
  it('flushes ONE batch with all items in arrival order', async () => {
    const flushes: Array<{ groupKey: string; items: number[] }> = [];
    const collector = createMediaGroupCollector<number>({
      debounceMs: testDebounceMs,
      maxExpectMs: testMaxExpectMs,
      onFlush: (groupKey, items) => flushes.push({ groupKey, items }),
    });

    collector.collect('g', 1);
    collector.collect('g', 2);
    collector.collect('g', 3);
    assert.equal(flushes.length, 0, 'must not flush before the quiet period');

    await wait(testDebounceMs * 2);
    assert.equal(flushes.length, 1, 'one combined flush, not three');
    assert.deepEqual(flushes[0], { groupKey: 'g', items: [1, 2, 3] });
    assert.equal(collector.size, 0, 'group dropped after flush');
  });

  it('resets the debounce when a late item arrives (no premature flush)', (testContext) => {
    // A clock the test drives: with real timers this asserts «not yet» 30 ms after a 50 ms timer was armed, and a busy machine that is late by
    // 20 ms flushes in between — the test failed for that, not for anything in the collector.
    testContext.mock.timers.enable({ apis: ['setTimeout'] });
    const flushes: number[][] = [];
    const collector = createMediaGroupCollector<number>({
      debounceMs: testDebounceMs,
      maxExpectMs: testMaxExpectMs,
      onFlush: (_groupKey, items) => flushes.push(items),
    });

    collector.collect('g', 1);
    // Almost the full window passes, then a late item that must re-arm it.
    testContext.mock.timers.tick(testDebounceMs * 0.6);
    collector.collect('g', 2);
    // The original timer would have fired by now had it NOT been reset.
    testContext.mock.timers.tick(testDebounceMs * 0.6);
    assert.equal(flushes.length, 0, 'late item must reset the timer');

    testContext.mock.timers.tick(testDebounceMs);
    assert.deepEqual(flushes, [[1, 2]], 'both items flush together after the reset window');
  });

  it('keeps two groups independent (own timers, own batches)', async () => {
    const flushes: Array<{ groupKey: string; items: number[] }> = [];
    const collector = createMediaGroupCollector<number>({
      debounceMs: testDebounceMs,
      maxExpectMs: testMaxExpectMs,
      onFlush: (groupKey, items) => flushes.push({ groupKey, items }),
    });

    collector.collect('a', 1);
    collector.collect('b', 10);
    collector.collect('a', 2);
    collector.collect('b', 20);
    assert.equal(collector.size, 2);

    await wait(testDebounceMs * 2);
    const byKey = new Map(flushes.map((f) => [f.groupKey, f.items]));
    assert.deepEqual(byKey.get('a'), [1, 2]);
    assert.deepEqual(byKey.get('b'), [10, 20]);
    assert.equal(flushes.length, 2, 'one flush per group');
  });

  it('starts a fresh group after a flush (same key reused)', async () => {
    const flushes: number[][] = [];
    const collector = createMediaGroupCollector<number>({
      debounceMs: testDebounceMs,
      maxExpectMs: testMaxExpectMs,
      onFlush: (_groupKey, items) => flushes.push(items),
    });

    collector.collect('g', 1);
    await wait(testDebounceMs * 2);
    collector.collect('g', 2);
    await wait(testDebounceMs * 2);

    assert.deepEqual(flushes, [[1], [2]], 'second album under the same key is its own batch');
  });
});

describe('createMediaGroupCollector — an item on its way holds its group open (TGC-113)', () => {
  function createCollector(testContext: TestContext) {
    testContext.mock.timers.enable({ apis: ['setTimeout'] });
    const flushes: number[][] = [];
    const collector = createMediaGroupCollector<number>({
      debounceMs: testDebounceMs,
      maxExpectMs: testMaxExpectMs,
      onFlush: (_groupKey, items) => flushes.push(items),
    });
    return { collector, flushes, tick: (ms: number) => testContext.mock.timers.tick(ms) };
  }

  it('items that each take longer than the quiet period, one after another, are one batch', (testContext) => {
    const { collector, flushes, tick } = createCollector(testContext);
    for (const item of [1, 2, 3]) {
      const stopExpecting = collector.expectItem('g');
      tick(testDebounceMs * 5);
      collector.collect('g', item);
      stopExpecting();
      tick(testDebounceMs * 0.6);
    }
    assert.deepEqual(flushes, []);
    tick(testDebounceMs);
    assert.deepEqual(flushes, [[1, 2, 3]]);
    assert.equal(collector.size, 0);
  });

  it('items on their way at the same time: the group settles after the last of them', (testContext) => {
    const { collector, flushes, tick } = createCollector(testContext);
    const stopExpectingFirst = collector.expectItem('g');
    const stopExpectingSecond = collector.expectItem('g');
    collector.collect('g', 2);
    stopExpectingSecond();
    stopExpectingSecond();
    tick(testDebounceMs * 5);
    assert.deepEqual(flushes, [], 'the first one is still on its way, however often the second one says it is there');
    collector.collect('g', 1);
    stopExpectingFirst();
    tick(testDebounceMs);
    assert.deepEqual(flushes, [[2, 1]]);
  });

  it('an item that failed no longer holds the group: the rest goes', (testContext) => {
    const { collector, flushes, tick } = createCollector(testContext);
    collector.collect('g', 1);
    const stopExpecting = collector.expectItem('g');
    tick(testDebounceMs * 5);
    assert.equal(collector.checkShouldAnnounceOnce('g'), true);
    stopExpecting();
    tick(testDebounceMs);
    assert.deepEqual(flushes, [[1]]);
  });

  it('an item that never comes holds the group up to the limit; one that comes after it is a batch of its own, not lost', (testContext) => {
    const { collector, flushes, tick } = createCollector(testContext);
    collector.collect('g', 1);
    const stopExpecting = collector.expectItem('g');
    tick(testMaxExpectMs - 1);
    assert.deepEqual(flushes, []);
    tick(1);
    tick(testDebounceMs);
    assert.deepEqual(flushes, [[1]], 'the album goes without it');
    collector.collect('g', 2);
    const stopExpectingThird = collector.expectItem('g');
    stopExpecting();
    tick(testDebounceMs * 5);
    assert.deepEqual(flushes, [[1]], 'the late item\'s end is not taken for the third one\'s');
    collector.collect('g', 3);
    stopExpectingThird();
    tick(testDebounceMs);
    assert.deepEqual(flushes, [[1], [2, 3]]);
  });
});

describe('createMediaGroupCollector — per-group one-shot announcement', () => {
  it('returns true once, then false until the group flushes', async () => {
    const collector = createMediaGroupCollector<number>({
      debounceMs: testDebounceMs,
      maxExpectMs: testMaxExpectMs,
      onFlush: () => {},
    });

    assert.equal(collector.checkShouldAnnounceOnce('g'), true, 'first claim wins');
    assert.equal(collector.checkShouldAnnounceOnce('g'), false, 'subsequent claims suppressed');
    assert.equal(collector.checkShouldAnnounceOnce('g'), false);

    // An item-less group still exists to hold the claim and flushes on timeout.
    await wait(testDebounceMs * 2);
    assert.equal(collector.size, 0, 'claim-only group is dropped on flush');

    // After the group is gone, the guard re-opens for a brand-new album.
    assert.equal(collector.checkShouldAnnounceOnce('g'), true, 'guard re-opens for a new group');
  });

  it('tracks the announcement guard independently per group', () => {
    const collector = createMediaGroupCollector<number>({
      debounceMs: testDebounceMs,
      maxExpectMs: testMaxExpectMs,
      onFlush: () => {},
    });

    assert.equal(collector.checkShouldAnnounceOnce('a'), true);
    assert.equal(collector.checkShouldAnnounceOnce('b'), true, 'group b has its own guard');
    assert.equal(collector.checkShouldAnnounceOnce('a'), false);
    assert.equal(collector.checkShouldAnnounceOnce('b'), false);
  });

  it('clears the guard after a flush carrying real items', async () => {
    const collector = createMediaGroupCollector<number>({
      debounceMs: testDebounceMs,
      maxExpectMs: testMaxExpectMs,
      onFlush: () => {},
    });

    collector.collect('g', 1);
    assert.equal(collector.checkShouldAnnounceOnce('g'), true, 'claimable while the album is open');
    await wait(testDebounceMs * 2);
    assert.equal(collector.checkShouldAnnounceOnce('g'), true, 'guard reset once the album flushed');
  });
});

describe('createMediaGroupCollector — the bot stops while groups are open (TGC-113)', () => {
  it('names the groups that lose something, once, and hands nothing of them over afterwards', (testContext) => {
    testContext.mock.timers.enable({ apis: ['setTimeout'] });
    const flushes: string[] = [];
    const collector = createMediaGroupCollector<number>({ debounceMs: testDebounceMs, maxExpectMs: testMaxExpectMs, onFlush: (groupKey) => flushes.push(groupKey) });
    collector.collect('collected', 1);
    const stopExpecting = collector.expectItem('expected');
    collector.checkShouldAnnounceOnce('only a hint');

    assert.deepEqual(collector.close(), ['collected', 'expected']);
    assert.equal(collector.size, 0);
    // The download still running ends, and the item behind it in the topic's queue begins: told as lost, none of it may go out.
    collector.collect('expected', 1);
    stopExpecting();
    collector.expectItem('expected')();
    collector.collect('expected', 2);
    assert.equal(collector.checkShouldAnnounceOnce('expected'), false, 'nor is anything more said about it');
    testContext.mock.timers.tick(testMaxExpectMs * 2);
    assert.deepEqual(flushes, []);
    assert.deepEqual(collector.close(), [], 'told once');
  });

  it('does not name a group of which nothing can be lost: its items brought no file, and none is on its way', () => {
    const collector = createMediaGroupCollector<string | null>({ debounceMs: testDebounceMs, maxExpectMs: testMaxExpectMs, checkIsLosable: (file) => file !== null, onFlush: () => {} });
    collector.collect('all failed', null);
    collector.collect('one failed', null);
    collector.collect('one failed', 'photo');
    collector.collect('one failed, one coming', null);
    collector.expectItem('one failed, one coming');
    assert.deepEqual(collector.close(), ['one failed', 'one failed, one coming']);
  });
});
