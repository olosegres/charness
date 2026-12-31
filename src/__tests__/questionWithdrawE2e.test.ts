/**
 * @description A question nobody answers is withdrawn, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with the fake `claude`
 * (`jiraE2e/fakeClaude.ts`) asking. An hour of the setting lasts a fraction of a second here; the setting is «never» until a step
 * wants a withdrawal, so that no step races the clock. One flow, in order:
 *
 *   boot → the topic is bound → a Claude that stops after every turn, so that every note has to WAKE it
 *   → a call with two questions, one answered, then silence: the second one's message says it was withdrawn, without buttons and pin; the
 *     sleeping agent is woken by ONE note that names the open question and the answer given (V5)
 *   → a reply to that message still reaches the agent as the answer, once (V10, after the agent was told)
 *   → a withdrawn question is asked again by its agent, nobody there: a new message with a pin, the old one points to it; it is withdrawn
 *     when its own time is up, and the note says that nobody wrote. Once somebody wrote, the note of the next one says that (V7)
 *   → the time runs out while the bot is off, and the person answered meanwhile: the answer is taken, nothing is withdrawn (V8)
 *   → the bot is off for longer, and its start drops what waited: an answer given by a reply or a tap is taken all the same, and the note
 *     about a question somebody wrote beside says that the words never arrived; the topic says once that they were not taken
 *   → a usage limit holds the note, a tap that was on its way takes the question out of it: the agent gets the answer and never the note
 *     (V10 before the agent was told, V11). Last: the one account stays marked as limited, and no bot wake lands on it
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 * The rules of time, the races and the failures: `questionWithdrawPlan.test.ts`, `questionWithdrawal.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import {
  fakeAskQuestion,
  fakeAskSecondQuestion,
  fakeClaudeLogFileNames,
  fakeQuestionVariantToken,
  getFakeAskQuestionText,
  type FakeClaudePrompt,
} from './jiraE2e/fakeClaudeContract';
import { enDict } from '../i18n/en';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { createScheduleRecord } from '../scheduler/store';
import type { OpenQuestionRecord, WithdrawnQuestionRecord } from '../types';
import { neverWithdrawHours } from '../utils/questionWithdrawHours';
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
  writeInstanceSettingsFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { computeResetsAtIso, getStatePath, readPersistedState, restartCharnessWithState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 121;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const topicKey = keyToString(makeTelegramKey(group.id, topicThreadId));

const replyTimeoutMs = 20 * 1000;
const agentTurnTimeoutMs = 45 * 1000;

/** An hour of the setting, and the sweep that looks at the questions. */
const questionHourMs = 200;
const questionSweepMs = 500;
/** The setting in force while a step waits for a withdrawal, and how long its questions then stay. */
const withdrawHours = 24;
const withdrawPeriodMs = withdrawHours * questionHourMs;

/** Longer than a restart: the next start is a cold one. */
const coldStartDowntimeMs = 2 * 3_600_000;

const noteHead = '[Charness] Nobody answered in time';
const nobodyWrote = 'Nobody has written or tapped in this topic since it was asked.';
const someoneWrote = 'A person has written or tapped in this topic since it was asked';
const answerHead = '[Answer to your question asked ';
/** The time that passed is named, not the setting: how long exactly depends on the sweep, whose period is longer than an hour of the setting here. */
const [withdrawnNoteStart, withdrawnNoteEnd] = enDict['agent.question_withdrawn_note'].split('{time}');
const checkIsWithdrawnNote = (note: string): boolean =>
  note.startsWith(withdrawnNoteStart) && note.endsWith(withdrawnNoteEnd) && /^(24 hr|\d+ days?( \d+ hr)?)$/.test(note.slice(withdrawnNoteStart.length, note.length - withdrawnNoteEnd.length));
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getAgentPrompts(label: string): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes(label));
}

const getNotes = (): FakeClaudePrompt[] => getAgentPrompts(noteHead);
const getAnswers = (): FakeClaudePrompt[] => getAgentPrompts(answerHead);
const getOpenQuestions = (): OpenQuestionRecord[] => readPersistedState(getLayout()).setAsideQuestions?.[topicKey] ?? [];
const getWithdrawnQuestions = (): WithdrawnQuestionRecord[] => readPersistedState(getLayout()).withdrawnQuestions?.[topicKey] ?? [];

