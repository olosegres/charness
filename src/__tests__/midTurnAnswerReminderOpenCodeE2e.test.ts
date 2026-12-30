/**
 * @description The mid-turn answer safety net on an OpenCode topic, at PROCESS level: the BUILT charness started the way an isolated
 * instance is (`scripts/run-isolated.sh`) against the fake Bot API (`telegramE2e/fakeTelegram.ts`) and the fake OpenCode server
 * (`openCodeE2e/fakeOpenCodeServer.ts`), in a topic whose view has no requests. OpenCode takes a prompt posted while a turn runs into
 * that turn (it reads it between steps); the flow plays what the "model" does next:
 *
 *   → it answers the message in text only: the topic shows it, yet ONE reminder (only a delivered send or answer_request counts: plain
 *     text cannot be told from the narration of the work), which says that the person has the text; the same words sent then, the answer to
 *     another question, are posted; the reminder's own turn brings no second
 *   → it calls `send_messages_to_user` (no text): no reminder
 *   → it only reasons and calls another tool (the live incident): when the turn idles, the bot posts ONE reminder line into the session;
 *     the reminder's own turn, silent too, brings no second; the «•••» line of the reasoning goes at the idle
 *   → it runs a tool and says nothing after it: the tool's line goes at the idle
 *   → the step that was streaming when the message was posted goes on and calls `send_messages_to_user`, then the next step only
 *     reasons: that send is no answer (the step read an earlier message; OpenCode reads the new one only at its next step) → one more
 *     reminder
 *   → the person interrupts the turn (`/esc`) after a message it took in: no reminder
 *   → the agent asks a question with buttons and the person types a reply instead: the bot aborts the turn and posts the reply after
 *     the abort, so the reply is no mid-turn message — the aborted turn's idle (its step's message carries «Aborted», as the real
 *     server's does) owes no reminder
 *   → the person's message is posted while the agent is still streaming a sentence (tokens faster than the bot's batch window, nothing
 *     sent yet): the words streamed before the post still reach the topic; the next step sends the answer: no reminder
 *   → (TGC-69) the agent writes only the start of `Answered via MCP.` and asks a question at once: OpenCode emits no text before its
 *     question, so the text reaches the bot only when the question lands the streamed text — held by the phrase filter, it still lands
 *     ABOVE the question (the landing settles the filter); after the answer a step sends and the next closes with the phrase, which
 *     never reaches the topic — and neither does a «🔧» / «✅» line of the send itself, which would stay under the answer: nothing
 *     the topic shows follows it, the «•••» line of that last step's reasoning included
 *   → the answer starts while Telegram has not confirmed the «•••» line yet: the line goes all the same, the turn still running
 *   → the answer starts while the «•••» line still waits for its turn in the send queue: the line is never posted
 *   → (TGC-58) it writes a line and sends files at once, twice in a row and then two calls together: every album stands under the text
 *     written before it (which the bot still batches when the call comes), the albums in the order of their calls
 *   → (TGC-58) with a tool's status line up it calls two sends together — a file and messages, a file and an answer to the request, in
 *     both orders: the topic shows them in the order of the calls, a call of two messages whole before the file after it
 *   → (TGC-58) a send fails and its retry goes to another topic, so nothing is posted here: the «❌» of the failure leaves this topic
 *
 * Every "no reminder" is read after the next plain message reached the server: a reminder is posted at the turn's idle, ahead of it.
 * The json-stream twin is `midTurnAnswerReminderE2e.test.ts`; the branches no flow reaches (a lost event, a later parent, two posts while
 * the agent starts, failed posts, the wedge, failed sends) are `midTurnAnswerWatch.test.ts` › «OpenCode adapter». Nothing leaves the
 * machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeOpenCodeServer, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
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
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { makeSolidPng } from './e2e/solidPng';
import { enDict } from '../i18n/en';
import { schedulerMcpServerName } from '../scheduler/injection';
import { midTurnAnswerCheckPrompt } from '../utils/midTurnAnswerWatch';
import { checkIsMidTurnReminder } from './midTurnReminder';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const threadId = 181;
const folder = 'mid-turn-opencode';
const fakeOpenCodeVersion = '1.17.11';
const model = 'example/model-one';
const openCodeModels = [model] as const;
const replyTimeoutMs = 20 * 1000;
/** The send tool as OpenCode names a tool of the bot's MCP server. */
const sendMessagesAgentToolName = `${schedulerMcpServerName}_send_messages_to_user`;
/** The file tool as the bot's MCP server names it. */
const sendFileToolName = 'send_file_to_user';
/** Three albums of two images each (the fake Bot API takes photo albums), in the project folder; each named after its place. */
const albums = [['first-a.png', 'first-b.png'], ['second-a.png', 'second-b.png'], ['third-a.png', 'third-b.png']] as const;
const sendMessagesToolName = 'send_messages_to_user';
const answerRequestToolName = 'answer_request';
/** How long the delete of a status line stays unanswered: the second of two calls made together reaches the bot meanwhile. */
const statusDeleteHoldMs = 2000;
const sendFailureText = 'this folder has 2 bound threads; pass threadKey';
/** What the bot logs for each idle it handles, and for the «Aborted» error of an abort it issued. */
const sessionIdleLogLine = '[OpenCode] Session idle';
const abortSwallowedLogLine = '[OpenCode] Swallowed bot-issued abort';
/** Faster than the bot's 500 ms batch window: each token restarts it, so nothing streamed is sent while the tokens keep coming. */
const tokenIntervalMs = 100;
/** What the topic shows while the agent thinks, at the default detail level. */
const thinkingLine = enDict['thinking.live'];
/** The line of the finished tool «the build». */
const finishedToolLine = '✅ the build';
/** How long Telegram takes to confirm the thinking line in the step where the answer overtakes it: past the bot's 500 ms batch window and one paced send. */
const thinkingLineConfirmMs = 2500;
/** The start of the `Answered via MCP.` phrase and no more: the phrase filter holds such a text until it can tell what it is. */
const phraseStartText = 'Answered';
const closingPhraseText = '`Answered via MCP.`';
const secondQuestion = { requestId: 'que_mid_turn_2', header: 'Lexer', question: 'Which lexer should I write?', labels: ['hand-written', 'generated'] } as const;
const question = { requestId: 'que_mid_turn_1', header: 'Parser', question: 'Which parser should I write?', labels: ['recursive descent', 'table-driven'] } as const;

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

