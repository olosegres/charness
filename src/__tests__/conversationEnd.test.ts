/**
 * @description What becomes of the messages no turn has read when a conversation ends, is handed over or goes to sleep
 * (`requests/conversationEnd.ts`). With the real backend: `openCodeV2SleepCommandE2e.test.ts`, `openCodeV2LimitHeldMessageE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getEndedConversationReading, getHandedOverConversationReading, takeBackSleepingRequestMessages } from '../requests/conversationEnd';

const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
const reached = new Set(['reached1']);

/** A backend that keeps these messages no turn has read. */
function createKeeper(messages: Array<{ text: string; isFromPerson: boolean }>) {
  const kept = [...messages];
  return {
    kept,
    checkHasUnreadMessage: () => kept.some((message) => message.isFromPerson),
    checkIsInputKept: (_key: unknown, fragment: string) => kept.some((message) => message.text.includes(fragment)),
    dropUnreadInputs: (_key: unknown, fragment = '') => {
      const dropped = kept.filter((message) => message.text.includes(fragment));
      for (const message of dropped) kept.splice(kept.indexOf(message), 1);
      return dropped.some((message) => message.isFromPerson);
    },
  };
}

describe('the messages no turn has read when a conversation ends', () => {
  test('ended for good, a person\'s own is lost, also one no request stands for; a prompt of the bot\'s is not', () => {
    assert.deepEqual(getEndedConversationReading(key, createKeeper([{ text: 'and this', isFromPerson: true }]), reached), { promptsReachedOrHeld: reached, isMessageLost: true });
    assert.equal(getEndedConversationReading(key, createKeeper([{ text: 'a scheduled run', isFromPerson: false }]), reached).isMessageLost, false);
  });

  test('handed over, what waits goes along: its request is counted as reached, one the backend does not hold is not', () => {
    const reading = getHandedOverConversationReading(key, createKeeper([{ text: '[request held1] and this', isFromPerson: true }]), reached, ['held1', 'never1']);
    assert.deepEqual([...reading.promptsReachedOrHeld], ['reached1', 'held1']);
    assert.equal(reading.isMessageLost, false);
  });

  test('put to sleep, the messages of the closing requests are taken back and told, the others stay for the next prompt', () => {
    const keeper = createKeeper([{ text: '[request closing1] and this', isFromPerson: true }, { text: 'a message with no request', isFromPerson: true }]);
    assert.deepEqual(takeBackSleepingRequestMessages(key, keeper, reached, ['closing1', 'other1']), { promptsReachedOrHeld: reached, isMessageLost: true });
    assert.deepEqual(keeper.kept.map((message) => message.text), ['a message with no request']);
    assert.equal(takeBackSleepingRequestMessages(key, keeper, reached, []).isMessageLost, false, 'no request closes, nothing is lost');
    const ofTheBot = createKeeper([{ text: '[request run1] a scheduled run', isFromPerson: false }]);
    assert.equal(takeBackSleepingRequestMessages(key, ofTheBot, reached, ['run1']).isMessageLost, false);
    assert.deepEqual(ofTheBot.kept, [], 'its request is closed: it must not run later');
  });

  test('a backend that keeps no such message leaves the engine\'s reading as it is', () => {
    const expected = { promptsReachedOrHeld: reached, isMessageLost: false };
    assert.deepEqual(getEndedConversationReading(key, {}, reached), expected);
    assert.deepEqual(getHandedOverConversationReading(key, {}, reached, ['one']), expected);
    assert.deepEqual(takeBackSleepingRequestMessages(key, {}, reached, ['one']), expected);
  });
});
