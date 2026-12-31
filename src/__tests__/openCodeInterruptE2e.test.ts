/**
 * @description `/interrupt` (and its older name `/esc`) on an OpenCode topic, at PROCESS level: the BUILT charness
 * started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API
 * (`telegramE2e/fakeTelegram.ts`) and the fake OpenCode server (`openCodeE2e/fakeOpenCodeServer.ts`), which ends a
 * running turn the way the real server does when it is told to abort it. One flow, in order:
 *
 *   boot → a topic bound to a folder runs an OpenCode session; a turn is in flight and has streamed some words
 *   → `/interrupt`: the bot aborts that session's generation (it used to answer «Not supported for OpenCode»), the turn
 *     ends, and the topic gets nothing more — no «Aborted» error line, no refusal
 *   → the next message steers the agent: it reaches the SAME session, and the answer lands in a NEW message (the
 *     interrupted turn's words are not overwritten)
 *   → the older `/esc` does the same
 *   → an interrupt before the turn produced anything: the aborted turn's idle is not taken for a session that ran
 *     nothing, so the prompt is not replayed on a recovered session
 *   → a turn that asked a question: `/interrupt` aborts the turn and leaves the question open, with its buttons and its pin
 *   → a message to the sleeping topic, `/esc` while the bot still looks at the conversation's history before it posts it: the
 *     message never reaches the server and the topic says so, once; the next message is answered as usual (TGC-115)
 *   → the same moment met by `/quit` and `/new`, each in a topic of its own: said once, in either view
 *   → by a pick in `/sessions`, of the same conversation and of another one: said once, and not shown among the picked one's last
 *     messages; when the pick fails, it is said once too
 *   → and by a move to Claude: the hand-over carries the message, a long one in whole, and nothing is said; when Claude does not start,
 *     it is said once.
 *     `/sleep` in that moment: `sleepCommandOpenCodeE2e.test.ts`.
 *
 * What the unit tests cover instead: the abort request and the wedged-turn watch (`openCodeInterrupt.test.ts`), the
 * menu entries (`modelPickerSurface.test.ts`).
 *
 * Nothing leaves the machine: the Bot API and the OpenCode server are on loopback. Everything the test starts is
 * stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeOpenCodeServer, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
import {
  breakFakeClaude,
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
import { assertOnceSaved, listBridgePrompts, openLimitsBoard, readPersistedState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { enDict } from '../i18n/en';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const interruptTopic = { threadId: 171, folder: 'interrupt-turn' };
/** One topic for each command that ends or moves the conversation while a message is on its way to the agent. */
const endTopics = [
  { command: '/quit', view: 'stream', threadId: 173, folder: 'end-quit-stream' },
  { command: '/quit', view: 'answers', threadId: 175, folder: 'end-quit-answers' },
  { command: '/new', view: 'stream', threadId: 177, folder: 'end-new-stream' },
] as const;
const pickTopics = [
  { picked: 'the same conversation', view: 'stream', threadId: 185, folder: 'pick-same-stream', isPickFailing: false, isWaitingAfterPick: false },
  { picked: 'the same conversation', view: 'answers', threadId: 187, folder: 'pick-same-answers', isPickFailing: false, isWaitingAfterPick: false },
  { picked: 'another conversation', view: 'stream', threadId: 189, folder: 'pick-other', isPickFailing: false, isWithOlderConversation: true, isWaitingAfterPick: true },
  { picked: 'a conversation that cannot be opened', view: 'answers', threadId: 191, folder: 'pick-failing', isPickFailing: true, isWaitingAfterPick: false },
] as const;
const moveTopics = [
  { view: 'stream', threadId: 179, folder: 'move-stream', isMessageLong: false },
  { view: 'answers', threadId: 181, folder: 'move-answers', isMessageLong: true },
] as const;
const brokenMoveTopic = { view: 'stream', threadId: 183, folder: 'move-broken' } as const;
const fakeOpenCodeVersion = '1.17.11';
const model = 'example/model-one';
const openCodeModels = [model] as const;
const replyTimeoutMs = 20 * 1000;
const claudeStartTimeoutMs = 60 * 1000;
const notReadLine = '⚠️ A message you sent did not reach the agent: it was stopped, or the conversation was ended or switched, before the agent read it. Send it again if you still need it.';

