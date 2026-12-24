/**
 * @description Claude Code's own early compaction held back for a topic the bot compacts on idle, at PROCESS level: the BUILT
 * charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of
 * `telegramE2e/fakeTelegram.ts`, with the fake `claude` recording the `autoCompactWindow` of every launch's settings — the
 * value the real CLI compacts by itself at (`utils/claudeAutoCompactWindow.ts`). The test plays the operator in General and in
 * two bound topics. One flow, in order:
 *
 *   boot → two topics bound to folders
 *   → idle compaction is ON by default: a topic's session launches with the full window (1M, which the CLI caps at the model's own)
 *   → a topic's `/compact_on_idle off`: its next start carries no window — the CLI's own early compaction is back — while the
 *     other topic keeps its process and its window
 *   → the user's own window in the project's Claude settings (a per-model one) is kept: the bot sets none; the same for a
 *     window in the user's own `~/.claude/settings.json` (where Claude Code's `/autocompact` saves it); a per-model `"auto"` there
 *     is the CLI's own default, no window of the user's: the launch still carries the full one
 *   → a topic bound to a sub-folder of a repository keeps the window set in the repository ROOT's `.claude/settings.local.json`
 *   → General's «off» reaches a topic without a choice of its own; the topic's own «on» brings the window back
 *   → A topic overrides the cap, then returns to General; General can clear it with Auto.
 *   → General sets a context cap of 400k (`/compact_on_idle` → `coi_cap_400000`): every launch carries it, in a file named by it —
 *     a topic whose idle compaction is off too —, a smaller window of the user's own (300k in the project's settings) keeps its own, and
 *     no launch is handed `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (every process the agent starts would inherit it)
 *
 * The rules of which settings files count are pinned in `claudeAutoCompactWindow.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is
 * stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeLogFileNames, type FakeClaudeTurn } from './jiraE2e/fakeClaudeContract';
import {
  isolatedSettingsFileName,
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
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { assertOnceSaved, getSessionLaunches, type FakeLaunch } from './e2e/fallbackFlowKit';
import { claudeFullAutoCompactWindowTokens } from '../utils/claudeAutoCompactWindow';
import { getFlagValues } from './jiraE2e/fakeClaudeContract';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const firstThreadId = 111;
const secondThreadId = 112;
const monorepoThreadId = 113;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const firstFolder = 'first';
const secondFolder = 'second';
/** A repository in the work root whose sub-folder a topic is bound to: Claude Code reads the ROOT's local settings too. */
const monorepoFolder = 'mono';
const monorepoAppFolder = path.join(monorepoFolder, 'packages', 'app');
const launchLine = 'Launching Telegraf bot (long polling';

const bootTimeoutMs = 60 * 1000;
const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let general: TopicDriver;
let first: TopicDriver;
let second: TopicDriver;
let monorepoApp: TopicDriver;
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

function getAgentTurns(label: string): FakeClaudeTurn[] {
  return readJsonLines<FakeClaudeTurn>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.turns)).filter((turn) => turn.issueKey === label);
}

/**
 * Send a labelled prompt in the topic and read the launch of the process that answered it (the fake records launches by pid,
 * so this is the way to tell WHICH launch belongs to a topic).
 */
async function askAgentAndReadLaunch(threadId: number): Promise<FakeLaunch> {
  promptCounter += 1;
  const label = `ACW-${promptCounter}`;
  fakeTelegram.pushOperatorMessage(threadId, `${label} [fake:answer] how far may my context grow?`);
  await getCharness().waitFor(`the prompt ${label} to reach the agent`, agentStartTimeoutMs, () => getAgentTurns(label).length === 1);
  const [turn] = getAgentTurns(label);
  const launch = getSessionLaunches(getLayout()).filter((candidate) => candidate.pid === turn.pid).at(-1);
  assert.ok(launch, `a launch recorded for the process ${turn.pid} that answered ${label}`);
  return launch;
}

/** A topic's session is stopped (`/quit`) and started again (`/claude`), so the NEXT start reads the setting. */
async function restartSession(driver: TopicDriver): Promise<void> {
  await driver.sendAndAwaitReply('/quit', 'stopped');
  await driver.sendAndAwaitReply('/claude', 'ready in');
}

/**
 * The user's Claude settings file of the default account: `~/.claude/settings.json` of the instance's own HOME (the bot and its
 * agents run with it, and no `CLAUDE_CONFIG_DIR`).
 */
function getUserClaudeSettingsPath(): string {
  return path.join(getLayout().instanceHome, '.claude', 'settings.json');
}

/** The project's Claude settings file in a bound folder — the user's own, which the bot only reads. */
function getProjectClaudeSettingsPath(folder: string): string {
  return path.join(getLayout().workRoot, folder, '.claude', 'settings.json');
}

