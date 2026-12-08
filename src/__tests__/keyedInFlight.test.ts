/**
 * @description The per-key count of what is in flight: a mark stands until EVERY handling of the key has ended, an end counts once
 * however often it is called, other keys are not touched, `onCleared` runs when the last handling of a key ends, and a wait for that
 * end gives up after its timeout without leaving its waiter behind.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { KeyedInFlight } from '../utils/keyedInFlight';

/** Far longer than any of these tests waits for real: only the timeout case ticks its clock to it. */
const waitTimeoutMs = 60_000;

describe('KeyedInFlight', () => {
  it('holds a key from begin until the function begin returned is called', () => {
    const inFlight = new KeyedInFlight();
    assert.equal(inFlight.has('a'), false);
    const end = inFlight.begin('a');
    assert.equal(inFlight.has('a'), true);
    end();
    assert.equal(inFlight.has('a'), false);
  });

  it('keeps the key while any of its handlings is still in flight', () => {
    const inFlight = new KeyedInFlight();
    const endFirst = inFlight.begin('a');
    const endSecond = inFlight.begin('a');
    endFirst();
    assert.equal(inFlight.has('a'), true, 'the second handling still runs');
    endSecond();
    assert.equal(inFlight.has('a'), false);
  });

  it('ends a handling once however often its end is called: it never clears the mark of another one', () => {
    const inFlight = new KeyedInFlight();
    const endFirst = inFlight.begin('a');
    const endSecond = inFlight.begin('a');
    endFirst();
    endFirst();
    assert.equal(inFlight.has('a'), true, 'the second handling is not ended by the first one\'s repeat');
    endSecond();
    assert.equal(inFlight.has('a'), false);
  });

  it('keeps the keys apart', () => {
    const inFlight = new KeyedInFlight();
    const endA = inFlight.begin('a');
    assert.equal(inFlight.has('b'), false);
    endA();
  });

  it('runs onCleared when the last handling of the key ends, already cleared, and not before', () => {
    const inFlight = new KeyedInFlight();
    const cleared: boolean[] = [];
    const endFirst = inFlight.begin('a', () => cleared.push(inFlight.has('a')));
    const endSecond = inFlight.begin('a', () => cleared.push(inFlight.has('a')));
    endFirst();
    assert.deepEqual(cleared, [], 'the second handling still runs');
    endSecond();
    assert.deepEqual(cleared, [false], 'the key is cleared when the callback runs');
  });

  it('runs onCleared once however often its end is called, and never for an end that leaves another handling', () => {
    const inFlight = new KeyedInFlight();
    let clearedCount = 0;
    const endFirst = inFlight.begin('a', () => { clearedCount += 1; });
    const endSecond = inFlight.begin('a');
    endFirst();
    endFirst();
    assert.equal(clearedCount, 0, 'the second handling is still in flight');
    endSecond();
    assert.equal(clearedCount, 0, 'the callback belongs to the handling that did not clear the key');
    const endThird = inFlight.begin('a', () => { clearedCount += 1; });
    endThird();
    endThird();
    assert.equal(clearedCount, 1);
  });

  it('whenCleared resolves at once for a key with nothing in flight, else only when its LAST handling ends', async () => {
    const inFlight = new KeyedInFlight();
    assert.equal(await inFlight.whenCleared('a', waitTimeoutMs), 'cleared');
    const endFirst = inFlight.begin('a');
    const endSecond = inFlight.begin('a');
    let isCleared = false;
    const cleared = inFlight.whenCleared('a', waitTimeoutMs).then((outcome) => { isCleared = outcome === 'cleared'; });
    endFirst();
    await Promise.resolve();
    assert.equal(isCleared, false, 'the second handling still runs');
    inFlight.begin('b')();
    await Promise.resolve();
    assert.equal(isCleared, false, 'another key does not clear it');
    endSecond();
    await cleared;
    assert.equal(isCleared, true);
  });

  it('a whenCleared that times out says so and keeps no waiter on a key whose handling never ends; a waiter still in time is kept', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const inFlight = new KeyedInFlight();
      inFlight.begin('a');
      const givenUp = inFlight.whenCleared('a', waitTimeoutMs);
      const longer = inFlight.whenCleared('a', waitTimeoutMs * 2);
      mock.timers.tick(waitTimeoutMs);
      assert.equal(await givenUp, 'timedOut');
      // The leak is internal state: read the waiters through the class's own private field.
      assert.equal(inFlight['clearedWaiters'].get('a')?.length, 1, 'only the waiter still in time is left');
      mock.timers.tick(waitTimeoutMs);
      assert.equal(await longer, 'timedOut');
      assert.equal(inFlight['clearedWaiters'].has('a'), false, 'nothing is kept for a key nobody waits for');
    } finally {
      mock.timers.reset();
    }
  });
});
