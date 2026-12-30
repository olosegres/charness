/**
 * @description A question the OpenCode agent asks stays in the topic however it ends, at PROCESS level: the BUILT charness
 * started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API
 * (`telegramE2e/fakeTelegram.ts`) and the fake OpenCode server (`openCodeE2e/fakeOpenCodeServer.ts`), which can put a
 * question to the user whenever a flow says (the fake Claude agent cannot ask without a person's message). Five flows:
 *
 *   the agent asks → the question stands in the topic with buttons and a pin, and the server gets at once a REPLY whose custom answer is
 *     the bot's «nobody has answered yet, go on» text and never a reject (a reject ends OpenCode's agent loop); a later tap on its
 *     button sends the answer to the server as a prompt and closes the message with the answer;
 *   a prompt the server refuses while a question is open → the topic gets the error line, and the question stays open;
 *   the question tool's own «🔧 question…» status that waits behind unposted text while the question arrives → it is
 *     never posted: no status line lands under the question;
 *   the server refuses the reply that tells the agent to go on, every time → the bot hands the server's question to itself again, tells
 *     the agent again after each pause, and after the last try says so in the topic AND puts a note under the pinned message («the server did
 *     not confirm it — if the agent seems stuck, send it any message», its buttons and pin kept — a statement about the message, never about
 *     the agent now); the owner's message after the notice moves the agent on (the wedge abort) and the note is still true; a later tap on its
 *     button still answers it;
 *   an option whose description only repeats its label → the label is printed once, an option whose description says more keeps it,
 *     in the question as posted and as it stays after the answer.
 *
 * What the Claude flows cover instead: `questionSetAsideE2e.test.ts` (an update, the sixth question, several questions in one call, a reply
 * by words, a member's answer, a sleeping conversation, `/new`, requests).
 *
 * Nothing leaves the machine: the Bot API and the OpenCode server are on loopback. Everything the test starts is stopped
 * in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeOpenCodeServer, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
import { setAsideRetryLimit } from '../connectors/telegram/commands/questionSetAside';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getFreePort,
  IsolatedCharness,
  listTmuxSessions,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { readPersistedState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { assertGoOnText, assertShownAsOpen } from './e2e/setAsideFlowKit';
import { enDict } from '../i18n/en';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { keyToString } from '../sessionKey';
import type { SetAsideQuestionRecord } from '../types';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const questionTopic = { threadId: 181, folder: 'ask-opencode' };
const fakeOpenCodeVersion = '1.17.11';
const model = 'example/model-one';
const openCodeModels = [model] as const;
const replyTimeoutMs = 20 * 1000;
/** The status a refused prompt is answered with: a client error, which the adapter does not retry. */
const refusedPromptStatus = 400;
const errorLinePrefix = 'Error:';

const firstQuestion = { requestId: 'que_oc_1', header: 'Lexer', question: 'Which lexer should I write?', labels: ['hand-written', 'regex'] } as const;

/** The question of the flow whose options carry descriptions: the first only repeats its label, the second says more. */
const describedQuestion = {
  requestId: 'que_oc_3',
  header: 'Color',
  question: 'Which color do you prefer?',
  options: [{ label: 'Red', description: 'red.' }, { label: 'Blue', description: 'The cold one.' }],
} as const;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let topic: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

/** Lay out a fresh instance with its fake Bot API and fake OpenCode server; `extraEnv` is what the flow adds to the env file. */
async function setUpInstance(layoutPrefix: string, extraEnv: Record<string, string>): Promise<void> {
  if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
  layout = createIsolatedInstanceLayout(layoutPrefix, [questionTopic.folder], getFlowDeadlineMs());
  defaultTmuxSessionsBefore = listTmuxSessions([]);

  process.on('exit', removeInstanceSync);
  process.once('SIGINT', exitOnSignal);
  process.once('SIGTERM', exitOnSignal);

  fakeTelegram = new FakeTelegram({ botUser, operator, group });
  topic = new TopicDriver(fakeTelegram, getCharness, questionTopic.threadId, replyTimeoutMs);
  const apiRoot = await fakeTelegram.start();
  fakeOpenCode = new FakeOpenCodeServer({ version: fakeOpenCodeVersion, models: openCodeModels, defaultModel: model });
  const openCodeUrl = await fakeOpenCode.start(await getFreePort());
  writeFakeOpenCodeBinary(layout.binDir, { version: fakeOpenCodeVersion, models: openCodeModels });
  writeInstanceEnvFile(layout, {
    TELEGRAM_BOT_TOKEN: fakeBotToken,
    TELEGRAM_API_ROOT: apiRoot,
    ALLOWED_GROUP_ID: group.id.toString(),
    CHAT_MODE: 'group',
    DATA_DIR: layout.dataDir,
    WORK_ROOT: layout.workRoot,
    TMUX_TMPDIR: layout.tmuxTmpDir,
    CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
    OPENCODE_URL: openCodeUrl,
    SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
    ...getTelegramFlowTestTimingsEnv(),
    ...extraEnv,
  });
}

