/**
 * @description The mid-turn answer safety net at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with the fake `claude` as the agent
 * (json-stream backend) in a topic whose view has no requests. In each step a `[midturn-hold]` turn works, the person sends a second
 * message, the fake takes it into the RUNNING turn (an echo of it, as the real CLI does at a tool boundary) and answers it:
 *
 *   → in a text block only: the topic shows it, yet the bot writes ONE reminder line (only a delivered send or answer_request counts:
 *     plain text cannot be told from the narration of the work); the agent finds nothing left to answer, and the topic shows nothing more
 *   → in a text block that Telegram refuses, once the agent was told that the person has it: it is asked for the answer after all
 *   → two messages with the same short answer, the first answered in a text block and the second only after the reminder: the topic
 *     shows both answers
 *   → in a text block that speaks only of the task the turn began with: the reminder brings the answer nobody had given
 *   → through `send_messages_to_user` (no text): the topic shows it, no reminder
 *   → a short line written in one burst with the `send_messages_to_user` call (still in the adapter's batch window when the tool's status
 *     arrives), the send, then the turn goes on and closes with `Answered via MCP.` in two streamed parts (TGC-69): the topic shows the
 *     line, the answer and the turn's other text, never the phrase (the bot's log says it hid it); no reminder
 *   → only in a thinking block and a tool call (the live incident): the bot continues the conversation with ONE reminder line; the
 *     agent answers that reminder hidden again, and no second reminder follows after that silent reminder turn
 *   → the answer to the agent's own question, taken in by a running turn and answered in text only: no reminder
 *
 * And the turns of the topic whose text goes on after a tool call (`getFakeTurnStepsToken`), every message of the topic in order:
 *
 *   → text, a send of two messages, text · text, an album, text · text, a tool that ends before the bot could post its status line, text:
 *     each text is a message of its own, below what came before it
 *   → a text streamed in two parts with a pause and no tool in between stays ONE message
 *   → a turn that leaves a background task running and ends — on a send with `end_turn`, on a send and the hidden closing phrase, on plain
 *     text —, then the turn Claude starts by itself when the task is over: its text is a message of its own, below all of the ended turn
 *   → a turn that thinks after or before its send and writes no text the topic shows (the hidden closing phrase; a send with `end_turn`):
 *     the «•••» line of its thinking goes with the turn's end, not with the next answer
 *   → a turn whose last sign is a tool's «🔧» line: the line goes with the turn's end; the «thought for» line and the tool's output that
 *     the topic's settings keep stay
 *   → a turn that thinks and asks at once: no «•••» line ever appears under the question; the «thought for» line the settings keep stands
 *     above it and outlives it
 *   → a turn that thinks twice under `/thinking full`: both thoughts stay, neither headed by the «•••» of work in progress
 *   → on Claude per turn, whose process stops right after the turn, a thought kept by `/thinking full` or `short` while Telegram is slow
 *     to take its message or its last edit: it stays, headed by its seconds
 *
 * The reminder is read where the agent reads it: the fake's log of the prompts it was written. Nothing leaves the machine.
 * The branches the flow cannot reach — an interrupted or failed turn, a message that opened the turn instead of joining it, the OpenCode
 * adapter — are `midTurnAnswerWatch.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeAnsweredPhraseParts, fakeAskQuestion, fakeClaudeBackgroundReleaseFileName, fakeClaudeLogFileNames, fakeEarlierTaskText, fakeTextBeforeSend, fakeMidTurnAnswerText, fakeMidTurnHoldToken, getFakeBackgroundTaskFinishedText, getFakeMidTurnAnswerToken, getFakeTurnStepsToken, type FakeMidTurnAnswer, type FakeTurnStep } from './jiraE2e/fakeClaudeContract';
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
import { makeSolidPng } from './e2e/solidPng';
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { claudeJsonStreamUsageLogPrefix } from '../adapters/claudeJsonStreamAdapter';
import { answeredViaMcpFinalText } from '../scheduler/sentReplyRule';
import { enDict } from '../i18n/en';
import { midTurnAnswerCheckPrompt, midTurnAnswerReminderPrompt } from '../utils/midTurnAnswerWatch';
import { checkIsMidTurnReminder } from './midTurnReminder';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const threadId = 121;
const topicKey = `${group.id}:${threadId}`;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const folder = 'mid-turn';
const replyTimeoutMs = 30 * 1000;
/** The images of the album step, in the project folder. */
const albumImageNames = ['shot-1.png', 'shot-2.png'];
/** Longer than the json-stream adapter's batch window (350 ms): the parts of a text on either side of it reach the bot as two outputs. */
const textPartsGapMs = 900;
/** What the topic shows while the agent thinks, at the default detail level. */
const thinkingLine = enDict['thinking.live'];
/** What `/thinking short` leaves of a thought, at any duration. */
const thoughtForLineRe = new RegExp(`^${enDict['thinking.thoughtForSeconds'].replace('{seconds}', '\\d+')}$`);
/** The line of a running tool, as the json-stream adapter writes it. */
const toolLine = '🔧 Bash';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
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

