/**
 * @description The Telegram views end to end, at PROCESS level (request/answer
 * plan S6–S9): the BUILT charness, started the way an isolated instance is
 * started (`scripts/run-isolated.sh` with its own env file), serving Telegram
 * only, against a fake Bot API on loopback (`telegramE2e/fakeTelegram.ts`) and
 * a fake `claude` (`jiraE2e/fakeClaude.ts`, via `CLAUDE_BIN`) that answers
 * through the real bot MCP. The test plays the operator in one forum topic.
 * One flow, in order:
 *
 *   isolation checked before the boot: a private tmux server in a private
 *   TMUX_TMPDIR, a temp HOME, DATA_DIR and WORK_ROOT, a PATH with no real agent
 *   → the topic is bound to a folder
 *   → `/verbosity`: the picker shows the detail row and the view row, ✓ on the
 *     defaults; a tap on a view button persists it and re-renders the picker
 *   → `/status` names the view; the typed forms set a view and reject a bad one
 *   → charness restarted: the view survives
 *   → the fake agent started; in «Stream + answers» a message opens a request
 *     the agent answers through the bot MCP; in «Answers only» the header says
 *     the plain text and the thinking are not shown; in the full stream no request is opened; a
 *     silent turn is woken; `/schedule` and a scheduled run are requests too — the run is announced by one SILENT line
 *     with its prompt folded under it, never pinned, while a reminder that fires beside it is still pinned and the
 *     pinned alert an earlier version left on a check is unpinned by that check's next run
 *   → every answer is pinned with a notification and only the latest stays
 *     pinned, across a restart; a restart that finds the bot MCP port held for a
 *     moment waits it out, so the re-adopted agent still answers; an agent that
 *     never answers gets a pinned alert, released when the next message
 *     supersedes its request
 *   → two messages in a row from the operator merge into ONE open request whose
 *     header names the replaced one and asks for only what it adds; two messages in
 *     a row from two people stay two open requests, each answered on its own
 *   → in «Answers only» a turn posts nothing but its pinned answer — no text, no
 *     status, no thinking, no tool result — while the typing indicator still
 *     runs; back in «Stream + answers» the same turn shows its stream again
 *   → the text the agent streamed before its answer lands ABOVE the pinned answer, whether
 *     it was streamed an instant before (not yet read from the CLI's output) or sits in
 *     the 3 s output debounce when the answer comes (a long one, sent as several messages,
 *     with the CLI's tool call for the answer already read); the same above the messages
 *     it sends through `send_messages_to_user`
 *   → a Bot API call that never answers (the send of the turn's text) is aborted at the send queue's
 *     deadline: the text is sent once, never again, and the answer queued behind it still goes out
 *   → `reply_to`: a reminder sent with the id the question's send result named is a reply to it, across a restart, and so is an
 *     `answer_request` answer; a reply Telegram refuses or whose question was deleted goes out plain and the agent is told
 *   → a batch of `send_messages_to_user`: the message Telegram failed is sent again, the one it never answered is not, the
 *     one after it still arrives, the agent is told which item is which, and the tool's own «🔧» frame is gone before the first
 *   → Telegram refusing the markup of a «🔧 tool» status frame: after a restart (no frame on
 *     screen) the frame is created again as plain text; a status frame that its own turn's text
 *     outran while it waited behind earlier unposted text is never posted at all
 *
 * Nothing leaves the machine: the Bot API and the bot MCP are on loopback, the
 * agent is the fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramCall, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { botMcpServerName, fakeClaudeHoldReleaseFileName, fakeClaudeLogFileNames, getFakeDigestMessageText, getFakeStreamTextEnd, type FakeClaudeAnswer, type FakeClaudePrompt, type FakeClaudeToolCall, type FakeClaudeTurn } from './jiraE2e/fakeClaudeContract';
import type { ClosedRequestRecord, OpenRequestState } from '../requests/types';
import type { ScheduleRecord } from '../scheduler/types';
import {
  assertMcpListeningOn,
  builtCliPath,
  countJsonStreamTurnEnds,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getInstanceEnvNames,
  getProcessEnvNames,
  getTmuxEnv,
  getUnservedPort,
  holdPort,
  IsolatedCharness,
  isolatedLaunchEnvNames,
  listTmuxServerSocketNames,
  listTmuxSessions,
  readClosedRequests as readClosedRequestsOf,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { telegramSendOperationDeadlineMs } from '../rateLimiter';
import type { TopicChoices } from '../topicChoices';

/** The repo's placeholder group and a topic in it; the operator is its creator. */
const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
/** A second group admin: the bot serves them too, and their requests are their own (never merged with the operator's). */
const colleague = { id: 535353, is_bot: false, first_name: 'Colleague' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
/** The boot's last line before `bot.launch`, which resolves only when polling stops. */
const launchLine = 'Launching Telegraf bot (long polling';
const bootTimeoutMs = 60 * 1000;
/** A command's reply: a poll round trip and the paced send. */
const replyTimeoutMs = 20 * 1000;
/** A session start, a turn and the agent's answer through the bot MCP — or a silent turn plus its wake-up. */
const answerTimeoutMs = 60 * 1000;
/** How soon after the restart the seeded scheduled run is due. */
const seededRunDelayMs = 3 * 1000;
/** The scheduled run's prompt: the label the fake answers, and markup characters that must reach Telegram escaped. */
const seededRunPrompt = 'TOPIC-6 [fake:answer] <b>not markup</b> & more';
/** The seeded reminder's text, which the bot posts and pins itself. */
const seededReminderText = 'Take the evening pills';
/**
 * The «Answers only» turn's label and tool name: words no other turn uses, so what that turn posts can be told from the earlier
 * turns' output still in flight. The label starts with a word of its own, so it is not the prefix of any other turn's label.
 */
const answersOnlyTurnLabel = 'ANSWERSONLY-1';
const answersOnlyToolName = 'ReadAnswersOnly';
/** The labels of the two turns whose stream text must land above their answer: words no other turn uses (`ANSWERSONLY-1` is another's). */
const answerOrderBatchTurnLabel = 'ANSWERORDER-1';
const answerOrderDebounceTurnLabel = 'ANSWERORDER-2';
const sendMessagesOrderTurnLabel = 'ANSWERORDER-3';
/** How long after its text a turn answers: past the adapter's 350 ms batch window, inside the bot's 3 s output debounce. */
const answerAfterStreamedTextMs = 1000;
/**
 * The deadline of one Bot API call of the topic's send queue: a call the fake Bot API never answers settles as «outcome unknown»
 * this long after it started. The production one, not a shorter test window: the status step holds a send on purpose while two
 * more agent turns run behind it, and on a loaded machine that may take longer than a short window — the hold must outlast it.
 */
const sendOperationDeadlineMs = telegramSendOperationDeadlineMs;
/** A tool status frame as the topic shows it: `🔧 <tool name>` alone on its line, with no result (`→`) under it. */
const toolStatusFrameRe = /^🔧 [^\n→]*$/;
/** How long a turn runs before its tool call when what it streamed first must reach the topic on its own: past the bot's 300 ms tail poll. */
const toolStatusFrameSettleMs = 1500;
/** A streamed text of three Telegram messages (the cap is 4096 characters each). */
const longStreamTextChars = 9000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let defaultTmuxSessionsBefore: string[] = [];
/** The bot MCP's port, the same on every start (see {@link assertMcpListeningOn}). */
let schedulerMcpPort = 0;

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

/** The bot's messages in the test topic. */
function listTopicMessages(): FakeTelegramMessage[] {
  return fakeTelegram.listBotMessages(topicThreadId);
}

/** Wait for a bot message in the topic that `check` accepts, newest first; resolves it. */
async function waitForTopicMessage(description: string, check: (message: FakeTelegramMessage) => boolean): Promise<FakeTelegramMessage> {
  let found: FakeTelegramMessage | undefined;
  await getCharness().waitFor(description, replyTimeoutMs, () => {
    found = [...listTopicMessages()].reverse().find(check);
    return found !== undefined;
  });
  if (!found) throw new Error(`no message for ${description}`);
  return found;
}

/** The operator writes in the topic and the bot's next reply containing `expectedText` is awaited. */
async function sendAndAwaitReply(text: string, expectedText: string): Promise<FakeTelegramMessage> {
  const sentAfterId = fakeTelegram.pushOperatorMessage(topicThreadId, text);
  return waitForTopicMessage(`a reply to "${text}" with "${expectedText}"`, (message) => message.message_id > sentAfterId && message.text.includes(expectedText));
}

/** The button labels of a picker message, row by row. */
function getKeyboardLabels(message: FakeTelegramMessage): string[][] {
  return (message.reply_markup?.inline_keyboard ?? []).map((row) => row.map((button) => button.text));
}

function getKeyboardData(message: FakeTelegramMessage): string[][] {
  return (message.reply_markup?.inline_keyboard ?? []).map((row) => row.flatMap((button) => ('callback_data' in button ? [button.callback_data] : [])));
}

/** Ready = the boot reached its launch AND this run's polling reached the fake, with the bot MCP on its fixed port. */
async function startCharness(): Promise<void> {
  charness ??= new IsolatedCharness(getLayout());
  const pollsBefore = fakeTelegram.listCalls('getUpdates').length;
  const outputStart = charness.output.length;
  await charness.start(bootTimeoutMs, (runOutput) => runOutput.includes(launchLine) && fakeTelegram.listCalls('getUpdates').length > pollsBefore);
  assertMcpListeningOn(charness.output.slice(outputStart), schedulerMcpPort);
}

/** What was chosen in the test topic, as persisted — what a restart reads. */
function readPersistedTopicPrefs(): TopicChoices | undefined {
  const state = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8')) as { topicChoices?: Record<string, TopicChoices> };
  return state.topicChoices?.[`${group.id}:${topicThreadId}`];
}

function readFakeLog<TRecord>(fileName: string): TRecord[] {
  return readJsonLines<TRecord>(path.join(getLayout().fakeLogDir, fileName));
}

/** The fake agent's turns whose text carried `label` (the `KEY-n` token of the operator's message). */
function getTurns(label: string): FakeClaudeTurn[] {
  return readFakeLog<FakeClaudeTurn>(fakeClaudeLogFileNames.turns).filter((turn) => turn.issueKey === label);
}

function getAnswers(label: string): FakeClaudeAnswer[] {
  return readFakeLog<FakeClaudeAnswer>(fakeClaudeLogFileNames.answers).filter((answer) => answer.issueKey === label);
}

/** Wait for the fake agent's first answer for `label` and resolve it. */
async function waitForFakeAnswer(label: string): Promise<FakeClaudeAnswer> {
  await getCharness().waitFor(`the fake agent's answer for ${label}`, answerTimeoutMs, () => getAnswers(label).length > 0);
  return getAnswers(label)[0];
}

/** The closed-request history the ledger keeps, oldest first. */
function readClosedRequests(): ClosedRequestRecord[] {
  return readClosedRequestsOf(getLayout());
}

function readPersistedState(): { openRequests?: Record<string, OpenRequestState>; schedules?: Record<string, ScheduleRecord> } & Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
}