async function tearDownInstance(): Promise<void> {
  await charness?.stop();
  removeInstanceSync();
  await fakeTelegram?.stop();
  await fakeOpenCode?.stop();
  process.off('exit', removeInstanceSync);
  process.off('SIGINT', exitOnSignal);
  process.off('SIGTERM', exitOnSignal);
  assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  assert.deepEqual(fakeOpenCode.unhandled, [], 'the bot asked the fake OpenCode for nothing it does not model');
}

function getTopicSessionId(): string {
  const folderPath = path.join(getLayout().workRoot, questionTopic.folder);
  const session = [...fakeOpenCode.sessions.values()].find((candidate) => candidate.directory === folderPath);
  assert.ok(session, `a fake OpenCode session for ${folderPath}`);
  return session.id;
}

/** Bind the topic, start the OpenCode session, send a prompt and let the turn run: it has streamed some words. */
async function bootBindAndStartTurn(promptLabel: string): Promise<string> {
  charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
  await topic.sendAndAwaitReply(`/bind ${questionTopic.folder}`, `Bound to \`${questionTopic.folder}\``);
  await topic.sendAndAwaitReply('/opencode', 'ready in');
  fakeTelegram.pushOperatorMessage(questionTopic.threadId, `${promptLabel} write the compiler`);
  await getCharness().waitFor(`the prompt ${promptLabel} to reach the server`, replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(promptLabel)));
  const sessionId = getTopicSessionId();
  fakeOpenCode.emitSessionBusy(sessionId);
  fakeOpenCode.emitAssistantText(sessionId, `msg_${promptLabel}`, 'I need a decision.');
  await topic.waitForMessage('the words streamed so far', (message) => message.text.includes('I need a decision.'));
  return sessionId;
}

/** The agent puts {@link firstQuestion} to the user. */
function emitFirstQuestion(sessionId: string): void {
  fakeOpenCode.emitQuestionAsked(sessionId, firstQuestion.requestId, [{ question: firstQuestion.question, header: firstQuestion.header, options: firstQuestion.labels.map((label) => ({ label })) }]);
}

/** The message of the question `text`, with its option buttons. */
function waitForQuestion(text: string): Promise<FakeTelegramMessage> {
  return topic.waitForMessage(`the question «${text}»`, (message) => message.text.includes(text) && topic.getKeyboardData(message).flat().some((data) => data.startsWith('qs_')));
}

function listOpenQuestions(): SetAsideQuestionRecord[] {
  return readPersistedState(getLayout()).setAsideQuestions?.[keyToString(makeTelegramKey(group.id, questionTopic.threadId))] ?? [];
}

/** The one open question of the topic, once it is saved with the message that shows it. */
async function waitForOpenQuestion(message: FakeTelegramMessage): Promise<SetAsideQuestionRecord> {
  await getCharness().waitFor('the open question to be saved with its message', replyTimeoutMs, () => listOpenQuestions().some((record) => record.messageId === message.message_id));
  const [record, ...others] = listOpenQuestions();
  assert.deepEqual(others, [], 'one open question');
  return record;
}

/** The one open question of the topic and the message that shows it. */
function getOpenQuestion(): { record: SetAsideQuestionRecord; question: FakeTelegramMessage } {
  const [record] = listOpenQuestions();
  assert.ok(record && record.messageId !== null, 'precondition: the question is open');
  const question = fakeTelegram.getMessage(record.messageId);
  assert.ok(question, 'and its message is there');
  return { record, question };
}

/** The answers the agent got as prompts. */
function listAnswerPrompts(): string[] {
  return fakeOpenCode.prompts.map((prompt) => prompt.text).filter((text) => text.includes('[Answer to your question asked '));
}