function getTopicSessionId(): string {
  const folderPath = path.join(getLayout().workRoot, folder);
  const session = [...fakeOpenCode.sessions.values()].find((candidate) => candidate.directory === folderPath);
  assert.ok(session, `a fake OpenCode session for ${folderPath}`);
  return session.id;
}

function listReminderPrompts(): string[] {
  return fakeOpenCode.prompts.map((prompt) => prompt.text).filter(checkIsMidTurnReminder);
}

function countReminderPrompts(): number {
  return listReminderPrompts().length;
}

function countLogLines(fragment: string): number {
  return getCharness().output.split('\n').filter((line) => line.includes(fragment)).length;
}

/** The operator types `text` and the prompt reaches the fake server. */
async function sendPrompt(text: string): Promise<void> {
  fakeTelegram.pushOperatorMessage(threadId, text);
  await getCharness().waitFor(`the prompt «${text}» to reach the server`, replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(text)));
}

/** The session idles, and the bot has handled that idle (its log line). */
async function idleAndWait(sessionId: string): Promise<void> {
  const idlesBefore = countLogLines(sessionIdleLogLine);
  fakeOpenCode.emitSessionIdle(sessionId);
  await getCharness().waitFor('the bot to handle the idle', replyTimeoutMs, () => countLogLines(sessionIdleLogLine) > idlesBefore);
}

function waitForThinkingLine(): Promise<unknown> {
  return topic.waitForMessage('the thinking line', (message) => message.text === thinkingLine);
}

function waitForThinkingLineToGo(): Promise<void> {
  return topic.waitForNoMessage('the thinking line to go', (message) => message.text === thinkingLine);
}