/** The open requests persisted for the test topic (`openRequests` is keyed by the topic's key plus the requester), oldest first. */
function listPersistedOpenTopicRequests(): OpenRequestState[] {
  return Object.entries(readPersistedState().openRequests ?? {})
    .filter(([groupKey]) => groupKey.startsWith(`${group.id}:${topicThreadId}`))
    .map(([, request]) => request)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** A promise the test opens itself: the moment a held Bot API response is let go. */
function createGate(): { whenOpen: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const whenOpen = new Promise<void>((resolve) => { open = resolve; });
  return { whenOpen, open };
}

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

describe('Telegram views end to end: built charness, fake Bot API, fake claude (S6–S9)', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-tg-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, admins: [colleague], group });
    const apiRoot = await fakeTelegram.start();
    const claudeBin = writeFakeClaudeLauncher(layout, null);
    schedulerMcpPort = await getFreeFixedPort();
    writeInstanceEnvFile(layout, {
      CONNECTORS: 'telegram',
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_SOCKET_NAME: layout.tmuxSocketName,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: claudeBin,
      // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: schedulerMcpPort.toString(),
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
  });

  it('isolation holds before the first boot', () => {
    const instance = getLayout();
    assert.deepEqual(fs.readdirSync(instance.tmuxTmpDir), [], 'no tmux server of the instance is running yet');
    const realHome = fs.realpathSync(os.homedir());
    for (const dir of [instance.instanceHome, instance.dataDir, instance.workRoot, instance.tmuxTmpDir]) {
      assert.ok(!dir.startsWith(`${realHome}${path.sep}`), `${dir} is outside the user's HOME`);
    }
    const envNames = getInstanceEnvNames(instance);
    assert.ok(envNames.includes('TELEGRAM_API_ROOT'), 'the Bot API is the fake');
    for (const name of ['TMUX_SOCKET_NAME', 'TMUX_TMPDIR', 'DATA_DIR', 'WORK_ROOT', 'CLAUDE_BIN']) assert.ok(envNames.includes(name), `${name} is set`);
  });

  it('boots Telegram-only against the fake Bot API, started with nothing but run-isolated.sh\'s variables', async () => {
    await startCharness();
    const pid = getCharness().pid;
    const envNames = pid === undefined ? null : getProcessEnvNames(pid);
    if (envNames !== null) assert.deepEqual([...envNames].sort(), [...isolatedLaunchEnvNames].sort());
    assert.ok(fakeTelegram.listCalls('getMe').length > 0, 'the client reached the fake');
    assert.ok(fakeTelegram.listCalls('setMyCommands').length > 0, 'the commands menu was set on the fake');
  });

  it('the topic is bound to a folder and gets its pinned status banner', async () => {
    await sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await getCharness().waitFor('the status banner pin', replyTimeoutMs, () => fakeTelegram.listPinnedMessageIds().length === 1);
    // The banner's pin is silent — it is bookkeeping, not a notification.
    assert.deepEqual(fakeTelegram.pinEvents.map((event) => event.kind), ['pin']);
    assert.equal(fakeTelegram.pinEvents[0].isSilent, true);
  });

  // ── S6 — the view setting in /verbosity ──────────────────────────────

  it('/verbosity shows the detail row and the view row, ✓ on minimal and on the full stream', async () => {
    const picker = await sendAndAwaitReply('/verbosity', 'View: Stream only — as in General');
    assert.match(picker.text, /Detail: minimal — as in General/);
    assert.deepEqual(getKeyboardLabels(picker), [
      ['minimal ✓', 'short', 'full'],
      ['Stream only ✓', 'Stream + answers'],
      ['Answers only'],
      ['All as in General'],
    ]);
    assert.deepEqual(getKeyboardData(picker), [
      ['verb_minimal', 'verb_short', 'verb_full'],
      ['view_stream', 'view_streamAnswers'],
      ['view_answers'],
      ['verbsame'],
    ]);
  });

  it('a tap on «Answers only» persists the view, answers the tap and moves the ✓', async () => {
    const picker = listTopicMessages().find((message) => message.text.startsWith('🔊 Output'));
    assert.ok(picker, 'the picker is in the topic');
    fakeTelegram.pushCallback(picker.message_id, 'view_answers');
    await getCharness().waitFor('the view tap answered', replyTimeoutMs, () => fakeTelegram.callbackAnswers.includes('This topic shows: Answers only'));
    await getCharness().waitFor('the picker re-rendered', replyTimeoutMs, () => getKeyboardLabels(picker)[2]?.[0] === 'Answers only ✓');
    assert.deepEqual(getKeyboardLabels(picker), [
      ['minimal ✓', 'short', 'full'],
      ['Stream only', 'Stream + answers'],
      ['Answers only ✓'],
      ['All as in General'],
    ]);
    await getCharness().waitFor('the view persisted', replyTimeoutMs, () => readPersistedTopicPrefs()?.view === 'answers');
  });

  it('a detail tap keeps the view row: the picker re-renders both rows', async () => {
    const picker = listTopicMessages().find((message) => message.text.startsWith('🔊 Output'));
    assert.ok(picker, 'the picker is in the topic');
    fakeTelegram.pushCallback(picker.message_id, 'verb_full');
    await getCharness().waitFor('the detail tap re-rendered', replyTimeoutMs, () => getKeyboardLabels(picker)[0]?.[2] === 'full ✓');
    assert.deepEqual(getKeyboardLabels(picker), [
      ['minimal', 'short', 'full ✓'],
      ['Stream only', 'Stream + answers'],
      ['Answers only ✓'],
      ['All as in General'],
    ]);
  });

  it('/status names the view; with no agent chosen yet it claims no account', async () => {
    const status = await sendAndAwaitReply('/status', '👁 View: Answers only');
    assert.match(status.text, /^📁 Folder: \S*\/proj$/m, 'the folder by its full path');
    assert.match(status.text, /^⚪ No agent — start \/claude or \/opencode$/m, status.text);
    // The bot falls back to the Claude backend for a topic with no agent chosen: an account read not gated on the chosen agent
    // would name the Claude account here, one the topic never runs on.
    assert.doesNotMatch(status.text, /👤 Account/, status.text);
  });

  it('the typed form sets a view and rejects an unknown word with both vocabularies', async () => {
    await sendAndAwaitReply('/verbosity stream_answers', '✅ This topic shows: Stream + answers');
    await getCharness().waitFor('the typed view persisted', replyTimeoutMs, () => readPersistedTopicPrefs()?.view === 'streamAnswers');
    const rejected = await sendAndAwaitReply('/verbosity everything', 'is not valid');
    assert.match(rejected.text, /Detail levels: minimal, short, full/);
    assert.match(rejected.text, /Views: stream, stream_answers, answers/);
    // A fresh picker reflects both: the detail set by the earlier tap and the typed view.
    const picker = await sendAndAwaitReply('/verbosity', 'View: Stream + answers — set for this topic');
    assert.deepEqual(getKeyboardLabels(picker)[1], ['Stream only', 'Stream + answers ✓']);
  });

  it('a restart keeps the view', async () => {
    await getCharness().stop();
    await startCharness();
    await sendAndAwaitReply('/status', 'View: Stream + answers');
  });

  // ── S7 — Telegram request intake ─────────────────────────────────────

  it('/claude starts the fake agent in the topic', async () => {
    await sendAndAwaitReply('/claude', 'ready in');
    assert.ok(listTmuxSessions(['-L', getLayout().tmuxSocketName], getTmuxEnv(getLayout().tmuxTmpDir)).length === 1, 'the agent runs on the private server');
  });

  it('in «Stream + answers» an operator message opens a request; the agent answers it through the bot MCP into the topic', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-1 [fake:answer]');
    const answer = await waitForFakeAnswer('TOPIC-1');
    const [turn] = getTurns('TOPIC-1');
    assert.match(turn.requestId ?? '', /^req_/, 'the prompt carried a request header');
    assert.equal(turn.isRequestPrompt, true);
    assert.equal(turn.isPlainTextHidden, false, 'the stream is shown in this view, so the header does not claim the plain text and thinking are hidden');
    assert.equal(answer.kind, 'final');
    assert.ok(answer.outcome.startsWith('Delivered'), answer.outcome);
    await waitForTopicMessage('the answer in the topic', (message) => message.text.includes('Fake final answer for TOPIC-1'));
    await getCharness().waitFor('the request closed', replyTimeoutMs, () => readClosedRequests().some((record) => record.id === turn.requestId));
    const closed = readClosedRequests().find((record) => record.id === turn.requestId);
    assert.equal(closed?.closeReason, 'final');
    assert.deepEqual(closed?.origin, { kind: 'message', attributes: { source: 'text', requester: operator.id.toString() } }, 'the origin names the sender: the merge key\'s requester');
  });

  it('in «Answers only» the header tells the agent its plain text and thinking are not shown', async () => {
    await sendAndAwaitReply('/verbosity answers', 'This topic shows: Answers only');
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-2 [fake:answer]');
    await waitForFakeAnswer('TOPIC-2');
    assert.equal(getTurns('TOPIC-2')[0].isPlainTextHidden, true, 'the prompt the agent received carries the line that only its answer_request answers reach the user');
  });

  it('in the full stream no request is opened: the agent gets the bare message and its stream shows', async () => {
    await sendAndAwaitReply('/verbosity stream', 'This topic shows: Stream only');
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-3 [fake:answer]');
    await getCharness().waitFor('the turn for TOPIC-3', answerTimeoutMs, () => getTurns('TOPIC-3').length > 0);
    assert.equal(getTurns('TOPIC-3')[0].requestId, null, 'no request header');
    await waitForTopicMessage('the agent\'s stream text', (message) => message.text.includes('Working on TOPIC-3'));
    assert.deepEqual(getAnswers('TOPIC-3'), [], 'nothing to answer');
    // The request the step before closed leaves state.json a moment after it closed.
    await getCharness().waitFor('no open request on disk', replyTimeoutMs, () => listPersistedOpenTopicRequests().length === 0);
    assert.deepEqual(listPersistedOpenTopicRequests(), [], 'no request is open for the topic');
  });

  it('a turn that ends without an answer is woken, and the answer follows', async () => {
    await sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-4 [fake:silent-once]');
    await waitForFakeAnswer('TOPIC-4');
    assert.deepEqual(getTurns('TOPIC-4').map((turn) => turn.isRequestPrompt), [true, false], 'the request, then a reminder');
    assert.equal(new Set(getTurns('TOPIC-4').map((turn) => turn.requestId)).size, 1, 'one request from start to end');
  });

  it('/schedule hands the agent a request too', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, '/schedule TOPIC-5 [fake:answer]');
    await waitForFakeAnswer('TOPIC-5');
    const [turn] = getTurns('TOPIC-5');
    assert.equal(turn.isRequestPrompt, true);
    await getCharness().waitFor('the /schedule request closed', replyTimeoutMs, () => readClosedRequests().some((record) => record.id === turn.requestId));
    assert.deepEqual(readClosedRequests().find((record) => record.id === turn.requestId)?.origin, { kind: 'message', attributes: { source: 'schedule', requester: operator.id.toString() } });
  });

  it('a scheduled run fires as a request: a silent one-line announcement with the prompt folded, never pinned, and the agent answers it; a reminder beside it is pinned', async () => {
    // Seeded into the store while the bot is down, the way a persisted job re-arms at boot.
    await getCharness().stop();
    const persisted = readPersistedState();
    const dueAt = Date.now() + seededRunDelayMs;
    const threadKey = `${group.id}:${topicThreadId}`;
    const seeded: ScheduleRecord = {
      id: 'run-topic-6-seeded',
      threadKey,
      name: 'Run TOPIC-6',
      spec: { kind: 'once', onceAtIso: new Date(dueAt).toISOString() },
      // Markup characters on purpose: the folded prompt must reach Telegram escaped.
      prompt: seededRunPrompt,
      createdBy: 'user',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextRunAt: dueAt,
    };
    const seededReminder: ScheduleRecord = {
      id: 'take-the-pills-seeded',
      threadKey,
      name: 'Take the pills',
      spec: { kind: 'once', onceAtIso: new Date(dueAt).toISOString() },
      prompt: seededReminderText,
      createdBy: 'user',
      deliveryKind: 'reminder',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextRunAt: dueAt,
    };
    // A check an earlier version left with a PINNED alert (the id on the job, the message still pinned): its next run must unpin it.
    const legacyAlertId = fakeTelegram.seedPinnedBotMessage(topicThreadId, '🚨 Check "Old alert" failed: exit 1 (every 5m)\n$ true\n\nold output');
    const seededLegacyCheck: ScheduleRecord = {
      id: 'old-alert-check-seeded',
      threadKey,
      name: 'Old alert',
      spec: { kind: 'once', onceAtIso: new Date(dueAt).toISOString() },
      prompt: 'unused: the check passes',
      createdBy: 'agent',
      deliveryKind: 'check',
      checkCommand: 'true',
      alertPinMessageIds: [legacyAlertId],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextRunAt: dueAt,
    };
    assert.equal(fakeTelegram.listPinnedMessageIds().includes(legacyAlertId), true, 'the old alert is pinned before the boot');
    persisted.schedules = { ...(persisted.schedules ?? {}), [seeded.id]: seeded, [seededReminder.id]: seededReminder, [seededLegacyCheck.id]: seededLegacyCheck };
    fs.writeFileSync(path.join(getLayout().dataDir, 'state.json'), JSON.stringify(persisted));
    await startCharness();

    const announcement = await waitForTopicMessage('the fire announcement', (message) => message.text.includes('Scheduled: Run TOPIC-6'));
    assert.match(
      announcement.text,
      /^⏰ Scheduled: Run TOPIC-6 · \d{4}-\d{2}-\d{2} at \d{2}:\d{2}\n\n<blockquote expandable>TOPIC-6 \[fake:answer\] &lt;b&gt;not markup&lt;\/b&gt; &amp; more<\/blockquote>$/,
      'a header a person reads, the prompt (escaped) in an expandable quotation',
    );
    assert.equal(announcement.parseMode, 'HTML');
    assert.equal(announcement.isSilent, true, 'an ordinary silent message, like the rest of the bot\'s output');
    const reminder = await waitForTopicMessage('the reminder', (message) => message.text.includes(seededReminderText));
    assert.equal(reminder.isSilent, false, 'a reminder is meant to ring');
    assert.equal(reminder.parseMode, undefined, 'a reminder is its own plain text');
    await getCharness().waitFor('the reminder pinned', replyTimeoutMs, () => getPinKinds(reminder.message_id).includes('pin'));
    assert.equal(fakeTelegram.pinEvents.find((event) => event.kind === 'pin' && event.messageId === reminder.message_id)?.isSilent, false, 'the reminder pin notifies: that is how it pierces a muted topic');
    assert.deepEqual(getPinKinds(announcement.message_id), [], 'the scheduled run itself is never pinned');
    await getCharness().waitFor('the old alert pin released by the check\'s run', replyTimeoutMs, () => getPinKinds(legacyAlertId).includes('unpin'));
    assert.deepEqual(getPinKinds(legacyAlertId), ['unpin'], 'unpinned once — it was pinned before the test, so no pin event of its own');
    assert.ok(!fakeTelegram.listPinnedMessageIds().includes(legacyAlertId), 'nothing of the old version stays pinned');
    await waitForFakeAnswer('TOPIC-6');
    const [turn] = getTurns('TOPIC-6');
    assert.equal(turn.isRequestPrompt, true);
    await getCharness().waitFor('the scheduled run\'s request closed', replyTimeoutMs, () => readClosedRequests().some((record) => record.id === turn.requestId));
    assert.deepEqual(
      readClosedRequests().find((record) => record.id === turn.requestId)?.origin,
      { kind: 'scheduledRun', attributes: { source: 'scheduledRun', requester: 'scheduler' } },
      'a scheduled run is the scheduler\'s request, never merged with a person\'s',
    );
  });

  // ── S8 — pinned answer delivery ──────────────────────────────────────

  /** The bot message in the topic whose text contains `text`. */
  function findTopicMessage(text: string): FakeTelegramMessage {
    const message = listTopicMessages().find((candidate) => candidate.text.includes(text));
    assert.ok(message, `a topic message with "${text}"`);
    return message;
  }

  /** The pin events of `messageId`, in order (`pin` / `unpin`). */
  function getPinKinds(messageId: number): string[] {
    return fakeTelegram.pinEvents.filter((event) => event.messageId === messageId).map((event) => event.kind);
  }

  it('every answer so far was pinned with a notification, and only the latest answer is still pinned', async () => {
    const answerTexts = ['TOPIC-1', 'TOPIC-2', 'TOPIC-4', 'TOPIC-5', 'TOPIC-6'].map((label) => `Fake final answer for ${label}`);
    const answerIds = answerTexts.map((text) => findTopicMessage(text).message_id);
    await getCharness().waitFor('the latest answer pinned', replyTimeoutMs, () => fakeTelegram.listPinnedMessageIds().includes(answerIds[answerIds.length - 1]));
    for (const messageId of answerIds) {
      const pin = fakeTelegram.pinEvents.find((event) => event.kind === 'pin' && event.messageId === messageId);
      assert.ok(pin, `answer ${messageId} was pinned`);
      assert.equal(pin.isSilent, false, 'an answer pin notifies the muted topic');
    }
    // The earlier answers were released in order; the last one still holds the pin.
    for (const messageId of answerIds.slice(0, -1)) assert.deepEqual(getPinKinds(messageId), ['pin', 'unpin'], `answer ${messageId}`);
    assert.deepEqual(getPinKinds(answerIds[answerIds.length - 1]), ['pin']);
    const pinnedAnswers = fakeTelegram.listPinnedMessageIds().filter((messageId) => answerIds.includes(messageId));
    assert.deepEqual(pinnedAnswers, [answerIds[answerIds.length - 1]]);
  });

  it('the status banner keeps its pin, and the reminder its own; the scheduled run\'s announcement never had one', () => {
    const banner = fakeTelegram.pinEvents[0];
    assert.deepEqual(getPinKinds(banner.messageId), ['pin'], 'the banner pin was never touched');
    const announcement = findTopicMessage('Scheduled: Run TOPIC-6');
    assert.deepEqual(getPinKinds(announcement.message_id), [], 'the scheduled run\'s announcement is not pinned, and so never unpinned');
    const reminder = findTopicMessage(seededReminderText);
    assert.deepEqual(getPinKinds(reminder.message_id), ['pin'], 'the reminder\'s pin is a separate record that stays');
  });

  it('after a restart the next answer still unpins the one pinned before it', async () => {
    const latestBefore = findTopicMessage('Fake final answer for TOPIC-6').message_id;
    await getCharness().stop();
    await startCharness();
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-7 [fake:answer]');
    await waitForFakeAnswer('TOPIC-7');
    const answer = await waitForTopicMessage('the answer after the restart', (message) => message.text.includes('Fake final answer for TOPIC-7'));
    await getCharness().waitFor('the pin moved to the new answer', replyTimeoutMs, () =>
      getPinKinds(answer.message_id).includes('pin') && getPinKinds(latestBefore).includes('unpin'));
    assert.ok(!fakeTelegram.listPinnedMessageIds().includes(latestBefore));
  });

  it('a restart that finds the bot MCP port held for a moment waits it out: the same port is bound and the re-adopted agent still answers', async () => {
    await getCharness().stop();
    const holder = await holdPort(schedulerMcpPort);
    const outputStart = getCharness().output.length;
    const takenLine = `requested port ${schedulerMcpPort} is in use`;
    try {
      // The holder lets go only once the boot has met it: a start that never meets it proves nothing.
      await Promise.all([
        startCharness(),
        getCharness().waitFor('the boot to find the bot MCP port taken', bootTimeoutMs, () => getCharness().output.slice(outputStart).includes(takenLine))
          .then(() => holder.release()),
      ]);
    } finally {
      await holder.release();
    }
    assert.ok(getCharness().output.slice(outputStart).includes(`${takenLine}; retrying`), 'the boot waited for the port instead of falling back');
    // The agent keeps the MCP address of its launch: its answer arrives only if the bot is still on that port.
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-12 [fake:answer]');
    await waitForFakeAnswer('TOPIC-12');
    await waitForTopicMessage('the answer after the port wait', (message) => message.text.includes('Fake final answer for TOPIC-12'));
  });

  it('an agent that never answers gets a pinned alert; the next message supersedes the request and releases the alert', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-8 [fake:silent]');
    // Two silent turns in a row: the request's own, then the reminder's.
    await getCharness().waitFor('two silent turns', answerTimeoutMs, () => getTurns('TOPIC-8').length >= 2);
    const [turn] = getTurns('TOPIC-8');
    const alert = await waitForTopicMessage('the alert', (message) => message.text.includes(`Request ${turn.requestId} got no answer`));
    await getCharness().waitFor('the alert pinned', replyTimeoutMs, () => getPinKinds(alert.message_id).includes('pin'));
    assert.equal(fakeTelegram.pinEvents.find((event) => event.kind === 'pin' && event.messageId === alert.message_id)?.isSilent, false, 'the alert notifies');
    assert.deepEqual(getAnswers('TOPIC-8'), [], 'nothing was answered');

    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-9 [fake:answer]');
    await waitForFakeAnswer('TOPIC-9');
    await getCharness().waitFor('the alert released', replyTimeoutMs, () => getPinKinds(alert.message_id).includes('unpin'));
    await getCharness().waitFor('the silent request closed as superseded', replyTimeoutMs, () =>
      readClosedRequests().find((record) => record.id === turn.requestId)?.closeReason === 'superseded');
  });

  it('two messages in a row from the operator merge into one open request; its header names the replaced one, answered once', async () => {
    // The first turn stays silent, so its request is still open when the second message lands a moment later.
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-20 [fake:silent-once]');
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-21 [fake:answer]');
    const answer = await waitForFakeAnswer('TOPIC-21');
    assert.ok(answer.outcome.startsWith('Delivered'), answer.outcome);
    const [firstTurn] = getTurns('TOPIC-20');
    const [secondTurn] = getTurns('TOPIC-21');
    assert.deepEqual(secondTurn.supersededRequestIds, [firstTurn.requestId], 'the second request\'s header names the first as replaced');
    assert.deepEqual(firstTurn.supersededRequestIds, [], 'the first replaced nothing');

    await getCharness().waitFor('the first request closed as superseded', replyTimeoutMs, () =>
      readClosedRequests().some((record) => record.id === firstTurn.requestId));
    const superseded = readClosedRequests().find((record) => record.id === firstTurn.requestId);
    assert.equal(superseded?.closeReason, 'superseded');
    assert.equal(superseded?.supersededBy, secondTurn.requestId, 'the history names the request that replaced it');
    await getCharness().waitFor('the second request closed by its answer', replyTimeoutMs, () =>
      readClosedRequests().find((record) => record.id === secondTurn.requestId)?.closeReason === 'final');
    assert.deepEqual(getAnswers('TOPIC-20'), [], 'the replaced request is never answered on its own — no reminder wakes it');
    assert.equal(listTopicMessages().filter((message) => message.text.includes('Fake final answer for TOPIC-21')).length, 1, 'one answer in the topic');
  });

  it('two messages in a row from two people stay two open requests, each answered on its own', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-22 [fake:silent-once]');
    fakeTelegram.pushUserMessage(topicThreadId, 'TOPIC-23 [fake:answer]', colleague);
    await waitForFakeAnswer('TOPIC-23');
    const [operatorTurn] = getTurns('TOPIC-22');
    const [colleagueTurn] = getTurns('TOPIC-23');
    assert.deepEqual(colleagueTurn.supersededRequestIds, [], 'the colleague\'s request replaced nothing: the operator\'s is not theirs');

    // The operator's silent turn is woken and answered on its own — it was never superseded.
    const operatorAnswer = await waitForFakeAnswer('TOPIC-22');
    assert.ok(operatorAnswer.outcome.startsWith('Delivered'), operatorAnswer.outcome);
    assert.equal(operatorAnswer.requestId, operatorTurn.requestId);
    await getCharness().waitFor('both requests closed by their own answers', replyTimeoutMs, () =>
      [operatorTurn.requestId, colleagueTurn.requestId].every((id) => readClosedRequests().find((record) => record.id === id)?.closeReason === 'final'));
    assert.deepEqual(getTurns('TOPIC-22').map((turn) => turn.isRequestPrompt), [true, false], 'the operator\'s request, then its reminder');
    await waitForTopicMessage('the operator\'s answer in the topic', (message) => message.text.includes('Fake final answer for TOPIC-22'));
    await waitForTopicMessage('the colleague\'s answer in the topic', (message) => message.text.includes('Fake final answer for TOPIC-23'));
  });

  // ── S9 — answers-only suppression ────────────────────────────────────

  /**
   * The topic a Bot API call addressed: its own `message_thread_id`, or — for an
   * edit, which names only the message — the thread of the message it edits.
   * Filtering edits by `message_thread_id` would count none and prove nothing.
   */
  function getCallThreadId(call: FakeTelegramCall): number | undefined {
    if (call.payload.message_thread_id !== undefined) return Number(call.payload.message_thread_id);
    return fakeTelegram.getMessage(Number(call.payload.message_id))?.message_thread_id;
  }

  /** How many calls of `method` the fake has seen for the test topic. */
  function countTopicCalls(method: string): number {
    return fakeTelegram.listCalls(method).filter((call) => getCallThreadId(call) === topicThreadId).length;
  }

  /**
   * How many calls of `method` for the test topic, received from `sinceMs` on, carry any of `markers` in their text: what a turn
   * posted is told by what only that turn writes, not by a count of the topic's messages — the output the turn before still had in
   * flight when the view switched (a view applies from the next message) may land at any moment, and is not the turn's.
   */
  function countTopicCallsMentioning(method: string, markers: readonly string[], sinceMs: number): number {
    return fakeTelegram.listCalls(method).filter((call) =>
      call.receivedAtMs >= sinceMs && getCallThreadId(call) === topicThreadId && markers.some((marker) => String(call.payload.text).includes(marker))).length;
  }

  it('in «Answers only» a turn posts nothing but its pinned answer, while the typing indicator still runs', async () => {
    // The thinking frame carries the turn's label only at the `full` detail level (at `minimal` it is a bare «•••»), so a leak of
    // it would go unseen below at any other level: the detail tap of an earlier step sets this level for the topic.
    assert.deepEqual(
      [readPersistedTopicPrefs()?.thinking, readPersistedTopicPrefs()?.toolResults, readPersistedTopicPrefs()?.subagent],
      ['full', 'full', 'full'],
      'the topic shows every detail: the frames below carry the turn\'s label and tool name',
    );
    const stepStartedAtMs = Date.now();
    await sendAndAwaitReply('/verbosity answers', 'This topic shows: Answers only');
    const typingBefore = countTopicCalls('sendChatAction');

    // A label and a tool name of their own: the text and the thinking carry the label, the frames (status, tool result) the tool name.
    fakeTelegram.pushOperatorMessage(topicThreadId, `${answersOnlyTurnLabel} [tool-name:${answersOnlyToolName}] [fake:answer]`);
    await waitForFakeAnswer(answersOnlyTurnLabel);
    const answer = await waitForTopicMessage('the pinned answer', (message) => message.text.includes(`Fake final answer for ${answersOnlyTurnLabel}`));
    await getCharness().waitFor('the answer pinned', replyTimeoutMs, () => getPinKinds(answer.message_id).includes('pin'));
    // The fake streamed a status frame, a thinking block, a tool call with its result and answer text (`emitTurnActivity`)
    // — none of it was posted or edited into the topic: the only message about this turn is the answer.
    const turnMarkers = [answersOnlyTurnLabel, answersOnlyToolName];
    assert.equal(countTopicCallsMentioning('sendMessage', turnMarkers, stepStartedAtMs), 1, 'exactly one message about this turn: the answer');
    assert.equal(countTopicCallsMentioning('editMessageText', turnMarkers, stepStartedAtMs), 0, 'no status or thinking frame of this turn was edited');
    assert.ok(listTopicMessages().every((message) => !message.text.includes(`Working on ${answersOnlyTurnLabel}`)), 'the agent\'s text stayed out of the topic');
    assert.ok(countTopicCalls('sendChatAction') > typingBefore, 'the typing indicator still ran during the turn');
  });

  it('back in «Stream + answers» the same turn shows its stream again, beside the pinned answer', async () => {
    await sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-11 [fake:answer]');
    await waitForFakeAnswer('TOPIC-11');
    await waitForTopicMessage('the agent\'s stream text', (message) => message.text.includes('Working on TOPIC-11'));
    const answer = await waitForTopicMessage('the pinned answer', (message) => message.text.includes('Fake final answer for TOPIC-11'));
    await getCharness().waitFor('the answer pinned', replyTimeoutMs, () => getPinKinds(answer.message_id).includes('pin'));
  });

  /**
   * A turn `label` streams its text (`Working on <label>.`, or a long one of several messages ending with
   * `getFakeStreamTextEnd(label)` when `tokens` carry `[text-chars:…]`) and then posts something straight to the topic — its
   * answer through `answer_request`, or the digest of `send-messages` — with the CLI's `tool_use` line ahead of the call. The LAST
   * message of the text must be above what the turn posted. What the turn writes AFTER that (the fake's `result` repeats the
   * answer's body, which the adapter emits as output; the tool's result) is rightly below it and is not looked at.
   */
  async function assertStreamTextLandsAbove(label: string, tokens: readonly string[], isTextLong: boolean, findPostedMessage: () => FakeTelegramMessage | undefined): Promise<void> {
    fakeTelegram.pushOperatorMessage(topicThreadId, [label, ...tokens].join(' '));
    await waitForFakeAnswer(label);
    const lastTextMarker = isTextLong ? getFakeStreamTextEnd(label) : `Working on ${label}`;
    // Both are waited for before the order is read: a text posted after the message is below it by the time it exists.
    let posted: FakeTelegramMessage | undefined;
    let lastTextMessage: FakeTelegramMessage | undefined;
    await getCharness().waitFor(`the posted message and the last of the stream text of ${label}`, replyTimeoutMs, () => {
      posted = findPostedMessage();
      lastTextMessage = listTopicMessages().find((message) => message.text.includes(lastTextMarker));
      return posted !== undefined && lastTextMessage !== undefined;
    });
    assert.ok(posted && lastTextMessage, 'the posted message and the stream text are in the topic');
    assert.ok(lastTextMessage.message_id < posted.message_id, `the last of the stream text (message ${lastTextMessage.message_id}) is above the posted message (message ${posted.message_id})`);
  }

  /** The turn's answer is the pinned message (the echo of its body, which may be in the topic too, never is). */
  function findPinnedAnswer(label: string): FakeTelegramMessage | undefined {
    return listTopicMessages().find((message) => message.text.includes(`Fake final answer for ${label}`) && getPinKinds(message.message_id).includes('pin'));
  }

  it('the stream text lands above the pinned answer: text the agent streamed an instant before it, not yet read from the CLI\'s output', async () => {
    // The fake streams `Working on <label>.` and calls `answer_request` within milliseconds: the bot's tail poll has not even
    // read the text yet, let alone the adapter's 350 ms batch window or the bot's 3 s output debounce passed it on.
    await assertStreamTextLandsAbove(answerOrderBatchTurnLabel, ['[fake:answer]'], false, () => findPinnedAnswer(answerOrderBatchTurnLabel));
  });

  it('the stream text lands above the pinned answer: a long text the output debounce still holds when the agent\'s tool call for the answer shows up', async () => {
    // The answer comes after the adapter's batch window (the text is in the bot's queue) and well inside the 3 s debounce that
    // holds it there. The CLI writes the tool call before it makes it, so the bot lands the text for the tool's status frame —
    // and the answer must not pass that landing while it is still sending: a text past Telegram's 4096 characters goes out as
    // several messages, one send after the other, and the answer's own send would slip in between them.
    await assertStreamTextLandsAbove(answerOrderDebounceTurnLabel, [`[work-ms:${answerAfterStreamedTextMs}]`, `[text-chars:${longStreamTextChars}]`, '[fake:answer]'], true, () => findPinnedAnswer(answerOrderDebounceTurnLabel));
  });

  it('the stream text lands above the messages the agent sends through send_messages_to_user, as above its answer', async () => {
    await assertStreamTextLandsAbove(
      sendMessagesOrderTurnLabel,
      [`[work-ms:${answerAfterStreamedTextMs}]`, `[text-chars:${longStreamTextChars}]`, '[fake:send-messages]'],
      true,
      () => listTopicMessages().find((message) => message.text.includes(getFakeDigestMessageText(sendMessagesOrderTurnLabel))),
    );
  });

  it('a Bot API call that never answers holds nothing for ever: the text it carried is sent once, never again, and the agent\'s answer still goes out after it', async () => {
    // The fake Bot API takes the send of the turn's streamed text and never answers it. The send queue's deadline aborts the
    // call; its outcome is unknown, so it is not sent again — and the answer queued behind it in the topic's queue goes out.
    const heldText = 'Working on HUNGSEND-1.';
    const neverAnswered = createGate();
    // The text goes out as a message of its own or appended by edit to the message before it: whichever call carries it is held.
    const checkIsHeldTextCall = (payload: Record<string, unknown>): boolean => String(payload.text).includes(heldText);
    fakeTelegram.holdNextResponse('sendMessage', neverAnswered.whenOpen, checkIsHeldTextCall);
    fakeTelegram.holdNextResponse('editMessageText', neverAnswered.whenOpen, checkIsHeldTextCall);
    try {
      fakeTelegram.pushOperatorMessage(topicThreadId, `HUNGSEND-1 [work-ms:${answerAfterStreamedTextMs}] [fake:answer]`);
      await waitForFakeAnswer('HUNGSEND-1');
      let answer: FakeTelegramMessage | undefined;
      await getCharness().waitFor('the pinned answer', answerTimeoutMs, () => {
        answer = findPinnedAnswer('HUNGSEND-1');
        return answer !== undefined;
      });
      assert.ok(getAnswers('HUNGSEND-1')[0].outcome.startsWith('Delivered'), getAnswers('HUNGSEND-1')[0].outcome);
      const textCalls = ['sendMessage', 'editMessageText']
        .flatMap((method) => fakeTelegram.listCalls(method))
        .filter((call) => checkIsHeldTextCall(call.payload))
        .sort((first, second) => first.receivedAtMs - second.receivedAtMs);
      const heldCall = textCalls[0];
      assert.ok(heldCall, 'the text was sent');
      // Sent again, it would be a fresh message (an edit after it re-renders the whole message, as any continuation does). An
      // edit of unknown outcome counts as made — the text is NOT sent fresh, as after a failed edit; a send of unknown outcome
      // counts as sent.
      const freshSends = textCalls.filter((call) => call.method === 'sendMessage');
      if (heldCall.method === 'editMessageText') assert.equal(freshSends.length, 0, 'the edit whose call got no answer was not followed by a fresh send of its text');
      else assert.equal(freshSends.length, 1, 'the text whose send got no answer was not sent again as a new message');
      const answerSend = fakeTelegram.listCalls('sendMessage').find((call) => String(call.payload.text).includes('Fake final answer for HUNGSEND-1'));
      assert.ok(answerSend && answerSend.receivedAtMs >= heldCall.receivedAtMs + sendOperationDeadlineMs, 'the answer waited for the held call to settle — it did not pass it');
    } finally {
      neverAnswered.open();
    }
  });

  it('a batch survives one failed and one unanswered message: the failed one is sent again, the unanswered one is not, the rest still arrives, and each item is reported on its own', async () => {
    const label = 'BATCH-1';
    const [failedOnceText, unansweredText, lastText] = [1, 2, 3].map((messageNumber) => getFakeDigestMessageText(label, messageNumber));
    const listSends = (text: string): FakeTelegramCall[] => fakeTelegram.listCalls('sendMessage').filter((call) => String(call.payload.text).includes(text));
    const listOutcomes = (): string[] => readFakeLog<FakeClaudeToolCall>(fakeClaudeLogFileNames.toolCalls).filter((call) => call.issueKey === label).map((call) => call.outcome);
    const neverAnswered = createGate();
    const frameText = `🔧 mcp__${botMcpServerName}__send_messages_to_user`;
    const stepStartedAtMs = Date.now();
    const outputLengthAtStart = getCharness().output.length;
    const threadKey = `${group.id}:${topicThreadId}`;
    fakeTelegram.failNextCall('sendMessage', 'Bad Gateway', (payload) => String(payload.text).includes(failedOnceText), 502);
    fakeTelegram.holdNextResponse('sendMessage', neverAnswered.whenOpen, (payload) => String(payload.text).includes(unansweredText));
    try {
      fakeTelegram.pushOperatorMessage(topicThreadId, `${label} [work-ms:${toolStatusFrameSettleMs}] [messages:3] [fake:send-messages]`);
      await getCharness().waitFor('the result of the batch', answerTimeoutMs + sendOperationDeadlineMs, () => listOutcomes().length > 0);

      assert.equal(listSends(failedOnceText).length, 2, 'the message Telegram failed was sent once more');
      assert.equal(listSends(unansweredText).length, 1, 'the message of unknown outcome was not sent again');
      assert.equal(listSends(lastText).length, 1, 'the message after it was still sent');
      const topicTexts = listTopicMessages().map((message) => message.text);
      assert.deepEqual([failedOnceText, unansweredText, lastText].map((text) => topicTexts.filter((topicText) => topicText === text).length), [1, 1, 1], 'nothing is missing and nothing is there twice');

      const [outcome] = listOutcomes();
      assert.match(outcome, /^Delivered 2 of 3 messages \(1 of unknown outcome\)/);
      assert.match(outcome, /\nItem 2 \(text "[^"]+"\): delivery unknown — /);
      assert.match(outcome, /\nItems delivered: 1, 3\./);
      assert.match(getCharness().output, /send_messages_to_user item 2 of 3 \([^\n]*delivery unknown — /, 'the journal says why');

      // The tool's own status frame reached the bot, and none stood in the topic when the first message was posted: it was taken back
      // while it waited for its turn in the send queue, or a delete followed it before the batch.
      const toolCallLoggedAt = getCharness().output.indexOf(`[Bot] status ${threadKey}: ${frameText}`, outputLengthAtStart);
      assert.ok(toolCallLoggedAt >= 0, 'precondition: the bot was told of the tool call');
      const batchStartedAtMs = listSends(failedOnceText)[0].receivedAtMs;
      const frameTimes = ['sendMessage', 'editMessageText'].flatMap((method) => fakeTelegram.listCalls(method))
        .filter((call) => call.receivedAtMs >= stepStartedAtMs && call.payload.text === frameText).map((call) => call.receivedAtMs);
      const lastFrameAtMs = Math.max(0, ...frameTimes);
      assert.ok(lastFrameAtMs <= batchStartedAtMs, 'no frame of the tool was put up below its messages');
      const isFrameDeleted = fakeTelegram.listCalls('deleteMessage').some((call) => call.receivedAtMs >= lastFrameAtMs && call.receivedAtMs <= batchStartedAtMs);
      assert.ok(frameTimes.length === 0 || isFrameDeleted, 'a frame that was up is deleted before the first message');
      // The turn still answers its request. The next step restarts the bot: the rest of a turn cut off by that is read after the restart, and
      // puts its status frame on screen then. Counted from this turn's own tool call: the end of the turn before may be read after this step began.
      await getCharness().waitFor('the turn of the batch to end', answerTimeoutMs, () => countJsonStreamTurnEnds(getCharness().output.slice(toolCallLoggedAt), threadKey) > 0);
    } finally {
      neverAnswered.open();
    }
  });

  it('Telegram refusing the markup of the «🔧 tool» status frame: it is created again as plain text — the tool name as written, no entity shown', async () => {
    // A tool name with markup characters, so the HTML (`Read&lt;&amp;&gt;`) and the plain twin (`Read<&>`) differ. Only the status
    // frame itself is refused (the tool's result message carries the name too, and goes through).
    const statusHtml = '🔧 Read&lt;&amp;&gt;';
    const statusPlain = '🔧 Read<&>';
    // The step is about CREATING a status frame. A turn's last tool status frame may stay on screen until the next output, and
    // then the next turn's first frame is an edit of it: the bot is restarted first, which sweeps every transient frame off the
    // topic and starts with none on record, so this turn's first frame is created.
    await getCharness().stop();
    await startCharness();
    await getCharness().waitFor('no tool status frame on screen after the restart', replyTimeoutMs, () => listTopicMessages().every((message) => !toolStatusFrameRe.test(message.text)));
    const stepStartedAtMs = Date.now();
    fakeTelegram.failNextCall(
      'sendMessage',
      'Bad Request: can\'t parse entities: Unsupported start tag "x" at byte offset 0',
      (payload) => payload.parse_mode === 'HTML' && payload.text === statusHtml,
    );
    // The tool runs until its frame has been seen: text the turn streams while the frame still waits for its turn in the send queue —
    // the plain twin of the refused one too — takes it back, and so does the answer's own tool call (the latest status wins).
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-14 [tool-name:Read<&>] [tool-hold] [fake:answer]');
    // The status frame is transient (the stream text that follows replaces it), so its sends and edits are read from the calls, not the topic.
    const listStatusAttempts = (): Array<[string, string, unknown]> => ['sendMessage', 'editMessageText']
      .flatMap((method) => fakeTelegram.listCalls(method))
      .filter((call) => call.receivedAtMs >= stepStartedAtMs && (call.payload.text === statusHtml || call.payload.text === statusPlain))
      .sort((first, second) => first.receivedAtMs - second.receivedAtMs)
      .map((call) => [call.method, String(call.payload.text), call.payload.parse_mode]);
    try {
      await getCharness().waitFor('the status frame to be sent as plain text after the refusal', replyTimeoutMs, () => listStatusAttempts().some(([, text]) => text === statusPlain));
    } finally {
      // A failure above must not leave the turn holding: the steps after it run in the same conversation.
      fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeHoldReleaseFileName), '');
    }
    await waitForFakeAnswer('TOPIC-14');
    assert.deepEqual(listStatusAttempts(), [
      ['sendMessage', statusHtml, 'HTML'],
      ['sendMessage', statusPlain, undefined],
    ], 'the HTML send was refused once, then the plain twin — the tool name as written — went through, as a new frame');
  });

  it('a tool status frame that its own turn\'s text outran while it waited behind the earlier turns\' unposted text is never posted — no «🔧» line is left under the finished turn', async () => {
    const toolName = 'StaleFrame';
    const statusText = `🔧 ${toolName}`;
    const isPosted = (text: string): boolean => fakeTelegram.listCalls('sendMessage').some((call) => String(call.payload.text).includes(text));
    // The status frame is the whole text `🔧 <tool>`; the tool's result message, `🔧 <tool> → …`, is not it. A frame may also reach the topic by an
    // edit of a status frame the step before left on screen (the next turn's first frame is an edit of it), so both calls count.
    const isStatusFramePosted = (): boolean => ['sendMessage', 'editMessageText'].some((method) => fakeTelegram.listCalls(method).some((call) => call.payload.text === statusText));
    const hasReachedBot = (text: string): boolean => getCharness().output.includes(`output ${group.id}:${topicThreadId} (20): ${text}`);
    // The step before leaves its own text in the bot's output buffer for a few seconds; it lands first, so this step starts from an empty buffer.
    await getCharness().waitFor('the step before to have its text posted', answerTimeoutMs, () => listTopicMessages().some((message) => message.text.includes('Working on TOPIC-14')));
    // In the full stream a turn opens no request, so no turn waits for the bot MCP's answer, which would queue behind the held send below.
    await sendAndAwaitReply('/verbosity stream', 'This topic shows: Stream only');

    // The bot posts one message at a time per topic: with turn 1's text held on its Bot API round trip, everything posted after it waits.
    let releaseRoundTrip: () => void = () => {};
    const roundTripReleased = new Promise<void>((resolve) => { releaseRoundTrip = resolve; });
    try {
      fakeTelegram.holdNextResponse('sendMessage', roundTripReleased, (payload) => String(payload.text).includes('Working on TOPIC-30.'));
      fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-30 [fake:answer]');
      await getCharness().waitFor('turn 1\'s text on its held round trip', answerTimeoutMs, () => isPosted('Working on TOPIC-30.'));
      // Turn 2's text reaches the bot and stays in its output buffer behind the flush that is on the round trip.
      fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-31 [fake:answer]');
      await getCharness().waitFor('turn 2\'s text to reach the bot', answerTimeoutMs, () => hasReachedBot('Working on TOPIC-31.'));
      // Turn 3's tool status is posted below the content, so it first lands that buffer — behind the held round trip. Turn 3's own text
      // reaches the bot during that wait and supersedes the status, which was not posted yet.
      fakeTelegram.pushOperatorMessage(topicThreadId, `TOPIC-32 [tool-name:${toolName}] [fake:answer]`);
      await getCharness().waitFor('turn 3\'s text to reach the bot', answerTimeoutMs, () => hasReachedBot('Working on TOPIC-32.'));
      // The status did reach the bot, and before the text that supersedes it: without this the step would pass with no status at all.
      const botLog = getCharness().output;
      const statusLoggedAt = botLog.indexOf(`[Bot] status ${group.id}:${topicThreadId}: ${statusText}`);
      const textLoggedAt = botLog.indexOf(`[Bot] output ${group.id}:${topicThreadId} (20): Working on TOPIC-32.`);
      assert.ok(statusLoggedAt >= 0 && textLoggedAt >= 0 && statusLoggedAt < textLoggedAt, 'turn 3\'s status reached the bot before turn 3\'s text');
      assert.equal(isPosted('Working on TOPIC-31.'), false, 'turn 2\'s text is still waiting in the output buffer');
      assert.equal(isStatusFramePosted(), false, 'turn 3\'s status frame is still waiting for that buffer to land');
    } finally {
      // A failure above must not leave the topic's send queue wedged behind the held round trip.
      releaseRoundTrip();
    }

    // The round trip ends: the buffer lands, and a status frame created after it would be posted before turn 3's own text, whose flush
    // waits out the output debounce.
    await getCharness().waitFor('turn 3\'s text in the topic', answerTimeoutMs, () => listTopicMessages().some((message) => message.text.includes('Working on TOPIC-32.')));
    // Back in the view the other steps run in.
    await sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    // The call log, not the topic: the superseded frame, posted late, is deleted again by that flush of output.
    assert.equal(isStatusFramePosted(), false, 'the superseded status frame was not created below the text that replaced it');
    // The step before ended its turn with its closing text; none of it was carried into this step's turns: no message was ever sent or edited
    // to hold both that text and turn 1's (they were once glued: «Fake final answer for TOPIC-14 (answer, turn 1).Working on TOPIC-30.»).
    const gluedTexts = ['sendMessage', 'editMessageText'].flatMap((method) => fakeTelegram.listCalls(method)).map((call) => String(call.payload.text))
      .filter((text) => text.includes('Fake final answer for TOPIC-14') && text.includes('Working on TOPIC-30.'));
    assert.deepEqual(gluedTexts, [], 'turn 1\'s text was never glued to the closing text of the turn before');
  });

  it('the closing text a turn streams after its answer is a message of its own and never carries the next turn\'s text, also when the operator\'s next message was forwarded before that turn ended', async () => {
    const closingTurnLabel = 'TOPIC-40';
    const nextTurnLabel = 'TOPIC-41';
    const closingText = `Fake final answer for ${closingTurnLabel} (answer, turn 1).`;
    const nextTurnText = `Working on ${nextTurnLabel}.`;
    // The turn answers, then holds before it streams its closing words, as a real CLI's last message after a tool call comes late.
    fakeTelegram.pushOperatorMessage(topicThreadId, `${closingTurnLabel} [closing-hold] [fake:answer]`);
    await waitForFakeAnswer(closingTurnLabel);
    // The next message is forwarded NOW, while that turn has not ended: the mark that opens a message for it is set before the closing text comes.
    fakeTelegram.pushOperatorMessage(topicThreadId, `${nextTurnLabel} [fake:answer]`);
    await getCharness().waitFor('the agent to have read the next message behind the holding turn', answerTimeoutMs, () =>
      readFakeLog<FakeClaudePrompt>(fakeClaudeLogFileNames.prompts).some((prompt) => prompt.issueKey === nextTurnLabel));
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeHoldReleaseFileName), '');
    await waitForFakeAnswer(nextTurnLabel);
    await waitForTopicMessage('the next turn\'s text in the topic', (message) => message.text.includes(nextTurnText));

    const carriedTexts = ['sendMessage', 'editMessageText'].flatMap((method) => fakeTelegram.listCalls(method)).map((call) => String(call.payload.text));
    assert.deepEqual(carriedTexts.filter((text) => text.includes(closingText) && text.includes(nextTurnText)), [], 'no message was sent or edited to hold the closing words and the next turn\'s text together');
    assert.equal(listTopicMessages().find((message) => message.text.includes(nextTurnText))?.text, nextTurnText, 'the next turn\'s text is a message of its own');
  });

  // ── a reminder replies to the question ────────────────────────────────

  /** What `send_messages_to_user` told the fake agent in turn `label`. */
  async function waitForSendOutcome(label: string): Promise<string> {
    const listOutcomes = (): string[] => readFakeLog<FakeClaudeToolCall>(fakeClaudeLogFileNames.toolCalls)
      .filter((call) => call.issueKey === label && call.tool === 'send_messages_to_user').map((call) => call.outcome);
    await getCharness().waitFor(`the send result of ${label}`, answerTimeoutMs, () => listOutcomes().length > 0);
    return listOutcomes()[0];
  }

  /** The topic's messages that are exactly the fake's digest message `messageNumber` of turn `label`. */
  function listDigestMessages(label: string, messageNumber = 1): FakeTelegramMessage[] {
    return listTopicMessages().filter((message) => message.text === getFakeDigestMessageText(label, messageNumber));
  }

  /** The question of the steps below, sent through the tool: every later step replies to it, by the id the agent was told. */
  let questionMessageId = 0;

  it('a reminder of a question sent through the tool replies to it, by the id its send result named — bot lines in between, across a restart', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, 'TOPIC-50 [fake:send-messages]');
    const asked = await waitForSendOutcome('TOPIC-50');
    questionMessageId = Number(/Message id: (\d+)\./.exec(asked)?.[1]);
    assert.ok(asked.includes(`reply_to: ${questionMessageId}.`), `the result says how to remind of it: ${asked}`);
    assert.deepEqual(listDigestMessages('TOPIC-50').map((message) => message.message_id), [questionMessageId], asked);
    await sendAndAwaitReply('/status', 'View: Stream + answers');
    // The turn still answers its request after the send: a restart in the middle would cut that call off and leave the request open.
    await waitForFakeAnswer('TOPIC-50');
    await getCharness().stop();
    await startCharness();

    fakeTelegram.pushOperatorMessage(topicThreadId, `TOPIC-51 [reply-to-message:${questionMessageId}] [fake:send-messages]`);
    const reminded = await waitForSendOutcome('TOPIC-51');
    const [reminder, ...others] = listDigestMessages('TOPIC-51');
    assert.deepEqual(others, []);
    assert.equal(reminder.replyToMessageId, questionMessageId, 'the reminder is a reply to the question');
    assert.equal(reminded, `Delivered 1 message: 1 text. Message id: ${reminder.message_id}.`);
  });

  it('answer_request with reply_to answers as a reply, names the answer\'s message and still pins it', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, `TOPIC-52 [reply-to-message:${questionMessageId}] [fake:answer]`);
    const { outcome } = await waitForFakeAnswer('TOPIC-52');
    let answer: FakeTelegramMessage | undefined;
    await getCharness().waitFor('the pinned answer', replyTimeoutMs, () => {
      answer = findPinnedAnswer('TOPIC-52');
      return answer !== undefined;
    });
    assert.equal(answer?.replyToMessageId, questionMessageId);
    assert.ok(outcome.endsWith(`Message id: ${answer?.message_id}.`), outcome);
  });

  it('Telegram refusing the reply loses no message: the text goes out once, plain and unlinked, the next one too, and the agent is told', async () => {
    const firstText = getFakeDigestMessageText('TOPIC-53', 1);
    const checkIsRefusedSend = (payload: Record<string, unknown>): boolean => payload.reply_parameters !== undefined && String(payload.text).includes(firstText);
    // Twice: a plain retry that kept the reply would be refused too, and the message lost.
    fakeTelegram.failNextCall('sendMessage', 'Bad Request: REPLY_MESSAGE_ID_INVALID', checkIsRefusedSend);
    fakeTelegram.failNextCall('sendMessage', 'Bad Request: REPLY_MESSAGE_ID_INVALID', checkIsRefusedSend);
    fakeTelegram.pushOperatorMessage(topicThreadId, `TOPIC-53 [reply-to-message:${questionMessageId}] [messages:2] [fake:send-messages]`);
    const outcome = await waitForSendOutcome('TOPIC-53');
    const sent = [1, 2].map((messageNumber) => listDigestMessages('TOPIC-53', messageNumber));
    assert.deepEqual(sent.map((messages) => messages.map((message) => message.replyToMessageId)), [[undefined], [undefined]], 'each is there once, neither as a reply');
    assert.match(outcome, /^Delivered 2 messages: 2 texts\. Message ids: \d+, \d+\. .*reply_to: its id\.\n/);
    assert.ok(outcome.includes(`reply_to ${questionMessageId}: could not be linked`), outcome);
  });

  it('a reminder of a deleted question goes out plain and the agent is told it was not linked', async () => {
    fakeTelegram.deleteMessageAsOperator(questionMessageId);
    fakeTelegram.pushOperatorMessage(topicThreadId, `TOPIC-54 [reply-to-message:${questionMessageId}] [fake:send-messages]`);
    const outcome = await waitForSendOutcome('TOPIC-54');
    assert.deepEqual(listDigestMessages('TOPIC-54').map((message) => message.replyToMessageId), [undefined]);
    assert.ok(
      outcome.includes(`reply_to ${questionMessageId}: could not be linked, that message is most likely deleted; sent without a reply.`),
      outcome,
    );
  });

  it('every tmux call named the private server; nothing of the instance runs on the default tmux server', () => {
    const instance = getLayout();
    // A call without `-L` would have started (or reached) a `default` server beside the named one.
    assert.deepEqual(listTmuxServerSocketNames(instance.tmuxTmpDir), [instance.tmuxSocketName], 'one tmux server, the named one');
    const instanceSessions = new Set(listTmuxSessions(['-L', instance.tmuxSocketName], getTmuxEnv(instance.tmuxTmpDir)));
    assert.ok(instanceSessions.size > 0, 'the agent runs on the private server');
    const defaultSessionsNow = listTmuxSessions([]);
    assert.deepEqual(defaultSessionsNow.filter((name) => instanceSessions.has(name)), []);
    assert.deepEqual(defaultSessionsNow.filter((name) => !defaultTmuxSessionsBefore.includes(name) && name.includes(group.id.toString())), []);
  });
});
