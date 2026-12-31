/**
 * @description The message of the agent's question stays in the topic whatever happens to it, at PROCESS level: the BUILT charness
 * started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`,
 * with the fake `claude` (`jiraE2e/fakeClaude.ts`, mode `ask`) putting a real `AskUserQuestion` to the topic. In order:
 *
 *   boot → the topic is bound → `/claude`
 *   → a post Telegram never answers: it is not posted a second time, and its button still answers
 *   → what the agent said before its question stands above it, what it says after goes below, and the question is not put again under that
 *   → the narration the agent streamed as thinking right before its question (Claude Code's `updates` thinking display): it
 *     stands in the topic above the question, whole and not deleted, and is still there after the answer
 *   → `/clear_messages` deletes the question's message: it is posted again and pinned, and a reply to the new one answers
 *   → `/esc` leaves the question open; the next tap answers it
 *   → a close whose edit Telegram refuses to apply to the text (too long): the buttons are taken off all the same
 *   → a close whose HTML Telegram cannot parse: the question is kept as plain text, without tags
 *   → a question so long that its answer note does not fit under it: the option descriptions are left out, the answer shows
 *   → an option whose description only repeats its label: the label is printed once, the option whose description says more
 *     keeps it — in the question as posted and as it stays after the answer
 *   → the agent's process dies with the question open: the question stays open, and a tap brings the conversation back with the answer
 *   → `/quit`, then leaving the folder: a «not answered» note in place of the buttons, the pin gone
 *
 * How a question is asked, answered and closed otherwise is in `questionSetAsideE2e.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import {
  fakeAskLongDescription,
  fakeAskQuestion,
  fakeAskRepeatDescriptions,
  fakeClaudeLogFileNames,
  fakeAskWentOnTurnText,
  fakeNarrateToken,
  fakeNarrationText,
  fakeQuestionVariantToken,
  getFakeAskQuestionText,
  type FakeClaudePrompt,
} from './jiraE2e/fakeClaudeContract';
import { enDict } from '../i18n/en';
import { bindLeaveCurrentCallback } from '../connectors/telegram/bindPicker';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  IsolatedCharness,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { firstAskedQuestion } from './e2e/openQuestionFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';

const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;

/**
 * The deadline of one Bot API call of the topic's send queue (production: 30 s): a call the fake never answers
 * settles as «outcome unknown» this long after it started. 
 */
const sendOperationDeadlineMs = 15_000;
/** The bot's log line for a send whose outcome is unknown (`bot.ts` `replyToThreadDetailed`). */
const unknownSendLogLine = 'got no answer from the Bot API in time';

const unansweredNote = enDict['agent.question_unanswered_note'];
const buildAnsweredNote = (answer: string): string => enDict['agent.question_answered_note'].replace('{answer}', answer);

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let agentTopic: TopicDriver;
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

/** Lay out a fresh instance and its fake Bot API. */
async function setUpInstance(): Promise<void> {
  if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
  layout = createIsolatedInstanceLayout('charness-qkept-', [projectFolder], getFlowDeadlineMs());
  defaultTmuxSessionsBefore = listTmuxSessions([]);

  process.on('exit', removeInstanceSync);
  process.once('SIGINT', exitOnSignal);
  process.once('SIGTERM', exitOnSignal);

  fakeTelegram = new FakeTelegram({ botUser, operator, group });
  topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
  agentTopic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, agentStartTimeoutMs);
  const apiRoot = await fakeTelegram.start();
  writeInstanceEnvFile(layout, {
    TELEGRAM_BOT_TOKEN: fakeBotToken,
    TELEGRAM_API_ROOT: apiRoot,
    ALLOWED_GROUP_ID: group.id.toString(),
    CHAT_MODE: 'group',
    DATA_DIR: layout.dataDir,
    WORK_ROOT: layout.workRoot,
    TMUX_TMPDIR: layout.tmuxTmpDir,
    CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
    // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
    OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
    SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
    ...getTelegramFlowTestTimingsEnv({ telegramSendOperationDeadlineMs: sendOperationDeadlineMs }),
  });
}

async function tearDownInstance(): Promise<void> {
  await charness?.stop();
  removeInstanceSync();
  await fakeTelegram?.stop();
  process.off('exit', removeInstanceSync);
  process.off('SIGINT', exitOnSignal);
  process.off('SIGTERM', exitOnSignal);
  assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
}

/** Start charness on the instance, bind the topic to the project folder and start the fake agent in it. */
async function bootBindAndStartAgent(): Promise<void> {
  charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
  await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
  await startAgentSession();
}

