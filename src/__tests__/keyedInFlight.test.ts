/**
 * @description The per-key count of what is in flight: a mark stands until EVERY handling of the key has ended, an end counts once
 * however often it is called, other keys are not touched, and `onCleared` runs when the last handling of a key ends.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { KeyedInFlight } from '../utils/keyedInFlight';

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
    await inFlight.whenCleared('a');
    const endFirst = inFlight.begin('a');
    const endSecond = inFlight.begin('a');
    let isCleared = false;
    const cleared = inFlight.whenCleared('a').then(() => { isCleared = true; });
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
});