/** What the bot logs for an «Aborted» error of the abort it issued itself, and for each idle it handles. */
const abortSwallowedLogLine = '[OpenCode] Swallowed bot-issued abort';
const sessionIdleLogLine = '[OpenCode] Session idle';
const promptStoppedLogLine = 'was stopped before it was posted';
const notSupportedLine = 'Not supported for';
const abortedErrorFragment = 'Aborted';

const questionRequestId = 'que_interrupt_1';
const questionHeader = 'Lexer';
const questionText = 'Which lexer should I write?';
const questionOptionLabels = ['hand-written', 'regex'];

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

/** The messages the bot SENT to the topic since `fromCall`, the `/limits` boards (the barrier's own replies) left out. */
function listSentLines(fromCall: number): string[] {
  return fakeTelegram.calls.slice(fromCall)
    .filter((call) => call.method === 'sendMessage' && call.payload.message_thread_id === interruptTopic.threadId && !JSON.stringify(call.payload.reply_markup ?? null).includes('lim_'))
    .map((call) => (typeof call.payload.text === 'string' ? call.payload.text : ''));
}

/** The folder's conversations, the oldest first, as the server lists them. */
function listFolderSessionIds(folder: string): string[] {
  const folderPath = path.join(getLayout().workRoot, folder);
  return [...fakeOpenCode.sessions.values()].filter((candidate) => candidate.directory === folderPath).map((session) => session.id);
}

/** The conversation the topic started last. */
function getTopicSessionId(folder: string = interruptTopic.folder): string {
  const session = listFolderSessionIds(folder).at(-1);
  assert.ok(session, `a fake OpenCode session for ${folder}`);
  return session;
}

function listSessionPrompts(sessionId: string): string[] {
  return fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === sessionId).map((prompt) => prompt.text);
}

/** The `STEER-n` label of each operator prompt the session received, in order (a replay would repeat one). */
function listPromptLabels(sessionId: string): string[] {
  return listSessionPrompts(sessionId).flatMap((text) => text.match(/STEER-\d/) ?? []);
}

function countAborts(sessionId: string): number {
  return fakeOpenCode.listRequests('POST', `/session/${sessionId}/abort`).length;
}

function countLogLines(fragment: string): number {
  return getCharness().output.split('\n').filter((line) => line.includes(fragment)).length;
}

/** A slash command the bot owns is never typed into the agent as a prompt. */
function assertCommandNotForwarded(command: string): void {
  assert.ok(!fakeOpenCode.prompts.some((prompt) => prompt.text.includes(command)), `${command} was not forwarded to the agent as a prompt`);
}

/** The operator types `text` and the prompt reaches the fake server (resolves the session's prompt count). */
async function sendPrompt(text: string, threadId: number = interruptTopic.threadId): Promise<void> {
  fakeTelegram.pushOperatorMessage(threadId, text);
  await getCharness().waitFor(`the prompt «${text}» to reach the server`, replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(text)));
}

/**
 * The operator types `command`; resolves once the fake server was asked to abort the session, and the bot handled the
 * aborted turn's «Aborted» error and idle (the log shows it), so what the topic shows next is the whole outcome.
 */
async function interruptWith(command: string, sessionId: string): Promise<void> {
  const abortsBefore = countAborts(sessionId);
  const abortsHandledBefore = countLogLines(abortSwallowedLogLine);
  const idlesBefore = countLogLines(sessionIdleLogLine);
  fakeTelegram.pushOperatorMessage(interruptTopic.threadId, command);
  await getCharness().waitFor(`${command} to abort the session`, replyTimeoutMs, () => countAborts(sessionId) > abortsBefore);
  await getCharness().waitFor('the bot to handle the aborted turn', replyTimeoutMs, () => countLogLines(abortSwallowedLogLine) > abortsHandledBefore && countLogLines(sessionIdleLogLine) > idlesBefore);
  assert.equal(countAborts(sessionId), abortsBefore + 1, `${command} aborts once`);
}

interface HeldMessageTopic {
  threadId: number;
  folder: string;
  view: 'stream' | 'answers';
  /** The folder has a conversation from before the one the message waits for. */
  isWithOlderConversation?: boolean;
  /** Longer than what a hand-over shows of a turn. */
  isMessageLong?: boolean;
}

