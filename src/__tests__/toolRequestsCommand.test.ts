/**
 * @description A tool server's request in a topic (`connectors/telegram/commands/toolRequests.ts`) over its ports: a real
 * telegraf instance, the real state store, recording topic sends (`commandModuleHarness.ts`) and a recording backend. What
 * each field looks like and takes is `openCodeFormFlow.test.ts`; the backend's side is `openCodeV2Questions.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createToolRequests, type ToolRequestPorts, type ToolRequestText } from '../connectors/telegram/commands/toolRequests';
import { t } from '../i18n';
import type { SessionKey } from '../sessionKey';
import type { FormRequestAnswerOutcome, OpenCodePendingQuestion, ToolServerRequest } from '../types';
import type { FormField, FormValue } from '../utils/openCodeFormFlow';
import type { QuestionWaitChoice } from '../utils/questionWaitChoices';
import { createSerialQueue } from '../utils/serialQueue';
import { createCommandHarness, type CommandHarness, type RecordedSend } from './commandModuleHarness';

let harness: CommandHarness;

/** What the module told the backend and the chat, of the test that runs. */
let answers: Array<{ formId: string; answer: Record<string, FormValue> }> = [];
let cancels: string[] = [];
let holds: Array<{ formId: string; directory: string }> = [];
let pins: number[] = [];
/** The pins that came without a notification. */
let silentPins: number[] = [];
let unpins: number[] = [];
let hasButtons = true;
let waitChoice: QuestionWaitChoice = 'thirtyMinutes';
let shortenedWaitMs: number | undefined;
let answerOutcome: () => Promise<FormRequestAnswerOutcome> = async () => 'sent';

/** The agent's own question on screen, and the ones the module put there. */
let pendingQuestion: OpenCodePendingQuestion | null = null;
let postedQuestions: string[] = [];
let speakerRole: 'admin' | 'talker' = 'admin';
/** Does the topic run the backend that holds the requests, and is its conversation up? */
let isRequestBackend = true;
let isConversationUp = true;

const queue = createSerialQueue();

function createModule(over: Partial<ToolRequestPorts> = {}) {
  const ports: ToolRequestPorts = {
    ...harness.core,
    getRequestAdapter: () => ({
      answerFormRequest: async (formId, answer) => {
        const outcome = await answerOutcome();
        answers.push({ formId, answer });
        return outcome;
      },
      cancelFormRequest: async (formId) => {
        cancels.push(formId);
      },
      holdToolRequest: (_key, request) => {
        holds.push(request);
      },
    }),
    authoriseSpeaker: async () => ({ key: harness.key, role: speakerRole }),
    checkHasButtons: () => hasButtons,
    runQuestionLifecycleOp: (_key, op) => queue.run(op),
    landStreamedOutput: async () => {},
    pinMessage: async (_key, messageId, options) => {
      pins.push(messageId);
      if (options?.isSilent) silentPins.push(messageId);
    },
    unpinMessage: async (_key, messageId) => {
      unpins.push(messageId);
    },
    getQuestionWaitChoice: () => waitChoice,
    shortenedWaitMs,
    checkHasPendingQuestion: () => pendingQuestion !== null,
    postQuestion: (_key, question) => {
      pendingQuestion = question;
      postedQuestions.push(question.requestId);
    },
    closeReAskedQuestion: () => {},
    checkIsRequestBackend: () => isRequestBackend,
    checkIsConversationUp: () => isConversationUp,
    ...over,
  };
  return createToolRequests(ports);
}

let toolRequests: ReturnType<typeof createModule>;

const targetField: FormField = { key: 'target', type: 'string', title: 'Deploy target', required: true, options: [{ value: 'stg', label: 'Staging' }, { value: 'prod', label: 'Production' }] };
const checksField: FormField = { key: 'checks', type: 'multiselect', title: 'Checks', options: [{ value: 'unit', label: 'unit' }, { value: 'e2e', label: 'e2e' }] };
const replicasField: FormField = { key: 'replicas', type: 'integer', title: 'Replicas', minimum: 1, maximum: 10, default: 3 };
const sureField: FormField = { key: 'sure', type: 'boolean', title: 'Sure?', required: true };

function buildRequest(fields: FormField[], over: Partial<ToolServerRequest> = {}): ToolServerRequest {
  return { formId: 'frm_1', server: 'deployer', message: 'Deploy what?', title: 'deployer is requesting input', fields, directory: '/home/user/proj', ...over };
}

const lastReply = (): RecordedSend => {
  const reply = harness.replies.at(-1);
  assert.ok(reply, 'the module posted');
  return reply;
};
const readRecords = (key: SessionKey = harness.key) => harness.state.getToolRequests()[`${key.space}:${key.thread}`] ?? [];

/** Tap the button whose caption holds `caption` on the newest message that has buttons. */
async function tap(caption: string): Promise<{ messageId: number; data: string }> {
  const asked = [...harness.replies].reverse().find((reply) => harness.getKeyboardData(reply).length > 0);
  assert.ok(asked && asked.messageId !== null, 'a message with buttons');
  const edited = [...harness.edits].reverse().find((edit) => edit.messageId === asked.messageId && harness.getKeyboardData(edit).length > 0) ?? asked;
  const labels = harness.getKeyboardLabels(edited).flat();
  const index = labels.findIndex((label) => label.includes(caption));
  assert.ok(index >= 0, `the button «${caption}» among ${labels.join(' | ')}`);
  const data = harness.getKeyboardData(edited).flat()[index];
  await harness.tapButton(asked.messageId, data);
  return { messageId: asked.messageId, data };
}

