/**
 * @description A tool server's request in a topic (`connectors/telegram/commands/toolRequests.ts`) over its ports: a real
 * telegraf instance, the real state store, recording topic sends (`commandModuleHarness.ts`) and a recording backend. What
 * each field looks like and takes is `openCodeFormFlow.test.ts`; the backend's side is `openCodeV2Questions.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createToolRequests, type ToolRequestPorts } from '../connectors/telegram/commands/toolRequests';
import { t } from '../i18n';
import type { SessionKey } from '../sessionKey';
import type { FormRequestAnswerOutcome, ToolServerRequest } from '../types';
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
let unpins: number[] = [];
let hasButtons = true;
let waitChoice: QuestionWaitChoice = 'thirtyMinutes';
let shortenedWaitMs: number | undefined;
let answerOutcome: () => Promise<FormRequestAnswerOutcome> = async () => 'sent';

const queue = createSerialQueue();

function createModule() {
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
    checkHasButtons: () => hasButtons,
    runQuestionLifecycleOp: (_key, op) => queue.run(op),
    landStreamedOutput: async () => {},
    pinMessage: async (_key, messageId) => {
      pins.push(messageId);
    },
    unpinMessage: async (_key, messageId) => {
      unpins.push(messageId);
    },
    getQuestionWaitChoice: () => waitChoice,
    shortenedWaitMs,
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

const say = (text: string, over: { replyToMessageId?: number; isForwarded?: boolean; isTalker?: boolean } = {}) =>
  toolRequests.handleRequestText(harness.key, { text, replyToMessageId: null, isForwarded: false, isTalker: false, ...over });

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('toolRequests: a tool server\'s request over its ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    toolRequests = createModule();
  });
  after(async () => {
    await harness.stop();
  });
  beforeEach(() => {
    answers = [];
    cancels = [];
    holds = [];
    pins = [];
    unpins = [];
    hasButtons = true;
    waitChoice = 'thirtyMinutes';
    shortenedWaitMs = undefined;
    answerOutcome = async () => 'sent';
    harness.replies.length = 0;
    harness.edits.length = 0;
  });
  afterEach(async () => {
    // Ends the waits of what a test left open.
    for (const record of readRecords()) await toolRequests.handleRequestClosed(harness.key, record.formId);
  });

  it('asks one field per message, pinned, and sends the typed values once all are in', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField, checksField, replicasField, sureField]));
    assert.equal(harness.replies.length, 1);
    assert.match(lastReply().text, /^deployer asks: Deploy what\?\nDeploy target$/);
    assert.deepEqual(harness.getKeyboardLabels(lastReply()), [['1 Staging'], ['2 Production']], 'a required field has no Skip');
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

  it('takes the marked default by its button, and leaves a skipped field out', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([replicasField, checksField]));
    assert.deepEqual(harness.getKeyboardLabels(lastReply()), [['3 (default)'], [t('toolRequest.skipButton')]]);
    await tap('3 (default)');
    await tap(t('toolRequest.skipButton'));
    assert.equal(harness.edits.at(-1)?.text, '✅ Checks: skipped');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { replicas: 3 } }]);
  });

  it('offers a link with Done and Cancel', async () => {
    const link: FormField = { key: 'elicitation', type: 'external', url: 'https://example.com/authorise?state=abc', required: true };
    await toolRequests.handleToolRequest(harness.key, buildRequest([link]));
    assert.equal(lastReply().text, `${t('toolRequest.linkHeader', { server: 'deployer' })}\nhttps://example.com/authorise?state=abc`);
    await tap(t('toolRequest.doneButton'));
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { elicitation: true } }]);

    await toolRequests.handleToolRequest(harness.key, buildRequest([link], { formId: 'frm_2' }));
    await tap(t('toolRequest.cancelButton'));
    assert.deepEqual(cancels, ['frm_2']);
    assert.match(harness.edits.at(-1)?.text ?? '', /Request cancelled\.$/);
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
    assert.equal(await say('call it blue', { isTalker: true }), 'dropped');
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField], { formId: 'frm_2' }));
    assert.equal(await say('2', { isTalker: true }), 'consumed');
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
    assert.equal(harness.getKeyboardLabels(lastReply()).flat().length, 2, 'the field is asked anew');
    answerOutcome = async () => 'sent';
    await tap('Production');
    assert.deepEqual(answers.map((entry) => entry.answer), [{ target: 'prod' }]);
  });

  it('cancels a request whose answer the server does not take, with the line', async () => {
    await toolRequests.handleToolRequest(harness.key, buildRequest([targetField]));
    answerOutcome = async () => 'refused';
    await tap('Staging');
    assert.deepEqual(cancels, ['frm_1']);
    assert.equal(lastReply().text, t('openCodeServer.formNotShownNotice', { server: 'deployer' }));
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
    assert.equal(await restarted.handleRequestText(harness.key, { text: '1', replyToMessageId: asked.messageId, isForwarded: false, isTalker: false }), 'consumed');
    assert.deepEqual(answers, [{ formId: 'frm_1', answer: { target: 'stg' } }]);
    assert.equal(harness.replies.length, 1, 'nothing is asked anew');
  });

  it('shows a tool server\'s words as plain content: no command or mention to tap, no control characters, cut', async () => {
    const hostile = { ...buildRequest([{ ...targetField, title: '/quit now @everyone', description: `bidi\u202Eoverride ${'x'.repeat(5000)}` }]), server: '/evil', message: '/unbind' };
    await toolRequests.handleToolRequest(harness.key, hostile);
    const { text, extra } = lastReply();
    assert.doesNotMatch(text, /(^|\s)[/@](quit|everyone|evil|unbind)/);
    assert.ok(text.includes('/\u2060quit now @\u2060everyone'));
    assert.doesNotMatch(text, /\u202E/);
    assert.ok(text.length < 2000);
    assert.ok(!extra || !('parse_mode' in extra), 'no markup is read');
  });
});
