/**
 * @description The question before a manual switch between the two backends (`connectors/telegram/commands/
 * backendSwitch.ts`) over its ports (`commandModuleHarness.ts`: a real telegraf instance, recording topic sends and
 * edits). Pinned:
 *
 *   • WIRING — the one pattern the two buttons register under;
 *   • the question is posted with ✅ Continue / ✖️ Cancel;
 *   • ✅ Continue makes the switch (target and the typed message reach the port), edits the question into the outcome
 *     and drops the keyboard; ✖️ Cancel changes nothing and drops it too;
 *   • one-shot: a second tap, a question replaced by a newer one, one left in the history after the topic changed
 *     backend, or one the bot knows nothing about (a restart) only says it is out of date;
 *   • a question that carried a text typed with the command says, once out of date, that the text did not reach the agent — after a restart
 *     too; a cancelled one, one without a text and one already answered say nothing of the kind (TGC-112); a question that could not be
 *     sent says the same of its text at once (TGC-145);
 *   • a switch that fails is reported in the same message, and so is one whose agent did not start (TGC-118);
 *   • ✅ Continue holds the conversation as ending ahead of its toast and its «switching» edit, and hands the hold to the switch;
 *     ✖️ Cancel holds nothing (review 24, own pass).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBackendSwitch } from '../connectors/telegram/commands/backendSwitch';
import type { BackendFamily, BackendSwitchOutcome, BackendSwitchTarget } from '../utils/backendSwitchPlan';
import { ConversationEndings } from '../utils/conversationEnding';
import { KeyedTransitionQueue } from '../utils/keyedTransitionQueue';
import { keyToString, type SessionKey } from '../sessionKey';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

let harness: CommandHarness;
let currentFamily: BackendFamily | null = 'opencode';
let switchError: Error | null = null;
/** What becomes of the switch: made, made with an agent that did not come up, or given up for a newer pick. */
let switchOutcome: BackendSwitchOutcome = 'switched';
const switches: Array<{ target: BackendSwitchTarget; userMessage: string | undefined; isHeldAtSwitch: boolean }> = [];
let feature: ReturnType<typeof createBackendSwitch>;
const transitions = new KeyedTransitionQueue();
const endings = new ConversationEndings<SessionKey>({ toConversationKey: keyToString, runTransition: (key, transition) => transitions.run(keyToString(key), transition) });
/** Each hold the tap took, with how many toasts and edits had gone out by then. */
const holds: Array<{ answersAtHold: number; editsAtHold: number }> = [];

/** What `/claude` asks for: the account the topic follows, not a pick. */
const toClaude: BackendSwitchTarget = { backend: 'claude', profile: 'default', isProfilePicked: false, model: null };
/** What an account tap asks for: a pick the switch records. */
const toPickedClaude: BackendSwitchTarget = { backend: 'claude', profile: 'work', isProfilePicked: true, model: null };
const toOpenCode: BackendSwitchTarget = { backend: 'opencode', modelLabel: 'openai/gpt-5', model: null };

async function ask(request: { from: BackendFamily; target: BackendSwitchTarget; userMessage?: string }): Promise<number> {
  await feature.askBackendSwitch(harness.key, request);
  return harness.replies.at(-1)!.messageId!;
}

