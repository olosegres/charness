/**
 * @description The agent's built-in question, a tool server's requests and the web search consent on OpenCode 2 at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`): the built
 * charness, the fake Bot API and the fake OpenCode 2, whose server the bot starts itself and can lose. One flow, in order:
 *
 *   boot → two topics, each with a conversation
 *   → a question of two parts: it stands in the topic, its form is cancelled at once with the bot's «go on» text; the parts are answered
 *     one after the other by buttons and arrive as ONE prompt
 *   → a talker answers by a button, a stranger's tap is refused
 *   → an ordinary message while a question is open: it is run once, nothing is interrupted, the question stays open
 *   → the bot restarts with a question open: still answerable
 *   → a tool server asks for input: asked in the topic, answered by a talker's button and a typed number; still answerable
 *     after a bot restart; one the bot cannot show is cancelled with one line; one nobody answers is cancelled after the wait
 *   → two tool servers and the agent ask at once: one request at a time is on screen, a typed number goes to that one, the agent's
 *     question stands beside them and waits for no turn
 *   → the web search consent: only an admin's tap chooses; a message within the minute rejects it; after the minute the
 *     buttons still choose, for the whole server
 *   → a message instead of an answer to a request with another behind it: both are closed, told once, and the agent's
 *     question stays open; one written before the request was shown closes nothing; an answer leaves the web search question alone
 *   → a voice note instead of an answer to the web search question: closed, the words follow, the agent's question stays open
 *   → a request whose message is deleted, by `/clear_messages` or by hand, is posted again and takes no words meanwhile
 *   → the agent's question deleted by `/clear_messages` is posted again and can be answered there
 *   → the bot restarts and the conversation does not come back: its request is ended
 *   → the server restarts with a question open: it stays open, and its answer reaches the conversation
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
import { assertGoOnText, assertShownAsOpen, type ShownQuestion } from './e2e/setAsideFlowKit';
import type { SetAsideQuestionRecord } from '../types';

const askThreadId = 201;
const asideThreadId = 202;
const askFolder = 'ocv2-ask';
const asideFolder = 'ocv2-aside';
/** How long a tool server's request waits in the second topic, in ms (production: 10 min or more). */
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

const shownColor: ShownQuestion = { header: 'Color', question: 'Which color?', labels: ['red', 'blue'] };
const shownSizes: ShownQuestion = { header: 'Sizes', question: 'Which sizes?', labels: ['small', 'large'] };
const answerHeader = '[Answer to your question asked ';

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
    message.message_id > after && message.text.includes(words) && topic.getKeyboardData(message).flat().some((data) => data.startsWith('qs_')));
}

async function waitForFormEnd(formId: string) {
  await flow.waitFor(`the end of the form ${formId}`, () => flow.fake.formEnds.has(formId));
  return flow.fake.formEnds.get(formId);
}

const listOpenQuestions = (): SetAsideQuestionRecord[] => readPersistedState(flow.getLayout()).setAsideQuestions?.[askKey] ?? [];

/** The record of the open question that `message` shows. */
async function waitForOpenQuestion(message: FakeTelegramMessage): Promise<SetAsideQuestionRecord> {
  const find = () => listOpenQuestions().find((record) => record.messageId === message.message_id);
  await flow.waitFor('the open question to be saved with its message', () => find() !== undefined);
  const record = find();
  assert.ok(record);
  return record;
}

const isPinned = (message: FakeTelegramMessage): boolean => flow.fakeTelegram.listPinnedMessageIds().includes(message.message_id);

interface OpenQuestion {
  question: FakeTelegramMessage;
  record: SetAsideQuestionRecord;
}

/** The agent of the asking topic asks: the question stands in the topic, pinned, and its form is cancelled at once with the «go on» text. */
async function askAndGoOn(fields: Array<Record<string, unknown>> = [colorField]): Promise<OpenQuestion> {
  const after = ask.listMessages().at(-1)?.message_id;
  const formId = askQuestion(askSessionId, askFolder, fields);
  const question = await waitForQuestion(ask, 'Which color?', after);
  const end = await waitForFormEnd(formId);
  assertGoOnText(end?.cancelMessage, question.message_id);
  const record = await waitForOpenQuestion(question);
  await flow.waitFor('the question to be pinned', () => isPinned(question));
  return { question, record };
}

