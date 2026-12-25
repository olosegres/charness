/**
 * @description What becomes of the messages no turn has read when a conversation ends, is handed over or goes to sleep
 * (`requests/conversationEnd.ts`). With the real backend: `openCodeV2SleepCommandE2e.test.ts`, `openCodeV2LimitHeldMessageE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getEndedConversationReading, getHandedOverConversationReading, getRequestIdsOfMessages, takeBackPickedOverMessages, takeBackSleepingRequestMessages, takeBackReplacedConversationMessages } from '../requests/conversationEnd';

const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
const reached = new Set(['reached1']);

/** A backend that keeps these messages, `isRead` by a turn that is not over. */
function createKeeper(messages: Array<{ text: string; isFromPerson: boolean; isRead?: boolean }>) {
  const kept = [...messages];
  const drop = (fragment: string, isWithRead: boolean) => {
    const dropped = kept.filter((message) => message.text.includes(fragment) && (isWithRead || !message.isRead));
    for (const message of dropped) kept.splice(kept.indexOf(message), 1);
    return dropped.some((message) => message.isFromPerson);
  };
  return {
    kept,
    checkHasUnreadMessage: () => kept.some((message) => message.isFromPerson && !message.isRead),
    checkIsInputKept: (_key: unknown, fragment: string) => kept.some((message) => message.text.includes(fragment)),
    dropUnreadInputs: (_key: unknown, fragment = '') => drop(fragment, false),
    dropKeptInputs: (_key: unknown, fragment = '') => drop(fragment, true),
    stopSessionForResume: async () => {},
  };
}

