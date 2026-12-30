/**
 * @description «Topics follow General until a person chooses their own value», at PROCESS level: the BUILT charness started
 * the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with the
 * fake `claude` recording how every session is launched (`--model`, `--resume`, its config directory). The test plays the operator
 * in General and in four bound topics. One flow, in order:
 *
 *   boot → three topics bound, two of them with a running agent
 *   → a detail level chosen in General changes the topic that chose nothing with its next message, not the one with its own
 *   → «All as in General» there, then General changes again: that topic follows both times
 *   → the view chosen in General reaches a topic too
 *   → a Claude model chosen in a topic with no agent is its own, kept over General's pick and `/new`
 *   → a Claude model chosen in General: General's own idle agent takes it at once; a running idle topic keeps its model until it
 *     sleeps; a sleeping one wakes on it, same conversation
 *   → a Claude model the bot does not know: the answer says so, and the topic runs it
 *   → the Claude Code mode chosen in General: a sleeping topic wakes in it, same conversation; a running one keeps its own
 *   → a new topic runs General's model, view and account
 *   → General changes the account while that topic's agent works: a model picked on the row of the account it runs keeps that account
 *   → `/login` in a stopped topic that last ran tmux while General's mode is JSON-stream: the bot runs the sign-in itself
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeHoldReleaseFileName, fakeClaudeLogFileNames, fakeClaudeLoginUrl, getFlagValues, getLaunchSessionId, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import {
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
  getAccountConfigDir,
  getAgentTurns,
  getLaunchOfTurn,
  openLimitsBoard,
  restartCharnessWithState,
  startCharnessOnInstance,
} from './e2e/fallbackFlowKit';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { claudeTmuxAdapterName } from '../adapters/adapterNames';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { enDict } from '../i18n/en';
import { keyToString } from '../sessionKey';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
/** The topics: one that chooses nothing, one with its own detail level, one with its own model, one opened last. */
const threadIds = { follower: 111, own: 112, ownModel: 113, fresh: 114 };
const folders = { follower: 'follower', own: 'own', ownModel: 'own-model', fresh: 'fresh' };
const secondAccount = 'work';
/** What the fake agent's tool call answers: a topic shows it at the `full` detail level only. */
const toolResultText = 'no such file';

const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let general: TopicDriver;
let follower: TopicDriver;
let own: TopicDriver;
let ownModel: TopicDriver;
let fresh: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
let promptCounter = 0;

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

function checkIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface Turn {
  label: string;
  pid: number;
  argv: string[];
  claudeConfigDir: string | null;
  /** The id of the operator's message that started it. */
  messageId: number;
}

/** The operator sends a prompt into a topic; resolves once the fake agent's turn for it ended, with how its process was launched. */
async function ask(threadId: number): Promise<Turn> {
  promptCounter += 1;
  const label = `GEN-${promptCounter}`;
  const topicKey = keyToString(makeTelegramKey(group.id, threadId));
  const turnEndsBefore = countJsonStreamTurnEnds(getCharness().output, topicKey);
  const messageId = fakeTelegram.pushOperatorMessage(threadId, `${label} [fake:answer] carry on`);
  await getCharness().waitFor(`the prompt ${label} to reach the agent`, agentStartTimeoutMs, () => getAgentTurns(getLayout(), label).length === 1);
  // `/sleep` asks before it interrupts a working agent: the next step starts from an ended turn.
  await getCharness().waitFor(`the turn of ${label} to end`, agentStartTimeoutMs, () => countJsonStreamTurnEnds(getCharness().output, topicKey) > turnEndsBefore);
  const launch = getLaunchOfTurn(getLayout(), label, 0);
  return { label, pid: launch.pid, argv: launch.argv, claudeConfigDir: launch.claudeConfigDir ?? null, messageId };
}

/**
 * Whether the topic showed the turn's tool result, read once the text the agent wrote AFTER it is in the topic (the
 * result's frame, when the topic shows results, is sent before it).
 */
