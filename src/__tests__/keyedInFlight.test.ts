/**
 * @description The per-key count of what is in flight: a mark stands until EVERY handling of the key has ended, an end counts once
 * however often it is called, and other keys are not touched.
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
});