/** Whether the bot has handled the agent's `event` whose text holds `text`: the output trace records it the moment it reaches the bot. */
function checkIsAgentEventTraced(event: 'output' | 'thinking', text: string): boolean {
  return fs.readdirSync(getLayout().dataDir)
    .filter((name) => /^output-trace-\d+\.jsonl(\.1)?$/.test(name))
    .flatMap((name) => fs.readFileSync(path.join(getLayout().dataDir, name), 'utf8').split('\n'))
    .some((line) => line.includes(`"event":"${event}"`) && line.includes(text));
}

/** A turn `label` that works and shows its first words, then the person's `messageLabel` posted into it (mid-turn). */
async function startTurnAndSendMidTurn(label: string, messageLabel: string): Promise<string> {
  const sessionId = getTopicSessionId();
  await sendPrompt(`${label} a long task`);
  fakeOpenCode.emitSessionBusy(sessionId);
  fakeOpenCode.emitAssistantText(sessionId, `msg_${label}_a`, `Working on ${label}.`);
  await topic.waitForMessage(`the ${label} turn to work`, (message) => message.text.includes(`Working on ${label}.`));
  await sendPrompt(`${messageLabel} what about this?`);
  return sessionId;
}

/** A plain message's whole turn, after the turn before it idled: a reminder that turn owed was posted at its idle, ahead of this prompt. */
async function runPlainTurn(label: string): Promise<void> {
  const sessionId = getTopicSessionId();
  await sendPrompt(`${label} a plain message`);
  fakeOpenCode.emitSessionBusy(sessionId);
  fakeOpenCode.emitAssistantText(sessionId, `msg_${label}`, `Done with ${label}.`);
  await topic.waitForMessage(`the answer to ${label}`, (message) => message.text.includes(`Done with ${label}.`));
  await idleAndWait(sessionId);
}