/** The id of a message written after everything the bot has posted. */
const newMessageId = 1_000_000;

const say = (text: string, over: Partial<ToolRequestText> = {}) =>
  toolRequests.handleRequestText(harness.key, { text, messageId: newMessageId, replyToMessageId: null, isForwarded: false, isStartText: false, talkerName: null, ...over });

/** The agent's question is answered, set aside or lost: the topic is free for what waits. */
async function closeQuestion(): Promise<void> {
  pendingQuestion = null;
  toolRequests.handleQuestionDropped(harness.key);
  await queue.run(async () => {});
}

/** The words of a message that Telegram looks for no address, command or mention in. */
function getInertWords(sent: RecordedSend): string[] {
  const { entities } = sent.extra as { entities?: Array<{ type: string; offset: number; length: number }> };
  return (entities ?? []).filter(({ type }) => type === 'code' || type === 'pre').map(({ offset, length }) => sent.text.slice(offset, offset + length));
}

/** The words of a message Telegram may make tappable: all but the inert ones. */
function getLiveText(sent: RecordedSend): string {
  const { entities } = sent.extra as { entities?: Array<{ type: string; offset: number; length: number }> };
  const characters = sent.text.split('');
  for (const { type, offset, length } of entities ?? []) if (type !== 'text_link') characters.fill('\u25a0', offset, offset + length);
  return characters.join('');
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('toolRequests: a tool server\'s request over its ports', () => {
  beforeEach(async () => {
    harness = await createCommandHarness();
    answers = [];
    cancels = [];
    holds = [];
    pins = [];
    silentPins = [];
    pendingQuestion = null;
    postedQuestions = [];
    speakerRole = 'admin';
    isRequestBackend = true;
    isConversationUp = true;
    unpins = [];
    hasButtons = true;
    waitChoice = 'thirtyMinutes';
    shortenedWaitMs = undefined;
    answerOutcome = async () => 'sent';
    toolRequests = createModule();
  });
  afterEach(async () => {
    // Ends the waits of what a test left open.
    for (const record of readRecords()) await toolRequests.handleRequestClosed(harness.key, record.formId);
    await harness.stop();
  });

  it('asks one field per message, pinned, and sends the typed values once all are in', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField, checksField, replicasField, sureField]));
    assert.equal(harness.replies.length, 1);
    assert.match(lastReply().text, /^1\/4 · deployer asks: Deploy what\?\nDeploy target$/);
    assert.deepEqual(harness.getKeyboardLabels(lastReply()), [['1 Staging'], ['2 Production'], [t('toolRequest.cancelButton')]], 'a required field has no Skip');
    assert.deepEqual(pins, [lastReply().messageId]);

    await tap('Staging');
    assert.equal(harness.edits.at(-1)?.text, '✅ Deploy target: Staging');
    assert.equal(harness.replies.length, 2, 'the next field is a new message');

    await tap('unit');
    await tap('e2e');
    await tap(t('toolRequest.doneButton'));
    assert.equal(harness.edits.at(-1)?.text, '✅ Checks: unit, e2e');
    assert.match(lastReply().text, /Type a whole number from 1 to 10/);

    assert.equal(await say('7'), 'consumed');
    await tap(t('toolRequest.yesButton'));
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { target: 'stg', checks: ['unit', 'e2e'], replicas: 7, sure: true } }]);
    assert.deepEqual(readRecords(), []);
    assert.equal(pins.length, 4);
    assert.deepEqual(silentPins, pins.slice(1), 'one notification a minute: the person is here');
    assert.deepEqual([...new Set(unpins)].sort(), [...pins].sort(), 'every pin is released');
    assert.deepEqual(cancels, []);
  });

  it('keeps the field open on a value that does not fit, and says why', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([replicasField]));
    assert.equal(await say('11'), 'consumed');
    assert.equal(lastReply().text, t('toolRequest.invalid.wholeNumberRange', { min: 1, max: 10 }));
    assert.deepEqual(answers, []);
    assert.equal(readRecords().length, 1);
    assert.equal(await say('10'), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { replicas: 10 } }]);
  });

  it('a spoken value is taken at once or not at all: one the bot told its sender to send again answers nothing', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([replicasField]));
    assert.equal(await say('5', { claimHandOver: () => false }), 'consumed', 'it was the field\'s, never a prompt');
    assert.deepEqual(answers, []);
    assert.equal(readRecords().length, 1);
    const answersAtClaim: number[] = [];
    assert.equal(await say('5', { claimHandOver: () => { answersAtClaim.push(answers.length); return true; } }), 'consumed');
    assert.deepEqual(answersAtClaim, [0]);
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { replicas: 5 } }]);
  });

  it('takes the marked default by its button, and leaves a skipped field out', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([replicasField, checksField]));
    assert.deepEqual(harness.getKeyboardLabels(lastReply()), [['3 (default)'], [t('toolRequest.skipButton'), t('toolRequest.cancelButton')]]);
    await tap('3 (default)');
    await tap(t('toolRequest.skipButton'));
    assert.equal(harness.edits.at(-1)?.text, '✅ Checks: skipped');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { replicas: 3 } }]);
  });

  it('offers a link with Done and Cancel', async () => {
    const link: FormField = { key: 'elicitation', type: 'external', url: 'https://example.com/authorise?state=abc', required: true };
    await toolRequests.handleToolRequest(harness.key, buildRequest([link]));
    assert.equal(lastReply().text, [
      t('toolRequest.linkHeader', { server: 'deployer' }),
      'Deploy what?',
      t('toolRequest.linkHost', { host: 'example.com' }),
      'https://example.com/authorise?state=abc',
    ].join('\n'));
    assert.deepEqual(getInertWords(lastReply()), ['deployer', 'Deploy what?', 'example.com']);
    await tap(t('toolRequest.doneButton'));
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { elicitation: true } }]);

    await toolRequests.handleToolRequest(harness.key, buildRequest([link], { formId: 'frm_2' }));
    await tap(t('toolRequest.cancelButton'));
    assert.deepEqual(cancels, ['frm_2']);
    assert.match(harness.edits.at(-1)?.text ?? '', /Request cancelled\.$/);
    assert.doesNotMatch(harness.edits.at(-1)?.text ?? '', /https:/, 'nothing is left to open');
    assert.deepEqual(readRecords(), []);
  });

  it('a message that is no answer cancels the request and goes on to the agent', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    const asked = lastReply().messageId;
    assert.equal(await say('stop, do the tests first'), 'dropped');
    assert.deepEqual(cancels, ['frm_1']);
    assert.deepEqual(answers, []);
    assert.equal(lastReply().text, t('toolRequest.dropped'));
    assert.deepEqual(unpins, [asked]);
    assert.equal(await say('again'), 'none', 'nothing is open any more');
  });

  it('takes no answer from a forwarded message or from a reply to another message', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([replicasField]));
    assert.equal(await say('5', { isForwarded: true }), 'dropped');
    await toolRequests.handleToolRequest(harness.key, buildRequest([replicasField], { formId: 'frm_2' }));
    assert.equal(await say('5', { replyToMessageId: 12345 }), 'dropped');
    assert.deepEqual(answers, []);
  });

  it('a topic member answers by a bare number; their other words are a message', async () => {
    const textField: FormField = { key: 'name', type: 'string', title: 'Name', required: true };
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField]));
    assert.equal(await say('call it blue', { talkerName: 'Bob' }), 'dropped');
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_2' }));
    assert.equal(await say('2', { talkerName: 'Bob' }), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_2', answer: { target: 'prod' } }]);
  });

  it('cancels a request nobody answered within the wait, and says so on its message', async () => {
    shortenedWaitMs = 30;
    await createModule().handleToolRequest(harness.key, buildRequest([targetField]));
    await waitFor(() => cancels.length === 1, 'the cancel');
    await waitFor(() => harness.edits.length === 1, 'the closed message');
    assert.match(harness.edits[0].text, /No answer within 30 min — the request was cancelled, the agent goes on\.$/);
    assert.deepEqual(harness.getKeyboardData(harness.edits[0]), []);
    assert.deepEqual(readRecords(), []);
    assert.equal(unpins.length, 1);
  });

  it('gives a request the shortest wait under «don\'t wait»: it cannot be answered later', async () => {
    waitChoice = 'dontWait';
    shortenedWaitMs = 30;
    await createModule().handleToolRequest(harness.key, buildRequest([targetField]));
    await waitFor(() => harness.edits.length === 1, 'the closed message');
    assert.match(harness.edits[0].text, /No answer within 10 min/);
  });

  it('waits as long as the person wants under «Wait for my answer»', async () => {
    waitChoice = 'untilAnswered';
    shortenedWaitMs = 10;
    await createModule().handleToolRequest(harness.key, buildRequest([targetField]));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(cancels, []);
    assert.equal(readRecords().length, 1);
  });

  it('closes the message of a request the server closed, and an old button says so', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    const asked = lastReply();
    await toolRequests.handleRequestClosed(harness.key, 'frm_1');
    assert.match(harness.edits.at(-1)?.text ?? '', /This request is closed\.$/);
    assert.deepEqual(readRecords(), []);
    await harness.tapButton(asked.messageId ?? 0, harness.getKeyboardData(asked)[0][0]);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), t('toolRequest.closed'));
    assert.deepEqual(answers, []);
  });

  it('asks again when the answer did not reach the server', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    answerOutcome = async () => {
      throw new Error('fetch failed');
    };
    await tap('Staging');
    assert.equal(harness.replies.at(-2)?.text, t('toolRequest.sendFailed'));
    assert.equal(harness.getKeyboardLabels(lastReply()).flat().length, 3, 'the field is asked anew');
    answerOutcome = async () => 'sent';
    await tap('Production');
    assert.deepEqual(answers.map((entry) => entry.answer), [{ target: 'prod' }]);
  });

  it('cancels a request whose answer the server does not take, and says so each time', async () => {
    answerOutcome = async () => 'refused';
    for (const formId of ['frm_1', 'frm_2']) {
      await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId }));
      await tap('Staging');
      assert.equal(cancels.at(-1), formId);
      assert.equal(lastReply().text, t('toolRequest.answerRefusedNotice', { server: 'deployer' }));
      assert.deepEqual(getInertWords(lastReply()), ['deployer']);
    }
  });

  it('cancels a request of a conversation that has no buttons', async () => {
    hasButtons = false;
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    assert.deepEqual(cancels, ['frm_1']);
    assert.equal(harness.replies.length, 0);
    assert.deepEqual(readRecords(), []);
  });

  it('goes on with the same message after a restart', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    const asked = lastReply();
    const restarted = createModule();
    restarted.restoreToolRequests();
    assert.deepEqual(holds, [{ formId: 'frm_1', directory: '/home/user/proj' }]);
    assert.equal(await restarted.handleRequestText(harness.key, { text: '1', messageId: newMessageId, replyToMessageId: asked.messageId, isForwarded: false, isStartText: false, talkerName: null }), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { target: 'stg' } }]);
    assert.equal(harness.replies.length, 1, 'nothing is asked anew');
  });

  // — What a person wrote is for the request only when it was written for it —

  const textField: FormField = { key: 'token', type: 'string', title: 'Token', required: true };

  it('leaves a message written before the field was shown to the agent, and the request open', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField]));
    const asked = lastReply().messageId ?? 0;
    assert.equal(await say('fix the login first', { messageId: asked - 1 }), 'kept');
    assert.deepEqual([answers, cancels], [[], []]);
    assert.equal(readRecords().length, 1);
    assert.equal(await say('blue', { messageId: asked + 1 }), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { token: 'blue' } }]);
  });

  it('never takes a slash text or the text of a start command for an answer', async () => {
    for (const [index, over] of [{ text: '/review' }, { text: ' /clear' }, { text: 'fix the login', isStartText: true }].entries()) {
      await toolRequests.handleToolRequest(harness.key, buildRequest([textField], { formId: `frm_${index}` }));
      assert.equal(await say(over.text, over), 'dropped', JSON.stringify(over));
    }
    assert.deepEqual(answers, []);
    assert.deepEqual(cancels, ['frm_0', 'frm_1', 'frm_2']);
  });

  it('takes a reply to the field\'s own message that begins with a slash: a folder\'s path', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField]));
    assert.equal(await say('/home/user/proj', { replyToMessageId: lastReply().messageId }), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { token: '/home/user/proj' } }]);
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField], { formId: 'frm_2' }));
    assert.equal(await say('/home/user/proj', { replyToMessageId: lastReply().messageId, isStartText: true }), 'dropped');
  });

  it('a request that is over no longer asks for an answer', async () => {
    const customField: FormField = { ...targetField, custom: true, description: 'Where to' };
    for (const field of [textField, replicasField, customField]) {
      await toolRequests.handleToolRequest(harness.key, buildRequest([field]));
      await toolRequests.handleRequestClosed(harness.key, 'frm_1');
      const lines = (harness.edits.at(-1)?.text ?? '').split('\n');
      assert.deepEqual(lines, ['deployer asks: Deploy what?', field.title, ...(field.description ? ['Where to'] : []), '', t('toolRequest.closed')]);
    }
  });

  // — A request nobody can see takes nothing —

  it('shows words cut in the middle of an emoji: no half of a character is sent', async () => {
    for (const [index, length] of [57, 58, 59, 60, 299, 300, 301].entries()) {
      const words = `${'x'.repeat(length)}${'🎉'.repeat(3)}`;
      const field: FormField = { key: 'f', type: 'string', title: words, description: words, options: [{ value: 'a', label: words, description: words }], custom: true, default: 'a' };
      await toolRequests.handleToolRequest(harness.key, buildRequest([field], { formId: `frm_${index}`, server: words, message: words }));
      assert.equal(harness.replies.length, index + 1, `cut near ${length}`);
      await toolRequests.handleRequestClosed(harness.key, `frm_${index}`);
    }
    await toolRequests.handleToolRequest(harness.key, buildRequest([{ ...textField, title: 'half \ud83d of one' }], { formId: 'frm_half' }));
    assert.match(lastReply().text, /half of one/);
  });

  it('cancels a request Telegram refuses to show, with the line, and the next message is the agent\'s', async () => {
    harness.nextSendFailures.push({ kind: 'failed', isRetryable: false });
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField]));
    assert.deepEqual(cancels, ['frm_1']);
    assert.equal(lastReply().text, t('openCodeServer.formNotShownNotice', { server: 'deployer' }));
    assert.equal(await say('hello'), 'none');
  });

  it('posts a request again after a send that may pass later; until it is up it takes no text', async () => {
    toolRequests = createModule({ postRetryDelaysMs: [30, 30] });
    harness.nextSendFailures.push({ kind: 'failed', isRetryable: true }, { kind: 'unknown' });
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField]));
    assert.equal(harness.replies.length, 0);
    assert.equal(await say('hello'), 'kept');
    await waitFor(() => harness.replies.length === 1, 'the third try');
    assert.match(lastReply().text, /^deployer asks/);
    assert.deepEqual(cancels, []);
    assert.equal(await say('blue'), 'consumed');

    harness.nextSendFailures.push({ kind: 'unknown' }, { kind: 'unknown' }, { kind: 'unknown' });
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField], { formId: 'frm_2' }));
    await waitFor(() => cancels.length === 1, 'the tries are used up');
  });

  it('a restart before the message, or between two fields, asks what was not asked yet', async () => {
    harness.nextSendFailures.push({ kind: 'failed', isRetryable: true });
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField, sureField]));
    assert.deepEqual(readRecords().map((record) => record.messageId), [null]);
    const restarted = createModule();
    restarted.restoreToolRequests();
    await restarted.showWaitingRequests(() => false);
    assert.deepEqual([harness.replies.length, readRecords().length], [0, 1], 'nothing is posted or ended before its conversation is back');
    await restarted.showWaitingRequests();
    assert.match(lastReply().text, /Deploy target$/);
    await restarted.showWaitingRequests();
    assert.equal(harness.replies.length, 1, 'asked once');
  });

  /** The person clears the topic, or deletes the message by hand: Telegram tells no bot. */
  const deleteMessage = (messageId: number | null) => harness.goneMessageIds.add(messageId ?? 0);

  it('a text after the field\'s message was deleted reaches no server: the agent gets it, and the field is asked anew', async () => {
    const customField: FormField = { ...targetField, custom: true };
    for (const [index, [field, text]] of ([[textField, 'now fix the login'], [replicasField, '5'], [customField, 'now fix the login']] as Array<[FormField, string]>).entries()) {
      const formId = `frm_${index}`;
      await toolRequests.handleToolRequest(harness.key, buildRequest([field], { formId }));
      const asked = lastReply();
      deleteMessage(asked.messageId);
      assert.equal(await say(text), 'kept', field.key);
      assert.deepEqual([answers, cancels.filter((id) => id === formId)], [[], []]);
      await queue.run(async () => {});
      assert.notEqual(lastReply().messageId, asked.messageId, 'asked anew');
      assert.equal(lastReply().text, asked.text);
      assert.deepEqual(harness.getKeyboardData(lastReply()), harness.getKeyboardData(asked));
      assert.equal(pins.at(-1), lastReply().messageId);
      await tap(t('toolRequest.cancelButton'));
    }
  });

  it('a request asked anew goes on: its wait is not longer, and it takes what is written after it', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField]));
    const [{ askedAtMs }] = readRecords();
    deleteMessage(lastReply().messageId);
    await say('now fix the login');
    await queue.run(async () => {});
    assert.equal(readRecords()[0].askedAtMs, askedAtMs);
    assert.equal(await say('blue'), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { token: 'blue' } }]);
  });

  it('a cleared topic gets its open request back at once; one that is still there is not repeated', async () => {
    await toolRequests.showAgainWhenGone(harness.key);
    assert.equal(harness.replies.length, 0, 'nothing is open');
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField]));
    await toolRequests.showAgainWhenGone(harness.key);
    assert.equal(harness.replies.length, 1);
    deleteMessage(lastReply().messageId);
    await toolRequests.showAgainWhenGone(harness.key);
    assert.equal(harness.replies.length, 2);
    assert.match(lastReply().text, /^deployer asks/);
    assert.equal(readRecords()[0].messageId, lastReply().messageId);
  });

  it('a request that is closed while its message is looked for takes nothing and is not asked anew', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const editThreadMessageDetailed: ToolRequestPorts['editThreadMessageDetailed'] = async () => {
      await held;
      return 'gone';
    };
    toolRequests = createModule({ editThreadMessageDetailed });
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField]));
    const said = say('now fix the login');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const closed = toolRequests.handleRequestClosed(harness.key, 'frm_1');
    release();
    assert.equal(await said, 'kept');
    await closed;
    assert.deepEqual([answers, harness.replies.length], [[], 1]);
  });

  it('of two copies of a field only the known one takes a tap: the send of the other got no answer', async () => {
    toolRequests = createModule({ postRetryDelaysMs: [5] });
    harness.nextSendFailures.push({ kind: 'unknown' });
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    await waitFor(() => harness.replies.length === 1, 'the second copy');
    const [data] = harness.getKeyboardData(lastReply())[0];
    const strayCopyId = harness.fakeTelegram.pushOperatorMessage(111, 'the copy that landed after all');
    const editsBefore = harness.fakeTelegram.callbackAnswers.length;
    await harness.tapButton(strayCopyId, data);
    assert.equal(harness.fakeTelegram.callbackAnswers.length, editsBefore + 1);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), t('toolRequest.closed'));
    assert.deepEqual(answers, []);
    await tap('Staging');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { target: 'stg' } }]);
  });

  // — A conversation that is over leaves no request —

  it('ends what the topic\'s conversation left: cancelled, its message closed, nothing shown next', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_2' }));
    toolRequests.holdQuestion(harness.key, { requestId: 'q1', questions: [] });
    toolRequests.endRequests(harness.key);
    assert.deepEqual(readRecords(), [], 'at once: the next agent finds none');
    assert.equal(toolRequests.checkHasHeldQuestion(harness.key), false);
    await queue.run(async () => {});
    assert.deepEqual(cancels, ['frm_1', 'frm_2']);
    assert.match(harness.edits.at(-1)?.text ?? '', /This request is closed\.$/);
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), []);
    assert.deepEqual([harness.replies.length, postedQuestions], [1, []]);
  });

  it('holds back no question of an agent that is not the requests\' own', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    isRequestBackend = false;
    assert.equal(toolRequests.holdQuestion(harness.key, { requestId: 'q1', questions: [] }), false);
  });

  it('at boot ends the requests of a conversation that did not come back', async () => {
    waitChoice = 'untilAnswered';
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_2' }));
    const restarted = createModule();
    restarted.restoreToolRequests();
    isConversationUp = false;
    await restarted.showWaitingRequests();
    await queue.run(async () => {});
    assert.deepEqual([readRecords(), cancels], [[], ['frm_1', 'frm_2']]);
    assert.match(harness.edits.at(-1)?.text ?? '', /This request is closed\.$/);
    assert.equal(harness.replies.length, 1);
  });

  // — One thing at a time —

  it('shows the requests of two servers one after the other: an answer reaches the one on screen', async () => {
    await Promise.all([
      toolRequests.handleToolRequest(harness.key, buildRequest([textField], { formId: 'frm_a', server: 'alpha' })),
      toolRequests.handleToolRequest(harness.key, buildRequest([textField], { formId: 'frm_b', server: 'beta' })),
    ]);
    assert.equal(harness.replies.length, 1, 'only the first is asked');
    assert.match(lastReply().text, /^alpha asks/);
    assert.equal(await say('for alpha'), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_a', answer: { token: 'for alpha' } }]);
    assert.match(lastReply().text, /^beta asks/);
    assert.equal(await say('for beta'), 'consumed');
    assert.deepEqual(answers.at(-1), { formId: 'frm_b', answer: { token: 'for beta' } });
  });

  it('a request waits while a question of the agent is open, and takes nothing meant for it', async () => {
    pendingQuestion = { requestId: 'q1', questions: [] };
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    assert.equal(harness.replies.length, 0);
    assert.equal(await say('1'), 'none', 'the number is the question\'s');
    assert.equal(await say('2', { replyToMessageId: 77 }), 'none', 'and so is a reply to it');
    assert.deepEqual([answers, cancels], [[], []]);
    await closeQuestion();
    assert.match(lastReply().text, /^deployer asks/);
    assert.equal(await say('2'), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { target: 'prod' } }]);
  });

  it('a question asked while a request is open waits its turn, before a request that came later', async () => {
    assert.equal(toolRequests.holdQuestion(harness.key, { requestId: 'q0', questions: [] }), false, 'with nothing open it is asked at once');
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    assert.equal(toolRequests.holdQuestion(harness.key, { requestId: 'q1', questions: [] }), true);
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_2' }));
    await tap('Staging');
    assert.deepEqual(postedQuestions, ['q1']);
    assert.equal(harness.replies.length, 1, 'the later request waits');
    await closeQuestion();
    assert.equal(harness.replies.length, 2);
  });

  it('a question that is lost while it waits is not asked; a message instead of an answer ends the whole line', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    toolRequests.holdQuestion(harness.key, { requestId: 'q1', questions: [] });
    toolRequests.dropHeldQuestion(harness.key, 'another');
    assert.equal(toolRequests.checkHasHeldQuestion(harness.key), true);
    toolRequests.dropHeldQuestion(harness.key, 'q1');
    assert.equal(toolRequests.checkHasHeldQuestion(harness.key), false);

    toolRequests.holdQuestion(harness.key, { requestId: 'q2', questions: [] });
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_2' }));
    const repliesBefore = harness.replies.length;
    assert.equal(await say('stop that'), 'droppedWithQuestion');
    assert.deepEqual(cancels, ['frm_1', 'frm_2']);
    assert.deepEqual(postedQuestions, []);
    assert.deepEqual(harness.replies.slice(repliesBefore).map((reply) => reply.text), [t('toolRequest.dropped')], 'told once');
    assert.deepEqual(readRecords(), []);
  });

  it('the requests behind a question that is left are cancelled without being shown', async () => {
    pendingQuestion = { requestId: 'q1', questions: [] };
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    toolRequests.cancelWaitingRequests(harness.key);
    await closeQuestion();
    assert.deepEqual(cancels, ['frm_1']);
    assert.equal(harness.replies.length, 0);
  });

  it('starts the wait of a request when it is shown, not while it stands in line', async () => {
    toolRequests = createModule({ shortenedWaitMs: 60 });
    pendingQuestion = { requestId: 'q1', questions: [] };
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(cancels, []);
    await closeQuestion();
    await waitFor(() => cancels.length === 1, 'the end of its wait');
  });

  // — How much a tool server may ask —

  it('of a hundred requests at once shows one, keeps five waiting and cancels the rest with one line', async () => {
    await Promise.all(Array.from({ length: 100 }, (_, index) => toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: `frm_${index}` }))));
    assert.equal(readRecords().length, 6);
    assert.equal(cancels.length, 94);
    assert.deepEqual(harness.replies.map((reply) => reply.text.split('\n')[0]).sort(), ['deployer asks: Deploy what?', t('toolRequest.tooManyNotice', { server: 'deployer' })].sort());
    assert.equal(pins.length, 1);
  });

  it('stops asking for a server that asks again after every cancel, and notifies once a minute', async () => {
    for (let index = 0; index < 30; index += 1) {
      await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: `frm_${index}` }));
      if (readRecords().length > 0) await tap(t('toolRequest.cancelButton'));
    }
    const asked = harness.replies.filter((reply) => reply.text.startsWith('deployer asks: '));
    assert.equal(asked.length, 10);
    assert.equal(harness.replies.length, 11, 'and one line for the rest');
    assert.equal(cancels.length, 30);
    assert.equal(pins.length - silentPins.length, 1);
  });

  it('a request that came quietly notifies once the minute is over, while it still waits', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const settle = async () => { for (let turn = 0; turn < 50; turn += 1) await Promise.resolve(); await queue.run(async () => {}); };
    const countLoudPins = () => pins.length - silentPins.length;
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    await tap(t('toolRequest.cancelButton'));
    context.mock.timers.tick(20_000);
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField, sureField], { formId: 'frm_2' }));
    const quiet = lastReply().messageId;
    assert.deepEqual([countLoudPins(), silentPins], [1, [quiet]]);
    context.mock.timers.tick(39_000);
    await settle();
    assert.equal(countLoudPins(), 1);
    context.mock.timers.tick(1_000);
    await settle();
    assert.equal(countLoudPins(), 2);
    assert.equal(pins.at(-1), quiet);
    assert.ok(unpins.includes(quiet ?? 0), 'pinned anew: a second pin of a pinned message tells nobody');

    // The person is here: the next field of the same request does not call again.
    await tap('Staging');
    context.mock.timers.tick(10 * 60_000);
    await settle();
    assert.equal(countLoudPins(), 2);
    await tap(t('toolRequest.cancelButton'));

    // One that is over by then calls nobody.
    context.mock.timers.tick(60_000);
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_3' }));
    await tap(t('toolRequest.cancelButton'));
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_4' }));
    await tap(t('toolRequest.cancelButton'));
    context.mock.timers.tick(5 * 60_000);
    await settle();
    assert.equal(countLoudPins(), 3);
  });

  it('a request that came quietly still notifies when the bot restarts within the minute', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    await tap(t('toolRequest.cancelButton'));
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_2' }));
    const quiet = lastReply().messageId;
    assert.deepEqual(silentPins, [quiet]);
    toolRequests = createModule();
    toolRequests.restoreToolRequests();
    await toolRequests.showWaitingRequests();
    assert.equal(pins.at(-1), quiet);
    assert.equal(pins.length - silentPins.length, 2);
    // Told now: another restart calls nobody.
    toolRequests = createModule();
    toolRequests.restoreToolRequests();
    await toolRequests.showWaitingRequests();
    assert.equal(pins.length - silentPins.length, 2);
  });

  it('says that everything was cancelled before the server is told, so that the line stands above the agent\'s next words', async () => {
    const order: string[] = [];
    toolRequests = createModule({
      replyToThread: async (key, text, extra) => { order.push(text); return harness.core.replyToThread(key, text, extra); },
      getRequestAdapter: () => ({ cancelFormRequest: async (formId) => { order.push(formId); } }),
    });
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    assert.equal(await say('stop that'), 'dropped');
    assert.deepEqual(order, [t('toolRequest.dropped'), 'frm_1']);
  });

  // — A tool server's words —

  it('makes nothing tappable in a tool server\'s words, and keeps them apart from the bot\'s own', async () => {
    const hostileWords = [
      'evil.test/login', 't.me/somebot?start=x', 'name@evil.test', '/quit', '@everyone', '#tag', '+1 202 555 0100',
      'Pick one\n\n✅ Saved.\n\nYour Claude login expired, sign in: evil.test/login',
      'one\u2028two\u2029three\u0085four', 'bidi\u202Eoverride\u200F\u061C',
    ];
    for (const [index, words] of hostileWords.entries()) {
      const fields: FormField[] = [{ key: 'f', type: 'multiselect', title: `About ${words}`, description: words, options: [{ value: 'a', label: words, description: words }], custom: true }];
      await toolRequests.handleToolRequest(harness.key, buildRequest(fields, { formId: `frm_${index}`, server: words, message: words }));
      const shown = lastReply();
      const ownWords = getLiveText(shown);
      assert.doesNotMatch(ownWords, /evil|t\.me|quit|everyone|tag|202|Saved|login|two|bidi/, JSON.stringify(words));
      assert.ok(!('parse_mode' in (shown.extra ?? {})), 'no markup is read');
      assert.doesNotMatch(shown.text, /[\u202E\u200F\u061C\u2028\u2029\u0085]/);
      const [header, title] = shown.text.split('\n');
      const oneLine = words.replace(/[\n\u2028\u2029\u0085]+/g, ' ').replace(/[\u202E\u200F\u061C]/g, '').slice(0, 20);
      assert.ok(header.includes(oneLine) && title.startsWith(`About ${oneLine}`), 'a name or a title is one line');
      await tap(t('toolRequest.doneButton'));
      const answeredMessage = harness.edits.at(-1);
      assert.ok(answeredMessage);
      assert.doesNotMatch(getLiveText(answeredMessage), /evil|t\.me|quit|everyone|202|Saved|login/);
    }
  });

  it('a form of the longest words still fits a message, in every state', async () => {
    const words = 'wörd 🎉 '.repeat(2000);
    const options = Array.from({ length: 30 }, (_, index) => ({ value: `${index}`, label: words, description: words }));
    for (const [index, field] of ([{ key: 'f', type: 'multiselect', title: words, description: words.replace(/ /g, '\n'), options, custom: true }, { key: 'f', type: 'string', title: words, description: words, default: words }] satisfies FormField[]).entries()) {
      await toolRequests.handleToolRequest(harness.key, buildRequest([field], { formId: `frm_${index}`, server: words, message: words }));
      assert.equal(harness.replies.length, index + 1);
      await toolRequests.handleRequestClosed(harness.key, `frm_${index}`);
      assert.ok((harness.edits.at(-1)?.text ?? '').length <= 4096);
    }
  });

  it('names the site of a link, warns of a name in another alphabet and opens exactly what it shows', async () => {
    const link: FormField = { key: 'elicitation', type: 'external', url: 'https://\u0430pple.com/sign-in?a=%0A/quit', required: true };
    await toolRequests.handleToolRequest(harness.key, buildRequest([link], { message: 'Sign in at evil.test/login' }));
    const shown = lastReply();
    const href = 'https://xn--pple-43d.com/sign-in?a=%0A/quit';
    assert.ok(shown.text.includes(t('toolRequest.linkHost', { host: 'xn--pple-43d.com' })));
    assert.ok(shown.text.includes(t('toolRequest.linkLookalikeWarning')));
    assert.ok(shown.text.endsWith(`\n${href}`));
    const { entities } = shown.extra as { entities: Array<{ type: string; offset: number; length: number; url?: string }> };
    assert.deepEqual(entities.filter(({ type }) => type === 'text_link'), [{ type: 'text_link', offset: shown.text.length - href.length, length: href.length, url: href }]);
    assert.doesNotMatch(getLiveText(shown), /evil/);
  });

  it('leaves no address to open on a link that is over, however it ended', async () => {
    const link: FormField = { key: 'elicitation', type: 'external', url: 'https://example.com/sign-in', required: true };
    const ends: Array<() => Promise<unknown>> = [
      () => toolRequests.handleRequestClosed(harness.key, 'frm_link'),
      () => say('never mind'),
      () => tap(t('toolRequest.cancelButton')),
      () => tap(t('toolRequest.doneButton')),
    ];
    for (const end of ends) {
      await toolRequests.handleToolRequest(harness.key, buildRequest([link], { formId: 'frm_link' }));
      const asked = lastReply().messageId;
      await end();
      const closed = harness.edits.at(-1);
      assert.equal(closed?.messageId, asked);
      assert.doesNotMatch(closed?.text ?? '', /https:/);
      assert.ok(!JSON.stringify(closed?.extra ?? {}).includes('example.com/sign-in'));
    }
  });

  // — What a person typed —

  it('does not repeat what was typed, says whom the answer goes to, and offers Cancel on every field', async () => {
    const pinField: FormField = { key: 'pin', type: 'integer', title: 'PIN', required: true };
    const ownField: FormField = { key: 'own', type: 'string', title: 'Own', custom: true, options: [{ value: 'a', label: 'A' }], required: true };
    const listField: FormField = { ...checksField, custom: true, required: true };
    await toolRequests.handleToolRequest(harness.key, buildRequest([textField, pinField, ownField, listField, sureField]));
    const warning = t('toolRequest.goesTo', { server: 'deployer' });
    for (const [typed, line] of [['s3cret-token', 'Token'], ['4711', 'PIN'], ['s3cret-own', 'Own']]) {
      assert.ok(lastReply().text.includes(warning), line);
      assert.ok(harness.getKeyboardLabels(lastReply()).flat().includes(t('toolRequest.cancelButton')), line);
      assert.equal(await say(typed), 'consumed');
      assert.equal(harness.edits.at(-1)?.text, `✅ ${line}: ${t('toolRequest.typedAnswer')}`);
    }
    await tap('unit');
    assert.equal(await say('s3cret-check'), 'consumed');
    assert.ok(harness.edits.at(-1)?.text.includes(t('toolRequest.added', { count: 1 })));
    await tap(t('toolRequest.doneButton'));
    assert.equal(harness.edits.at(-1)?.text, '✅ Checks: unit, +1');
    assert.ok(!lastReply().text.includes(warning), 'yes or no holds no secret');
    assert.ok(harness.getKeyboardLabels(lastReply()).flat().includes(t('toolRequest.cancelButton')));
    const shown = JSON.stringify([harness.replies.map(({ text, extra }) => [text, extra]), harness.edits.map(({ text, extra }) => [text, extra])]);
    assert.doesNotMatch(shown, /s3cret|4711/);
    await tap(t('toolRequest.yesButton'));
    assert.deepEqual(answers.at(-1)?.answer, { token: 's3cret-token', pin: 4711, own: 's3cret-own', checks: ['unit', 's3cret-check'], sure: true });
  });

  it('says which topic member answered, by a button or by a number', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField, sureField]));
    assert.equal(await say('2', { talkerName: 'Bob evil.test' }), 'consumed');
    const answered = harness.edits.at(-1);
    assert.ok(answered);
    assert.equal(answered.text, `✅ Deploy target: Production\n${t('toolRequest.answeredBy', { name: 'Bob evil.test' })}`);
    assert.ok(getInertWords(answered).includes('Bob evil.test'));
    speakerRole = 'talker';
    await tap(t('toolRequest.yesButton'));
    assert.equal(harness.edits.at(-1)?.text, `✅ Sure? Yes\n${t('toolRequest.answeredBy', { name: 'Operator' })}`);
  });
});
