/**
 * @description A Claude account billed to a Claude Console organization's API credits, at PROCESS level: the BUILT
 * charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of
 * `telegramE2e/fakeTelegram.ts` and the fake `claude` (`jiraE2e/fakeClaude.ts`), which logs every launch (argv, the
 * config directory = the account, the NAMES of its environment) and emulates `claude auth login` / `auth status`.
 * The machine sends Claude Code through a gateway: the bot's OWN environment carries its credentials (`ANTHROPIC_AUTH_TOKEN`,
 * `ANTHROPIC_API_KEY`), the user's `~/.claude/settings.json` its address. The main account's sessions keep all of it and `/accounts`
 * says so; an added account's sign-in and sessions never see the credentials, and its sessions' settings carry Anthropic's own address
 * over the file's (every other variable and file: `claudeSignInEnvironment.test.ts`). The test plays
 * the operator in one bound topic. One flow, in order:
 *
 *   boot → the instance zone is UTC, the topic is bound and its agent started on the subscription (`default`)
 *   → «➕ Claude API account» asks for a name; the answer creates the account and runs `claude auth login --console`
 *     in ITS directory; the link reaches the topic, the pasted code is deleted, and the bot confirms with the email
 *     and the Console organization; `/accounts` shows the account as `💳 API · pay per use`
 *   → a tap on it moves the topic: the session is re-spawned under the account's directory, the confirmation says
 *     every request is billed
 *   → an account holding a PASTED key (its folder and key seeded into the running bot, its record while the bot is
 *     down: a key cannot be checked offline) is probed WITH its `apiKeyHelper` and launched with ONE settings file of its own — the PreCompact hook and the helper — whose
 *     helper really yields the key; the key is in no settings file, no wrapper script and not in `state.json`;
 *     `/status` marks the account `💳 API`
 *   → spend: a turn on the subscription (its figure is notional and never counted), then a limit there moves the topic
 *     to the API account INCLUDED in the chain with switching ON — the «switched» notice says it bills per request —
 *     and its next turn counts only its own cost, not the conversation's total; the agent then dies without its exit
 *     flush, so the resume restores the conversation's OLDER saved total — the next turn still counts only itself;
 *     `/status` and `/accounts` show it
 *   → its credits run out («Credit balance is too low») with switching ON and a subscription in the chain: one
 *     notice says the credits are used up, the topic moves to the subscription at once, the account is marked out of
 *     credits (💸 in `/limits_autoswitch`), and NO wait for a reset is armed
 *   → out of credits again, and the operator picks a third account while the bot is posting that notice: the work goes on there, once
 *   → the operator picks the account again (that ends the mark) and its credits run out with nothing to switch to and
 *     nothing that comes back at a known time: the notice alone — no wait, no hourly retry; `/status` says 💸
 *   → with the subscription limited until a known instant, the credits run out again: the topic waits for THAT reset
 *     and resumes on the subscription (the armed wait names it), never on the exhausted account
 *   → requests on, the credits run out on the operator's request, then a scheduled run hits the same balance: no second
 *     notice in the topic, and the run's request is answered too and no longer woken
 *   → an API account's own screen has the one 🔑 of every account, and it is the Console sign-in again
 *   → a sign-in whose `claude auth status` answers in 8 s (a loaded host) still ends signed in at once: the bot waits 20 s for it
 *
 * What the unit tests cover instead: the key paste in the sign-in (`agentLogin.test.ts`), its check and storage
 * (`claudeAccounts.test.ts`, `claudeApiAccount.test.ts`), the trace redaction (`claudeApiAccount.test.ts`).
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is
 * stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { claudeOwnAddress } from '../utils/claudeSignInEnvironment';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeApiErrorOnceFileName, fakeClaudeAuthStatusDelayFileName, fakeClaudeExitFlushDelayFileName, fakeClaudeLoginUrl, fakeTurnCostUsd, getFlagValues, getLaunchSessionId } from './jiraE2e/fakeClaudeContract';
import { readLaunchSettings } from './jiraE2e/fakeClaudeLaunch';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  IsolatedCharness,
  listTmuxSessions,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import {
  assertOnceSaved,
  computeResetsAtIso,
  getAccountConfigDir,
  getAgentTurns,
  getAllLaunches,
  getSessionLaunches,
  getStatePath,
  listContinuePrompts,
  readPersistedState,
  restartCharnessWithState,
  startCharnessOnInstance,
  waitForSessionRespawn,
  type FakeLaunch,
  type PersistedState,
} from './e2e/fallbackFlowKit';
import { claudeLaunchSettingsFileStems, getClaudeLaunchSettingsFileName } from '../utils/claudeCompactHook';
import { claudeFullAutoCompactWindowTokens } from '../utils/claudeAutoCompactWindow';
import type { OpenRequestState } from '../requests/types';
import type { ScheduleRecord } from '../scheduler/types';
import { claudeProfileLaunchSettingsFileStems, createClaudeProfileLayout, writeClaudeProfileApiKey } from '../utils/claudeProfiles';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 121;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const folder = 'api-billed';
/** The account signed in through the (fake) Console login, and the one seeded with a pasted key. */
const consoleAccount = 'console';
const keyAccount = 'credits';
/** An account whose sign-in ends while `claude auth status` answers slowly. */
const slowLabel = 'Slow';
const slowAccount = 'slow';
/** Over the old 5 s probe wait, well under the 20 s one. */
const slowAuthStatusDelayMs = 8_000;
/** A key of the bot's OWN environment, the gateway's (Anthropic's own begin with `sk-ant-` and are dropped): only the main account's sessions get it. Never a real key. */
const botEnvApiKey = `gateway-key-${'b'.repeat(40)}`;
/** The gateway's credentials in the bot's OWN environment, both made up. */
const botEnvGateway = { ANTHROPIC_AUTH_TOKEN: 'fake-gateway-token', ANTHROPIC_API_KEY: botEnvApiKey };
/** Its address, in the user's Claude Code settings: loopback, nobody calls it. */
const gatewayAddress = 'http://127.0.0.1:9';
/** The key the seeded account holds. Never a real key. */
const pastedApiKey = `sk-ant-api03-${'p'.repeat(40)}`;
const pastedCode = 'fake-console-code-4711';
/** What Claude Code says when a request is refused for a used-up balance. */
const creditBalanceError = 'Credit balance is too low';
/** The topic's key in `state.json`. */
const topicKey = `${group.id}:${topicThreadId}`;

