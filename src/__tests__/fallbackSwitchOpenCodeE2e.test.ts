/**
 * @description The switches between Claude and OpenCode at PROCESS level: the BUILT charness
 * started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API
 * (`telegramE2e/fakeTelegram.ts`), the fake `claude` (`jiraE2e/fakeClaude.ts`) and a fake OpenCode server + CLI
 * (`openCodeE2e/fakeOpenCodeServer.ts`) that serves only what the bot calls and lists anything else as `unhandled`.
 * The bot ADOPTS that server (it is healthy and current) instead of spawning one. Four topics:
 *
 *   A  Claude → OpenCode: the Claude agent, a background task of its own still running, hits a subscription limit, the
 *      chain's rung is an OpenCode model. The notice names the account that hit it and `OpenCode openai/gpt-5`; the
 *      OpenCode session is created in the topic's folder and its first prompt is the context bridge, led by the note
 *      about the task the switch cut off and carrying the summary of the conversation's earlier compaction under its own
 *      heading (context, never a user turn); the Claude conversation is parked with that loss. A `/claude`
 *      by hand then ASKS first (the conversation is handed over in compacted form): ✖️ Cancel changes nothing,
 *      ✅ Continue resumes the PARKED Claude conversation (same id) under the first account, the bridge being its
 *      first prompt — with the note, so its own agent hears about the task too.
 *   B  OpenCode → Claude: the OpenCode session's turn fails with a usage limit, the chain's rung is a Claude account.
 *      The notice names the model that hit it and `Claude «work»`; a new Claude conversation starts under that
 *      account with the bridge. `/opencode` by hand asks, ✅ resumes the parked OpenCode session (same id) with the
 *      bridge; a Claude account tapped in `/accounts` on that OpenCode topic asks, ✅ resumes the parked Claude
 *      conversation under that account (the pick is recorded only now).
 *   C  OpenCode → OpenCode: the model changes within the session; the next prompt — the "continue" message — carries
 *      the rung's model. A Claude account tapped in `/accounts` then asks, and ✖️ Cancel leaves the topic on
 *      OpenCode with no pick recorded.
 *   D  A fresh topic (an agent started and not yet spoken to) switches in both directions without asking.
 *   E  A Claude topic whose agent asked a question nobody answered (set aside after the instance's shortened wait) hits a limit and
 *      moves to OpenCode BY ITSELF: the question stays open — its message with its buttons and its pin, its record in `state.json` —
 *      and a tap on it, long after, reaches the OpenCode conversation as a late-answer message, AFTER the context bridge.
 *   F  A Claude topic hits a limit and moves to OpenCode by itself; a message the operator sends while the move runs (its switch
 *      notice held in the fake Bot API, so the topic already runs OpenCode and no session is up) is not delivered: its request is
 *      closed and the topic says it did not reach the agent — it is never written into either agent, and the topic never says to
 *      start one (review 25 #1).
 *   G  A Claude topic whose agent armed a one-shot scheduled run hits a limit and moves to OpenCode by itself; the run comes due while
 *      the move waits on its held switch notice. The new agent's first prompt is still the context bridge, and the run reaches it
 *      after the bridge (review 26 #5).
 *   H  What the agent already read is not told, what it never read is: a message the agent works on, then `/opencode` and the
 *      hand-over question's ✅ — no «did not reach the agent» line (review 26 #1); in another topic, a message queued behind a
 *      working turn, then `/quit` — one line, for that message only (review 26 #2).
 *
 * Then the operator's own picks on topic A, from the screens (`/limits` board, `/accounts`):
 *   · `/limits` → an OpenCode provider → a model (the shared model page) on a Claude topic with a conversation ASKS naming the
 *     model: ✖️ Cancel changes nothing, ✅ Continue resumes the PARKED OpenCode session on that model with the bridge;
 *   · the ✓ OpenCode row opens the model page of where the topic runs: a pick changes the model, same session, no question;
 *   · `/accounts` → another provider on an OpenCode topic switches the model at once, same session, no question;
 *   · the General board: a Claude row sets the instance default (the ✓ follows), an OpenCode row picks the model for all
 *     topics — a topic waiting for a usage limit goes on with it at once — and «Not set» takes the pick back;
 *   · a ChatGPT subscription's usage (a snapshot seeded into `state.json`; the instance's `auth.json` holds no `oauth`
 *     record, so nothing ever reaches chatgpt.com) shows on both screens;
 *   · an idle Claude account whose last reading is frozen (stale, 100 %, its resets already passed — the bot could not
 *     re-read it: no login token) shows as a bare 0 % (no countdown) with the stale mark on both screens, never «100% 🔄 in 1m».
 *
 * Then the named ChatGPT logins in the fallback list (`/limits_autoswitch`, D26):
 *   · ➕ Add lists the accounts: `OpenCode · Work ChatGPT · openai` → a model → the rung in `state.json` carries the login, its row the
 *     login's name;
 *   · a usage limit on a named login marks THAT login's model only and auto switch moves the topic onto the next rung — another login of
 *     the same provider — with the same conversation;
 *   · a store login the operator named shows that name on its rung;
 *   · a topic on a named login stays on it: `/opencode` answers «already active» and the next prompt goes through that login's server
 *     only; a round trip through Claude comes back to the same login and session (final review, Critical 1);
 *   · «🔄 Fill from connected» drafts an OpenCode account billed per use last and 🚫.
 *
 * Nothing leaves the machine: every server is on loopback and every agent is a fake. Everything the test starts is
 * stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeAskQuestion, getFakeBackgroundTaskDescription, getFakeClaudeTranscriptPath, getLaunchSessionId } from './jiraE2e/fakeClaudeContract';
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
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import {
  computeResetsAtIso,
  getAccountConfigDir,
  getResetClock,
  getSessionLaunches,
  listBridgePrompts,
  listContinuePrompts,
  listSwitchNotices,
  openLimitsBoard,
  readPersistedState,
  restartCharnessWithState,
  startCharnessOnInstance,
  waitForSessionRespawn,
  type PersistedState,
} from './e2e/fallbackFlowKit';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { enDict } from '../i18n/en';
import { claudeJsonStreamAdapterName, openCodeAdapterName } from '../adapters/adapterNames';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { fakeClaudeLogFileNames, fakeClaudeSlowStartOnceFileName, fakeScheduleOnceToken, type FakeClaudePrompt, type FakeClaudeToolCall, type FakeClaudeTurn } from './jiraE2e/fakeClaudeContract';
import type { ClosedRequestRecord, OpenRequestState } from '../requests/types';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

/** One topic per direction. */
const claudeToOpenCode = { threadId: 111, folder: 'oc-from-claude' };
/** The background task topic A's Claude agent leaves running when the limit moves the topic away. */
const backgroundTaskName = getFakeBackgroundTaskDescription('BGA-1');
/** The first line of the note the agent gets about lost work (`utils/lostWork.ts`). */
const lostWorkNoteStart = '[charness] This conversation\'s agent process ended while its own work was still pending';
const openCodeToClaude = { threadId: 112, folder: 'oc-to-claude' };
const openCodeToOpenCode = { threadId: 113, folder: 'oc-to-oc' };
const freshSwitch = { threadId: 114, folder: 'oc-fresh' };
/** The topic whose agent asks a question nobody answers, then hits a limit: bound at the end of the flow. */
const keptQuestionSwitch = { threadId: 115, folder: 'oc-question' };
/** The topic a message is sent to while a limit moves it to OpenCode: bound at the end of the flow. */
const messageDuringMove = { threadId: 116, folder: 'oc-moving' };
/** The topic whose scheduled run comes due while a limit moves it to OpenCode: bound at the end of the flow. */
const fireDuringMove = { threadId: 117, folder: 'oc-fire-moving' };
/** The topic that switches right after its agent read a message: bound at the end of the flow. */
const readBeforeEnding = { threadId: 118, folder: 'oc-read-ending' };
/** The topic quit while a message waits unread behind a working turn: bound at the end of the flow. */
const unreadBeforeQuit = { threadId: 119, folder: 'oc-unread-quit' };
/** The topics taken to OpenCode by hand while a limit moves them to another Claude account: bound at the end of the flow. */
const rowDuringMove = { threadId: 120, folder: 'oc-row-moving' };
const commandDuringMove = { threadId: 121, folder: 'oc-command-moving' };
/** The topic taken back to Claude by hand while a limit moves it to OpenCode: bound at the end of the flow. */
const backDuringMove = { threadId: 122, folder: 'oc-back-moving' };
/** How long the process of the account the bot chose takes to start: the pick below lands inside it. */
const slowStartMs = 6 * 1000;
/** How long after its arming the run of step G comes due: after the move has reached its held notice, well inside the send deadline. */
const scheduledRunDelaySeconds = 20;
/** Past a run's own instant its post has started: the engine's timer delivers at once. */
const firePostStartMarginMs = 5000;
/** One send pacer interval and a margin: a line already on its way is in the topic after it. */
const pacerSettleMs = 5000;

const fakeOpenCodeVersion = '1.17.11';
/** The model OpenCode runs by default, and the ones the chain names. */
const defaultOpenCodeModel = 'anthropic/claude-sonnet-4-6';
const chainOpenCodeModel = 'openai/gpt-5';
const chainOpenCodeModelAlternative = 'google/gemini-2.5-pro';
const sameProviderOpenCodeModel = 'openai/gpt-5-mini';
const openCodeModels = [defaultOpenCodeModel, chainOpenCodeModel, chainOpenCodeModelAlternative, sameProviderOpenCodeModel] as const;
const profileRouteLog = 'opencode-account-routes.jsonl';

/** Fake the device authorization and the profile-specific server, sharing the flow's session store. */
function writeOpenCodeAccountLauncher(layout: IsolatedInstanceLayout, upstream: string): void {
  const defaultBinary = writeFakeOpenCodeBinary(layout.binDir, { version: fakeOpenCodeVersion, models: openCodeModels });
  const catalogBinary = `${defaultBinary}-catalog`;
  fs.renameSync(defaultBinary, catalogBinary);
  const script = path.join(layout.binDir, 'opencode-account.cjs');
  fs.writeFileSync(script, `
const { spawnSync } = require('node:child_process');
const { mkdirSync, readFileSync, writeFileSync, appendFileSync } = require('node:fs');
const { createServer, request } = require('node:http');
const path = require('node:path');
const args = process.argv.slice(2);
const authDir = path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local', 'share'), 'opencode');
const authFile = path.join(authDir, 'auth.json');
if (args[0] === 'auth') {
  if (args.join(' ') !== 'auth login -p openai -m ChatGPT Pro/Plus (headless)') process.exit(2);
  if (!process.env.XDG_DATA_HOME) process.exit(3);
  console.log('Go to: https://auth.example.test/codex/device\\nEnter code: TEST-1234');
  mkdirSync(authDir, { recursive: true });
  // Expired: the bot's usage poller then never sends the fake token to the real ChatGPT usage endpoint (nothing leaves the machine).
  writeFileSync(authFile, JSON.stringify({ openai: { type: 'oauth', access: path.basename(process.env.XDG_DATA_HOME), expires: 1 } }));
} else if (args.join(' ') === 'db path') {
  console.log(path.join(authDir, 'opencode-custom.db'));
} else if (args[0] === 'serve') {
  const account = JSON.parse(readFileSync(authFile, 'utf8')).openai.access;
  if (!process.env.OPENCODE_SERVER_PASSWORD) process.exit(4);
  const auth = 'Basic ' + Buffer.from(process.env.OPENCODE_SERVER_USERNAME + ':' + process.env.OPENCODE_SERVER_PASSWORD).toString('base64');
  const server = createServer((incoming, outgoing) => {
    if (incoming.headers.authorization !== auth) { outgoing.writeHead(401).end(); return; }
    if (incoming.url.includes('/prompt_async')) appendFileSync(${JSON.stringify(path.join(layout.fakeLogDir, profileRouteLog))}, JSON.stringify({ account, url: incoming.url, db: process.env.OPENCODE_DB }) + '\\n');
    const relay = request(new URL(incoming.url, ${JSON.stringify(upstream)}), { method: incoming.method, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    outgoing.on('close', () => relay.destroy());
    relay.on('error', () => outgoing.destroy());
    incoming.pipe(relay);
  });
  server.listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1');
} else {
  process.exit(spawnSync(${JSON.stringify(catalogBinary)}, args, { stdio: 'inherit' }).status ?? 1);
}
`);
  fs.writeFileSync(defaultBinary, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
}
/** The summary the CLI wrote when it compacted the Claude conversation, and a word of its body. */
const compactionSummaryStart = 'This session is being continued from a previous conversation that ran out of context.';
const compactionSummaryMarker = 'Primary Request and Intent';
/** The account that hits the limit is `~/.claude` (id `default`): the screens and notices call it «Main» until it is renamed (the agent's bridge keeps the id). */
const exhaustedAccountName = 'Main';
const takeoverAccount = 'work';
/** The first line of the question before a manual switch, and the line every such confirmation ends with. */
const switchQuestionStart = '🔁 Switch this topic from';
const handoverNote = 'The conversation context will be handed over in compacted form.';
const continueButton = '✅ Continue';
const cancelButton = '✖️ Cancel';
const continueCallback = 'bsw_ok';
/** ✅ Continue of a question that carries a text typed for OpenCode. */
const continueWithTextCallback = 'bsw_ok_opencode';
/** Typed after `/opencode` in a reply, in the topic that is handed over. */
const handOverWords = 'explain what this message means';
const cancelCallback = 'bsw_no';

const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;
/** The question wait of the instance, in ms (production: 30 min): a question nobody answers is set aside after it. */
const questionWaitMs = 6000;
/** What a step that waits for a question to be set aside waits at most. */
const setAsideTimeoutMs = 45 * 1000;
const takeoverDaysAhead = 2;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let general: TopicDriver;
let claudeTopic: TopicDriver;
let toClaudeTopic: TopicDriver;
let openCodeTopic: TopicDriver;
let freshTopic: TopicDriver;
let keptQuestionTopic: TopicDriver;
let movingTopic: TopicDriver;
let fireTopic: TopicDriver;
let readTopic: TopicDriver;
let unreadTopic: TopicDriver;
let rowTopic: TopicDriver;
let commandTopic: TopicDriver;
let backTopic: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
let resetsAtIso = '';
let resetClock = '';
/** The conversation topic A's Claude agent ran, which must come back after the OpenCode detour. */
let claudeSessionId = '';
/** The OpenCode session topic B's agent ran before its limit. */
let openCodeSessionOfB = '';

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

async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), edit);
}

