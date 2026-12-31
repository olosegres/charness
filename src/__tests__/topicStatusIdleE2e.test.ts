/**
 * @description The idle stop and the status mark of a topic's name at PROCESS level: the BUILT charness started the way an isolated
 * instance is (`scripts/run-isolated.sh`) against the fake Bot API, with the fake `claude` as the agent and the idle window cut to seconds
 * (`AGENT_IDLE_MINUTES`); the settle time and the gap of the marks are cut too (`CHARNESS_TEST_TIMINGS`). One flow, in order:
 *
 *   boot → the owner's topic «Deploy» is bound, its agent started and given one answered turn: the name reads 🟢
 *   → the topic sits idle: the conversation is compacted and the bot stops the process at the idle mark (the conversation is kept): the
 *     name takes 💤 — the idle stop is what «asleep» means (the per-turn backend's stop after every turn is not: see `topicStatusE2e`)
 *   → a short reply that wakes it: the process comes back, takes the turn and stays up — the name goes back to 🟢 and no ⏳ is ever
 *     written for a turn that ended inside the settle time
 *   → the agent arms a GENERIC watchdog (no `kill -0`, no run directory): it runs and passes, the idle stop still reads 💤, and neither the
 *     pinned banner nor `/status` names a worker
 *   → the agent arms a worker watch the OLD way — the recipe without its status arguments — on a live worker, and ends its turn: the bot
 *     takes the run directory from the command; the idle stop leaves the name at ⏳ (the worker works on), the banner reads
 *     `⚪ idle · ⏳ workers: 1`, `/status` in the topic lists the worker, `/status` and `/list` in General read `⚪ stopped · ⏳ workers: 1`
 *     (in Russian the whole row is Russian: `⚪ остановлен · ⏳ исполнители: 1`),
 *     and the bot's status line comes — the watchdog beside it never counted
 *   → the worker exits: the watch's next run says it finished, the woken agent cancels the watch, and no surface names a worker any more
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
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
  writeFakeClaudeScriptedAnswers,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import {
  fakeCheckSpecFileName,
  fakeClaudeLogFileNames,
  fakeStatusWatchTargetFileName,
  fakeWatchJobName,
  type FakeCheckSpec,
  type FakeClaudeToolCall,
  type FakeStatusWatchTarget,
} from './jiraE2e/fakeClaudeContract';
import type { ScheduleRunRecord } from '../scheduler/runLedger';
import type { ScheduleRecord } from '../scheduler/types';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const deployBase = 'Deploy';

/** The idle window of the instance, in minutes (12 s): the fire comes this long after the last activity. */
const idleWindowMinutes = '0.2';
/** The windows of the topic marks in this flow (production: 20 s, 60 s, 5 min, 5 s). */
const settleMs = 800;
const gapMs = 2000;
const sweepMs = 3000;
const bootWaveDelayMs = 1000;

const replyTimeoutMs = 20 * 1000;
/** The idle mark, the compaction it makes and the stop after the next window, with room for a loaded box. */
const idleStopTimeoutMs = 120 * 1000;
/** A name that must wait out the settle time and the gap, with room for a loaded box. */
const renameTimeoutMs = gapMs + settleMs + 15 * 1000;
/** The line the bot logs once the idle fire has stopped the agent's process (the conversation then sleeps). */
const idleStopLine = 'process stopped; the session sleeps';
/** The checks run every minute (the production minimum is five); the bot's status line of a worker comes every minute too (15 in production). */
const checkCronIntervalMs = 60 * 1000;
const statusLineIntervalMs = 60 * 1000;
/** A check run: the next tick, plus the time a loaded machine needs to run it. */
const checkRunTimeoutMs = 2 * 60 * 1000;
const agentTimeoutMs = 60 * 1000;
/** A generic watchdog: it watches no worker, so it never makes the topic look at work. */
const watchdog: FakeCheckSpec = { name: 'disk space', cron: '* * * * *', checkCommand: 'test -d .' };
/** What the topic shows of the worker watch's name: the recipe's own leading «watch » is dropped. */
const shownWatchName = fakeWatchJobName.replace(/^watch /, '');
const workerBadge = '⏳ workers: 1';
/** Longer than the settle time and the gap together: a rename that was going to come has come by then. */
const quietWatchMs = settleMs + gapMs + 2000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let topicThreadId = 0;
let general: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
/** The live worker the old-recipe watch is armed on: a real process, killed when the flow ends. */
let worker: ChildProcess | null = null;

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