interface PromptRecord { text: string }

/** Every prompt the agent was written. */
function listPrompts(): string[] {
  return readJsonLines<PromptRecord>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).map((prompt) => prompt.text);
}

/** The reminder lines the agent was written, in either wording. */
function listReminderPrompts(): string[] {
  return listPrompts().filter(checkIsMidTurnReminder);
}

function countReminderPrompts(): number {
  return listReminderPrompts().length;
}

/** How many of the topic's turns ended: the json-stream adapter logs one usage line per `result` it read. */
function countEndedTurns(): number {
  return getCharness().output.split('\n').filter((line) => line.includes(`${claudeJsonStreamUsageLogPrefix}${topicKey}:`)).length;
}

/** How many of the topic's messages show the answer to a message sent mid-turn. */
function countAnswerMessages(): number {
  return topic.listMessages().filter((message) => message.text.includes(fakeMidTurnAnswerText)).length;
}

/**
 * Start a `[midturn-hold]` turn labelled `holdLabel`, send `messageLabel` into it once it works, and wait until that turn has ended.
 * Resolves how many turns of the topic had ended before it.
 */
async function runMidTurnExchange(holdLabel: string, messageLabel: string, answer: FakeMidTurnAnswer): Promise<number> {
  const endedTurnsBefore = countEndedTurns();
  fakeTelegram.pushOperatorMessage(threadId, `${holdLabel} ${fakeMidTurnHoldToken} a long task`);
  await topic.waitForMessage(`the ${holdLabel} turn to work`, (message) => message.text.includes(`Working on ${holdLabel}.`));
  fakeTelegram.pushOperatorMessage(threadId, `${messageLabel} ${getFakeMidTurnAnswerToken(answer)} what about this?`);
  await getCharness().waitFor(`the ${holdLabel} turn to end`, replyTimeoutMs, () => countEndedTurns() > endedTurnsBefore);
  return endedTurnsBefore;
}

/**
 * A plain message's turn, after the turn before it ended: a reminder that turn owed is written at its end, ahead of this message, so the
 * count read once this message is answered holds every reminder of the turn before.
 */
async function sendPlainMessageAfterTurn(label: string): Promise<void> {
  await topic.sendAndAwaitReply(`${label} a plain message`, `Working on ${label}.`);
}

/**
 * Run a turn that is exactly `steps`, and resolve every message the bot has in the topic from it, in the topic's order: its text, or
 * `(photo)`. A turn that leaves a background task running is followed by the one the task's end starts, once it is over. A next message's
 * reply lands after anything these turns could still have posted.
 */
