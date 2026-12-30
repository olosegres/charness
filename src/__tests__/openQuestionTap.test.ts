/**
 * @description A tap on an open question's button (`qs_<record id>_<option index>`, a later question of a call with its index behind), through the REAL module
 * (`connectors/telegram/commands/openQuestions.ts`) on a real telegraf instance (`commandModuleHarness.ts`): what the person is
 * told by the toast and in the topic when two taps meet.
 *
 *   • a second tap on a one-question record while the first answer is still on its way answers nothing in the toast alone: the topic
 *     shows the first answer and no notice beside it that would read as «your answer was not sent», and the agent hears of one answer;
 *   • a tap after the record is over answers nothing in the toast too;
 *   • a tap on a second copy of the open question (the bot died before it knew that its post had landed) answers it, and the copy closes
 *     too; a button of a question of the call that is over answers nothing;
 *   • a tap on a question whose message id the bot never learnt (its post had an unknown outcome) makes the tapped message the question's
 *     and answers it; a button of another question of the call does not;
 *   • a button an OLDER version of the bot put there (`qa_<question>_<option>`, `reask_<option>`) and whose swap has not landed answers
 *     the question its message shows, never another one.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenQuestions } from '../connectors/telegram/commands/openQuestions';
import type { LatePromptOutcome } from '../utils/promptDelivery';
import type { OpenCodeQuestion, OpenQuestionRecord, WithdrawnQuestionRecord } from '../types';
import { enDict } from '../i18n/en';
import { keyToString } from '../sessionKey';
import { createSerialQueue } from '../utils/serialQueue';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

const question: OpenCodeQuestion = { question: 'Push the fix to main now, or wait for the review?', header: 'Deploy', options: [{ label: 'Push now' }, { label: 'Wait for the review' }] };
const secondQuestion: OpenCodeQuestion = { question: 'Which environment?', header: 'Env', options: [{ label: 'Staging' }, { label: 'Production' }] };
const recordMessageId = 600;
const record: OpenQuestionRecord = { id: '1', messageId: recordMessageId, questions: [question], answers: [null], lateFromIndex: 0, askedAt: 1, setAsideAt: 2 };

const withdrawnRecord: WithdrawnQuestionRecord = { ...record, withdrawnAt: 3, isAgentTold: true };

let harness: CommandHarness;
/** The late-answer messages the agent was sent, and the one the test still holds back. */
let delivered: string[] = [];
/** Whether each of them was handed on as a tapped button's. */
let deliveredAsTap: boolean[] = [];
let releaseDelivery: () => void = () => {};
let isDeliveryHeld = false;
/** Whether no session takes an answer. */
let isDeliveryRefused = false;
/** The message the next question of a call lands in; `null`: it cannot be posted. */
let nextQuestionMessageId: number | null = null;
/** The messages closed with an answer, in order. */
let closedMessageIds: number[] = [];
/** The messages Telegram takes no edit of for now. */
let refusedMessageIds: number[] = [];

function getLastToast(): string | undefined {
  return harness.fakeTelegram.callbackAnswers.at(-1);
}

