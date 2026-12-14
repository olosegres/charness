/**
 * @description The user-idle mark and the context cap at PROCESS level (plan `2026-12-14-account-load-and-context-caps`, C and D): the
 * BUILT charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of
 * `telegramE2e/fakeTelegram.ts`, with the fake `claude` as the agent, and the user-idle window cut to seconds by the test timing
 * `userIdleCompactionMs` (the setting is minutes; its 30-minute default is on). The owner's asks (2026-12-14): «faster compaction of
 * the main charness sessions after 30 minutes of inactivity (no new user messages) — configurable», and a limit of the owner's main
 * sessions to 400k tokens. The incident behind it: orchestrating conversations their workers keep awake never reached the 55-minute idle mark,
 * and the full window every process was launched with let them grow to 600k. One flow, in order:
 *
 *   boot → the topic is bound and its agent started (no cap: the launch carries the full window, idle compaction being on)
 *   → a PERSON writes once; the same turn starts a detached worker (`setsid`, as the delegate skill does) and arms four scheduled wakes,
 *     one every few seconds, well past the mark — the agent's own turns, no person in them. The mark comes one window after the person's
 *     message all the same: the conversation is compacted between two wakes (the wakes go on after it), its idle notice posted, the
 *     worker still running; and the process is NOT stopped — it runs under the window in force
 *   → General sets the context cap to 400k (`/compact_on_idle` → `coi_cap_400000`): `settings.json` says so; the live process still
 *     runs under the full window it was launched with
 *   → a person writes again (a small turn, a wake armed), and the bot restarts: the process is ADOPTED, its window read from its
 *     wrapper's `--settings` file. At its user-idle mark it is compacted although it grew less than the threshold, and then STOPPED
 *   → the person's next message starts it again: its launch file is `…-window-400000.json` and carries 400 000, and no process is
 *     handed `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (a worker the agent starts would inherit it)
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 * The decision's branches are `compactOnIdle.test.ts`'s, the module's timer `compactOnIdleUserIdle.test.ts`'s; which window a launch
 * carries against the user's own settings is `autoCompactWindowE2e.test.ts` and `claudeAutoCompactWindow.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import {
  fakeClaudeContextTokensFileName,
  fakeClaudeLogFileNames,
  fakeDetachedWorkerToken,
  fakeScheduleOnceToken,
  getFlagValues,
} from './jiraE2e/fakeClaudeContract';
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
import { getAgentTurns, getSessionLaunches, restartCharnessWithState, startCharnessOnInstance, type FakeLaunch } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { enDict } from '../i18n/en';
import { claudeFullAutoCompactWindowTokens } from '../utils/claudeAutoCompactWindow';
import { instanceSettingsFileName } from '../instanceSettings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const topicName = 'Orchestrator';

/** The user-idle window of the instance (the setting's 30 minutes cut for the flow), and the settle after a turn's end. */
const userIdleWindowMs = 12_000;
const userIdleSettleMs = 1_000;
/** The scheduled wakes after the person's message, in seconds: one before the mark, the others after it — the agent stays busy past it. */
const wakeDelaysSeconds = [4, 8, 16, 20];
/** The detached worker lives the whole first part of the flow. */
const detachedWorkerSeconds = 120;
/** The cap General sets. */
const contextCapTokens = 400_000;
/** The context sizes the fake writes into each turn's transcript: its first model call's and its last's. Grown by 40 000: worth a compaction. */
const grownFirstCallTokens = 40_000;
const grownLastCallTokens = 80_000;
/** A small turn: 5 000 of growth, below the 30 000 threshold. */
const smallLastCallTokens = 45_000;

const replyTimeoutMs = 20 * 1000;
/** The mark one window after the message, its compaction and the stop, with room for a loaded box. */
const markTimeoutMs = userIdleWindowMs + 90 * 1000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let general: TopicDriver;
let topic: TopicDriver;
let topicThreadId = 0;
let topicKey = '';
let defaultTmuxSessionsBefore: string[] = [];

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

/** The detached workers the fake agents started: ended here, whatever the flow left. */
function listDetachedWorkers(): Array<{ pid: number; workerPid: number | null; seconds: number }> {
  return readJsonLines(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.detachedWorkers));
}

