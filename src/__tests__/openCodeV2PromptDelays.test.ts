/**
 * @description When a topic is told that its prompt does not get through (`openCodeV2/promptDelays.ts`): by the time it waits, not
 * by the number of failed calls. On a session: `openCodeV2SavedPrompts.test.ts` › «a prompt that does not go through for long…».
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { OpenCodeV2PromptDelays } from '../openCodeV2/promptDelays';
import type { OpenCodeV2SessionInput } from '../openCodeV2/sessionInputs';

const noticeMs = 30_000;
const noAnswer = new Error('no answer');

function createInput(messageId: string, overrides: Partial<OpenCodeV2SessionInput> = {}): OpenCodeV2SessionInput {
  return { sessionId: 'ses_1', messageId, text: messageId, isParked: false, isNote: false, isFromPerson: true, isPosted: false, isHeldBack: false, isDelivered: false, hasStep: false, ...overrides };
}

describe('a prompt the server does not take', () => {
  let told: string[];
  let delays: OpenCodeV2PromptDelays;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    told = [];
    delays = new OpenCodeV2PromptDelays({ noticeMs, checkIsWaiting: (input) => !input.isParked, tell: (error) => told.push(error.message) });
  });

  afterEach(() => mock.timers.reset());

  test('is told when its time is up, with the reason of the last failure', () => {
    delays.watch(createInput('msg_a'));
    delays.noteFailure(new Error('an error of the server'));
    delays.noteFailure(noAnswer);
    mock.timers.tick(noticeMs - 1);
    assert.deepEqual(told, []);
    mock.timers.tick(1);
    assert.deepEqual(told, ['no answer']);
    delays.noteFailure(noAnswer);
    mock.timers.tick(noticeMs * 2);
    assert.deepEqual(told, ['no answer'], 'once');
  });

  test('against a server that never answers is told at the first call that gives up, not at the sixth', () => {
    delays.watch(createInput('msg_a'));
    mock.timers.tick(noticeMs);
    assert.deepEqual(told, [], 'a call still waits: why it is late is not known yet');
    delays.noteFailure(noAnswer);
    assert.deepEqual(told, ['no answer']);
  });

  test('has its own time; those late already when a call fails have one line', () => {
    delays.watch(createInput('msg_a'));
    delays.watch(createInput('msg_b'));
    mock.timers.tick(noticeMs / 2);
    delays.watch(createInput('msg_c'));
    mock.timers.tick(noticeMs / 2);
    delays.noteFailure(noAnswer);
    assert.equal(told.length, 1);
    mock.timers.tick(noticeMs / 2);
    assert.equal(told.length, 2);
  });

  test('that went through, that waits for the next prompt, or a note is not told', () => {
    const passed = createInput('msg_a');
    delays.watch(passed);
    delays.watch(createInput('msg_b', { isParked: true }));
    delays.watch(createInput('msg_c', { isNote: true }));
    delays.settle(passed);
    delays.noteFailure(noAnswer);
    mock.timers.tick(noticeMs);
    assert.deepEqual(told, []);
  });

  test('after the server answered again, an old failure is no reason any more', () => {
    delays.noteFailure(noAnswer);
    delays.noteRecovered();
    delays.watch(createInput('msg_a'));
    mock.timers.tick(noticeMs);
    assert.deepEqual(told, []);
  });

  test('the topic has a line about already is not told again', () => {
    const input = createInput('msg_a');
    delays.watch(input);
    delays.noteTold(input);
    delays.watch(input);
    delays.noteFailure(noAnswer);
    mock.timers.tick(noticeMs);
    assert.deepEqual(told, []);
  });
});
