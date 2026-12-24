/**
 * @description The agent's built-in question on OpenCode 2 at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`): the built
 * charness, the fake Bot API and the fake OpenCode 2, whose server the bot starts itself and can lose. One flow, in order:
 *
 *   boot → a topic that waits for its answers and one that sets questions aside, each with a conversation
 *   → a question of two parts: one answered by a button, the several-choices one by a typed digit, the reply under each
 *     form field
 *   → a digit answers a whole question; a talker answers by a button, a stranger's tap is refused
 *   → a message written instead of an answer: the question is closed, rejected on the server and the turn interrupted, the
 *     message run once
 *   → the bot restarts with a question open: still answerable
 *   → a question nobody answers is set aside: the form is cancelled with the bot's text (the given answer in it), the buttons
 *     stay, a later tap arrives as a prompt
 *   → a tool server asks for input: cancelled at once, one line, the turn goes on
 *   → the server restarts with a question open: the question is closed as not answered
 *
 * What the unit tests cover instead: the forms' reading and routing, a lost event, a cancel by another client
 * (`openCodeV2Questions.test.ts`). The same calls on the real binary: `openCodeV2Harness/openCodeV2QuestionLive.test.ts`.
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { enDict } from '../i18n/en';
import { writeInstanceSettingsFile } from './e2e/isolatedCharness';
import { readPersistedState, restartCharnessWithState } from './e2e/fallbackFlowKit';
import { flowGroup, flowOperator, OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';

const askThreadId = 201;
const asideThreadId = 202;
const askFolder = 'ocv2-ask';
const asideFolder = 'ocv2-aside';
/** How long a question waits in the topic that sets questions aside, in ms (production: 10 min or more). */
const questionWaitMs = 4000;
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2ask-', folders: [askFolder, asideFolder], isServerOwned: true, timings: { questionSetAsideWaitMs: questionWaitMs } });
/** A member an admin let talk to the agent in the asking topic. */
const talker = { id: 515151, is_bot: false, first_name: 'Tess', last_name: 'Talker', username: 'tess' };
/** A member of the group on no list. */
const stranger = { id: 525252, is_bot: false, first_name: 'Sam', username: 'sam' };
const askKey = `${flowGroup.id}:${askThreadId}`;
const asideKey = `${flowGroup.id}:${asideThreadId}`;

const colorField = {
  key: 'q0', title: 'Color', description: 'Which color?', type: 'string', custom: true,
  options: [{ value: 'red', label: 'red', description: 'Warm.' }, { value: 'blue', label: 'blue', description: 'Cold.' }],
};
const sizeField = {
  key: 'q1', title: 'Sizes', description: 'Which sizes?', type: 'multiselect', custom: true,
  options: [{ value: 'small', label: 'small', description: '' }, { value: 'large', label: 'large', description: '' }],
};

let ask: TopicDriver;
let aside: TopicDriver;
let askSessionId = '';
let asideSessionId = '';
let stepCount = 0;

function askQuestion(sessionId: string, folder: string, fields: Array<Record<string, unknown>>): string {
  return flow.fake.askForm(
    { sessionID: sessionId, title: 'Questions', metadata: { kind: 'question', tool: { messageID: 'msg_q', id: 'call_q' } }, fields },
    path.join(flow.getLayout().workRoot, folder),
  );
}

async function waitForQuestion(topic: TopicDriver, words: string, after = 0): Promise<FakeTelegramMessage> {
  return topic.waitForMessage(`the question «${words}»`, (message) =>
    message.message_id > after && message.text.includes(words) && topic.getKeyboardData(message).flat().some((data) => data.startsWith('qa_')));
}

async function waitForFormEnd(formId: string) {
  await flow.waitFor(`the end of the form ${formId}`, () => flow.fake.formEnds.has(formId));
  return flow.fake.formEnds.get(formId);
}

async function waitForNote(topic: TopicDriver, message: FakeTelegramMessage, note: string): Promise<void> {
  await topic.waitForMessageText(`«${note}» under the question`, message, (text) => text.endsWith(`\n\n${note}`));
}

const getAnswerNote = (answer: string) => enDict['agent.question_answered_note'].replace('{answer}', answer);

/** The turn does something after its question, then ends. */
async function finishTurn(sessionId: string, words: string): Promise<void> {
  stepCount += 1;
  flow.say(sessionId, `msg_done_${stepCount}`, words);
  await flow.endTurn(sessionId);
}