describe('The full auto-compact window end to end: built charness, fake Bot API', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-acw-', [firstFolder, secondFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    first = new TopicDriver(fakeTelegram, getCharness, firstThreadId, replyTimeoutMs);
    second = new TopicDriver(fakeTelegram, getCharness, secondThreadId, replyTimeoutMs);
    monorepoApp = new TopicDriver(fakeTelegram, getCharness, monorepoThreadId, replyTimeoutMs);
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
    charness = new IsolatedCharness(layout);
    const pollsBefore = fakeTelegram.listCalls('getUpdates').length;
    await charness.start(bootTimeoutMs, (runOutput) => runOutput.includes(launchLine) && fakeTelegram.listCalls('getUpdates').length > pollsBefore);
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

  it('binds both topics to a folder', async () => {
    await first.sendAndAwaitReply(`/bind ${firstFolder}`, `Bound to \`${firstFolder}\``);
    await second.sendAndAwaitReply(`/bind ${secondFolder}`, `Bound to \`${secondFolder}\``);
  });

  it('idle compaction is ON by default: a topic\'s session launches with the full window', async () => {
    await first.sendAndAwaitReply('/claude', 'ready in');
    const launch = await askAgentAndReadLaunch(firstThreadId);
    assert.equal(launch.launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens);
  });

  it('a topic\'s «off»: its next start carries no window, while the other topic keeps its process and its window', async () => {
    const firstPid = (await askAgentAndReadLaunch(firstThreadId)).pid;
    await second.sendAndAwaitReply('/compact_on_idle off', '✅ Auto-compact on idle: OFF for this topic.');
    await second.sendAndAwaitReply('/claude', 'ready in');
    assert.equal((await askAgentAndReadLaunch(secondThreadId)).launchSettingsAutoCompactWindow, null);
    const firstAgain = await askAgentAndReadLaunch(firstThreadId);
    assert.equal(firstAgain.pid, firstPid, 'the other topic\'s process is the one it had');
    assert.equal(firstAgain.launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens);
  });

  it('the user\'s own window in the project\'s Claude settings is kept: the bot sets none, and never rewrites the file', async () => {
    const userSettings = `${JSON.stringify({ modelSettings: { opus: { autoCompactWindow: 400_000 } } })}\n`;
    fs.mkdirSync(path.dirname(getProjectClaudeSettingsPath(firstFolder)), { recursive: true });
    fs.writeFileSync(getProjectClaudeSettingsPath(firstFolder), userSettings);
    await restartSession(first);
    assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, null);
    assert.equal(fs.readFileSync(getProjectClaudeSettingsPath(firstFolder), 'utf8'), userSettings);

    fs.rmSync(path.dirname(getProjectClaudeSettingsPath(firstFolder)), { recursive: true });
    await restartSession(first);
    assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens, 'the setting gone, the window is back');
  });

  it('the user\'s own window in their Claude user settings ($HOME/.claude/settings.json, where /autocompact saves it) is kept too; their "auto" is not one', async () => {
    const userSettingsPath = getUserClaudeSettingsPath();
    const settingsBefore = fs.existsSync(userSettingsPath) ? fs.readFileSync(userSettingsPath, 'utf8') : null;
    const userSettings = `${JSON.stringify({ autoCompactWindow: 400_000 })}\n`;
    fs.mkdirSync(path.dirname(userSettingsPath), { recursive: true });
    fs.writeFileSync(userSettingsPath, userSettings);
    await restartSession(first);
    assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, null);
    assert.equal(fs.readFileSync(userSettingsPath, 'utf8'), userSettings, 'the bot never rewrites the user\'s settings');

    // "auto" — what Claude Code's own «Autocompact is on auto…» notice writes when tapped — is its ~400k default, no window of the user's.
    const autoSettings = `${JSON.stringify({ modelSettings: { opus: { autoCompactWindow: 'auto' } } })}\n`;
    fs.writeFileSync(userSettingsPath, autoSettings);
    await restartSession(first);
    assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens, 'a per-model "auto" still gets the full window');
    assert.equal(fs.readFileSync(userSettingsPath, 'utf8'), autoSettings, 'and the file stays as the user left it');

    if (settingsBefore === null) fs.rmSync(userSettingsPath);
    else fs.writeFileSync(userSettingsPath, settingsBefore);
    await restartSession(first);
    assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens, 'the setting gone, the window is back');
  });

  it('a topic bound to a sub-folder of a repository: a window in the repository root\'s settings.local.json is kept', async () => {
    const monorepoDir = path.join(getLayout().workRoot, monorepoFolder);
    fs.mkdirSync(path.join(getLayout().workRoot, monorepoAppFolder), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: monorepoDir, stdio: 'ignore', env: { PATH: process.env.PATH ?? '', HOME: getLayout().instanceHome, GIT_CONFIG_NOSYSTEM: '1' } });
    const rootLocalSettingsPath = path.join(monorepoDir, '.claude', 'settings.local.json');
    const rootLocalSettings = `${JSON.stringify({ autoCompactWindow: 300_000 })}\n`;
    fs.mkdirSync(path.dirname(rootLocalSettingsPath), { recursive: true });
    fs.writeFileSync(rootLocalSettingsPath, rootLocalSettings);

    await monorepoApp.sendAndAwaitReply(`/bind ${monorepoAppFolder}`, `Bound to \`${monorepoAppFolder}\``);
    await monorepoApp.sendAndAwaitReply('/claude', 'ready in');
    assert.equal((await askAgentAndReadLaunch(monorepoThreadId)).launchSettingsAutoCompactWindow, null, 'the root\'s window wins');
    assert.equal(fs.readFileSync(rootLocalSettingsPath, 'utf8'), rootLocalSettings, 'and the file stays as the user left it');

    fs.rmSync(rootLocalSettingsPath);
    await restartSession(monorepoApp);
    assert.equal((await askAgentAndReadLaunch(monorepoThreadId)).launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens, 'the setting gone, the window is back');
  });

  it('General\'s «off» reaches a topic without a choice of its own; a topic\'s own «on» brings the window back', async () => {
    await general.sendAndAwaitReply('/compact_on_idle off', '✅ Auto-compact on idle: OFF for ALL topics');
    await restartSession(first);
    assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, null, 'following General');

    await second.sendAndAwaitReply('/compact_on_idle on', '✅ Auto-compact on idle: ON for this topic.');
    await restartSession(second);
    assert.equal((await askAgentAndReadLaunch(secondThreadId)).launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens, 'its own «on» over General\'s «off»');
  });

  it('General sets a 400k context cap: every launch carries it in a file named by it — idle compaction off too —, a smaller window of the user\'s own keeps its own, and no launch gets the variable', async () => {
    const picker = await general.sendAndAwaitReply('/compact_on_idle', '📐 Cap: auto');
    await general.tapAndAwaitAnswer(picker, 'coi_cap_400000');
    await general.waitForMessage('the cap confirmation', (message) => message.text.startsWith('✅ 📐 Cap: 400k'));

    // The first topic follows General's «off»: with a cap the launch carries it all the same.
    await restartSession(first);
    const capped = await askAgentAndReadLaunch(firstThreadId);
    assert.equal(capped.launchSettingsAutoCompactWindow, 400_000);
    assert.equal(path.basename(getFlagValues(capped.argv, '--settings').at(-1) ?? ''), 'claude-launch-hooks-window-400000.json');

    const userSettings = `${JSON.stringify({ autoCompactWindow: 300_000 })}\n`;
    fs.mkdirSync(path.dirname(getProjectClaudeSettingsPath(firstFolder)), { recursive: true });
    fs.writeFileSync(getProjectClaudeSettingsPath(firstFolder), userSettings);
    await restartSession(first);
    assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, 300_000, 'the smaller window wins');
    fs.rmSync(path.dirname(getProjectClaudeSettingsPath(firstFolder)), { recursive: true });

    await restartSession(second);
    assert.equal((await askAgentAndReadLaunch(secondThreadId)).launchSettingsAutoCompactWindow, 400_000, 'idle compaction on: the cap, not the full window');
    for (const launch of getSessionLaunches(getLayout())) {
      assert.ok((launch.envNames ?? []).includes('PATH'), 'precondition: the launch\'s variable names were recorded');
      assert.ok(!(launch.envNames ?? []).includes('CLAUDE_CODE_AUTO_COMPACT_WINDOW'), `the launch of ${launch.pid} has no window variable`);
    }
  });

  it('one topic can choose a smaller or full window and reset; General can restore the CLI default', async () => {
    const picker = await first.sendAndAwaitReply('/compact_on_idle', '📐 Cap: 400k');
    for (const [button, tokens] of [['200k', 200_000], ['1000k', 1_000_000], ['All as in General', 400_000]] as const) {
      await first.tapAndAwaitAnswer(picker, first.getButtonData(picker, button));
      await first.waitForMessageText(`picker shows ${tokens}`, picker, (text) => text.includes(`📐 Cap: ${tokens / 1000}k`) && text.includes('(only here)') === (tokens !== 400_000));
      await restartSession(first);
      assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, tokens);
      await assertOnceSaved(() => {
        const saved = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
        assert.equal(saved.compactContextCapOverrides?.[`${group.id}:${firstThreadId}`], tokens === 400_000 ? undefined : tokens);
      });
      if (tokens === 200_000) {
        await restartSession(second);
        assert.equal((await askAgentAndReadLaunch(secondThreadId)).launchSettingsAutoCompactWindow, 400_000);
      }
    }
    assert.ok(first.getKeyboardLabels(picker).flat().includes('All as in General ✓'));
    const defaults = await general.sendAndAwaitReply('/compact_on_idle', '📐 Cap: 400k');
    await general.tapAndAwaitAnswer(defaults, general.getButtonData(defaults, 'Auto'));
    await general.waitForMessageText('no cap when off', defaults, (text) => text.includes('📐 Cap: auto'));
    assert.ok(general.getKeyboardLabels(defaults).flat().includes('Auto ✓'));
    const settings = JSON.parse(fs.readFileSync(path.join(path.dirname(getLayout().envFile), isolatedSettingsFileName), 'utf8'));
    assert.equal(settings.compaction?.contextCapTokens, undefined);
    await restartSession(first);
    assert.equal((await askAgentAndReadLaunch(firstThreadId)).launchSettingsAutoCompactWindow, null);
  });
});