/** The user messages the fake agent read that carried `label`. */
function getAgentPrompts(label: string): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes(label));
}

/** The messages with an answer that the agent read, in order. */
function getDeliveredAnswers(): FakeClaudePrompt[] {
  return getAgentPrompts('[Answer to your question asked ');
}

/** The agent reads `answer` after the `answersBefore` answers it had read already. */
async function waitForDeliveredAnswer(answer: string, answersBefore: number): Promise<void> {
  await getCharness().waitFor(`the agent to read the answer «${answer.slice(0, 40)}»`, agentStartTimeoutMs, () => getDeliveredAnswers().length > answersBefore);
  assert.ok(getDeliveredAnswers()[answersBefore].text.includes(`\nAnswer: ${answer}\n`), getDeliveredAnswers()[answersBefore].text);
}

/** The next variant of the question the fake agent asks: one that repeats a question still open would not be posted. */
let nextQuestionVariant = 1;

/**
 * Put the question (`ask` mode, or `mode`): resolves its message once it carries the option buttons. `isNarrated`: the fake first
 * streams its narration to the user in a thinking block (`fakeNarrateToken`).
 */
async function askQuestion(promptLabel: string, mode: 'ask' | 'ask-long' | 'ask-repeat' = 'ask', isNarrated = false): Promise<FakeTelegramMessage> {
  const variant = nextQuestionVariant;
  nextQuestionVariant += 1;
  const questionText = getFakeAskQuestionText(variant);
  const sentMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `${promptLabel} [fake:${mode}]${isNarrated ? ` ${fakeNarrateToken}` : ''} ${fakeQuestionVariantToken(variant)} ask me something`);
  return topic.waitForMessage(`the question of ${promptLabel}`, (message) => message.message_id > sentMessageId && message.text.includes(questionText) && getOptionButtons(message).length > 0);
}

/** Ask, and wait until the question is pinned and the agent went on after it: from here nothing of this turn is on its way. */
async function askAndGoOn(promptLabel: string, mode: 'ask' | 'ask-long' | 'ask-repeat' = 'ask', isNarrated = false): Promise<FakeTelegramMessage> {
  const question = await askQuestion(promptLabel, mode, isNarrated);
  await waitForPinned(question);
  await agentTopic.waitForMessage('the agent going on after its question', (message) => message.message_id > question.message_id && message.text.includes(fakeAskWentOnTurnText));
  return question;
}

/** The data of the option buttons `message` carries now, in order. */
function getOptionButtons(message: FakeTelegramMessage): string[] {
  return topic.getKeyboardData(fakeTelegram.getMessage(message.message_id) ?? message).flat().filter((data) => data.startsWith('qs_'));
}

async function tapOption(question: FakeTelegramMessage, optionIndex: 0 | 1): Promise<void> {
  await topic.tapAndAwaitAnswer(question, getOptionButtons(question)[optionIndex]);
}

function assertStillOpen(question: FakeTelegramMessage): void {
  assert.equal(getOptionButtons(readKeptMessage(question)).length, 2, 'the question keeps its buttons');
  assert.ok(fakeTelegram.listPinnedMessageIds().includes(question.message_id), 'and its pin');
}

/** The question message as the topic holds it NOW: it must exist and not be deleted. */
function readKeptMessage(message: FakeTelegramMessage): FakeTelegramMessage {
  const current = fakeTelegram.getMessage(message.message_id);
  assert.ok(current && !current.isDeleted, `message ${message.message_id} is still in the topic`);
  return current;
}

/** The topic's messages that carry the narration of a `[fake:narrate]` turn and are still there (a deleted one is not listed). */
function listNarrationMessages(): FakeTelegramMessage[] {
  return fakeTelegram.listBotMessages(topicThreadId).filter((message) => message.text.includes(fakeNarrationText));
}

/** The question stays as asked: header, question and EVERY option, then `note` — and no buttons. */
function assertQuestionKeptWithNote(message: FakeTelegramMessage, note: string): void {
  const current = readKeptMessage(message);
  for (const part of [firstAskedQuestion.header, firstAskedQuestion.question, ...firstAskedQuestion.labels]) {
    assert.ok(current.text.includes(part), `the question's «${part.slice(0, 40)}…» stays: ${current.text}`);
  }
  assert.ok(current.text.endsWith(`\n\n${note}`), `the text ends with the note «${note.slice(0, 60)}»: ${current.text.slice(-120)}`);
  assert.equal(current.reply_markup, undefined, 'the buttons are gone');
}

async function waitForUnpinned(message: FakeTelegramMessage): Promise<void> {
  await getCharness().waitFor(`message ${message.message_id} to be unpinned`, replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(message.message_id));
}

