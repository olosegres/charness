/**
 * @description What becomes of a text while `/question_wait` waits for a typed «own time»: every row of the input table. A text is taken
 * for a time only when it is meant for the bot; whatever is meant for the agent goes to it, and nothing is lost.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decideOwnTimeText, type OwnTimeTextInput } from '../utils/decideOwnTimeText';

const promptMessageId = 50;

function decide(text: string, overrides: Partial<OwnTimeTextInput> = {}) {
  return decideOwnTimeText({ text, locale: 'en', isFromAsker: true, isForwarded: false, isOtherStepArmed: false, replyToMessageId: null, promptMessageId, ...overrides });
}

describe('a text while the bot waits for a time', () => {
  it('a time within the limits from the person who tapped is taken', () => {
    assert.deepEqual(decide('1d 12h'), { kind: 'apply', hours: 36 });
    assert.deepEqual(decide('6', { replyToMessageId: promptMessageId }), { kind: 'apply', hours: 6 });
  });

  it('a time out of the limits gets its hint and the step waits on', () => {
    assert.deepEqual(decide('0'), { kind: 'hint', problem: 'tooShort' });
    assert.deepEqual(decide('31d'), { kind: 'hint', problem: 'tooLong' });
    assert.deepEqual(decide('1.5h'), { kind: 'hint', problem: 'tooShort' });
  });

  it('an attempt that is no time gets the hint: a digit in at most 20 characters, or a reply to the prompt', () => {
    for (const text of ['6 hours or so', '30 min', 'в 6', '12:00', '12345678901234567 ab']) {
      assert.deepEqual(decide(text), { kind: 'hint', problem: 'unreadable' }, text);
    }
    assert.deepEqual(decide('until the evening, please', { replyToMessageId: promptMessageId }), { kind: 'hint', problem: 'unreadable' });
    assert.deepEqual(decide('tomorrow', { replyToMessageId: promptMessageId }), { kind: 'hint', problem: 'unreadable' });
  });

  it('any other text of that person goes to the agent and ends the step', () => {
    for (const text of ['fix the failing test', 'ok', 'thanks', '123456789012345678 ab', 'please look at issue 4312 once more']) {
      assert.deepEqual(decide(text), { kind: 'release' }, text);
    }
  });

  it('a reply to another message is meant for that message, a time or not', () => {
    for (const text of ['6', '6h', '30 min']) assert.deepEqual(decide(text, { replyToMessageId: promptMessageId - 1 }), { kind: 'release' }, text);
  });

  it('another person\'s message and a forward go their usual way, the step stays', () => {
    assert.deepEqual(decide('6h', { isFromAsker: false }), { kind: 'stays' });
    assert.deepEqual(decide('6h', { isForwarded: true }), { kind: 'stays' });
    assert.deepEqual(decide('6h', { isFromAsker: false, isOtherStepArmed: true }), { kind: 'release' });
  });

  it('another typed step armed meanwhile takes the text: this one ends', () => {
    assert.deepEqual(decide('6h', { isOtherStepArmed: true }), { kind: 'release' });
  });
});