/** Tap the first option of the open question: the agent gets the answer as ONE prompt, the message closes with it, the record is gone. */
async function answerByTap(label: string): Promise<string> {
  const { record, question } = getOpenQuestion();
  const answersBefore = listAnswerPrompts().length;
  assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), label, 'the toast is the label');
  await getCharness().waitFor('the answer to reach the server as a prompt', replyTimeoutMs, () => listAnswerPrompts().length > answersBefore);
  await topic.waitForMessageText('the answer under the question', question, (text) => text.endsWith(`\n\n${enDict['agent.question_answered_note'].replace('{answer}', label)}`));
  assert.equal(fakeTelegram.getMessage(question.message_id)?.reply_markup, undefined, 'the buttons are gone');
  await waitForUnpinned(question);
  await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => listOpenQuestions().length === 0);
  assert.equal(listAnswerPrompts().length, answersBefore + 1, 'one answer');
  return listAnswerPrompts()[answersBefore];
}

async function waitForPinned(message: FakeTelegramMessage): Promise<void> {
  await getCharness().waitFor(`message ${message.message_id} to be pinned`, replyTimeoutMs, () => fakeTelegram.listPinnedMessageIds().includes(message.message_id));
}

async function waitForUnpinned(message: FakeTelegramMessage): Promise<void> {
  await getCharness().waitFor(`message ${message.message_id} to be unpinned`, replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(message.message_id));
}

