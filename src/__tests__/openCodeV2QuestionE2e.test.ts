/**
 * @description The agent's built-in question, a tool server's requests and the web search consent on OpenCode 2 at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`): the built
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
 *   → a tool server asks for input: asked in the topic, answered by a talker's button and a typed number; still answerable
 *     after a bot restart; one the bot cannot show is cancelled with one line; one nobody answers is cancelled after the wait
 *   → two tool servers and the agent ask at once: one at a time is on screen, a typed number goes to that one
 *   → the web search consent: only an admin's tap chooses; a message within the minute rejects it; after the minute the
 *     buttons still choose, for the whole server
 *   → a message instead of an answer to a request with a question behind it: both are closed, told once, one interrupt; one
 *     written before the request was shown closes nothing; an answer leaves the web search question alone
 *   → a voice note instead of an answer to the web search question, and a tap on the agent's question while that is being closed: the
 *     answer counts, the turn goes on, the words follow
 *   → a request whose message is deleted, by `/clear_messages` or by hand, is posted again and takes no words meanwhile
 *   → the agent's question deleted by `/clear_messages` is posted again, and a digit answers the one on screen
 *   → the bot restarts and the conversation does not come back: its request is ended
 *   → the server restarts with a question open: the question is closed as not answered
 *
 * What the unit tests cover instead: the forms' reading and routing, a lost event, a cancel by another client
 * (`openCodeV2Questions.test.ts`, `toolRequestsCommand.test.ts`, `webSearchConsentCommand.test.ts`). The same calls on the real
 * binary: `openCodeV2Harness/openCodeV2QuestionLive.test.ts`, `openCodeV2RequestLive.test.ts`.
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { enDict } from '../i18n/en';
import { writeInstanceSettingsFile } from './e2e/isolatedCharness';
import { readPersistedState, restartCharnessWithState } from './e2e/fallbackFlowKit';
import { flowGroup, flowOperator, OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import { FakeSpeechEngine } from './telegramE2e/fakeSpeechEngine';
import type { FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';

const askThreadId = 201;
const asideThreadId = 202;
const askFolder = 'ocv2-ask';
const asideFolder = 'ocv2-aside';
/** How long a question waits in the topic that sets questions aside, in ms (production: 10 min or more). */
const questionWaitMs = 4000;
const voiceFileId = 'voice-1';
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
let speechEngine: FakeSpeechEngine;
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

const ticketFields = [
  { key: 'project', title: 'Project', type: 'string', required: true, custom: false, options: [{ value: 'alpha', label: 'Alpha' }, { value: 'beta', label: 'Beta' }] },
  { key: 'count', title: 'Count', type: 'integer', required: true, minimum: 1, maximum: 10 },
];

/** A tool server of the folder asks: a form of the session `global`. */
function askToolServer(folder: string, fields: Array<Record<string, unknown>>): string {
  return flow.fake.askForm(
    { sessionID: 'global', title: 'tracker is requesting input', metadata: { kind: 'mcp-elicitation', server: 'tracker', message: 'File a ticket?' }, fields },
    path.join(flow.getLayout().workRoot, folder),
  );
}

/** The server's web search consent, of the asking topic's conversation. */
function askConsent(): string {
  const options = [{ value: 'allow', label: 'Allow search' }, { value: 'choose', label: 'Choose another provider' }, { value: 'disable', label: 'Disable web search' }];
  return flow.fake.askForm(
    { sessionID: askSessionId, title: 'Web Search', metadata: { kind: 'websearch.provider' }, fields: [{ key: 'choice', type: 'string', required: true, custom: false, description: 'Allow web search?', options }] },
    path.join(flow.getLayout().workRoot, askFolder),
  );
}

async function waitForRequest(topic: TopicDriver, words: string, after = 0, prefix = 'tf_'): Promise<FakeTelegramMessage> {
  return topic.waitForMessage(`the request «${words}»`, (message) =>
    message.message_id > after && message.text.includes(words) && topic.getKeyboardData(message).flat().some((data) => data.startsWith(prefix)));
}

/**
 * The agent's question behind the request on screen, and one more request behind it: that one is saved, which tells that the question
 * was taken up.
 */