const listAnswers = () => flow.listPrompts().filter((prompt) => prompt.text.includes(answerHeader));

/** The answer that ends a question: ONE prompt into the asking conversation, which the running turn takes in; the pin and the record go. */
async function waitForAnswer({ question, record }: OpenQuestion, answersBefore: number): Promise<string> {
  await flow.waitFor('the answer to reach the server', () => listAnswers().length > answersBefore);
  const answer = listAnswers()[answersBefore];
  assert.equal(answer.sessionId, askSessionId);
  flow.deliver(askSessionId, answerHeader);
  await flow.waitFor('the pin to be released', () => !isPinned(question));
  await flow.waitFor('the record to be gone', () => !listOpenQuestions().some((open) => open.id === record.id));
  assert.equal(listAnswers().length, answersBefore + 1, 'one answer');
  return answer.text;
}

/** The operator taps «red» or «blue» under a question of one part. */
async function answerByTap(open: OpenQuestion, optionIndex: 0 | 1): Promise<void> {
  const label = shownColor.labels[optionIndex];
  const answersBefore = listAnswers().length;
  assert.equal(await ask.tapAndAwaitAnswer(open.question, `qs_${open.record.id}_${optionIndex}`), label);
  const text = await waitForAnswer(open, answersBefore);
  assert.ok(text.includes(`Question: Which color?\nAnswer: ${label}\n`), text);
  await waitForNote(ask, open.question, getAnswerNote(label));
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

  it('boots with two conversations', async () => {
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

  it('a question of two parts: its form is cancelled at once, the parts are answered one after the other, and both answers arrive as one prompt', async () => {
    flow.say(askSessionId, 'msg_a1', 'I need two decisions.');
    const { question: first, record } = await askAndGoOn([colorField, sizeField]);
    assertShownAsOpen(flow.fakeTelegram, ask, first, record, shownColor);
    assert.ok(ask.listMessages().some((message) => message.message_id < first.message_id && message.text.includes('I need two decisions.')), 'the words said before it stand above it');

    const answersBefore = listAnswers().length;
    assert.equal(await ask.tapAndAwaitAnswer(first, `qs_${record.id}_1`), 'blue');
    await waitForNote(ask, first, getAnswerNote('blue'));
    const second = await waitForQuestion(ask, 'Which sizes?', first.message_id);
    await flow.waitFor('the second part to be pinned', () => isPinned(second));
    assertShownAsOpen(flow.fakeTelegram, ask, second, record, shownSizes, 1);
    assert.equal(listAnswers().length, answersBefore, 'nothing is sent before every part has its answer');
    await waitForOpenQuestion(second);
    assert.equal(await ask.tapAndAwaitAnswer(second, `qs_${record.id}_1_1`), 'large');
    const text = await waitForAnswer({ question: second, record }, answersBefore);
    assert.ok(text.includes('Question: Which color?\nAnswer: blue\n\nQuestion: Which sizes?\nAnswer: large\n'), text);
    await waitForNote(ask, second, getAnswerNote('large'));
  });

  it('a talker answers by a button, a stranger\'s tap is refused', async () => {
    const open = await askAndGoOn();
    const data = `qs_${open.record.id}_0`;
    const answersBefore = listAnswers().length;
    await ask.tapAndAwaitAnswer(open.question, data, stranger);
    assert.deepEqual(await waitForOpenQuestion(open.question), open.record, 'the stranger answered nothing');
    await ask.tapAndAwaitAnswer(open.question, data, talker);
    const text = await waitForAnswer(open, answersBefore);
    assert.match(text, /\nAnswer: red.*Tess Talker/, 'who chose it travels with the answer');
    await finishTurn(askSessionId, 'The fence is red.');
  });

  it('an ordinary message while a question is open is run once: nothing is interrupted, and the question stays open', async () => {
    await flow.beginTurn(askThreadId, 'ASK-2 paint the gate');
    const open = await askAndGoOn();
    const interruptsBefore = flow.countInterrupts(askSessionId);

    await flow.sendPrompt(askThreadId, 'ASK-3 leave the gate, mow the lawn');
    flow.deliver(askSessionId, 'ASK-3');
    await finishTurn(askSessionId, 'The lawn is mown.');
    await ask.waitForMessage('the answer', (message) => message.text.includes('The lawn is mown.'));
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore);
    assert.equal(flow.listPrompts().filter((prompt) => prompt.text.includes('ASK-3')).length, 1, 'sent once');
    assertShownAsOpen(flow.fakeTelegram, ask, open.question, open.record, shownColor);
    // The turn is over: the answer starts one.
    await answerByTap(open, 0);
    await finishTurn(askSessionId, 'The gate is red.');
  });

  it('the bot restarts with a question open: it is still answerable, in the same message', async () => {
    await flow.beginTurn(askThreadId, 'ASK-4 paint the shed');
    const open = await askAndGoOn();
    const formReads = () => flow.fake.requests.filter((request) => request.method === 'GET' && request.path === '/api/form').length;
    const readsBefore = formReads();
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await flow.waitFor('the new bot to read the forms', () => formReads() > readsBefore && flow.fake.countStreams() > 0);

    assertShownAsOpen(flow.fakeTelegram, ask, open.question, open.record, shownColor);
    await answerByTap(open, 0);
    assert.equal(ask.listMessages().filter((message) => message.message_id > open.question.message_id && message.text.includes('Which color?')).length, 0, 'not posted again');
    await finishTurn(askSessionId, 'The shed is red.');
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

  it('two tool servers and the agent ask at once: one request at a time is shown, the question beside it, and each answer reaches its own', async () => {
    const after = ask.listMessages().at(-1)?.message_id ?? 0;
    const listRequests = () => ask.listMessages().filter((message) => message.message_id > after && ask.getKeyboardData(message).flat().some((data) => data.startsWith('tf_')));
    const firstForm = askToolServer(askFolder, [ticketFields[1]]);
    const first = await waitForRequest(ask, 'Count', after);
    const open = await askAndGoOn();
    const secondForm = askToolServer(askFolder, [ticketFields[0]]);
    await flow.waitFor('the second request to stand in line', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.length === 2);
    assert.deepEqual(listRequests().map((message) => message.message_id), [first.message_id], 'only the first request is on screen');

    flow.fakeTelegram.pushOperatorMessage(askThreadId, '2');
    assert.deepEqual(await waitForFormEnd(firstForm), { answer: { count: 2 } });
    const last = await waitForRequest(ask, 'Project', first.message_id);
    assertShownAsOpen(flow.fakeTelegram, ask, open.question, open.record, shownColor);
    await answerByTap(open, 0);
    assert.equal(flow.fake.formEnds.has(secondForm), false, 'neither was its answer');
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
    asideSessionId = await flow.beginTurn(asideThreadId, 'ASIDE-2 file it too');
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

  it('a message instead of an answer to a request with another behind it: both are closed, told once, and the agent\'s question stays open', async () => {
    await flow.beginTurn(askThreadId, 'ASK-10 file the report');
    const after = ask.listMessages().at(-1)?.message_id ?? 0;
    const interruptsBefore = flow.countInterrupts(askSessionId);
    const open = await askAndGoOn();
    // Fields of buttons alone: words are no answer to them.
    const request = askToolServer(askFolder, [ticketFields[0]]);
    await waitForRequest(ask, 'Project', after);
    const behind = askToolServer(askFolder, [ticketFields[0]]);
    await flow.waitFor('both to stand in line', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.length === 2);

    await flow.sendPrompt(askThreadId, 'ASK-11 leave the report');
    for (const formId of [request, behind]) assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: null });
    flow.deliver(askSessionId, 'ASK-11');
    await finishTurn(askSessionId, 'The report is left.');
    await ask.waitForMessage('the answer', (message) => message.text.includes('The report is left.'));

    const said = ask.listMessages().filter((message) => message.message_id > after).map((message) => message.text);
    assert.equal(said.filter((text) => text === enDict['toolRequest.dropped']).length, 1);
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore, 'the tool call that asked just ends; the turn goes on with the message');
    assertShownAsOpen(flow.fakeTelegram, ask, open.question, open.record, shownColor);
    await answerByTap(open, 1);
    await finishTurn(askSessionId, 'Blue it is.');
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
    const laterRequest = askToolServer(askFolder, [ticketFields[0]]);
    await flow.waitFor('both to stand in line', () => readPersistedState(flow.getLayout()).toolRequests?.[askKey]?.length === 2);
    release();
    await flow.waitFor('the message to reach the agent', () => flow.listPrompts().some((prompt) => prompt.text.includes('ASK-13')));
    const checkIsOpen = (...formIds: string[]) => assert.deepEqual(formIds.filter((formId) => flow.fake.formEnds.has(formId)), []);
    checkIsOpen(consent, request, laterRequest);
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore);

    flow.fakeTelegram.pushOperatorMessage(askThreadId, '3');
    assert.deepEqual(await waitForFormEnd(request), { answer: { count: 3 } });
    const last = await waitForRequest(ask, 'Project', after);
    checkIsOpen(consent, laterRequest);
    await ask.tapAndAwaitAnswer(last, getButtonData(last, enDict['toolRequest.cancelButton']));
    await ask.tapAndAwaitAnswer(consentQuestion, getButtonData(consentQuestion, 'Allow search'));
    assert.deepEqual(await waitForFormEnd(consent), { answer: { choice: 'allow' } });
    assert.equal(flow.countInterrupts(askSessionId), interruptsBefore, 'nothing was interrupted');
    flow.deliver(askSessionId, 'ASK-13');
    await finishTurn(askSessionId, 'Filed and found.');
  });

  it('a voice note instead of an answer to the web search question closes it, its words follow, and the agent\'s question stays open', async () => {
    await flow.beginTurn(askThreadId, 'ASK-16 look up the paint');
    const after = ask.listMessages().at(-1)?.message_id;
    const interruptsBefore = flow.countInterrupts(askSessionId);
    const consent = askConsent();
    const consentQuestion = await waitForRequest(ask, 'Allow web search?', after, 'wsc_');
    const open = await askAndGoOn();

    flow.fakeTelegram.pushOperatorVoice(askThreadId, voiceFileId, 2);
    assert.deepEqual(await waitForFormEnd(consent), { cancelMessage: null });
    await ask.waitForMessageText('the closed question', consentQuestion, (text) => text.endsWith(enDict['toolRequest.dropped']));
    await flow.waitFor('the turn to be interrupted', () => flow.countInterrupts(askSessionId) > interruptsBefore);
    await flow.endTurn(askSessionId, 'interrupted');
    await flow.waitFor('the words to reach the agent', () => flow.listPrompts().some((prompt) => prompt.text.includes('ASK-17')));
    flow.deliver(askSessionId, 'ASK-17');
    assertShownAsOpen(flow.fakeTelegram, ask, open.question, open.record, shownColor);
    await answerByTap(open, 0);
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

  it('the agent\'s question deleted by /clear_messages is posted again, and a tap answers the one on screen', async () => {
    await flow.beginTurn(askThreadId, 'ASK-18 paint the stairs');
    const { question: first, record } = await askAndGoOn();

    flow.fakeTelegram.pushOperatorMessage(askThreadId, '/clear_messages');
    const second = await waitForQuestion(ask, 'Which color?', first.message_id);
    assert.equal(flow.fakeTelegram.getMessage(first.message_id)?.isDeleted, true, 'precondition: the clean-up deleted the question');
    await flow.waitFor('the question on screen to be pinned', () => isPinned(second));
    const reposted = await waitForOpenQuestion(second);
    assert.equal(reposted.id, record.id, 'the same open question');
    assertShownAsOpen(flow.fakeTelegram, ask, second, reposted, shownColor);

    await answerByTap({ question: second, record: reposted }, 1);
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

  it('the server restarts with a question open: it stays open, and its answer reaches the conversation', async () => {
    await flow.beginTurn(askThreadId, 'ASK-9 paint the bench');
    const open = await askAndGoOn();
    const pid = flow.findServerPid();
    assert.ok(pid !== null, 'the bot\'s own server runs');
    flow.killServer(pid);
    flow.fake.dropForms();
    await flow.waitFor('the bot to start its server again', () => ![null, pid].includes(flow.findServerPid()));

    assertShownAsOpen(flow.fakeTelegram, ask, open.question, open.record, shownColor);
    await answerByTap(open, 0);
  });
});