/** The setting as General's screen writes it; the bot reads the file afresh at every look. */
function setWithdrawHours(hours: number): void {
  writeInstanceSettingsFile(getLayout(), { questionWithdrawHours: hours });
}

/** The question whose words are `questionText`, once it stands in the topic below `afterMessageId`, is pinned and saved. */
async function waitForQuestion(questionText: string, afterMessageId: number): Promise<{ message: FakeTelegramMessage; record: OpenQuestionRecord }> {
  const message = await agentTopic.waitForMessage(`the question «${questionText}»`, (candidate) =>
    candidate.message_id > afterMessageId && candidate.text.includes(questionText) && topic.getKeyboardData(candidate).flat().some((data) => data.startsWith('qs_')));
  await getCharness().waitFor('the question to be saved and pinned', replyTimeoutMs, () =>
    getOpenQuestions().at(-1)?.messageId === message.message_id && fakeTelegram.listPinnedMessageIds().includes(message.message_id));
  const record = getOpenQuestions().at(-1);
  assert.ok(record);
  return { message, record };
}

/** Let the agent ask the variant of its question and end its turn: the conversation sleeps afterwards. */
async function askAndSleep(label: string, mode: 'ask' | 'ask-two', variant: number): Promise<{ message: FakeTelegramMessage; record: OpenQuestionRecord }> {
  const suspendedBefore = countSuspendedSessions();
  const sentMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `${label} [fake:${mode}] ${fakeQuestionVariantToken(variant)} ask me something`);
  const asked = await waitForQuestion(getFakeAskQuestionText(variant), sentMessageId);
  await waitForSleep(suspendedBefore);
  return asked;
}

const countSuspendedSessions = (): number => getCharness().output.split(`session ${topicKey} suspended (code=`).length - 1;

async function waitForSleep(suspendedBefore: number): Promise<void> {
  await getCharness().waitFor('the process to stop after its turn', agentTurnTimeoutMs, () => countSuspendedSessions() > suspendedBefore);
}

/** The question's message ends with `note`, without buttons and without its pin. */
function waitForEnding(message: FakeTelegramMessage, note: string): Promise<void> {
  return waitForEndingLike(message, `«${note}»`, (candidate) => candidate === note);
}

const waitForWithdrawal = (message: FakeTelegramMessage): Promise<void> => waitForEndingLike(message, 'its withdrawal', checkIsWithdrawnNote);