describe('the messages no turn has read when a conversation ends', () => {
  test('ended for good, a person\'s own is lost, also one no request stands for; a prompt of the bot\'s is not', () => {
    assert.deepEqual(getEndedConversationReading(key, createKeeper([{ text: 'and this', isFromPerson: true }]), reached), { promptsReachedOrHeld: reached, isMessageLost: true, isMessageCarried: false });
    assert.equal(getEndedConversationReading(key, createKeeper([{ text: 'a scheduled run', isFromPerson: false }]), reached).isMessageLost, false);
  });

  test('handed over, what waits goes along: its request is counted as reached, one the backend does not hold is not', () => {
    const reading = getHandedOverConversationReading(key, createKeeper([{ text: '[request held1] and this', isFromPerson: true }]), reached, ['held1', 'never1']);
    assert.deepEqual([...reading.promptsReachedOrHeld], ['reached1', 'held1']);
    assert.equal(reading.isMessageLost, false);
    assert.equal(reading.isMessageCarried, true, 'lost after all when the next agent does not start');
    assert.equal(getHandedOverConversationReading(key, createKeeper([{ text: 'a scheduled run', isFromPerson: false }]), reached, []).isMessageCarried, false, 'nobody waits for that one');
  });

  test('put to sleep, the messages of the closing requests are taken back and told, the others stay for the next prompt', () => {
    const keeper = createKeeper([{ text: '[request closing1] and this', isFromPerson: true }, { text: 'a message with no request', isFromPerson: true }]);
    assert.deepEqual(takeBackSleepingRequestMessages(key, keeper, reached, ['closing1', 'other1']), { promptsReachedOrHeld: reached, isMessageLost: true, isMessageCarried: false });
    assert.deepEqual(keeper.kept.map((message) => message.text), ['a message with no request']);
    assert.equal(takeBackSleepingRequestMessages(key, keeper, reached, []).isMessageLost, false, 'no request closes, nothing is lost');
    const ofTheBot = createKeeper([{ text: '[request run1] a scheduled run', isFromPerson: false }]);
    assert.equal(takeBackSleepingRequestMessages(key, ofTheBot, reached, ['run1']).isMessageLost, false);
    assert.deepEqual(ofTheBot.kept, [], 'its request is closed: it must not run later');
  });

  test('put to sleep by a backend whose stop keeps no message, all of them are taken back, and a person\'s is told, with a request or without', () => {
    const createForgetfulKeeper = (messages: Parameters<typeof createKeeper>[0]) => ({ ...createKeeper(messages), stopSessionForResume: undefined });
    const keeper = createForgetfulKeeper([{ text: 'a message with no request', isFromPerson: true }]);
    assert.equal(takeBackSleepingRequestMessages(key, keeper, reached, []).isMessageLost, true);
    assert.deepEqual(keeper.kept, []);
    assert.equal(takeBackSleepingRequestMessages(key, createForgetfulKeeper([{ text: '[request closing1] and this', isFromPerson: true }]), reached, ['closing1']).isMessageLost, true);
    const ofTheBot = createForgetfulKeeper([{ text: 'a scheduled run', isFromPerson: false }]);
    assert.equal(takeBackSleepingRequestMessages(key, ofTheBot, reached, []).isMessageLost, false);
    assert.deepEqual(ofTheBot.kept, []);
  });

  test('picked over in `/sessions` on a backend whose resume keeps no message, all of them are taken back, whichever conversation is picked', () => {
    for (const isSamePicked of [true, false]) {
      const keeper = { ...createKeeper([{ text: '[request lost1] and this', isFromPerson: true }, { text: '[request run1] a scheduled run', isFromPerson: false }]), stopSessionForResume: undefined };
      assert.deepEqual(takeBackPickedOverMessages(key, keeper, reached, ['reached1', 'lost1', 'run1'], isSamePicked), {
        reading: { promptsReachedOrHeld: reached, isMessageLost: true, isMessageCarried: false },
        takenBack: { lostRequestIds: ['lost1'], isMessageLost: true },
      });
      assert.deepEqual(keeper.kept, []);
      const ofTheBot = { ...createKeeper([{ text: 'a scheduled run', isFromPerson: false }]), stopSessionForResume: undefined };
      assert.equal(takeBackPickedOverMessages(key, ofTheBot, reached, [], isSamePicked).reading.isMessageLost, false);
    }
  });

  test('picked over on a backend that keeps them, nothing is taken back: they go on with the same conversation and are lost with another', () => {
    const keeper = createKeeper([{ text: '[request held1] and this', isFromPerson: true }]);
    const nothingTaken = { lostRequestIds: [], isMessageLost: false };
    const same = takeBackPickedOverMessages(key, keeper, reached, ['held1'], true);
    assert.deepEqual([[...same.reading.promptsReachedOrHeld], same.reading.isMessageLost, same.takenBack], [['reached1', 'held1'], false, nothingTaken]);
    const other = takeBackPickedOverMessages(key, keeper, reached, ['held1'], false);
    assert.deepEqual([other.reading.promptsReachedOrHeld, other.reading.isMessageLost, other.takenBack], [reached, true, nothingTaken], 'a pick that fails has lost nothing');
    assert.equal(keeper.kept.length, 1);
  });

  test('stuck and replaced by a blank one, only the requests whose message goes with it are to be closed', () => {
    const keeper = createKeeper([{ text: '[request lost1] and this', isFromPerson: true }, { text: '[request run1] a scheduled run', isFromPerson: false }]);
    assert.deepEqual(takeBackReplacedConversationMessages(key, keeper, ['stuck1', 'lost1', 'run1']), { lostRequestIds: ['lost1'], isMessageLost: true });
    assert.deepEqual(takeBackReplacedConversationMessages(key, createKeeper([{ text: 'no request stands for it', isFromPerson: true }]), ['stuck1']), { lostRequestIds: [], isMessageLost: true });
    const justRead = createKeeper([{ text: '[request read1] and this', isFromPerson: true, isRead: true }]);
    assert.deepEqual(takeBackReplacedConversationMessages(key, justRead, ['stuck1', 'read1']), { lostRequestIds: ['read1'], isMessageLost: true }, 'its turn ends with the conversation, unanswered');
    assert.deepEqual(takeBackReplacedConversationMessages(key, createKeeper([]), ['stuck1']), { lostRequestIds: [], isMessageLost: false });
  });

  test('gone with a conversation the backend lost or gave away, a message closes the request it names', () => {
    assert.deepEqual(getRequestIdsOfMessages(['[request lost1] and this', 'no request stands for it'], ['stuck1', 'lost1']), ['lost1']);
    assert.deepEqual(getRequestIdsOfMessages([], ['stuck1']), []);
  });

  test('a backend that keeps no such message leaves the engine\'s reading as it is', () => {
    const expected = { promptsReachedOrHeld: reached, isMessageLost: false, isMessageCarried: false };
    assert.deepEqual(getEndedConversationReading(key, {}, reached), expected);
    assert.deepEqual(getHandedOverConversationReading(key, {}, reached, ['one']), expected);
    assert.deepEqual(takeBackSleepingRequestMessages(key, {}, reached, ['one']), expected);
    assert.deepEqual(takeBackPickedOverMessages(key, {}, reached, ['one'], true).reading, expected);
    assert.deepEqual(takeBackReplacedConversationMessages(key, {}, ['one']), { lostRequestIds: [], isMessageLost: false });
  });
});