async function runStepsTurn(label: string, steps: readonly FakeTurnStep[]): Promise<string[]> {
  const endedTurnsBefore = countEndedTurns();
  const promptMessageId = fakeTelegram.pushOperatorMessage(threadId, `${label} ${getFakeTurnStepsToken(steps)}`);
  await getCharness().waitFor(`the ${label} turn to end`, replyTimeoutMs, () => countEndedTurns() > endedTurnsBefore);
  if (steps.some((step) => 'backgroundTask' in step)) {
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeBackgroundReleaseFileName), '');
    await getCharness().waitFor(`the turn after the ${label} task to end`, replyTimeoutMs, () => countEndedTurns() > endedTurnsBefore + 1);
  }
  const nextReply = await topic.sendAndAwaitReply(`${label}9 a plain message`, `Working on ${label}9.`);
  return topic.listMessages()
    .filter((message) => message.message_id > promptMessageId && message.message_id < nextReply.message_id)
    .map((message) => (message.photo ? '(photo)' : message.text));
}

describe('An answer to a message sent mid-turn is never lost, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-midturn-', [folder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fs.mkdirSync(layout.fakeStateDir, { recursive: true });
    albumImageNames.forEach((name, index) => fs.writeFileSync(path.join(getLayout().workRoot, folder, name), makeSolidPng(index)));
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, threadId, replyTimeoutMs);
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
      ...getTelegramFlowTestTimingsEnv(),
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots, binds a topic in the stream view (no requests) and starts Claude', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/verbosity stream', 'This topic shows: Stream only');
    await topic.sendAndAwaitReply('/claude', 'ready in');
  });

  it('a message taken in mid-turn and answered in text only: the agent gets ONE reminder (plain text does not count); it finds nothing left to answer, and the topic shows the answer once', async () => {
    const remindersBefore = countReminderPrompts();
    const endedTurnsBefore = await runMidTurnExchange('MID-1', 'MID-2', 'text');
    await topic.waitForMessage('the answer in text', (message) => message.text.includes(fakeMidTurnAnswerText));
    await getCharness().waitFor('the reminder to reach the agent', replyTimeoutMs, () => countReminderPrompts() === remindersBefore + 1);
    // The reminder's turn ends; a next message then proves nothing more was written in between.
    await getCharness().waitFor('the reminder turn to end', replyTimeoutMs, () => countEndedTurns() >= endedTurnsBefore + 2);
    await sendPlainMessageAfterTurn('PLAIN-1');
    assert.equal(countReminderPrompts(), remindersBefore + 1, 'one reminder: the reminder\'s own turn is watched by nobody');
    assert.ok(listReminderPrompts().at(-1)?.includes(midTurnAnswerCheckPrompt), 'it says that the user has the text');
    assert.equal(countAnswerMessages(), 1);
  });

  it('an answer in text that Telegram refuses, after the agent was told that the user has it: the agent is asked for the answer after all, and the topic shows it once', async () => {
    const remindersBefore = countReminderPrompts();
    const answersBefore = countAnswerMessages();
    // Both tries of the bot: formatted, then plain.
    for (const _try of ['formatted', 'plain']) {
      fakeTelegram.failNextCall('sendMessage', 'Bad Request: the fake refuses this text', (payload) => String(payload.text).includes(fakeMidTurnAnswerText));
    }
    await runMidTurnExchange('MID-13', 'MID-14', 'text');
    await getCharness().waitFor('the answer to reach the topic', replyTimeoutMs, () => countAnswerMessages() > answersBefore);
    await sendPlainMessageAfterTurn('PLAIN-7');
    assert.deepEqual(listReminderPrompts().slice(remindersBefore).map((text) => (text.includes(midTurnAnswerCheckPrompt) ? 'check' : 'answer')), ['check', 'answer']);
    assert.equal(countAnswerMessages(), answersBefore + 1);
  });

  it('two messages taken in by one turn with the same short answer, the first answered in text and the second after the reminder: the topic shows both answers', async () => {
    const remindersBefore = countReminderPrompts();
    const answersBefore = countAnswerMessages();
    const endedTurnsBefore = countEndedTurns();
    fakeTelegram.pushOperatorMessage(threadId, `MID-9 ${fakeMidTurnHoldToken} a long task`);
    await topic.waitForMessage('the MID-9 turn to work', (message) => message.text.includes('Working on MID-9.'));
    fakeTelegram.pushOperatorMessage(threadId, `MID-10 ${getFakeMidTurnAnswerToken('text-two-questions')} may I merge?`);
    await getCharness().waitFor('the first answer to reach the topic', replyTimeoutMs, () => countAnswerMessages() === answersBefore + 1);
    fakeTelegram.pushOperatorMessage(threadId, 'MID-10b and deploy?');
    await getCharness().waitFor('the second answer to reach the topic', replyTimeoutMs, () => countAnswerMessages() === answersBefore + 2);
    await getCharness().waitFor('the reminder turn to end', replyTimeoutMs, () => countEndedTurns() >= endedTurnsBefore + 2);
    await sendPlainMessageAfterTurn('PLAIN-5');
    assert.equal(countReminderPrompts(), remindersBefore + 1, 'one reminder for both messages');
    assert.ok(listReminderPrompts().at(-1)?.includes(midTurnAnswerCheckPrompt), 'it says that the user has the first answer');
    assert.equal(countAnswerMessages(), answersBefore + 2);
  });

  it('a message taken in mid-turn while the closing text speaks only of the earlier task: the reminder brings the answer', async () => {
    const remindersBefore = countReminderPrompts();
    const answersBefore = countAnswerMessages();
    await runMidTurnExchange('MID-11', 'MID-12', 'text-earlier');
    await topic.waitForMessage('the text on the earlier task', (message) => message.text.includes(fakeEarlierTaskText));
    await getCharness().waitFor('the answer to reach the topic', replyTimeoutMs, () => countAnswerMessages() > answersBefore);
    await sendPlainMessageAfterTurn('PLAIN-6');
    assert.equal(countReminderPrompts(), remindersBefore + 1);
    assert.equal(countAnswerMessages(), answersBefore + 1);
  });

  it('a message taken in mid-turn and answered through send_messages_to_user: the topic shows it, the agent gets no reminder', async () => {
    const remindersBefore = countReminderPrompts();
    const answersBefore = countAnswerMessages();
    await runMidTurnExchange('MID-3', 'MID-4', 'send');
    await getCharness().waitFor('the sent answer to reach the topic', replyTimeoutMs, () => countAnswerMessages() > answersBefore);
    await sendPlainMessageAfterTurn('PLAIN-2');
    assert.equal(countReminderPrompts(), remindersBefore);
  });

  it('a short line written in one burst with the send, the send, then the turn closes with «Answered via MCP.» in two parts: the topic shows the line, the answer and the turn\'s other text, never the phrase; no reminder', async () => {
    const remindersBefore = countReminderPrompts();
    const answersBefore = countAnswerMessages();
    // `runMidTurnExchange` waits for the turn's own text («Working on MID-7.») to reach the topic: other text of the turn is shown.
    await runMidTurnExchange('MID-7', 'MID-8', 'send-phrase');
    await getCharness().waitFor('the sent answer to reach the topic', replyTimeoutMs, () => countAnswerMessages() > answersBefore);
    const lineMessage = await topic.waitForMessage('the line written right before the send', (message) => message.text.includes(fakeTextBeforeSend));
    const sentAnswer = [...topic.listMessages()].reverse().find((message) => message.text.includes(fakeMidTurnAnswerText));
    assert.ok(sentAnswer && lineMessage.message_id < sentAnswer.message_id, 'the line written before the send lands above the sent answer');
    // A next message's reply lands after anything the closing turn could still have posted.
    await sendPlainMessageAfterTurn('PLAIN-4');
    const phraseMessages = topic.listMessages().filter((message) => /answered via/i.test(message.text) || /^\W*MCP\W*$/i.test(message.text));
    assert.deepEqual(phraseMessages.map((message) => message.text), [], 'neither the phrase nor a part of it reached the topic');
    // The bot read both parts and hid them as one text.
    const hiddenLogLine = `[Bot] hid the agent's «Answered via MCP.» final text ${topicKey} (${fakeAnsweredPhraseParts.join('').length} chars)\n`;
    assert.ok(getCharness().output.includes(hiddenLogLine), 'the bot logs that it hid the phrase, both parts as one text');
    assert.equal(countReminderPrompts(), remindersBefore, 'the answer delivered through the tool counts: no reminder');
  });

  it('a message taken in mid-turn and answered only in hidden reasoning: ONE reminder line continues the conversation; its own silent turn brings no second', async () => {
    const remindersBefore = countReminderPrompts();
    const answersBefore = countAnswerMessages();
    const endedTurnsBefore = await runMidTurnExchange('MID-5', 'MID-6', 'hidden');
    await getCharness().waitFor('the reminder to reach the agent', replyTimeoutMs, () => countReminderPrompts() === remindersBefore + 1);
    const reminder = listReminderPrompts().at(-1) ?? '';
    assert.ok(reminder.includes(midTurnAnswerReminderPrompt), 'the topic shows no text of the turn, so the answer is asked for');
    assert.doesNotMatch(reminder, /MID-6/, 'the reminder is the bot\'s line, never a copy of the person\'s message');
    // The reminder's turn answers hidden again and ends; a next message then proves nothing more was written in between.
    await getCharness().waitFor('the reminder turn to end', replyTimeoutMs, () => countEndedTurns() >= endedTurnsBefore + 2);
    await sendPlainMessageAfterTurn('PLAIN-3');
    // The reminder is written into an idle session (it opens its own turn), so this proves no second reminder after a silent reminder
    // turn; a reminder taken in MID-turn arming nothing is `midTurnAnswerWatch.test.ts` › «the reminder itself, taken in mid-turn».
    assert.equal(countReminderPrompts(), remindersBefore + 1, 'no second reminder after a silent reminder turn');
    assert.equal(countAnswerMessages(), answersBefore, 'no answer reached the topic: the agent hid it twice');
  });

  it('a text written after a send of messages is a message of its own below them, not added to the text above them', async () => {
    assert.deepEqual(await runStepsTurn('STEP-1', [{ text: 'Sending two notes.' }, { messages: ['Note one.', 'Note two.'] }, { text: 'Both are sent.' }]),
      ['Sending two notes.', 'Note one.', 'Note two.', 'Both are sent.']);
  });

  it('a text written after a send of files is a message of its own below them, and the text before the send stays above them', async () => {
    assert.deepEqual(await runStepsTurn('STEP-2', [{ text: 'Here are the pictures.' }, { files: albumImageNames }, { text: 'That is how it looks.' }]),
      ['Here are the pictures.', '(photo)', '(photo)', 'That is how it looks.']);
  });

  it('a text written after a tool that ended before its status line could be posted is a message of its own, as after a slow tool', async () => {
    assert.deepEqual(await runStepsTurn('STEP-3', [{ text: 'Reading the first line.' }, { tool: 'Read' }, { text: 'FIRST LINE' }]),
      ['Reading the first line.', 'FIRST LINE']);
  });

  it('a text streamed in two parts with a pause and no tool in between stays one message', async () => {
    assert.deepEqual(await runStepsTurn('STEP-4', [{ text: 'The answer is long,' }, { pauseMs: textPartsGapMs }, { text: ' and it is one text.' }]),
      ['The answer is long, and it is one text.']);
  });

  it('the turn Claude starts by itself after one that ended on a send writes below what was sent, not into the text above it', async () => {
    assert.deepEqual(await runStepsTurn('STEP-5', [{ text: 'Build started, here is the plan.' }, { backgroundTask: true }, { endingMessages: ['The plan.'] }]),
      ['Build started, here is the plan.', 'The plan.', getFakeBackgroundTaskFinishedText('STEP-5')]);
    assert.deepEqual(await runStepsTurn('STEP-6', [{ text: 'Tests started, here is the list.' }, { backgroundTask: true }, { messages: ['The list.'] }, { text: answeredViaMcpFinalText }]),
      ['Tests started, here is the list.', 'The list.', getFakeBackgroundTaskFinishedText('STEP-6')]);
  });

  it('the turn Claude starts by itself after one that ended on plain text is a message of its own', async () => {
    assert.deepEqual(await runStepsTurn('STEP-7', [{ backgroundTask: true }, { text: 'The build runs,' }, { pauseMs: textPartsGapMs }, { text: ' I will tell you.' }]),
      ['The build runs, I will tell you.', getFakeBackgroundTaskFinishedText('STEP-7')]);
  });

  const silentEndings: ReadonlyArray<{ name: string; label: string; steps: readonly FakeTurnStep[] }> = [
    { name: 'closes with the hidden phrase', label: 'STEP-8', steps: [{ messages: ['The note.'] }, { thinking: 'It is sent, so I only close.' }, { pauseMs: textPartsGapMs }, { text: answeredViaMcpFinalText }] },
    { name: 'ends on its send', label: 'STEP-9', steps: [{ thinking: 'I will send it and end.' }, { pauseMs: textPartsGapMs }, { endingMessages: ['The last note.'] }] },
  ];
  for (const { name, label, steps } of silentEndings) {
    it(`the «${thinkingLine}» line of a turn that ${name} goes when the turn ends`, async () => {
      const endedTurnsBefore = countEndedTurns();
      fakeTelegram.pushOperatorMessage(threadId, `${label} ${getFakeTurnStepsToken(steps)}`);
      await topic.waitForMessage('the thinking line', (message) => message.text === thinkingLine);
      await getCharness().waitFor(`the ${label} turn to end`, replyTimeoutMs, () => countEndedTurns() > endedTurnsBefore);
      await topic.waitForNoMessage('the thinking line to go', (message) => message.text === thinkingLine);
    });
  }

  /** Start a turn that is exactly `steps`; resolves how many turns of the topic had ended before it. */
  function startStepsTurn(label: string, steps: readonly FakeTurnStep[]): number {
    const endedTurnsBefore = countEndedTurns();
    fakeTelegram.pushOperatorMessage(threadId, `${label} ${getFakeTurnStepsToken(steps)}`);
    return endedTurnsBefore;
  }

  function waitForTurnEnd(label: string, endedTurnsBefore: number): Promise<void> {
    return getCharness().waitFor(`the ${label} turn to end`, replyTimeoutMs, () => countEndedTurns() > endedTurnsBefore);
  }

  /** The question a turn put, with its buttons. */
  function waitForQuestion(afterMessageId: number): Promise<FakeTelegramMessage> {
    return topic.waitForMessage('the question', (message) =>
      message.message_id > afterMessageId && message.text.includes(fakeAskQuestion.question) && topic.getKeyboardData(message).flat().some((data) => data.startsWith('qs_')));
  }

  /** Tap the question's first option; resolves once the agent got the answer. */
  async function answerQuestion(question: FakeTelegramMessage): Promise<void> {
    const optionData = topic.getKeyboardData(question).flat().find((data) => data.startsWith('qs_'));
    assert.ok(optionData, 'the question has an option button');
    const countAnswers = () => listPrompts().filter((text) => text.includes('[Answer to your question asked ')).length;
    const answersBefore = countAnswers();
    fakeTelegram.pushCallback(question.message_id, optionData);
    await getCharness().waitFor('the answer to reach the agent', replyTimeoutMs, () => countAnswers() > answersBefore);
  }

  it(`the «${toolLine}» line of a turn that says nothing after its tool goes when the turn ends`, async () => {
    const endedTurnsBefore = startStepsTurn('STEP-10', [{ messages: ['The build starts.'] }, { tool: 'Bash' }, { pauseMs: textPartsGapMs }, { text: answeredViaMcpFinalText }]);
    await topic.waitForMessage('the tool line', (message) => message.text === toolLine);
    await waitForTurnEnd('STEP-10', endedTurnsBefore);
    await topic.waitForNoMessage('the tool line to go', (message) => message.text === toolLine);
  });

  it('a question put right after a thought: no thinking line is ever posted under it', async () => {
    const newestBefore = Math.max(...topic.listMessages().map((message) => message.message_id));
    const endedTurnsBefore = startStepsTurn('STEP-11', [{ thinking: 'I have to ask.' }, { ask: true }]);
    const question = await waitForQuestion(newestBefore);
    // Longer than the adapter holds a thought back: a frame that was still to come has been posted by the time this reply is.
    await new Promise<void>((resolve) => setTimeout(resolve, textPartsGapMs));
    await topic.sendAndAwaitReply('/whoami', operator.id.toString());
    assert.deepEqual(topic.listMessages().filter((message) => message.message_id > question.message_id && message.text === thinkingLine).map((message) => message.message_id), []);
    await waitForTurnEnd('STEP-11', endedTurnsBefore);
    await answerQuestion(question);
  });

  it('the answer to the agent\'s question, taken in by a running turn that answers it in text only: no reminder', async () => {
    const remindersBefore = countReminderPrompts();
    const newestBefore = Math.max(...topic.listMessages().map((message) => message.message_id));
    const askedTurnsBefore = startStepsTurn('STEP-20', [{ ask: true }]);
    const question = await waitForQuestion(newestBefore);
    await waitForTurnEnd('STEP-20', askedTurnsBefore);

    const endedTurnsBefore = countEndedTurns();
    fakeTelegram.pushOperatorMessage(threadId, `MID-15 ${fakeMidTurnHoldToken} a long task`);
    await topic.waitForMessage('the MID-15 turn to work', (message) => message.text.includes('Working on MID-15.'));
    await answerQuestion(question);
    await waitForTurnEnd('MID-15', endedTurnsBefore);
    await sendPlainMessageAfterTurn('PLAIN-8');
    assert.equal(countReminderPrompts(), remindersBefore, 'the person asked nothing: nothing is owed');
  });

  it('what the settings keep stays: the «thought for» line above a question, and it and the output of a tool after the turn', async () => {
    await topic.sendAndAwaitReply('/thinking short', '✅ Thinking mode: short');
    const settingsReply = await topic.sendAndAwaitReply('/tool_results full', '✅ Tool-results mode: full');
    const endedTurnsBefore = startStepsTurn('STEP-12', [{ thinking: 'I have to ask.' }, { pauseMs: textPartsGapMs }, { ask: true }, { tool: 'Bash' }, { pauseMs: textPartsGapMs }]);
    const question = await waitForQuestion(settingsReply.message_id);
    const thoughtLine = await topic.waitForMessage('the «thought for» line', (message) => thoughtForLineRe.test(message.text));
    assert.ok(thoughtLine.message_id > settingsReply.message_id && thoughtLine.message_id < question.message_id, 'the thought stands above the question');
    await topic.waitForMessage('the tool line', (message) => message.text === toolLine);
    await waitForTurnEnd('STEP-12', endedTurnsBefore);
    await topic.waitForNoMessage('the tool line to go', (message) => message.text === toolLine);
    await answerQuestion(question);
    const nextReply = await topic.sendAndAwaitReply('STEP-129 a plain message', 'Working on STEP-129.');
    const turnMessages = topic.listMessages().filter((message) => message.message_id > question.message_id && message.message_id < nextReply.message_id);
    assert.ok(topic.listMessages().some((message) => message.message_id === thoughtLine.message_id), 'the thought is still there');
    assert.ok(turnMessages.some((message) => message.text.includes('Bash') && message.text.includes('done')), `the tool's output is still there: ${JSON.stringify(turnMessages.map((message) => message.text))}`);
    await topic.sendAndAwaitReply('/tool_results minimal', '✅ Tool-results mode: minimal');
  });

  it('the thoughts `/thinking full` keeps stay whole, and none is headed as if the agent still thought', async () => {
    const settingsReply = await topic.sendAndAwaitReply('/thinking full', '✅ Thinking mode: full');
    const thoughts = ['First I look at the list.', 'Then I look at the end.'];
    const endedTurnsBefore = startStepsTurn('STEP-13', [{ thinking: thoughts[0] }, { pauseMs: textPartsGapMs }, { text: 'Looked.' }, { thinking: thoughts[1] }, { pauseMs: textPartsGapMs }, { endingMessages: ['Done.'] }]);
    await waitForTurnEnd('STEP-13', endedTurnsBefore);
    await topic.waitForNoMessage('the thinking header to go', (message) => message.text.startsWith(thinkingLine));
    const shownThoughts = topic.listMessages().filter((message) => message.message_id > settingsReply.message_id && thoughts.some((thought) => message.text.includes(thought)));
    assert.deepEqual(shownThoughts.map((message) => message.text.split('\n').at(-1)), thoughts, 'each thought in a message of its own');
    for (const message of shownThoughts) assert.match(message.text.split('\n')[0], thoughtForLineRe);
    await topic.sendAndAwaitReply('/thinking minimal', '✅ Thinking mode: minimal');
  });

  /** How many times the topic's process was stopped with its conversation kept (Claude per turn does it after every turn). */
  function countStops(): number {
    return getCharness().output.split('\n').filter((line) => line.includes(`[ClaudeJson] session ${topicKey} suspended`)).length;
  }

  const keptThought = 'It is sent, so nothing is left.';
  const slowSends: ReadonlyArray<{ mode: string; label: string; slow: string; method: string; checkIsSlow: (text: string) => boolean; keptLines: string[] }> = [
    { mode: 'full', label: 'STEP-14', slow: 'message', method: 'sendMessage', checkIsSlow: (text) => text.startsWith(thinkingLine), keptLines: ['', keptThought] },
    { mode: 'full', label: 'STEP-15', slow: 'last edit', method: 'editMessageText', checkIsSlow: (text) => thoughtForLineRe.test(text.split('\n')[0]), keptLines: ['', keptThought] },
    { mode: 'short', label: 'STEP-16', slow: 'message', method: 'sendMessage', checkIsSlow: (text) => text === thinkingLine, keptLines: [] },
    { mode: 'short', label: 'STEP-17', slow: 'last edit', method: 'editMessageText', checkIsSlow: (text) => thoughtForLineRe.test(text), keptLines: [] },
  ];
  for (const { mode, label, slow, method, checkIsSlow, keptLines } of slowSends) {
    it(`Claude per turn, /thinking ${mode}: a thought whose ${slow} is still on its way when the process stops stays in the topic`, async () => {
      if (label === slowSends[0].label) await topic.sendAndAwaitReply('/claude_mode perturn', 'same conversation resumed');
      const settingsReply = await topic.sendAndAwaitReply(`/thinking ${mode}`, `✅ Thinking mode: ${mode}`);
      const stopsBefore = countStops();
      let release: () => void = () => {};
      fakeTelegram.holdNextResponse(method, new Promise<void>((resolve) => { release = resolve; }), (payload) => typeof payload.text === 'string' && checkIsSlow(payload.text));
      startStepsTurn(label, [{ messages: ['The note.'] }, { thinking: keptThought }, { pauseMs: textPartsGapMs }, { text: answeredViaMcpFinalText }]);
      const thought = await topic.waitForMessage('the thinking line', (message) => message.message_id > settingsReply.message_id && message.text.startsWith(thinkingLine));
      try {
        await getCharness().waitFor(`the process to stop after the ${label} turn`, replyTimeoutMs, () => countStops() > stopsBefore);
      } finally {
        release();
      }
      // The next reply lands after anything the stop still had to delete.
      await topic.sendAndAwaitReply(`${label}9 a plain message`, `Working on ${label}9.`);
      const keptMessage = topic.listMessages().find((message) => message.message_id === thought.message_id);
      assert.ok(keptMessage, 'the thought is still there');
      const [header, ...lines] = keptMessage.text.split('\n');
      assert.match(header, thoughtForLineRe);
      assert.deepEqual(lines, keptLines);
    });
  }
});