describe('a tap on a set-aside question, through the module', () => {
  before(async () => {
    harness = await createCommandHarness();
    const queue = createSerialQueue();
    const setAside = createOpenQuestions({
      ...harness.core,
      getState: () => harness.state,
      getThreadAdapter: () => ({}),
      runQuestionLifecycleOp: (_key, op) => queue.run(op),
      prepareQuestionPost: async () => {},
      editQuestionMessageWithNote: async () => 'edited',
      redrawQuestionMessage: async () => 'edited',
      closeQuestionMessage: async (_key, messageId) => { closedMessageIds.push(messageId); return refusedMessageIds.includes(messageId) ? 'failedForNow' : 'edited'; },
      unpinMessage: async () => true,
      pinMessage: async () => true,
      sendQuestionMessage: async () => (nextQuestionMessageId === null ? { kind: 'failed' } : { kind: 'sent', messageId: nextQuestionMessageId }),
      deliverLateAnswer: async (_key, text, isTapped): Promise<LatePromptOutcome> => {
        delivered.push(text);
        deliveredAsTap.push(isTapped);
        if (isDeliveryHeld) await new Promise<void>((resolve) => { releaseDelivery = resolve; });
        return isDeliveryRefused ? 'noSession' : 'forwarded';
      },
      markNeedsNewMessage: () => {},
      notePersonClock: () => {},
      showAgentWorking: () => {},
      noteOpenQuestionsChanged: () => {},
      getRequestWorkedOn: () => undefined,
      noteAskedUnderRequest: async () => {},
      checkIsWithdrawnInTime: () => true,
      checkIsConversationUnopened: () => false,
    hourMs: 3_600_000,
    });
    setAside.registerOpenQuestionCallbacks(harness.core.bot);
  });

  after(async () => {
    await harness.stop();
  });

  beforeEach(async () => {
    delivered = [];
    deliveredAsTap = [];
    isDeliveryHeld = false;
    isDeliveryRefused = false;
    closedMessageIds = [];
    refusedMessageIds = [];
    nextQuestionMessageId = null;
    harness.replies.length = 0;
    harness.fakeTelegram.callbackAnswers.length = 0;
    await harness.state.setOpenQuestions(harness.key, [record]);
  });

  it('a second tap while the first answer is still on its way answers nothing in the toast alone — no notice beside the first answer', async () => {
    isDeliveryHeld = true;
    const first = harness.tapButton(recordMessageId, 'qs_1_0');
    await waitUntil('the first answer to reach the agent', () => delivered.length === 1);

    await harness.tapButton(recordMessageId, 'qs_1_1');

    assert.equal(getLastToast(), enDict['cb.no_pending_question'], 'the toast says there is nothing to answer');
    assert.deepEqual(harness.replies, [], 'and the topic is told nothing: a notice would read as «your answer was not sent»');
    releaseDelivery();
    await first;
    assert.equal(delivered.length, 1, 'the agent heard of ONE answer');
    assert.ok(delivered[0].includes('Answer: Push now'), delivered[0]);
  });

  it('a tap after the record is over answers nothing in the toast, and nothing reaches the agent', async () => {
    await harness.tapButton(recordMessageId, 'qs_1_0');
    assert.equal(delivered.length, 1);
    assert.deepEqual(getOpenQuestions(), [], 'the record is over');

    await harness.tapButton(recordMessageId, 'qs_1_1');

    assert.equal(getLastToast(), enDict['cb.no_pending_question']);
    assert.equal(delivered.length, 1);
    assert.deepEqual(harness.replies, []);
  });

  it('a second copy that does not take the answer for now is kept to be closed', async () => {
    const copyMessageId = recordMessageId - 1;
    refusedMessageIds = [copyMessageId];
    await harness.tapButton(copyMessageId, 'qs_1_0');
    assert.deepEqual(harness.state.getUnclosedQuestionMessages()[keyToString(harness.key)], [{ messageId: copyMessageId, question, ending: { answer: question.options[0].label } }]);
    await harness.state.updateQuestions(harness.key, { unclosed: [] });
  });

  it('a tap on a second copy of the open question answers it, and both copies close with the answer', async () => {
    const copyMessageId = recordMessageId - 1;

    await harness.tapButton(copyMessageId, 'qs_1_0');

    assert.equal(getLastToast(), 'Push now');
    assert.equal(delivered.length, 1);
    assert.deepEqual(getOpenQuestions(), [], 'the question is over');
    assert.deepEqual([...closedMessageIds].sort(), [copyMessageId, recordMessageId]);
  });

  it('a tap on a copy of the first question of a call takes it and goes on to the next one; a later tap on that copy answers nothing', async () => {
    const copyMessageId = recordMessageId - 1;
    nextQuestionMessageId = recordMessageId + 1;
    await harness.state.setOpenQuestions(harness.key, [{ ...record, questions: [question, secondQuestion], answers: [null, null] }]);

    await harness.tapButton(copyMessageId, 'qs_1_0');
    assert.deepEqual(getOpenQuestions()[0].answers, [['Push now'], null]);
    assert.deepEqual([...closedMessageIds].sort(), [copyMessageId, recordMessageId]);

    await harness.tapButton(copyMessageId, 'qs_1_1');
    assert.equal(getLastToast(), enDict['cb.no_pending_question'], 'never given to the next question');
    assert.deepEqual(getOpenQuestions()[0].answers, [['Push now'], null]);
    assert.deepEqual(delivered, []);
  });

  it('a question that was withdrawn: a button on a second copy, which nobody took away, still answers it, once', async () => {
    const copyMessageId = recordMessageId - 1;
    await harness.state.updateQuestions(harness.key, { open: [], withdrawn: [withdrawnRecord] });

    await harness.tapButton(copyMessageId, 'qs_1_0');
    await harness.tapButton(copyMessageId, 'qs_1_1');

    assert.equal(delivered.length, 1);
    assert.match(delivered[0], /, withdrawn [^\]]*\][^]*Answer: Push now/);
    assert.equal(getLastToast(), enDict['cb.no_pending_question'], 'the second tap');
    assert.deepEqual(harness.state.getWithdrawnQuestions(), {});
  });

  it('a question that was withdrawn: a button an older version put under it still answers it', async () => {
    for (const data of ['qa_0_1', 'reask_1']) {
      delivered = [];
      await harness.state.updateQuestions(harness.key, { open: [], withdrawn: [withdrawnRecord] });
      await harness.tapButton(recordMessageId, data);
      assert.equal(delivered.length, 1, data);
      assert.match(delivered[0], /Answer: Wait for the review/);
    }
  });

  it('a button of another record answers nothing', async () => {
    await harness.tapButton(recordMessageId, 'qs_2_0');

    assert.equal(getLastToast(), enDict['cb.no_pending_question']);
    assert.deepEqual(delivered, []);
  });

  it('a tap on the open question is answered with its label, and the agent gets the answer', async () => {
    await harness.tapButton(recordMessageId, 'qs_1_1');

    assert.equal(getLastToast(), 'Wait for the review');
    assert.equal(delivered.length, 1);
    assert.ok(delivered[0].includes('Answer: Wait for the review'), delivered[0]);
    assert.deepEqual(deliveredAsTap, [true], 'as a tap: an agent that does not start loses nothing, the buttons stay (TGC-99)');
  });

  describe('a question whose message the bot never learnt', () => {
    const unconfirmed: OpenQuestionRecord = { ...record, messageId: null, isPostUnconfirmed: true };

    it('the first tap tells which message it is, and answers it', async () => {
      await harness.state.setOpenQuestions(harness.key, [unconfirmed]);

      await harness.tapButton(777, 'qs_1_1');

      assert.equal(getLastToast(), 'Wait for the review');
      assert.equal(delivered.length, 1);
      assert.deepEqual(getOpenQuestions(), [], 'the question is over');
    });

    it('an answer that did not get through leaves the question open under the message it was tapped on', async () => {
      await harness.state.setOpenQuestions(harness.key, [unconfirmed]);
      isDeliveryRefused = true;

      await harness.tapButton(777, 'qs_1_1');

      const [kept] = getOpenQuestions();
      assert.equal(kept.messageId, 777);
      assert.equal(kept.isPostUnconfirmed, undefined);
    });

    it('a button of another question of the call does not become the open one\'s', async () => {
      await harness.state.setOpenQuestions(harness.key, [{ ...unconfirmed, questions: [question, secondQuestion], answers: [['Push now'], null], lateFromIndex: 1 }]);

      await harness.tapButton(777, 'qs_1_0');

      assert.equal(getLastToast(), enDict['cb.no_pending_question']);
      assert.deepEqual(delivered, []);
      assert.equal(getOpenQuestions()[0].messageId, null);
    });
  });

  describe('a button an older version of the bot put on the question', () => {
    for (const button of ['qa_0_1', 'reask_1']) {
      it(`${button} answers the question its message shows — the toast is the label, the agent gets the answer`, async () => {
        await harness.tapButton(recordMessageId, button);

        assert.equal(getLastToast(), 'Wait for the review');
        assert.equal(delivered.length, 1);
        assert.ok(delivered[0].includes('Answer: Wait for the review'), delivered[0]);
        assert.deepEqual(getOpenQuestions(), []);
      });

      it(`${button} on a message that is no open question's answers nothing`, async () => {
        await harness.tapButton(recordMessageId + 1, button);

        assert.equal(getLastToast(), enDict['cb.no_pending_question']);
        assert.deepEqual(delivered, []);
      });
    }

    it('one of ANOTHER question of the call answers nothing, the open one\'s own answers it', async () => {
      await harness.state.setOpenQuestions(harness.key, [{ ...record, questions: [question, secondQuestion], answers: [['Push now'], null], lateFromIndex: 1 }]);

      await harness.tapButton(recordMessageId, 'qa_0_0');
      assert.equal(getLastToast(), enDict['cb.no_pending_question']);
      assert.deepEqual(delivered, []);

      await harness.tapButton(recordMessageId, 'qa_1_1');
      assert.equal(getLastToast(), 'Production');
      assert.equal(delivered.length, 1);
    });
  });
});

/** The questions of the conversation that are open now. */
function getOpenQuestions(): OpenQuestionRecord[] {
  return harness.state.getOpenQuestions()[keyToString(harness.key)] ?? [];
}

async function waitUntil(description: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