function stopDetachedWorkers(): void {
  if (!layout) return;
  for (const { workerPid } of listDetachedWorkers()) {
    if (workerPid === null) continue;
    try { process.kill(workerPid, 'SIGTERM'); } catch { /* already gone */ }
  }
}

function removeInstanceSync(): void {
  stopDetachedWorkers();
  removeIsolatedInstanceSync(layout, charness);
}

function checkIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The context sizes the fake agent writes into the transcript of every turn it ends from now on. */
function setContextTokens(firstCallTokens: number, lastCallTokens: number): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeContextTokensFileName), `${firstCallTokens} ${lastCallTokens}`);
}

/** How many times the bot's console said `line`. */
function countConsoleLines(line: string): number {
  return getCharness().output.split(line).length - 1;
}

const getCompactedLine = (): string => `[ClaudeJson] compacted ${topicKey}`;
/** The bot's line for a user-idle mark that decided `kind` (and the reasons after a dash, when it gave any). */
const getUserIdleMarkRe = (kind: string): RegExp => new RegExp(`\\[compact-on-idle\\] ${topicKey} user-idle mark \\([\\d.]+ min after a person's last message\\): ${kind}( —|$)`, 'm');
const getStoppedLine = (): string => `[compact-on-idle] ${topicKey} process stopped; the session sleeps`;
const idleNotice = enDict['compactOnIdle.notice'];

/** Where in its console the bot first said `line`: the order of the lines (the console has no clock). */
function getConsoleIndex(line: string): number {
  return getCharness().output.indexOf(line);
}

/** The prompts of the scheduled wakes the fake READ, in order. */
function listWakePrompts(): string[] {
  return readJsonLines<{ text: string }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts))
    .map((prompt) => prompt.text)
    .filter((text) => /\bUW-\d+ \[fake:answer\] scheduled/.test(text));
}

/** The latest launch of the topic's conversation. */
function getLatestLaunch(): FakeLaunch {
  const launch = getSessionLaunches(getLayout()).at(-1);
  assert.ok(launch, 'a launch was recorded');
  return launch;
}

/** The `settings.json` of the instance: beside its env file. */
function readInstanceSettings(): { compaction?: { contextCapTokens?: number; idleMinutes?: number } } {
  return JSON.parse(fs.readFileSync(path.join(path.dirname(getLayout().envFile), instanceSettingsFileName), 'utf8'));
}