/** The question is put to the topic pinned (one notification). */
async function waitForPinned(message: FakeTelegramMessage): Promise<void> {
  await getCharness().waitFor(`message ${message.message_id} to be pinned`, replyTimeoutMs, () => fakeTelegram.listPinnedMessageIds().includes(message.message_id));
}

/** The question ends as «not answered»: the note in place of its buttons, no pin. */
async function assertEndsNotAnswered(question: FakeTelegramMessage): Promise<void> {
  await topic.waitForMessageText('the note under the question', question, (text) => text.endsWith(`\n\n${unansweredNote}`));
  assertQuestionKeptWithNote(question, unansweredNote);
  await waitForUnpinned(question);
}

/** The question is answered with `answer`: shown under it, no buttons, no pin, and the agent read it. */
async function assertEndsAnswered(question: FakeTelegramMessage, answer: string, answersBefore: number): Promise<void> {
  await topic.waitForMessageText('the answer under the question', question, (text) => text.endsWith(buildAnsweredNote(answer)));
  assertQuestionKeptWithNote(question, buildAnsweredNote(answer));
  await waitForUnpinned(question);
  await waitForDeliveredAnswer(answer, answersBefore);
}

/** A new session after the previous one was stopped: the topic is bound, so `/claude` starts it. */
async function startAgentSession(): Promise<void> {
  await agentTopic.sendAndAwaitReply('/claude', 'ready in');
}

