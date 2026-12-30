/**
 * @description The notice a usage-limit auto-switch posts, at PROCESS level: the BUILT charness started the way an
 * isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with
 * the fake `claude` (`jiraE2e/fakeClaude.ts`) refusing a turn for a subscription limit (`usage-limit-once`) and
 * recording how every session is launched (the config directory = the account). The test plays the operator in
 * the General topic and in four bound topics (three more are bound in the last step). One flow, in order:
 *
 *   boot → the instance zone is set to UTC, auto switch reads ON in General and on the `/limits` board with the single
 *     signed-in account and nobody having chosen it (nothing stored), four topics are bound (each message opens a request,
 *     as in the operator's own topics)
 *   → a second account's folder («work») is seeded into the running bot (a sign-in cannot be driven without the real
 *     CLI), then a one-rung chain onto it while the bot is down, and the bot starts again
 *   → topic A's agent hits its limit: ONE short notice names the account that hit it, the account the topic
 *     continues on, when the limit resets (in the instance zone) and `/limits` — and no wait notice; the same
 *     conversation continues under the second account and answers
 *   → `/limits` — the command the notice names — lists both accounts (the one the topic runs on carries the ✓, the
 *     exhausted one its ⛔ reset in the message's usage block, never on its button); a tap on the first account moves the topic back: the session is re-spawned under
 *     it, same conversation
 *   → a second limit with a rung whose model the session already runs: the notice names no model and the move
 *     re-spawns the session once
 *   → the chain's rung pins another model («work» · sonnet): topic B's notice names the model, and the session really
 *     runs on it
 *   → with an EMPTY fallback list topic D's notice still names `/limits`, and the board lists both accounts
 *   → the ✓ row of that board opens the model page of the account the topic runs on; a pick restarts the session on
 *     that model and leaves the topic following General's account
 *   → with a wait armed by a Fable-only limit (the usage snapshot says so) a pick of a model the limit does not cover (opus)
 *     continues the work at once, while a pick still inside the limit (fable) only changes the model and keeps the wait
 *   → with a wait armed by an exhausted SHARED weekly window Fable is stopped too (it drains that window as well): a Fable pick
 *     only changes the model and the wait stays
 *   → topic C moves to «work», which hits its limit too while «default» is still limited: nothing can take over, a
 *     wait is armed. A tap on the first account on the `/limits` board then resumes the interrupted turn: the limit switch, its notice and the
 *     "continue" message
 *   → an instance whose operator turned auto switch OFF keeps it OFF across a restart: the screens say so, and a limit with a
 *     rung that has room posts the «🔁 Switch to …» offer instead of moving the topic
 *   → with Claude not starting any more, a tap on the next such offer, and one on the other account's row of the `/limits` board with
 *     no process running, are answered with «Switching to … failed», not with silence or «switched»; the next message works again
 *   → the same with no limit wait: a pick on the board, and «As in General» of `/accounts`
 *   → with an EMPTY list and a THIRD signed-in account, the topic that hits its limit continues on the account whose weekly window
 *     resets SOONEST — not on the one with the most headroom (an account's figures reach the bot the way they do from a real
 *     process: the `rate_limit_event` frame its agent streams; the isolated instance has no sign-in to poll with)
 *   → `/status` in a topic on that third account names it with its email and plan, and its windows in the very words of its
 *     `/limits` entry
 *   → a pick made while the bot's own move is under way — while the account it chose is starting, and a moment earlier, while the old
 *     process is still ending — carries the interrupted turn on once, on the picked account
 *   → with auto switch OFF, the account of a tapped «🔁 Switch to …» button is removed in General while it is starting (a topic's own
 *     messages wait for the tap, General's do not): the turn goes on once on the account for all topics, and the button's notice names it
 *
 * What the unit tests cover instead: the board's rows, its model pages and its General face (`limitsBoard.test.ts`), an unknown reset, the deferred notice (a tmux Claude without a resumable
 * session) and every locale (`fallbackSwitchNotice.test.ts`); the switches to and from OpenCode are the other flow,
 * `fallbackSwitchOpenCodeE2e.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is
 * stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeExitFlushDelayFileName, fakeClaudeLogFileNames, fakeClaudeSlowStartOnceFileName, fakeClaudeUsageWindowsFileName, getFlagValues, getLaunchSessionId, type FakeClaudeUsageWindows } from './jiraE2e/fakeClaudeContract';
import {
  breakFakeClaude,
  builtCliPath,
  countJsonStreamTurnEnds,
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
import {
  assertOnceSaved,
  computeResetsAtIso,
  getAccountConfigDir,
  checkHasTurnOnLaunch,
  getAgentTurns,
  getLaunchOfTurn,
  getResetClock,
  getSessionLaunches,
  listContinuePrompts,
  listSwitchNotices,
  openLimitsBoard,
  readPersistedState,
  restartCharnessWithState,
  startCharnessOnInstance,
  waitForSessionRespawn,
  type PersistedState,
} from './e2e/fallbackFlowKit';
import { accountFollowDefaultCallback } from '../utils/claudeAccountPickerPlan';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { getJsonStreamSessionPaths, resolveJsonStreamSessionDir } from '../utils/jsonStreamHost';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { enDict } from '../i18n/en';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const firstTopicThreadId = 111;
const secondTopicThreadId = 112;
const thirdTopicThreadId = 113;
const fourthTopicThreadId = 114;
const fifthTopicThreadId = 115;
const sixthTopicThreadId = 116;
const seventhTopicThreadId = 117;
const eighthTopicThreadId = 118;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const firstFolder = 'switch-first';
const secondFolder = 'switch-second';
const thirdFolder = 'switch-third';
const fourthFolder = 'switch-fourth';
const fifthFolder = 'switch-fifth';
const sixthFolder = 'switch-sixth';
const seventhFolder = 'switch-seventh';
const eighthFolder = 'switch-eighth';
/** What the fake agent streams for the second prompt of the output-split subtest (`Working on <issue>.`). */
const secondTurnText = 'Working on SLOW-2.';
const firstTurnText = 'Working on SLOW-1.';
/** The account the second one takes over from, and the one the chain names. */
const exhaustedAccount = 'default';
/** How the screens and notices name it: `~/.claude` is «Main» until renamed (its id stays `default`). */
const exhaustedAccountName = 'Main';
const takeoverAccount = 'work';
/** The third account of the last step: the soonest weekly reset, the least headroom. */
const soonestResetAccount = 'spare';

/** The button of a limit notice that offers another rung, ahead of the rung's name. */
const offerButtonStart = '🔁 Switch to ';
/** Why a start failed, as the topic reads it. */
const claudeNotStartedText = enDict['agent.start_failed'].replace('{label}', 'Claude Code (stream)').replace('{error}', '').trim();

const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;
const takeoverDaysAhead = 2;
/** How long the account a limit moves a topic to takes to start in the last step: well over a board and a tap. */
const slowStartMs = 6 * 1000;
/** How long the stopped process takes to end in the step after it: well over a typed command, below the 5 s after which the bot kills it. */
const slowExitMs = 3 * 1000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let general: TopicDriver;
let firstTopic: TopicDriver;
let secondTopic: TopicDriver;
let thirdTopic: TopicDriver;
let fourthTopic: TopicDriver;
let fifthTopic: TopicDriver;
let sixthTopic: TopicDriver;
let seventhTopic: TopicDriver;
let eighthTopic: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
/** When the fake says the limit resets (an ISO instant, a few days ahead so the notice carries the date). */
let resetsAtIso = '';
/** The conversation topic A's session ran on the first account — the one that must follow it everywhere. */
let firstSessionId = '';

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

/** Start charness on the instance and wait for its first poll to reach the fake Bot API. */
async function startCharness(): Promise<void> {
  charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
}

/** The bot is stopped, its state edited the way a persisted instance would hold it, and started again. */
async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), edit);
}

/** The part of a frame of the fake agent's `stdout.jsonl` that tells a prompt, a tool result and the end of a turn apart. */
interface AgentStreamFrame {
  type?: string;
  message?: { content?: string | Array<{ type: string }> };
}

/**
 * Whether the fake agent of a topic has ended its last turn — what a restart of the bot waits for: the next instance reads what this one
 * has not. Its stream carries a `result` after the last prompt it echoed (a tool result is not a prompt). Frames the agent is still
 * writing are not read: `readJsonLines` takes only the lines a newline has ended.
 */
