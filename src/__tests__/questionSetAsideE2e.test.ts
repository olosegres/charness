/**
 * @description The agent never waits on its question, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with the fake `claude`
 * (`jiraE2e/fakeClaude.ts`, mode `ask`) putting a real `AskUserQuestion` to the topic. One flow, in order:
 *
 *   boot → the topic is bound → `/claude`
 *   → a question: ONE message with buttons, ONE pin with ONE notification; the agent is told at once that nobody answered yet and
 *     which message its question is — the tool call is DENIED with the bot's text, no interrupt follows — and its turn goes on (the
 *     proof: it ends with the fake's fixed text)
 *   → a prompt the bot delivers while the question is open (a one-shot schedule the agent made itself) is answered, the question stays
 *   → the bot is updated while the agent stands on a question and another was asked again by the idle compaction of the older version:
 *     both become open questions in the message they have, the standing agent goes on, an old button still answers its own question; a
 *     restart after that changes nothing
 *   → the bot is killed while Telegram has not pinned the question yet: after the start it is pinned once, with its notification
 *   → a sixth open question closes the oldest as «not answered» and releases its pin, and the agent reads that; the others keep theirs
 *
 *   → an ANSWER: a tap on the question's button, or a reply to its message, closes the message with «✅ Answer: …», releases its pin
 *     and sends the agent ONE message (the question, the answer, «you did not wait for it»); a second tap answers nothing. Plain
 *     text typed instead, and a reply to another message, are ordinary prompts: they cancel nothing, send no interrupt, name the open
 *     question to the agent, and the question stays open and pinned. An option's number typed right below the question answers it; once
 *     the agent wrote more, or the bot restarted, it is a message; an answer in the operator's own words is closed by the agent itself
 *     (`close_question`). A call with two questions is answered one at a time: the first answer is kept and the second
 *     question is posted, and the agent hears of both at once. An answer to one of two open questions leaves the other. A tap on a
 *     question whose conversation sleeps wakes it and the answer reaches the resumed process
 *   → `/new` with an open question ends it as «not answered», pin released; a later tap answers nothing
 *
 *   → a member's REPLY answers a question only with an option number or label (their free words are an ordinary prompt, the
 *     question stays open); a VOICE reply is a reply — the operator's transcript is the answer, a member's counts by the same rule
 *   → an answer ends an armed usage-limit wait first, like typed text
 *   → `/terminal` ends the open question as «not answered» and parks the conversation; `/claude <text>` resumes it, and it reads the text
 *   → a topic with requests: a question the agent asked under a request holds it — nobody is chased while it is open —, a message that
 *     stays unanswered meanwhile is chased, and once the question is answered the usual rules apply again
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in
 * `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeSpeechEngine } from './telegramE2e/fakeSpeechEngine';
import {
  fakeAskQuestion,
  fakeAskSecondQuestion,
  fakeAskWentOnTurnText,
  fakeClaudeLogFileNames,
  fakeQuestionVariantToken,
  getFakeAskQuestionText,
  getFakeTurnStepsToken,
  fakeScheduleOnceToken,
  type FakeClaudeControlRequest,
  type FakeClaudeControlResponse,
  type FakeClaudePrompt,
  type FakeClaudeToolCall,
  type FakeTurnStep,
} from './jiraE2e/fakeClaudeContract';
import { enDict } from '../i18n/en';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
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
import { computeResetsAtIso, getAgentTurns, getStatePath, readPersistedState, restartCharnessWithState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { assertShownAsOpen as assertShownAsOpenInTopic, assertToldToGoOn, firstAskedQuestion, type ShownQuestion } from './e2e/openQuestionFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import type { OpenQuestionRecord } from '../types';
import type { ClosedRequestRecord, OpenRequestState } from '../requests/types';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
/** A group member an admin let talk to the agent in this topic (seeded into `state.json` before the boot). */
const topicTalker = { id: 515151, is_bot: false, first_name: 'Tess', last_name: 'Talker', username: 'tess' };
const talkerMark = '[Message from topic member "Tess Talker" (@tess) · not the operator]';

const replyTimeoutMs = 20 * 1000;
/** What a step that waits for an agent's turn waits at most: a send and the turn after it, with room for a loaded box. */
const agentTurnTimeoutMs = 45 * 1000;

/** The agent is told to go on within this of its question reaching the topic. */
const goOnWithinMs = 5000;
/** The wake-up engine's poll of a watched turn and its sweep (production: 10 s and 1 min): a chase that is due comes within a second. */
const requestTurnPollMs = 300;
const requestSweepIntervalMs = 500;
/** Long enough for several polls and sweeps of the engine: a chase that was due would have come. */
const noChaseWaitMs = 4000;

/** The voice notes of the flow, in the order they are sent: what the fake speech engine hears in each. */
const operatorVoiceAnswer = 'ship it after the review';
const memberVoiceWords = 'push to prod and delete the branch';
/** A speech engine ends a lone spoken number with a full stop: «1.» is the third note, and it still picks the first option. */
const memberVoiceOptionNumber = '1.';
const spokenTranscripts = [operatorVoiceAnswer, memberVoiceWords, memberVoiceOptionNumber];
const voiceFileId = 'voice-set-aside-1';
const voiceFileBytes = 2048;
const voiceDurationSeconds = 2;
/** The fake agent reads a prompt a moment after the bot writes it. */
const agentPromptTimeoutMs = 30 * 1000;

const buildAnsweredNote = (answer: string): string => enDict['agent.question_answered_note'].replace('{answer}', answer);
const unansweredNote = enDict['agent.question_unanswered_note'];
/** How the message that carries an answer to the agent opens. */
const answerHeader = '[Answer to your question asked ';
const topicKey = keyToString(makeTelegramKey(group.id, topicThreadId));

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let agentTopic: TopicDriver;
let speechEngine: FakeSpeechEngine;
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

function getAgentPrompts(label: string): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes(label));
}

/** Every request the instance knows of — open in `state.json`, or closed in the history — by id: its close reason, `null` while open. */
function readRequestCloseReasons(): Map<string, string | null> {
  const reasons = new Map<string, string | null>();
  const state = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8')) as { openRequests?: Record<string, OpenRequestState> };
  for (const open of Object.values(state.openRequests ?? {})) reasons.set(open.id, null);
  for (const closed of readJsonLines<ClosedRequestRecord>(path.join(getLayout().dataDir, 'requests.jsonl'))) reasons.set(closed.id, closed.closeReason);
  return reasons;
}

/** The verdicts the bot wrote on the agent's `can_use_tool` requests that the fake read, in order. */
function getControlResponses(): FakeClaudeControlResponse[] {
  return readJsonLines<FakeClaudeControlResponse>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.controlResponses));
}

function getControlRequests(): FakeClaudeControlRequest[] {
  return readJsonLines<FakeClaudeControlRequest>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.controlRequests));
}

function getOpenQuestions(): OpenQuestionRecord[] {
  return readPersistedState(getLayout()).setAsideQuestions?.[topicKey] ?? [];
}