/** A promise the test settles itself: the moment a held Bot API response is let go. */
function createRelease(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe('The message of a question stays in the topic whatever happens to it, end to end: built charness, fake Bot API', () => {
  before(setUpInstance);

  after(tearDownInstance);

  it('boots Telegram-only against the fake Bot API, binds the topic and starts the fake agent', async () => {
    await bootBindAndStartAgent();
  });

  it('a question whose post Telegram never answers is NOT posted again: it may already be in the topic, and its button answers it', async () => {
    // The fake Bot API takes the question's post and never answers it; at the send queue's deadline its outcome is unknown.
    const neverAnswered = createRelease();
    const isQuestionPost = (payload: Record<string, unknown>): boolean => String(payload.text).includes(fakeAskQuestion.question);
    fakeTelegram.holdNextResponse('sendMessage', neverAnswered.promise, isQuestionPost);
    try {
      const unknownLinesBefore = getCharness().output.split(unknownSendLogLine).length;
      const sendsBefore = fakeTelegram.listCalls('sendMessage').length;
      const question = await askQuestion('KEPTHUNG-1');
      await getCharness().waitFor('the question\'s post to time out', sendOperationDeadlineMs + replyTimeoutMs, () => getCharness().output.split(unknownSendLogLine).length > unknownLinesBefore);
      // The agent goes on all the same, and its text is a barrier: a second copy of the question would be among the sends ahead of it.
      await agentTopic.waitForMessage('the agent going on', (message) => message.message_id > question.message_id && message.text.includes(fakeAskWentOnTurnText));
      assert.equal(fakeTelegram.listCalls('sendMessage').slice(sendsBefore).filter((call) => isQuestionPost(call.payload)).length, 1, 'the question was posted once');

      const answersBefore = getDeliveredAnswers().length;
      await tapOption(question, 0);
      await assertEndsAnswered(question, fakeAskQuestion.shortOptionLabel, answersBefore);
    } finally {
      neverAnswered.release();
    }
  });

  it('what the agent said before its question stands above it, what it says after goes below — and the question is posted once and stays where it is', async () => {
    // The fake streams `Working on <label>.` and puts the question within milliseconds: the text is still unread by the bot's tail
    // poll or in the adapter's batch window when the question event comes, so the question would overtake it.
    const sendsBefore = fakeTelegram.listCalls('sendMessage').length;
    const question = await askAndGoOn('KEPTORDER-1');
    // A second turn's text below the open question changes nothing either.
    fakeTelegram.pushOperatorMessage(topicThreadId, 'KEPTBELOW-1 [fake:answer] something else meanwhile');
    await agentTopic.waitForMessage('the text of the next turn', (message) => message.message_id > question.message_id && message.text.includes('KEPTBELOW-1'));
    const sentTexts = fakeTelegram.listCalls('sendMessage').slice(sendsBefore).map((call) => String(call.payload.text));
    const streamTextIndex = sentTexts.findIndex((text) => text.includes('Working on KEPTORDER-1'));
    const questionIndex = sentTexts.findIndex((text) => text.includes(fakeAskQuestion.question));
    assert.ok(streamTextIndex >= 0, 'the stream text was sent');
    assert.ok(questionIndex > streamTextIndex, `the question (send ${questionIndex}) was sent after the stream text (send ${streamTextIndex})`);
    assert.equal(sentTexts.filter((text) => text.includes(fakeAskQuestion.question)).length, 1, 'the question was posted once');
    assertStillOpen(question);
    const answersBefore = getDeliveredAnswers().length;
    await tapOption(question, 0);
    await assertEndsAnswered(question, fakeAskQuestion.shortOptionLabel, answersBefore);
  });

  it('the narration the agent streamed as thinking right before its question stands in the topic above it, whole, and stays after the answer', async () => {
    // The fake streams `fakeNarrationText` the way the CLI streams the model's narration to the user under the `updates` thinking
    // display: in a THINKING block. The topic's default thinking display shows thinking only as a «•••» placeholder that is deleted
    // once the next output lands, so a narration read as thinking would be no message here (`listBotMessages` leaves deleted ones out).
    const question = await askAndGoOn('KEPTNARRATE-1', 'ask', true);
    // The narration lands before the question is posted; on failure the topic's messages show what stood there instead.
    await getCharness().waitFor('the narration to stand in the topic', replyTimeoutMs, () => listNarrationMessages().length > 0).catch((error: unknown) => {
      const shown = fakeTelegram.listAllMessages().map((message) => `${message.message_id}${message.isDeleted ? ' (deleted)' : ''}: ${message.text.slice(0, 120)}`);
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nthe topic's messages:\n${shown.join('\n')}`);
    });
    const [narration] = listNarrationMessages();
    assert.ok(narration.message_id < question.message_id, `the narration (${narration.message_id}) stands above the question (${question.message_id})`);

    const answersBefore = getDeliveredAnswers().length;
    await tapOption(question, 0);
    await assertEndsAnswered(question, fakeAskQuestion.shortOptionLabel, answersBefore);
    assert.ok(readKeptMessage(narration).text.includes(fakeNarrationText), 'the narration is still in the topic after the answer');
  });

  it('/clear_messages deletes the question\'s message: the question is posted again, pinned, and a reply to the one on screen answers it', async () => {
    const question = await askAndGoOn('KEPT-CLEAR');
    const answersBefore = getDeliveredAnswers().length;

    fakeTelegram.pushOperatorMessage(topicThreadId, '/clear_messages');
    const again = await topic.waitForMessage('the question posted again after the clean-up', (message) =>
      message.message_id > question.message_id && message.text.includes(fakeAskQuestion.question) && getOptionButtons(message).length > 0);
    assert.equal(fakeTelegram.getMessage(question.message_id)?.isDeleted, true, 'precondition: the clean-up deleted the question');
    await waitForPinned(again);

    fakeTelegram.pushOperatorMessage(topicThreadId, '2', { replyToMessageId: again.message_id });
    await assertEndsAnswered(again, fakeAskQuestion.longOptionLabel, answersBefore);
  });

  it('/esc stops the agent, not the question: it stays open, and the next tap answers it', async () => {
    const question = await askAndGoOn('KEPT-ESC');
    const answersBefore = getDeliveredAnswers().length;
    fakeTelegram.pushOperatorMessage(topicThreadId, '/esc');
    // A barrier: the reply to a later command comes after whatever `/esc` did to the topic.
    await topic.sendAndAwaitReply('/status', 'Folder:');
    assertStillOpen(question);
    await tapOption(question, 0);
    await assertEndsAnswered(question, fakeAskQuestion.shortOptionLabel, answersBefore);
  });

  it('a close whose edit Telegram refuses to apply to the text: the buttons are taken off all the same', async () => {
    const question = await askAndGoOn('KEPT-REFUSED');
    const answersBefore = getDeliveredAnswers().length;
    const answeredNote = buildAnsweredNote(fakeAskQuestion.shortOptionLabel);
    // «message is too long» is what an over-long question plus its note gets: not a parse error, so the text is not tried again.
    fakeTelegram.failNextCall('editMessageText', 'Bad Request: message is too long', (payload) => String(payload.text).endsWith(answeredNote));

    await tapOption(question, 0);
    await getCharness().waitFor('the buttons to be taken off', replyTimeoutMs, () => readKeptMessage(question).reply_markup === undefined);
    const current = readKeptMessage(question);
    assert.ok(current.text.includes(fakeAskQuestion.question) && !current.text.endsWith(answeredNote), `the text is as it was: ${current.text.slice(-80)}`);
    await waitForUnpinned(question);
    await waitForDeliveredAnswer(fakeAskQuestion.shortOptionLabel, answersBefore);
  });

  it('a close whose HTML Telegram cannot parse: the question is kept as plain text, without tags', async () => {
    const question = await askAndGoOn('KEPT-PLAIN');
    const answersBefore = getDeliveredAnswers().length;
    fakeTelegram.failNextCall('editMessageText', "Bad Request: can't parse entities: Can't find end of the entity starting at byte offset 12", (payload) => payload.parse_mode === 'HTML' && String(payload.text).endsWith(buildAnsweredNote(fakeAskQuestion.shortOptionLabel)));

    await tapOption(question, 0);
    await assertEndsAnswered(question, fakeAskQuestion.shortOptionLabel, answersBefore);
    assert.ok(!readKeptMessage(question).text.includes('<b>'), `plain text: no bold mark is left: ${readKeptMessage(question).text}`);
  });

  it('a question so long that its answer note does not fit under it: the option descriptions are left out and the answer still shows', async () => {
    const question = await askAndGoOn('KEPT-LONG', 'ask-long');
    assert.ok(question.text.length > 3500 && question.text.length <= 4096, `precondition: the question fills a message: ${question.text.length} characters`);
    assert.ok(question.text.length + buildAnsweredNote(fakeAskQuestion.longOptionLabel).length > 4096, 'precondition: and has no room for the answer note');

    const answersBefore = getDeliveredAnswers().length;
    await tapOption(question, 1);
    await assertEndsAnswered(question, fakeAskQuestion.longOptionLabel, answersBefore);
    const current = readKeptMessage(question);
    assert.ok(current.text.length <= 4096, `the closed text fits a message: ${current.text.length}`);
    assert.ok(!current.text.includes(fakeAskLongDescription), 'the long descriptions are what was left out');
  });

  it('an option whose description only repeats its label shows the label once; the option whose description says more keeps it, also after the answer', async () => {
    const question = await askAndGoOn('KEPT-REPEAT', 'ask-repeat');

    const lines = question.text.split('\n');
    const shortOptionIndex = lines.indexOf(`1. ${fakeAskQuestion.shortOptionLabel}`);
    assert.notEqual(shortOptionIndex, -1, `the first option is listed: ${question.text}`);
    assert.ok(lines[shortOptionIndex + 1].startsWith('2. '), `no line repeats the first label under it: ${question.text}`);
    assert.ok(!question.text.toLowerCase().includes(fakeAskRepeatDescriptions.repeatingLabel), `the repeating description is not printed: ${question.text}`);
    assert.equal(lines.at(-1), `   ${fakeAskRepeatDescriptions.saysMore}`, `the description that says more stays under its option: ${question.text}`);

    const answersBefore = getDeliveredAnswers().length;
    await tapOption(question, 0);
    await assertEndsAnswered(question, fakeAskQuestion.shortOptionLabel, answersBefore);
    assert.ok(readKeptMessage(question).text.startsWith(question.text), `the question stays as it was posted: ${readKeptMessage(question).text}`);
  });

  it('the agent\'s process dies with the question open: the question stays open, and a tap brings the conversation back with the answer', async () => {
    const question = await askAndGoOn('KEPT-DIED');
    const agentPid = getAgentPrompts('KEPT-DIED')[0]?.pid;
    assert.ok(agentPid !== undefined, 'the process that put the question');
    const answersBefore = getDeliveredAnswers().length;
    const messagesBefore = topic.listMessages().length;

    process.kill(agentPid, 'SIGKILL');
    await getCharness().waitFor('the topic to be told that the agent ended', replyTimeoutMs, () => topic.listMessages().length > messagesBefore);
    assertStillOpen(question);
    await tapOption(question, 0);
    await assertEndsAnswered(question, fakeAskQuestion.shortOptionLabel, answersBefore);
    assert.notEqual(getDeliveredAnswers()[answersBefore].pid, agentPid, 'a new process of the conversation read it');
  });

  it('/quit with the question open: the session is stopped, the question stays with the «not answered» note', async () => {
    const question = await askAndGoOn('KEPT-QUIT');
    fakeTelegram.pushOperatorMessage(topicThreadId, '/quit');
    await assertEndsNotAnswered(question);
    await startAgentSession();
  });

  it('leaving the folder with the question open: it stays with the same note, its buttons gone and its pin released', async () => {
    const question = await askAndGoOn('KEPT-LEAVE');
    const picker = await topic.sendAndAwaitReply('/bind', enDict['bind.current'].replace('{subdir}', projectFolder));
    await topic.tapAndAwaitAnswer(picker, bindLeaveCurrentCallback);
    await assertEndsNotAnswered(question);
  });
});