const replyTimeoutMs = 20 * 1000;
/** How long after the restart the seeded scheduled run fires: room for the restart and the first refused turn. */
const seededRunDelayMs = 45 * 1000;
const agentStartTimeoutMs = 60 * 1000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let general: TopicDriver;
let topic: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
/** The topic's conversation — it must follow the topic onto every account. */
let sessionId = '';

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

/** The fake ends the NEXT turn on «Credit balance is too low»; the labelled message starts that turn. */
function runOutOfCredits(label: string): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), creditBalanceError);
  fakeTelegram.pushOperatorMessage(topicThreadId, `${label} please carry on`);
}

/** The bot's «credits used up» notices in the topic. */
function listBalanceNotices(): string[] {
  return topic.listMessages().map((message) => message.text).filter((text) => text.startsWith('💸'));
}

/** The topic's open request of `originKind` (`message`: the operator's, `scheduledRun`: the scheduler's). */
function findOpenRequest(originKind: OpenRequestState['origin']['kind']): OpenRequestState | undefined {
  const requests = Object.values((readPersistedState(getLayout()).openRequests ?? {}) as Record<string, OpenRequestState>);
  return requests.find((request) => request.origin.kind === originKind);
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

/** `launch` ran without the credentials of the machine's gateway. */
function assertNoGateway(launch: FakeLaunch | undefined, what: string): void {
  for (const name of Object.keys(botEnvGateway)) assert.ok(launch?.envNames?.includes(name) === false, `${what} never sees the machine's ${name}`);
}

/** `launch`'s settings send the account's sign-in to Anthropic, over the address of the user's settings file. */
function assertOwnAddress(launch: FakeLaunch | undefined): void {
  const settings = JSON.stringify(readLaunchSettings(launch?.argv ?? []));
  assert.ok(settings.includes(JSON.stringify({ ANTHROPIC_BASE_URL: claudeOwnAddress })), `the launch's settings carry Anthropic's own address: ${settings}`);
}

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), edit);
}

/**
 * Run `read` on something the bot may remove while the scan is under way: a gone file or folder (ENOENT) is `whenGone` - it holds nothing any more - and any other failure is still one. The bot writes `state.json`
 * through a `.state.json.tmp-*` that it renames at once, so a listing meets that temp file and a read a moment later does not.
 */
function readIfPresent<Result>(read: () => Result, whenGone: Result): Result {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return whenGone;
    throw error;
  }
}

/**
 * Every REGULAR file under `dir`, recursively (the key must be in none of the bot's own files but the account's key
 * file). Links are not followed, and a FIFO (a session's stdin) is never opened — reading one would block.
 */
function listFilesRecursively(dir: string): string[] {
  const entries = readIfPresent(() => fs.readdirSync(dir, { withFileTypes: true }), []);
  return entries.flatMap((entry) => {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFilesRecursively(entryPath);
    return entry.isFile() ? [entryPath] : [];
  });
}