describe('The user-idle mark and the context cap end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-uidle-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fs.mkdirSync(layout.fakeStateDir, { recursive: true });
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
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
      ...getTelegramFlowTestTimingsEnv({ userIdleCompactionMs: userIdleWindowMs, userIdleSettleMs }),
    });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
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

  it('boots, binds the topic and starts its agent: with no cap and idle compaction on, the launch carries the full window', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    topicThreadId = fakeTelegram.pushTopicCreated(topicName);
    topicKey = `${group.id}:${topicThreadId}`;
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    await topic.waitForMessage('the welcome of the new topic', () => true);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    assert.equal(getLatestLaunch().launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens);
  });

  it('a person writes once; the agent starts a detached worker and its scheduled wakes keep it busy past the mark — compacted one window after the PERSON\'s message, between two wakes, its notice posted, the worker alive, the process kept', async () => {
    setContextTokens(grownFirstCallTokens, grownLastCallTokens);
    const wakeTokens = wakeDelaysSeconds.map((seconds, index) => fakeScheduleOnceToken(seconds, `UW-${index + 1}`)).join(' ');
    const personMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `PERSON-1 [fake:answer] start the workers ${fakeDetachedWorkerToken(detachedWorkerSeconds)} ${wakeTokens}`);
    const personAt = Date.now();
    await topic.waitForMessage('the answer to the person', (message) => message.message_id > personMessageId && message.text.includes('PERSON-1'));
    const [worker] = listDetachedWorkers();
    assert.ok(worker?.workerPid, 'the turn started a detached worker');

    await getCharness().waitFor('the compaction at the user-idle mark', markTimeoutMs, () => countConsoleLines(getCompactedLine()) >= 1);
    const compactedAfter = Date.now() - personAt;
    const wakesReadAtCompaction = listWakePrompts().length;
    assert.ok(compactedAfter >= userIdleWindowMs, `not before the mark (${compactedAfter} ms after the person's message)`);
    assert.ok(wakesReadAtCompaction >= 1, 'precondition: the agent worked after the person\'s message (a wake) before the mark');
    // With a clock the agent's turns moved, the mark would come a window after the LAST wake, after all of them.
    assert.ok(wakesReadAtCompaction < wakeDelaysSeconds.length, `compacted while wakes were still to come (${wakesReadAtCompaction} read)`);
    assert.ok(checkIsProcessAlive(worker.workerPid), 'the detached worker was still running: it never held the compaction back');
    assert.match(getCharness().output, getUserIdleMarkRe('compact'));
    await topic.waitForMessage('the idle notice', (message) => message.text === idleNotice);

    // The wakes go on after the compaction, in the same process.
    await getCharness().waitFor('every scheduled wake', markTimeoutMs, () => getAgentTurns(getLayout(), 'UW-4').length >= 1);
    assert.equal(countConsoleLines(getStoppedLine()), 0, 'the process runs under the window in force: never stopped by the mark');
  });

  it('General sets the context cap to 400k: settings.json says so; the live process still runs under the full window it was launched with', async () => {
    const picker = await general.sendAndAwaitReply('/compact_on_idle', '📐 Context cap: full model window');
    await general.tapAndAwaitAnswer(picker, 'coi_cap_400000');
    await general.waitForMessage('the cap confirmation', (message) => message.text.startsWith('✅ Context cap: 400'));
    assert.equal(readInstanceSettings().compaction?.contextCapTokens, contextCapTokens);
    assert.equal(getLatestLaunch().launchSettingsAutoCompactWindow, claudeFullAutoCompactWindowTokens, 'no relaunch: the cap waits for the next start');
  });

  it('the bot restarts: the process under the full window is adopted, and at its user-idle mark it is compacted below the threshold and then STOPPED', async () => {
    setContextTokens(grownFirstCallTokens, smallLastCallTokens);
    const personMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `PERSON-2 [fake:answer] one more step ${fakeScheduleOnceToken(4, 'UW-5')}`);
    await topic.waitForMessage('the answer to the person', (message) => message.message_id > personMessageId && message.text.includes('PERSON-2'));
    const pidBefore = getLatestLaunch().pid;
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});
    assert.ok(checkIsProcessAlive(pidBefore), 'the process survived the restart: it is adopted, not relaunched');

    // The restarted bot's console starts empty: every compaction it shows is this process's under the old window.
    await getCharness().waitFor('the stop after the compaction', markTimeoutMs, () => countConsoleLines(getStoppedLine()) === 1);
    assert.equal(countConsoleLines(getCompactedLine()), 1, 'compacted, though it grew by 5 000 only');
    assert.match(getCharness().output, getUserIdleMarkRe('compactAndStop'));
    assert.ok(getCharness().output.lastIndexOf(getCompactedLine()) < getConsoleIndex(getStoppedLine()), 'the compaction came first, then the stop');
    assert.equal(getSessionLaunches(getLayout()).at(-1)?.pid, pidBefore, 'nothing relaunched it yet');
  });

  it('the person\'s next message starts it under the cap: its launch file is `…-window-400000.json` carrying 400 000, and no process gets CLAUDE_CODE_AUTO_COMPACT_WINDOW', async () => {
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const personMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, 'PERSON-3 [fake:answer] go on');
    await topic.waitForMessage('the answer to the person', (message) => message.message_id > personMessageId && message.text.includes('PERSON-3'));
    const launches = getSessionLaunches(getLayout());
    assert.equal(launches.length, launchesBefore + 1, 'one new launch');
    const launch = getLatestLaunch();
    assert.equal(launch.launchSettingsAutoCompactWindow, contextCapTokens);
    assert.equal(path.basename(getFlagValues(launch.argv, '--settings').at(-1) ?? ''), `claude-launch-hooks-window-${contextCapTokens}.json`);
    for (const each of launches) {
      assert.ok((each.envNames ?? []).includes('PATH'), 'precondition: the launch\'s variable names were recorded');
      assert.ok(!(each.envNames ?? []).includes('CLAUDE_CODE_AUTO_COMPACT_WINDOW'), `the launch of ${each.pid} has no window variable a worker would inherit`);
    }
  });
});