interface HeldMessage {
  driver: TopicDriver;
  text: string;
  /** The history is answered: a message that is still wanted would be posted now. */
  letPost: () => void;
}

/**
 * A topic of its own whose OpenCode conversation answered one turn and sleeps, and a message to it that the bot has taken and not posted
 * yet: the first prompt of a resumed conversation looks at its history first, and that look is held.
 */
async function holdMessageBeforePost({ threadId, folder, view, isWithOlderConversation, isMessageLong }: HeldMessageTopic): Promise<HeldMessage> {
  const driver = new TopicDriver(fakeTelegram, getCharness, threadId, replyTimeoutMs);
  await driver.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
  await driver.sendAndAwaitReply('/opencode', 'ready in');
  if (isWithOlderConversation) await driver.sendAndAwaitReply('/new', 'ready in');
  await sendPrompt(`${folder} first task`, threadId);
  const sessionId = getTopicSessionId(folder);
  fakeOpenCode.emitSessionBusy(sessionId);
  fakeOpenCode.emitAssistantText(sessionId, `msg_${folder}`, `${folder} is done.`);
  fakeOpenCode.emitSessionIdle(sessionId);
  await driver.waitForMessage('the answer', (message) => message.text.includes(`${folder} is done.`));
  await driver.sendAndAwaitReply('/sleep', enDict['sleep.resultTitleText']);
  await driver.sendAndAwaitReply(`/verbosity ${view}`, 'This topic shows:');
  let letPost = (): void => {};
  fakeOpenCode.holdNextRequest('GET', /^\/session\/status$/, new Promise<null>((resolve) => { letPost = () => resolve(null); }));
  const looksBefore = fakeOpenCode.listRequests('GET', '/session/status').length;
  const text = `${folder} second task${isMessageLong ? `: ${'one more detail of it, '.repeat(130)}and that is all` : ''}`;
  fakeTelegram.pushOperatorMessage(threadId, text);
  await getCharness().waitFor('the bot to look at the history', replyTimeoutMs, () => fakeOpenCode.listRequests('GET', '/session/status').length > looksBefore);
  return { driver, text, letPost };
}

/** The message never reached the server, and the topic was told so `expected` times. */
async function assertToldNotRead({ driver, text }: HeldMessage, expected: number): Promise<void> {
  const countTold = (): number => driver.listMessages().filter((message) => message.text === notReadLine).length;
  // The bot sends this line without waiting for it, so a command's reply may overtake it.
  await getCharness().waitFor('the line that the message did not reach the agent', replyTimeoutMs, () => countTold() >= expected);
  // A further one would be in the send pacer by now: a reply sent after it proves that none is on its way.
  await driver.sendAndAwaitReply('/version', 'Charness');
  assert.equal(countTold(), expected);
  assert.ok(!fakeOpenCode.prompts.some((prompt) => prompt.text.includes(text)), 'the message never reached the server');
}

/**
 * The person picks `sessionId` in `/sessions`. The message's wait ends once the pick is over (`isWaitingAfterPick`), or while the picked
 * conversation is being opened, the moment in which the topic holds none; then the pick goes on, or fails.
 */
async function pickSession({ driver, letPost }: HeldMessage, { threadId, folder, isPickFailing, isWaitingAfterPick }: (typeof pickTopics)[number], sessionId: string): Promise<void> {
  fakeTelegram.pushOperatorMessage(threadId, '/sessions');
  const list = await driver.waitForMessage('the session list', (message) => driver.getKeyboardData(message).flat().includes('resume_0'));
  const sessionPath = `/session/${sessionId}`;
  const opensBefore = fakeOpenCode.listRequests('GET', sessionPath).length;
  let letOpen = (): void => {};
  fakeOpenCode.holdNextRequest('GET', new RegExp(`^${sessionPath}$`), new Promise((resolve) => { letOpen = () => resolve(isPickFailing ? 500 : null); }));
  await driver.tapAndAwaitAnswer(list, `resume_${listFolderSessionIds(folder).indexOf(sessionId)}`);
  await getCharness().waitFor('the picked conversation to be opened', replyTimeoutMs, () => fakeOpenCode.listRequests('GET', sessionPath).length > opensBefore);
  const endWait = async (): Promise<void> => {
    const stopsBefore = countLogLines(promptStoppedLogLine);
    letPost();
    await getCharness().waitFor('the message to be given up', replyTimeoutMs, () => countLogLines(promptStoppedLogLine) > stopsBefore);
  };
  if (!isWaitingAfterPick) await endWait();
  letOpen();
  const outcome = isPickFailing ? enDict['session.resume_failed'].split('{error}')[0] : enDict['session.resumed'];
  await driver.waitForMessage('the pick to be over', (message) => message.text.startsWith(outcome));
  if (isWaitingAfterPick) await endWait();
}