async function checkShowsToolResult(driver: TopicDriver, threadId: number): Promise<boolean> {
  const turn = await ask(threadId);
  await driver.waitForMessage(`the text of ${turn.label}`, (message) => message.text.includes(`Working on ${turn.label}.`));
  return driver.listMessages().some((message) => message.message_id > turn.messageId && message.text.includes(toolResultText));
}

function getResumedId(turn: Turn): string | undefined {
  return getFlagValues(turn.argv, '--resume')[0];
}

async function putToSleep(driver: TopicDriver, threadId: number): Promise<void> {
  const sentAt = fakeTelegram.pushOperatorMessage(threadId, '/sleep');
  await driver.waitForMessage('the topic put to sleep', (message) => message.message_id > sentAt && message.text.startsWith('💤 Asleep'), agentStartTimeoutMs);
}

describe('Topics follow General until a person chooses their own value: built charness, fake Bot API', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-follow-', Object.values(folders), getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    follower = new TopicDriver(fakeTelegram, getCharness, threadIds.follower, replyTimeoutMs);
    own = new TopicDriver(fakeTelegram, getCharness, threadIds.own, replyTimeoutMs);
    ownModel = new TopicDriver(fakeTelegram, getCharness, threadIds.ownModel, replyTimeoutMs);
    fresh = new TopicDriver(fakeTelegram, getCharness, threadIds.fresh, replyTimeoutMs);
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

  it('boots, binds the topics and starts an agent in two of them', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await follower.sendAndAwaitReply(`/bind ${folders.follower}`, `Bound to \`${folders.follower}\``);
    await own.sendAndAwaitReply(`/bind ${folders.own}`, `Bound to \`${folders.own}\``);
    await ownModel.sendAndAwaitReply(`/bind ${folders.ownModel}`, `Bound to \`${folders.ownModel}\``);
    await follower.sendAndAwaitReply('/claude', 'ready in');
    await own.sendAndAwaitReply('/claude', 'ready in');
  });

  it('a detail level chosen in General changes the topic that chose nothing with its next message, and not the one with its own', async () => {
    await own.sendAndAwaitReply('/verbosity minimal', 'Output verbosity: minimal');
    await general.sendAndAwaitReply('/verbosity full', 'Output verbosity: full');
    assert.equal(await checkShowsToolResult(follower, threadIds.follower), true, 'the topic that chose nothing shows every detail');
    assert.equal(await checkShowsToolResult(own, threadIds.own), false, 'the topic with its own level keeps it');
  });

  it('«All as in General» gives the topic back, and it follows General\'s later change too', async () => {
    const screen = await own.sendAndAwaitReply('/verbosity', 'Detail:');
    await own.tapAndAwaitAnswer(screen, 'verbsame');
    assert.equal(await checkShowsToolResult(own, threadIds.own), true, 'it shows General\'s level');

    await general.sendAndAwaitReply('/verbosity minimal', 'Output verbosity: minimal');
    assert.equal(await checkShowsToolResult(own, threadIds.own), false, 'and follows the next pick');
    assert.equal(await checkShowsToolResult(follower, threadIds.follower), false);
  });

  it('the view chosen in General reaches a topic with its next message', async () => {
    await general.sendAndAwaitReply('/verbosity answers', 'All topics show: Answers only');
    const turn = await ask(threadIds.follower);
    await follower.waitForMessage(`the answer of ${turn.label}`, (message) => message.text.includes(`Fake final answer for ${turn.label}`), agentStartTimeoutMs);
    assert.ok(follower.listMessages().every((message) => !message.text.includes(`Working on ${turn.label}.`)), 'the plain text stayed out of the topic');
    await general.sendAndAwaitReply('/verbosity stream', 'All topics show: Stream only');
  });

  it('a Claude model chosen in a topic with no agent is its own: it starts on it', async () => {
    await ownModel.sendAndAwaitReply('/model haiku', 'applies on next agent start');
    await ownModel.sendAndAwaitReply('/claude', 'ready in');
    assert.deepEqual(getFlagValues((await ask(threadIds.ownModel)).argv, '--model'), ['haiku']);
  });

  it('a Claude model chosen in General: General\'s idle agent takes it, a running topic keeps its model until it sleeps, a sleeping one wakes on it', async () => {
    await general.sendAndAwaitReply('/claude', 'ready in');
    const generalBefore = await ask(generalTopicThreadId);
    const ownBefore = await ask(threadIds.own);
    await putToSleep(follower, threadIds.follower);

    const confirmation = await general.sendAndAwaitReply('/model sonnet', 'Claude model for all topics: ');
    assert.match(confirmation.text, /The agent in General already runs on it\./);
    const generalAfter = await ask(generalTopicThreadId);
    assert.deepEqual(getFlagValues(generalAfter.argv, '--model'), ['sonnet'], 'General\'s own agent runs it');
    assert.equal(getResumedId(generalAfter), getLaunchSessionId(generalBefore.argv), 'in the same conversation');

    const ownRunning = await ask(threadIds.own);
    assert.equal(ownRunning.pid, ownBefore.pid, 'a running topic is not restarted');

    const woken = await ask(threadIds.follower);
    assert.deepEqual(getFlagValues(woken.argv, '--model'), ['sonnet'], 'the sleeping topic wakes on it');
    assert.ok(getResumedId(woken), 'in its conversation');

    await putToSleep(own, threadIds.own);
    const ownWoken = await ask(threadIds.own);
    assert.deepEqual(getFlagValues(ownWoken.argv, '--model'), ['sonnet'], 'after its sleep');
    assert.equal(getResumedId(ownWoken), getLaunchSessionId(ownBefore.argv));
  });

  it('a topic with its own model keeps it: after its sleep and after /new', async () => {
    await putToSleep(ownModel, threadIds.ownModel);
    assert.deepEqual(getFlagValues((await ask(threadIds.ownModel)).argv, '--model'), ['haiku']);
    await ownModel.sendAndAwaitReply('/new', 'ready in');
    assert.deepEqual(getFlagValues((await ask(threadIds.ownModel)).argv, '--model'), ['haiku']);
  });

  it('a Claude model the bot does not know: the answer says so, and the topic runs it', async () => {
    const answer = await ownModel.sendAndAwaitReply('/model team-prod', 'Model set to: team-prod');
    assert.match(answer.text, /I don't know this Claude model\./);
    assert.deepEqual(getFlagValues((await ask(threadIds.ownModel)).argv, '--model'), ['team-prod']);
    await ownModel.sendAndAwaitReply('/model haiku', 'Model set to: Haiku');
  });

  it('the Claude Code mode chosen in General: a sleeping topic wakes in it, same conversation; a running one keeps its own', async () => {
    const ownBefore = await ask(threadIds.own);
    const followerBefore = await ask(threadIds.follower);
    await putToSleep(follower, threadIds.follower);

    await general.sendAndAwaitReply('/claude_mode perturn', 'mode for all topics: 🔁 Per-turn');
    const woken = await ask(threadIds.follower);
    assert.equal(getResumedId(woken), getResumedId(followerBefore) ?? getLaunchSessionId(followerBefore.argv), 'the same conversation');
    await getCharness().waitFor('the per-turn process stopped after its turn', agentStartTimeoutMs, () => !checkIsAlive(woken.pid));
    await follower.sendAndAwaitReply('/claude_mode', 'Claude Code backend: 🔁 Per-turn — as in General');

    const ownRunning = await ask(threadIds.own);
    assert.equal(ownRunning.pid, ownBefore.pid, 'the running topic is not restarted');
    assert.ok(checkIsAlive(ownRunning.pid));
    await general.sendAndAwaitReply('/claude_mode json', 'mode for all topics: ⚡ JSON-stream');
  });

  it('a new topic runs General\'s model, view and account', async () => {
    writeIntoRunningInstance(getLayout(), () => {
      createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: secondAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') });
    });
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      const createdAt = new Date().toISOString();
      persisted.claudeProfiles = { default: { createdAt, loggedIn: true }, [secondAccount]: { createdAt, loggedIn: true } };
    });
    await general.sendAndAwaitReply(`/accounts use ${secondAccount}`, 'Claude account for all topics');
    await general.sendAndAwaitReply('/verbosity full', 'Output verbosity: full');
    await fresh.sendAndAwaitReply(`/bind ${folders.fresh}`, `Bound to \`${folders.fresh}\``);
    await fresh.sendAndAwaitReply('/claude', 'ready in');

    const turn = await ask(threadIds.fresh);
    assert.deepEqual(getFlagValues(turn.argv, '--model'), ['sonnet']);
    assert.equal(turn.claudeConfigDir, getAccountConfigDir(getLayout(), secondAccount));
    await fresh.waitForMessage('the tool result, General\'s detail level', (message) => message.message_id > turn.messageId && message.text.includes(toolResultText));
  });

  it('General changes the account while a topic\'s agent works: a model picked in /limits on the account the topic still runs keeps that account', async () => {
    const isolated = getLayout();
    const holdRelease = path.join(isolated.fakeStateDir, fakeClaudeHoldReleaseFileName);
    const freshKey = keyToString(makeTelegramKey(group.id, threadIds.fresh));
    const turnEndsBefore = countJsonStreamTurnEnds(getCharness().output, freshKey);
    fakeTelegram.pushOperatorMessage(threadIds.fresh, 'WORKING [tool-hold] [fake:answer] carry on');
    await getCharness().waitFor('the agent to work', agentStartTimeoutMs, () => readJsonLines<FakeClaudePrompt>(path.join(isolated.fakeLogDir, fakeClaudeLogFileNames.prompts)).some((prompt) => prompt.text.includes('WORKING')));
    await general.sendAndAwaitReply('/accounts use default', 'Claude account for all topics');

    const board = await openLimitsBoard(fakeTelegram, fresh, threadIds.fresh);
    assert.equal(board.rowLabel(`Claude · ${secondAccount}`), `✓ Claude · ${secondAccount}`, 'the board marks the account the agent runs');
    await fresh.tapAndAwaitAnswer(board.message, board.rowData(`Claude · ${secondAccount}`));
    await fresh.waitForMessageText('that account\'s models', board.message, (text) => text.endsWith('pick the model for this topic:'));
    const page = fakeTelegram.getMessage(board.message.message_id);
    assert.ok(page);
    const haikuIndex = fresh.getKeyboardLabels(page).flat().indexOf('Haiku');
    assert.ok(haikuIndex >= 0, fresh.getKeyboardLabels(page).flat().join(' | '));
    await fresh.tapAndAwaitAnswer(board.message, fresh.getKeyboardData(page).flat()[haikuIndex]);

    fs.writeFileSync(holdRelease, '');
    await getCharness().waitFor('the turn to end', agentStartTimeoutMs, () => countJsonStreamTurnEnds(getCharness().output, freshKey) > turnEndsBefore);
    fs.rmSync(holdRelease);
    const turn = await ask(threadIds.fresh);
    assert.equal(turn.claudeConfigDir, getAccountConfigDir(isolated, secondAccount), 'the account whose models the page showed');
    assert.deepEqual(getFlagValues(turn.argv, '--model'), ['haiku']);
    // The pick is the topic's own: a new conversation starts on it, not on the account General has now.
    await fresh.sendAndAwaitReply('/new', 'ready in');
    const next = await ask(threadIds.fresh);
    assert.equal(next.claudeConfigDir, getAccountConfigDir(isolated, secondAccount), 'the account stays the topic\'s own');
    assert.deepEqual(getFlagValues(next.argv, '--model'), ['haiku']);
  });

  it('`/login` in a stopped topic goes by the mode it will wake in, not the one it last ran: the bot runs the sign-in itself', async () => {
    const followerKey = keyToString(makeTelegramKey(group.id, threadIds.follower));
    // As General's earlier tmux mode left it; General is on JSON-stream now.
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      persisted.agents = { ...persisted.agents, [followerKey]: { ...persisted.agents?.[followerKey], name: claudeTmuxAdapterName } };
    });
    await follower.sendAndAwaitReply('/login', fakeClaudeLoginUrl);
    await follower.sendAndAwaitReply('/esc', enDict['login.cancelled']);
  });
});