function removeInstanceSync(): void {
  worker?.kill('SIGKILL');
  removeIsolatedInstanceSync(layout, charness);
}

function getToolCalls(tool: string): FakeClaudeToolCall[] {
  return readJsonLines<FakeClaudeToolCall>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.toolCalls)).filter((call) => call.tool === tool);
}

function readPersistedSchedules(): ScheduleRecord[] {
  const persisted: { schedules?: Record<string, ScheduleRecord> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return Object.values(persisted.schedules ?? {});
}

/** The runs of one check that have finished, from the run ledger. */
function countFinishedRuns(jobId: string): number {
  return readJsonLines<ScheduleRunRecord>(path.join(getLayout().dataDir, 'scheduler-runs.jsonl')).filter((run) => run.jobId === jobId && run.deliveredAt !== undefined).length;
}

/** The runs of one check that started after `sinceMs` and have finished, from the run ledger. */
function countFinishedRunsSince(jobId: string, sinceMs: number): number {
  return readJsonLines<ScheduleRunRecord>(path.join(getLayout().dataDir, 'scheduler-runs.jsonl')).filter((run) => run.jobId === jobId && run.deliveredAt !== undefined && run.firedAt > sinceMs).length;
}

/** Let the topic stay as it is for longer than the settle time and the gap; the names the bot wrote meanwhile. */
async function watchForRenames(): Promise<string[]> {
  const renamesBefore = listRenamedTo().length;
  await new Promise((resolve) => setTimeout(resolve, quietWatchMs));
  return listRenamedTo().slice(renamesBefore);
}

/** How many times the bot has stopped an idle agent so far. */
function countIdleStops(): number {
  return getCharness().output.split(idleStopLine).length - 1;
}

/** The topic's pinned status banner as it reads now. */
function getBanner(): FakeTelegramMessage {
  const banner = fakeTelegram.listPinnedMessageIds()
    .map((messageId) => fakeTelegram.getMessage(messageId))
    .find((message) => message?.message_thread_id === topicThreadId && message.text.startsWith(`📁 ${projectFolder} · `));
  if (!banner) throw new Error('the topic has no pinned status banner');
  return banner;
}

/** Wait for a bot message in the topic that `check` accepts, as long as a check run may take. */
async function waitForCheckMessage(description: string, check: (message: FakeTelegramMessage) => boolean): Promise<FakeTelegramMessage> {
  await getCharness().waitFor(description, checkRunTimeoutMs + statusLineIntervalMs, () => topic.listMessages().some(check));
  const found = topic.listMessages().find(check);
  if (!found) throw new Error(`no message for ${description}`);
  return found;
}

/** The agent arms a check of its own and ends its turn: resolves the bot's answer to `schedule_create`. */
async function armCheck(prompt: string): Promise<FakeClaudeToolCall> {
  const createsBefore = getToolCalls('schedule_create').length;
  fakeTelegram.pushOperatorMessage(topicThreadId, prompt);
  await getCharness().waitFor('the agent to arm the check', agentTimeoutMs, () => getToolCalls('schedule_create').length === createsBefore + 1);
  const created = getToolCalls('schedule_create')[createsBefore];
  assert.doesNotMatch(created.outcome, /^error:/, created.outcome);
  return created;
}

/** The names the bot gave the topic, in order. */
function listRenamedTo(): string[] {
  return fakeTelegram.listCalls('editForumTopic').filter((call) => call.payload.message_thread_id === topicThreadId).map((call) => String(call.payload.name));
}

async function waitForTopicName(name: string, timeoutMs = renameTimeoutMs): Promise<void> {
  await getCharness().waitFor(`the topic to be called «${name}» (it is «${fakeTelegram.getTopicName(topicThreadId)}»)`, timeoutMs, () => fakeTelegram.getTopicName(topicThreadId) === name);
}

describe('The idle stop shows as 💤 in the topic name, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-topicidle-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    fakeTelegram.isOwnTopicRenameDelivered = true;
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
      AGENT_IDLE_MINUTES: idleWindowMinutes,
      // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv({
        scheduleMinFireIntervalMs: checkCronIntervalMs,
        checkStatusIntervalMs: statusLineIntervalMs,
        topicIndicatorSettleMs: settleMs,
        topicIndicatorMinRenameGapMs: gapMs,
        topicIndicatorSweepMs: sweepMs,
        topicIndicatorBootWaveDelayMs: bootWaveDelayMs,
      }),
    });
  });

  after(async () => {
    worker?.kill('SIGKILL');
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots, binds the owner\'s topic «Deploy», starts its agent and gives it one answered turn: the name reads 🟢', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    topicThreadId = fakeTelegram.pushTopicCreated(deployBase);
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    await topic.waitForMessage('the welcome of the new topic', () => true);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    const warmUpMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, 'WARM-1 [fake:answer] hello');
    await topic.waitForMessage('the warm-up answer', (message) => message.message_id > warmUpMessageId);
    await waitForTopicName(`${deployBase} 🟢`);
  });

  it('the idle mark compacts the quiet conversation and stops the process, the conversation kept: the name takes 💤', async () => {
    await getCharness().waitFor('the idle stop', idleStopTimeoutMs, () => getCharness().output.includes(idleStopLine));
    await waitForTopicName(`${deployBase} 💤`);
  });

  it('a short reply wakes it: the process comes back and stays up — the name goes back to 🟢, and no ⏳ was written for a turn that ended inside the settle time', async () => {
    const renamesBefore = listRenamedTo().length;
    // The general fake turn loads the reminder and MCP modules and runs a tool. This turn needs only a short text.
    const prompt = 'WAKE-1 are you there?';
    const answer = 'WAKE-1 I am here.';
    writeFakeClaudeScriptedAnswers(getLayout(), [{ prompt, answer }]);
    const wakeMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, prompt);
    await topic.waitForMessage('the answer of the woken agent', (message) => message.message_id > wakeMessageId && message.text.includes(answer));
    await waitForTopicName(`${deployBase} 🟢`);
    assert.deepEqual(listRenamedTo().slice(renamesBefore), [`${deployBase} 🟢`], 'straight from 💤 to 🟢, nothing on the way');
  });

  it('a GENERIC watchdog (no `kill -0`, no run directory) runs and passes, yet the idle stop still reads 💤 and no surface names a worker', async () => {
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeCheckSpecFileName), JSON.stringify(watchdog));
    const stopsBefore = countIdleStops();
    const created = await armCheck('C-1 [fake:arm-check] keep an eye on the disk');
    assert.doesNotMatch(created.outcome, /statusWorkerRunDir was set/, 'no worker, no run directory');
    await getCharness().waitFor('the watchdog to be persisted', replyTimeoutMs, () => readPersistedSchedules().some((record) => record.name === watchdog.name));
    const watchdogId = readPersistedSchedules().find((record) => record.name === watchdog.name)?.id ?? '';
    await getCharness().waitFor('a run of the watchdog to finish', checkRunTimeoutMs, () => countFinishedRuns(watchdogId) >= 1);
    assert.notEqual(readPersistedSchedules().find((record) => record.id === watchdogId)?.isCheckFailing, true, 'the watchdog passes');

    await getCharness().waitFor('the next idle stop', idleStopTimeoutMs, () => countIdleStops() > stopsBefore);
    await waitForTopicName(`${deployBase} 💤`);
    // A run of the watchdog while the agent sleeps changes nothing: a counted watch would make the name ⏳ again.
    const asleepSinceMs = Date.now();
    await getCharness().waitFor('a run of the watchdog while the agent sleeps', checkRunTimeoutMs, () => countFinishedRunsSince(watchdogId, asleepSinceMs) >= 1);
    assert.deepEqual(await watchForRenames(), [], 'no rename after the watchdog ran: the topic stays asleep');
    assert.equal(fakeTelegram.getTopicName(topicThreadId), `${deployBase} 💤`);
    await getCharness().waitFor('the banner to read idle', replyTimeoutMs, () => getBanner().text.includes('⚪ idle'));
    assert.doesNotMatch(getBanner().text, /⏳/, getBanner().text);
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.match(report.text, /^💤 .+ · sleeping, resumes on the next message$/m);
    assert.doesNotMatch(report.text, /Workers/, report.text);
  });

  it('a worker watch armed the OLD way (no status arguments) on a live worker: the idle stop leaves ⏳, and the banner, /status, General\'s /status and /list and the status line all say a worker runs', async () => {
    const startedWorker = spawn('sleep', ['3600'], { stdio: 'ignore' });
    worker = startedWorker;
    await new Promise<void>((resolve, reject) => {
      startedWorker.once('spawn', resolve);
      startedWorker.once('error', reject);
    });
    const runDir = path.join(getLayout().testRoot, 'worker-run');
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(runDir, 'events.jsonl'), `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'yarn test', description: 'Run the unit tests' } }] } })}\n`);
    const target: FakeStatusWatchTarget = { pid: startedWorker.pid ?? 0, runDir };
    assert.ok(target.pid > 0, 'the worker has a process id');
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeStatusWatchTargetFileName), JSON.stringify(target));

    const stopsBefore = countIdleStops();
    const renamesBefore = listRenamedTo().length;
    const created = await armCheck('W-1 [fake:arm-watch] watch the builder you just launched');
    assert.equal(created.args.statusWorkerRunDir, undefined, 'the agent passed no status source');
    assert.match(created.outcome, new RegExp(`statusWorkerRunDir was set to "${runDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), created.outcome);
    await waitForTopicName(`${deployBase} ⏳`);

    await getCharness().waitFor('the idle stop with the worker running', idleStopTimeoutMs, () => countIdleStops() > stopsBefore);
    await getCharness().waitFor('the banner to name the worker', replyTimeoutMs, () => getBanner().text.endsWith(`· ⚪ idle · ${workerBadge}`));
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.match(report.text, /^💤 .+ · sleeping, resumes on the next message$/m, report.text);
    // The workers block sits between the account block and the topic's, one blank line apart from each.
    assert.match(report.text, new RegExp(`\\n\\n⏳ Workers running: 1\\n {2}· ${shownWatchName} — \\d+ min\\n\\n📁 Folder: `), report.text);
    assert.doesNotMatch(report.text, /disk space/, 'the watchdog is no worker');
    const generalStatus = await general.sendAndAwaitReply('/status', 'All threads');
    assert.ok(generalStatus.text.includes(`⚪ stopped · ${workerBadge}`), generalStatus.text);
    const list = await general.sendAndAwaitReply('/list', 'Thread bindings');
    assert.ok(list.text.includes(`⚪ stopped · ${workerBadge}`), list.text);
    // In another language the whole row is in that language — the state word with the badge.
    await general.sendAndAwaitReply('/language ru', 'Язык для этого чата');
    const russianStatus = await general.sendAndAwaitReply('/status', '📊');
    assert.ok(russianStatus.text.includes('⚪ остановлен · ⏳ исполнители: 1'), russianStatus.text);
    const russianList = await general.sendAndAwaitReply('/list', '🧵');
    assert.ok(russianList.text.includes('⚪ остановлен · ⏳ исполнители: 1'), russianList.text);
    await general.sendAndAwaitReply('/language auto', '✅');
    await getCharness().waitFor('the banner to stay English', replyTimeoutMs, () => getBanner().text.endsWith(`· ⚪ idle · ${workerBadge}`));

    const statusLine = await waitForCheckMessage('the status line of the inferred run directory', (message) => message.text.startsWith(`⏳ ${shownWatchName} · works `));
    assert.match(statusLine.text, /· now: Bash: Run the unit tests$/, statusLine.text);
    assert.equal(fakeTelegram.getTopicName(topicThreadId), `${deployBase} ⏳`, 'the agent sleeps, the topic works');
    assert.ok(!listRenamedTo().slice(renamesBefore).some((name) => name.includes('💤')), 'never asleep while its worker runs');
  });

  it('the worker exits: the next run says it finished, the woken agent cancels the watch, and no surface names a worker any more', async () => {
    const cancelsBefore = getToolCalls('schedule_cancel').length;
    worker?.kill('SIGKILL');
    await waitForCheckMessage('the worker-finished line', (message) => message.text.startsWith(`✅ Worker "${shownWatchName}" finished (`));
    await getCharness().waitFor('the woken agent to cancel the watch', agentTimeoutMs, () => getToolCalls('schedule_cancel').length > cancelsBefore);
    worker = null;
    await getCharness().waitFor('the banner to drop the worker', replyTimeoutMs, () => !getBanner().text.includes('⏳'));
    await getCharness().waitFor('the name to leave ⏳', renameTimeoutMs, () => !(fakeTelegram.getTopicName(topicThreadId) ?? '').includes('⏳'));
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.doesNotMatch(report.text, /Workers/, report.text);
    const generalStatus = await general.sendAndAwaitReply('/status', 'All threads');
    assert.ok(!generalStatus.text.includes('⏳'), generalStatus.text);
  });
});