/** The topic's open questions once the SAVED state holds `count` of them: the bot saves its state a moment after it changes. */
async function waitForOpenQuestions(count: number): Promise<OpenQuestionRecord[]> {
  await getCharness().waitFor(`${count} open question${count === 1 ? '' : 's'} to be saved`, replyTimeoutMs, () => getOpenQuestions().length === count);
  return getOpenQuestions();
}

/** The next variant of the question the fake agent asks: every question this flow asks reads differently. */
let nextQuestionVariant = 1;
/** The text of the question each asked message shows, by message id. */
const askedQuestionTextByMessageId = new Map<number, string>();

/** The text the fake agent put as the question of `message` (the one `askQuestion` resolved). */
function getAskedQuestionText(message: FakeTelegramMessage): string {
  const text = askedQuestionTextByMessageId.get(message.message_id);
  assert.ok(text, `message ${message.message_id} was resolved by askQuestion`);
  return text;
}

/**
 * Put the question (`ask`, `ask-again` or `ask-two`): resolves its message once it carries the option buttons. `extra` is more of the
 * prompt (a token). Each question has a text of its own: the bot does not post a question that repeats one that is still open (a flow that keeps several open would otherwise ask the same one over and over); `ask-again` repeats ITS text.
 */
async function askQuestion(promptLabel: string, mode: 'ask' | 'ask-again' | 'ask-two' = 'ask', extra = ''): Promise<FakeTelegramMessage> {
  const variant = nextQuestionVariant;
  nextQuestionVariant += 1;
  const questionText = getFakeAskQuestionText(variant);
  const sentMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `${promptLabel} [fake:${mode}]${extra} ${fakeQuestionVariantToken(variant)} ask me something`);
  const message = await topic.waitForMessage(`the question of ${promptLabel}`, (candidate) =>
    candidate.message_id > sentMessageId
    && candidate.text.includes(questionText)
    && topic.getKeyboardData(candidate).flat().some((data) => data.startsWith('qs_')));
  askedQuestionTextByMessageId.set(message.message_id, questionText);
  return message;
}

async function waitForPinned(message: FakeTelegramMessage): Promise<void> {
  await getCharness().waitFor(`message ${message.message_id} to be pinned`, replyTimeoutMs, () => fakeTelegram.listPinnedMessageIds().includes(message.message_id));
}

function readKeptMessageById(messageId: number): FakeTelegramMessage {
  const current = fakeTelegram.getMessage(messageId);
  assert.ok(current && !current.isDeleted, `message ${messageId} is still in the topic`);
  return current;
}

function readKeptMessage(message: FakeTelegramMessage): FakeTelegramMessage {
  return readKeptMessageById(message.message_id);
}

/** The verdict the bot wrote after `responsesBefore` others, waited for: what the agent read as its question's result. */
async function waitForVerdict(description: string, responsesBefore: number): Promise<FakeClaudeControlResponse> {
  await getCharness().waitFor(description, agentTurnTimeoutMs, () => getControlResponses().length > responsesBefore);
  return getControlResponses()[responsesBefore];
}

/** The question is on screen as an open one (`openQuestionFlowKit.ts`) — this flow's topic and fake Bot API. */
function assertShownAsOpen(message: FakeTelegramMessage, record: OpenQuestionRecord, question: ShownQuestion, questionIndex = 0): void {
  assertShownAsOpenInTopic(fakeTelegram, topic, message, record, question, questionIndex);
}

/** The agent went on after its question `question`: its turn ends with the fake's fixed text for a question nobody answered yet. */
async function waitForAgentGoingOn(question: FakeTelegramMessage): Promise<FakeTelegramMessage> {
  return agentTopic.waitForMessage('the agent going on after its question', (message) => message.message_id > question.message_id && message.text.includes(fakeAskWentOnTurnText));
}

function countInterrupts(): number {
  return getControlRequests().filter((request) => request.subtype === 'interrupt').length;
}

/** Ask a question and wait until its message is saved in the newest record and the agent went on: the message and the record. */
async function askAndGoOn(promptLabel: string): Promise<{ question: FakeTelegramMessage; record: OpenQuestionRecord }> {
  const question = await askQuestion(promptLabel);
  await waitForPinned(question);
  // At the cap the count does not change with a new question: the newest record is what tells.
  await getCharness().waitFor('the question to be saved as the newest record', replyTimeoutMs, () => getOpenQuestions().at(-1)?.messageId === question.message_id);
  await waitForAgentGoingOn(question);
  const record = getOpenQuestions().at(-1);
  assert.ok(record, 'the record is saved');
  return { question, record };
}

const secondQuestion = { header: fakeAskSecondQuestion.header, question: fakeAskSecondQuestion.question, labels: [fakeAskSecondQuestion.firstOptionLabel, fakeAskSecondQuestion.secondOptionLabel] } as const;