/** The person moves the topic to Claude and confirms it; resolves with the question, which turns into the outcome. */
async function moveToClaude(driver: TopicDriver): Promise<FakeTelegramMessage> {
  const question = await driver.sendAndAwaitReply('/claude', 'Switch this topic from OpenCode to');
  await driver.tapAndAwaitAnswer(question, driver.getButtonData(question, enDict['handover.continueButton']));
  return question;
}

describe('/interrupt on an OpenCode topic end to end: built charness, fake Bot API, fake OpenCode', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-ocinterrupt-', [interruptTopic, ...endTopics, ...pickTopics, ...moveTopics, brokenMoveTopic].map(({ folder }) => folder), getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, interruptTopic.threadId, replyTimeoutMs);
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

  it('boots, binds the topic and starts an OpenCode session; a turn is in flight and has streamed some words', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${interruptTopic.folder}`, `Bound to \`${interruptTopic.folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    await sendPrompt('STEER-1 write the parser');
    const sessionId = getTopicSessionId();
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_a1', 'Reading the parser sources…');
    await topic.waitForMessage('the words streamed so far', (message) => message.text.includes('Reading the parser sources'));
  });

  it('/interrupt aborts the generation: the turn ends and the topic is told nothing more — no «Aborted» error, no refusal', async () => {
    const sessionId = getTopicSessionId();
    const callsBefore = fakeTelegram.calls.length;
    await interruptWith('/interrupt', sessionId);
    await openLimitsBoard(fakeTelegram, topic, interruptTopic.threadId);
    assert.deepEqual(listSentLines(callsBefore), [], 'the interrupt posts no line of its own: the turn simply stops');
    assertCommandNotForwarded('/interrupt');
    const everyBotText = topic.listMessages().map((message) => message.text).join('\n');
    assert.ok(!everyBotText.includes(notSupportedLine), 'the command is supported on OpenCode');
    assert.ok(!everyBotText.includes(abortedErrorFragment), 'the abort is not reported as an error');
  });

  it('the next message steers the agent: it reaches the same session, and the answer is a new message beside the interrupted one', async () => {
    const sessionId = getTopicSessionId();
    const sessionsBefore = fakeOpenCode.sessions.size;
    await sendPrompt('STEER-2 do the lexer instead');
    assert.equal(fakeOpenCode.sessions.size, sessionsBefore, 'no new session: the conversation stays');
    assert.deepEqual(listPromptLabels(sessionId), ['STEER-1', 'STEER-2']);

    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_a2', 'Switching to the lexer.');
    const answer = await topic.waitForMessage('the answer to the new message', (message) => message.text.includes('Switching to the lexer.'));
    fakeOpenCode.emitSessionIdle(sessionId);
    const interrupted = topic.listMessages().find((message) => message.text.includes('Reading the parser sources'));
    assert.ok(interrupted, 'the interrupted turn\'s words are still on screen');
    assert.notEqual(answer.message_id, interrupted.message_id, 'the answer is a new message');
    assert.ok(!interrupted.text.includes('Switching to the lexer.'), 'the interrupted turn\'s message was not overwritten');
  });

  it('the older /esc interrupts the same way', async () => {
    const sessionId = getTopicSessionId();
    await sendPrompt('STEER-3 compile it');
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_a3', 'Compiling the module…');
    await topic.waitForMessage('the words streamed so far', (message) => message.text.includes('Compiling the module'));
    const callsBefore = fakeTelegram.calls.length;
    await interruptWith('/esc', sessionId);
    await openLimitsBoard(fakeTelegram, topic, interruptTopic.threadId);
    assert.deepEqual(listSentLines(callsBefore), []);
    assertCommandNotForwarded('/esc');
  });

  it('an interrupt before the turn produced anything is not taken for a session that ran nothing: the prompt is not replayed', async () => {
    const sessionId = getTopicSessionId();
    await sendPrompt('STEER-4 start over');
    fakeOpenCode.emitSessionBusy(sessionId);
    const promptLabelsBefore = listPromptLabels(sessionId);
    const sessionsBefore = fakeOpenCode.sessions.size;
    const callsBefore = fakeTelegram.calls.length;
    await interruptWith('/interrupt', sessionId);
    await openLimitsBoard(fakeTelegram, topic, interruptTopic.threadId);
    assert.deepEqual(listSentLines(callsBefore), [], 'no «recovering» notice');
    assert.ok(!topic.listMessages().some((message) => message.text === enDict['agent.session_recovering']), 'the wedge recovery did not run');
    assert.deepEqual(listPromptLabels(sessionId), promptLabelsBefore, 'the interrupted prompt was not sent again');
    assert.equal(fakeOpenCode.sessions.size, sessionsBefore, 'no fresh session');
  });

  it('a turn that asked a question: /interrupt aborts the turn, and the question stays open — it can still be answered', async () => {
    const sessionId = getTopicSessionId();
    await sendPrompt('STEER-5 pick a lexer');
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_a5', 'I need a decision.');
    fakeOpenCode.emitQuestionAsked(sessionId, questionRequestId, [{ question: questionText, header: questionHeader, options: questionOptionLabels.map((label) => ({ label })) }]);
    const bubble = await topic.waitForMessage('the question with its buttons', (message) => message.text.includes(questionText));
    const [[firstOption], ...otherOptions] = topic.getKeyboardData(bubble);
    assert.ok(firstOption.startsWith('qs_') && otherOptions.length === 1, 'the options are buttons');
    await getCharness().waitFor('the agent to be told to go on', replyTimeoutMs, () => fakeOpenCode.listRequests('POST', `/question/${questionRequestId}/reply`).length > 0);
    await getCharness().waitFor('the question to be pinned', replyTimeoutMs, () => fakeTelegram.listPinnedMessageIds().includes(bubble.message_id));

    await interruptWith('/interrupt', sessionId);
    assert.deepEqual(fakeOpenCode.listRequests('POST', `/question/${questionRequestId}/reject`), [], 'nothing is rejected: the agent does not stand on it');
    assert.deepEqual(topic.getKeyboardData(bubble), [[firstOption], ...otherOptions], 'the buttons stay');
    assert.ok(fakeTelegram.listPinnedMessageIds().includes(bubble.message_id), 'and the pin');

    const promptsBefore = fakeOpenCode.prompts.length;
    assert.equal(await topic.tapAndAwaitAnswer(bubble, firstOption), questionOptionLabels[0]);
    await getCharness().waitFor('the answer to reach the session', replyTimeoutMs, () => fakeOpenCode.prompts.length > promptsBefore);
    assert.ok(fakeOpenCode.prompts[promptsBefore].text.includes(`Question: ${questionText}\nAnswer: ${questionOptionLabels[0]}\n`), fakeOpenCode.prompts[promptsBefore].text);
    // The late answer starts a new turn. An idle without assistant activity asks the bot to recover a wedged session.
    const idlesBefore = countLogLines(sessionIdleLogLine);
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_a5_choice', 'I will write the hand-written lexer.');
    fakeOpenCode.emitSessionIdle(sessionId);
    await topic.waitForMessage('the reply to the choice', (message) => message.text.includes('I will write the hand-written lexer.'));
    await getCharness().waitFor('the choice turn to finish before /sleep', replyTimeoutMs, () => countLogLines(sessionIdleLogLine) > idlesBefore);
    assert.equal(fakeOpenCode.prompts.length, promptsBefore + 1, 'the choice did not trigger a replay');
  });

  it('a message to a sleeping topic stopped before it was posted: the topic says once that it did not reach the agent (TGC-115)', async () => {
    const sessionId = getTopicSessionId();
    await topic.sendAndAwaitReply('/sleep', enDict['sleep.resultTitleText']);
    let answerHistory = (): void => {};
    // The first prompt of a resumed conversation looks at its history before it is posted: `/esc` comes during that look.
    fakeOpenCode.holdNextRequest('GET', /^\/session\/status$/, new Promise<null>((resolve) => { answerHistory = () => resolve(null); }));
    const looksBefore = fakeOpenCode.listRequests('GET', '/session/status').length;
    const callsBefore = fakeTelegram.calls.length;
    const abortsBefore = countAborts(sessionId);
    fakeTelegram.pushOperatorMessage(interruptTopic.threadId, 'STEER-6 what is left?');
    await getCharness().waitFor('the bot to look at the history', replyTimeoutMs, () => fakeOpenCode.listRequests('GET', '/session/status').length > looksBefore);
    fakeTelegram.pushOperatorMessage(interruptTopic.threadId, '/esc');
    await getCharness().waitFor('/esc to abort the session', replyTimeoutMs, () => countAborts(sessionId) > abortsBefore);
    answerHistory();
    await getCharness().waitFor('the line that the message did not reach the agent', replyTimeoutMs, () => listSentLines(callsBefore).length > 0);
    await openLimitsBoard(fakeTelegram, topic, interruptTopic.threadId);
    assert.deepEqual(listSentLines(callsBefore), [notReadLine]);

    const callsBeforeNext = fakeTelegram.calls.length;
    await sendPrompt('STEER-7 and now?');
    assert.deepEqual(listPromptLabels(sessionId).slice(-2), ['STEER-5', 'STEER-7'], 'the stopped message never reached the server');
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_a7', 'Only the tests.');
    await topic.waitForMessage('the answer', (message) => message.text.includes('Only the tests.'));
    fakeOpenCode.emitSessionIdle(sessionId);
    assert.deepEqual(listSentLines(callsBeforeNext), ['Only the tests.'], 'a message the agent got is not called lost');
  });

  for (const endTopic of endTopics) {
    it(`${endTopic.command} over a message not posted yet, /verbosity ${endTopic.view}: the topic says once that it did not reach the agent`, async () => {
      const held = await holdMessageBeforePost(endTopic);
      await held.driver.sendAndAwaitReply(endTopic.command, endTopic.command === '/quit' ? 'stopped' : 'ready in');
      held.letPost();
      await assertToldNotRead(held, 1);
    });
  }

  for (const pickTopic of pickTopics) {
    it(`/sessions over a message not posted yet, /verbosity ${pickTopic.view}, picking ${pickTopic.picked}: the topic says once that it did not reach the agent`, async () => {
      const held = await holdMessageBeforePost(pickTopic);
      await pickSession(held, pickTopic, listFolderSessionIds(pickTopic.folder)[0]);
      await assertToldNotRead(held, 1);
      assert.ok(!held.driver.listMessages().some((message) => message.text.includes(held.text)), 'nor is it shown as said in the picked conversation');
      await assertOnceSaved(() => {
        const { openRequests = {} } = readPersistedState(getLayout());
        assert.ok(!Object.values(openRequests).some((request) => request.prompt?.includes(held.text)), 'no request waits for an answer to it');
      });
    });
  }

  for (const moveTopic of moveTopics) {
    it(`a move to Claude over a${moveTopic.isMessageLong ? ' long' : ''} message not posted yet, /verbosity ${moveTopic.view}: the hand-over carries it once, and nobody is asked to send it again`, async () => {
      const handOversBefore = listBridgePrompts(getLayout()).length;
      const held = await holdMessageBeforePost(moveTopic);
      const question = await moveToClaude(held.driver);
      await getCharness().waitFor('the hand-over to reach Claude', claudeStartTimeoutMs, () => listBridgePrompts(getLayout()).length > handOversBefore);
      const handOver = listBridgePrompts(getLayout())[handOversBefore];
      assert.equal(handOver.text.split(held.text).length - 1, 1, handOver.text);
      await held.driver.waitForMessageText('the move to be over', question, (text) => text.startsWith('🔁 Switched this topic to'));
      held.letPost();
      await assertToldNotRead(held, 0);
    });
  }

  it('a move to a Claude that does not start, over a message not posted yet: the topic says once that it did not reach the agent', async () => {
    const held = await holdMessageBeforePost(brokenMoveTopic);
    breakFakeClaude(getLayout());
    try {
      const question = await moveToClaude(held.driver);
      await getCharness().waitFor('the move to be told as failed', claudeStartTimeoutMs, () => (held.driver.listMessages().find((message) => message.message_id === question.message_id)?.text ?? '').includes(enDict['backendSwitch.agentNotStarted']));
      held.letPost();
      await assertToldNotRead(held, 1);
    } finally {
      writeFakeClaudeLauncher(getLayout(), null);
    }
  });
});