describe('An answer to a message sent mid-turn is never lost on OpenCode, end to end: built charness, fake Bot API, fake OpenCode', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-ocmidturn-', [folder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);
    const projectFolderPath = path.join(layout.workRoot, folder);
    albums.flat().forEach((name, index) => fs.writeFileSync(path.join(projectFolderPath, name), makeSolidPng(index)));

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, threadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();
    // The real server announces each stored prompt as a user message; which step read which message is its `parentID`.
    fakeOpenCode = new FakeOpenCodeServer({ version: fakeOpenCodeVersion, models: openCodeModels, defaultModel: model, isUserMessageAnnounced: true, isAbortedStepAnnounced: true });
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
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    await fakeOpenCode?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
    assert.deepEqual(fakeOpenCode.unhandled, [], 'the bot asked the fake OpenCode for nothing it does not model');
  });

  it('boots, binds a topic in the stream view (no requests) and starts an OpenCode session', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/verbosity stream', 'This topic shows: Stream only');
    await topic.sendAndAwaitReply('/opencode', 'ready in');
  });

  it('a message taken in mid-turn and answered in text only: the topic shows it, yet ONE reminder at the idle (plain text does not count); the same words sent after it, the answer to another question, reach the topic, and its own turn brings no second', async () => {
    const remindersBefore = countReminderPrompts();
    const sessionId = await startTurnAndSendMidTurn('OC-1', 'OC-2');
    fakeOpenCode.emitReasoningText(sessionId, 'msg_OC-2_a', 'The person asked something.');
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-2_b', 'Answer to OC-2.');
    await topic.waitForMessage('the answer in text', (message) => message.text.includes('Answer to OC-2.'));
    await idleAndWait(sessionId);
    await getCharness().waitFor('the reminder to reach the session', replyTimeoutMs, () => countReminderPrompts() === remindersBefore + 1);
    assert.ok(listReminderPrompts().at(-1)?.includes(midTurnAnswerCheckPrompt), 'it says that the user has the text');
    // The reminder's own turn answers one more question, in the same words.
    fakeOpenCode.emitSessionBusy(sessionId);
    assert.match(await fakeOpenCode.callMcpTool(sessionId, schedulerMcpServerName, sendMessagesToolName, { messages: ['Answer to OC-2.'] }), /Delivered 1 message/);
    fakeOpenCode.emitToolPart(sessionId, 'msg_reminder_oc2', sendMessagesAgentToolName, { status: 'completed', title: 'send' });
    await idleAndWait(sessionId);
    assert.equal(topic.listMessages().filter((message) => message.text.includes('Answer to OC-2.')).length, 2);
    await runPlainTurn('OC-3');
    assert.equal(countReminderPrompts(), remindersBefore + 1);
  });

  it('a message taken in mid-turn and answered through send_messages_to_user (no text): no reminder', async () => {
    const remindersBefore = countReminderPrompts();
    const sessionId = await startTurnAndSendMidTurn('OC-4', 'OC-5');
    fakeOpenCode.emitReasoningText(sessionId, 'msg_OC-5_a', 'I will send the answer.');
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-5_a', sendMessagesAgentToolName, { status: 'completed', title: 'send' });
    await idleAndWait(sessionId);
    await runPlainTurn('OC-6');
    assert.equal(countReminderPrompts(), remindersBefore);
  });

  it('a message taken in mid-turn and answered only in reasoning: ONE reminder at the idle; its own silent turn brings no second', async () => {
    const remindersBefore = countReminderPrompts();
    const sessionId = await startTurnAndSendMidTurn('OC-7', 'OC-8');
    fakeOpenCode.emitReasoningText(sessionId, 'msg_OC-8_a', 'Answering the person in my head.');
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-8_a', 'read', { status: 'completed', title: 'README.md' });
    await idleAndWait(sessionId);
    await getCharness().waitFor('the reminder to reach the session', replyTimeoutMs, () => countReminderPrompts() === remindersBefore + 1);
    // The reminder's own turn: reasoning only, again.
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitReasoningText(sessionId, 'msg_reminder_a', 'Still answering in my head.');
    await waitForThinkingLine();
    await idleAndWait(sessionId);
    await waitForThinkingLineToGo();
    await runPlainTurn('OC-9');
    // The reminder is posted into an idle session (it opens its own turn), so this proves no second reminder after a silent reminder
    // turn; a reminder taken in MID-turn arming nothing is `midTurnAnswerWatch.test.ts` › «the reminder itself, taken in mid-turn».
    assert.equal(countReminderPrompts(), remindersBefore + 1, 'no second reminder after a silent reminder turn');
  });

  it('the line of a tool that a turn says nothing after goes at the idle', async () => {
    const sessionId = getTopicSessionId();
    await sendPrompt('OC-30 run the build');
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-30_a', 'bash', { status: 'completed', title: 'the build' });
    await topic.waitForMessage('the tool line', (message) => message.text === finishedToolLine);
    await idleAndWait(sessionId);
    await topic.waitForNoMessage('the tool line to go', (message) => message.text === finishedToolLine);
  });

  it('the step that was streaming when the message was posted calls send_messages_to_user, then the next step only reasons: that send is no answer → one reminder', async () => {
    const remindersBefore = countReminderPrompts();
    const sessionId = await startTurnAndSendMidTurn('OC-13', 'OC-14');
    // A send of the step `msg_OC-13_a`, which was working when the message was posted: still that step, before OpenCode read it.
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-13_a', sendMessagesAgentToolName, { status: 'completed', title: 'progress' });
    fakeOpenCode.emitReasoningText(sessionId, 'msg_OC-14_a', 'Answering the person in my head.');
    await idleAndWait(sessionId);
    await getCharness().waitFor('the reminder to reach the session', replyTimeoutMs, () => countReminderPrompts() === remindersBefore + 1);
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitToolPart(sessionId, 'msg_reminder_b', sendMessagesAgentToolName, { status: 'completed', title: 'send' });
    await idleAndWait(sessionId);
    await runPlainTurn('OC-15');
    assert.equal(countReminderPrompts(), remindersBefore + 1);
  });

  it('the person interrupts the turn after a message it took in: no reminder', async () => {
    const remindersBefore = countReminderPrompts();
    const sessionId = await startTurnAndSendMidTurn('OC-10', 'OC-11');
    fakeOpenCode.emitReasoningText(sessionId, 'msg_OC-11_a', 'Thinking about the person\'s message.');
    const abortsHandledBefore = countLogLines(abortSwallowedLogLine);
    const idlesBefore = countLogLines(sessionIdleLogLine);
    fakeTelegram.pushOperatorMessage(threadId, '/esc');
    await getCharness().waitFor('the bot to handle the aborted turn', replyTimeoutMs, () => countLogLines(abortSwallowedLogLine) > abortsHandledBefore && countLogLines(sessionIdleLogLine) > idlesBefore);
    await runPlainTurn('OC-12');
    assert.equal(countReminderPrompts(), remindersBefore);
  });

  it('the agent asks a question and the person types a reply instead of tapping: the reply follows the bot\'s abort, no reminder', async () => {
    const remindersBefore = countReminderPrompts();
    const sessionId = getTopicSessionId();
    await sendPrompt('OC-16 write the compiler');
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-16_a', 'Working on OC-16.');
    fakeOpenCode.emitQuestionAsked(sessionId, question.requestId, [{ question: question.question, header: question.header, options: question.labels.map((label) => ({ label })) }]);
    await topic.waitForMessage('the question with its buttons', (message) =>
      message.text.includes(question.question) && topic.getKeyboardData(message).flat().some((data) => data.startsWith('qa_')));
    const abortsHandledBefore = countLogLines(abortSwallowedLogLine);
    const idlesBefore = countLogLines(sessionIdleLogLine);
    const replyText = 'OC-17 neither, use a parser generator';
    await sendPrompt(replyText);
    await getCharness().waitFor('the bot to handle the aborted turn', replyTimeoutMs, () => countLogLines(abortSwallowedLogLine) > abortsHandledBefore && countLogLines(sessionIdleLogLine) > idlesBefore);
    assert.equal(fakeOpenCode.listRequests('POST', `/question/${question.requestId}/reject`).length, 1, 'the question was set aside on the server');
    // The reply's own turn.
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-17_a', 'Using a parser generator.');
    await topic.waitForMessage('the answer to the reply', (message) => message.text.includes('Using a parser generator.'));
    await idleAndWait(sessionId);
    await runPlainTurn('OC-18');
    assert.equal(countReminderPrompts(), remindersBefore);
  });

  it('the person\'s message is posted while the agent is still streaming (nothing sent yet): the words streamed before it still reach the topic', async () => {
    const remindersBefore = countReminderPrompts();
    const sessionId = getTopicSessionId();
    await sendPrompt('OC-19 a long task');
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-19_a', 'Words streamed before the message.');
    const tokenTimer = setInterval(() => fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-19_a', ' More.'), tokenIntervalMs);
    try {
      // Posted at once, without waiting for the topic: the sentence is still in the bot's batch window.
      await sendPrompt('OC-20 what about this?');
    } finally {
      clearInterval(tokenTimer);
    }
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-19_a', ' Words after the message.');
    await topic.waitForMessage('the words streamed before the post', (message) => message.text.includes('Words streamed before the message.'));
    // The step that read the message sends the answer.
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-20_a', sendMessagesAgentToolName, { status: 'completed', title: 'send' });
    await idleAndWait(sessionId);
    await runPlainTurn('OC-21');
    assert.equal(countReminderPrompts(), remindersBefore);
  });

  it('a text that is only the start of «Answered via MCP.», written right before a question, lands above the question; the closing phrase after a send is hidden', async () => {
    const sessionId = getTopicSessionId();
    await sendPrompt('OC-22 write the lexer');
    fakeOpenCode.emitSessionBusy(sessionId);
    // In the same instant: the text (still in the adapter's batch window) and the question, which the adapter emits at once.
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-22_a', phraseStartText);
    fakeOpenCode.emitQuestionAsked(sessionId, secondQuestion.requestId, [{ question: secondQuestion.question, header: secondQuestion.header, options: secondQuestion.labels.map((label) => ({ label })) }]);
    const questionMessage = await topic.waitForMessage('the question with its buttons', (message) =>
      message.text.includes(secondQuestion.question) && topic.getKeyboardData(message).flat().some((data) => data.startsWith('qa_')));
    // The held start is settled within the filter's hold at the latest: wait it out, then read where it landed.
    const startMessage = await topic.waitForMessage('the start of the phrase', (message) => message.text === phraseStartText, replyTimeoutMs);
    assert.ok(startMessage.message_id < questionMessage.message_id, 'the text written before the question lands above it');
    await topic.tapAndAwaitAnswer(questionMessage, 'qa_0_0');
    await getCharness().waitFor('the answer to reach the server', replyTimeoutMs, () => fakeOpenCode.listRequests('POST', `/question/${secondQuestion.requestId}/reply`).length === 1);
    // The next step sends the answer, and the one after it closes with the phrase.
    // The real server's MCP call has an empty title: its status line names the tool.
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-22_b', sendMessagesAgentToolName, { status: 'running' });
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-22_b', sendMessagesAgentToolName, { status: 'completed', title: '' });
    fakeOpenCode.emitReasoningText(sessionId, 'msg_OC-22_c', 'It is sent, so I only close.');
    await waitForThinkingLine();
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-22_c', closingPhraseText);
    await idleAndWait(sessionId);
    await waitForThinkingLineToGo();
    await runPlainTurn('OC-23');
    const phraseMessages = topic.listMessages().filter((message) => /answered via/i.test(message.text));
    assert.deepEqual(phraseMessages.map((message) => message.text), [], 'the closing phrase never reached the topic');
    assert.ok(getCharness().output.includes(`[Bot] hid the agent's «Answered via MCP.» final text ${group.id}:${threadId} (${closingPhraseText.length} chars)\n`), 'the bot logs that it hid it, and claims no send');
    const shownTexts = ['sendMessage', 'editMessageText'].flatMap((method) => fakeTelegram.listCalls(method)).map((call) => String(call.payload.text));
    assert.deepEqual(shownTexts.filter((text) => text.includes(sendMessagesAgentToolName)), [], 'no status line of the send ever reached the topic');
  });

  it('an answer that starts before Telegram confirmed the «•••» line takes the line down all the same', async () => {
    const sessionId = getTopicSessionId();
    await sendPrompt('OC-23b which file is it?');
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeTelegram.holdNextResponse('sendMessage', thinkingLineConfirmMs, (payload) => payload.text === thinkingLine);
    fakeOpenCode.emitReasoningText(sessionId, 'msg_OC-23b', 'Looking for the file.');
    await waitForThinkingLine();
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-23b', 'It is the first one.');
    await topic.waitForMessage('the answer', (message) => message.text.includes('It is the first one.'));
    // The turn has not idled: the start of the answer alone takes the line down.
    await waitForThinkingLineToGo();
    await idleAndWait(sessionId);
  });

  it('a «•••» line that still waits for its turn in the send queue when the answer starts is never posted', async () => {
    const sessionId = getTopicSessionId();
    const textBefore = 'First I read the grammar.';
    const reasoning = 'The grammar names it.';
    const answer = 'It is in the second rule.';
    let confirmTextBefore = (): void => {};
    const textBeforeConfirmed = new Promise<void>((resolve) => { confirmTextBefore = resolve; });
    const countThinkingLines = (): number => fakeTelegram.listCalls('sendMessage').filter((call) => call.payload.text === thinkingLine).length;
    await sendPrompt('OC-23c where is the bug?');
    fakeOpenCode.emitSessionBusy(sessionId);
    // The topic's sends go one after another: while this one is not confirmed, what follows it waits.
    fakeTelegram.holdNextResponse('sendMessage', textBeforeConfirmed, (payload) => String(payload.text).includes(textBefore));
    try {
      fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-23c_a', textBefore);
      await topic.waitForMessage('the text before the thinking', (message) => message.text.includes(textBefore));
      const thinkingLinesBefore = countThinkingLines();
      fakeOpenCode.emitReasoningText(sessionId, 'msg_OC-23c_b', reasoning);
      await getCharness().waitFor('the bot to take the thinking', replyTimeoutMs, () => checkIsAgentEventTraced('thinking', reasoning));
      fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-23c_b', answer);
      await getCharness().waitFor('the bot to take the answer', replyTimeoutMs, () => checkIsAgentEventTraced('output', answer));
      assert.equal(countThinkingLines(), thinkingLinesBefore, 'precondition: the line still waits when the answer starts');
      confirmTextBefore();
      await topic.waitForMessage('the answer', (message) => message.text.includes(answer));
      await idleAndWait(sessionId);
      await runPlainTurn('OC-23d');
      assert.equal(countThinkingLines(), thinkingLinesBefore, 'the line was never posted');
    } finally {
      confirmTextBefore();
    }
  });

  it('files sent right after a text stand under it, and albums keep the order of their calls', async () => {
    const sessionId = getTopicSessionId();
    const sendAlbum = (album: readonly string[]): Promise<string> =>
      fakeOpenCode.callMcpTool(sessionId, schedulerMcpServerName, sendFileToolName, { paths: album, caption: `Album ${album[0]}` });
    const waitForAlbum = (album: readonly string[]) => topic.waitForMessage(`the album ${album[0]}`, (message) => message.caption === `Album ${album[0]}`);
    await sendPrompt('OC-24 show me the screens');
    fakeOpenCode.emitSessionBusy(sessionId);
    // The call follows the text's last token at once: the text still sits in the bot's batch window.
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-24_a', 'Here is the first pair.');
    const firstOutcome = await sendAlbum(albums[0]);
    fakeOpenCode.emitToolStepFinished(sessionId, 'msg_OC-24_a');
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-24_b', 'And two more pairs.');
    const laterOutcomes = await Promise.all([sendAlbum(albums[1]), sendAlbum(albums[2])]);
    fakeOpenCode.emitToolStepFinished(sessionId, 'msg_OC-24_b');
    assert.deepEqual([firstOutcome, ...laterOutcomes].filter((outcome) => outcome.startsWith('error')), [], 'every call delivered');
    fakeOpenCode.emitAssistantText(sessionId, 'msg_OC-24_c', 'That is all of OC-24.');

    const firstText = await topic.waitForMessage('the text before the first album', (message) => message.text.includes('Here is the first pair.'));
    const firstAlbum = await waitForAlbum(albums[0]);
    const secondText = await topic.waitForMessage('the text before the later albums', (message) => message.text.includes('And two more pairs.'));
    const secondAlbum = await waitForAlbum(albums[1]);
    const thirdAlbum = await waitForAlbum(albums[2]);
    const lastText = await topic.waitForMessage('the closing text', (message) => message.text.includes('That is all of OC-24.'));
    const shownIds = [firstText, firstAlbum, secondText, secondAlbum, thirdAlbum, lastText].map((message) => message.message_id);
    assert.deepEqual(shownIds, [...shownIds].sort((left, right) => left - right), 'the topic reads in the order the agent worked');
    assert.equal(new Set(shownIds).size, shownIds.length, 'no text was appended to one above an album');
    await idleAndWait(sessionId);
  });

  /**
   * Wait until `call`, the first call of the pair `label`, deletes the status line. A failure says what became of the call — refused,
   * failed, or no answer at all — and what the bot asked of Telegram since: without it every one of these reads as «timed out».
   */
  async function waitForStatusDelete(label: string, call: Promise<string>, callCountBefore: number, checkIsItsDelete: (payload: Record<string, unknown>) => boolean): Promise<void> {
    let callState = 'has not ended';
    void call.then((outcome) => { callState = `ended with «${outcome}»`; }, (error: Error) => { callState = `failed: ${error.message}`; });
    const listCallsSince = () => fakeTelegram.calls.slice(callCountBefore);
    const description = `the first call of «${label}» to delete the status line`;
    try {
      await getCharness().waitFor(description, replyTimeoutMs, () => {
        if (listCallsSince().some(({ method, payload }) => method === 'deleteMessage' && checkIsItsDelete(payload))) return true;
        if (callState !== 'has not ended') throw new Error(`${description}: the call is over without it`);
        return false;
      });
    } catch (error) {
      const methods = listCallsSince().map(({ method }) => method).filter((method) => method !== 'getUpdates');
      throw new Error(`the call ${callState}; the bot's Bot API calls since: ${methods.join(', ') || 'none'}`, { cause: error });
    }
  }

  it('sends called together while a status line is up reach the topic in the order of the calls: files, messages and answers', async () => {
    await topic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    const sessionId = getTopicSessionId();
    await sendPrompt('OC-24b show and explain');
    const requestId = /\[Request (req_[A-Za-z0-9_-]+)/.exec(fakeOpenCode.prompts.find((prompt) => prompt.text.includes('OC-24b'))?.text ?? '')?.[1];
    assert.ok(requestId, 'the prompt carries a request header');
    fakeOpenCode.emitSessionBusy(sessionId);

    const callTool = (toolName: string, args: Record<string, unknown>) => fakeOpenCode.callMcpTool(sessionId, schedulerMcpServerName, toolName, args);
    const sendFile = (caption: string) => () => callTool(sendFileToolName, { paths: albums[0], caption });
    const sendTexts = (...messages: string[]) => () => callTool(sendMessagesToolName, { messages });
    const sendAnswer = (kind: string, body: string) => () => callTool(answerRequestToolName, { requestId, kind, body });
    const pairs = [
      { label: 'file, message', calls: [sendFile('P1 file'), sendTexts('P1 message')], shown: ['P1 file', 'P1 message'] },
      { label: 'messages, file', calls: [sendTexts('P2 message one', 'P2 message two'), sendFile('P2 file')], shown: ['P2 message one', 'P2 message two', 'P2 file'] },
      { label: 'answer, file', calls: [sendAnswer('progress', 'P3 answer'), sendFile('P3 file')], shown: ['P3 answer', 'P3 file'] },
      { label: 'file, answer', calls: [sendFile('P4 file'), sendAnswer('final', 'P4 answer')], shown: ['P4 file', 'P4 answer'] },
    ];
    for (const [index, { label, calls: [callFirst, callSecond], shown }] of pairs.entries()) {
      const statusTitle = `Check number ${index + 1}`;
      fakeOpenCode.emitToolPart(sessionId, `msg_OC-24b_${index}`, 'bash', { status: 'completed', title: statusTitle });
      const statusLine = await topic.waitForMessage(`the status line before «${label}»`, (message) => message.text.includes(statusTitle));
      const checkIsItsDelete = (payload: Record<string, unknown>): boolean => Number(payload.message_id) === statusLine.message_id;
      fakeTelegram.holdNextResponse('deleteMessage', statusDeleteHoldMs, checkIsItsDelete);
      const callCountBefore = fakeTelegram.calls.length;
      const first = callFirst();
      await waitForStatusDelete(label, first, callCountBefore, checkIsItsDelete);
      const outcomes = await Promise.all([first, callSecond()]);
      assert.deepEqual(outcomes.filter((outcome) => outcome.startsWith('error')), [], `every call of «${label}» delivered`);
      fakeOpenCode.emitToolStepFinished(sessionId, `msg_OC-24b_${index}`);
      const shownNow = topic.listMessages()
        .map((message) => ({ id: message.message_id, text: message.caption ?? message.text }))
        .filter(({ text }) => shown.includes(text))
        .sort((left, right) => left.id - right.id);
      assert.deepEqual(shownNow.map(({ text }) => text), shown, `«${label}» in the order of the calls`);
    }
    await idleAndWait(sessionId);
    await topic.sendAndAwaitReply('/verbosity stream', 'This topic shows: Stream only');
  });

  it('a failed send whose retry posted nothing here: its «❌» leaves the topic', async () => {
    const sessionId = getTopicSessionId();
    await sendPrompt('OC-25 tell the other topic');
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-25_a', sendMessagesAgentToolName, { status: 'error', error: sendFailureText });
    const failureMessage = await topic.waitForMessage('the failure line', (message) => message.text.includes(sendFailureText));
    fakeOpenCode.emitToolPart(sessionId, 'msg_OC-25_b', sendMessagesAgentToolName, { status: 'completed', title: '' });
    await getCharness().waitFor('the failure line to go', replyTimeoutMs, () => !topic.listMessages().includes(failureMessage));
    await idleAndWait(sessionId);
    await runPlainTurn('OC-26');
    assert.deepEqual(topic.listMessages().filter((message) => message.text.includes(sendFailureText)), []);
  });
});