async function askQuestionBehind(): Promise<[question: string, laterRequest: string]> {
  const question = askQuestion(askSessionId, askFolder, [colorField]);
  const laterRequest = askToolServer(askFolder, [ticketFields[0]]);
  await flow.waitFor('both to stand in line', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.length === 2);
  return [question, laterRequest];
}

function getButtonData(message: FakeTelegramMessage, caption: string): string {
  const button = message.reply_markup?.inline_keyboard.flat().find((entry) => entry.text === caption);
  assert.ok(button && 'callback_data' in button, `the button «${caption}»`);
  return button.callback_data;
}

describe('The agent\'s question on OpenCode 2 end to end: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    writeInstanceSettingsFile(flow.getLayout(), { questionWait: 'untilAnswered' });
    speechEngine = new FakeSpeechEngine(() => ({ status: 200, text: 'ASK-17 and buy a brush' }));
    const speechUrl = await speechEngine.start();
    fs.writeFileSync(path.join(path.dirname(flow.getLayout().envFile), 'stt.json'), JSON.stringify({ engines: [{ id: 'u1', kind: 'url', url: speechUrl }] }));
    flow.fakeTelegram.registerFile(voiceFileId, Buffer.alloc(2000, 7));
    ask = flow.createDriver(askThreadId);
    aside = flow.createDriver(asideThreadId);
  });

  after(async () => {
    await speechEngine?.stop();
    await flow.tearDown();
  });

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

  it('a tool server asks for input: asked in the topic field by field, answered by a talker\'s button and a typed number', async () => {
    await flow.beginTurn(askThreadId, 'ASK-5 file the ticket');
    const after = ask.listMessages().at(-1)?.message_id;
    const formId = askToolServer(askFolder, ticketFields);
    const first = await waitForRequest(ask, 'File a ticket?', after);
    await flow.waitFor('the request to be pinned', () => flow.fakeTelegram.listPinnedMessageIds().includes(first.message_id));
    await ask.tapAndAwaitAnswer(first, getButtonData(first, '2 Beta'), talker);
    // A required number has nothing to tap: it is typed.
    const second = await ask.waitForMessage('the number field', (message) => message.message_id > first.message_id && message.text.includes('Count'));
    const promptsBefore = flow.listPrompts().length;
    flow.fakeTelegram.pushOperatorMessage(askThreadId, '5');
    assert.deepEqual(await waitForFormEnd(formId), { answer: { project: 'beta', count: 5 } });
    const typedLine = enDict['toolRequest.typedAnswer'];
    await ask.waitForMessageText('the field to say it is answered', second, (text) => text.includes(typedLine));
    assert.ok(!second.text.includes('5'), `what was typed is not repeated: ${second.text}`);
    // The topic says which member chose, as with a question of the agent.
    await ask.waitForMessageText('who answered', first, (text) => text.includes('Tess Talker'));
    await flow.waitFor('the pins to be released', () => [first, second].every((message) => !flow.fakeTelegram.listPinnedMessageIds().includes(message.message_id)));
    assert.equal(flow.listPrompts().length, promptsBefore, 'the typed number is no prompt');
  });

  it('two tool servers and the agent ask at once: one thing at a time is shown, and each answer reaches its own', async () => {
    const after = ask.listMessages().at(-1)?.message_id ?? 0;
    const listAsked = () => ask.listMessages().filter((message) => message.message_id > after && ask.getKeyboardData(message).flat().some((data) => /^(tf|qa)_/.test(data)));
    const firstForm = askToolServer(askFolder, [ticketFields[1]]);
    const first = await waitForRequest(ask, 'Count', after);
    const question = askQuestion(askSessionId, askFolder, [colorField]);
    const secondForm = askToolServer(askFolder, [ticketFields[0]]);
    await flow.waitFor('the second request to stand in line', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.length === 2);
    assert.deepEqual(listAsked().map((message) => message.message_id), [first.message_id], 'only the first is on screen');

    flow.fakeTelegram.pushOperatorMessage(askThreadId, '2');
    assert.deepEqual(await waitForFormEnd(firstForm), { answer: { count: 2 } });
    await waitForQuestion(ask, 'Which color?', first.message_id);
    assert.equal(listAsked().length, 1, 'the question alone');
    flow.fakeTelegram.pushOperatorMessage(askThreadId, '1');
    assert.deepEqual(await waitForFormEnd(question), { answer: { q0: 'red' } });
    const last = await waitForRequest(ask, 'Project', first.message_id);
    assert.equal(flow.fake.formEnds.has(secondForm), false, 'neither number was its answer');
    await ask.tapAndAwaitAnswer(last, getButtonData(last, enDict['toolRequest.cancelButton']));
    assert.deepEqual(await waitForFormEnd(secondForm), { cancelMessage: null });
  });

  it('a text typed with a start command while a text field is open goes to the agent, never to the tool server', async () => {
    const after = ask.listMessages().at(-1)?.message_id;
    const formId = askToolServer(askFolder, [{ key: 'summary', title: 'Summary', type: 'string', required: true }]);
    await waitForRequest(ask, 'Summary', after);
    await flow.sendPrompt(askThreadId, '/opencode ASK-5b fix the login', 'ASK-5b fix the login');
    assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: null });
    await ask.waitForMessage('the line of the cancelled request', (message) => message.message_id > (after ?? 0) && message.text === enDict['toolRequest.dropped']);
  });

  it('the bot restarts with a request open: the same message still answers it', async () => {
    const after = ask.listMessages().at(-1)?.message_id;
    const formId = askToolServer(askFolder, [ticketFields[0]]);
    const question = await waitForRequest(ask, 'File a ticket?', after);
    await flow.waitFor('the request to be saved with its message', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.[0]?.messageId === question.message_id);
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await flow.waitFor('the event stream', () => flow.fake.countStreams() > 0);
    await ask.tapAndAwaitAnswer(question, getButtonData(question, '1 Alpha'));
    assert.deepEqual(await waitForFormEnd(formId), { answer: { project: 'alpha' } });
    assert.equal(ask.listMessages().filter((message) => message.message_id > question.message_id && message.text.includes('File a ticket?')).length, 0, 'not posted again');
  });

  it('a form the bot cannot show is cancelled with one line, and the turn goes on', async () => {
    const interruptsBefore = flow.countInterrupts(askSessionId);
    const options = Array.from({ length: 31 }, (_, index) => ({ value: `item-${index}`, label: `item-${index}` }));
    const formId = askToolServer(askFolder, [{ key: 'pick', type: 'string', options }]);
    const end = await waitForFormEnd(formId);
    assert.ok(end?.cancelMessage?.startsWith('[Charness] '));
    const line = enDict['openCodeServer.formNotShownNotice'].replace('{server}', '<code>tracker</code>');
    await ask.waitForMessage('the line', (message) => message.text === line);
    await finishTurn(askSessionId, 'Filed without a pick.');
    await ask.waitForMessage('the answer', (message) => message.text.includes('Filed without a pick.'));
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore);
    assert.equal(ask.listMessages().filter((message) => message.text === line).length, 1);
  });

  it('a request nobody answers is cancelled after the topic\'s wait', async () => {
    await flow.beginTurn(asideThreadId, 'ASIDE-2 file it too');
    const after = aside.listMessages().at(-1)?.message_id;
    const formId = askToolServer(asideFolder, ticketFields);
    const question = await waitForRequest(aside, 'File a ticket?', after);
    assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: null });
    const line = enDict['toolRequest.timedOut'].replace('{wait}', enDict['questionWait.tenMinutes']);
    await aside.waitForMessageText('how the request ended', question, (text) => text.endsWith(line));
    await finishTurn(asideSessionId, 'Left the ticket.');
  });

  it('the web search consent: a talker\'s tap is refused, an admin\'s answers the waiting search', async () => {
    await flow.beginTurn(askThreadId, 'ASK-6 look it up');
    const after = ask.listMessages().at(-1)?.message_id;
    const formId = askConsent();
    const question = await waitForRequest(ask, 'Allow web search?', after, 'wsc_');
    assert.equal(await ask.tapAndAwaitAnswer(question, getButtonData(question, 'Allow search'), talker), enDict['access.adminOnlyButtonToast']);
    assert.equal(flow.fake.formEnds.has(formId), false, 'the talker chose nothing');
    await ask.tapAndAwaitAnswer(question, getButtonData(question, 'Allow search'));
    assert.deepEqual(await waitForFormEnd(formId), { answer: { choice: 'allow' } });
    await ask.waitForMessageText('the choice under the question', question, (text) => text.endsWith(enDict['webSearchConsent.saved'].replace('{label}', 'Allow search')));
    await finishTurn(askSessionId, 'Found it.');
  });

  it('a message within the minute rejects the consent; after the minute the buttons still choose, for the whole server', async () => {
    await flow.beginTurn(askThreadId, 'ASK-7 look again');
    let after = ask.listMessages().at(-1)?.message_id;
    const rejected = askConsent();
    const first = await waitForRequest(ask, 'Allow web search?', after, 'wsc_');
    const interruptsBefore = flow.countInterrupts(askSessionId);
    await flow.sendPrompt(askThreadId, 'ASK-8 never mind, read the file');
    assert.deepEqual(await waitForFormEnd(rejected), { cancelMessage: null });
    await ask.waitForMessageText('the closed question', first, (text) => text.endsWith(enDict['toolRequest.dropped']));
    await flow.waitFor('the turn to be interrupted', () => flow.countInterrupts(askSessionId) > interruptsBefore);
    await flow.endTurn(askSessionId, 'interrupted');
    flow.deliver(askSessionId, 'ASK-8');

    after = ask.listMessages().at(-1)?.message_id;
    const expired = askConsent();
    const second = await waitForRequest(ask, 'Allow web search?', after, 'wsc_');
    // The server's own minute: it closes the search's form, and the question stays up.
    flow.fake.settleForm(expired, { cancelMessage: null });
    await finishTurn(askSessionId, 'Could not search.');
    const chosen = () => flow.fake.plugin.calls.filter((call) => call.method === 'setWebSearchDefault');
    assert.equal(chosen().length, 0);
    await ask.tapAndAwaitAnswer(second, getButtonData(second, 'Allow search'));
    await flow.waitFor('the choice to reach the plugin', () => chosen().length === 1);
    assert.deepEqual(chosen()[0].input, { selection: 'random' });
    await ask.waitForMessageText('the choice under the question', second, (text) => text.endsWith(enDict['webSearchConsent.saved'].replace('{label}', 'Allow search')));
  });

  it('a message instead of an answer to a request with a question behind it: both are closed, told once, interrupted once', async () => {
    await flow.beginTurn(askThreadId, 'ASK-10 file the report');
    const after = ask.listMessages().at(-1)?.message_id ?? 0;
    const interruptsBefore = flow.countInterrupts(askSessionId);
    // A field of buttons alone: words are no answer to it.
    const request = askToolServer(askFolder, [ticketFields[0]]);
    await waitForRequest(ask, 'Project', after);
    const behind = await askQuestionBehind();

    await flow.sendPrompt(askThreadId, 'ASK-11 leave the report');
    for (const formId of [request, ...behind]) assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: null });
    await flow.waitFor('the turn to be interrupted', () => flow.countInterrupts(askSessionId) > interruptsBefore);
    await flow.endTurn(askSessionId, 'interrupted');
    flow.deliver(askSessionId, 'ASK-11');
    await finishTurn(askSessionId, 'The report is left.');
    await ask.waitForMessage('the answer', (message) => message.text.includes('The report is left.'));

    const said = ask.listMessages().filter((message) => message.message_id > after).map((message) => message.text);
    assert.equal(said.filter((text) => text === enDict['toolRequest.dropped']).length, 1);
    assert.equal(said.filter((text) => text === enDict['agent.question_cancelled_for_prompt']).length, 0, 'not told a second time');
    assert.ok(!said.some((text) => text.includes('Which color?')), 'the question behind it is never shown');
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore + 1);
  });

  it('a message written before the request was shown closes nothing, and an answer leaves the web search question alone', async () => {
    await flow.beginTurn(askThreadId, 'ASK-12 file it and look it up');
    const after = ask.listMessages().at(-1)?.message_id;
    const interruptsBefore = flow.countInterrupts(askSessionId);
    const consent = askConsent();
    const consentQuestion = await waitForRequest(ask, 'Allow web search?', after, 'wsc_');
    // Written after the web search question and before the request, it arrives when both are on screen.
    const release = flow.fakeTelegram.holdUpdates();
    flow.fakeTelegram.pushOperatorMessage(askThreadId, 'ASK-13 and mind the title');
    const request = askToolServer(askFolder, [ticketFields[1]]);
    await waitForRequest(ask, 'Count', after);
    const [question, laterRequest] = await askQuestionBehind();
    release();
    await flow.waitFor('the message to reach the agent', () => flow.listPrompts().some((prompt) => prompt.text.includes('ASK-13')));
    const checkIsOpen = (...formIds: string[]) => assert.deepEqual(formIds.filter((formId) => flow.fake.formEnds.has(formId)), []);
    checkIsOpen(consent, request, question, laterRequest);
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore);

    flow.fakeTelegram.pushOperatorMessage(askThreadId, '3');
    assert.deepEqual(await waitForFormEnd(request), { answer: { count: 3 } });
    await waitForQuestion(ask, 'Which color?', after);
    checkIsOpen(consent, question);
    flow.fakeTelegram.pushOperatorMessage(askThreadId, '1');
    assert.deepEqual(await waitForFormEnd(question), { answer: { q0: 'red' } });
    const last = await waitForRequest(ask, 'Project', after);
    checkIsOpen(consent, laterRequest);
    await ask.tapAndAwaitAnswer(last, getButtonData(last, enDict['toolRequest.cancelButton']));
    await ask.tapAndAwaitAnswer(consentQuestion, getButtonData(consentQuestion, 'Allow search'));
    assert.deepEqual(await waitForFormEnd(consent), { answer: { choice: 'allow' } });
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore, 'nothing was interrupted');
    flow.deliver(askSessionId, 'ASK-13');
    await finishTurn(askSessionId, 'Filed and found.');
  });

  it('a question answered by a tap while a voice note closes the web search question keeps its answer, and its turn goes on', async () => {
    await flow.beginTurn(askThreadId, 'ASK-16 look up the paint');
    const after = ask.listMessages().at(-1)?.message_id;
    const interruptsBefore = flow.countInterrupts(askSessionId);
    const consent = askConsent();
    const consentQuestion = await waitForRequest(ask, 'Allow web search?', after, 'wsc_');
    const formId = askQuestion(askSessionId, askFolder, [colorField]);
    const question = await waitForQuestion(ask, 'Which color?', after);
    let release = () => {};
    const isTapped = new Promise<void>((resolve) => { release = resolve; });
    const countConsentEdits = () => flow.fakeTelegram.calls.filter((call) => call.method === 'editMessageText' && call.payload.message_id === consentQuestion.message_id).length;
    const editsBefore = countConsentEdits();
    flow.fakeTelegram.holdNextResponse('editMessageText', isTapped, (payload) => payload.message_id === consentQuestion.message_id);

    flow.fakeTelegram.pushOperatorVoice(askThreadId, voiceFileId, 2);
    await flow.waitFor('the voice note to close the web search question', () => countConsentEdits() > editsBefore);
    flow.fakeTelegram.pushCallback(question.message_id, 'qa_0_0');
    // Its answer waits behind the held edit. A later tap in the other topic, refused at once, tells that the bot has taken it up.
    const asideMessage = aside.listMessages().at(-1);
    assert.ok(asideMessage);
    await aside.tapAndAwaitAnswer(asideMessage, 'qa_0_0', stranger);
    release();
    assert.deepEqual(await waitForFormEnd(consent), { cancelMessage: null });
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'red' } });
    await flow.waitFor('the words to reach the agent', () => flow.listPrompts().some((prompt) => prompt.text.includes('ASK-17')));
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore, 'the turn that got its answer goes on');
    flow.deliver(askSessionId, 'ASK-17');
    await finishTurn(askSessionId, 'Red paint and a brush.');
  });

  it('a request whose message is deleted is posted again, and no words reach the tool server meanwhile', async () => {
    await flow.beginTurn(askThreadId, 'ASK-14 file the summary');
    const formId = askToolServer(askFolder, [{ key: 'summary', title: 'Summary', type: 'string', required: true }]);
    const first = await waitForRequest(ask, 'Summary', ask.listMessages().at(-1)?.message_id);
    await flow.waitFor('the request to be saved with its message', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.[0]?.messageId === first.message_id);
    flow.fakeTelegram.pushOperatorMessage(askThreadId, '/clear_messages');
    const second = await waitForRequest(ask, 'Summary', first.message_id);
    assert.equal(flow.fakeTelegram.getMessage(first.message_id)?.isDeleted, true);
    await flow.waitFor('the request to be saved with its new message', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.[0]?.messageId === second.message_id);

    flow.fakeTelegram.deleteMessageAsOperator(second.message_id);
    await flow.sendPrompt(askThreadId, 'ASK-15 now fix the login');
    assert.equal(flow.fake.formEnds.has(formId), false, 'the words are the agent\'s');
    const third = await waitForRequest(ask, 'Summary', second.message_id);
    await flow.waitFor('the request to be saved with its last message', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.[0]?.messageId === third.message_id);
    flow.fakeTelegram.pushOperatorMessage(askThreadId, 'Login broken');
    assert.deepEqual(await waitForFormEnd(formId), { answer: { summary: 'Login broken' } });
    flow.deliver(askSessionId, 'ASK-15');
    await finishTurn(askSessionId, 'The login is fixed.');
  });

  it('the agent\'s question deleted by /clear_messages is posted again, and a digit answers the one on screen', async () => {
    await flow.beginTurn(askThreadId, 'ASK-18 paint the stairs');
    const formId = askQuestion(askSessionId, askFolder, [colorField]);
    const first = await waitForQuestion(ask, 'Which color?', ask.listMessages().at(-1)?.message_id);
    await flow.waitFor('the question to be saved with its message', () => readPersistedState(flow.getLayout()).pendingQuestions?.[askKey]?.messageId === first.message_id);

    flow.fakeTelegram.pushOperatorMessage(askThreadId, '/clear_messages');
    const second = await waitForQuestion(ask, 'Which color?', first.message_id);
    assert.equal(flow.fakeTelegram.getMessage(first.message_id)?.isDeleted, true, 'precondition: the clean-up deleted the question');
    await flow.waitFor('the question on screen to be pinned', () => flow.fakeTelegram.listPinnedMessageIds().includes(second.message_id));

    flow.fakeTelegram.pushOperatorMessage(askThreadId, '2');
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'blue' } });
    await waitForNote(ask, second, getAnswerNote('blue'));
    await finishTurn(askSessionId, 'The stairs are blue.');
  });

  it('the bot restarts and the conversation does not come back: its request is cancelled, and its message says so', async () => {
    await flow.beginTurn(asideThreadId, 'ASIDE-3 file the leak');
    const formId = askToolServer(asideFolder, [ticketFields[0]]);
    const request = await waitForRequest(aside, 'Project', aside.listMessages().at(-1)?.message_id);
    await flow.waitFor('the request to be saved with its message', () => readPersistedState(flow.getLayout()).toolRequests?.[asideKey]?.[0]?.messageId === request.message_id);
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (state) => {
      const agent = state.agents?.[asideKey];
      assert.equal(agent?.opencodeSessionId, asideSessionId);
      // A conversation the server does not know.
      agent.opencodeSessionId = 'ses_gone';
    }));
    assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: null });
    await aside.waitForMessageText('that the request is over', request, (text) => text.endsWith(enDict['toolRequest.closed']));
    assert.equal(flow.fakeTelegram.getMessage(request.message_id)?.reply_markup, undefined, 'its buttons are gone');
    await flow.waitFor('the record to be gone', () => readPersistedState(flow.getLayout()).toolRequests?.[asideKey] === undefined);
    await flow.waitFor('the event stream', () => flow.fake.countStreams() > 0);
  });

  it('the server restarts with a question open: the question is closed as not answered', async () => {
    await flow.beginTurn(askThreadId, 'ASK-9 paint the bench');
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