function checkIsAgentIdle(threadId: number): boolean {
  const { stdoutFile } = getJsonStreamSessionPaths(resolveJsonStreamSessionDir(getLayout().dataDir, makeTelegramKey(group.id, threadId)));
  let lastPromptIndex = -1;
  let lastResultIndex = -1;
  readJsonLines<AgentStreamFrame>(stdoutFile).forEach((frame, frameIndex) => {
    if (frame.type === 'user' && typeof frame.message?.content === 'string') lastPromptIndex = frameIndex;
    if (frame.type === 'result') lastResultIndex = frameIndex;
  });
  return lastResultIndex > lastPromptIndex;
}

/**
 * Whether the BOT has read the end of that turn too: its saved place in the agent's stream is the end of it. The agent's own log
 * ({@link checkIsAgentIdle}) is up to a poll of the bot ahead, 1.5 s, and until the bot has read it the agent is a working one to it:
 * a tap on another account is put off to the turn's end.
 */
function checkIsTurnEndRead(threadId: number): boolean {
  const key = makeTelegramKey(group.id, threadId);
  const { stdoutFile } = getJsonStreamSessionPaths(resolveJsonStreamSessionDir(getLayout().dataDir, key));
  const readUpTo = readPersistedState(getLayout()).agents?.[`${group.id}:${threadId}`]?.jsonStreamTail?.offsetBytes;
  return checkIsAgentIdle(threadId) && readUpTo === fs.statSync(stdoutFile).size;
}

/** Send a labelled prompt whose first turn the fake agent ends on a usage limit that resets at {@link resetsAtIso}; its message id. */
function askAgentToHitTheLimit(threadId: number, label: string): number {
  return fakeTelegram.pushOperatorMessage(threadId, `${label} [fake:usage-limit-once] [limit-resets:${resetsAtIso}] please carry on`);
}

/**
 * Topic C's next message: it starts the agent on `configDir`'s account, and the BOT has read the end of its turn. The agent's own log is
 * ahead of that ({@link checkIsAgentIdle}): the bot reads it by polls, up to 1.5 s apart, and until then the agent is a working one to
 * it — a tap on another account is put off to the turn's end.
 */
async function askTopicCAndAwaitTurnEnd(label: string, configDir: string | null): Promise<void> {
  const countTurnEnds = (): number => countJsonStreamTurnEnds(getCharness().output, `${group.id}:${thirdTopicThreadId}`);
  const turnEndsBefore = countTurnEnds();
  fakeTelegram.pushOperatorMessage(thirdTopicThreadId, `${label} please carry on`);
  await getCharness().waitFor(`the message ${label} to reach the agent`, agentStartTimeoutMs, () => getAgentTurns(getLayout(), label).length === 1);
  assert.equal(getLaunchOfTurn(getLayout(), label, 0).claudeConfigDir, configDir, `${label}: the account`);
  await getCharness().waitFor(`the bot to read the end of the turn of ${label}`, replyTimeoutMs, () => countTurnEnds() > turnEndsBefore);
}

/** A promise a test settles by hand: the fake Bot API holds a response until it opens. */
function createGate(): { whenOpen: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const whenOpen = new Promise<void>((resolve) => { open = resolve; });
  return { whenOpen, open };
}

/** The `/limits` board of a topic, with the callback data and labels of its rows by account. */
async function openBoard(driver: TopicDriver, threadId: number): Promise<{ message: FakeTelegramMessage; rowData: (account: string) => string; rowLabel: (account: string) => string }> {
  const board = await openLimitsBoard(fakeTelegram, driver, threadId);
  return { message: board.message, rowData: (account) => board.rowData(`Claude · ${account}`), rowLabel: (account) => board.rowLabel(`Claude · ${account}`) };
}