describe('An account billed to API credits end to end: built charness, fake Bot API, fake claude', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-apibill-', [folder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();
    const userSettingsPath = path.join(layout.instanceHome, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(userSettingsPath), { recursive: true });
    fs.writeFileSync(userSettingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: gatewayAddress } }));
    writeInstanceEnvFile(layout, {
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
      ...botEnvGateway,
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

  it('boots, sets the instance zone to UTC, binds the topic and starts its agent on the main account, which keeps the machine\'s gateway', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await general.sendAndAwaitReply('/timezone UTC', 'Timezone: UTC');
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    await getCharness().waitFor('the first session launch', agentStartTimeoutMs, () => getSessionLaunches(getLayout()).length === 1);
    const [launch] = getSessionLaunches(getLayout());
    assert.equal(launch.claudeConfigDir, null, 'the default account');
    for (const name of Object.keys(botEnvGateway)) assert.ok(launch.envNames?.includes(name), `the main account keeps the machine's ${name}`);
    assert.deepEqual(getFlagValues(launch.argv, '--settings'), [path.join(getLayout().dataDir, getClaudeLaunchSettingsFileName(claudeLaunchSettingsFileStems.withBotSkills, { tokens: claudeFullAutoCompactWindowTokens, perModelTokens: {} }))], 'the shared settings of a json-stream launch with idle compaction on (the default)');
    sessionId = getLaunchSessionId(launch.argv) ?? '';
    assert.ok(sessionId);
  });

  it('«➕ Claude API account» creates the account and signs it in to the Claude Console in its own directory; the code message is deleted', async () => {
    const screen = await topic.openAccounts((message) => message.text.includes('This topic runs on'));
    await topic.tapAndAwaitAnswer(screen, 'acct_addmenu');
    await topic.waitForMessageText('the ➕ service menu', screen, (text) => text.startsWith('➕ Add an account — which service?'));
    assert.ok(topic.getKeyboardData(screen).some((row) => row.includes('acct_addapi')), 'the service menu offers the API account');
    await topic.tapAndAwaitAnswer(screen, 'acct_addapi');
    await topic.waitForMessage('the name question', (message) => message.text.includes('Name for the new API account'));
    await topic.sendAndAwaitReply(consoleAccount, `API account ${consoleAccount} created`);
    const link = await topic.waitForMessage('the Console sign-in link', (message) => message.text.includes(fakeClaudeLoginUrl));
    assert.match(link.text, new RegExp(`Claude Console for API account ${consoleAccount}`));
    assert.match(link.text, /sk-ant-api/, 'the link message offers a pasted key instead');

    const consoleDir = getAccountConfigDir(getLayout(), consoleAccount);
    const login = getAllLaunches(getLayout()).find((launch) => launch.argv.includes('login'));
    assert.deepEqual(login?.argv, ['auth', 'login', '--console'], 'the Console login, never the subscription');
    assert.equal(login?.claudeConfigDir, consoleDir, 'into the account\'s own directory');
    assertNoGateway(login, 'the sign-in');

    const deletesBefore = fakeTelegram.listCalls('deleteMessage').length;
    const codeMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, pastedCode);
    const confirmation = await topic.waitForMessage('the sign-in confirmation', (message) => message.text.includes(`API account ${consoleAccount} signed in`));
    assert.match(confirmation.text, /ops@example\.com — Claude Console organization Example Org/);
    assert.ok(
      fakeTelegram.listCalls('deleteMessage').slice(deletesBefore).some((call) => Number(call.payload.message_id) === codeMessageId),
      'the code message is deleted',
    );
    const record = readPersistedState(getLayout()).claudeProfiles?.[consoleAccount];
    assert.equal(record?.billing, 'api');
    assert.equal(record?.loggedIn, true);

    const after = await topic.openAccounts((message) => message.text.includes('This topic runs on'));
    assert.match(after.text, new RegExp(`• ${consoleAccount} — ops@example\\.com, 💳 API · pay per use`));
    assert.ok(topic.getKeyboardLabels(after).flat().includes(`Claude · ${consoleAccount} · ops@example.com 💳`));
    assert.equal(after.text.split('This machine sets ANTHROPIC_AUTH_TOKEN').length - 1, 1, 'said under the main account alone');
    assert.match(after.text, /\n\nℹ️ Added accounts go straight to Anthropic, not through the address in ANTHROPIC_BASE_URL\.\n\n/, 'the added one goes around the gateway');
  });

  it('a tap on the API account moves the topic onto it, same conversation, and says every request is billed', async () => {
    const screen = await topic.openAccounts((message) => message.text.includes('This topic runs on'));
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const answer = await topic.tapAndAwaitAnswer(screen, `acct_use_${consoleAccount}`);
    // A toast holds 200 characters: the whole answer, not a cut one; that the account goes around the gateway is on the screen.
    assert.equal(answer, `✅ Claude account for this topic: ${consoleAccount}. The running session was restarted under it — same conversation.\n💳 This account is billed per request (API credits).`);
    const consoleDir = getAccountConfigDir(getLayout(), consoleAccount);
    await waitForSessionRespawn(getCharness(), getLayout(), 'the session under the API account', consoleDir, sessionId, launchesBefore);
    const launch = getSessionLaunches(getLayout()).at(-1);
    assertNoGateway(launch, 'the session of an added account');
    assertOwnAddress(launch);
  });

  it('an account holding a pasted key is probed and launched with ONE settings file of its own whose helper yields the key; the key is in no file of the bot but its own', async () => {
    const keyDir = getAccountConfigDir(getLayout(), keyAccount);
    writeIntoRunningInstance(getLayout(), () => createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: keyAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') }));
    writeIntoRunningInstance(getLayout(), () => writeClaudeProfileApiKey(keyDir, pastedApiKey));
    await restartWithState((persisted) => {
      persisted.claudeProfiles = { ...persisted.claudeProfiles, [keyAccount]: { createdAt: new Date().toISOString(), loggedIn: true, billing: 'api' } };
    });

    const launchesBefore = getSessionLaunches(getLayout()).length;
    const allLaunchesBefore = getAllLaunches(getLayout()).length;
    const picked = await topic.sendAndAwaitReply(`/accounts use ${keyAccount}`, `Claude account for this topic: ${keyAccount}`);
    assert.match(picked.text, /\nℹ️ This account goes straight to Anthropic, not through the address in ANTHROPIC_BASE_URL\.$/, 'a typed pick has no screen beside it: its answer says so');
    const probe = getAllLaunches(getLayout()).slice(allLaunchesBefore).find((launch) => launch.argv.includes('status') && launch.claudeConfigDir === keyDir);
    // Named in full on a failure: every launch since, and the bot's own lines about a probe that gave no status — a probe
    // killed by its timeout before the fake logged its launch reads differently from one under the wrong directory.
    const probeLines = getCharness().output.split('\n').filter((line) => line.startsWith('[accounts] the auth status probe'));
    assert.ok(probe, `the account was probed under its directory; launches since: ${JSON.stringify(getAllLaunches(getLayout()).slice(allLaunchesBefore).map((launch) => ({ argv: launch.argv, claudeConfigDir: launch.claudeConfigDir })))}; the bot's probe lines: ${JSON.stringify(probeLines)}`);
    assert.equal(probe?.isHelperKeyPlausible, true, 'the probe carries the account\'s apiKeyHelper');

    await waitForSessionRespawn(getCharness(), getLayout(), 'the session under the key account', keyDir, sessionId, launchesBefore);
    const launch = getSessionLaunches(getLayout()).at(-1);
    const settingsPath = path.join(keyDir, getClaudeLaunchSettingsFileName(claudeProfileLaunchSettingsFileStems.withBotSkills, { tokens: claudeFullAutoCompactWindowTokens, perModelTokens: {} }));
    assert.deepEqual(getFlagValues(launch?.argv ?? [], '--settings'), [settingsPath], 'ONE settings file, the account\'s own');
    assert.equal(launch?.isHelperKeyPlausible, true, 'its helper yields the key');
    assertNoGateway(launch, 'the session of the key account');
    assertOwnAddress(launch);
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.ok(settings.hooks?.PreCompact, 'the PreCompact hook rides the same file');
    assert.equal(settings.hooks?.SessionStart?.[0]?.matcher, 'compact', 'and so does the skills restore');
    assert.equal(launch?.launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens, 'and the full auto-compact window: the CLI reads it from that one file');

    const filesWithTheKey = listFilesRecursively(getLayout().dataDir).filter((file) => readIfPresent(() => fs.readFileSync(file, 'utf8'), '').includes(pastedApiKey));
    assert.deepEqual(filesWithTheKey, [path.join(keyDir, 'charness-api-key')], 'the key is in its own file only: not in settings, a wrapper script, state.json or a log');
    assert.ok(!fs.readFileSync(getStatePath(getLayout()), 'utf8').includes(botEnvApiKey));

    const status = await topic.sendAndAwaitReply('/status', 'Account:');
    assert.match(status.text, new RegExp(`^👤 Account: ${keyAccount} — [^\\n]*💳 API`, 'm'));
  });

  it('spend: a subscription turn is not counted; a limit moves the topic onto the included API account, whose notice says it bills, and each of its turns counts only itself — after a hard stop too', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: 'default', model: null }, { backend: 'claude', profile: keyAccount, model: null }];
      persisted.claudeAutoSwitchOnLimitEnabled = true;
    });
    let launchesBefore = getSessionLaunches(getLayout()).length;
    await topic.sendAndAwaitReply('/accounts use default', 'Claude account for this topic: Main');
    await waitForSessionRespawn(getCharness(), getLayout(), 'the session back on the subscription', null, sessionId, launchesBefore);
    fakeTelegram.pushOperatorMessage(topicThreadId, 'SPEND-1 please carry on');
    await getCharness().waitFor('the subscription turn to set the baseline', agentStartTimeoutMs, () =>
      readPersistedState(getLayout()).claudeCostBaselines?.[topicKey]?.totalCostUsd === fakeTurnCostUsd);
    // From here a stopped agent writes its running cost back into the transcript, as the real CLI does at exit.
    const exitFlushDelayPath = path.join(getLayout().fakeStateDir, fakeClaudeExitFlushDelayFileName);
    fs.writeFileSync(exitFlushDelayPath, '0');

    launchesBefore = getSessionLaunches(getLayout()).length;
    fakeTelegram.pushOperatorMessage(topicThreadId, `SPEND-2 [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(2)}] please carry on`);
    const switched = await topic.waitForMessage('the switch onto the API account', (message) => message.text.startsWith('🔁') && message.text.includes(keyAccount));
    assert.match(switched.text, new RegExp(`\\n💳 «${keyAccount}» is billed per request to the Claude Console API credits \\(\\$0\\.00 spent through the bot so far\\)\\.$`));
    await waitForSessionRespawn(getCharness(), getLayout(), 'the conversation to continue on the API account', getAccountConfigDir(getLayout(), keyAccount), sessionId, launchesBefore);
    await getCharness().waitFor('the API turn to be counted', agentStartTimeoutMs, () => readPersistedState(getLayout()).claudeProfiles?.[keyAccount]?.apiSpend !== undefined);
    const persisted = readPersistedState(getLayout());
    assert.equal(persisted.claudeProfiles?.[keyAccount]?.apiSpend?.totalUsd, fakeTurnCostUsd, 'its own turn only — the conversation\'s total is twice that');
    assert.equal(persisted.claudeCostBaselines?.[topicKey]?.totalCostUsd, 2 * fakeTurnCostUsd);
    assert.equal(persisted.claudeProfiles?.default?.apiSpend, undefined, 'a subscription never has spend');
    assert.ok(getAgentTurns(getLayout(), 'SPEND-1').length === 1);

    // The API account's agent dies with the bot down, without its exit flush: the resume restores the subscription
    // process's saved total, below the last one the bot saw — the turn is still counted from where the process started.
    fs.rmSync(exitFlushDelayPath, { force: true });
    const apiLaunch = getSessionLaunches(getLayout()).at(-1);
    assert.ok(apiLaunch, 'the API account\'s agent runs');
    await restartWithState(() => process.kill(apiLaunch.pid, 'SIGKILL'));
    fakeTelegram.pushOperatorMessage(topicThreadId, 'SPEND-3 please carry on');
    await getCharness().waitFor('the turn after the hard stop', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'SPEND-3').length === 1);
    await getCharness().waitFor('the turn after the hard stop to be counted', replyTimeoutMs, () =>
      readPersistedState(getLayout()).claudeProfiles?.[keyAccount]?.apiSpend?.totalUsd === 2 * fakeTurnCostUsd);

    const status = await topic.sendAndAwaitReply('/status', 'Account:');
    // The spend hangs under the account line in the /accounts wording (checked against /accounts just below), no line of its own;
    // below it, that this account goes around the machine's gateway.
    assert.match(status.text, new RegExp(`^👤 Account: ${keyAccount} — [^\\n]*\\n {4}💳 \\$0\\.50 spent since \\d{2}\\.\\d{2} · last turn \\$0\\.25\\nℹ️ This account goes straight to Anthropic, not through the address in ANTHROPIC_BASE_URL\\.$`, 'm'), status.text);
    assert.doesNotMatch(status.text, /API spend on|Switch: \/limits/, status.text);
    const screen = await topic.openAccounts((message) => message.text.includes('This topic runs on'));
    assert.match(screen.text, new RegExp(`${keyAccount} — [^\\n]*\\n {4}💳 \\$0\\.50 spent since \\d{2}\\.\\d{2} · last turn \\$0\\.25`));
  });

  it('credits used up with switching ON and a subscription in the chain: one notice, the topic moves at once, the account is marked, and no wait is armed', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: keyAccount, model: null }, { backend: 'claude', profile: 'default', model: null }];
      persisted.claudeAutoSwitchOnLimitEnabled = true;
      // The subscription's limit of the spend step is over: it can take the work over.
      delete persisted.claudeProfiles?.default?.limitedUntil;
    });
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const lastMessageId = topic.listMessages().at(-1)?.message_id ?? 0;
    runOutOfCredits('BAL-1');
    await topic.waitForMessage('the credits notice', (message) => message.text.startsWith('💸'));
    assert.match(listBalanceNotices()[0], new RegExp(`^💸 «${keyAccount}»: the API credits are used up \\(«Credit balance is too low»\\)\\. Waiting does not refill them`));
    assert.match(listBalanceNotices()[0], /\n💳 Spent through the bot on this account: \$0\.50 since \d{2}\.\d{2}\.$/, 'and what it spent');
    const switched = await topic.waitForMessage('the switch notice', (message) => message.message_id > lastMessageId && message.text.startsWith('🔁'));
    assert.match(switched.text, new RegExp(`«${keyAccount}» .*continues on «Main»`), '~/.claude is «Main» until renamed');
    await waitForSessionRespawn(getCharness(), getLayout(), 'the conversation to continue on the subscription', null, sessionId, launchesBefore);

    await assertOnceSaved(() => {
      const persisted = readPersistedState(getLayout());
      assert.ok(persisted.claudeProfiles?.[keyAccount]?.creditExhaustedAt, 'the account is marked out of credits');
      assert.equal(persisted.claudeProfiles?.[keyAccount]?.limitedUntil, undefined, 'no reset is invented for a balance');
      assert.equal(persisted.apiRetries?.[topicKey], undefined, 'no wait for a reset');
    });
    assert.ok(!topic.listMessages().some((message) => /Usage limit reached|will auto-resume/.test(message.text)), 'no wait notice');

    const chain = await topic.sendAndAwaitReply('/limits_autoswitch', 'Fallback models, top first');
    assert.ok(topic.getKeyboardLabels(chain).flat().some((label) => label === `1. Claude · ${keyAccount} 💸`), 'the rung says its credits are used up');
  });

  it('an account picked while the bot is still posting that the credits are used up: the work goes on there, once, not on the subscription from the list', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: keyAccount, model: null }, { backend: 'claude', profile: 'default', model: null }];
      persisted.claudeAutoSwitchOnLimitEnabled = true;
    });
    let launchesBefore = getSessionLaunches(getLayout()).length;
    await topic.sendAndAwaitReply(`/accounts use ${keyAccount}`, `Claude account for this topic: ${keyAccount}`);
    await waitForSessionRespawn(getCharness(), getLayout(), 'the session back on the API account', getAccountConfigDir(getLayout(), keyAccount), sessionId, launchesBefore);
    const listSwitchNotices = (): string[] => topic.listMessages().map((message) => message.text).filter((text) => text.startsWith('🔁'));
    const switchNoticesBefore = listSwitchNotices().length;
    const balanceNoticesBefore = listBalanceNotices().length;
    const continuePromptsBefore = listContinuePrompts(getLayout()).length;
    launchesBefore = getSessionLaunches(getLayout()).length;
    let releaseNotice = (): void => {};
    fakeTelegram.holdNextResponse('sendMessage', new Promise<void>((resolve) => { releaseNotice = resolve; }), (payload) => String(payload.text).startsWith('💸'));
    try {
      runOutOfCredits('BAL-PICK');
      await getCharness().waitFor('the credits notice', replyTimeoutMs, () => listBalanceNotices().length === balanceNoticesBefore + 1);
      fakeTelegram.pushOperatorMessage(topicThreadId, `/accounts use ${consoleAccount}`);
      await waitForSessionRespawn(getCharness(), getLayout(), 'the session on the picked account', getAccountConfigDir(getLayout(), consoleAccount), sessionId, launchesBefore);
    } finally {
      releaseNotice();
    }
    await getCharness().waitFor('the interrupted turn to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > continuePromptsBefore);
    // Settle: a second «go on», or a re-spawn onto the list's account, would come within the paced sends.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const consoleDir = getAccountConfigDir(getLayout(), consoleAccount);
    const launches = getSessionLaunches(getLayout());
    assert.deepEqual(
      listContinuePrompts(getLayout()).slice(continuePromptsBefore).map((prompt) => launches.find((launch) => launch.pid === prompt.pid)?.claudeConfigDir),
      [consoleDir],
      'told to go on once, on the picked account',
    );
    assert.equal(launches.at(-1)?.claudeConfigDir, consoleDir, 'and it stays there');
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[topicKey], consoleAccount);
    const notices = listSwitchNotices().slice(switchNoticesBefore);
    assert.ok(notices.every((text) => !text.includes('continues on «Main»')), notices.join('\n---\n'));
  });

  it('picked again (the mark ends) and out of credits with nothing to switch to and nothing that comes back at a known time: the notice alone — no wait, no retry', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: keyAccount, model: null }];
    });
    const launchesBefore = getSessionLaunches(getLayout()).length;
    await topic.sendAndAwaitReply(`/accounts use ${keyAccount}`, `Claude account for this topic: ${keyAccount}`);
    await waitForSessionRespawn(getCharness(), getLayout(), 'the session back on the API account', getAccountConfigDir(getLayout(), keyAccount), sessionId, launchesBefore);
    await getCharness().waitFor('the pick to end the mark', replyTimeoutMs, () => readPersistedState(getLayout()).claudeProfiles?.[keyAccount]?.creditExhaustedAt === undefined);

    const noticesBefore = listBalanceNotices().length;
    runOutOfCredits('BAL-2');
    await getCharness().waitFor('the second credits notice', replyTimeoutMs, () => listBalanceNotices().length === noticesBefore + 1);
    assert.match(listBalanceNotices().at(-1) ?? '', /Top up the balance .* then pick the account again: \/limits\n💳 Spent through the bot on this account: \$0\.50 since \d{2}\.\d{2}\.$/);
    // Settle: an armed wait would be persisted right after the notice.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const persisted = readPersistedState(getLayout());
    assert.equal(persisted.apiRetries?.[topicKey], undefined, 'no wait, no hourly retry');
    assert.ok(persisted.claudeProfiles?.[keyAccount]?.creditExhaustedAt);
    const status = await topic.sendAndAwaitReply('/status', 'Account:');
    assert.match(status.text, new RegExp(`^👤 Account: ${keyAccount} — [^\\n]*💳 API[^\\n]*\\n(?: {4}[^\\n]*\\n)* {4}🎁 API credit probably used up[^\\n]*\\n {4}Switch: /limits\\nℹ️ This account goes straight to Anthropic[^\\n]*\\n\\n`, 'm'), status.text);
  });

  it('with the subscription limited until a known instant, credits used up again: the topic waits for THAT reset and resumes on the subscription', async () => {
    const subscriptionResetMs = Date.now() + 26 * 3_600_000;
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: 'default', model: null }, { backend: 'claude', profile: keyAccount, model: null }];
      persisted.claudeProfiles = { ...persisted.claudeProfiles, default: { createdAt: new Date().toISOString(), limitedUntil: new Date(subscriptionResetMs).toISOString() } };
      delete persisted.claudeProfiles[keyAccount]?.creditExhaustedAt;
    });
    const noticesBefore = listBalanceNotices().length;
    runOutOfCredits('BAL-3');
    await getCharness().waitFor('the third credits notice', replyTimeoutMs, () => listBalanceNotices().length === noticesBefore + 1);
    await getCharness().waitFor('the wait to be armed', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[topicKey] !== undefined);
    const retry = readPersistedState(getLayout()).apiRetries?.[topicKey];
    assert.equal(retry?.kind, 'usageLimit');
    assert.deepEqual(retry?.resumeOn, { backend: 'claude', profile: 'default', model: null }, 'the wait ends on the subscription');
    assert.ok(Math.abs((retry?.fireAt ?? 0) - (subscriptionResetMs + 60_000)) < 2_000, 'at its reset, not an hour from now');
    assert.match(listBalanceNotices().at(-1) ?? '', /\n\n.*continue on Claude · Main · /, 'the notice says where (~/.claude, «Main») and when the work resumes');
  });

  it('a scheduled run into the same used-up balance: nothing new in the topic, and its request is answered and no longer woken', async () => {
    let dueAt = 0;
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: keyAccount, model: null }];
      delete persisted.apiRetries?.[topicKey];
      // Requests on: the operator's message and the scheduled run each open one.
      persisted.topicChoices = { ...persisted.topicChoices, [topicKey]: { ...persisted.topicChoices?.[topicKey], view: 'answers' } };
      dueAt = Date.now() + seededRunDelayMs;
      const seeded: ScheduleRecord = {
        id: 'run-bal-5-seeded',
        threadKey: topicKey,
        name: 'Run BAL-5',
        spec: { kind: 'once', onceAtIso: new Date(dueAt).toISOString() },
        prompt: 'BAL-5 scheduled check',
        createdBy: 'user',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        nextRunAt: dueAt,
      };
      persisted.schedules = { ...(persisted.schedules ?? {}) as Record<string, ScheduleRecord>, [seeded.id]: seeded };
    });
    runOutOfCredits('BAL-4');
    await getCharness().waitFor('the operator\'s request answered: the work stopped', replyTimeoutMs, () => findOpenRequest('message')?.limitWaitAnsweredFor === 'autoResumeOff');
    const countNotices = (): number => listBalanceNotices().filter((text) => text.startsWith(`💸 «${keyAccount}»`)).length;
    const noticesBefore = countNotices();
    assert.ok(Date.now() < dueAt - 1_000, 'the first refused turn was handled before the scheduled run fires');
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), creditBalanceError);

    await getCharness().waitFor('the scheduled run\'s fire announcement', dueAt - Date.now() + replyTimeoutMs, () => topic.listMessages().some((message) => message.text.includes('Scheduled: Run BAL-5')));
    await getCharness().waitFor('the scheduled run\'s request answered: the work stopped', replyTimeoutMs, () => findOpenRequest('scheduledRun')?.limitWaitAnsweredFor === 'autoResumeOff');
    assert.equal(findOpenRequest('scheduledRun')?.isLimitStopped, true, 'nothing wakes it into the same refused balance');
    assert.equal(countNotices(), noticesBefore, 'no second notice in the topic');
  });

  it('an API account\'s own screen has the one 🔑 of every account, and it signs the account in to the Claude Console again, never the subscription', async () => {
    const screen = await topic.openAccounts((message) => message.text.includes('This topic runs on'));
    await topic.tapAndAwaitAnswer(screen, 'acct_mgl');
    await topic.waitForMessageText('the account choice', screen, (text) => text === '⚙️ Which account?');
    await topic.tapAndAwaitAnswer(screen, `acct_mg_${consoleAccount}`);
    await topic.waitForMessageText('the account\'s own screen', screen, (text) => text.startsWith(`👤 Claude account «${consoleAccount}»`));
    assert.deepEqual(topic.getKeyboardData(screen), [[`acct_login_${consoleAccount}`], [`acct_ren_${consoleAccount}`], [`acct_rm_${consoleAccount}`], ['acct_mgl']], 'one 🔑, no second sign-in button');
    const loginsBefore = getAllLaunches(getLayout()).filter((launch) => launch.argv.includes('login')).length;
    const lastMessageId = Math.max(0, ...topic.listMessages().map((message) => message.message_id));
    await topic.tapAndAwaitAnswer(screen, `acct_login_${consoleAccount}`);
    const link = await topic.waitForMessage('the Console sign-in link', (message) => message.message_id > lastMessageId && message.text.includes(`${fakeClaudeLoginUrl}&method=console`) && message.text.includes(`API account ${consoleAccount}`));
    assert.match(link.text, new RegExp(`Claude Console for API account ${consoleAccount}`), 'the API account\'s wording, never the subscription one');
    const login = getAllLaunches(getLayout()).filter((launch) => launch.argv.includes('login'))[loginsBefore];
    assert.deepEqual(login?.argv, ['auth', 'login', '--console'], 'the Console login, never the subscription');
    assert.equal(login?.claudeConfigDir, getAccountConfigDir(getLayout(), consoleAccount), 'into the account\'s own directory');
    const countConfirmations = (): number => topic.listMessages().filter((message) => message.text.startsWith(`✅ API account ${consoleAccount} signed in`)).length;
    const confirmationsBefore = countConfirmations();
    fakeTelegram.pushOperatorMessage(topicThreadId, pastedCode);
    await getCharness().waitFor('the Console sign-in confirmation', replyTimeoutMs, () => countConfirmations() > confirmationsBefore);
    assert.equal(readPersistedState(getLayout()).claudeProfiles?.[consoleAccount]?.billing, 'api', 'still an API account');
  });

  it('a sign-in whose `claude auth status` answers slowly (a loaded host: 8 s) still ends with the account signed in at once — the bot waits 20 s for it, not 5', async () => {
    const delayFile = path.join(getLayout().fakeStateDir, fakeClaudeAuthStatusDelayFileName);
    fs.writeFileSync(delayFile, slowAuthStatusDelayMs.toString());
    try {
      await topic.sendAndAwaitReply(`/accounts add ${slowLabel} api`, `API account ${slowLabel} created`);
      await topic.waitForMessage('the Console sign-in link', (message) => message.text.includes(`${fakeClaudeLoginUrl}&method=console`) && message.text.includes(slowLabel));
      fakeTelegram.pushOperatorMessage(topicThreadId, pastedCode);
      const findConfirmation = (): string | undefined => topic.listMessages()
        .find((message) => message.text.startsWith(`✅ API account ${slowLabel} signed in`) || message.text.startsWith(`✅ Profile ${slowLabel} signed in`))?.text;
      await getCharness().waitFor('the sign-in confirmation', slowAuthStatusDelayMs + replyTimeoutMs, () => findConfirmation() !== undefined);
      const confirmation = findConfirmation() ?? '';
      assert.match(confirmation, /ops@example\.com — Claude Console organization Example Org/, `the probe's answer was read: ${confirmation}`);
      const record = readPersistedState(getLayout()).claudeProfiles?.[slowAccount];
      assert.equal(record?.loggedIn, true, 'signed in at once, not at the next scan five minutes later');
      assert.equal(record?.billing, 'api');
    } finally {
      fs.rmSync(delayFile, { force: true });
    }
  });
});