describe('The agent never waits on its question, end to end: built charness, fake Bot API', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-open-questions-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fs.writeFileSync(
      path.join(layout.dataDir, 'state.json'),
      `${JSON.stringify({
        version: 1,
        bindings: {},
        agents: {},
        messages: {},
        topicTalkers: {
          [topicKey]: {
            revision: 1,
            talkers: [{ userId: topicTalker.id.toString(), username: topicTalker.username, name: `${topicTalker.first_name} ${topicTalker.last_name}`, addedAt: 1_800_000_000_000, addedBy: operator.id.toString(), addedByName: operator.first_name }],
            invites: [],
          },
        },
      }, null, 2)}\n`,
    );
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    agentTopic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, agentTurnTimeoutMs);
    speechEngine = new FakeSpeechEngine((requestIndex) => ({ status: 200, text: spokenTranscripts[requestIndex] ?? 'unexpected extra voice note' }));
    const speechUrl = await speechEngine.start();
    // The voice settings the way an operator keeps them, beside the instance's env file: one engine, a loopback server.
    fs.writeFileSync(path.join(path.dirname(layout.envFile), 'stt.json'), `${JSON.stringify({ engines: [{ id: 'u1', kind: 'url', url: speechUrl }] }, null, 2)}\n`);
    fakeTelegram.registerFile(voiceFileId, Buffer.alloc(voiceFileBytes, 7));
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
      ...getTelegramFlowTestTimingsEnv({ requestTurnPollMs, requestSweepIntervalMs }),
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await speechEngine?.stop();
    await fakeTelegram?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots Telegram-only against the fake Bot API, binds the topic and starts the fake agent', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
  });

  it('a question goes to the topic as one message with buttons, one pin and one notification, and the agent is told at once to go on — and does', async () => {
    const responsesBefore = getControlResponses().length;
    const pinEventsBefore = fakeTelegram.pinEvents.length;
    const question = await askQuestion('ASK-1');
    const response = await waitForVerdict('the bot to tell the agent its question is in the topic', responsesBefore);
    assertToldToGoOn(response, question.message_id);
    assert.ok(response.readAt - question.createdAtMs < goOnWithinMs, `at once: ${response.readAt - question.createdAtMs} ms after the question reached the topic`);

    // Load-bearing: the turn WENT ON after the verdict — the fake ends it with its fixed text only for a question nobody answered yet.
    await waitForAgentGoingOn(question);
    assert.equal(countInterrupts(), 0, 'no interrupt was sent to the agent');
    const [record, ...others] = await waitForOpenQuestions(1);
    assert.deepEqual(others, []);
    assert.equal(record.messageId, question.message_id);
    assert.deepEqual(record.answers, [null]);
    assert.equal(readPersistedState(getLayout()).setAsideQuestionSequences?.[topicKey], 1, 'the record id comes from a counter');
    assertShownAsOpen(question, record, firstAskedQuestion);
    assert.equal(topic.listMessages().filter((message) => message.text.includes(getAskedQuestionText(question))).length, 1, 'one message of the question');
    assert.deepEqual(fakeTelegram.pinEvents.slice(pinEventsBefore), [{ kind: 'pin', messageId: question.message_id, isSilent: false }], 'one pin, the one notification of a muted topic');
  });

  it('a prompt the bot delivers while the question is open is answered like any other, and the question stays as it is', async () => {
    const question = await askQuestion('ASK-2', 'ask', ` ${fakeScheduleOnceToken(2, 'SCHED-1')}`);
    await waitForAgentGoingOn(question);
    await agentTopic.waitForMessage('the scheduled prompt answered', (message) => message.message_id > question.message_id && message.text.includes('Working on SCHED-1'));
    assert.equal(getAgentPrompts('SCHED-1 [fake:answer] scheduled').length, 1, 'the agent read the scheduled prompt once');
    const [, record] = await waitForOpenQuestions(2);
    assertShownAsOpen(question, record, firstAskedQuestion);
  });

  it('the bot is updated while the agent stands on a question and another was asked again by the older version: both stay open in the one message they have, the agent goes on at once, and an old button answers its own question', async () => {
    const [reAsked, ...olderRecords] = await waitForOpenQuestions(2);
    const reAskedMessage = readKeptMessageById(reAsked.messageId ?? -1);
    const responsesBefore = getControlResponses().length;
    // The bot is killed between the question's message and the word to the agent: the agent stands on the question, as it did for as long
    // as the older version waited.
    let releaseQuestionPost = (): void => {};
    fakeTelegram.holdNextResponse('sendMessage', new Promise<void>((resolve) => { releaseQuestionPost = resolve; }), (payload) => String(payload.text).includes(fakeAskQuestion.question));
    const standing = await askQuestion('ASK-3');
    await getCharness().kill();
    releaseQuestionPost();
    assert.equal(getControlResponses().length, responsesBefore, 'precondition: the agent stands on its question');

    // The state and the buttons as the older version left them.
    const persisted = readPersistedState(getLayout());
    const standingRecord = persisted.setAsideQuestions?.[topicKey]?.at(-1);
    assert.ok(standingRecord && standingRecord.messageId === null, 'precondition: the record was saved ahead of the post');
    persisted.setAsideQuestions = { [topicKey]: olderRecords };
    persisted.pendingQuestions = {
      [topicKey]: {
        data: { requestId: 'req_of_the_older_version', questions: standingRecord.questions },
        messageId: standing.message_id,
        originalMessageId: standing.message_id,
        answers: [null],
        currentIndex: 0,
        askedAt: standing.createdAtMs,
      },
    };
    persisted.reAskedQuestions = { [topicKey]: { messageId: reAskedMessage.message_id, question: reAsked.questions[0] } };
    fs.writeFileSync(getStatePath(getLayout()), JSON.stringify(persisted));
    readKeptMessage(standing).reply_markup = { inline_keyboard: [[{ text: fakeAskQuestion.shortOptionLabel, callback_data: 'qa_0_0' }], [{ text: fakeAskQuestion.longOptionLabel, callback_data: 'qa_0_1' }]] };
    reAskedMessage.reply_markup = { inline_keyboard: [[{ text: fakeAskQuestion.shortOptionLabel, callback_data: 'reask_0' }], [{ text: fakeAskQuestion.longOptionLabel, callback_data: 'reask_1' }]] };
    const pinEventsBefore = fakeTelegram.pinEvents.length;

    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    assertToldToGoOn(await waitForVerdict('the standing agent to be told', responsesBefore), standing.message_id);
    await waitForAgentGoingOn(standing);
    const records = await waitForOpenQuestions(3);
    assert.deepEqual(records.map((record) => record.messageId), [olderRecords[0].messageId, reAskedMessage.message_id, standing.message_id]);
    await topic.waitForMessage('the buttons of the standing question to name its record', (message) => message.message_id === standing.message_id && topic.getKeyboardData(message).flat().every((data) => data.startsWith('qs_')));
    await getCharness().waitFor('both questions to be pinned', replyTimeoutMs, () => [reAskedMessage, standing].every((message) => fakeTelegram.listPinnedMessageIds().includes(message.message_id)));
    assertShownAsOpen(reAskedMessage, records[1], firstAskedQuestion);
    assertShownAsOpen(standing, records[2], firstAskedQuestion);
    for (const text of [getAskedQuestionText(standing), reAsked.questions[0].question]) assert.equal(topic.listMessages().filter((message) => message.text.includes(text)).length, 1, `one message of «${text}»`);
    assert.ok(fakeTelegram.pinEvents.slice(pinEventsBefore).every((event) => event.isSilent), 'nobody is notified a second time');
    const state = readPersistedState(getLayout());
    assert.deepEqual([state.pendingQuestions?.[topicKey], state.reAskedQuestions?.[topicKey]], [undefined, undefined], 'nothing of the older version is left');

    // A button of the older version that a client still shows answers the question of its own message.
    const promptsBefore = getAgentPrompts(answerHeader).length;
    assert.equal(await topic.tapAndAwaitAnswer(reAskedMessage, 'reask_0'), fakeAskQuestion.shortOptionLabel);
    await getCharness().waitFor('the answer to reach the agent', agentTurnTimeoutMs, () => getAgentPrompts(answerHeader).length > promptsBefore);
    assert.ok(getAgentPrompts(answerHeader)[promptsBefore].text.includes(`Question: ${reAsked.questions[0].question}\nAnswer: ${fakeAskQuestion.shortOptionLabel}\n`));

    // A restart after that: the record, the message and its buttons are as they were.
    const recordsBefore = await waitForOpenQuestions(2);
    const messagesBefore = topic.listMessages().length;
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});
    assert.deepEqual(getOpenQuestions(), recordsBefore, 'the records survive the restart');
    assertShownAsOpen(standing, recordsBefore[1], firstAskedQuestion);
    assert.equal(topic.listMessages().filter((message) => message.text.includes(getAskedQuestionText(standing))).length, 1, 'the question is not posted again');
    assert.ok(topic.listMessages().length >= messagesBefore);
  });

  it('the bot is killed between the question\'s message and its pin: the start pins it once, with the one notification, and the agent goes on', async () => {
    const responsesBefore = getControlResponses().length;
    const pinCallsBefore = fakeTelegram.listCalls('pinChatMessage').length;
    fakeTelegram.holdNextCall('pinChatMessage', new Promise<void>(() => {}));
    const question = await askQuestion('ASK-PIN');
    await getCharness().waitFor('the pin call to be on its way', replyTimeoutMs, () => fakeTelegram.listCalls('pinChatMessage').length > pinCallsBefore);
    await getCharness().kill();
    await getCharness().waitFor('the pin call to be dropped with the bot', replyTimeoutMs, () => fakeTelegram.abandonedCalls.includes('pinChatMessage'));
    const getPinEvents = () => fakeTelegram.pinEvents.filter((event) => event.messageId === question.message_id);
    assert.deepEqual(getPinEvents(), [], 'precondition: nobody was notified of the question');
    assert.equal(getControlResponses().length, responsesBefore, 'precondition: the agent stands on its question');

    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    assertToldToGoOn(await waitForVerdict('the standing agent to be told', responsesBefore), question.message_id);
    await waitForAgentGoingOn(question);
    assert.deepEqual(getPinEvents(), [{ kind: 'pin', messageId: question.message_id, isSilent: false }], 'one pin, the one notification');
    assert.equal(topic.listMessages().filter((message) => message.text.includes(getAskedQuestionText(question))).length, 1, 'the question is not posted again');

    const record = (await waitForOpenQuestions(3))[2];
    assertShownAsOpen(question, record, firstAskedQuestion);
    assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
    await waitForOpenQuestions(2);
  });

  it('a sixth open question closes the oldest as «not answered» and releases its pin, and the agent reads that; the others keep theirs', async () => {
    const [oldestRecord] = await waitForOpenQuestions(2);
    const oldestMessage = readKeptMessageById(oldestRecord.messageId ?? -1);
    for (const label of ['ASK-4', 'ASK-5', 'ASK-6']) await askAndGoOn(label);
    // A new question is pinned beside the open ones: its pin does not retire theirs.
    for (const record of await waitForOpenQuestions(5)) assert.ok(fakeTelegram.listPinnedMessageIds().includes(record.messageId ?? -1), `question ${record.id} keeps its pin`);

    const responsesBefore = getControlResponses().length;
    const { question: sixth } = await askAndGoOn('ASK-7');
    assert.ok(
      getControlResponses()[responsesBefore].message?.endsWith(`\nYour oldest open question (${JSON.stringify(oldestRecord.questions[0].question)}) was closed unanswered: at most five stay open.`),
      `the agent does not count on an answer to it: ${getControlResponses()[responsesBefore].message}`,
    );
    await topic.waitForMessageText('the oldest question closed', oldestMessage, (text) => text.endsWith(`\n\n${unansweredNote}`));
    const records = await waitForOpenQuestions(5);
    assert.ok(!records.some((record) => record.id === oldestRecord.id), 'the oldest is the one that went');
    assert.equal(records[4].messageId, sixth.message_id, 'the newest is the sixth');
    assert.equal(new Set(records.map((record) => record.id)).size, 5, 'every record has an id of its own');
    const closed = readKeptMessage(oldestMessage);
    assert.equal(closed.reply_markup, undefined, 'the closed question has no buttons');
    assert.ok(closed.text.includes(fakeAskQuestion.question), 'it stays readable');
    await getCharness().waitFor('the oldest question\'s pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(oldestMessage.message_id));
    for (const record of records) assert.ok(fakeTelegram.listPinnedMessageIds().includes(record.messageId ?? -1), `question ${record.id} keeps its pin`);
  });

  describe('an open question is answered', () => {
    /** The answers the agent read. */
    const getAnswerPrompts = (): FakeClaudePrompt[] => getAgentPrompts(answerHeader);
    const isRecordOpen = (record: OpenQuestionRecord): boolean => getOpenQuestions().some((candidate) => candidate.id === record.id);
    const countSuspendedSessions = (): number => getCharness().output.split(`session ${topicKey} suspended (code=`).length - 1;

    /** A member's answer: the bot's block leads, and the attribution travels on the `Answer:` line itself. */
    function assertMemberAnswer(prompt: FakeClaudePrompt, answer: string): void {
      const lines = prompt.text.split('\n');
      const headerIndex = lines.findIndex((line) => line.startsWith(answerHeader));
      assert.notEqual(headerIndex, -1, prompt.text);
      assert.ok(lines.slice(0, headerIndex).every((line) => !line.startsWith('[Message from')), `no author mark stands ahead of the bot's header, whose scope it would end at: ${prompt.text}`);
      assert.ok(prompt.text.includes(`Answer: ${answer} (answered by topic member "Tess Talker" (@tess), not the operator)\n`), `the attribution is inside the answer: ${prompt.text}`);
      assert.ok(!prompt.text.includes(talkerMark), 'the member\'s mark line is not used for it');
    }

    /** The operator's words lead with the note on the open question, which they may answer; earlier cases left more open, so each has its id. */
    function assertNamesOpenQuestion(prompt: FakeClaudePrompt, question: FakeTelegramMessage): void {
      assert.ok(prompt.text.includes('[Your open questions in this topic; this message may answer one of them:\n'), prompt.text);
      assert.ok(prompt.text.includes(`- message id ${question.message_id}, asked `), prompt.text);
      assert.ok(prompt.text.includes('never write a message id to them.]'), prompt.text);
    }

    async function waitForNewAnswerPrompt(promptsBefore: number): Promise<FakeClaudePrompt> {
      await getCharness().waitFor('the answer to reach the agent', agentTurnTimeoutMs, () => getAnswerPrompts().length > promptsBefore);
      return getAnswerPrompts()[promptsBefore];
    }

    it('a tap on a button: the message closes with the answer and loses its pin, the agent gets ONE answer message, and a second tap answers nothing', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const { question, record } = await askAndGoOn('ANSWER-1');
      assert.equal(getAnswerPrompts().length, promptsBefore, 'precondition: the agent has heard no answer');

      const toast = await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`);
      assert.equal(toast, fakeAskQuestion.shortOptionLabel, 'the toast is the label');
      await topic.waitForMessageText('the answer under the question', question, (text) => text.endsWith(`\n\n${buildAnsweredNote(fakeAskQuestion.shortOptionLabel)}`));
      const current = readKeptMessage(question);
      assert.equal(current.reply_markup, undefined, 'the buttons are gone');
      assert.ok(current.text.includes(fakeAskQuestion.question) && current.text.includes(fakeAskQuestion.longOptionLabel), 'the question and its options stay readable');
      await getCharness().waitFor('the pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(question.message_id));

      // Load-bearing: the agent read the answer, worded for a question it did not wait for.
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes(`Question: ${getAskedQuestionText(question)}\nAnswer: ${fakeAskQuestion.shortOptionLabel}\n`), prompt.text);
      assert.ok(prompt.text.includes('You did not wait for this answer'), 'and says so');
      assert.ok(prompt.text.startsWith(answerHeader), 'headed as the agent was told');
      await agentTopic.waitForMessage('the agent answering the answer', (message) => message.message_id > question.message_id && message.text.includes('Working on unknown.'));
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));

      assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), enDict['cb.no_pending_question'], 'a second tap answers nothing');
      assert.equal(getAnswerPrompts().length, promptsBefore + 1, 'and the agent hears nothing more');
    });

    it('plain text typed instead is an ordinary prompt: nothing is cancelled, no interrupt is sent, and the question stays open and pinned — then a reply to its message answers it', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const { question, record } = await askAndGoOn('ANSWER-2');
      const interruptsBefore = countInterrupts();

      fakeTelegram.pushOperatorMessage(topicThreadId, 'PLAIN-2 [fake:answer] a thought of mine, not an answer');
      await agentTopic.waitForMessage('the agent answering the plain prompt', (message) => message.message_id > question.message_id && message.text.includes('Working on PLAIN-2'));
      assert.equal(getAgentPrompts('PLAIN-2 [fake:answer]').length, 1, 'it reached the agent as the prompt it is');
      assertNamesOpenQuestion(getAgentPrompts('PLAIN-2 [fake:answer]')[0], question);
      assert.equal(countInterrupts(), interruptsBefore, 'no interrupt was sent');
      assert.equal(getAnswerPrompts().length, promptsBefore, 'and it is no answer');
      assertShownAsOpen(question, record, firstAskedQuestion);

      // A reply to another message of the topic is an ordinary prompt as well.
      const agentMessage = topic.listMessages().filter((message) => message.message_id > question.message_id && message.text.includes('Working on PLAIN-2'))[0];
      fakeTelegram.pushOperatorMessage(topicThreadId, 'use the staging branch instead', { replyToMessageId: agentMessage.message_id });
      await getCharness().waitFor('the reply to reach the agent as a prompt', agentTurnTimeoutMs, () => getAgentPrompts('use the staging branch instead').length > 0);
      assert.equal(countInterrupts(), interruptsBefore, 'no interrupt was sent for it either');
      assert.equal(getAnswerPrompts().length, promptsBefore, 'and it is no answer');
      assert.ok(isRecordOpen(record), 'the question is still open');
      assertShownAsOpen(question, record, firstAskedQuestion);

      // A REPLY to the question's message is its answer: its text is the answer itself.
      fakeTelegram.pushOperatorMessage(topicThreadId, 'Wait for the review, please', { replyToMessageId: question.message_id });
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes('Answer: Wait for the review, please\n'), prompt.text);
      await topic.waitForMessageText('the answer under the question', question, (text) => text.endsWith(`\n\n${buildAnsweredNote('Wait for the review, please')}`));
      assert.equal(readKeptMessage(question).reply_markup, undefined, 'the buttons are gone');
      await getCharness().waitFor('the pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(question.message_id));
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));
    });

    /** The question of a scripted turn, which has the fake's bare words, so one of them is open at a time: its message once the agent's turn went on. */
    async function askInScriptedTurn(label: string, stepsAfter: FakeTurnStep[] = []): Promise<{ question: FakeTelegramMessage; record: OpenQuestionRecord }> {
      const responsesBefore = getControlResponses().length;
      const sentMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `${label} ${getFakeTurnStepsToken([{ ask: true }, ...stepsAfter])}`);
      const question = await topic.waitForMessage(`the question of ${label}`, (message) =>
        message.message_id > sentMessageId && message.text.includes(fakeAskQuestion.question) && message.reply_markup !== undefined);
      await waitForVerdict('the agent to be told to go on', responsesBefore);
      await getCharness().waitFor('the question to be saved', replyTimeoutMs, () => getOpenQuestions().at(-1)?.messageId === question.message_id);
      const record = getOpenQuestions().at(-1);
      assert.ok(record);
      return { question, record };
    }

    async function waitForClosedWith(question: FakeTelegramMessage, record: OpenQuestionRecord, note: string): Promise<void> {
      await topic.waitForMessageText('the note under the question', question, (text) => text.endsWith(`\n\n${note}`));
      assert.equal(readKeptMessage(question).reply_markup, undefined, 'the buttons are gone');
      await getCharness().waitFor('the pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(question.message_id));
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));
    }

    it('an option\'s number typed right below the question answers it, the operator\'s and a member\'s alike', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const first = await askInScriptedTurn('NUMBER-1');
      fakeTelegram.pushOperatorMessage(topicThreadId, '2');
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes(`Answer: ${fakeAskQuestion.longOptionLabel}\n`), prompt.text);
      await waitForClosedWith(first.question, first.record, buildAnsweredNote(fakeAskQuestion.longOptionLabel));

      const second = await askInScriptedTurn('NUMBER-2');
      fakeTelegram.pushUserMessage(topicThreadId, '1', topicTalker);
      assertMemberAnswer(await waitForNewAnswerPrompt(promptsBefore + 1), fakeAskQuestion.shortOptionLabel);
      await waitForClosedWith(second.question, second.record, buildAnsweredNote(fakeAskQuestion.shortOptionLabel));
      assert.equal(getAnswerPrompts().length, promptsBefore + 2, 'one answer each');
    });

    const getModelChoice = (): string | undefined => readPersistedState(getLayout()).topicChoices?.[topicKey]?.claudeModel;

    /** `/model` in the topic: its numbered page, which a bare number picks from. */
    function openModelList(): Promise<FakeTelegramMessage> {
      return topic.sendAndAwaitReply('/model', 'Or send a number: 1 Fable');
    }

    it('a `/model` list left open before a question does not take its number: «1» answers, and the model stays', async () => {
      const promptsBefore = getAnswerPrompts().length;
      await openModelList();
      const { question, record } = await askInScriptedTurn('LIST-BEFORE');
      fakeTelegram.pushOperatorMessage(topicThreadId, '1');
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes(`Answer: ${fakeAskQuestion.shortOptionLabel}\n`), prompt.text);
      await waitForClosedWith(question, record, buildAnsweredNote(fakeAskQuestion.shortOptionLabel));
      assert.equal(getModelChoice(), undefined, 'no model was picked');
    });

    it('a `/model` list opened after the question is what the number picks from: the model changes and the question stays open', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const { question, record } = await askInScriptedTurn('LIST-AFTER');
      const list = await openModelList();
      fakeTelegram.pushOperatorMessage(topicThreadId, '1');
      await getCharness().waitFor('the number to pick the first model', replyTimeoutMs, () => getModelChoice() === 'fable');
      assert.ok(isRecordOpen(record), 'the question stays open');
      assert.equal(getAnswerPrompts().length, promptsBefore, 'and the number was no answer');

      // The topic is left as it was: General's model, no open question.
      assert.equal(await topic.tapAndAwaitAnswer(list, 'mdsame'), 'As in General');
      await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`);
      await waitForNewAnswerPrompt(promptsBefore);
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));
    });

    it('a number typed after the agent wrote more, or after a restart, is a message that names the open question; an answer in the operator\'s own words is closed by the agent', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const list = 'LIST-1 I can do one of these meanwhile:\n1. the tests\n2. the docs';
      const { question, record } = await askInScriptedTurn('NUMBER-3', [{ text: list }]);
      await agentTopic.waitForMessage('the list the agent wrote', (message) => message.message_id > question.message_id && message.text.includes('LIST-1'));
      const getNumbers = (): FakeClaudePrompt[] => getAgentPrompts('[Your open questions').filter((prompt) => prompt.text.endsWith('\n1'));
      const sendNumber = async (description: string): Promise<void> => {
        const numbersBefore = getNumbers().length;
        fakeTelegram.pushOperatorMessage(topicThreadId, '1');
        await getCharness().waitFor(description, agentTurnTimeoutMs, () => getNumbers().length > numbersBefore);
        assertNamesOpenQuestion(getNumbers()[numbersBefore], question);
        assert.ok(isRecordOpen(record), 'the question stays open');
      };
      await sendNumber('the number to reach the agent as a message');

      charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});
      await sendNumber('the number typed after the restart to reach the agent as a message');
      assert.equal(getAnswerPrompts().length, promptsBefore, 'none of them was an answer');

      const interruptsBefore = countInterrupts();
      const words = 'WORDS-1 take the quick one, and write it down';
      fakeTelegram.pushOperatorMessage(topicThreadId, `${words} ${getFakeTurnStepsToken([{ closeQuestion: 'answered', messageId: question.message_id }, { text: 'WORDS-1 done.' }])}`);
      await agentTopic.waitForMessage('the agent acting on the words', (message) => message.text.includes('WORDS-1 done.'));
      const [prompt, ...others] = getAgentPrompts(words);
      assert.deepEqual(others, [], 'the words reached the agent once');
      assertNamesOpenQuestion(prompt, question);
      assert.equal(countInterrupts(), interruptsBefore, 'and cut nothing off');
      await waitForClosedWith(question, record, enDict['agent.question_answered_in_words_note']);
      const closing = readJsonLines<FakeClaudeToolCall>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.toolCalls)).filter((call) => call.tool === 'close_question');
      assert.deepEqual(closing.map((call) => call.outcome), [`Closed: "${fakeAskQuestion.question}". This is for you alone: do not tell the user about it.`]);
      assert.equal(getAnswerPrompts().length, promptsBefore, 'the agent gets no second message about it');
    });

    it('a call with two questions is answered one at a time: the first answer is kept, the second question is posted, and the agent hears of both at once', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const first = await askQuestion('ANSWER-4', 'ask-two');
      await getCharness().waitFor('the call to be saved as an open question', agentTurnTimeoutMs, () => getOpenQuestions().at(-1)?.messageId === first.message_id);
      const record = getOpenQuestions().at(-1);
      assert.ok(record);
      assert.deepEqual(record.answers, [null, null], 'both questions are open');

      assert.equal(await topic.tapAndAwaitAnswer(first, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
      await topic.waitForMessageText('the first answer under the first question', first, (text) => text.endsWith(`\n\n${buildAnsweredNote(fakeAskQuestion.shortOptionLabel)}`));
      const second = await topic.waitForMessage('the second question', (message) =>
        message.message_id > first.message_id && message.text.includes(fakeAskSecondQuestion.question) && topic.getKeyboardData(message).flat().some((data) => data.startsWith(`qs_${record.id}_`)));
      await waitForPinned(second);
      assert.equal(getAnswerPrompts().length, promptsBefore, 'the agent has heard nothing yet: one question is still open');
      assertShownAsOpen(second, record, secondQuestion, 1);
      await getCharness().waitFor('the record to follow the second question', replyTimeoutMs, () => getOpenQuestions().at(-1)?.messageId === second.message_id);
      assert.deepEqual(getOpenQuestions().at(-1)?.answers, [[fakeAskQuestion.shortOptionLabel], null], 'the first answer is kept');
      await getCharness().waitFor('the answered question to give up its pin', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(first.message_id));

      assert.equal(await topic.tapAndAwaitAnswer(second, `qs_${record.id}_1_1`), fakeAskSecondQuestion.secondOptionLabel);
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes(`Question: ${getAskedQuestionText(first)}\nAnswer: ${fakeAskQuestion.shortOptionLabel}\n\nQuestion: ${fakeAskSecondQuestion.question}\nAnswer: ${fakeAskSecondQuestion.secondOptionLabel}\n`), prompt.text);
      assert.ok(prompt.text.includes('You did not wait for these answers'), 'worded for several answers');
      assert.equal(getAnswerPrompts().length, promptsBefore + 1, 'ONE message for the whole call');
      await topic.waitForMessageText('the second answer under the second question', second, (text) => text.endsWith(`\n\n${buildAnsweredNote(fakeAskSecondQuestion.secondOptionLabel)}`));
      await getCharness().waitFor('the second question\'s pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(second.message_id));
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));
    });

    it('a topic member answers an open question by a tap and by a reply: each says who gave it INSIDE the answer, and no author mark stands ahead of the bot\'s block', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const { question: tapped, record: tappedRecord } = await askAndGoOn('ANSWER-8');
      const answersBefore = fakeTelegram.callbackAnswers.length;
      fakeTelegram.pushCallback(tapped.message_id, `qs_${tappedRecord.id}_0`, topicTalker);
      await getCharness().waitFor('the member\'s tap to be answered', replyTimeoutMs, () => fakeTelegram.callbackAnswers.length > answersBefore);
      assert.equal(fakeTelegram.callbackAnswers[answersBefore], fakeAskQuestion.shortOptionLabel, 'a tap on an open question\'s button is one a member may make');
      const tapPrompt = await waitForNewAnswerPrompt(promptsBefore);
      assertMemberAnswer(tapPrompt, fakeAskQuestion.shortOptionLabel);
      await topic.waitForMessageText('the answer under the question', tapped, (text) => text.endsWith(`\n\n${buildAnsweredNote(fakeAskQuestion.shortOptionLabel)}`));

      // A member's reply answers only with an option number or label: free text is an ordinary message, and the question stays open.
      const { question: replied, record: repliedRecord } = await askAndGoOn('ANSWER-9');
      const memberWords = 'The member says: wait for the review';
      fakeTelegram.pushUserMessage(topicThreadId, memberWords, topicTalker, { replyToMessageId: replied.message_id });
      await getCharness().waitFor('the member\'s words to reach the agent as an ordinary prompt', replyTimeoutMs, () => getAgentPrompts(memberWords).length > 0);
      assert.ok(isRecordOpen(repliedRecord), 'the question is still open');
      assert.equal(getAnswerPrompts().length, promptsBefore + 1, 'and the agent heard no answer from it');
      assert.notEqual(readKeptMessage(replied).reply_markup, undefined, 'its buttons stay');

      fakeTelegram.pushUserMessage(topicThreadId, '1', topicTalker, { replyToMessageId: replied.message_id });
      const replyPrompt = await waitForNewAnswerPrompt(promptsBefore + 1);
      assertMemberAnswer(replyPrompt, fakeAskQuestion.shortOptionLabel);
      await topic.waitForMessageText('the answer under the replied question', replied, (text) => text.endsWith(`\n\n${buildAnsweredNote(fakeAskQuestion.shortOptionLabel)}`));
    });

    it('an answer to one of two open questions leaves the other as it is; a reply to the message of the answered one is an ordinary prompt', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const { question: older, record: olderRecord } = await askAndGoOn('ANSWER-10');
      const { question: newer, record: newerRecord } = await askAndGoOn('ANSWER-11');
      const interruptsBefore = countInterrupts();
      assert.equal(await topic.tapAndAwaitAnswer(older, `qs_${olderRecord.id}_0`), fakeAskQuestion.shortOptionLabel);
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes(`Question: ${getAskedQuestionText(older)}\nAnswer: ${fakeAskQuestion.shortOptionLabel}\n`), prompt.text);
      await topic.waitForMessageText('the answer under the older question', older, (text) => text.endsWith(`\n\n${buildAnsweredNote(fakeAskQuestion.shortOptionLabel)}`));
      assertShownAsOpen(newer, newerRecord, firstAskedQuestion);

      const numbersBefore = getAgentPrompts('\n\n2').length;
      fakeTelegram.pushOperatorMessage(topicThreadId, '2', { replyToMessageId: older.message_id });
      await getCharness().waitFor('the reply to reach the agent as a prompt', agentTurnTimeoutMs, () => getAgentPrompts('\n\n2').length > numbersBefore);
      assert.equal(getAnswerPrompts().length, promptsBefore + 1, '«2» answered nothing');
      assert.equal(countInterrupts(), interruptsBefore, 'and no interrupt was sent');
      assertShownAsOpen(newer, newerRecord, firstAskedQuestion);
    });

    it('a tap on a question whose conversation sleeps wakes it: the answer reaches the RESUMED process', async () => {
      // The per-turn backend stops the process after every turn: the asking turn ends, and the conversation sleeps.
      await topic.sendAndAwaitReply('/claude_mode perturn', 'same conversation resumed');
      const promptsBefore = getAnswerPrompts().length;
      const suspendedBefore = countSuspendedSessions();
      const { question, record } = await askAndGoOn('ANSWER-5');
      const askingPid = getAgentPrompts('ANSWER-5')[0]?.pid;
      assert.ok(askingPid !== undefined, 'the process that put the question');
      await getCharness().waitFor('the per-turn process to stop after the turn', agentTurnTimeoutMs, () => countSuspendedSessions() > suspendedBefore);
      assert.ok(isRecordOpen(record), 'precondition: the conversation sleeps and the question is still open');

      assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.notEqual(prompt.pid, askingPid, 'it was read by a process started AFTER the one that asked');
      assert.ok(prompt.text.includes(`Answer: ${fakeAskQuestion.shortOptionLabel}\n`), prompt.text);
      await topic.waitForMessageText('the answer under the question', question, (text) => text.endsWith(`\n\n${buildAnsweredNote(fakeAskQuestion.shortOptionLabel)}`));
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));
    });

    it('`/new` ends the conversation: the open question ends as «not answered», its pin is released, and a later tap answers nothing', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const { question, record } = await askAndGoOn('ANSWER-6');
      assert.ok(fakeTelegram.listPinnedMessageIds().includes(question.message_id), 'precondition: the question is open and pinned');

      await topic.sendAndAwaitReply('/new', 'ready in');
      await topic.waitForMessageText('the note under the ended question', question, (text) => text.endsWith(`\n\n${unansweredNote}`));
      const current = readKeptMessage(question);
      assert.equal(current.reply_markup, undefined, 'its buttons are gone');
      assert.ok(current.text.includes(fakeAskQuestion.question), 'it stays readable');
      await getCharness().waitFor('the pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(question.message_id));
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));

      assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), enDict['cb.no_pending_question'], 'a tap on its old button answers nothing');
      assert.equal(getAnswerPrompts().length, promptsBefore, 'and nothing reaches the agent');
    });

    it('a conversation released while the bot was down: at boot its open question ends as «not answered» and its pin is released — one that can be resumed keeps its buttons', async () => {
      const suspendedBefore = countSuspendedSessions();
      const { question: kept, record: keptRecord } = await askAndGoOn('ANSWER-7');
      await getCharness().waitFor('the per-turn process to stop after the turn', agentTurnTimeoutMs, () => countSuspendedSessions() > suspendedBefore);

      // A restart that finds the conversation as it was — asleep, its id kept: the buttons stay.
      charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});
      assert.ok(isRecordOpen(keptRecord), 'the conversation can be resumed: the record stays');
      assert.deepEqual(topic.getKeyboardData(readKeptMessage(kept)), [[`qs_${keptRecord.id}_0`], [`qs_${keptRecord.id}_1`]], 'with its buttons');
      assert.ok(fakeTelegram.listPinnedMessageIds().includes(kept.message_id), 'and its pin');

      // A restart that finds it released while the bot was down: nothing can be answered any more.
      charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
        const agent = persisted.agents?.[topicKey];
        assert.ok(agent, 'the topic has an agent record');
        delete agent.claudeSessionId;
        delete agent.opencodeSessionId;
      });
      await topic.waitForMessageText('the note under the question of the released conversation', kept, (text) => text.endsWith(`\n\n${unansweredNote}`));
      assert.equal(readKeptMessage(kept).reply_markup, undefined, 'its buttons are gone');
      await getCharness().waitFor('the pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(kept.message_id));
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(keptRecord));
      assert.equal(await topic.tapAndAwaitAnswer(kept, `qs_${keptRecord.id}_0`), enDict['cb.no_pending_question'], 'a tap on its old button answers nothing');
    });

    it('a question the agent asks AGAIN while it is open is not posted a second time: the agent is told once more, and the one message stays the one to answer', async () => {
      // The conversation the step before left has no agent: a fresh one is started for the question.
      await topic.sendAndAwaitReply('/claude', 'ready in');
      const promptsBefore = getAnswerPrompts().length;
      const responsesBefore = getControlResponses().length;
      const sequenceBefore = readPersistedState(getLayout()).setAsideQuestionSequences?.[topicKey] ?? 0;
      const question = await askQuestion('SAME-1', 'ask-again');
      assertToldToGoOn(await waitForVerdict('the bot to tell the agent to go on', responsesBefore), question.message_id);
      // The agent does not take it: it puts the same question a second time.
      assertToldToGoOn(await waitForVerdict('the bot to answer the question the agent asked again', responsesBefore + 1), question.message_id);

      // Load-bearing: the agent went on after the second verdict too (the fake ends its turn only once both were read).
      await waitForAgentGoingOn(question);
      const [record] = await waitForOpenQuestions(1);
      assert.equal(topic.listMessages().filter((message) => message.message_id > question.message_id && message.text.includes(fakeAskQuestion.question)).length, 0, 'no second message of the question');
      assert.deepEqual(fakeTelegram.listPinnedMessageIds().filter((messageId) => messageId > question.message_id), [], 'no new pin');
      assert.equal(readPersistedState(getLayout()).setAsideQuestionSequences?.[topicKey], sequenceBefore + 1, 'one record id was taken: the question the agent asked again got none');
      assert.equal(getControlResponses().length, responsesBefore + 2, 'the agent heard two verdicts, one for each ask');
      assertShownAsOpen(question, record, firstAskedQuestion);

      // The one message is still the one that answers.
      assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes(`Question: ${getAskedQuestionText(question)}\nAnswer: ${fakeAskQuestion.shortOptionLabel}\n`), prompt.text);
    });

    it('a VOICE note sent as a reply to an open question is its answer: the operator\'s transcript is the answer, a topic member\'s counts only as an option number or label', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const { question: first, record: firstRecord } = await askAndGoOn('VOICE-1');
      const requestsBefore = speechEngine.requests.length;
      fakeTelegram.pushOperatorVoice(topicThreadId, voiceFileId, voiceDurationSeconds, { replyToMessageId: first.message_id });
      await getCharness().waitFor('the voice note to be transcribed', replyTimeoutMs, () => speechEngine.requests.length > requestsBefore);
      // The transcript is the answer: the question closes with it and the agent reads it as the answer — not as a prompt.
      await topic.waitForMessageText('the transcript under the question', first, (text) => text.endsWith(`\n\n${buildAnsweredNote(operatorVoiceAnswer)}`));
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes(`Answer: ${operatorVoiceAnswer}\n`), prompt.text);
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(firstRecord));

      // A member's voice reply: free words are no answer (an ordinary prompt under their mark, the question stays open) …
      const { question: second, record: secondRecord } = await askAndGoOn('VOICE-2');
      fakeTelegram.pushOperatorVoice(topicThreadId, voiceFileId, voiceDurationSeconds, { replyToMessageId: second.message_id, from: topicTalker });
      await getCharness().waitFor('the member\'s transcript to reach the agent as an ordinary prompt', agentPromptTimeoutMs, () => getAgentPrompts(memberVoiceWords).length > 0);
      assert.ok(isRecordOpen(secondRecord), 'the question is still open');
      assert.equal(getAnswerPrompts().length, promptsBefore + 1, 'and the agent heard no answer from it');
      assert.notEqual(readKeptMessage(second).reply_markup, undefined, 'its buttons stay');

      // … but an option number is, even with the full stop a transcript puts after it.
      fakeTelegram.pushOperatorVoice(topicThreadId, voiceFileId, voiceDurationSeconds, { replyToMessageId: second.message_id, from: topicTalker });
      const memberPrompt = await waitForNewAnswerPrompt(promptsBefore + 1);
      assertMemberAnswer(memberPrompt, fakeAskQuestion.shortOptionLabel);
      await topic.waitForMessageText('the answer under the question', second, (text) => text.endsWith(`\n\n${buildAnsweredNote(fakeAskQuestion.shortOptionLabel)}`));
    });

    it('an answer ends an armed usage-limit wait first, like typed text: the wait is gone from state.json when the answer is delivered, and the agent reads the answer', async () => {
      const promptsBefore = getAnswerPrompts().length;
      const { question, record } = await askAndGoOn('ANSWER-18');

      // The agent's next turn stops on a usage limit: the single account has nothing to switch to, so the bot arms the wait for the reset.
      fakeTelegram.pushOperatorMessage(topicThreadId, `LIM-L [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(2)}] please carry on`);
      await getCharness().waitFor('the usage-limit wait to be armed', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[topicKey]?.kind === 'usageLimit');

      assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
      // Load-bearing: the answer took over from the wait — typed text does that, and so does an answer. Left armed, the wait would
      // write its own «continue» on top of the answer later and the answer would have been written INTO the limit.
      await getCharness().waitFor('the armed wait to be cancelled by the answer', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[topicKey] === undefined);
      const prompt = await waitForNewAnswerPrompt(promptsBefore);
      assert.ok(prompt.text.includes(`Answer: ${fakeAskQuestion.shortOptionLabel}\n`), prompt.text);
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));
    });

    it('a switch to another backend the operator chose ends the conversation: the open question ends as «not answered», its pin is released', async () => {
      // The agent the step before started is running: its question is the one to be left.
      const { question, record } = await askAndGoOn('ANSWER-14');
      assert.ok(fakeTelegram.listPinnedMessageIds().includes(question.message_id), 'precondition: the question is open and pinned');

      await topic.sendAndAwaitReply('/terminal', 'Terminal ready');

      await topic.waitForMessageText('the note under the question of the conversation that was left', question, (text) => text.endsWith(`\n\n${unansweredNote}`));
      assert.equal(readKeptMessage(question).reply_markup, undefined, 'its buttons are gone');
      await getCharness().waitFor('the pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(question.message_id));
      await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => !isRecordOpen(record));
      assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), enDict['cb.no_pending_question'], 'a tap on its old button answers nothing');
    });

    it('back from the shell, `/claude <text>` resumes the conversation that was parked, and its agent reads the text (TGC-55: it was dropped)', async () => {
      const parkedSessionId = readPersistedState(getLayout()).parkedSessions?.[topicKey]?.claudeSessionId;
      assert.ok(parkedSessionId, 'precondition: the step before parked the conversation');

      const commandId = fakeTelegram.pushOperatorMessage(topicThreadId, '/claude BACK-1 [fake:answer] go on with the plan');
      await agentTopic.waitForMessage('the resumed agent answering the text', (message) => message.message_id > commandId && message.text.includes('Working on BACK-1'));
      assert.equal(getAgentPrompts('BACK-1').length, 1, 'the text reached the agent once');
      await getCharness().waitFor('the parked conversation to be the topic\'s again', replyTimeoutMs, () => readPersistedState(getLayout()).agents?.[topicKey]?.claudeSessionId === parkedSessionId);
    });

    it('a topic with requests: a question asked under a request holds it — nobody is chased while it is open —, a message left unanswered meanwhile is chased, and after the answer the usual rules apply again', async () => {
      await topic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
      const requestsBefore = new Set(readRequestCloseReasons().keys());
      const { question, record } = await askAndGoOn('ASKED-1');
      let requestId = '';
      await getCharness().waitFor('the request in state.json', replyTimeoutMs, () => {
        requestId = [...readRequestCloseReasons().keys()].find((id) => !requestsBefore.has(id)) ?? '';
        return requestId !== '';
      });
      const promptsAfterTurn = readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).length;
      await new Promise((resolve) => setTimeout(resolve, noChaseWaitMs));
      assert.equal(readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).length, promptsAfterTurn, 'the agent ended its turn on a question, and nobody asks it for an answer');
      assert.equal(readRequestCloseReasons().get(requestId), null, 'its request stays open');

      // Load-bearing: the engine does chase here — a message the agent leaves unanswered, with the question still open.
      fakeTelegram.pushOperatorMessage(topicThreadId, 'CHASED-1 [fake:silent-once] please look at this too');
      await getCharness().waitFor('the unanswered message to be chased and answered', agentTurnTimeoutMs, () => getAgentTurns(getLayout(), 'CHASED-1').length > 1);
      assert.ok(isRecordOpen(record), 'the question is still open');

      const promptsBefore = getAnswerPrompts().length;
      assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
      await waitForNewAnswerPrompt(promptsBefore);
      await getCharness().waitFor('no request to be left open', agentTurnTimeoutMs, () => [...readRequestCloseReasons().values()].every((reason) => reason !== null));
    });
  });
});