function getTopicKey(threadId: number): string {
  return `${group.id}:${threadId}`;
}

/** What `state.json` holds for the topic's agent (its backend and the session ids), once the bot has written it. */
function readAgent(threadId: number): NonNullable<PersistedState['agents']>[string] | undefined {
  return readPersistedState(getLayout()).agents?.[getTopicKey(threadId)];
}

/** What a person chose in the topic itself; `undefined` for a topic that follows General. */
function readChoices(threadId: number): NonNullable<PersistedState['topicChoices']>[string] | undefined {
  return readPersistedState(getLayout()).topicChoices?.[getTopicKey(threadId)];
}

/** The operator's message that opens a request in the topic, labelled so its prompt is found in the agent's log. */
function ask(threadId: number, label: string): void {
  fakeTelegram.pushOperatorMessage(threadId, `${label} please carry on`);
}

/** Whether a bot message is the question before a manual switch between the backends. */
function checkIsSwitchQuestion(message: FakeTelegramMessage): boolean {
  return message.text.startsWith(switchQuestionStart);
}

/** The newest switch question of the topic that is newer than `afterMessageId`. */
async function waitForSwitchQuestion(driver: TopicDriver, afterMessageId: number): Promise<FakeTelegramMessage> {
  return driver.waitForMessage('the question before the switch', (message) => checkIsSwitchQuestion(message) && message.message_id > afterMessageId);
}

/** The newest message id the operator can have sent: questions asked after it are the ones this step provokes. */
function getLatestMessageId(driver: TopicDriver): number {
  return driver.listMessages().at(-1)?.message_id ?? 0;
}

/** Assert the question's text and its two buttons; the text is the question line, then the shared hand-over line. */
function assertSwitchQuestion(driver: TopicDriver, question: FakeTelegramMessage, questionLine: string, continueData: string = continueCallback): void {
  assert.equal(question.text, `${questionLine}\n${handoverNote}`);
  assert.deepEqual(driver.getKeyboardLabels(question), [[continueButton, cancelButton]]);
  assert.deepEqual(driver.getKeyboardData(question), [[continueData, cancelCallback]]);
}

/** Tap a Claude account in the topic's `/accounts` picker (the account is the one the pick names). */
async function tapAccountInPicker(driver: TopicDriver, profile: string): Promise<string> {
  const picker = await driver.openAccounts((message) => driver.getKeyboardData(message).flat().includes(`acct_use_${profile}`), 'the /accounts picker');
  return driver.tapAndAwaitAnswer(picker, `acct_use_${profile}`);
}