async function waitForEndingLike(message: FakeTelegramMessage, description: string, checkIsNote: (note: string) => boolean): Promise<void> {
  await agentTopic.waitForMessageText(`${description} under the question`, message, (text) => checkIsNote(text.split('\n\n').at(-1) ?? ''));
  assert.equal(fakeTelegram.getMessage(message.message_id)?.reply_markup, undefined, 'its buttons are gone');
  await getCharness().waitFor('its pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(message.message_id));
}

async function waitForAnswer(answersBefore: number): Promise<FakeClaudePrompt> {
  await getCharness().waitFor('the answer to reach the agent', agentTurnTimeoutMs, () => getAnswers().length > answersBefore);
  return getAnswers()[answersBefore];
}

describe('A question nobody answers is withdrawn, end to end: built charness, fake Bot API', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-question-withdraw-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    setWithdrawHours(neverWithdrawHours);
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    agentTopic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, agentTurnTimeoutMs);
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
      ...getTelegramFlowTestTimingsEnv({ questionHourMs, questionSweepMs, wakeSpacingMs: 100, wakeQueueTickMs: 100, wakeQueueBootSettleMs: 100 }),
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

  it('boots against the fake Bot API, binds the topic and starts a Claude that sleeps between its turns', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    await topic.sendAndAwaitReply('/claude_mode perturn', 'same conversation resumed');
  });

  let withdrawnSecond: FakeTelegramMessage;

  it('two questions in one call, one answered, then silence: the open one is withdrawn, and the sleeping agent is woken by one note with the answer it had got', async () => {
    const { message: first, record } = await askAndSleep('CALL-1', 'ask-two', 1);
    await topic.tapAndAwaitAnswer(first, `qs_${record.id}_0`);
    const { message: second } = await waitForQuestion(fakeAskSecondQuestion.question, first.message_id);
    withdrawnSecond = second;
    assert.equal(getAgentPrompts(noteHead).length, 0);

    setWithdrawHours(withdrawHours);
    await waitForWithdrawal(second);
    await getCharness().waitFor('the note to wake the agent', agentTurnTimeoutMs, () => getNotes().length > 0);

    const [note] = getNotes();
    assert.ok(note.text.includes(`\n1. "${fakeAskSecondQuestion.question}" (1. ${fakeAskSecondQuestion.firstOptionLabel} 2. ${fakeAskSecondQuestion.secondOptionLabel}), asked `), note.text);
    assert.match(note.text, new RegExp(`, message id ${second.message_id}, (24 hr|1 day( \\d+ hr)?) without an answer\\. ${someoneWrote}`), 'the tap on the first question is a sign of somebody too');
    assert.ok(note.text.includes(`Answered before that: "${getFakeAskQuestionText(1)}" → "${fakeAskQuestion.shortOptionLabel}"`), note.text);
    assert.ok(note.text.endsWith('write to the user IN English.'), note.text);
    assert.notEqual(note.pid, getAgentPrompts('CALL-1')[0].pid, 'a new process read it: the conversation slept');
    assert.deepEqual(getOpenQuestions(), []);
    await sleep(4 * questionSweepMs);
    assert.equal(getNotes().length, 1, 'one note');
    assert.equal(getAnswers().length, 0);
    setWithdrawHours(neverWithdrawHours);
  });

  it('a reply to the withdrawn question is still its answer: the agent gets it once', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, '2', { replyToMessageId: withdrawnSecond.message_id });
    const answer = await waitForAnswer(0);
    assert.match(answer.text, /\[Answer to your question asked [^\]]*, withdrawn [^\]]*\]/);
    assert.ok(answer.text.includes(`Question: ${fakeAskSecondQuestion.question}\nAnswer: ${fakeAskSecondQuestion.secondOptionLabel}\n`), answer.text);
    assert.ok(!answer.text.includes(getFakeAskQuestionText(1)), 'the first answer went with the note');
    await waitForEnding(withdrawnSecond, buildAnsweredNote(fakeAskSecondQuestion.secondOptionLabel));
    await getCharness().waitFor('the question to be over', replyTimeoutMs, () => getWithdrawnQuestions().length === 0);
    assert.equal(getAnswers().length, 1);
  });

  it('asked again after its withdrawal: a new pinned message, the old one points to it; it is withdrawn in its turn, and each note says whether anybody wrote since', async () => {
    const { message: first } = await askAndSleep('AGAIN-1', 'ask', 2);
    const notesBefore = getNotes().length;
    setWithdrawHours(withdrawHours);
    await waitForWithdrawal(first);
    await getCharness().waitFor('the note', agentTurnTimeoutMs, () => getNotes().length === notesBefore + 1);

    setWithdrawHours(neverWithdrawHours);

    // What an agent does by itself, here through a job of its own that fires after a restart: it asks the same again.
    const job = createScheduleRecord({
      threadKey: makeTelegramKey(group.id, topicThreadId),
      name: 'ask again',
      spec: { kind: 'once', onceAtIso: new Date(Date.now() - 1000).toISOString() },
      prompt: `AGAIN-2 [fake:ask] ${fakeQuestionVariantToken(2)} ask again`,
      createdBy: 'agent',
      nowMs: Date.now() - 2000,
    });
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      persisted.schedules = { [job.id]: { ...job, nextRunAt: Date.now() - 1000 } };
    });
    const { message: again, record } = await waitForQuestion(getFakeAskQuestionText(2), first.message_id);
    await waitForEnding(first, enDict['agent.question_asked_again_note']);
    setWithdrawHours(withdrawHours);
    await waitForWithdrawal(again);
    assert.ok(Date.now() - record.askedAt >= withdrawPeriodMs, 'not before its own time was up');
    await getCharness().waitFor('the note about it', agentTurnTimeoutMs, () => getNotes().length === notesBefore + 2);
    for (const note of getNotes().slice(notesBefore)) assert.ok(note.text.includes(nobodyWrote), note.text);
    setWithdrawHours(neverWithdrawHours);

    const { message: third } = await askAndSleep('WROTE-1', 'ask', 5);
    // A message is dated in whole seconds: this one is later than the question for certain.
    await sleep(1100);
    fakeTelegram.pushOperatorMessage(topicThreadId, 'WROTE-2 [fake:answer] something else');
    await getCharness().waitFor('the words to reach the agent', agentTurnTimeoutMs, () => getAgentPrompts('WROTE-2').length > 0);
    setWithdrawHours(withdrawHours);
    await waitForWithdrawal(third);
    await getCharness().waitFor('the note about the third', agentTurnTimeoutMs, () => getNotes().length === notesBefore + 3);
    assert.ok(getNotes()[notesBefore + 2].text.includes(someoneWrote), getNotes()[notesBefore + 2].text);
    setWithdrawHours(neverWithdrawHours);
  });

  it('the time runs out while the bot is off and the person answered meanwhile: the answer is taken, nothing is withdrawn', async () => {
    const { message, record } = await askAndSleep('OFF-1', 'ask', 3);
    const [notesBefore, answersBefore] = [getNotes().length, getAnswers().length];
    await getCharness().stop();
    setWithdrawHours(withdrawHours);
    fakeTelegram.pushOperatorMessage(topicThreadId, '1', { replyToMessageId: message.message_id });
    await sleep(withdrawPeriodMs);
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);

    const answer = await waitForAnswer(answersBefore);
    assert.ok(answer.text.includes(`Answer: ${fakeAskQuestion.shortOptionLabel}\n`), answer.text);
    assert.ok(!answer.text.includes('withdrawn'), answer.text);
    await waitForEnding(message, buildAnsweredNote(fakeAskQuestion.shortOptionLabel));
    await sleep(4 * questionSweepMs);
    assert.ok(!getWithdrawnQuestions().some((candidate) => candidate.id === record.id), 'it was never withdrawn');
    assert.equal(getNotes().length, notesBefore);
    assert.equal(getAnswers().length, answersBefore + 1);
    setWithdrawHours(neverWithdrawHours);
  });

  it('the bot is off for hours: a reply and a tap that answer are taken, any other word is not, and the note says so; what is written while it starts reaches the agent', async () => {
    const { message: replied, record: repliedRecord } = await askAndSleep('LONG-1', 'ask', 5);
    const { message: tapped, record: tappedRecord } = await askAndSleep('LONG-2', 'ask', 6);
    const { message: ignored, record: ignoredRecord } = await askAndSleep('LONG-3', 'ask', 7);
    const [notesBefore, answersBefore] = [getNotes().length, getAnswers().length];
    await getCharness().stop();
    // The heartbeat is two hours old: a cold start, which leaves out what waited; the fake forgets what is confirmed or dropped, as Telegram does.
    const persisted = readPersistedState(getLayout());
    persisted.lastHeartbeatAt = Date.now() - coldStartDowntimeMs;
    fs.writeFileSync(getStatePath(getLayout()), JSON.stringify(persisted));
    fakeTelegram.isPendingDroppedByLaunch = true;
    let newestLeftOutId: number | undefined;
    try {
      setWithdrawHours(withdrawHours);
      fakeTelegram.pushOperatorMessage(topicThreadId, '1', { replyToMessageId: replied.message_id });
      fakeTelegram.pushCallback(tapped.message_id, `qs_${tappedRecord.id}_0`);
      fakeTelegram.pushOperatorMessage(topicThreadId, 'LONG-6 good morning');
      newestLeftOutId = fakeTelegram.pushOperatorMessage(topicThreadId, 'LONG-4 I will look at it tomorrow');
      await sleep(withdrawPeriodMs);
      // One read fails on the way, and the call that ends the start is held: a message comes between the two.
      fakeTelegram.failNextCall('getUpdates', 'Bad Gateway', (payload) => payload.timeout === 0, 502);
      let releaseLaunch = (): void => {};
      fakeTelegram.holdNextCall('deleteWebhook', new Promise<void>((resolve) => { releaseLaunch = resolve; }));
      charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
      await getCharness().waitFor('what waited to be read', agentTurnTimeoutMs, () => getCharness().output.includes('Cold start: '));
      fakeTelegram.pushOperatorMessage(topicThreadId, 'LONG-5 [fake:answer] are you back');
      releaseLaunch();

      await getCharness().waitFor('both answers to reach the agent', agentTurnTimeoutMs, () => getAnswers().length === answersBefore + 2);
      for (const message of [replied, tapped]) await waitForEnding(message, buildAnsweredNote(fakeAskQuestion.shortOptionLabel));
      await getCharness().waitFor('the message written while the bot started', agentTurnTimeoutMs, () => getAgentPrompts('LONG-5').length === 1);
      await waitForWithdrawal(ignored);
      await getCharness().waitFor('the note about the third', agentTurnTimeoutMs, () => getNotes().length > notesBefore);
    } finally {
      fakeTelegram.isPendingDroppedByLaunch = false;
    }
    const [note] = getNotes().slice(notesBefore);
    assert.ok(note.text.includes(getFakeAskQuestionText(7)), note.text);
    for (const variant of [5, 6]) assert.ok(!note.text.includes(getFakeAskQuestionText(variant)), note.text);
    assert.ok(note.text.includes('and a person wrote or tapped in this topic then: that reached neither it nor you.'), note.text);
    assert.ok(!note.text.includes(nobodyWrote), note.text);
    const withdrawnIds = getWithdrawnQuestions().map(({ id }) => id);
    assert.deepEqual([repliedRecord.id, tappedRecord.id, ignoredRecord.id].map((id) => withdrawnIds.includes(id)), [false, false, true]);
    assert.deepEqual([...getAgentPrompts('LONG-6'), ...getAgentPrompts('LONG-4')], [], 'the other messages are left out, as a cold start always did');
    // The restarts of the steps before were short: nothing was left out there, and nothing is said.
    const lines = topic.listMessages().filter(({ text }) => text === enDict['message.missedWhileOff']);
    assert.deepEqual(lines.map(({ replyToMessageId, isSilent }) => ({ replyToMessageId, isSilent })), [{ replyToMessageId: newestLeftOutId, isSilent: true }], 'the topic says so once, under the newest');
    setWithdrawHours(neverWithdrawHours);
  });

  it('a usage limit holds the note, the question is withdrawn on time all the same; a tap that was on its way answers it, and the agent never reads the note', async () => {
    const { message, record } = await askAndSleep('LIMIT-1', 'ask', 4);
    const [notesBefore, answersBefore] = [getNotes().length, getAnswers().length];
    fakeTelegram.pushOperatorMessage(topicThreadId, `LIMIT-2 [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(2)}] please carry on`);
    await getCharness().waitFor('the usage-limit wait to be armed', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[topicKey]?.kind === 'usageLimit');
    setWithdrawHours(withdrawHours);
    await waitForWithdrawal(message);
    await sleep(4 * questionSweepMs);
    assert.equal(getNotes().length, notesBefore, 'nothing is posted into the limit');
    // The question an earlier step left withdrawn is kept too; the agent knows of that one.
    assert.deepEqual(getWithdrawnQuestions().filter(({ isAgentTold }) => !isAgentTold).map(({ id }) => id), [record.id]);
    assert.equal(readPersistedState(getLayout()).limitHeldPrompts?.[topicKey], undefined, 'and no copy of the note waits');

    fakeTelegram.pushCallback(message.message_id, `qs_${record.id}_0`);
    const answer = await waitForAnswer(answersBefore);
    assert.match(answer.text, /, withdrawn [^\]]*\]/);
    assert.ok(answer.text.includes(`Answer: ${fakeAskQuestion.shortOptionLabel}\n`), answer.text);
    await waitForEnding(message, buildAnsweredNote(fakeAskQuestion.shortOptionLabel));
    await sleep(4 * questionSweepMs);
    assert.equal(getNotes().length, notesBefore, 'the only question was answered: no note');
    assert.equal(getAnswers().length, answersBefore + 1);
    setWithdrawHours(neverWithdrawHours);
  });
});