describe('The agent\'s question on OpenCode 2 end to end: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    writeInstanceSettingsFile(flow.getLayout(), { questionWait: 'untilAnswered' });
    ask = flow.createDriver(askThreadId);
    aside = flow.createDriver(asideThreadId);
  });

  after(() => flow.tearDown());

  it('boots with two conversations: one waits for its answers, the other sets questions aside', async () => {
    await flow.boot();
    for (const [topic, folder] of [[ask, askFolder], [aside, asideFolder]] as const) {
      await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
      await topic.sendAndAwaitReply('/opencode', 'ready in');
    }
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (state) => {
      state.questionWaitOverrides = { [asideKey]: 'tenMinutes' };
      const addedBy = flowOperator.id.toString();
      state.topicTalkers = {
        [askKey]: { revision: 1, talkers: [{ userId: talker.id.toString(), username: talker.username, name: 'Tess Talker', addedAt: Date.now(), addedBy, addedByName: flowOperator.first_name }], invites: [] },
      };
    }));
    await flow.waitFor('the event stream', () => flow.fake.countStreams() > 0);
    askSessionId = await flow.beginTurn(askThreadId, 'ASK-1 paint the fence');
  });

  it('a question of two parts: one answered by a button, the several-choices one by a typed digit', async () => {
    flow.say(askSessionId, 'msg_a1', 'I need two decisions.');
    const formId = askQuestion(askSessionId, askFolder, [colorField, sizeField]);
    const first = await waitForQuestion(ask, 'Which color?');
    assert.ok(ask.listMessages().some((message) => message.message_id < first.message_id && message.text.includes('I need two decisions.')), 'the words said before it stand above it');
    await flow.waitFor('the question to be pinned', () => flow.fakeTelegram.listPinnedMessageIds().includes(first.message_id));

    assert.equal(await ask.tapAndAwaitAnswer(first, 'qa_0_1'), 'blue');
    const second = await ask.waitForMessage('the second part', (message) => message.text.includes('Which sizes?'));
    assert.equal(flow.fake.formEnds.has(formId), false, 'nothing is sent before every part has its answer');
    const promptsBefore = flow.listPrompts().length;
    flow.fakeTelegram.pushOperatorMessage(askThreadId, '2');
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'blue', q1: ['large'] } });
    await waitForNote(ask, second, getAnswerNote('large'));
    assert.equal(flow.listPrompts().length, promptsBefore, 'the typed digit is no prompt');
  });

  it('a digit picks the option', async () => {
    const formId = askQuestion(askSessionId, askFolder, [colorField]);
    const question = await waitForQuestion(ask, 'Which color?', ask.listMessages().at(-1)?.message_id);
    flow.fakeTelegram.pushOperatorMessage(askThreadId, '2');
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'blue' } });
    await waitForNote(ask, question, getAnswerNote('blue'));
  });

  it('a talker answers by a button, a stranger\'s tap is refused', async () => {
    const formId = askQuestion(askSessionId, askFolder, [colorField]);
    const question = await waitForQuestion(ask, 'Which color?', ask.listMessages().at(-1)?.message_id);
    await ask.tapAndAwaitAnswer(question, 'qa_0_0', stranger);
    assert.equal(flow.fake.formEnds.has(formId), false, 'the stranger answered nothing');
    await ask.tapAndAwaitAnswer(question, 'qa_0_0', talker);
    const end = await waitForFormEnd(formId);
    const given = end?.answer?.q0;
    assert.ok(typeof given === 'string' && given.startsWith('red') && given.includes('Tess Talker'), `who chose it travels with the answer: ${String(given)}`);
    await finishTurn(askSessionId, 'The fence is red.');
  });

  it('a message instead of an answer closes the question, ends its turn and is run once', async () => {
    await flow.beginTurn(askThreadId, 'ASK-2 paint the gate');
    const formId = askQuestion(askSessionId, askFolder, [colorField]);
    const question = await waitForQuestion(ask, 'Which color?', ask.listMessages().at(-1)?.message_id);
    const interruptsBefore = flow.countInterrupts(askSessionId);

    await flow.sendPrompt(askThreadId, 'ASK-3 leave the gate, mow the lawn');
    assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: null });
    await waitForNote(ask, question, enDict['agent.question_unanswered_note']);
    await flow.waitFor('the turn to be interrupted', () => flow.countInterrupts(askSessionId) > interruptsBefore);
    await flow.endTurn(askSessionId, 'interrupted');
    flow.deliver(askSessionId, 'ASK-3');
    await finishTurn(askSessionId, 'The lawn is mown.');
    // Posted again after the cut-off turn to start it, under the same id: the server keeps one message.
    const posts = flow.fake.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/prompt') && JSON.stringify(request.body).includes('ASK-3'));
    assert.equal(new Set(posts.map((request) => Reflect.get(Object(request.body), 'id'))).size, 1, 'one message, however often it is posted');
    assert.equal(flow.fake.inbox.filter((item) => item.text.includes('ASK-3')).length, 0, 'none left to run a second time');
  });

  it('the bot restarts with a question open: it is still answerable', async () => {
    await flow.beginTurn(askThreadId, 'ASK-4 paint the shed');
    const formId = askQuestion(askSessionId, askFolder, [colorField]);
    const question = await waitForQuestion(ask, 'Which color?', ask.listMessages().at(-1)?.message_id);
    await flow.waitFor('the question to be saved with its message', () => readPersistedState(flow.getLayout()).pendingQuestions?.[askKey]?.messageId === question.message_id);
    const formReads = () => flow.fake.requests.filter((request) => request.method === 'GET' && request.path === '/api/form').length;
    const readsBefore = formReads();
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await flow.waitFor('the new bot to read the forms', () => formReads() > readsBefore && flow.fake.countStreams() > 0);

    assert.equal(ask.listMessages().filter((message) => message.message_id > question.message_id && message.text.includes('Which color?')).length, 0, 'not posted again');
    assert.equal(await ask.tapAndAwaitAnswer(question, 'qa_0_0'), 'red');
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'red' } });
    await finishTurn(askSessionId, 'The shed is red.');
  });

  it('a question nobody answers is set aside with the given answer in the text, and a later tap arrives as a prompt', async () => {
    asideSessionId = await flow.beginTurn(asideThreadId, 'ASIDE-1 paint the door');
    const formId = askQuestion(asideSessionId, asideFolder, [colorField, sizeField]);
    const first = await waitForQuestion(aside, 'Which color?');
    await aside.tapAndAwaitAnswer(first, 'qa_0_0');
    const second = await aside.waitForMessage('the second part', (message) => message.text.includes('Which sizes?'));

    const end = await waitForFormEnd(formId);
    const message = end?.cancelMessage ?? '';
    assert.ok(message.startsWith('[Charness] The user has not answered yet (asked '), message);
    assert.ok(message.includes('This is NOT an answer.'), message);
    assert.ok(message.includes('red'), 'the answer given already is in it');
    await waitForNote(aside, second, enDict['agent.question_set_aside_note']);
    await finishTurn(asideSessionId, 'Going on without the sizes.');

    const current = flow.fakeTelegram.getMessage(second.message_id);
    assert.ok(current);
    const [data] = aside.getKeyboardData(current).flat();
    assert.ok(data.startsWith('qs_'), data);
    await aside.tapAndAwaitAnswer(current, data);
    await flow.waitFor('the late answer to reach the server', () => flow.listPrompts().some((prompt) => prompt.text.includes('[Late answer to your question asked ')));
    const late = flow.listPrompts().find((prompt) => prompt.text.includes('[Late answer to your question asked '));
    assert.equal(late?.sessionId, asideSessionId);
    assert.ok(late?.text.includes('Question: Which sizes?\nAnswer: small'), late?.text);
    flow.deliver(asideSessionId, '[Late answer');
    await finishTurn(asideSessionId, 'Small door painted.');
  });

  it('a tool server asks for input: cancelled at once with one line, and the turn goes on', async () => {
    await flow.beginTurn(askThreadId, 'ASK-5 file the ticket');
    const interruptsBefore = flow.countInterrupts(askSessionId);
    const formId = flow.fake.askForm(
      { sessionID: 'global', title: 'tracker is requesting input', metadata: { kind: 'mcp-elicitation', server: 'tracker', message: 'Token?' }, fields: [{ key: 'token', type: 'string' }] },
      path.join(flow.getLayout().workRoot, askFolder),
    );
    const end = await waitForFormEnd(formId);
    assert.ok(end?.cancelMessage?.startsWith('[Charness] '));
    const line = enDict['openCodeServer.formNotShownNotice'].replace('{server}', 'tracker');
    await ask.waitForMessage('the line', (message) => message.text === line);
    await finishTurn(askSessionId, 'Filed without the token.');
    await ask.waitForMessage('the answer', (message) => message.text.includes('Filed without the token.'));
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore);
    assert.equal(ask.listMessages().filter((message) => message.text === line).length, 1);
  });

  it('the server restarts with a question open: the question is closed as not answered', async () => {
    await flow.beginTurn(askThreadId, 'ASK-6 paint the bench');
    askQuestion(askSessionId, askFolder, [colorField]);
    const question = await waitForQuestion(ask, 'Which color?', ask.listMessages().at(-1)?.message_id);
    await flow.waitFor('the question to be pinned', () => flow.fakeTelegram.listPinnedMessageIds().includes(question.message_id));
    const pid = flow.findServerPid();
    assert.ok(pid !== null, 'the bot\'s own server runs');
    flow.killServer(pid);
    flow.fake.dropForms();

    await waitForNote(ask, question, enDict['agent.question_unanswered_note']);
    assert.equal(flow.fakeTelegram.getMessage(question.message_id)?.reply_markup, undefined, 'its buttons are gone');
    await flow.waitFor('the pin to be released', () => !flow.fakeTelegram.listPinnedMessageIds().includes(question.message_id));
    await flow.waitFor('the record to be gone', () => readPersistedState(flow.getLayout()).pendingQuestions?.[askKey] === undefined);
    assert.equal(await ask.tapAndAwaitAnswer(question, 'qa_0_0'), enDict['cb.no_pending_question']);
  });
});