describe('backendSwitch: the question over its ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    feature = createBackendSwitch({
      ...harness.core,
      getCurrentFamily: () => currentFamily,
      holdConversationEnding: (key) => {
        holds.push({ answersAtHold: harness.fakeTelegram.callbackAnswers.length, editsAtHold: harness.edits.length });
        return endings.hold(key);
      },
      performBackendSwitch: async (key, target, options) => {
        switches.push({ target, userMessage: options.userMessage, isHeldAtSwitch: endings.checkIsEnding(keyToString(key)) });
        if (switchError) throw switchError;
        // The move's own transition ends the hold, as `moveTopicToOtherBackend` does.
        await options.ending.run(async () => undefined);
        return switchOutcome;
      },
    });
    feature.registerBackendSwitchCallbacks();
  });

  after(async () => {
    await harness.stop();
  });

  it('registers its two buttons under one pattern', () => {
    assert.deepEqual(harness.registeredActionPatterns, [String(/^bsw_(ok(_claude|_opencode)?|no)$/)]);
  });

  it('posts the question with ✅ Continue and ✖️ Cancel', async () => {
    const messageId = await ask({ from: 'opencode', target: toClaude });
    const question = harness.replies.at(-1);
    assert.equal(question?.messageId, messageId);
    assert.equal(question?.text, '🔁 Switch this topic from OpenCode to Claude «Main»?\nThe conversation context will be handed over in compacted form.');
    assert.deepEqual(harness.getKeyboardLabels(question), [['✅ Continue', '✖️ Cancel']]);
    assert.deepEqual(harness.getKeyboardData(question), [['bsw_ok', 'bsw_no']]);
  });

  it('✅ Continue makes the switch with its target and the typed message, then edits the question into the outcome with no keyboard', async () => {
    currentFamily = 'claude';
    switches.length = 0;
    const messageId = await ask({ from: 'claude', target: toOpenCode, userMessage: 'fix the flaky test' });
    await harness.tapButton(messageId, 'bsw_ok');
    assert.deepEqual(switches, [{ target: toOpenCode, userMessage: 'fix the flaky test', isHeldAtSwitch: true }]);
    const edits = harness.edits.filter((edit) => edit.messageId === messageId);
    assert.deepEqual(edits.map((edit) => edit.text), ['🔁 Switching this topic to OpenCode openai/gpt-5…', '🔁 Switched this topic to OpenCode openai/gpt-5.']);
    for (const edit of edits) assert.deepEqual(harness.getKeyboardData(edit), [], 'the keyboard is consumed');
  });

  it('✅ Continue holds the conversation as ending ahead of its toast and its «switching» edit, and lets go once the switch is over; ✖️ Cancel holds nothing (review 24, own pass)', async () => {
    currentFamily = 'claude';
    switches.length = 0;
    holds.length = 0;
    const cancelled = await ask({ from: 'claude', target: toOpenCode });
    await harness.tapButton(cancelled, 'bsw_no');
    assert.deepEqual(holds, [], 'a cancel ends nothing');
    const messageId = await ask({ from: 'claude', target: toOpenCode });
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    const editsBefore = harness.edits.length;
    await harness.tapButton(messageId, 'bsw_ok');
    assert.deepEqual(holds, [{ answersAtHold: answersBefore, editsAtHold: editsBefore }], 'held before the toast and the edit went out');
    assert.ok(harness.fakeTelegram.callbackAnswers.length > answersBefore && harness.edits.length > editsBefore, 'the toast and the edits did go out');
    assert.equal(switches.at(-1)?.isHeldAtSwitch, true, 'still held when the switch starts');
    assert.equal(endings.checkIsEnding(keyToString(harness.key)), false, 'let go once it is over');
    switchError = new Error('the OpenCode server is down');
    try {
      await harness.tapButton(await ask({ from: 'claude', target: toOpenCode }), 'bsw_ok');
    } finally {
      switchError = null;
    }
    assert.equal(endings.checkIsEnding(keyToString(harness.key)), false, 'a failed switch lets go too');
  });

  it('a second tap on the same question only says it is out of date and switches nothing more', async () => {
    currentFamily = 'opencode';
    switches.length = 0;
    const messageId = await ask({ from: 'opencode', target: toClaude });
    await harness.tapButton(messageId, 'bsw_ok');
    await harness.tapButton(messageId, 'bsw_ok');
    assert.equal(switches.length, 1);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This question is out of date — nothing was switched.');
  });

  it('✖️ Cancel changes nothing, names where the topic stays and drops the keyboard', async () => {
    currentFamily = 'opencode';
    switches.length = 0;
    const messageId = await ask({ from: 'opencode', target: toClaude });
    await harness.tapButton(messageId, 'bsw_no');
    assert.equal(switches.length, 0);
    const edit = harness.edits.filter((candidate) => candidate.messageId === messageId).at(-1);
    assert.equal(edit?.text, '✖️ Cancelled — this topic stays on OpenCode.');
    assert.deepEqual(harness.getKeyboardData(edit), []);
    await harness.tapButton(messageId, 'bsw_ok');
    assert.equal(switches.length, 0, 'a cancelled question cannot be continued');
  });

  it('a newer question retires the older one of the topic', async () => {
    currentFamily = 'opencode';
    switches.length = 0;
    const older = await ask({ from: 'opencode', target: toClaude });
    const newer = await ask({ from: 'opencode', target: toPickedClaude });
    await harness.tapButton(older, 'bsw_ok');
    assert.equal(switches.length, 0, 'the older keyboard is out of date');
    await harness.tapButton(newer, 'bsw_ok');
    assert.deepEqual(switches.map((entry) => entry.target), [toPickedClaude], 'the picked account reaches the switch as a pick');
  });

  it('a tap from ANOTHER chat on the same message id neither acts on nor deletes this chat\'s question', async () => {
    currentFamily = 'opencode';
    switches.length = 0;
    const messageId = await ask({ from: 'opencode', target: toPickedClaude });
    await harness.asForeignChat(() => harness.tapButton(messageId, 'bsw_ok'));
    assert.equal(switches.length, 0, 'the other chat has no such question');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This question is out of date — nothing was switched.');
    await harness.tapButton(messageId, 'bsw_ok');
    assert.deepEqual(switches.map((entry) => entry.target), [toPickedClaude], 'this chat\'s question is still there');
  });

  it('a question left in the history after the topic changed backend by other means is out of date', async () => {
    currentFamily = 'opencode';
    switches.length = 0;
    const messageId = await ask({ from: 'opencode', target: toClaude });
    currentFamily = 'claude'; // the operator typed /claude meanwhile (and confirmed another question, say)
    await harness.tapButton(messageId, 'bsw_ok');
    assert.equal(switches.length, 0);
    currentFamily = 'opencode';
  });

  it('a tap on a message the bot has no question for (an old keyboard, a restart) is out of date', async () => {
    switches.length = 0;
    await harness.tapButton(98765, 'bsw_ok');
    assert.equal(switches.length, 0);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This question is out of date — nothing was switched.');
  });

  describe('a question that carried a text typed with the command, once it is out of date (TGC-112)', () => {
    const staleText = 'This question is out of date — nothing was switched.';
    const getLostText = (label: string) => `${staleText}\n⚠️ A message you sent while ${label} was starting did not reach it. Send it again.`;
    /** The data of the newest question's two buttons, as Telegram keeps them on the message. */
    const getButtons = () => harness.getKeyboardData(harness.replies.at(-1))[0];
    const getLastEdit = (messageId: number) => harness.edits.filter((edit) => edit.messageId === messageId).at(-1)?.text;

    it('✅ Continue after a restart: the topic is told that the text did not reach the agent it was typed for', async () => {
      switches.length = 0;
      currentFamily = 'opencode';
      await ask({ from: 'opencode', target: toClaude, userMessage: 'fix the flaky test' });
      // A message id this instance never posted: what a restarted bot sees, with the button the question carried.
      const afterRestart = 98766;
      await harness.tapButton(afterRestart, getButtons()[0]);
      assert.equal(getLastEdit(afterRestart), getLostText('Claude'));
      currentFamily = 'claude';
      await ask({ from: 'claude', target: toOpenCode, userMessage: 'fix the flaky test' });
      await harness.tapButton(afterRestart + 1, getButtons()[0]);
      assert.equal(getLastEdit(afterRestart + 1), getLostText('OpenCode'));
      assert.equal(switches.length, 0);
    });

    it('✖️ Cancel after a restart, and a question without a text: only out of date', async () => {
      currentFamily = 'opencode';
      await ask({ from: 'opencode', target: toClaude, userMessage: 'fix the flaky test' });
      await harness.tapButton(98768, getButtons()[1]);
      assert.equal(getLastEdit(98768), staleText, 'the person gave the text up themselves');
      await ask({ from: 'opencode', target: toClaude });
      await harness.tapButton(98769, getButtons()[0]);
      assert.equal(getLastEdit(98769), staleText);
    });

    it('a question replaced by a newer one, and one of a topic that changed backend meanwhile: the text is told as not delivered', async () => {
      switches.length = 0;
      currentFamily = 'opencode';
      const older = await ask({ from: 'opencode', target: toClaude, userMessage: 'fix the flaky test' });
      const olderContinue = getButtons()[0];
      const newer = await ask({ from: 'opencode', target: toClaude, userMessage: 'write the docs' });
      await harness.tapButton(older, olderContinue);
      assert.equal(getLastEdit(older), getLostText('Claude'));
      currentFamily = 'claude';
      await harness.tapButton(newer, getButtons()[0]);
      assert.equal(getLastEdit(newer), getLostText('Claude'));
      assert.equal(switches.length, 0);
    });

    it('a question Telegram does not take keeps no text: the topic is told that it did not reach the agent; without a text nothing is said', async () => {
      currentFamily = 'opencode';
      const sentBefore = harness.replies.length;
      harness.nextSendFailures.push({ kind: 'failed', isRetryable: false, reason: 'Bad Request' });
      await feature.askBackendSwitch(harness.key, { from: 'opencode', target: toClaude, userMessage: 'fix the flaky test' });
      const listLanded = () => harness.replies.slice(sentBefore).filter((reply) => reply.messageId !== null).map((reply) => reply.text);
      assert.deepEqual(listLanded(), ['⚠️ A message you sent while Claude was starting did not reach it. Send it again.']);
      harness.nextSendFailures.push({ kind: 'failed', isRetryable: false, reason: 'Bad Request' });
      await feature.askBackendSwitch(harness.key, { from: 'opencode', target: toClaude });
      assert.equal(listLanded().length, 1);
    });

    it('a second tap on a question already answered leaves its outcome as it is: the text did go along', async () => {
      switches.length = 0;
      currentFamily = 'opencode';
      const messageId = await ask({ from: 'opencode', target: toClaude, userMessage: 'fix the flaky test' });
      const continueData = getButtons()[0];
      await harness.tapButton(messageId, continueData);
      await harness.tapButton(messageId, continueData);
      assert.deepEqual(switches.map((entry) => entry.userMessage), ['fix the flaky test']);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), staleText);
      assert.equal(getLastEdit(messageId), '🔁 Switched this topic to Claude «Main».');
    });
  });

  it('a switch that fails is reported in the same message', async () => {
    currentFamily = 'opencode';
    switchError = new Error('the OpenCode server is down');
    try {
      const messageId = await ask({ from: 'opencode', target: toClaude });
      await harness.tapButton(messageId, 'bsw_ok');
      const last = harness.edits.filter((edit) => edit.messageId === messageId).at(-1);
      assert.equal(last?.text, '⚠️ Switching to Claude «Main» failed: the OpenCode server is down');
    } finally {
      switchError = null;
    }
  });

  it('a switch whose agent did not start is not claimed: the question ends in the failed line, with no keyboard (TGC-118)', async () => {
    currentFamily = 'opencode';
    switchOutcome = 'agentDown';
    try {
      const messageId = await ask({ from: 'opencode', target: toClaude });
      await harness.tapButton(messageId, 'bsw_ok');
      const edits = harness.edits.filter((edit) => edit.messageId === messageId);
      assert.equal(edits.at(-1)?.text, '⚠️ Switching to Claude «Main» failed: the agent did not start');
      assert.ok(!edits.some((edit) => edit.text.includes('Switched')), 'it never says that the topic switched');
      for (const edit of edits) assert.deepEqual(harness.getKeyboardData(edit), [], 'the keyboard is consumed');
    } finally {
      switchOutcome = 'switched';
    }
  });

  it('a switch that gave way to a newer pick is not claimed: nothing was switched, and a text typed with the command is told as lost', async () => {
    currentFamily = 'opencode';
    switchOutcome = 'overtaken';
    try {
      const plain = await ask({ from: 'opencode', target: toClaude });
      await harness.tapButton(plain, 'bsw_ok');
      assert.equal(harness.edits.filter((edit) => edit.messageId === plain).at(-1)?.text, 'This question is out of date — nothing was switched.');
      const withText = await ask({ from: 'opencode', target: toClaude, userMessage: 'fix the login' });
      await harness.tapButton(withText, 'bsw_ok_claude');
      assert.equal(
        harness.edits.filter((edit) => edit.messageId === withText).at(-1)?.text,
        'This question is out of date — nothing was switched.\n⚠️ A message you sent while Claude was starting did not reach it. Send it again.',
      );
    } finally {
      switchOutcome = 'switched';
    }
  });
});
