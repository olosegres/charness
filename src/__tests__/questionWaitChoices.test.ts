/**
 * @description Which question wait applies to a topic, and which stored values are one (`utils/questionWaitChoices.ts`).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkIsQuestionWaitChoice, defaultQuestionWaitChoice, questionWaitChoices, resolveQuestionWait } from '../utils/questionWaitChoices';

describe('resolveQuestionWait', () => {
  it('prefers the topic\'s own choice over General and the default', () => {
    assert.equal(resolveQuestionWait('oneHour', 'tenMinutes'), 'oneHour');
    assert.equal(resolveQuestionWait('untilAnswered', 'tenMinutes'), 'untilAnswered');
  });

  it('follows General when the topic has no choice', () => {
    assert.equal(resolveQuestionWait(undefined, 'dontWait'), 'dontWait');
  });

  it('falls back to 30 minutes when neither is set', () => {
    assert.equal(defaultQuestionWaitChoice, 'thirtyMinutes');
    assert.equal(resolveQuestionWait(undefined, undefined), 'thirtyMinutes');
  });
});

describe('checkIsQuestionWaitChoice', () => {
  it('is true for each choice and for nothing else: a hand-edited value, another case, nothing', () => {
    for (const choice of questionWaitChoices) assert.equal(checkIsQuestionWaitChoice(choice), true, choice);
    for (const other of ['forever', 'THIRTYMINUTES', '30', '', undefined]) assert.equal(checkIsQuestionWaitChoice(other), false, String(other));
  });
});