describe('The usage-limit switch notice end to end: built charness, fake Bot API, fake claude', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-fbswitch-', [firstFolder, secondFolder, thirdFolder, fourthFolder, fifthFolder, sixthFolder, seventhFolder, eighthFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);
    resetsAtIso = computeResetsAtIso(takeoverDaysAhead);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    firstTopic = new TopicDriver(fakeTelegram, getCharness, firstTopicThreadId, replyTimeoutMs);
    secondTopic = new TopicDriver(fakeTelegram, getCharness, secondTopicThreadId, replyTimeoutMs);
    thirdTopic = new TopicDriver(fakeTelegram, getCharness, thirdTopicThreadId, replyTimeoutMs);
    fourthTopic = new TopicDriver(fakeTelegram, getCharness, fourthTopicThreadId, replyTimeoutMs);
    fifthTopic = new TopicDriver(fakeTelegram, getCharness, fifthTopicThreadId, replyTimeoutMs);
    sixthTopic = new TopicDriver(fakeTelegram, getCharness, sixthTopicThreadId, replyTimeoutMs);
    seventhTopic = new TopicDriver(fakeTelegram, getCharness, seventhTopicThreadId, replyTimeoutMs);
    eighthTopic = new TopicDriver(fakeTelegram, getCharness, eighthTopicThreadId, replyTimeoutMs);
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
      // The wake-up engine polls the turns it watches every few hundred ms, not every 10 s: a poll that lands in a gap of a
      // move to another model or account is then certain, not a matter of luck.
      ...getTelegramFlowTestTimingsEnv({ requestTurnPollMs: 200 }),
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

  it('boots, sets the instance zone to UTC, shows auto switch ON with the single account nobody configured, binds the four topics and gives them the request view', async () => {
    await startCharness();
    await general.sendAndAwaitReply('/timezone UTC', 'Timezone: UTC');
    const setup = await general.sendAndAwaitReply('/limits_autoswitch', 'Defaults for all topics.');
    assert.deepEqual(general.getKeyboardLabels(setup).slice(-3), [['🔁 Auto switch: ON'], ['⏳ Wait for reset: ON'], ['🔔 Reminders: every 1 h']], 'ON by default, with one account and no chain; the reminders at their default');
    const board = await openBoard(general, generalTopicThreadId);
    assert.match(board.message.text, /Defaults for all topics: 🔁 Auto switch: ON · ⏳ Wait for reset: ON — \/limits_autoswitch/);
    assert.deepEqual(general.getKeyboardLabels(board.message).flat(), ['✓ Claude · Main'], 'a single signed-in account, and no reminders row');
    assert.equal(readPersistedState(getLayout()).claudeAutoSwitchOnLimitEnabled, undefined, 'nobody chose it: ON is the default, not a stored value');
    // «Stream + answers»: each message opens a request, whose prompt is what the bot hands the agent again after the switch.
    await firstTopic.sendAndAwaitReply(`/bind ${firstFolder}`, `Bound to \`${firstFolder}\``);
    await firstTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await secondTopic.sendAndAwaitReply(`/bind ${secondFolder}`, `Bound to \`${secondFolder}\``);
    await secondTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await thirdTopic.sendAndAwaitReply(`/bind ${thirdFolder}`, `Bound to \`${thirdFolder}\``);
    await thirdTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    await fourthTopic.sendAndAwaitReply(`/bind ${fourthFolder}`, `Bound to \`${fourthFolder}\``);
    await fourthTopic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
  });

  it('seeds a second signed-in account\'s folder, then a one-rung chain onto it while the bot is down', async () => {
    writeIntoRunningInstance(getLayout(), () => createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: takeoverAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') }));
    await restartWithState((persisted) => {
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        [takeoverAccount]: { createdAt: new Date().toISOString(), loggedIn: true, email: 'work@example.com', subscriptionType: 'max' },
      };
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: null }];
    });
    const screen = await general.sendAndAwaitReply('/limits_autoswitch', 'Fallback models, top first');
    assert.deepEqual(general.getKeyboardLabels(screen)[0], [`1. Claude · ${takeoverAccount}`], 'the chain names the seeded account, available (no sign-out or missing mark)');
  });

  it('a limit on the topic\'s account posts ONE short notice — who hit it, where the topic continues, the reset, /accounts — and the conversation goes on', async () => {
    await firstTopic.sendAndAwaitReply('/claude', 'ready in');
    askAgentToHitTheLimit(firstTopicThreadId, 'LIM-1');

    const notice = await firstTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.equal(
      notice.text,
      `🔁 Account «${exhaustedAccountName}» hit its usage limit — this topic continues on «${takeoverAccount}». The limit resets ${getResetClock(resetsAtIso)}. Switch: /limits`,
    );

    await getCharness().waitFor('the conversation to continue under the second account and answer', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'LIM-1').length === 2);
    const [firstLaunch, secondLaunch] = [getLaunchOfTurn(getLayout(), 'LIM-1', 0), getLaunchOfTurn(getLayout(), 'LIM-1', 1)];
    assert.equal(firstLaunch.claudeConfigDir, null, 'the limit was hit on the first account (no config directory of its own)');
    assert.equal(secondLaunch.claudeConfigDir, getAccountConfigDir(getLayout(), takeoverAccount), 'the conversation continues under the second account');
    firstSessionId = getLaunchSessionId(firstLaunch.argv) ?? '';
    assert.ok(firstSessionId, 'the first launch carries a conversation id');
    assert.equal(getLaunchSessionId(secondLaunch.argv), firstSessionId, 'the SAME conversation continues (resumed)');

    assert.equal(listSwitchNotices(firstTopic).length, 1, 'one notice, not one per step');
    assert.ok(
      !firstTopic.listMessages().some((message) => /Usage limit reached|will auto-resume/.test(message.text)),
      'the wait notice is not posted into a switch',
    );
    await assertOnceSaved(() => {
      assert.equal(
        readPersistedState(getLayout()).claudeProfiles?.[exhaustedAccount]?.limitedUntil,
        resetsAtIso,
        'the exhausted account is marked limited until the reset the error named',
      );
    });
  });

  it('`/limits` — the command the notice names — lists both accounts and a tap on the first one moves the topic back, same conversation', async () => {
    const board = await openBoard(firstTopic, firstTopicThreadId);
    // The model after the account is the one the live process reports on its init frame, which may or may not have been read yet.
    assert.equal(board.rowLabel(takeoverAccount), `✓ Claude · ${takeoverAccount}`, 'the topic runs on the account it continued on; the button is the name only, no model');
    assert.equal(board.rowLabel(exhaustedAccountName), 'Claude · Main', 'no reset on the exhausted account\'s button');
    assert.match(
      board.message.text,
      /^Usage \(% used\)\n\nMain — ⛔ at its limit until [A-Z][a-z]{2} 01:00\n\n🔁 Auto switch: ON \(as in General\) · ⏳ Wait for reset: ON \(as in General\) — \/limits_autoswitch\n\nChoose the active model:$/,
      'the exhausted account\'s reset is in the message\'s usage block',
    );
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const toast = await firstTopic.tapAndAwaitAnswer(board.message, board.rowData(exhaustedAccountName));
    assert.match(toast, new RegExp(`Claude account for this topic: ${exhaustedAccountName}`));
    await waitForSessionRespawn(getCharness(), getLayout(), 'the session to be re-spawned under the first account', null, firstSessionId, launchesBefore);
    assert.equal(listSwitchNotices(firstTopic).length, 1, 'switching back by hand posts no limit notice');
    // The agent was still answering when the pick came in: the switch applies when its turn ends, and the board
    // shows where the topic REALLY runs — so the ✓ is checked on a board opened after the session restarted.
    const after = await openBoard(firstTopic, firstTopicThreadId);
    assert.match(after.rowLabel(exhaustedAccountName), /^✓ Claude · Main/, 'the topic runs on the first account again');
    assert.equal(after.rowLabel(takeoverAccount), `Claude · ${takeoverAccount}`);
    await assertOnceSaved(() => assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[`${group.id}:${firstTopicThreadId}`], exhaustedAccount, 'the pick is the topic\'s own'));
  });

  it('a rung that pins a model the session already runs: the notice names no model and the move re-spawns the session once', async () => {
    // The rung pins `fake`, which the fake agent's reported model (`fake-model`) already contains. The new process
    // reports its model only with its first frame, so reading it AFTER the re-spawn would find nothing running.
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: 'fake' }];
    });
    const launchesBeforeLimit = getSessionLaunches(getLayout()).length;
    askAgentToHitTheLimit(firstTopicThreadId, 'LIM-3');
    await getCharness().waitFor('the second switch notice', agentStartTimeoutMs, () => listSwitchNotices(firstTopic).length === 2);
    assert.equal(
      listSwitchNotices(firstTopic)[1].text,
      `🔁 Account «${exhaustedAccountName}» hit its usage limit — this topic continues on «${takeoverAccount}». The limit resets ${getResetClock(resetsAtIso)}. Switch: /limits`,
    );
    await getCharness().waitFor('the conversation to continue under the second account', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'LIM-3').length === 2);
    assert.equal(getLaunchOfTurn(getLayout(), 'LIM-3', 1).claudeConfigDir, getAccountConfigDir(getLayout(), takeoverAccount));
    assert.deepEqual(getFlagValues(getLaunchOfTurn(getLayout(), 'LIM-3', 1).argv, '--model'), [], 'no model is pinned over the one the session runs');
    assert.equal(getSessionLaunches(getLayout()).length, launchesBeforeLimit + 1, 'one new process for the whole switch');
  });

  it('a rung that pins another model: the notice names it and the session really runs on it', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: 'sonnet' }];
    });
    await secondTopic.sendAndAwaitReply('/claude', 'ready in');
    askAgentToHitTheLimit(secondTopicThreadId, 'LIM-2');

    const notice = await secondTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.equal(
      notice.text,
      `🔁 Account «${exhaustedAccountName}» hit its usage limit — this topic continues on «${takeoverAccount}» (sonnet). The limit resets ${getResetClock(resetsAtIso)}. Switch: /limits`,
    );

    // The wake-up engine may remind the silent turn in the process the account switch started, before the model pin
    // re-spawns it; the process the pin starts then gets the «continue» nudge, which carries no request and so no label.
    // Either way the conversation's next turn runs under the second account on the pinned model.
    const sessionId = getLaunchSessionId(getLaunchOfTurn(getLayout(), 'LIM-2', 0).argv) ?? '';
    assert.ok(sessionId, 'the first launch carries a conversation id');
    await getCharness().waitFor('a turn of the conversation to run under the second account on the pinned model', agentStartTimeoutMs, () =>
      checkHasTurnOnLaunch(getLayout(), { sessionId, configDir: getAccountConfigDir(getLayout(), takeoverAccount), model: 'sonnet' }));
    assert.equal(listSwitchNotices(secondTopic).length, 1);
  });

  it('with an EMPTY fallback list nothing is known to take over: the wait notice names /limits and /limits_autoswitch, the board lists both accounts, and its «skip once» ends the wait', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [];
      delete persisted.claudeProfiles?.[takeoverAccount]?.limitedUntil;
    });
    await fourthTopic.sendAndAwaitReply('/claude', 'ready in');
    askAgentToHitTheLimit(fourthTopicThreadId, 'LIM-6');
    const notice = await fourthTopic.waitForMessage('the wait notice', (message) => message.text.includes('Skip this resume'));
    assert.match(notice.text, /Skip this resume: \/limits · turn waiting off: \/limits_autoswitch$/);
    assert.deepEqual(readPersistedState(getLayout()).fallbackChain ?? [], [], 'the list stayed empty');
    assert.equal(listSwitchNotices(fourthTopic).length, 0, 'no account with known room: no switch');

    const board = await openBoard(fourthTopic, fourthTopicThreadId);
    const rows = fourthTopic.getKeyboardLabels(board.message).flat();
    assert.equal(rows.length, 3, 'both signed-in accounts, then «skip once» (a limit wait is armed) — no reminders row');
    assert.equal(board.rowLabel(exhaustedAccountName), '✓ Claude · Main');
    assert.match(board.message.text, /^Usage \(% used\)\n\nMain — ⛔ at its limit until [A-Z][a-z]{2} 01:00\n\n/, 'the limit is in the message, not on the button');
    assert.equal(board.rowLabel(takeoverAccount), `Claude · ${takeoverAccount}`);
    assert.equal(rows.at(-1), '⏭ Skip once');
    const skipData = fourthTopic.getKeyboardData(board.message).flat().at(-1) ?? '';
    await fourthTopic.tapAndAwaitAnswer(board.message, skipData);
    await getCharness().waitFor('the wait to be skipped', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries === undefined);
  });

  it('the ✓ row opens the model page of the account the topic runs on: a pick restarts the session on that model and does not turn "follows General" into an account pick of its own', async () => {
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const board = await openBoard(fourthTopic, fourthTopicThreadId);
    await fourthTopic.tapAndAwaitAnswer(board.message, board.rowData(exhaustedAccountName));
    await fourthTopic.waitForMessageText('the model page', board.message, (text) => text === `Claude · ${exhaustedAccountName} — pick the model for this topic:`);
    const labels = fourthTopic.getKeyboardLabels(board.message).flat();
    assert.deepEqual(labels.map((label) => label.replace(' ✓', '')), ['fable', 'opus', 'sonnet', 'haiku', '⬅️ Back']);
    const sonnetData = fourthTopic.getKeyboardData(board.message).flat()[labels.findIndex((label) => label.startsWith('sonnet'))];
    await fourthTopic.tapAndAwaitAnswer(board.message, sonnetData);
    await getCharness().waitFor('the session to restart on sonnet', agentStartTimeoutMs, () => {
      const latest = getSessionLaunches(getLayout()).at(-1);
      return getSessionLaunches(getLayout()).length > launchesBefore && latest !== undefined && getFlagValues(latest.argv, '--model').includes('sonnet');
    });
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[`${group.id}:${fourthTopicThreadId}`], undefined, 'the topic still follows General\'s account');
    await getCharness().waitFor('the board to come back', replyTimeoutMs, () => board.message.text.endsWith('Choose the active model:') && fourthTopic.getKeyboardLabels(board.message).flat().includes(`✓ Claude · ${exhaustedAccountName}`));
    // The model is no longer on the button: the page the ✓ row opens marks the one the session runs.
    await fourthTopic.tapAndAwaitAnswer(board.message, board.rowData(exhaustedAccountName));
    await fourthTopic.waitForMessageText('the model page again', board.message, (text) => text === `Claude · ${exhaustedAccountName} — pick the model for this topic:`);
    await getCharness().waitFor('sonnet to carry the ✓ on the page', replyTimeoutMs, () => fourthTopic.getKeyboardLabels(board.message).flat().includes('sonnet ✓'));
    await fourthTopic.tapAndAwaitAnswer(board.message, fourthTopic.getKeyboardData(board.message).flat().at(-1) ?? '');
  });

  it('with a wait armed by a Fable-only limit: a model the limit does not cover (opus) continues the work, a pick still inside the limit (fable) only changes the model and keeps the wait', async () => {
    // The usage snapshot of «default» says ONLY Fable's weekly window is exhausted; the topic hit the limit on it.
    await restartWithState((persisted) => {
      persisted.fallbackChain = [];
      const existing = persisted.claudeProfiles?.[exhaustedAccount];
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        [exhaustedAccount]: {
          createdAt: existing?.createdAt ?? new Date().toISOString(),
          ...existing,
          usage: {
            fetchedAt: new Date().toISOString(),
            source: 'api',
            buckets: [
              { kind: 'session', percent: 10, resetsAt: resetsAtIso, scopeModel: null },
              { kind: 'weekly_all', percent: 20, resetsAt: resetsAtIso, scopeModel: null },
              { kind: 'weekly_scoped', percent: 100, resetsAt: resetsAtIso, scopeModel: 'Fable' },
            ],
          },
        },
      };
    });
    const noticesBefore = listSwitchNotices(fourthTopic).length;
    askAgentToHitTheLimit(fourthTopicThreadId, 'LIM-7');
    await getCharness().waitFor('the wait to be armed: no other account can take over', agentStartTimeoutMs, () => Object.keys(readPersistedState(getLayout()).apiRetries ?? {}).length === 1 && getAgentTurns(getLayout(), 'LIM-7').length === 1);

    // Inside the limit: Fable. The model changes, the wait stays, nothing is resumed.
    let board = await openBoard(fourthTopic, fourthTopicThreadId);
    await fourthTopic.tapAndAwaitAnswer(board.message, board.rowData(exhaustedAccountName));
    await fourthTopic.waitForMessageText('the model page', board.message, (text) => text === `Claude · ${exhaustedAccountName} — pick the model for this topic:`);
    const launchesBeforeFable = getSessionLaunches(getLayout()).length;
    const fableToast = await fourthTopic.tapAndAwaitAnswer(board.message, fourthTopic.getKeyboardData(board.message).flat()[0]);
    assert.equal(fableToast, `✅ This topic runs on Claude «${exhaustedAccountName}» (fable).`);
    await getCharness().waitFor('the session to restart on fable', agentStartTimeoutMs, () => {
      const latest = getSessionLaunches(getLayout()).at(-1);
      return getSessionLaunches(getLayout()).length > launchesBeforeFable && latest !== undefined && getFlagValues(latest.argv, '--model').includes('fable');
    });
    assert.equal(Object.keys(readPersistedState(getLayout()).apiRetries ?? {}).length, 1, 'the wait stays armed');
    assert.equal(getAgentTurns(getLayout(), 'LIM-7').length, 1, 'the interrupted turn was not resumed');
    assert.equal(listSwitchNotices(fourthTopic).length, noticesBefore, 'no limit notice');

    // Beyond the limit: opus. The work continues on it at once.
    board = await openBoard(fourthTopic, fourthTopicThreadId);
    await fourthTopic.tapAndAwaitAnswer(board.message, board.rowData(exhaustedAccountName));
    await fourthTopic.waitForMessageText('the model page', board.message, (text) => text === `Claude · ${exhaustedAccountName} — pick the model for this topic:`);
    const labels = fourthTopic.getKeyboardLabels(board.message).flat();
    const opusToast = await fourthTopic.tapAndAwaitAnswer(board.message, fourthTopic.getKeyboardData(board.message).flat()[labels.findIndex((label) => label.startsWith('opus'))]);
    assert.equal(opusToast, `✅ This topic runs on Claude «${exhaustedAccountName}» (opus).`);
    await getCharness().waitFor('the limit move\'s notice', agentStartTimeoutMs, () => listSwitchNotices(fourthTopic).length === noticesBefore + 1);
    assert.match(
      listSwitchNotices(fourthTopic).at(-1)?.text ?? '',
      new RegExp(`^🔁 Model \\S+ hit its usage limit — this topic continues on «${exhaustedAccountName}» \\(opus\\)\\. The limit resets ${getResetClock(resetsAtIso)}\\. Switch: /limits$`),
      'the model hit the limit, the account did not change',
    );
    await getCharness().waitFor('the interrupted turn to resume on opus', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'LIM-7').length === 2);
    const resumed = getLaunchOfTurn(getLayout(), 'LIM-7', 1);
    assert.equal(resumed.claudeConfigDir, null, 'still the first account');
    assert.ok(getFlagValues(resumed.argv, '--model').includes('opus'), 'on the model that was picked');
    await getCharness().waitFor('the wait to be over', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries === undefined);
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[`${group.id}:${fourthTopicThreadId}`], undefined, 'the topic still follows General\'s account');
    // The resumed turn must have ANSWERED and ENDED before the next step restarts the bot: a restart in the middle of a turn is another
    // scenario, and the turn goes on after its text — its `answer_request` call to the bot comes behind it.
    await getCharness().waitFor('the resumed turn to answer', agentStartTimeoutMs, () => fourthTopic.listMessages().filter((message) => message.text.includes('Working on LIM-7')).length >= 2);
    await getCharness().waitFor('topic D\'s agent to end its last turn', replyTimeoutMs, () => checkIsAgentIdle(fourthTopicThreadId));
  });

  it('with a wait armed by an exhausted SHARED weekly window, Fable is stopped too (it drains that window as well): the pick only changes the model and the wait stays', async () => {
    await restartWithState((persisted) => {
      const existing = persisted.claudeProfiles?.[exhaustedAccount];
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        [exhaustedAccount]: {
          createdAt: existing?.createdAt ?? new Date().toISOString(),
          ...existing,
          usage: {
            fetchedAt: new Date().toISOString(),
            source: 'api',
            buckets: [
              { kind: 'session', percent: 10, resetsAt: resetsAtIso, scopeModel: null },
              { kind: 'weekly_all', percent: 100, resetsAt: resetsAtIso, scopeModel: null },
              { kind: 'weekly_scoped', percent: 5, resetsAt: resetsAtIso, scopeModel: 'Fable' },
            ],
          },
        },
      };
    });
    askAgentToHitTheLimit(fourthTopicThreadId, 'LIM-8');
    await getCharness().waitFor('the wait to be armed', agentStartTimeoutMs, () => Object.keys(readPersistedState(getLayout()).apiRetries ?? {}).length === 1 && getAgentTurns(getLayout(), 'LIM-8').length === 1);
    const noticesBefore = listSwitchNotices(fourthTopic).length;

    const board = await openBoard(fourthTopic, fourthTopicThreadId);
    await fourthTopic.tapAndAwaitAnswer(board.message, board.rowData(exhaustedAccountName));
    await fourthTopic.waitForMessageText('the model page', board.message, (text) => text === `Claude · ${exhaustedAccountName} — pick the model for this topic:`);
    const labels = fourthTopic.getKeyboardLabels(board.message).flat();
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const toast = await fourthTopic.tapAndAwaitAnswer(board.message, fourthTopic.getKeyboardData(board.message).flat()[labels.findIndex((label) => label.startsWith('fable'))]);
    assert.equal(toast, `✅ This topic runs on Claude «${exhaustedAccountName}» (fable).`);
    await getCharness().waitFor('the session to restart on fable', agentStartTimeoutMs, () => {
      const latest = getSessionLaunches(getLayout()).at(-1);
      return getSessionLaunches(getLayout()).length > launchesBefore && latest !== undefined && getFlagValues(latest.argv, '--model').includes('fable');
    });
    assert.equal(Object.keys(readPersistedState(getLayout()).apiRetries ?? {}).length, 1, 'the wait stays armed: Fable would only run into the same window');
    assert.equal(getAgentTurns(getLayout(), 'LIM-8').length, 1, 'the interrupted turn was not resumed');
    assert.equal(listSwitchNotices(fourthTopic).length, noticesBefore, 'no limit notice');

    // End the wait the way the operator does («skip once» on the board), so the next step starts clean.
    const again = await openBoard(fourthTopic, fourthTopicThreadId);
    assert.equal(fourthTopic.getKeyboardLabels(again.message).flat().at(-1), '⏭ Skip once', 'the armed wait offers «skip once»');
    const skipData = fourthTopic.getKeyboardData(again.message).flat().at(-1) ?? '';
    await fourthTopic.tapAndAwaitAnswer(again.message, skipData);
    await getCharness().waitFor('the wait to be skipped', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries === undefined);
  });

  it('with a limit wait armed — both accounts limited — a tap on the first account on the /limits board resumes the interrupted turn', async () => {
    // Both accounts will be limited: the chain names them both, and «default» is still marked limited by the earlier flows.
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: null }, { backend: 'claude', profile: exhaustedAccount, model: null }];
      // «work» is available again for the move below.
      delete persisted.claudeProfiles?.[takeoverAccount]?.limitedUntil;
    });
    await thirdTopic.sendAndAwaitReply('/claude', 'ready in');
    askAgentToHitTheLimit(thirdTopicThreadId, 'LIM-4');
    await getCharness().waitFor('topic C to move to the second account and answer', agentStartTimeoutMs, () => listSwitchNotices(thirdTopic).length === 1 && getAgentTurns(getLayout(), 'LIM-4').length === 2);

    askAgentToHitTheLimit(thirdTopicThreadId, 'LIM-5');
    await getCharness().waitFor('the wait to be armed: no account can take over', agentStartTimeoutMs, () => Object.keys(readPersistedState(getLayout()).apiRetries ?? {}).length === 1 && getAgentTurns(getLayout(), 'LIM-5').length === 1);
    assert.equal(listSwitchNotices(thirdTopic).length, 1, 'no switch was possible');

    const board = await openBoard(thirdTopic, thirdTopicThreadId);
    assert.match(board.rowLabel(takeoverAccount), /^✓ Claude · work/, 'the topic runs on the second account');
    assert.equal(thirdTopic.getKeyboardLabels(board.message).flat().at(-1), '⏭ Skip once', 'the armed wait offers «skip once»');
    const launchesBefore = getSessionLaunches(getLayout()).length;
    await thirdTopic.tapAndAwaitAnswer(board.message, board.rowData(exhaustedAccountName));
    await getCharness().waitFor('the limit switch\'s notice', agentStartTimeoutMs, () => listSwitchNotices(thirdTopic).length === 2);
    assert.equal(
      listSwitchNotices(thirdTopic)[1].text,
      `🔁 Account «${takeoverAccount}» hit its usage limit — this topic continues on «${exhaustedAccountName}». The limit resets ${getResetClock(resetsAtIso)}. Switch: /limits`,
      'a pick during the wait is the limit switch: the account the topic left did hit its limit',
    );
    await getCharness().waitFor('the interrupted turn to resume on the first account', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'LIM-5').length === 2);
    assert.equal(getLaunchOfTurn(getLayout(), 'LIM-5', 1).claudeConfigDir, null, 'the continue message ran under the first account');
    assert.equal(getSessionLaunches(getLayout()).length, launchesBefore + 1);
    await getCharness().waitFor('the wait to be over', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries === undefined);
  });

  it('an operator\'s explicit OFF stays OFF across a restart: the screen says OFF and a limit offers «🔁 Switch to …» instead of moving the topic', async () => {
    // The step before leaves topic C's agent finishing the turn the wake-up engine asked for (its `answer_request` call
    // to the bot). A restart inside that call cuts its reply: the agent holds every later prompt behind the call for a minute.
    await getCharness().waitFor('topic C\'s agent to end its last turn', replyTimeoutMs, () => checkIsAgentIdle(thirdTopicThreadId));
    await restartWithState((persisted) => {
      persisted.claudeAutoSwitchOnLimitEnabled = false;
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: null }];
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
    });
    const setup = await general.sendAndAwaitReply('/limits_autoswitch', 'Defaults for all topics.');
    assert.deepEqual(general.getKeyboardLabels(setup).slice(-3, -1), [['🔁 Auto switch: OFF'], ['⏳ Wait for reset: ON']]);

    const noticesBefore = listSwitchNotices(thirdTopic).length;
    askAgentToHitTheLimit(thirdTopicThreadId, 'LIM-9');
    const offer = await thirdTopic.waitForMessage('the limit notice with the switch offer', (message) => thirdTopic.getKeyboardLabels(message).flat().some((label) => label.startsWith('🔁 Switch to')));
    assert.deepEqual(thirdTopic.getKeyboardLabels(offer).flat(), [`🔁 Switch to Claude · ${takeoverAccount} · topic's model`], 'the rung with room is offered, not taken');
    assert.equal(listSwitchNotices(thirdTopic).length, noticesBefore, 'the topic was not moved');
    assert.equal(getAgentTurns(getLayout(), 'LIM-9').length, 1, 'no continue ran on another account');

    // End the wait the way the operator does, so the next step starts clean.
    const board = await openBoard(thirdTopic, thirdTopicThreadId);
    const skipData = thirdTopic.getKeyboardData(board.message).flat().at(-1) ?? '';
    await thirdTopic.tapAndAwaitAnswer(board.message, skipData);
    await getCharness().waitFor('the wait to be skipped', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries === undefined);
  });

  it('a move onto another account of the same agent whose Claude does not start is told as failed: on the notice\'s «🔁 Switch to …» button and on the /limits board', async () => {
    // Auto switch is still OFF and the list still names «work» alone (the step before).
    const countTexts = (part: string): number => thirdTopic.listMessages().filter((message) => message.text.includes(part)).length;
    const sentMessageId = askAgentToHitTheLimit(thirdTopicThreadId, 'LIM-11');
    const listOfferLabels = (message: FakeTelegramMessage): string[] => thirdTopic.getKeyboardLabels(message).flat().filter((label) => label.startsWith(offerButtonStart));
    const offer = await thirdTopic.waitForMessage('the limit notice with the switch offer', (message) => message.message_id > sentMessageId && listOfferLabels(message).length > 0);
    const offeredRung = listOfferLabels(offer)[0].slice(offerButtonStart.length);
    breakFakeClaude(getLayout());
    try {
      // The process that hit the limit is alive: the move restarts it, and it does not come back.
      await thirdTopic.tapAndAwaitAnswer(offer, thirdTopic.getKeyboardData(offer).flat()[0]);
      await getCharness().waitFor('the notice to be edited', replyTimeoutMs, () => listOfferLabels(offer).length === 0);
      // How the start failed is the CLI's timing: it was gone before it read its input, or right after.
      const [failedStart, failedEnd] = enDict['fallback.switchFailed'].replace('{to}', offeredRung).split('{error}');
      assert.ok(offer.text.startsWith(`${failedStart}Failed to start Claude stream session: `) && offer.text.endsWith(failedEnd), `the notice says that the move failed, and why: ${offer.text}`);
      assert.equal(Object.keys(readPersistedState(getLayout()).apiRetries ?? {}).length, 1, 'the wait stays armed, as the notice says');

      // The topic is back on the account whose reset resumes it: the ✓ is there, and the account that failed can be picked again.
      // No process runs now, as after a wait longer than the idle mark: the move starts one.
      const board = await openBoard(thirdTopic, thirdTopicThreadId);
      const [checkedRow] = thirdTopic.getKeyboardLabels(board.message).flat().filter((label) => label.startsWith('✓'));
      assert.ok(checkedRow.includes(exhaustedAccountName), `the topic is on the account it waits for: ${checkedRow}`);
      const failedStarts = countTexts(claudeNotStartedText);
      const toast = await thirdTopic.tapAndAwaitAnswer(board.message, board.rowData(takeoverAccount));
      assert.equal(
        toast,
        enDict['fallback.switchFailed'].replace('{to}', `Claude «${takeoverAccount}»`).replace('{error}', enDict['backendSwitch.agentNotStarted']),
        'the tap is not answered as a switch',
      );
      assert.equal(Object.keys(readPersistedState(getLayout()).apiRetries ?? {}).length, 1, 'the wait stays armed, as the answer says');
      assert.equal(countTexts(claudeNotStartedText), failedStarts + 1, 'why the start failed is told once');
    } finally {
      writeFakeClaudeLauncher(getLayout(), null);
    }
    assert.equal(getAgentTurns(getLayout(), 'LIM-11').length, 1, 'no continue ran');

    // The next step picks another account for an agent at rest: the topic works again first.
    await askTopicCAndAwaitTurnEnd('LIM-13', null);
  });

  it('with no limit wait, a pick of another account whose Claude does not start is told as failed, and so is «As in General»', async () => {
    const failedLineStart = (account: string): string => `${enDict['backendSwitch.failed'].split('{error}')[0].replace('{to}', `Claude «${account}»`)}Failed to start Claude stream session: `;
    const board = await openBoard(thirdTopic, thirdTopicThreadId);
    breakFakeClaude(getLayout());
    try {
      const answer = await thirdTopic.tapAndAwaitAnswer(board.message, board.rowData(takeoverAccount));
      assert.ok(answer.startsWith(failedLineStart(takeoverAccount)), `the tap is answered with the reason: ${answer}`);
    } finally {
      writeFakeClaudeLauncher(getLayout(), null);
    }
    // The pick stays the topic's own: the next message starts the agent on it.
    await askTopicCAndAwaitTurnEnd('LIM-14', getAccountConfigDir(getLayout(), takeoverAccount));

    const screen = await thirdTopic.openAccounts((message) => thirdTopic.getKeyboardData(message).flat().includes(accountFollowDefaultCallback));
    breakFakeClaude(getLayout());
    try {
      const answer = await thirdTopic.tapAndAwaitAnswer(screen, accountFollowDefaultCallback);
      assert.equal(answer, enDict['account.followSet'].replace('{name}', exhaustedAccountName).replace('{apply}', enDict['account.applied.inactive']), 'not «restarted under it»');
      await thirdTopic.waitForMessage('the line that the move failed', (message) => message.text.startsWith(failedLineStart(exhaustedAccountName)));
    } finally {
      writeFakeClaudeLauncher(getLayout(), null);
    }
    await askTopicCAndAwaitTurnEnd('LIM-15', null);
  });

  it('a prompt sent while the previous turn\'s last text is still on its Bot API round trip: the reply is a message of its own, not an edit of the previous turn\'s', async () => {
    await fifthTopic.sendAndAwaitReply(`/bind ${fifthFolder}`, `Bound to \`${fifthFolder}\``);
    // The plain stream: no request, so the turn ends with its text. A turn that answers through `answer_request` ends only after
    // its answer — posted below the turn's last text, which therefore has landed by then — so its last text could never still be
    // on its round trip when the next prompt goes out.
    await fifthTopic.sendAndAwaitReply('/verbosity stream', 'This topic shows: Stream only');
    await fifthTopic.sendAndAwaitReply('/claude', 'ready in');

    // From the first held send on, every later send to the topic waits behind it (one send at a time per topic): so nothing
    // below waits for a message of this topic until the gates open — only for the bot's console and the fake agent's log.
    const firstTextGate = createGate();
    fakeTelegram.holdNextResponse('sendMessage', firstTextGate.whenOpen, (payload) => String(payload.text) === firstTurnText);
    fakeTelegram.pushOperatorMessage(fifthTopicThreadId, 'SLOW-1 first question');
    const isStatusFrameOfTopic = (payload: Record<string, unknown>): boolean => payload.message_thread_id === fifthTopicThreadId && String(payload.text).startsWith('🔧');
    // No wait for the turn's «🔧» status frame: in the plain stream the turn's text ends the turn in the same read of the CLI's
    // output, and a status line that text replaced before it was shown is never created.
    // The turn has ended and its last text is ON the round trip — the call reached the Bot API, whose response is held —
    // before the next prompt goes out: that send finishing after the prompt is what used to spend the prompt's mark.
    await getCharness().waitFor('the first turn\'s last text on its Bot API round trip', agentStartTimeoutMs, () => fakeTelegram.listCalls('sendMessage').some((call) => call.payload.message_thread_id === fifthTopicThreadId && String(call.payload.text) === firstTurnText));
    const streamOutputLines = (): number => getCharness().output.split('\n').filter((line) => line.startsWith(`[Bot] output ${group.id}:${fifthTopicThreadId} `) && line.includes('Working on ')).length;
    // The second turn's status frame is slow too, so nothing on screen marks the boundary when its text arrives.
    const secondStatusGate = createGate();
    fakeTelegram.holdNextResponse('sendMessage', secondStatusGate.whenOpen, isStatusFrameOfTopic);

    fakeTelegram.pushOperatorMessage(fifthTopicThreadId, 'SLOW-2 second question');
    await getCharness().waitFor('the second turn\'s text queued', agentStartTimeoutMs, () => streamOutputLines() >= 2);
    firstTextGate.open();
    secondStatusGate.open();

    const listTexts = (): string[] => fifthTopic.listMessages().map((message) => message.text);
    await getCharness().waitFor('the second turn\'s text in the topic', agentStartTimeoutMs, () => listTexts().some((text) => text.includes(secondTurnText)));
    assert.ok(listTexts().some((text) => text.startsWith(secondTurnText)), 'the second turn\'s text opens a message of its own');
    assert.deepEqual(listTexts().filter((text) => text.includes('SLOW-1') && text.includes('SLOW-2')), [], 'no message holds both turns: the second turn\'s text is not an edit of the first turn\'s');
  });

  it('with an EMPTY list and three signed-in accounts, the topic that hits its limit continues on the account whose weekly window resets soonest — not the one with the most headroom', async () => {
    const hoursAhead = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString();
    for (const [topic, folder] of [[sixthTopic, sixthFolder], [seventhTopic, seventhFolder], [eighthTopic, eighthFolder]] as const) {
      await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
      await topic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    }
    // The previous steps leave the agents of the fifth topic answering; a restart inside a turn is another scenario.
    await getCharness().waitFor('the fifth topic\'s agent to end its last turn', replyTimeoutMs, () => checkIsAgentIdle(fifthTopicThreadId));
    writeIntoRunningInstance(getLayout(), () => createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: soonestResetAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') }));
    await restartWithState((persisted) => {
      delete persisted.claudeAutoSwitchOnLimitEnabled;
      persisted.fallbackChain = [];
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        [soonestResetAccount]: { createdAt: new Date().toISOString(), loggedIn: true, email: 'spare@example.com', subscriptionType: 'max' },
      };
      // No leftover mark or reading of the earlier steps: every figure below comes from the agents' frames.
      for (const profile of Object.values(persisted.claudeProfiles)) {
        delete profile.limitedUntil;
        delete profile.usage;
      }
      persisted.claudeProfileOverrides = {
        ...persisted.claudeProfileOverrides,
        [`${group.id}:${seventhTopicThreadId}`]: takeoverAccount,
        [`${group.id}:${eighthTopicThreadId}`]: soonestResetAccount,
      };
    });
    // «work» has the most headroom and the latest reset, «spare» the least headroom and the soonest reset.
    const windows: FakeClaudeUsageWindows = {
      [exhaustedAccount]: { sessionPercent: 10, sessionResetsAt: hoursAhead(3), weeklyPercent: 50, weeklyResetsAt: hoursAhead(72) },
      [takeoverAccount]: { sessionPercent: 20, sessionResetsAt: hoursAhead(3), weeklyPercent: 10, weeklyResetsAt: hoursAhead(6 * 24) },
      [soonestResetAccount]: { sessionPercent: 30, sessionResetsAt: hoursAhead(3), weeklyPercent: 70, weeklyResetsAt: hoursAhead(24) },
    };
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeUsageWindowsFileName), JSON.stringify(windows));

    // The topic that will hit the limit gets its session first: the other accounts' figures must be less than a minute old
    // when the limit lands (the bot re-reads an older one, and with no sign-in to read it marks it stale).
    await sixthTopic.sendAndAwaitReply('/claude', 'ready in');
    await seventhTopic.sendAndAwaitReply('/claude', 'ready in');
    await eighthTopic.sendAndAwaitReply('/claude', 'ready in');
    fakeTelegram.pushOperatorMessage(seventhTopicThreadId, 'USAGE-1 report your windows');
    fakeTelegram.pushOperatorMessage(eighthTopicThreadId, 'USAGE-2 report your windows');
    const checkIsReportedByStream = (account: string): boolean => {
      const usage = readPersistedState(getLayout()).claudeProfiles?.[account]?.usage;
      return usage?.source === 'stream' && usage.isStale !== true;
    };
    await getCharness().waitFor('the other two accounts\' windows to reach the bot', agentStartTimeoutMs, () => checkIsReportedByStream(takeoverAccount) && checkIsReportedByStream(soonestResetAccount));

    askAgentToHitTheLimit(sixthTopicThreadId, 'LIM-10');
    const notice = await sixthTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.equal(
      notice.text,
      `🔁 Account «${exhaustedAccountName}» hit its usage limit — this topic continues on «${soonestResetAccount}». The limit resets ${getResetClock(resetsAtIso)}. Switch: /limits`,
      'the soonest weekly reset wins over the headroom of «work»',
    );
    await getCharness().waitFor('the conversation to continue under the soonest-reset account', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'LIM-10').length === 2);
    assert.equal(getLaunchOfTurn(getLayout(), 'LIM-10', 0).claudeConfigDir, null, 'the limit was hit on the first account');
    assert.equal(getLaunchOfTurn(getLayout(), 'LIM-10', 1).claudeConfigDir, getAccountConfigDir(getLayout(), soonestResetAccount), 'the conversation continues under the soonest-reset account');
    assert.equal(listSwitchNotices(sixthTopic).length, 1);
    await assertOnceSaved(() => {
      const profiles = readPersistedState(getLayout()).claudeProfiles;
      assert.equal(profiles?.[takeoverAccount]?.limitedUntil, undefined, 'the account it did not take is not marked');
      assert.equal(profiles?.[exhaustedAccount]?.limitedUntil, resetsAtIso, 'the exhausted account is marked until the reset the error named');
    });
  });

  it('/status names the account the topic runs on and its windows from the agent\'s frames, in the very words of its /limits entry', async () => {
    // The eighth topic runs on «spare», whose windows reached the bot as its agent's `rate_limit_event` frame (the step before).
    const status = await eighthTopic.sendAndAwaitReply('/status', 'Account:');
    const accountBlock = status.text.split('\n\n').find((block) => block.startsWith('👤 Account: '));
    assert.ok(accountBlock, status.text);
    const [accountLine, usageLine, ...rest] = accountBlock.split('\n');
    assert.equal(accountLine, `👤 Account: ${soonestResetAccount} — spare@example.com, personal max`);
    assert.match(usageLine, /^ {4}⏱ 5h 30% 🔄 in \d+h · week 70% /, status.text);
    assert.deepEqual(rest, [], 'no limit mark, no hint: the account has room');
    const board = await openBoard(eighthTopic, eighthTopicThreadId);
    const entry = board.message.text.split('\n\n').find((block) => block.startsWith(`${soonestResetAccount} — `));
    assert.equal(usageLine.trimStart(), entry?.slice(`${soonestResetAccount} — `.length), `the /limits entry: ${board.message.text}`);
  });

  it('a pick on /limits while the account the bot moved to is still starting: the interrupted turn goes on on the picked account, once, and the last notice names that account', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: null }];
    });
    const sparePath = getAccountConfigDir(getLayout(), soonestResetAccount);
    fakeTelegram.pushOperatorMessage(sixthTopicThreadId, 'PICK-1 please carry on');
    await getCharness().waitFor('a turn on the third account', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'PICK-1').length === 1);
    const sessionId = getLaunchSessionId(getLaunchOfTurn(getLayout(), 'PICK-1', 0).argv) ?? '';
    assert.equal(getLaunchOfTurn(getLayout(), 'PICK-1', 0).claudeConfigDir, sparePath);

    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    let launchesBefore = getSessionLaunches(getLayout()).length;
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeSlowStartOnceFileName), slowStartMs.toString());
    askAgentToHitTheLimit(sixthTopicThreadId, 'LIM-16');
    await waitForSessionRespawn(getCharness(), getLayout(), 'the bot to move the topic to the second account', getAccountConfigDir(getLayout(), takeoverAccount), sessionId, launchesBefore);
    const board = await openBoard(sixthTopic, sixthTopicThreadId);
    launchesBefore = getSessionLaunches(getLayout()).length;
    await sixthTopic.tapAndAwaitAnswer(board.message, board.rowData(soonestResetAccount));
    await waitForSessionRespawn(getCharness(), getLayout(), 'the session back under the third account', sparePath, sessionId, launchesBefore);
    await getCharness().waitFor('the interrupted turn to go on on the picked account', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > continuePromptsBefore);
    // A turn of the operator's own after it: whatever else the two moves had to send came before.
    fakeTelegram.pushOperatorMessage(sixthTopicThreadId, 'PICK-2 please carry on');
    await getCharness().waitFor('the operator\'s next turn', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'PICK-2').length === 1);
    const lastLaunch = getSessionLaunches(getLayout()).at(-1);
    assert.equal(lastLaunch?.claudeConfigDir, sparePath);
    assert.deepEqual(listContinuePrompts(getLayout()).slice(continuePromptsBefore).map((prompt) => prompt.pid), [lastLaunch?.pid], 'told to go on once, on the picked account');
    assert.equal(getAgentTurns(getLayout(), 'PICK-2')[0].pid, lastLaunch?.pid);
    assert.equal(listSwitchNotices(sixthTopic).at(-1)?.text, `🔁 A usage limit was reached — this topic continues on Claude «${soonestResetAccount}». Switch: /limits`, 'back on the account that hit the limit');
  });

  it('a pick a moment earlier, while the process that hit the limit is still ending: nothing runs on the account the bot chose, the turn goes on once on the picked one, and the notice names it', async () => {
    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const oldPid = getSessionLaunches(getLayout()).at(-1)?.pid;
    const exitDelayPath = path.join(getLayout().fakeStateDir, fakeClaudeExitFlushDelayFileName);
    fs.writeFileSync(exitDelayPath, slowExitMs.toString());
    askAgentToHitTheLimit(sixthTopicThreadId, 'LIM-17');
    await getCharness().waitFor('the bot to stop the process for the move', agentStartTimeoutMs, () =>
      readJsonLines<{ pid: number }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.stopSignals)).some((record) => record.pid === oldPid));
    fs.rmSync(exitDelayPath);
    await sixthTopic.sendAndAwaitReply('/accounts use default', `Claude account for this topic: ${exhaustedAccountName}`);
    await getCharness().waitFor('the interrupted turn to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > continuePromptsBefore);
    fakeTelegram.pushOperatorMessage(sixthTopicThreadId, 'PICK-3 please carry on');
    await getCharness().waitFor('the operator\'s next turn', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'PICK-3').length === 1);
    const launches = getSessionLaunches(getLayout()).slice(launchesBefore);
    assert.deepEqual(launches.map((launch) => launch.claudeConfigDir), [null], 'one new process, on the picked account');
    assert.deepEqual(listContinuePrompts(getLayout()).slice(continuePromptsBefore).map((prompt) => prompt.pid), [launches[0].pid], 'told to go on once, on the picked account');
    assert.equal(
      listSwitchNotices(sixthTopic).at(-1)?.text,
      `🔁 Account «${soonestResetAccount}» hit its usage limit — this topic continues on «${exhaustedAccountName}». The limit resets ${getResetClock(resetsAtIso)}. Switch: /limits`,
      'the account that hit the limit, not the one the bot was moving to',
    );
  });

  /**
   * Put the topic back on the third account. The bot has read the end of the last turn first: until then the agent works to it, the pick is
   * put off to that end, and a restart of the bot that comes earlier takes the process over on the old account. An agent at rest is on the
   * picked account by the time the bot replies.
   */
  async function pickAccountOfRestingAgent(): Promise<void> {
    await getCharness().waitFor('the bot to read the end of the topic\'s last turn', replyTimeoutMs, () => checkIsTurnEndRead(sixthTopicThreadId));
    const reply = await sixthTopic.sendAndAwaitReply(`/accounts use ${soonestResetAccount}`, `Claude account for this topic: ${soonestResetAccount}`);
    assert.ok(reply.text.includes('restarted under it'), reply.text);
  }

  /** Put the topic back on the third account, on no model of its own and with a turn there, and make the bot's one rung bring a model. */
  async function prepareRungWithModel(label: string): Promise<string> {
    await pickAccountOfRestingAgent();
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: 'sonnet' }];
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
    });
    fakeTelegram.pushOperatorMessage(sixthTopicThreadId, `${label} please carry on`);
    await getCharness().waitFor('a turn on the third account', agentStartTimeoutMs, () => getAgentTurns(getLayout(), label).length === 1);
    const launch = getLaunchOfTurn(getLayout(), label, 0);
    assert.equal(launch.claudeConfigDir, getAccountConfigDir(getLayout(), soonestResetAccount));
    return getLaunchSessionId(launch.argv) ?? '';
  }

  it('/model sent while the bot moves the topic to an account with a model of its own in the list: the person\'s model stands', async () => {
    const sessionId = await prepareRungWithModel('PICK-5');
    const takeoverPath = getAccountConfigDir(getLayout(), takeoverAccount);
    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    const launchesBefore = getSessionLaunches(getLayout()).length;
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeSlowStartOnceFileName), slowStartMs.toString());
    askAgentToHitTheLimit(sixthTopicThreadId, 'LIM-19');
    await waitForSessionRespawn(getCharness(), getLayout(), 'the bot to move the topic to the second account', takeoverPath, sessionId, launchesBefore);
    fakeTelegram.pushOperatorMessage(sixthTopicThreadId, '/model opus');
    await getCharness().waitFor('the interrupted turn to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > continuePromptsBefore);
    await getCharness().waitFor('the model to be the topic\'s own', replyTimeoutMs, () => readPersistedState(getLayout()).topicChoices?.[`${group.id}:${sixthTopicThreadId}`]?.claudeModel === 'opus');
    fakeTelegram.pushOperatorMessage(sixthTopicThreadId, 'PICK-6 please carry on');
    await getCharness().waitFor('the operator\'s next turn', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'PICK-6').length === 1);
    const launch = getLaunchOfTurn(getLayout(), 'PICK-6', 0);
    assert.deepEqual(getFlagValues(launch.argv, '--model'), ['opus'], 'the person\'s model, not the one of the list');
    assert.equal(launch.claudeConfigDir, takeoverPath, 'on the account the bot moved to');
    assert.deepEqual(listContinuePrompts(getLayout()).slice(continuePromptsBefore).map((prompt) => prompt.pid), [launch.pid], 'told to go on once');
    assert.equal(readPersistedState(getLayout()).claudeModelRuns?.[`${group.id}:${sixthTopicThreadId}`], undefined, 'nothing stands over the person\'s model');
  });

  it('an account picked while the bot is posting its notice does not get the model the list names for another account', async () => {
    await sixthTopic.sendAndAwaitReply('/model fable', 'fable');
    await prepareRungWithModel('PICK-7');
    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    let releaseNotice = (): void => {};
    fakeTelegram.holdNextResponse('sendMessage', new Promise<void>((resolve) => { releaseNotice = resolve; }), (payload) => payload.message_thread_id === sixthTopicThreadId && String(payload.text).startsWith('🔁'));
    const noticesBefore = listSwitchNotices(sixthTopic).length;
    try {
      askAgentToHitTheLimit(sixthTopicThreadId, 'LIM-20');
      await getCharness().waitFor('the switch notice', agentStartTimeoutMs, () => listSwitchNotices(sixthTopic).length > noticesBefore);
      const launchesBefore = getSessionLaunches(getLayout()).length;
      fakeTelegram.pushOperatorMessage(sixthTopicThreadId, '/accounts use default');
      await getCharness().waitFor('the picked account\'s process', agentStartTimeoutMs, () => getSessionLaunches(getLayout()).slice(launchesBefore).some((launch) => launch.claudeConfigDir === null));
    } finally {
      releaseNotice();
    }
    await getCharness().waitFor('the interrupted turn to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > continuePromptsBefore);
    fakeTelegram.pushOperatorMessage(sixthTopicThreadId, 'PICK-8 please carry on');
    await getCharness().waitFor('the operator\'s next turn', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'PICK-8').length === 1);
    const launch = getLaunchOfTurn(getLayout(), 'PICK-8', 0);
    assert.equal(launch.claudeConfigDir, null, 'the picked account');
    assert.deepEqual(getFlagValues(launch.argv, '--model'), ['fable'], 'on the topic\'s own model');
    assert.deepEqual(listContinuePrompts(getLayout()).slice(continuePromptsBefore).map((prompt) => prompt.pid), [launch.pid], 'told to go on once, on the picked account');
  });

  it('auto switch OFF: a tap on «🔁 Switch to …», and General removes that account while it is starting: the turn goes on once on the account for all topics, and the notice loses its button and names that account', async () => {
    await pickAccountOfRestingAgent();
    await restartWithState((persisted) => {
      persisted.claudeAutoSwitchOnLimitEnabled = false;
      persisted.fallbackChain = [{ backend: 'claude', profile: takeoverAccount, model: null }];
      for (const profile of Object.values(persisted.claudeProfiles ?? {})) delete profile.limitedUntil;
    });
    const listOffers = (message: FakeTelegramMessage): string[] => sixthTopic.getKeyboardLabels(message).flat().filter((label) => label.startsWith(offerButtonStart));
    askAgentToHitTheLimit(sixthTopicThreadId, 'LIM-18');
    const offer = await sixthTopic.waitForMessage('the limit notice with the switch offer', (message) => listOffers(message).length > 0);
    const sessionId = getLaunchSessionId(getLaunchOfTurn(getLayout(), 'LIM-18', 0).argv);
    // By conversation: other topics leave the removed account too.
    const listLaunches = () => getSessionLaunches(getLayout()).filter((launch) => getLaunchSessionId(launch.argv) === sessionId);
    const launchesBefore = listLaunches().length;
    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeSlowStartOnceFileName), slowStartMs.toString());
    fakeTelegram.pushCallback(offer.message_id, sixthTopic.getKeyboardData(offer).flat()[0]);
    await getCharness().waitFor('the offered account\'s process', agentStartTimeoutMs, () => listLaunches().length === launchesBefore + 1);
    await general.sendAndAwaitReply(`/accounts remove ${takeoverAccount}`, `Claude account «${takeoverAccount}» removed.`);
    await getCharness().waitFor('the notice to lose its button', replyTimeoutMs, () => listOffers(offer).length === 0);
    assert.match(offer.text, /«spare» hit its usage limit — this topic continues on «Main»/);
    await getCharness().waitFor('the interrupted turn to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > continuePromptsBefore);
    fakeTelegram.pushOperatorMessage(sixthTopicThreadId, 'PICK-4 please carry on');
    await getCharness().waitFor('the operator\'s next turn', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'PICK-4').length === 1);
    const launches = listLaunches().slice(launchesBefore);
    assert.deepEqual(launches.map((launch) => launch.claudeConfigDir), [getAccountConfigDir(getLayout(), takeoverAccount), null]);
    assert.deepEqual(listContinuePrompts(getLayout()).slice(continuePromptsBefore).map((prompt) => prompt.pid), [launches[1].pid], 'told to go on once, on the account for all topics');
  });
});