describe('A question stays when the server refuses a prompt while it is open, end to end: built charness, fake Bot API, fake OpenCode', () => {
  before(async () => {
    await setUpInstance('charness-ocask-error-', {});
  });

  after(tearDownInstance);

  it('the adapter reports the refused prompt: the topic gets the error line, and the question stays open: its own words, its buttons and its pin', async () => {
    // The server takes its time over a prompt (the request is held), the agent asks a question meanwhile, and then the
    // server refuses the prompt: the adapter reports the error while the question is open.
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${questionTopic.folder}`, `Bound to \`${questionTopic.folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    const sessionId = getTopicSessionId();
    let refusePrompt: (status: number | null) => void = () => {};
    const refusal = new Promise<number | null>((resolve) => { refusePrompt = resolve; });
    fakeOpenCode.holdNextRequest('POST', new RegExp(`^/session/${sessionId}/prompt_async$`), refusal);
    try {
      const promptRequestsBefore = fakeOpenCode.listRequests('POST', `/session/${sessionId}/prompt_async`).length;
      fakeTelegram.pushOperatorMessage(questionTopic.threadId, 'REFUSED-1 write the compiler');
      await getCharness().waitFor('the prompt to reach the server, held', replyTimeoutMs, () => fakeOpenCode.listRequests('POST', `/session/${sessionId}/prompt_async`).length > promptRequestsBefore);
      emitFirstQuestion(sessionId);
      const question = await waitForQuestion(firstQuestion.question);
      await waitForPinned(question);

      refusePrompt(refusedPromptStatus);
      await topic.waitForMessage('the error line', (message) => message.text.startsWith(errorLinePrefix));
      const record = await waitForOpenQuestion(question);
      // The command's reply is posted after everything the refusal brought.
      await topic.sendAndAwaitReply('/whoami', operator.id.toString());
      assertShownAsOpen(fakeTelegram, topic, question, record, firstQuestion);
      assert.deepEqual(listOpenQuestions(), [record], 'the refusal closed nothing');
    } finally {
      refusePrompt(null);
    }
  });
});

describe('The question tool\'s status that the question outran stays out of the topic, end to end: built charness, fake Bot API, fake OpenCode', () => {
  before(async () => {
    await setUpInstance('charness-ocask-status-', {});
  });

  after(tearDownInstance);

  it('a «🔧 question…» status that waited behind unposted text while the question arrived is never posted — no status line lands under the question', async () => {
    const statusFrameText = '🔧 question...';
    const topicKey = `${group.id}:${questionTopic.threadId}`;
    const isPosted = (text: string): boolean => fakeTelegram.listCalls('sendMessage').some((call) => String(call.payload.text).includes(text));
    // The status frame is the whole text `🔧 question...`.
    const isStatusFramePosted = (): boolean => fakeTelegram.listCalls('sendMessage').some((call) => call.payload.text === statusFrameText);
    const botLogIncludes = (text: string): boolean => getCharness().output.includes(text);

    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${questionTopic.folder}`, `Bound to \`${questionTopic.folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    fakeTelegram.pushOperatorMessage(questionTopic.threadId, 'STATUS-1 write the compiler');
    await getCharness().waitFor('the prompt STATUS-1 to reach the server', replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes('STATUS-1')));
    const sessionId = getTopicSessionId();
    fakeOpenCode.emitSessionBusy(sessionId);

    // The bot posts one message at a time per topic: with the agent's first words held on their Bot API round trip, everything
    // posted after them waits.
    let releaseRoundTrip: () => void = () => {};
    const roundTripReleased = new Promise<void>((resolve) => { releaseRoundTrip = resolve; });
    try {
      fakeTelegram.holdNextResponse('sendMessage', roundTripReleased, (payload) => String(payload.text).includes('I need a decision.'));
      fakeOpenCode.emitAssistantText(sessionId, 'msg_STATUS-1', 'I need a decision.');
      await getCharness().waitFor('the first words on their held round trip', replyTimeoutMs, () => isPosted('I need a decision.'));
      // More words reach the bot and stay in its output buffer behind the flush that is on the round trip.
      fakeOpenCode.emitAssistantText(sessionId, 'msg_STATUS-1', ' Let me ask you.');
      await getCharness().waitFor('the next words to reach the bot', replyTimeoutMs, () => botLogIncludes('Let me ask you.'));
      // The question tool's status is posted below the content, so it first lands that buffer — behind the held round trip.
      fakeOpenCode.emitToolPart(sessionId, 'msg_STATUS-1', 'question', { status: 'running' });
      const statusLogLine = `[Bot] status ${topicKey}: ${statusFrameText}`;
      await getCharness().waitFor('the question tool\'s status to reach the bot', replyTimeoutMs, () => botLogIncludes(statusLogLine));
      // The question itself arrives during that wait: its message replaces any status line.
      emitFirstQuestion(sessionId);
      const questionLogLine = `[Bot] question ${topicKey} (${firstQuestion.requestId})`;
      await getCharness().waitFor('the question to reach the bot', replyTimeoutMs, () => botLogIncludes(questionLogLine));
      // The status did reach the bot, and before the question that supersedes it: without this the step would pass with no status at all.
      const botLog = getCharness().output;
      assert.ok(botLog.indexOf(statusLogLine) < botLog.indexOf(questionLogLine), 'the status reached the bot before the question');
      assert.equal(isStatusFramePosted(), false, 'the status frame is still waiting for the buffer to land');
    } finally {
      // A failure above must not leave the topic's send queue wedged behind the held round trip.
      releaseRoundTrip();
    }

    const question = await waitForQuestion(firstQuestion.question);
    await waitForPinned(question);
    // A command's reply is posted after every send queued before it, a status frame created after the buffer landed included.
    await topic.sendAndAwaitReply('/verbosity stream', 'This topic shows: Stream only');
    assert.equal(isStatusFramePosted(), false, 'the superseded status frame was not created under the question');
  });
});

/** The `answers` matrix of a `POST /question/:id/reply` body: one list of answer texts per question. */
function readReplyAnswers(body: unknown): string[][] {
  if (typeof body !== 'object' || body === null || !('answers' in body) || !Array.isArray(body.answers)) throw new Error(`the reply carries no answers: ${JSON.stringify(body)}`);
  return body.answers.map((answer) => {
    if (!Array.isArray(answer)) throw new Error(`an answer is not a list of texts: ${JSON.stringify(answer)}`);
    return answer.map((text) => text.toString());
  });
}

describe('The agent never waits on its question on the OpenCode backend too, end to end: built charness, fake Bot API, fake OpenCode', () => {
  before(async () => {
    await setUpInstance('charness-ocask-aside-', {});
  });

  after(tearDownInstance);

  it('the question stands in the topic with its buttons and ONE pin, and the server gets at once a REPLY with the bot\'s «go on» text as the custom answer, never a reject', async () => {
    const sessionId = await bootBindAndStartTurn('ASIDE-1');
    const pinsBefore = fakeTelegram.listCalls('pinChatMessage').length;
    emitFirstQuestion(sessionId);
    const question = await waitForQuestion(firstQuestion.question);
    await getCharness().waitFor('the server to get the reply', replyTimeoutMs, () => fakeOpenCode.listRequests('POST', `/question/${firstQuestion.requestId}/reply`).length > 0);
    const [reply, ...others] = fakeOpenCode.listRequests('POST', `/question/${firstQuestion.requestId}/reply`);
    assert.deepEqual(others, [], 'one reply');
    const answers = readReplyAnswers(reply.body);
    assert.deepEqual(answers.map((answer) => answer.length), [1], 'a custom answer: one text for the one question');
    assertGoOnText(answers[0][0], question.message_id);
    // Load-bearing: never a reject — OpenCode ends its agent loop on one.
    assert.deepEqual(fakeOpenCode.listRequests('POST', `/question/${firstQuestion.requestId}/reject`), [], 'the question is never rejected');

    const record = await waitForOpenQuestion(question);
    assert.deepEqual(record.answers, [null]);
    await waitForPinned(question);
    assertShownAsOpen(fakeTelegram, topic, question, record, firstQuestion);
    assert.equal(topic.listMessages().filter((message) => message.text.includes(firstQuestion.question)).length, 1, 'posted once');
    const pins = fakeTelegram.listCalls('pinChatMessage').slice(pinsBefore);
    assert.deepEqual(pins.map((call) => call.payload.message_id), [question.message_id], 'one pin');
  });

  it('a later tap on its button delivers the answer to the agent as a prompt, closes the message with the answer and releases the pin', async () => {
    const prompt = await answerByTap(firstQuestion.labels[0]);
    assert.ok(prompt.includes(`Question: ${firstQuestion.question}\nAnswer: ${firstQuestion.labels[0]}\n`), prompt);
    assert.ok(prompt.includes('You did not wait for this answer'), 'worded for a question the agent did not wait on');
    assert.deepEqual(fakeOpenCode.listRequests('POST', `/question/${firstQuestion.requestId}/reject`), [], 'and the question was never rejected');
  });
});

describe('The reply that tells the agent to go on is refused by the OpenCode server, end to end: built charness, fake Bot API, fake OpenCode', () => {
  /** The pause before the bot tries again, in ms (production: 30 s). */
  const retryPauseMs = 300;
  const refusalTimeoutMs = 60 * 1000;
  /** A client error: the adapter does not retry it on its own, so each refusal is exactly one failed try. */
  const refusedReplyStatus = 400;
  const notTakenNote = enDict['agent.question_set_aside_not_taken_note'];

  before(async () => {
    await setUpInstance('charness-ocask-refused-', getTelegramFlowTestTimingsEnv({ questionSetAsideRetryMs: retryPauseMs }));
  });

  after(tearDownInstance);

  it('every try is refused: the server is asked for its question again after each pause, the topic is told once after the last, and the pinned message\'s note says the server did not confirm the go-on message', async () => {
    const sessionId = await bootBindAndStartTurn('REFUSED-1');
    const replyPath = `/question/${firstQuestion.requestId}/reply`;
    // The question stays open on the server although its reply is refused: it is what the server's registry lists.
    fakeOpenCode.setServedQuestions([{ id: firstQuestion.requestId, sessionID: sessionId, questions: [{ question: firstQuestion.question, header: firstQuestion.header, options: firstQuestion.labels.map((label) => ({ label })) }] }]);
    const attempts = setAsideRetryLimit + 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) fakeOpenCode.holdNextRequest('POST', new RegExp(`^${replyPath}$`), Promise.resolve(refusedReplyStatus));
    emitFirstQuestion(sessionId);
    const question = await waitForQuestion(firstQuestion.question);
    await waitForPinned(question);

    const refusedTopic = new TopicDriver(fakeTelegram, getCharness, questionTopic.threadId, refusalTimeoutMs);
    await refusedTopic.waitForMessage('the notice that the agent may still be waiting', (message) => message.text === enDict['agent.set_aside_reply_failed_notice']);
    assert.equal(fakeOpenCode.listRequests('POST', replyPath).length, attempts, 'the first try and one more after each pause — the chain did not stop early and did not go on');
    assert.deepEqual(fakeOpenCode.listRequests('POST', `/question/${firstQuestion.requestId}/reject`), [], 'the question is never rejected');
    assert.ok(fakeOpenCode.listRequests('GET', '/question').length >= setAsideRetryLimit, 'the server was asked for its open question again after each refusal');
    assert.equal(topic.listMessages().filter((message) => message.text === enDict['agent.set_aside_reply_failed_notice']).length, 1, 'the notice is posted once');

    // Load-bearing: the pinned message says that the server did not confirm the go-on message, and stays answerable.
    await refusedTopic.waitForMessageText('the unconfirmed note under the question', question, (text) => text.endsWith(`\n\n${notTakenNote}`));
    const record = await waitForOpenQuestion(question);
    const current = fakeTelegram.getMessage(question.message_id);
    assert.ok(current && !current.isDeleted, 'the message stays');
    assert.deepEqual(topic.getKeyboardData(current), [[`qs_${record.id}_0`], [`qs_${record.id}_1`]], 'the buttons stay, naming the record');
    assert.ok(fakeTelegram.listPinnedMessageIds().includes(question.message_id), 'and so does the pin');
  });

  it('the owner does what the notice says — any message: the wedge backstop aborts the stuck turn, the message reaches the agent, and the pinned note is still true (it never claimed the agent waits)', async () => {
    const sessionId = getTopicSessionId();
    const { record, question } = getOpenQuestion();
    const abortsBefore = fakeOpenCode.listRequests('POST', `/session/${sessionId}/abort`).length;

    fakeTelegram.pushOperatorMessage(questionTopic.threadId, 'MOVE-ON please carry on without it');
    await getCharness().waitFor('the owner\'s message to reach the server', replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes('MOVE-ON')));
    assert.equal(fakeOpenCode.listRequests('POST', `/session/${sessionId}/abort`).length, abortsBefore + 1, 'the turn stuck on the question was aborted before the message went in');
    // The agent moves on: the server's registry no longer holds the question, and the agent works.
    fakeOpenCode.setServedQuestions([]);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_MOVED_ON', 'Carrying on without the answer.');
    await topic.waitForMessage('the agent\'s words after it moved on', (message) => message.text.includes('Carrying on without the answer.'));

    // The note says what happened to the «go on» message — still the case, and not a claim about the agent: it was never rewritten to say the
    // agent waits, so nothing has to take it back when the agent moves on by itself, by this message, or by a new question.
    const current = fakeTelegram.getMessage(question.message_id);
    assert.ok(current && current.text.endsWith(`\n\n${notTakenNote}`), `the note is the one about the unconfirmed message: ${current?.text.slice(-120)}`);
    assert.deepEqual(topic.getKeyboardData(current), [[`qs_${record.id}_0`], [`qs_${record.id}_1`]], 'the question can still be answered');
    assert.ok(fakeTelegram.listPinnedMessageIds().includes(question.message_id), 'and stays pinned');
    assert.equal(listOpenQuestions().length, 1, 'a message that is not an answer closes nothing');
  });

  it('a tap on its button still answers it: the answer reaches the server as a prompt, the message closes with the answer and the pin is released', async () => {
    await answerByTap(firstQuestion.labels[0]);
  });
});

describe('An option whose description only repeats its label is printed once on the OpenCode backend too, end to end: built charness, fake Bot API, fake OpenCode', () => {
  before(async () => {
    await setUpInstance('charness-ocask-repeat-', {});
  });

  after(tearDownInstance);

  it('the label shows once, the description that says more stays under its option, and the answered question keeps the same body', async () => {
    const sessionId = await bootBindAndStartTurn('REPEAT-1');
    fakeOpenCode.emitQuestionAsked(sessionId, describedQuestion.requestId, [{ question: describedQuestion.question, header: describedQuestion.header, options: describedQuestion.options }]);
    const question = await waitForQuestion(describedQuestion.question);
    await waitForPinned(question);

    assert.deepEqual(question.text.split('\n'), [`❓ <b>${describedQuestion.header}</b>`, describedQuestion.question, '1. Red', '2. Blue', `   ${describedQuestion.options[1].description}`], 'no line repeats «Red» under it');

    await waitForOpenQuestion(question);
    await answerByTap(describedQuestion.options[0].label);
    const current = fakeTelegram.getMessage(question.message_id);
    assert.ok(current && !current.isDeleted, 'the question stays');
    assert.ok(current.text.startsWith(question.text), `with the body it was posted with: ${current.text}`);
  });
});