/** What the CLI writes into the transcript when it compacts a conversation: the boundary, then the summary as a flagged `user` entry. */
function appendCompactionSummary(folder: string, sessionId: string): void {
  const transcriptPath = getFakeClaudeTranscriptPath({ homeDir: getLayout().instanceHome, workDir: path.join(getLayout().workRoot, folder), sessionId });
  const entries = [
    { type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 123456 } },
    {
      type: 'user',
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
      message: { role: 'user', content: `${compactionSummaryStart} The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. ${compactionSummaryMarker}: carry on with the release.` },
    },
  ];
  fs.appendFileSync(transcriptPath, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

/** The OpenCode session the fake created for the topic's folder (the newest one). */
/** Every request the instance knows of — open in `state.json`, or closed in the history — by id: its close reason, `null` while open. */
function readRequestCloseReasons(): Map<string, string | null> {
  const reasons = new Map<string, string | null>();
  const state = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8')) as { openRequests?: Record<string, OpenRequestState> };
  for (const open of Object.values(state.openRequests ?? {})) reasons.set(open.id, null);
  for (const closed of readJsonLines<ClosedRequestRecord>(path.join(getLayout().dataDir, 'requests.jsonl'))) reasons.set(closed.id, closed.closeReason);
  return reasons;
}

function getOpenCodeSessionOf(folder: string): { id: string } {
  const folderPath = path.join(getLayout().workRoot, folder);
  const session = [...fakeOpenCode.sessions.values()].filter((candidate) => candidate.directory === folderPath).at(-1);
  assert.ok(session, `a fake OpenCode session for ${folderPath}`);
  return session;
}

describe('The usage-limit switch to and from OpenCode end to end: built charness, fake Bot API, fake claude, fake OpenCode', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-fbopencode-', [claudeToOpenCode.folder, openCodeToClaude.folder, openCodeToOpenCode.folder, freshSwitch.folder, keptQuestionSwitch.folder, messageDuringMove.folder, fireDuringMove.folder, readBeforeEnding.folder, unreadBeforeQuit.folder, rowDuringMove.folder, commandDuringMove.folder, backDuringMove.folder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);
    resetsAtIso = computeResetsAtIso(takeoverDaysAhead);
    resetClock = getResetClock(resetsAtIso);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    claudeTopic = new TopicDriver(fakeTelegram, getCharness, claudeToOpenCode.threadId, replyTimeoutMs);
    toClaudeTopic = new TopicDriver(fakeTelegram, getCharness, openCodeToClaude.threadId, replyTimeoutMs);
    openCodeTopic = new TopicDriver(fakeTelegram, getCharness, openCodeToOpenCode.threadId, replyTimeoutMs);
    freshTopic = new TopicDriver(fakeTelegram, getCharness, freshSwitch.threadId, replyTimeoutMs);
    keptQuestionTopic = new TopicDriver(fakeTelegram, getCharness, keptQuestionSwitch.threadId, setAsideTimeoutMs);
    movingTopic = new TopicDriver(fakeTelegram, getCharness, messageDuringMove.threadId, replyTimeoutMs);
    fireTopic = new TopicDriver(fakeTelegram, getCharness, fireDuringMove.threadId, replyTimeoutMs);
    readTopic = new TopicDriver(fakeTelegram, getCharness, readBeforeEnding.threadId, replyTimeoutMs);
    unreadTopic = new TopicDriver(fakeTelegram, getCharness, unreadBeforeQuit.threadId, replyTimeoutMs);
    rowTopic = new TopicDriver(fakeTelegram, getCharness, rowDuringMove.threadId, replyTimeoutMs);
    commandTopic = new TopicDriver(fakeTelegram, getCharness, commandDuringMove.threadId, replyTimeoutMs);
    backTopic = new TopicDriver(fakeTelegram, getCharness, backDuringMove.threadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();

    // The OpenCode server the bot adopts, and the `opencode` CLI it shells out to, on the instance's private PATH.
    fakeOpenCode = new FakeOpenCodeServer({ version: fakeOpenCodeVersion, models: openCodeModels, defaultModel: defaultOpenCodeModel });
    const openCodeUrl = await fakeOpenCode.start(await getFreePort());
    writeOpenCodeAccountLauncher(layout, openCodeUrl);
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
      ...getTelegramFlowTestTimingsEnv({ questionSetAsideWaitMs: questionWaitMs }),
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

  it('boots against the fake OpenCode server (adopted, not spawned), sets the zone to UTC, turns auto switch on and binds the four topics', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    assert.ok(fakeOpenCode.listRequests('GET', '/global/health').length > 0, 'the bot probed the server');
    assert.ok(!getCharness().output.includes('Starting server on port'), 'a healthy, current server is adopted: no `opencode serve` is spawned');
    await general.sendAndAwaitReply('/timezone UTC', 'Timezone: UTC');
    await general.sendAndAwaitReply('/limits switch on', 'Auto switch to a fallback model: ON for ALL topics');
    for (const [driver, topic] of [[claudeTopic, claudeToOpenCode], [toClaudeTopic, openCodeToClaude], [openCodeTopic, openCodeToOpenCode], [freshTopic, freshSwitch]] as const) {
      await driver.sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
      await driver.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    }
  });

  it('Claude → OpenCode: one notice, an OpenCode session in the topic\'s folder that starts with the context bridge, the Claude conversation parked', async () => {
    writeIntoRunningInstance(getLayout(), () => createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: takeoverAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') }));
    await restartWithState((persisted) => {
      persisted.claudeProfiles = { ...persisted.claudeProfiles, [takeoverAccount]: { createdAt: new Date().toISOString(), loggedIn: true, email: 'work@example.com', subscriptionType: 'max' } };
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
    });

    await claudeTopic.sendAndAwaitReply('/claude', 'ready in');
    claudeSessionId = getLaunchSessionId(getSessionLaunches(getLayout()).at(-1)?.argv ?? []) ?? '';
    assert.ok(claudeSessionId, 'the Claude agent runs a conversation');
    // The Claude agent leaves a background task running: the switch stops its process, and the task dies with it.
    fakeTelegram.pushOperatorMessage(claudeToOpenCode.threadId, 'BGA-1 [fake:background-notify] start a watcher');
    await getCharness().waitFor('the bot to see the Claude agent\'s background task', agentStartTimeoutMs, () =>
      readAgent(claudeToOpenCode.threadId)?.jsonStreamTail?.backgroundTasks?.some((task) => task.description === backgroundTaskName) === true);
    // The conversation was compacted before: the CLI left the summary in its transcript (which the first turn created).
    appendCompactionSummary(claudeToOpenCode.folder, claudeSessionId);
    fakeTelegram.pushOperatorMessage(claudeToOpenCode.threadId, `LIM-A [fake:usage-limit-once] [limit-resets:${resetsAtIso}] please carry on`);

    const notice = await claudeTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.equal(
      notice.text,
      // The task the move cut off: the operator hears it in the notice, the agent in its first prompt (below).
      `🔁 Account «${exhaustedAccountName}» hit its usage limit — this topic continues on OpenCode ${chainOpenCodeModel}. The limit resets ${resetClock}. Switch: /limits\n${enDict['fallback.backgroundStopped']}`,
    );
    await getCharness().waitFor('the bridge to reach the OpenCode session', agentStartTimeoutMs, () => fakeOpenCode.prompts.length > 0);

    const session = getOpenCodeSessionOf(claudeToOpenCode.folder);
    const [bridge] = fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === session.id);
    assert.equal(bridge.model, chainOpenCodeModel, 'the prompt runs the rung\'s model');
    assert.match(bridge.text, /\[Backend switch\] You \(OpenCode · openai\/gpt-5\) are taking this conversation over from Claude · default/, 'the first prompt is the context bridge');
    // The task the switch cut off is told to the agent the topic moves to, in that first prompt.
    assert.ok(bridge.text.includes(`${lostWorkNoteStart} (the conversation moved to another backend)`) && bridge.text.includes(`«${backgroundTaskName}»`), bridge.text);
    // The earlier compaction's summary is carried over as context under its own heading, never as a user turn.
    assert.match(
      bridge.text,
      new RegExp(`--- Summary of the earlier conversation[^\\n]*---\\n${compactionSummaryStart}[\\s\\S]*${compactionSummaryMarker}[\\s\\S]*--- End of the summary ---`),
      'the bridge carries the compaction summary under its own heading',
    );
    assert.ok(!bridge.text.includes(`User:\n${compactionSummaryStart}`), 'the summary is not told as a user turn');
    const openCodeFolder = path.join(getLayout().workRoot, claudeToOpenCode.folder);
    assert.deepEqual(fakeOpenCode.mcpRegistrations.get(openCodeFolder), ['charness'], 'the bot registered its MCP server, named charness, in the folder\'s instance');
    const mcpCalls = fakeOpenCode.requests.filter((request) => request.directory === openCodeFolder && request.path.startsWith('/mcp') && request.method === 'POST');
    assert.deepEqual(mcpCalls.map((request) => request.path), ['/mcp'], 'registered once, and nothing else is sent to the folder\'s MCP table');

    await getCharness().waitFor('the switch to reach state.json', replyTimeoutMs, () => readAgent(claudeToOpenCode.threadId)?.name === openCodeAdapterName);
    const parked = readPersistedState(getLayout()).parkedSessions?.[getTopicKey(claudeToOpenCode.threadId)];
    assert.equal(parked?.claudeSessionId, claudeSessionId, 'the Claude conversation is parked for the way back');
    assert.deepEqual(parked?.lostWork?.backgroundTasks.map((task) => task.description), [backgroundTaskName], 'and keeps the cut-off task for its own agent');
    assert.equal(listSwitchNotices(claudeTopic).length, 1);
  });

  it('a `/claude` by hand in a topic that runs OpenCode asks first: ✖️ Cancel changes nothing, ✅ Continue resumes the PARKED Claude conversation — the same id — under the first account with the bridge as its first prompt', async () => {
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const openCodePromptsBefore = fakeOpenCode.prompts.length;
    const bridgesBefore = listBridgePrompts(getLayout()).length;

    const askedAfter = getLatestMessageId(claudeTopic);
    fakeTelegram.pushOperatorMessage(claudeToOpenCode.threadId, '/claude');
    const question = await waitForSwitchQuestion(claudeTopic, askedAfter);
    assertSwitchQuestion(claudeTopic, question, '🔁 Switch this topic from OpenCode to Claude «Main»?');

    await claudeTopic.tapAndAwaitAnswer(question, cancelCallback);
    await claudeTopic.waitForMessageText('the question to turn into the cancel line', question, (text) => text === '✖️ Cancelled — this topic stays on OpenCode.');
    assert.deepEqual(claudeTopic.getKeyboardData(question), [], 'the keyboard is consumed');
    assert.equal(readAgent(claudeToOpenCode.threadId)?.name, openCodeAdapterName, 'still on OpenCode');
    assert.equal(getSessionLaunches(getLayout()).length, launchesBefore, 'no Claude process was started');

    const askedAgainAfter = getLatestMessageId(claudeTopic);
    fakeTelegram.pushOperatorMessage(claudeToOpenCode.threadId, '/claude');
    const secondQuestion = await waitForSwitchQuestion(claudeTopic, askedAgainAfter);
    await claudeTopic.tapAndAwaitAnswer(secondQuestion, continueCallback);

    await waitForSessionRespawn(getCharness(), getLayout(), 'the parked Claude conversation to resume under the first account', null, claudeSessionId, launchesBefore);
    await getCharness().waitFor('the backend to be Claude again in state.json', replyTimeoutMs, () => readAgent(claudeToOpenCode.threadId)?.name === claudeJsonStreamAdapterName);
    await claudeTopic.waitForMessageText('the question to turn into the outcome line', secondQuestion, (text) => text === '🔁 Switched this topic to Claude «Main».');
    assert.deepEqual(claudeTopic.getKeyboardData(secondQuestion), [], 'the keyboard is consumed');
    assert.equal(readAgent(claudeToOpenCode.threadId)?.claudeSessionId, claudeSessionId, 'the SAME conversation');
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[getTopicKey(claudeToOpenCode.threadId)], undefined, 'a confirmed `/claude` names the account the topic follows but saves no pick of its own: the topic keeps following General');
    assert.equal(readPersistedState(getLayout()).parkedSessions?.[getTopicKey(claudeToOpenCode.threadId)]?.opencodeSessionId, getOpenCodeSessionOf(claudeToOpenCode.folder).id, 'the OpenCode session is parked in its turn');

    await getCharness().waitFor('the bridge to reach the resumed Claude conversation', agentStartTimeoutMs, () => listBridgePrompts(getLayout()).length > bridgesBefore);
    assert.match(listBridgePrompts(getLayout()).at(-1)?.text ?? '', /\[Backend switch\] You \(Claude · default\) are taking this conversation over from OpenCode, because the operator switched this topic's agent\./, 'the first prompt is the context bridge, worded for a manual switch');
    // Back to the parked conversation: its own agent hears about the task its process lost, once.
    const backPrompt = listBridgePrompts(getLayout()).at(-1)?.text ?? '';
    assert.ok(backPrompt.includes(lostWorkNoteStart) && backPrompt.includes(`«${backgroundTaskName}»`), backPrompt);
    const toldCaveat = /The agent this conversation moved to meanwhile was told first about ([^\n]*), and may have started/.exec(backPrompt)?.[1] ?? '';
    assert.ok(toldCaveat.includes(`«${backgroundTaskName}»`), `it knows the other backend's agent heard about the task first: ${backPrompt}`);
    assert.equal(readPersistedState(getLayout()).parkedSessions?.[getTopicKey(claudeToOpenCode.threadId)]?.lostWork, undefined, 'the OpenCode session parked in its turn carries no loss');
    assert.equal(listSwitchNotices(claudeTopic).length, 1, 'going back by hand is not a limit: no limit notice');
    assert.equal(fakeOpenCode.prompts.length, openCodePromptsBefore, 'nothing more reaches OpenCode');

    const staleAnswer = await claudeTopic.tapAndAwaitAnswer(secondQuestion, continueCallback);
    assert.equal(staleAnswer, 'This question is out of date — nothing was switched.', 'a consumed question cannot switch again');
    assert.equal(getSessionLaunches(getLayout()).length, launchesBefore + 1, 'the stale tap started nothing');
  });

  it('OpenCode → Claude: the model that hit the limit and the account it moved to are named; a new Claude conversation starts under that account with the bridge', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: null }];
    });
    await toClaudeTopic.sendAndAwaitReply('/opencode', 'ready in');
    const session = getOpenCodeSessionOf(openCodeToClaude.folder);
    openCodeSessionOfB = session.id;
    ask(openCodeToClaude.threadId, 'LIM-B');
    await getCharness().waitFor('the prompt to reach OpenCode', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.sessionId === session.id));
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const bridgesBefore = listBridgePrompts(getLayout()).length;
    fakeOpenCode.emitUsageLimit(session.id, resetsAtIso);

    const notice = await toClaudeTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.equal(
      notice.text,
      `🔁 Model ${defaultOpenCodeModel} hit its usage limit — this topic continues on Claude «${takeoverAccount}». The limit resets ${resetClock}. Switch: /limits`,
    );
    await getCharness().waitFor('a Claude session to start under the second account', agentStartTimeoutMs, () => {
      const latest = getSessionLaunches(getLayout()).at(-1);
      return getSessionLaunches(getLayout()).length > launchesBefore && latest?.claudeConfigDir === getAccountConfigDir(getLayout(), takeoverAccount);
    });
    await getCharness().waitFor('the switch to reach state.json', replyTimeoutMs, () => readAgent(openCodeToClaude.threadId)?.name === claudeJsonStreamAdapterName);
    assert.equal(readPersistedState(getLayout()).parkedSessions?.[getTopicKey(openCodeToClaude.threadId)]?.opencodeSessionId, session.id, 'the OpenCode session is parked for the way back');
    await getCharness().waitFor('the bridge to reach the new Claude conversation', agentStartTimeoutMs, () => listBridgePrompts(getLayout()).length > bridgesBefore);
    assert.match(listBridgePrompts(getLayout()).at(-1)?.text ?? '', /\[Backend switch\] You \(Claude · work · topic's model\) are taking this conversation over from OpenCode · anthropic\/claude-sonnet-4-6, which hit a usage limit/, 'the first prompt is the context bridge');
  });

  it('a `/opencode` by hand in a Claude topic with a conversation asks first, naming the model; ✅ Continue resumes the parked OpenCode session — the same id, no second session — and the bridge is its next prompt, with the text typed after the command and the message it replied to', async () => {
    const sessionRequestsBefore = fakeOpenCode.listRequests('GET', `/session/${openCodeSessionOfB}`).length;
    const promptsBefore = fakeOpenCode.prompts.length;

    const quoted = await toClaudeTopic.waitForMessage('a bot message to reply to', (message) => message.text.includes('ready in'));
    const askedAfter = getLatestMessageId(toClaudeTopic);
    fakeTelegram.pushOperatorMessage(openCodeToClaude.threadId, `/opencode ${handOverWords}`, { replyToMessageId: quoted.message_id });
    const question = await waitForSwitchQuestion(toClaudeTopic, askedAfter);
    assertSwitchQuestion(toClaudeTopic, question, `🔁 Switch this topic from Claude to OpenCode ${defaultOpenCodeModel}?`, continueWithTextCallback);
    assert.equal(readAgent(openCodeToClaude.threadId)?.name, claudeJsonStreamAdapterName, 'nothing moved before the answer');

    await toClaudeTopic.tapAndAwaitAnswer(question, continueWithTextCallback);

    await getCharness().waitFor('the OpenCode session to be resumed', agentStartTimeoutMs, () => fakeOpenCode.listRequests('GET', `/session/${openCodeSessionOfB}`).length > sessionRequestsBefore);
    await getCharness().waitFor('the backend to be OpenCode again in state.json', replyTimeoutMs, () => readAgent(openCodeToClaude.threadId)?.name === openCodeAdapterName);
    await toClaudeTopic.waitForMessageText('the question to turn into the outcome line', question, (text) => text === `🔁 Switched this topic to OpenCode ${defaultOpenCodeModel}.`);
    assert.equal(readAgent(openCodeToClaude.threadId)?.opencodeSessionId, openCodeSessionOfB, 'the SAME OpenCode session');
    assert.equal([...fakeOpenCode.sessions.values()].filter((session) => session.directory === path.join(getLayout().workRoot, openCodeToClaude.folder)).length, 1, 'no second session was created');

    await getCharness().waitFor('the bridge to reach the resumed OpenCode session', agentStartTimeoutMs, () => fakeOpenCode.prompts.length > promptsBefore);
    const bridge = fakeOpenCode.prompts.at(-1);
    assert.equal(bridge?.sessionId, openCodeSessionOfB);
    assert.match(bridge?.text ?? '', /\[Backend switch\] You \(OpenCode · anthropic\/claude-sonnet-4-6\) are taking this conversation over from Claude, because the operator switched this topic's agent\./);
    const operatorPart = bridge?.text.split('The operator also wrote, together with the switch:\n')[1] ?? '';
    assert.ok(operatorPart.startsWith('[Replying to an earlier message · from: assistant'), `the quote leads the typed text: ${bridge?.text}`);
    const quotedLines = quoted.text.split('\n').map((line) => `> ${line}`).join('\n');
    assert.ok(operatorPart.includes(`${quotedLines}\n\n${handOverWords}`), `the whole quoted message, then the typed text: ${bridge?.text}`);
  });

  it('a Claude account tapped in `/accounts` on a topic that runs OpenCode is a switch: it asks naming the account, ✅ Continue records the pick and resumes the PARKED Claude conversation under it with the bridge', async () => {
    const parkedClaudeSessionId = readPersistedState(getLayout()).parkedSessions?.[getTopicKey(openCodeToClaude.threadId)]?.claudeSessionId ?? '';
    assert.ok(parkedClaudeSessionId, 'the Claude conversation the limit left is parked');
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const bridgesBefore = listBridgePrompts(getLayout()).length;

    const askedAfter = getLatestMessageId(toClaudeTopic);
    const tapAnswer = await tapAccountInPicker(toClaudeTopic, takeoverAccount);
    assert.equal(tapAnswer, '', 'the tap raises no toast: the question is the answer');
    const question = await waitForSwitchQuestion(toClaudeTopic, askedAfter);
    assertSwitchQuestion(toClaudeTopic, question, `🔁 Switch this topic from OpenCode to Claude «${takeoverAccount}»?`);
    assert.equal(readAgent(openCodeToClaude.threadId)?.name, openCodeAdapterName, 'the topic is still on OpenCode');

    await toClaudeTopic.tapAndAwaitAnswer(question, continueCallback);

    await waitForSessionRespawn(getCharness(), getLayout(), 'the parked Claude conversation to resume under the picked account', getAccountConfigDir(getLayout(), takeoverAccount), parkedClaudeSessionId, launchesBefore);
    await getCharness().waitFor('the backend to be Claude in state.json', replyTimeoutMs, () => readAgent(openCodeToClaude.threadId)?.name === claudeJsonStreamAdapterName);
    await toClaudeTopic.waitForMessageText('the question to turn into the outcome line', question, (text) => text === `🔁 Switched this topic to Claude «${takeoverAccount}».`);
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[getTopicKey(openCodeToClaude.threadId)], takeoverAccount, 'the pick is recorded now');
    assert.equal(readPersistedState(getLayout()).parkedSessions?.[getTopicKey(openCodeToClaude.threadId)]?.opencodeSessionId, openCodeSessionOfB, 'the OpenCode session is parked again');

    await getCharness().waitFor('the bridge to reach the resumed Claude conversation', agentStartTimeoutMs, () => listBridgePrompts(getLayout()).length > bridgesBefore);
    assert.match(listBridgePrompts(getLayout()).at(-1)?.text ?? '', /\[Backend switch\] You \(Claude · work\) are taking this conversation over from OpenCode, because the operator switched this topic's agent\./);
  });

  it('OpenCode → OpenCode: the model changes within the session and the "continue" message carries the rung\'s model', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'google', modelId: 'gemini-2.5-pro' }];
    });
    await openCodeTopic.sendAndAwaitReply('/opencode', 'ready in');
    const session = getOpenCodeSessionOf(openCodeToOpenCode.folder);
    ask(openCodeToOpenCode.threadId, 'LIM-C');
    await getCharness().waitFor('the prompt to reach OpenCode', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.sessionId === session.id));
    assert.equal(fakeOpenCode.prompts.at(-1)?.model, defaultOpenCodeModel, 'the first prompt runs the default model');
    const promptsBefore = fakeOpenCode.prompts.length;
    fakeOpenCode.emitUsageLimit(session.id, resetsAtIso);

    const notice = await openCodeTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.equal(
      notice.text,
      `🔁 Model ${defaultOpenCodeModel} hit its usage limit — this topic continues on OpenCode ${chainOpenCodeModelAlternative}. The limit resets ${resetClock}. Switch: /limits`,
    );
    await getCharness().waitFor('the "continue" message to reach OpenCode', agentStartTimeoutMs, () => fakeOpenCode.prompts.length > promptsBefore);
    assert.equal(fakeOpenCode.prompts.at(-1)?.model, chainOpenCodeModelAlternative, 'the interrupted turn continues on the rung\'s model');
  });

  it('✖️ Cancel on the account question leaves an OpenCode topic on OpenCode: no pick recorded, no Claude process; the cancelled question cannot be continued', async () => {
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const promptsBefore = fakeOpenCode.prompts.length;

    const askedAfter = getLatestMessageId(openCodeTopic);
    await tapAccountInPicker(openCodeTopic, takeoverAccount);
    const question = await waitForSwitchQuestion(openCodeTopic, askedAfter);
    assertSwitchQuestion(openCodeTopic, question, `🔁 Switch this topic from OpenCode to Claude «${takeoverAccount}»?`);

    await openCodeTopic.tapAndAwaitAnswer(question, cancelCallback);
    await openCodeTopic.waitForMessageText('the question to turn into the cancel line', question, (text) => text === '✖️ Cancelled — this topic stays on OpenCode.');
    assert.deepEqual(openCodeTopic.getKeyboardData(question), [], 'the keyboard is consumed');
    assert.equal(readAgent(openCodeToOpenCode.threadId)?.name, openCodeAdapterName);
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[getTopicKey(openCodeToOpenCode.threadId)], undefined, 'no pick was recorded');
    assert.equal(readChoices(openCodeToOpenCode.threadId)?.claudeAccount, undefined, 'the topic keeps following General');
    assert.equal(getSessionLaunches(getLayout()).length, launchesBefore, 'no Claude process was started');

    const staleAnswer = await openCodeTopic.tapAndAwaitAnswer(question, continueCallback);
    assert.equal(staleAnswer, 'This question is out of date — nothing was switched.');
    assert.equal(readAgent(openCodeToOpenCode.threadId)?.name, openCodeAdapterName);
    assert.equal(getSessionLaunches(getLayout()).length, launchesBefore);
    assert.equal(fakeOpenCode.prompts.length, promptsBefore, 'nothing reached OpenCode');
  });

  it('a fresh topic — an agent started and not yet spoken to — switches between the backends at once, in both directions, without asking', async () => {
    await freshTopic.sendAndAwaitReply('/opencode', 'ready in');
    const freshSession = getOpenCodeSessionOf(freshSwitch.folder);
    const launchesBefore = getSessionLaunches(getLayout()).length;

    await freshTopic.sendAndAwaitReply(`/accounts use ${takeoverAccount}`, `🔁 Switched this topic to Claude «${takeoverAccount}».`);
    await getCharness().waitFor('a Claude session to start under the picked account', agentStartTimeoutMs, () => {
      const launches = getSessionLaunches(getLayout());
      return launches.length > launchesBefore && launches.at(-1)?.claudeConfigDir === getAccountConfigDir(getLayout(), takeoverAccount);
    });
    await getCharness().waitFor('the backend to be Claude in state.json', replyTimeoutMs, () => readAgent(freshSwitch.threadId)?.name === claudeJsonStreamAdapterName);
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[getTopicKey(freshSwitch.threadId)], takeoverAccount);

    await freshTopic.sendAndAwaitReply('/opencode', `OpenCode ready in ${freshSwitch.folder} — your conversation goes on`);
    await getCharness().waitFor('the backend to be OpenCode again in state.json', agentStartTimeoutMs, () => readAgent(freshSwitch.threadId)?.name === openCodeAdapterName);
    assert.equal(readAgent(freshSwitch.threadId)?.opencodeSessionId, freshSession.id, 'the parked OpenCode session is back');

    assert.deepEqual(freshTopic.listMessages().filter(checkIsSwitchQuestion), [], 'no question was asked in either direction');
    assert.equal(fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === freshSession.id).length, 0, 'no bridge: there was nothing to hand over');
  });
  it('a Claude topic with a conversation: /limits → an OpenCode provider → a model asks first, naming the model; ✖️ Cancel changes nothing, ✅ Continue resumes the PARKED OpenCode session on that model — same id — with the bridge as its prompt', async () => {
    const parkedOpenCodeSession = readPersistedState(getLayout()).parkedSessions?.[getTopicKey(claudeToOpenCode.threadId)]?.opencodeSessionId ?? '';
    assert.ok(parkedOpenCodeSession, 'the OpenCode session the limit left is parked');
    const promptsBefore = fakeOpenCode.prompts.length;
    const launchesBefore = getSessionLaunches(getLayout()).length;

    const board = await openLimitsBoard(fakeTelegram, claudeTopic, claudeToOpenCode.threadId);
    assert.match(board.rowLabel(`Claude · ${exhaustedAccountName}`), /^✓ Claude · Main/, 'the topic runs Claude');
    const askToSwitch = async (): Promise<FakeTelegramMessage> => {
      const askedAfter = getLatestMessageId(claudeTopic);
      await claudeTopic.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · openai'));
      await claudeTopic.waitForMessageText('the openai model page', board.message, (text) => text === 'OpenCode · openai — pick the model for this topic:');
      const labels = claudeTopic.getKeyboardLabels(board.message).flat();
      assert.deepEqual(labels, ['gpt-5', 'gpt-5-mini', '⬅️ Back']);
      const toast = await claudeTopic.tapAndAwaitAnswer(board.message, claudeTopic.getKeyboardData(board.message).flat()[1]);
      assert.equal(toast, '', 'the question is the answer: no toast');
      return waitForSwitchQuestion(claudeTopic, askedAfter);
    };

    const choiceBefore = readChoices(claudeToOpenCode.threadId)?.openCode;
    const first = await askToSwitch();
    assertSwitchQuestion(claudeTopic, first, `🔁 Switch this topic from Claude to OpenCode ${sameProviderOpenCodeModel}?`);
    assert.equal(readAgent(claudeToOpenCode.threadId)?.name, claudeJsonStreamAdapterName, 'nothing moved before the answer');
    await claudeTopic.tapAndAwaitAnswer(first, cancelCallback);
    await claudeTopic.waitForMessageText('the question to turn into the cancel line', first, (text) => text === '✖️ Cancelled — this topic stays on Claude.');
    assert.equal(readAgent(claudeToOpenCode.threadId)?.name, claudeJsonStreamAdapterName, 'still on Claude');
    assert.equal(fakeOpenCode.prompts.length, promptsBefore, 'nothing reached OpenCode');
    assert.deepEqual(readChoices(claudeToOpenCode.threadId)?.openCode, choiceBefore, 'a cancelled question leaves no choice');
    await getCharness().waitFor('the board to come back after the question', replyTimeoutMs, () => claudeTopic.getKeyboardData(board.message).flat().includes(board.rowData('OpenCode · openai')));

    const second = await askToSwitch();
    await claudeTopic.tapAndAwaitAnswer(second, continueCallback);
    await getCharness().waitFor('the backend to be OpenCode in state.json', agentStartTimeoutMs, () => readAgent(claudeToOpenCode.threadId)?.name === openCodeAdapterName);
    await claudeTopic.waitForMessageText('the question to turn into the outcome line', second, (text) => text === `🔁 Switched this topic to OpenCode ${sameProviderOpenCodeModel}.`);
    assert.equal(readAgent(claudeToOpenCode.threadId)?.opencodeSessionId, parkedOpenCodeSession, 'the SAME OpenCode session');
    await getCharness().waitFor('the confirmed model to become the topic\'s own', replyTimeoutMs, () => readChoices(claudeToOpenCode.threadId)?.openCode?.model === sameProviderOpenCodeModel);
    await getCharness().waitFor('the bridge to reach the resumed OpenCode session', agentStartTimeoutMs, () => fakeOpenCode.prompts.length > promptsBefore);
    const bridge = fakeOpenCode.prompts.at(-1);
    assert.equal(bridge?.sessionId, parkedOpenCodeSession);
    assert.equal(bridge?.model, sameProviderOpenCodeModel, 'the prompt runs the model that was picked');
    assert.match(bridge?.text ?? '', /\[Backend switch\] You \(OpenCode · openai\/gpt-5-mini\) are taking this conversation over from Claude, because the operator switched this topic's agent\./);
    assert.equal(getSessionLaunches(getLayout()).length, launchesBefore, 'no Claude process was started');
  });

  it('the ✓ OpenCode row opens the model page of where the topic runs: a pick changes the model of the SAME session, with no question', async () => {
    const session = getOpenCodeSessionOf(claudeToOpenCode.folder);
    const board = await openLimitsBoard(fakeTelegram, claudeTopic, claudeToOpenCode.threadId);
    assert.equal(board.rowLabel('OpenCode · openai'), '✓ OpenCode · openai', 'the name only: the model is on the page the row opens');
    await claudeTopic.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · openai'));
    await claudeTopic.waitForMessageText('the openai model page', board.message, (text) => text === 'OpenCode · openai — pick the model for this topic:');
    assert.deepEqual(claudeTopic.getKeyboardLabels(board.message).flat(), ['gpt-5', 'gpt-5-mini ✓', '⬅️ Back'], 'the topic\'s model carries the ✓');
    const questionsBefore = claudeTopic.listMessages().filter(checkIsSwitchQuestion).length;
    const toast = await claudeTopic.tapAndAwaitAnswer(board.message, claudeTopic.getKeyboardData(board.message).flat()[0]);
    assert.match(toast, /openai\/gpt-5/, 'the pick is confirmed with the model');
    await getCharness().waitFor('a pick by hand to become the topic\'s own', replyTimeoutMs, () => readChoices(claudeToOpenCode.threadId)?.openCode?.model === chainOpenCodeModel);
    assert.equal(claudeTopic.listMessages().filter(checkIsSwitchQuestion).length, questionsBefore, 'no question');

    const promptsBefore = fakeOpenCode.prompts.length;
    ask(claudeToOpenCode.threadId, 'MODEL-1');
    await getCharness().waitFor('the next prompt to reach OpenCode', agentStartTimeoutMs, () => fakeOpenCode.prompts.length > promptsBefore);
    assert.equal(fakeOpenCode.prompts.at(-1)?.sessionId, session.id, 'the same session');
    assert.equal(fakeOpenCode.prompts.at(-1)?.model, chainOpenCodeModel, 'on the picked model');
    assert.equal(readAgent(claudeToOpenCode.threadId)?.opencodeSessionId, session.id);
  });

  it('`/accounts` on an OpenCode topic: an account of another provider (one model) switches the model at once — same session, no question; the account the topic runs on carries the ✓', async () => {
    const session = getOpenCodeSessionOf(claudeToOpenCode.folder);
    const picker = await claudeTopic.openAccounts((message) => claudeTopic.getKeyboardData(message).flat().some((data) => /^acct_oc_\d+_0$/.test(data)), 'the /accounts picker');
    assert.match(picker.text, /^👤 This topic runs on: OpenCode «openai» · openai\/gpt-5\n\nClaude Code\n\n/, 'the header says where the topic really runs');
    assert.match(picker.text, /\n\nOpenCode\n\n✓ openai — OpenAI · no sign-in needed · topics: 1\n\n• google — Google · no sign-in needed · topics: 1\n\n• anthropic — Anthropic · no sign-in needed · topics: 1\n\n/, 'the accounts in OpenCode\'s provider order, one block each, with the topics on each');
    const accountRows = claudeTopic.getKeyboardLabels(picker).flat().filter((label) => label.includes('OpenCode · '));
    assert.deepEqual(accountRows, ['✓ OpenCode · openai', 'OpenCode · google', 'OpenCode · anthropic']);
    assert.equal(claudeTopic.getKeyboardLabels(picker).flat().some((label) => label.startsWith('✓ Claude')), false, 'no Claude account carries the ✓ while OpenCode runs');

    const questionsBefore = claudeTopic.listMessages().filter(checkIsSwitchQuestion).length;
    const googleData = claudeTopic.getKeyboardData(picker).flat()[claudeTopic.getKeyboardLabels(picker).flat().indexOf('OpenCode · google')];
    const toast = await claudeTopic.tapAndAwaitAnswer(picker, googleData);
    assert.match(toast, /gemini-2\.5-pro/);
    assert.equal(claudeTopic.listMessages().filter(checkIsSwitchQuestion).length, questionsBefore, 'no question');

    const promptsBefore = fakeOpenCode.prompts.length;
    ask(claudeToOpenCode.threadId, 'MODEL-2');
    await getCharness().waitFor('the next prompt to reach OpenCode', agentStartTimeoutMs, () => fakeOpenCode.prompts.length > promptsBefore);
    assert.equal(fakeOpenCode.prompts.at(-1)?.sessionId, session.id, 'the same session');
    assert.equal(fakeOpenCode.prompts.at(-1)?.model, chainOpenCodeModelAlternative);
    await getCharness().waitFor('the picker to show where the topic runs now', replyTimeoutMs, () => picker.text.startsWith(`👤 This topic runs on: OpenCode «google» · ${chainOpenCodeModelAlternative}`));
  });

  it('a ChatGPT subscription\'s usage (seeded) shows on the /limits board and in /accounts; an API-key provider says so; the figures survive the screens', async () => {
    const inHours = (hours: number): string => new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString();
    await restartWithState((persisted) => {
      persisted.openCodeProviderUsage = {
        openai: {
          authKind: 'subscription',
          usage: {
            fetchedAt: new Date().toISOString(),
            source: 'api',
            buckets: [{ kind: 'session', percent: 12, resetsAt: inHours(3), scopeModel: null }, { kind: 'weekly_all', percent: 40, resetsAt: inHours(4 * 24), scopeModel: null }],
          },
        },
        google: { authKind: 'apiKey' },
      };
    });
    const board = await openLimitsBoard(fakeTelegram, claudeTopic, claudeToOpenCode.threadId);
    assert.equal(board.rowLabel('OpenCode · openai'), 'OpenCode · openai', 'the buttons carry no figure');
    assert.match(board.message.text, /\n\nopenai \(ChatGPT\) — ⏱ 5h 12% 🔄 in 3h · week 40% 🔄 in 4d\n\n/, 'the subscription\'s windows are in the message, one blank line from the other entries');
    assert.ok(!/\ngoogle /.test(board.message.text), 'an API-key provider has no usage to show');
    assert.equal(board.rowLabel('OpenCode · google'), '✓ OpenCode · google');

    const picker = await claudeTopic.openAccounts((message) => message.text.includes('\n\nOpenCode\n\n'), 'the /accounts picker');
    assert.match(picker.text, /\n\n• openai — OpenAI · no sign-in needed( · topics: \d+)?\n {4}⏱ 5h 12% 🔄 in 3h · week 40% 🔄 in 4d\n\n/, 'the subscription\'s windows hang under its block');
    assert.match(picker.text, /\n\n✓ google — Google · no sign-in needed · topics: \d+\n\n/, 'the account the topic runs on carries the ✓');
    const usage = readPersistedState(getLayout()).openCodeProviderUsage as Record<string, { usage?: { buckets: unknown[] } }> | undefined;
    assert.equal(usage?.openai?.usage?.buckets.length, 2, 'the poller left the seeded snapshot alone (auth.json lists no such provider)');
  });

  it('adds two named ChatGPT accounts through ➕ → OpenCode · OpenAI and routes the same topic session through each selected login', async () => {
    const threadId = claudeToOpenCode.threadId;
    const sessionId = getOpenCodeSessionOf(claudeToOpenCode.folder).id;
    const openAccounts = () => claudeTopic.openAccounts((message) => message.text.includes('This topic runs on'));
    const tapRow = (screen: Awaited<ReturnType<typeof openAccounts>>, label: string) => {
      const index = claudeTopic.getKeyboardLabels(screen).flat().indexOf(label);
      assert.ok(index >= 0, `the row «${label}» is on the screen`);
      return claudeTopic.tapAndAwaitAnswer(screen, claudeTopic.getKeyboardData(screen).flat()[index]);
    };
    const defaultAuth = path.join(getLayout().instanceHome, '.local', 'share', 'opencode', 'auth.json');
    const defaultAuthBefore = fs.existsSync(defaultAuth) ? fs.readFileSync(defaultAuth, 'utf8') : null;

    for (const [label, id] of [['Work ChatGPT', 'work-chatgpt'], ['Personal ChatGPT', 'personal-chatgpt']]) {
      const screen = await openAccounts();
      await claudeTopic.tapAndAwaitAnswer(screen, 'acct_addmenu');
      await claudeTopic.waitForMessageText('the ➕ service menu', screen, (text) => text.startsWith('➕ Add an account — which service?'));
      await tapRow(screen, 'OpenCode · OpenAI');
      await claudeTopic.waitForMessage('the name prompt', (message) => message.message_id > screen.message_id && message.text.startsWith('➕ Name for the new OpenAI account'));
      fakeTelegram.pushOperatorMessage(threadId, label);
      const menu = await claudeTopic.waitForMessage('the sign-in method menu', (message) => message.message_id > screen.message_id && message.text.startsWith(`🔐 «${label}» (OpenAI) — how to sign in?`));
      assert.deepEqual(claudeTopic.getKeyboardLabels(menu), [['🌐 ChatGPT in the browser'], ['📟 ChatGPT with a device code'], ['🔑 API key']]);
      await claudeTopic.tapAndAwaitAnswer(menu, 'connm_1');
      await claudeTopic.waitForMessage('the device sign-in', (message) => message.message_id > menu.message_id && message.text.includes(`To sign in «${label}» (OpenAI)`) && message.text.includes('TEST-1234'));
      await claudeTopic.waitForMessage('the named login confirmation', (message) => message.message_id > menu.message_id && message.text.startsWith(`✅ OpenCode account «${label}» signed in: OpenAI.`));
      const auth = path.join(getLayout().dataDir, 'opencode-profiles', id, 'opencode', 'auth.json');
      assert.equal(JSON.parse(fs.readFileSync(auth, 'utf8')).openai.access, id);
    }
    assert.equal(fs.existsSync(defaultAuth) ? fs.readFileSync(defaultAuth, 'utf8') : null, defaultAuthBefore);

    let screen = await openAccounts();
    assert.ok(screen.text.includes('\n\n• Work ChatGPT — OpenAI · ') && screen.text.includes('\n\n• Personal ChatGPT — OpenAI · '));
    assert.match(screen.text, /^👤 This topic runs on: OpenCode «google» · /, 'the earlier scenario left the topic on Google');
    for (const [label, id] of [['Work ChatGPT', 'work-chatgpt'], ['Personal ChatGPT', 'personal-chatgpt']]) {
      await tapRow(screen, `OpenCode · ${label} · openai`);
      if (id === 'work-chatgpt') {
        // From Google the login of another provider opens its own model page; from there on the topic runs OpenAI, and the next
        // login of the same provider takes the conversation at once, its model kept.
        await claudeTopic.waitForMessageText('the login\'s model page', screen, (text) => text === 'OpenCode · openai — pick the model for this topic:');
        await tapRow(screen, 'gpt-5');
      }
      await getCharness().waitFor('the check mark to follow the selected account', replyTimeoutMs, () => screen.text.includes(`✓ ${label}`));
      const probe = `ACCOUNT-${id}`;
      ask(threadId, probe);
      await getCharness().waitFor('the prompt to reach the original session', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(probe) && prompt.sessionId === sessionId && prompt.model === chainOpenCodeModel));
      const routes = readJsonLines<{ account: string; url: string; db: string }>(path.join(getLayout().fakeLogDir, profileRouteLog));
      assert.equal(routes.at(-1)?.account, id);
      assert.match(routes.at(-1)?.url ?? '', new RegExp(`/session/${sessionId}/prompt_async`));
      assert.equal(routes.at(-1)?.db, path.join(path.dirname(defaultAuth), 'opencode-custom.db'));
      const answer = `Reply through ${label}`;
      fakeOpenCode.emitAssistantText(sessionId, `msg_${id}`, answer);
      fakeOpenCode.emitSessionIdle(sessionId);
      await claudeTopic.waitForMessage('the selected session to answer', (message) => message.message_id > screen.message_id && message.text.includes(answer));
    }
    // `/limits` lists every login as its own row (D23), the ✓ on the one the topic runs on.
    const limitsBoard = await openLimitsBoard(fakeTelegram, claudeTopic, threadId);
    assert.equal(limitsBoard.rowLabel('OpenCode · openai'), 'OpenCode · openai');
    assert.equal(limitsBoard.rowLabel('OpenCode · Personal ChatGPT'), '✓ OpenCode · Personal ChatGPT · openai');
    assert.equal(limitsBoard.rowLabel('OpenCode · Work ChatGPT'), 'OpenCode · Work ChatGPT · openai');

    const processFile = path.join(getLayout().dataDir, 'opencode-profiles', 'personal-chatgpt', '.server');
    const readProfilePid = (): number => JSON.parse(fs.readFileSync(processFile, 'utf8')).pid;
    const profilePid = readProfilePid();
    await restartWithState(() => {});
    screen = await openAccounts();
    assert.ok(screen.text.includes('✓ Personal ChatGPT'), 'the selected account survived the restart');
    assert.equal(readProfilePid(), profilePid, 'the bot adopted the same profile server instead of starting another');
    assert.equal(readAgent(threadId)?.opencodeSessionId, sessionId);
    await tapRow(screen, 'OpenCode · openai');
    await getCharness().waitFor('the store login to get its check mark again', replyTimeoutMs, () => screen.text.includes('\n✓ openai — ') && !screen.text.includes('✓ Personal ChatGPT'));
  });

  it('an idle Claude account frozen at 100 % — stale, its resets already passed, no token to re-read it — shows a bare 0 % with the stale mark on /limits and /accounts, never «100% 🔄 in 1m»', async () => {
    const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();
    const frozenUsage = {
      fetchedAt: hoursAgo(6),
      source: 'api' as const,
      isStale: true,
      error: 'token expired',
      buckets: [
        { kind: 'session' as const, percent: 100, resetsAt: hoursAgo(1), scopeModel: null },
        { kind: 'weekly_all' as const, percent: 100, resetsAt: hoursAgo(1), scopeModel: null },
        { kind: 'weekly_scoped' as const, percent: 100, resetsAt: hoursAgo(1), scopeModel: 'Fable' },
      ],
    };
    await restartWithState((persisted) => {
      const takeoverRecord = persisted.claudeProfiles?.[takeoverAccount];
      assert.ok(takeoverRecord, `the ${takeoverAccount} account is recorded by the earlier steps`);
      persisted.claudeProfiles = { ...persisted.claudeProfiles, [takeoverAccount]: { ...takeoverRecord, loggedIn: true, usage: frozenUsage } };
    });
    // A window that reset an hour ago is over: a bare 0 %, no countdown — nothing says when its next period ends.
    const frozenLine = /⏱ 5h 0% · week 0% · Fable 0% \(stale\)/;

    const board = await openLimitsBoard(fakeTelegram, claudeTopic, claudeToOpenCode.threadId);
    assert.match(board.message.text, new RegExp(`\\n${takeoverAccount} — ${frozenLine.source}\\n`), 'the account\'s windows are read against the clock, the stale mark stays');
    assert.ok(!/100%|in 1m/.test(board.message.text), 'no used-up window and no «in 1m» on the board');

    const picker = await claudeTopic.openAccounts((message) => frozenLine.test(message.text), 'the /accounts picker with the frozen account\'s usage');
    assert.ok(!/100%|in 1m/.test(picker.text), '/accounts says the same');

    // The screens derive it: the poller had no token to re-read the account with, so the stored reading is untouched.
    const stored = readPersistedState(getLayout()).claudeProfiles?.[takeoverAccount]?.usage;
    assert.equal(stored?.isStale, true);
    assert.deepEqual(stored?.buckets.map((bucket) => bucket.percent), [100, 100, 100]);
  });

  it('the General board: a Claude row sets the instance default and the ✓ follows; an OpenCode row picks the model for all topics, a topic waiting for a limit goes on with it at once, and «Not set» takes the pick back', async () => {
    // C follows General on OpenCode; its model hits a limit and the list offers nothing else, so it waits.
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'google', modelId: 'gemini-2.5-pro' }];
      delete persisted.openCodeModelLimits;
    });
    const threadId = openCodeToOpenCode.threadId;
    const sessionId = getOpenCodeSessionOf(openCodeToOpenCode.folder).id;
    const sessionPrompts = () => fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === sessionId);
    ask(threadId, 'WAIT-GENERAL');
    await getCharness().waitFor('the prompt to reach OpenCode', agentStartTimeoutMs, () => sessionPrompts().some((prompt) => prompt.text.includes('WAIT-GENERAL')));
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitUsageLimit(sessionId, resetsAtIso);
    fakeOpenCode.emitSessionIdle(sessionId);
    await getCharness().waitFor('the usage-limit wait', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[getTopicKey(threadId)]?.kind === 'usageLimit');
    assert.equal(readChoices(threadId)?.openCode, undefined, 'the bot\'s own limit moves chose nothing for it');

    const board = await openLimitsBoard(fakeTelegram, general, generalTopicThreadId);
    assert.match(board.message.text, /Defaults for all topics: 🔁 Auto switch: ON · ⏳ Wait for reset: ON — \/limits_autoswitch\n\nAccounts for all topics, Claude and OpenCode separately:$/);
    assert.match(board.rowLabel(`Claude · ${exhaustedAccountName}`), /^✓ Claude · Main/, 'the default account carries the ✓ in General');
    assert.equal(readPersistedState(getLayout()).claudeProfileDefault, undefined, 'no default of its own yet');

    const setToast = await general.tapAndAwaitAnswer(board.message, board.rowData(`Claude · ${takeoverAccount}`));
    assert.match(setToast, new RegExp(`Claude account for all topics: ${takeoverAccount}`));
    await getCharness().waitFor('the default account in state.json', replyTimeoutMs, () => readPersistedState(getLayout()).claudeProfileDefault === takeoverAccount);
    await getCharness().waitFor('the ✓ to follow the tap', replyTimeoutMs, () => general.getKeyboardLabels(board.message).flat().some((label) => label.startsWith(`✓ Claude · ${takeoverAccount}`)));
    assert.ok(!general.getKeyboardLabels(board.message).flat().some((label) => label.startsWith(`✓ Claude · ${exhaustedAccountName}`)), 'the old default lost its ✓');
    // Put the Claude default back so the flow ends where it started.
    await general.tapAndAwaitAnswer(board.message, board.rowData(`Claude · ${exhaustedAccountName}`));
    await getCharness().waitFor('the default account back to the built-in one in state.json (stored as no value)', replyTimeoutMs, () => readPersistedState(getLayout()).claudeProfileDefault === undefined);
    // A row's button carries the drawing it sits in: the next tap waits for the board drawn anew.
    await getCharness().waitFor('the ✓ back on the built-in account', replyTimeoutMs, () => general.getKeyboardLabels(board.message).flat().some((label) => label.startsWith(`✓ Claude · ${exhaustedAccountName}`)));

    // An OpenCode row in General: the account's models, picked for all topics.
    const promptsBefore = sessionPrompts().length;
    const openModelPage = async (): Promise<void> => {
      await general.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · openai'));
      await general.waitForMessageText('the model page for all topics', board.message, (text) => text === 'OpenCode · openai — pick the model for all topics:');
    };
    const tapButton = (label: string): Promise<string> => general.tapAndAwaitAnswer(board.message, general.getButtonData(board.message, label));
    await openModelPage();
    assert.ok(!general.getKeyboardLabels(board.message).flat().includes(enDict['limits.notSetButton']), 'nothing to take back yet');
    await tapButton('gpt-5');
    await getCharness().waitFor('General\'s OpenCode choice in state.json', replyTimeoutMs, () => readPersistedState(getLayout()).topicDefaults?.openCode?.model === chainOpenCodeModel);
    await getCharness().waitFor('the waiting topic to go on', agentStartTimeoutMs, () => sessionPrompts().length > promptsBefore);
    assert.equal(sessionPrompts().at(-1)?.model, chainOpenCodeModel, 'in the same conversation, on General\'s model');
    await getCharness().waitFor('the wait dropped', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[getTopicKey(threadId)] === undefined);
    fakeOpenCode.emitSessionIdle(sessionId);
    await getCharness().waitFor('the board drawn again with the ✓', replyTimeoutMs, () => general.getKeyboardLabels(board.message).flat().includes('✓ OpenCode · openai'));

    await openModelPage();
    await tapButton(enDict['limits.notSetButton']);
    await getCharness().waitFor('the choice taken back', replyTimeoutMs, () => readPersistedState(getLayout()).topicDefaults?.openCode === undefined);
  });

  it('an AUTOMATIC limit switch to the other backend keeps a set-aside question open — message, buttons, pin, record — and a late tap reaches the OpenCode conversation AFTER the context bridge', async () => {
    // The accounts the earlier steps left limited are usable again, and the chain's one rung is the OpenCode model.
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
    });
    await keptQuestionTopic.sendAndAwaitReply(`/bind ${keptQuestionSwitch.folder}`, `Bound to \`${keptQuestionSwitch.folder}\``);
    await keptQuestionTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await keptQuestionTopic.sendAndAwaitReply('/claude', 'ready in');

    // A question nobody answers: set aside when the instance's (shortened) wait ends. The agent goes on, the question stays open.
    fakeTelegram.pushOperatorMessage(keptQuestionSwitch.threadId, 'KEEP-1 [fake:ask] ask me something');
    const question = await keptQuestionTopic.waitForMessage('the question', (message) => message.text.includes(fakeAskQuestion.question) && keptQuestionTopic.getKeyboardData(message).flat().some((data) => data.startsWith('qa_')));
    await keptQuestionTopic.waitForMessageText('the set-aside note under the question', question, (text) => text.endsWith(`\n\n${enDict['agent.question_set_aside_note']}`));
    const topicKey = getTopicKey(keptQuestionSwitch.threadId);
    await getCharness().waitFor('the question to be saved as a set-aside record', replyTimeoutMs, () => readPersistedState(getLayout()).setAsideQuestions?.[topicKey]?.length === 1);
    const [record] = readPersistedState(getLayout()).setAsideQuestions?.[topicKey] ?? [];
    assert.ok(record, 'the record is saved');
    assert.ok(fakeTelegram.listPinnedMessageIds().includes(question.message_id), 'precondition: the question is pinned');

    // The agent then hits a usage limit: the chain moves the topic to OpenCode by itself.
    fakeTelegram.pushOperatorMessage(keptQuestionSwitch.threadId, `LIM-K [fake:usage-limit-once] [limit-resets:${resetsAtIso}] please carry on`);
    const notice = await keptQuestionTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.ok(notice.text.includes(`this topic continues on OpenCode ${chainOpenCodeModel}`), notice.text);
    await getCharness().waitFor('the switch to reach state.json', replyTimeoutMs, () => readAgent(keptQuestionSwitch.threadId)?.name === openCodeAdapterName);
    const keptFolderPath = path.join(getLayout().workRoot, keptQuestionSwitch.folder);
    await getCharness().waitFor('the bridge to reach the OpenCode session', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.directory === keptFolderPath));
    const session = getOpenCodeSessionOf(keptQuestionSwitch.folder);

    // Load-bearing (decision 12): an AUTOMATIC move ends no conversation, so the question stays open exactly as it was.
    assert.deepEqual(readPersistedState(getLayout()).setAsideQuestions?.[topicKey], [record], 'the record survived the switch');
    const kept = fakeTelegram.getMessage(question.message_id);
    assert.ok(kept && !kept.isDeleted && kept.text.endsWith(`\n\n${enDict['agent.question_set_aside_note']}`), 'the message still carries the set-aside note, not «not answered»');
    assert.deepEqual(keptQuestionTopic.getKeyboardData(kept), [[`qs_${record.id}_0`], [`qs_${record.id}_1`]], 'and its buttons');
    assert.ok(fakeTelegram.listPinnedMessageIds().includes(question.message_id), 'and its pin');

    // A tap, long after: the answer goes to the conversation that runs NOW — OpenCode — and after the bridge that told it the context.
    assert.equal(await keptQuestionTopic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
    const lateAnswerHeader = '[Late answer to your question asked ';
    await getCharness().waitFor('the late answer to reach the OpenCode session', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.sessionId === session.id && prompt.text.startsWith(lateAnswerHeader)));
    const sessionPrompts = fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === session.id);
    const bridgeIndex = sessionPrompts.findIndex((prompt) => prompt.text.includes('[Backend switch]'));
    const lateIndex = sessionPrompts.findIndex((prompt) => prompt.text.startsWith(lateAnswerHeader));
    assert.ok(bridgeIndex !== -1 && lateIndex > bridgeIndex, `the late answer (prompt ${lateIndex}) comes after the bridge (prompt ${bridgeIndex})`);
    assert.ok(sessionPrompts[lateIndex].text.includes(`Question: ${fakeAskQuestion.question}\nAnswer: ${fakeAskQuestion.shortOptionLabel}\n`), sessionPrompts[lateIndex].text);
    assert.equal(sessionPrompts[lateIndex].model, chainOpenCodeModel, 'on the rung\'s model');

    await keptQuestionTopic.waitForMessageText('the answer under the question', question, (text) => text.endsWith(`\n\n${enDict['agent.question_answered_note'].replace('{answer}', fakeAskQuestion.shortOptionLabel)}`));
    await getCharness().waitFor('the pin to be released', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(question.message_id));
    await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => (readPersistedState(getLayout()).setAsideQuestions?.[topicKey] ?? []).length === 0);
  });

  it('a message sent while an AUTOMATIC limit switch moves the topic to OpenCode is not delivered: never written into either agent, no «start an agent» hint — its request is closed and the topic says it did not reach the agent (review 25 #1)', async () => {
    // The accounts the earlier steps left limited are usable again, and the chain's one rung is the OpenCode model.
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
    });
    await movingTopic.sendAndAwaitReply(`/bind ${messageDuringMove.folder}`, `Bound to \`${messageDuringMove.folder}\``);
    await movingTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await movingTopic.sendAndAwaitReply('/claude', 'ready in');
    const movingFolderPath = path.join(getLayout().workRoot, messageDuringMove.folder);
    const droppedLine = enDict['agent.queued_prompt_dropped_by_command'];
    const noAgentHint = 'to start the dialog';
    assert.ok(enDict['thread.no_agent_with_binding'].includes(noAgentHint), 'the hint this step must never see');

    // The switch notice is the move's paced send between the old backend's stop and the new one's start: held, the move waits there,
    // with the topic already on OpenCode and no session up — the gap a message used to meet as «Run /claude or /opencode».
    let releaseNotice = (): void => {};
    fakeTelegram.holdNextResponse('sendMessage', new Promise<void>((resolve) => { releaseNotice = resolve; }), (payload) => payload.message_thread_id === messageDuringMove.threadId && String(payload.text).startsWith('🔁'));
    try {
      fakeTelegram.pushOperatorMessage(messageDuringMove.threadId, `LIM-M [fake:usage-limit-once] [limit-resets:${resetsAtIso}] please carry on`);
      await movingTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
      // The switch is saved to `state.json` by a background write that races the notice (one slow fsync on a loaded box puts it
      // after): waited for, with the notice still held, so the move cannot go on meanwhile.
      await getCharness().waitFor('precondition: the topic runs OpenCode in state.json, the move is waiting on its notice', replyTimeoutMs, () =>
        readAgent(messageDuringMove.threadId)?.name === openCodeAdapterName);
      assert.ok(!fakeOpenCode.prompts.some((prompt) => prompt.directory === movingFolderPath), 'precondition: the bridge is not sent yet');
      const requestsBefore = readRequestCloseReasons();
      fakeTelegram.pushOperatorMessage(messageDuringMove.threadId, 'MOV-1 a message sent while the topic moves');
      // Load-bearing: before, the message met the no-agent hint and opened no request at all; one that reached either agent stays open.
      await getCharness().waitFor('the message\'s request to be closed while the move still waits', replyTimeoutMs, () =>
        [...readRequestCloseReasons()].some(([id, reason]) => !requestsBefore.has(id) && reason === 'cancelled'));
    } finally {
      releaseNotice();
    }
    await getCharness().waitFor('the bridge to reach the OpenCode session', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.directory === movingFolderPath));
    await movingTopic.waitForMessage('the line that the message did not reach the agent', (message) => message.text === droppedLine);
    const session = getOpenCodeSessionOf(messageDuringMove.folder);
    const sessionPrompts = fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === session.id);
    assert.ok(sessionPrompts[0]?.text.includes('[Backend switch]'), 'the new agent\'s first prompt is the bridge');
    assert.ok(!sessionPrompts.some((prompt) => prompt.text.includes('MOV-1')), 'not written into the new agent');
    assert.ok(!readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).some((prompt) => prompt.text.includes('MOV-1')), 'nor into the agent being left');
    assert.ok(!movingTopic.listMessages().some((message) => message.text.includes(noAgentHint)), 'the topic never says to start an agent the move is starting');
    assert.equal(movingTopic.listMessages().filter((message) => message.text === droppedLine).length, 1, 'told once');
  });

  it('a scheduled run that comes due while an AUTOMATIC limit switch moves the topic to OpenCode waits for the move: the new agent\'s first prompt is the context bridge, the run comes after it (review 26 #5)', async () => {
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
    });
    await fireTopic.sendAndAwaitReply(`/bind ${fireDuringMove.folder}`, `Bound to \`${fireDuringMove.folder}\``);
    await fireTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await fireTopic.sendAndAwaitReply('/claude', 'ready in');
    const fireFolderPath = path.join(getLayout().workRoot, fireDuringMove.folder);
    // The run's own prompt (`fakeScheduleOnceToken`): the bridge quotes the message that armed it, which names the label too.
    const runPromptText = 'FIRE-G [fake:answer] scheduled';
    const checkIsRunPrompt = (text: string): boolean => text.includes(runPromptText) && !text.includes('[Backend switch]');
    const readToolCalls = (): FakeClaudeToolCall[] => readJsonLines<FakeClaudeToolCall>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.toolCalls));

    // The agent arms a one-shot run; it comes due while the move below waits on its notice.
    fakeTelegram.pushOperatorMessage(fireDuringMove.threadId, `FIR-1 [fake:answer] ${fakeScheduleOnceToken(scheduledRunDelaySeconds, 'FIRE-G')} arm a run`);
    await getCharness().waitFor('the agent to arm its run', agentStartTimeoutMs, () => readToolCalls().some((call) => call.issueKey === 'FIR-1' && call.tool === 'schedule_create'));
    const armed = readToolCalls().find((call) => call.issueKey === 'FIR-1' && call.tool === 'schedule_create');
    assert.ok(armed && !armed.outcome.startsWith('error'), `the run is armed: ${armed?.outcome}`);
    const fireAtMs = Date.parse(String(armed.args.onceAt));
    // The switch notice is held until the run's post has surely started: in production these are the seconds of a paced send.
    const runPostStarted = new Promise<void>((resolve) => { setTimeout(resolve, Math.max(fireAtMs + firePostStartMarginMs - Date.now(), 0)); });
    fakeTelegram.holdNextResponse('sendMessage', runPostStarted, (payload) => payload.message_thread_id === fireDuringMove.threadId && String(payload.text).startsWith('🔁'));
    fakeTelegram.pushOperatorMessage(fireDuringMove.threadId, `LIM-G [fake:usage-limit-once] [limit-resets:${resetsAtIso}] please carry on`);
    await fireTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.ok(Date.now() < fireAtMs, 'precondition: the move waits on its notice when the run comes due');
    assert.ok(!fakeOpenCode.prompts.some((prompt) => prompt.directory === fireFolderPath), 'precondition: nothing reached OpenCode yet');

    await getCharness().waitFor('the bridge to reach the OpenCode session', agentStartTimeoutMs + scheduledRunDelaySeconds * 1000, () =>
      fakeOpenCode.prompts.some((prompt) => prompt.directory === fireFolderPath && prompt.text.includes('[Backend switch]')));
    const session = getOpenCodeSessionOf(fireDuringMove.folder);
    // The new agent works on the bridge's turn, and a post waits for a busy turn: the turn answers and ends here, as a real agent's does
    // (an idle with no turn behind it reads as a wedged prompt, and the bridge is sent again).
    fakeOpenCode.emitSessionBusy(session.id);
    fakeOpenCode.emitAssistantText(session.id, 'msg_bridge_reply', 'Taking the conversation over.');
    fakeOpenCode.emitSessionIdle(session.id);
    await getCharness().waitFor('the run to reach the OpenCode session', agentStartTimeoutMs, () =>
      fakeOpenCode.prompts.some((prompt) => prompt.directory === fireFolderPath && checkIsRunPrompt(prompt.text)));
    const sessionPrompts = fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === session.id);
    assert.ok(sessionPrompts[0]?.text.includes('[Backend switch]'), `the new agent's first prompt is the bridge, not the run: ${sessionPrompts[0]?.text.slice(0, 120)}`);
    const runIndex = sessionPrompts.findIndex((prompt) => checkIsRunPrompt(prompt.text));
    assert.ok(runIndex > 0, 'the run comes after the bridge');
    assert.equal(fakeOpenCode.prompts.filter((prompt) => prompt.directory === fireFolderPath && prompt.text.includes('[Backend switch]')).length, 1, 'one bridge');
  });

  /** Hit the limit in a Claude topic and wait until the bot is starting the account of its list, which takes `slowStartMs`. */
  async function hitLimitWithSlowTakeover(threadId: number, label: string): Promise<void> {
    const sessionId = getLaunchSessionId(getSessionLaunches(getLayout()).at(-1)?.argv ?? []) ?? '';
    const launchesBefore = getSessionLaunches(getLayout()).length;
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeSlowStartOnceFileName), slowStartMs.toString());
    fakeTelegram.pushOperatorMessage(threadId, `${label} [fake:usage-limit-once] [limit-resets:${resetsAtIso}] please carry on`);
    await waitForSessionRespawn(getCharness(), getLayout(), 'the bot to move the topic to the second account', getAccountConfigDir(getLayout(), takeoverAccount), sessionId, launchesBefore);
  }

  /** The bridge reached the topic's OpenCode session; end its turn, send a message of the operator's, and resolve every prompt the folder got. */
  async function listPromptsAfterBridge(topic: { threadId: number; folder: string }, label: string): Promise<string[]> {
    const listPrompts = () => fakeOpenCode.prompts.filter((prompt) => prompt.directory === path.join(getLayout().workRoot, topic.folder));
    await getCharness().waitFor('the bridge to reach the OpenCode session', agentStartTimeoutMs, () => listPrompts().some((prompt) => prompt.text.includes('[Backend switch]')));
    // Whatever the bot's own move still had to send would come within its account's start.
    await new Promise((resolve) => setTimeout(resolve, slowStartMs));
    const session = getOpenCodeSessionOf(topic.folder);
    fakeOpenCode.emitSessionBusy(session.id);
    fakeOpenCode.emitAssistantText(session.id, `msg_${topic.threadId}`, 'Taking the conversation over.');
    fakeOpenCode.emitSessionIdle(session.id);
    ask(topic.threadId, label);
    await getCharness().waitFor('the operator\'s next message', agentStartTimeoutMs, () => listPrompts().some((prompt) => prompt.text.includes(label) && !prompt.text.includes('[Backend switch]')));
    return listPrompts().map((prompt) => prompt.text);
  }

  it('an OpenCode row of /limits tapped while the Claude account the bot moved to is still starting: the work goes on once, in OpenCode, with the bridge, and the one notice names OpenCode', async () => {
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: null }];
    });
    await rowTopic.sendAndAwaitReply(`/bind ${rowDuringMove.folder}`, `Bound to \`${rowDuringMove.folder}\``);
    await rowTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await rowTopic.sendAndAwaitReply('/claude', 'ready in');
    const board = await openLimitsBoard(fakeTelegram, rowTopic, rowDuringMove.threadId);
    await rowTopic.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · openai'));
    await rowTopic.waitForMessageText('the openai model page', board.message, (text) => text === 'OpenCode · openai — pick the model for this topic:');
    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    await hitLimitWithSlowTakeover(rowDuringMove.threadId, 'LIM-ROW');
    await rowTopic.tapAndAwaitAnswer(board.message, rowTopic.getButtonData(board.message, 'gpt-5'));

    const prompts = await listPromptsAfterBridge(rowDuringMove, 'ROW-1');
    assert.equal(prompts.length, 2, `the bridge, then the operator's message: ${prompts.map((text) => text.slice(0, 80)).join(' | ')}`);
    assert.match(prompts[0], /\[Backend switch\] You \(OpenCode · openai\/gpt-5\) are taking this conversation over from Claude · default[^,]*, which hit a usage limit \(it resets at /);
    assert.equal(listContinuePrompts(getLayout()).length, continuePromptsBefore, 'the account the bot chose is told nothing');
    assert.deepEqual(listSwitchNotices(rowTopic).map((message) => message.text), [
      `🔁 Account «${exhaustedAccountName}» hit its usage limit — this topic continues on OpenCode ${chainOpenCodeModel}. The limit resets ${resetClock}. Switch: /limits`,
    ]);
    assert.equal(readAgent(rowDuringMove.threadId)?.name, openCodeAdapterName);
  });

  it('/opencode confirmed while the Claude account the bot moved to is still starting: the work goes on once, in OpenCode, and no notice says that it continues on that account', async () => {
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
    });
    await commandTopic.sendAndAwaitReply(`/bind ${commandDuringMove.folder}`, `Bound to \`${commandDuringMove.folder}\``);
    await commandTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await commandTopic.sendAndAwaitReply('/claude', 'ready in');
    ask(commandDuringMove.threadId, 'CMD-0');
    await getCharness().waitFor('a turn to hand over', agentStartTimeoutMs, () => readJsonLines<FakeClaudeTurn>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.turns)).some((turn) => turn.issueKey === 'CMD-0'));
    const afterMessageId = getLatestMessageId(commandTopic);
    fakeTelegram.pushOperatorMessage(commandDuringMove.threadId, '/opencode');
    const question = await waitForSwitchQuestion(commandTopic, afterMessageId);
    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    await hitLimitWithSlowTakeover(commandDuringMove.threadId, 'LIM-CMD');
    await commandTopic.tapAndAwaitAnswer(question, continueCallback);

    const prompts = await listPromptsAfterBridge(commandDuringMove, 'CMD-1');
    assert.equal(prompts.length, 2, `the bridge, then the operator's message: ${prompts.map((text) => text.slice(0, 80)).join(' | ')}`);
    assert.ok(prompts[0].includes('[Backend switch]'));
    assert.equal(listContinuePrompts(getLayout()).length, continuePromptsBefore, 'the account the bot chose is told nothing');
    assert.deepEqual(listSwitchNotices(commandTopic).filter((message) => message.text.includes('continues on')).map((message) => message.text), [], 'the question\'s own message says where the topic went');
    assert.equal(readAgent(commandDuringMove.threadId)?.name, openCodeAdapterName);
  });

  it('/claude sent while a limit takes the topic to OpenCode: the Claude conversation is back and goes on with the interrupted work once, and nothing meant for OpenCode is sent anywhere', async () => {
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
    });
    await backTopic.sendAndAwaitReply(`/bind ${backDuringMove.folder}`, `Bound to \`${backDuringMove.folder}\``);
    await backTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await backTopic.sendAndAwaitReply('/claude', 'ready in');
    const sessionId = getLaunchSessionId(getSessionLaunches(getLayout()).at(-1)?.argv ?? []);
    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    const bridgesBefore = listBridgePrompts(getLayout()).length;
    // Held, the move waits on its notice with the topic on OpenCode and its bridge not sent.
    let releaseNotice = (): void => {};
    fakeTelegram.holdNextResponse('sendMessage', new Promise<void>((resolve) => { releaseNotice = resolve; }), (payload) => payload.message_thread_id === backDuringMove.threadId && String(payload.text).startsWith('🔁'));
    const launchesBefore = getSessionLaunches(getLayout()).length;
    try {
      fakeTelegram.pushOperatorMessage(backDuringMove.threadId, `LIM-BACK [fake:usage-limit-once] [limit-resets:${resetsAtIso}] please carry on`);
      await backTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
      fakeTelegram.pushOperatorMessage(backDuringMove.threadId, '/claude');
      await getCharness().waitFor('the Claude conversation to be back', agentStartTimeoutMs, () =>
        getSessionLaunches(getLayout()).slice(launchesBefore).some((launch) => getLaunchSessionId(launch.argv) === sessionId));
    } finally {
      releaseNotice();
    }
    await getCharness().waitFor('the interrupted work to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > continuePromptsBefore);
    ask(backDuringMove.threadId, 'BACK-1');
    await getCharness().waitFor('the operator\'s next turn', agentStartTimeoutMs, () => readJsonLines<FakeClaudeTurn>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.turns)).some((turn) => turn.issueKey === 'BACK-1'));
    assert.equal(listContinuePrompts(getLayout()).length, continuePromptsBefore + 1, 'told to go on once');
    assert.equal(listBridgePrompts(getLayout()).length, bridgesBefore, 'the bridge written for OpenCode does not reach Claude');
    assert.ok(!fakeOpenCode.prompts.some((prompt) => prompt.directory === path.join(getLayout().workRoot, backDuringMove.folder)), 'nor OpenCode');
    assert.equal(readAgent(backDuringMove.threadId)?.name, claudeJsonStreamAdapterName);
  });

  it('a message the agent already read is not told at a switch: it is in the conversation the bridge hands over (review 26 #1)', async () => {
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
    });
    await readTopic.sendAndAwaitReply(`/bind ${readBeforeEnding.folder}`, `Bound to \`${readBeforeEnding.folder}\``);
    await readTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await readTopic.sendAndAwaitReply('/claude', 'ready in');
    const droppedLine = enDict['agent.queued_prompt_dropped_by_command'];
    const readTurns = (): FakeClaudeTurn[] => readJsonLines<FakeClaudeTurn>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.turns));
    fakeTelegram.pushOperatorMessage(readBeforeEnding.threadId, 'RD-1 [fake:hang-once] a message the agent works on');
    await getCharness().waitFor('the agent to read it', agentStartTimeoutMs, () => readTurns().some((turn) => turn.issueKey === 'RD-1'));
    const readRequestId = readTurns().find((turn) => turn.issueKey === 'RD-1')?.requestId ?? '';
    assert.match(readRequestId, /^req_/);
    const afterMessageId = getLatestMessageId(readTopic);
    // At once — within the 10-second poll that would mark it as read on its own: what the live process says decides.
    fakeTelegram.pushOperatorMessage(readBeforeEnding.threadId, '/opencode');
    const question = await waitForSwitchQuestion(readTopic, afterMessageId);
    await readTopic.tapAndAwaitAnswer(question, continueCallback);
    const readFolderPath = path.join(getLayout().workRoot, readBeforeEnding.folder);
    await getCharness().waitFor('the bridge to reach the OpenCode session', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.directory === readFolderPath && prompt.text.includes('[Backend switch]')));
    await getCharness().waitFor('the request to close at the switch', replyTimeoutMs, () => readRequestCloseReasons().get(readRequestId) === 'cancelled');
    // A later marker before the negative: the new agent's reply to the bridge goes through the topic's send queue after any line the
    // switch's close would have posted (review 27 nit 8).
    const session = getOpenCodeSessionOf(readBeforeEnding.folder);
    const bridgeReply = 'RD-1 taken over: the work goes on here.';
    fakeOpenCode.emitSessionBusy(session.id);
    fakeOpenCode.emitAssistantText(session.id, 'msg_rd1_bridge_reply', bridgeReply);
    fakeOpenCode.emitSessionIdle(session.id);
    await readTopic.waitForMessage('the new agent\'s reply to the bridge', (message) => message.text.includes(bridgeReply));
    // Load-bearing: before, the switch read only the mark the poll writes, and told this person their message did not reach the agent.
    assert.equal(readTopic.listMessages().filter((message) => message.text === droppedLine).length, 0, 'the person whose message the agent read is told nothing');
  });

  it('a message the agent never read — queued behind a turn that works — is told at /quit, once, and only that one (review 26 #2)', async () => {
    await unreadTopic.sendAndAwaitReply(`/bind ${unreadBeforeQuit.folder}`, `Bound to \`${unreadBeforeQuit.folder}\``);
    await unreadTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await unreadTopic.sendAndAwaitReply('/claude', 'ready in');
    const droppedLine = enDict['agent.queued_prompt_dropped_by_command'];
    const countDropped = (): number => unreadTopic.listMessages().filter((message) => message.text === droppedLine).length;
    const readTurns = (): FakeClaudeTurn[] => readJsonLines<FakeClaudeTurn>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.turns));
    fakeTelegram.pushOperatorMessage(unreadBeforeQuit.threadId, 'UQ-1 [fake:hang-once] a turn that keeps working');
    await getCharness().waitFor('the agent to work on it', agentStartTimeoutMs, () => readTurns().some((turn) => turn.issueKey === 'UQ-1'));
    const requestsBefore = readRequestCloseReasons();
    // The CLI reads a message written mid-turn only at its own turn: this one stays unread.
    fakeTelegram.pushOperatorMessage(unreadBeforeQuit.threadId, 'UQ-2 [fake:answer] a message queued behind it');
    await getCharness().waitFor('its request to open', replyTimeoutMs, () => [...readRequestCloseReasons()].some(([id, reason]) => !requestsBefore.has(id) && reason === null));
    const unreadRequestId = [...readRequestCloseReasons()].find(([id, reason]) => !requestsBefore.has(id) && reason === null)?.[0] ?? '';
    await unreadTopic.sendAndAwaitReply('/quit', enDict['agent.stopped'].replace('{label}', 'Claude Code (stream)'));
    // Load-bearing: before, /quit closed every request in silence, the unread one included.
    await getCharness().waitFor('the operator to be told the queued message did not reach the agent', replyTimeoutMs, () => countDropped() > 0);
    // «Only that one»: a second line — for the turn the agent did read — would be out after /quit's reply and one pacer interval (review 27
    // nit 8).
    await new Promise((resolve) => setTimeout(resolve, pacerSettleMs));
    assert.equal(countDropped(), 1, 'told once, for the message the agent never read');
    assert.equal(readRequestCloseReasons().get(unreadRequestId), 'cancelled');
    assert.ok(!readTurns().some((turn) => turn.issueKey === 'UQ-2'), 'the agent never read it');
  });

  /** The fallback list's screen in topic A; resolves it. */
  async function openFallbackList(): Promise<FakeTelegramMessage> {
    return claudeTopic.sendAndAwaitReply('/limits_autoswitch', 'Runs on:');
  }

  /** The labels of the list's rung buttons (`1. …`), on the screen's current drawing. */
  function listRungLabels(screen: FakeTelegramMessage): string[] {
    return claudeTopic.getKeyboardLabels(screen).flat().filter((label) => /^(✓ )?\d+\. /.test(label));
  }

  it('/limits_autoswitch ➕ Add lists the accounts: a named login → its model → the rung in state.json carries the login and its row reads the login\'s name (S6 review, Warning 4)', async () => {
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
    });
    const screen = await openFallbackList();
    await claudeTopic.tapAndAwaitAnswer(screen, 'fbk_add');
    await claudeTopic.waitForMessageText('the account step', screen, (text) => text === enDict['fallback.pickAccount']);
    const accountLabels = claudeTopic.getKeyboardLabels(screen).flat();
    for (const label of ['OpenCode · openai', 'OpenCode · Work ChatGPT · openai', 'OpenCode · Personal ChatGPT · openai']) assert.ok(accountLabels.includes(label), `«${label}» in ${accountLabels.join(' | ')}`);
    await claudeTopic.tapAndAwaitAnswer(screen, claudeTopic.getButtonData(screen, 'OpenCode · Work ChatGPT · openai'));
    await claudeTopic.waitForMessageText('the login\'s model page', screen, (text) => text.includes('OpenCode · Work ChatGPT · openai'));
    const toast = await claudeTopic.tapAndAwaitAnswer(screen, claudeTopic.getButtonData(screen, 'gpt-5'));
    assert.equal(toast, '✅ Added: OpenCode · Work ChatGPT · openai/gpt-5');

    await getCharness().waitFor('the rung in state.json', replyTimeoutMs, () => (readPersistedState(getLayout()).fallbackChain ?? []).length === 2);
    assert.deepEqual(readPersistedState(getLayout()).fallbackChain, [
      { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' },
      { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'work-chatgpt' },
    ], 'the rung carries the login; the store rung beside it does not');
    await getCharness().waitFor('the list drawn again', replyTimeoutMs, () => listRungLabels(screen).length === 2);
    assert.match(listRungLabels(screen)[1], /^2\. OpenCode · Work ChatGPT · openai\/gpt-5/, 'its row reads the login\'s name');
  });

  it('a usage limit on a named login marks that login\'s model only, and auto switch moves the SAME conversation onto the next rung — another login of the provider', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [
        { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'personal-chatgpt' },
        { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'work-chatgpt' },
      ];
      delete persisted.openCodeModelLimits;
    });
    const threadId = claudeToOpenCode.threadId;
    const sessionId = getOpenCodeSessionOf(claudeToOpenCode.folder).id;
    const picker = await claudeTopic.openAccounts((message) => claudeTopic.getKeyboardData(message).flat().includes('acct_addmenu'), 'the /accounts picker');
    await claudeTopic.tapAndAwaitAnswer(picker, claudeTopic.getButtonData(picker, 'OpenCode · Personal ChatGPT · openai'));
    await getCharness().waitFor('the topic on Personal ChatGPT', replyTimeoutMs, () => readAgent(threadId)?.openCodeProfileId === 'personal-chatgpt');

    ask(threadId, 'LIM-NAMED');
    await getCharness().waitFor('the prompt through Personal ChatGPT', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes('LIM-NAMED')));
    const routes = () => readJsonLines<{ account: string; url: string }>(path.join(getLayout().fakeLogDir, profileRouteLog));
    assert.equal(routes().at(-1)?.account, 'personal-chatgpt');
    const routesBefore = routes().length;
    const noticesBefore = listSwitchNotices(claudeTopic).length;
    fakeOpenCode.emitUsageLimit(sessionId, resetsAtIso);

    await claudeTopic.waitForMessage('the switch notice', (message) => listSwitchNotices(claudeTopic).length > noticesBefore && message.text.startsWith('🔁'));
    await getCharness().waitFor('the topic on the next rung\'s login', agentStartTimeoutMs, () => readAgent(threadId)?.openCodeProfileId === 'work-chatgpt');
    await getCharness().waitFor('the continue message through Work ChatGPT', agentStartTimeoutMs, () => routes().slice(routesBefore).some((route) => route.account === 'work-chatgpt'));
    const continued = routes().slice(routesBefore).find((route) => route.account === 'work-chatgpt');
    assert.match(continued?.url ?? '', new RegExp(`/session/${sessionId}/prompt_async`), 'the same conversation');
    assert.equal(readAgent(threadId)?.opencodeSessionId, sessionId);
    const limits = readPersistedState(getLayout()).openCodeModelLimits as Record<string, unknown> | undefined;
    assert.ok(limits?.['personal-chatgpt:openai/gpt-5'] !== undefined, `the named login's model is marked: ${JSON.stringify(limits)}`);
    assert.equal(limits?.['openai/gpt-5'], undefined, 'the store login\'s model is not');
    assert.equal(limits?.['work-chatgpt:openai/gpt-5'], undefined, 'nor the other login\'s');
    fakeOpenCode.emitSessionIdle(sessionId);
  });

  it('a store login the operator named shows that name on its rung in the fallback list (S6 review, Warning 3)', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
      persisted.openCodeDefaultLabels = { openai: 'Team GPT' };
    });
    const screen = await openFallbackList();
    assert.match(listRungLabels(screen)[0] ?? '', /^(✓ )?1\. OpenCode · Team GPT · openai\/gpt-5/, listRungLabels(screen).join(' | '));
  });
  it('a topic on a named login stays on it: `/opencode` on the running agent answers «already active», the login is kept, and the next prompt reaches the session through that login\'s server only (final review, Critical 1)', async () => {
    const threadId = claudeToOpenCode.threadId;
    const sessionId = getOpenCodeSessionOf(claudeToOpenCode.folder).id;
    const routes = () => readJsonLines<{ account: string; url: string }>(path.join(getLayout().fakeLogDir, profileRouteLog));
    const promptRoutes = (from: number) => routes().slice(from).filter((route) => route.url.includes(`/session/${sessionId}/prompt_async`));
    assert.equal(readAgent(threadId)?.openCodeProfileId, 'work-chatgpt', 'the step before left the topic on «Work ChatGPT»');
    // The restart before left the conversation asleep: a message wakes it on its login.
    const wakeRoutesBefore = routes().length;
    ask(threadId, 'C1-WAKE');
    await getCharness().waitFor('the wake prompt', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes('C1-WAKE')));
    fakeOpenCode.emitAssistantText(sessionId, 'msg_c1_wake', 'Awake on Work ChatGPT');
    fakeOpenCode.emitSessionIdle(sessionId);
    await claudeTopic.waitForMessage('the wake answer', (message) => message.text.includes('Awake on Work ChatGPT'));
    assert.ok(promptRoutes(wakeRoutesBefore).some((route) => route.account === 'work-chatgpt'), 'the wake itself went through «Work ChatGPT»');

    const askedAfter = getLatestMessageId(claudeTopic);
    fakeTelegram.pushOperatorMessage(threadId, '/opencode');
    await claudeTopic.waitForMessage('the «already active» answer', (message) => message.message_id > askedAfter && message.text.includes('is already running here'));
    assert.equal(readAgent(threadId)?.openCodeProfileId, 'work-chatgpt', 'the login is kept');
    assert.equal(readAgent(threadId)?.opencodeSessionId, sessionId);

    const routesBefore = routes().length;
    const promptsBefore = fakeOpenCode.prompts.length;
    ask(threadId, 'C1-PROBE');
    await getCharness().waitFor('the probe prompt', agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes('C1-PROBE')));
    const newPrompts = fakeOpenCode.prompts.slice(promptsBefore).filter((prompt) => prompt.sessionId === sessionId);
    const viaLogin = promptRoutes(routesBefore);
    assert.ok(viaLogin.length > 0 && viaLogin.every((route) => route.account === 'work-chatgpt'), `the prompt went through «Work ChatGPT»: ${JSON.stringify(viaLogin)}`);
    assert.equal(newPrompts.length, viaLogin.length, 'every prompt came through the login\'s server — none reached the shared server beside it (one adapter holds the session)');
    fakeOpenCode.emitSessionIdle(sessionId);

    const screen = await claudeTopic.openAccounts((message) => message.text.includes('This topic runs on'));
    assert.ok(screen.text.includes('\n✓ Work ChatGPT — '), screen.text);
  });

  it('a round trip through Claude comes back to the same named login and the same OpenCode session (final review, Critical 1)', async () => {
    // The Claude accounts are at their limit from the earlier steps, and a limit there would move the topic onto the list's store rung by
    // itself: the round trip needs a Claude account with room and no list to fall back on.
    await restartWithState((persisted) => {
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
      persisted.fallbackChain = [];
    });
    const threadId = claudeToOpenCode.threadId;
    const sessionId = getOpenCodeSessionOf(claudeToOpenCode.folder).id;
    const routes = () => readJsonLines<{ account: string; url: string }>(path.join(getLayout().fakeLogDir, profileRouteLog));

    const toClaudeAfter = getLatestMessageId(claudeTopic);
    fakeTelegram.pushOperatorMessage(threadId, '/claude');
    const toClaude = await waitForSwitchQuestion(claudeTopic, toClaudeAfter);
    await claudeTopic.tapAndAwaitAnswer(toClaude, continueCallback);
    await getCharness().waitFor('the topic on Claude', agentStartTimeoutMs, () => readAgent(threadId)?.name === claudeJsonStreamAdapterName);
    await claudeTopic.waitForMessageText('the switch to Claude', toClaude, (text) => text.startsWith('🔁 Switched this topic to Claude'));
    const parked = readPersistedState(getLayout()).parkedSessions?.[getTopicKey(threadId)];
    assert.deepEqual([parked?.opencodeSessionId, (parked as { openCodeProfileId?: string } | undefined)?.openCodeProfileId], [sessionId, 'work-chatgpt'], 'the login is parked with the session');

    const routesBefore = routes().length;
    const toOpenCodeAfter = getLatestMessageId(claudeTopic);
    fakeTelegram.pushOperatorMessage(threadId, '/opencode');
    const toOpenCode = await waitForSwitchQuestion(claudeTopic, toOpenCodeAfter);
    assert.match(toOpenCode.text, /^🔁 Switch this topic from Claude to OpenCode «Work ChatGPT» /, 'the question names the login the topic goes back to (final review 2, nit 1)');
    await claudeTopic.tapAndAwaitAnswer(toOpenCode, continueCallback);
    await getCharness().waitFor('the topic back on OpenCode', agentStartTimeoutMs, () => readAgent(threadId)?.name === openCodeAdapterName);
    await getCharness().waitFor('back on the same login', replyTimeoutMs, () => readAgent(threadId)?.openCodeProfileId === 'work-chatgpt');
    assert.equal(readAgent(threadId)?.opencodeSessionId, sessionId, 'the same session');
    await getCharness().waitFor('the bridge through «Work ChatGPT»', agentStartTimeoutMs, () => routes().slice(routesBefore).some((route) => route.account === 'work-chatgpt' && route.url.includes(`/session/${sessionId}/prompt_async`)));
    assert.ok(routes().slice(routesBefore).every((route) => route.account === 'work-chatgpt'), 'no other login served it');
    fakeOpenCode.emitSessionIdle(sessionId);
  });
  it('«🔄 Fill from connected» drafts an OpenCode account billed per use (an API key in OpenCode\'s own store) last and left out of switching 🚫; the others stay in (final review 2, Critical 2)', async () => {
    const defaultAuth = path.join(getLayout().instanceHome, '.local', 'share', 'opencode', 'auth.json');
    const stored = fs.existsSync(defaultAuth) ? JSON.parse(fs.readFileSync(defaultAuth, 'utf8')) as Record<string, unknown> : {};
    fs.mkdirSync(path.dirname(defaultAuth), { recursive: true });
    fs.writeFileSync(defaultAuth, JSON.stringify({ ...stored, anthropic: { type: 'api', key: 'fixture-anthropic-key' } }), { mode: 0o600 });
    await restartWithState((persisted) => { persisted.fallbackChain = []; });
    const screen = await openFallbackList();
    const answer = await claudeTopic.tapAndAwaitAnswer(screen, 'fbk_prop');
    assert.match(answer, /^🔄 Filled the list of fallback models from what is connected/);
    const chain = (readPersistedState(getLayout()).fallbackChain ?? []) as Array<{ backend: string; providerId?: string; account?: string; disabled?: boolean }>;
    const openCodeRungs = chain.filter((rung) => rung.backend === 'opencode');
    assert.ok(openCodeRungs.length >= 2, JSON.stringify(chain));
    assert.deepEqual({ providerId: chain.at(-1)?.providerId, account: chain.at(-1)?.account, disabled: chain.at(-1)?.disabled }, { providerId: 'anthropic', account: undefined, disabled: true }, `the per-use account last and 🚫: ${JSON.stringify(chain)}`);
    assert.ok(openCodeRungs.slice(0, -1).every((rung) => rung.disabled === undefined), `the others stay in switching: ${JSON.stringify(chain)}`);
    await getCharness().waitFor('the list drawn again', replyTimeoutMs, () => listRungLabels(screen).length === chain.length);
    assert.match(listRungLabels(screen).at(-1) ?? '', /OpenCode · anthropic\/[^ ]+ 🚫$/, 'its row carries 🚫');
  });
});
