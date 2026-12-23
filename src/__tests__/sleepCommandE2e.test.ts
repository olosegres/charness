/**
 * @description `/sleep` at PROCESS level: the BUILT charness started the way an isolated instance is (`scripts/run-isolated.sh`)
 * against the fake Bot API, with the fake `claude` (json-stream) as the agent and the topic marks' windows cut to seconds. The owner's
 * decisions of 2026-12-08: `/sleep` removes everything that would wake the agent — every agent prompt job, every watchdog, the agent's
 * own in-process jobs, an armed limit wait, the idle compaction — STOPS the workers it can prove are agent workers, keeps the others
 * under a quiet watch, and keeps only the operator's own reminders; no choices on the screen, a confirmation only when something runs.
 * One flow, in order:
 *
 *   boot → the owner's topic «Deploy» is bound, its agent started and given one answered turn (context 40 000 tokens): the name reads 🟢
 *   → nothing runs and nothing is armed, but the context grew past the idle compaction's threshold: `/sleep` sleeps AT ONCE (no
 *     question) — it compacts first, then stops the process; the result is one line, `/status` says sleeping, the name takes 💤; a
 *     second `/sleep` says it is already asleep
 *   → a start command with text, `/claude <text>`, wakes it (TGC-55): the agent reads the text, and its prompt carries the sleep's
 *     note; the agent then holds a `CronCreate` job of its own and arms an hourly
 *     prompt job, a one-shot three months ahead, a disk watchdog, a watch on a worker that is no agent (a plain `sleep`) and the real
 *     watch recipe on a live worker that IS one (a `claude` process)
 *   → `/sleep` asks first, naming the worker it will stop and the one that keeps running; «Cancel» changes nothing; a second `/sleep`
 *     asks again and the first question's button is out of date; «💤 Sleep» → the result lists every job removed, the agent's own job
 *     stopped inside it, the worker stopped with its run folder and worktree, the one left running; the `claude` worker got SIGTERM,
 *     the plain one runs on under a quiet watch, the name reads ⏳, and nothing resumes the agent
 *   → the plain worker exits: its watch posts one line that says the agent is not woken, the watch is gone, no agent process starts —
 *     the name takes 💤
 *   → a message wakes the agent: its prompt carries ONE note naming the removed jobs with their prompts, the stopped worker with its
 *     places and what the process lost
 *   → a running turn: `/sleep` asks first («The agent is working now»), «💤 Sleep» interrupts it and stops the process — the turn never
 *     answers
 *   → a usage-limit wait is armed: `/sleep` cancels it and rewrites its notice, which no longer promises a resume (its reset time kept)
 *     — the reset comes and goes, and nothing resumes the agent
 *   → the same wait told as an open request's answer (the «stream + answers» view): `/sleep` rewrites that answer too
 *
 * The OpenCode backend (the next message resumes the SAME session): `sleepCommandOpenCodeE2e.test.ts`. The decisions' branches and
 * texts: `sleepPlan.test.ts`; the quiet watch's delivery: `scheduleDelivery.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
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
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import {
  fakeCheckSpecFileName,
  fakeClaudeContextTokensFileName,
  fakeClaudeLogFileNames,
  fakeCronCreateToken,
  fakeScheduleHourlyToken,
  fakeScheduleOnceToken,
  fakeStatusWatchTargetFileName,
  fakeWatchJobName,
  type FakeCheckSpec,
  type FakeClaudePrompt,
  type FakeClaudeToolCall,
  type FakeStatusWatchTarget,
} from './jiraE2e/fakeClaudeContract';
import type { ScheduleRecord } from '../scheduler/types';
import { defaultCompactGrowthTokens } from '../utils/compactOnIdle';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const deployBase = 'Deploy';

/** The windows of the topic marks in this flow (production: 20 s, 60 s, 5 min, 5 s). */
const settleMs = 800;
const gapMs = 2000;
const sweepMs = 3000;
const bootWaveDelayMs = 1000;
const replyTimeoutMs = 20 * 1000;
const agentTimeoutMs = 60 * 1000;
/** A name that must wait out the settle time and the gap, with room for a loaded box. */
const renameTimeoutMs = gapMs + settleMs + 15 * 1000;
/** The checks run every minute (the production minimum is five). */
const checkCronIntervalMs = 60 * 1000;
/** A check run: the next tick, plus the time a loaded machine needs to run it. */
const checkRunTimeoutMs = 2 * 60 * 1000;
/** A `/sleep` that stops a worker waits up to 10 s for it, and one that interrupts a turn up to 10 s for its end. */
const sleepTimeoutMs = 60 * 1000;
/** How long the flow watches for an agent process that must NOT start: past a check's tick, which would have woken the agent. */
const noWakeWatchMs = checkCronIntervalMs + 15 * 1000;
const baselineContextTokens = 40_000;
const grownContextTokens = baselineContextTokens + defaultCompactGrowthTokens + 10_000;
/** The work of the turn `/sleep` interrupts: far longer than the flow waits. */
const longTurnWorkMs = 10 * 60 * 1000;
/** The limit's reset: ahead of the sleep, well inside the flow. */
const limitResetAheadMs = 70 * 1000;
/** After the reset, how long nothing may resume the agent. */
const afterResetWatchMs = 45 * 1000;
const secondsPerQuarter = 90 * 24 * 60 * 60;
/** A worker outlives the flow: only a stop ends it. */
const workerLifetimeMs = 60 * 60 * 1000;

const hourlyJobName = 'check the deploy';
const quarterlyLabel = 'quarterly';
const disk: FakeCheckSpec = { name: 'disk space', cron: '* * * * *', checkCommand: 'test -d .' };
const shownWatchName = fakeWatchJobName.replace(/^watch /, '');
const quietWatchName = 'watch script';
const sleepNoteStart = '[charness] The operator put this topic to sleep with /sleep at ';
const sleepStopLine = '[sleep] ';
const asleepTitle = '💤 Asleep. Your next message wakes the agent.';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let topicThreadId = 0;
let defaultTmuxSessionsBefore: string[] = [];
/** The worker that IS an agent's (a `claude` process): the one `/sleep` stops. */
let agentWorker: ChildProcess | null = null;
let agentWorkerExit: Promise<NodeJS.Signals | null> | null = null;
/** The worker that is no agent's (a plain `sleep`): left running under a quiet watch. */
let plainWorker: ChildProcess | null = null;
let agentWorkerRunDir = '';
let agentWorkerFolder = '';

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

function removeInstanceSync(): void {
  agentWorker?.kill('SIGKILL');
  plainWorker?.kill('SIGKILL');
  removeIsolatedInstanceSync(layout, charness);
}

function getToolCalls(tool: string): FakeClaudeToolCall[] {
  return readJsonLines<FakeClaudeToolCall>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.toolCalls)).filter((call) => call.tool === tool);
}

function listPrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

/** The session launches of the fake so far: a resume of the sleeping conversation is one. */
function countSessionLaunches(): number {
  return readJsonLines<{ isSessionLaunch: boolean }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.launches)).filter((launch) => launch.isSessionLaunch).length;
}

/** How many of the topic's turns the bot has read the end of. */
function countTurnEnds(): number {
  return countJsonStreamTurnEnds(getCharness().output, `${group.id}:${topicThreadId}`);
}

/**
 * Wait until the bot has read the end of the turn a message sent after `turnEndsBefore` was counted started. The fake runs one turn at
 * a time and every earlier turn's end was awaited, so the next end is this turn's. A tool's effect (a persisted job) shows mid-turn,
 * before the turn ends: a `/sleep` sent on it alone finds the turn running and asks about it.
 */
async function waitForTurnEnd(label: string, turnEndsBefore: number): Promise<void> {
  await getCharness().waitFor(`the bot to read the end of ${label}'s turn`, agentTimeoutMs, () => countTurnEnds() > turnEndsBefore);
}

function countCompactions(): number {
  return readJsonLines(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.compactions)).length;
}

function readPersistedSchedules(): ScheduleRecord[] {
  const persisted: { schedules?: Record<string, ScheduleRecord> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return Object.values(persisted.schedules ?? {});
}

/** The context size the bot read at the topic's last turn end (`state.json`'s compaction record): read once that turn has ended. */
function readLastContextTokens(): number | undefined {
  const persisted: { compactIdleTracking?: Record<string, { lastContextTokens?: number }> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return persisted.compactIdleTracking?.[`${group.id}:${topicThreadId}`]?.lastContextTokens;
}

function setContextTokens(firstCallTokens: number, lastCallTokens: number = firstCallTokens): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeContextTokensFileName), `${firstCallTokens} ${lastCallTokens}`);
}

async function waitForTopicName(name: string): Promise<void> {
  await getCharness().waitFor(`the topic to be called «${name}» (it is «${fakeTelegram.getTopicName(topicThreadId)}»)`, renameTimeoutMs, () => fakeTelegram.getTopicName(topicThreadId) === name);
}

/** The operator sends a message (behind `command` when given: `/claude <label> <text>`); resolves the prompt the fake read for it. */
async function sendAndAwaitPrompt(label: string, text: string, command?: string): Promise<FakeClaudePrompt> {
  fakeTelegram.pushOperatorMessage(topicThreadId, `${command === undefined ? '' : `${command} `}${label} ${text}`);
  let found: FakeClaudePrompt | undefined;
  await getCharness().waitFor(`the agent to read ${label}`, agentTimeoutMs, () => {
    found = listPrompts().find((prompt) => prompt.text.includes(label));
    return found !== undefined;
  });
  if (!found) throw new Error(`no prompt for ${label}`);
  return found;
}

/** The agent arms one more schedule; resolves once it is persisted and the arming turn has ended. */
async function armAndAwait(label: string, text: string, scheduleName: string): Promise<void> {
  const createsBefore = getToolCalls('schedule_create').length;
  const turnEndsBefore = countTurnEnds();
  fakeTelegram.pushOperatorMessage(topicThreadId, `${label} ${text}`);
  await getCharness().waitFor(`the agent to arm «${scheduleName}»`, agentTimeoutMs, () => getToolCalls('schedule_create').length > createsBefore);
  for (const created of getToolCalls('schedule_create').slice(createsBefore)) assert.doesNotMatch(created.outcome, /^error:/, created.outcome);
  await getCharness().waitFor(`«${scheduleName}» to be persisted`, replyTimeoutMs, () => readPersistedSchedules().some((record) => record.name === scheduleName));
  await waitForTurnEnd(label, turnEndsBefore);
}

/** A live process for a worker: spawned before its watch is armed, as an agent launches one. */
async function spawnWorker(command: string, args: readonly string[], options: { cwd: string; isDetached: boolean }): Promise<ChildProcess> {
  const started = spawn(command, args, { stdio: 'ignore', cwd: options.cwd, detached: options.isDetached });
  await new Promise<void>((resolve, reject) => {
    started.once('spawn', resolve);
    started.once('error', reject);
  });
  if (options.isDetached) started.unref();
  return started;
}

/** `/sleep`; resolves the bot's confirmation. */
async function askToSleep(): Promise<FakeTelegramMessage> {
  return topic.sendAndAwaitReply('/sleep', '💤 Put this topic to sleep now?');
}

/** Tap «💤 Sleep» on a confirmation; resolves the result its message became. */
async function confirmSleep(confirmation: FakeTelegramMessage): Promise<string> {
  await topic.tapAndAwaitAnswer(confirmation, topic.getButtonData(confirmation, '💤 Sleep'));
  await getCharness().waitFor('the confirmation to become the result', sleepTimeoutMs, () => confirmation.text.startsWith(asleepTitle));
  assert.deepEqual(topic.getKeyboardLabels(confirmation), [], 'the result has no keyboard: the screen is consumed');
  return confirmation.text;
}

describe('/sleep puts a topic to sleep now and removes what would wake it, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-sleep-', [projectFolder], getFlowDeadlineMs());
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
      // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv({
        scheduleMinFireIntervalMs: checkCronIntervalMs,
        checkStatusIntervalMs: checkCronIntervalMs,
        topicIndicatorSettleMs: settleMs,
        topicIndicatorMinRenameGapMs: gapMs,
        topicIndicatorSweepMs: sweepMs,
        topicIndicatorBootWaveDelayMs: bootWaveDelayMs,
      }),
    });
  });

  after(async () => {
    agentWorker?.kill('SIGKILL');
    plainWorker?.kill('SIGKILL');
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
    await topic.waitForMessage('the welcome of the new topic', () => true);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    setContextTokens(baselineContextTokens);
    await sendAndAwaitPrompt('WARM-1', '[fake:answer] hello');
    await waitForTopicName(`${deployBase} 🟢`);
    await getCharness().waitFor('the bot to read the turn\'s context size', replyTimeoutMs, () => readLastContextTokens() === baselineContextTokens);
  });

  it('nothing runs or is armed, the context grew: /sleep sleeps AT ONCE — compacted first, then stopped — `/status` says sleeping, the name takes 💤, and a second /sleep says it already sleeps', async () => {
    setContextTokens(grownContextTokens);
    await sendAndAwaitPrompt('GROW-1', '[fake:answer] a big task');
    await getCharness().waitFor('the bot to read the grown context at the turn\'s end', replyTimeoutMs, () => readLastContextTokens() === grownContextTokens);
    const compactionsBefore = countCompactions();
    const messagesBefore = topic.listMessages().length;
    const result = await topic.sendAndAwaitReply('/sleep', asleepTitle);
    assert.equal(result.text, asleepTitle, 'nothing was armed: the one line');
    // The compaction is /sleep's own: its line says so, never «on idle».
    const compactionLines = topic.listMessages().slice(messagesBefore).filter((message) => message.text.startsWith('🧹')).map((message) => message.text);
    assert.deepEqual(compactionLines, ['🧹 Compacted before /sleep to save tokens via cache.\n/compact_on_idle — turn it off or show the summary.']);
    assert.equal(result.reply_markup, undefined, 'no question: nothing ran');
    assert.equal(countCompactions(), compactionsBefore + 1, 'the idle mark\'s compaction ran, the context having grown');
    const output = getCharness().output;
    const compactingAt = output.indexOf(`${sleepStopLine}-1001111111111:${topicThreadId} compacting before the stop`);
    const stoppedAt = output.indexOf(`${sleepStopLine}-1001111111111:${topicThreadId} process stopped`);
    assert.ok(compactingAt >= 0 && compactingAt < stoppedAt, 'compacted BEFORE the stop');
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.match(report.text, /^💤 .+ · sleeping, resumes on the next message$/m);
    await waitForTopicName(`${deployBase} 💤`);
    const again = await topic.sendAndAwaitReply('/sleep', '💤');
    assert.equal(again.text, '💤 Already asleep — only a message wakes it.');
  });

  it('a start command with text wakes it: the agent reads the text, with the sleep\'s note; the agent then holds a CronCreate job and arms an hourly job, a one-shot three months ahead, a watchdog, a watch on a plain process and the real watch recipe on a live `claude` worker', async () => {
    const launchesBefore = countSessionLaunches();
    const turnEndsBefore = countTurnEnds();
    // TGC-55: the text typed after `/claude` on a sleeping topic reaches the resumed agent (it was dropped).
    const woken = await sendAndAwaitPrompt('SETUP-1', `[fake:answer] ${fakeCronCreateToken} ${fakeScheduleHourlyToken(hourlyJobName)} ${fakeScheduleOnceToken(secondsPerQuarter, quarterlyLabel)}`, '/claude');
    assert.equal(countSessionLaunches(), launchesBefore + 1, 'the command resumed the conversation');
    assert.equal(listPrompts().filter((prompt) => prompt.text.includes('SETUP-1')).length, 1, 'the text reached the agent once');
    assert.ok(woken.text.includes(sleepNoteStart), 'the prompt that woke it carries the note of the sleep');
    await getCharness().waitFor('the hourly and the quarterly job', replyTimeoutMs, () => readPersistedSchedules().filter((record) => record.name === hourlyJobName || record.name === `queued ${quarterlyLabel}`).length === 2);
    await waitForTurnEnd('SETUP-1', turnEndsBefore);

    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeCheckSpecFileName), JSON.stringify(disk));
    await armAndAwait('SETUP-2', '[fake:arm-check] keep an eye on the disk', disk.name);

    const startedPlainWorker = await spawnWorker('sleep', ['3600'], { cwd: getLayout().testRoot, isDetached: false });
    plainWorker = startedPlainWorker;
    const plainPid = startedPlainWorker.pid ?? 0;
    const quietWatch: FakeCheckSpec = { name: quietWatchName, cron: '* * * * *', checkCommand: `kill -0 ${plainPid} 2>/dev/null || { echo "worker ${plainPid} exited"; exit 1; }` };
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeCheckSpecFileName), JSON.stringify(quietWatch));
    await armAndAwait('SETUP-3', '[fake:arm-check] watch the script you started', quietWatchName);

    // The agent's worker: a `claude -p` process — `node …/claude -p …`, as an npm install of Claude Code runs (here a script that only
    // waits) — detached into its own process group, in its own worktree, as the delegate skill launches one. Not `sleep` under the
    // name `claude`: a multicall coreutils build (uutils) refuses to run under a name it does not know, and the worker dies at once.
    const binDir = path.join(getLayout().testRoot, 'worker-bin');
    fs.mkdirSync(binDir);
    const workerScript = path.join(binDir, 'claude');
    fs.writeFileSync(workerScript, `setTimeout(() => {}, ${workerLifetimeMs});\n`);
    agentWorkerFolder = path.join(getLayout().testRoot, 'worktree-s2');
    agentWorkerRunDir = path.join(getLayout().testRoot, 'run-s2');
    fs.mkdirSync(agentWorkerFolder);
    fs.mkdirSync(agentWorkerRunDir);
    fs.writeFileSync(path.join(agentWorkerRunDir, 'events.jsonl'), '{}\n');
    const startedAgentWorker = await spawnWorker(process.execPath, [workerScript, '-p', '--session-id', 'worker-s2'], { cwd: agentWorkerFolder, isDetached: true });
    agentWorker = startedAgentWorker;
    agentWorkerExit = new Promise((resolve) => startedAgentWorker.once('exit', (_code, signal) => resolve(signal)));
    const target: FakeStatusWatchTarget = { pid: startedAgentWorker.pid ?? 0, runDir: agentWorkerRunDir };
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeStatusWatchTargetFileName), JSON.stringify(target));
    await armAndAwait('SETUP-4', '[fake:arm-watch] watch the builder you just launched', fakeWatchJobName);
    await waitForTopicName(`${deployBase} ⏳`);
    assert.equal(startedAgentWorker.exitCode, null, 'precondition: the `claude` worker runs');
    assert.equal(startedPlainWorker.exitCode, null, 'precondition: the plain worker runs');
  });

  let sleepResult = '';

  it('/sleep asks first, naming the worker it will stop and the one that keeps running; «Cancel» changes nothing; an older question is out of date; «💤 Sleep» puts it to sleep', async () => {
    const schedulesBefore = readPersistedSchedules().map((record) => record.id).sort();
    const first = await askToSleep();
    // The worker it cannot prove is an agent's is named too: it runs on, and «everything else is removed» must not hide it.
    assert.match(first.text, new RegExp(`^💤 Put this topic to sleep now\\?\\nWorkers that will be stopped \\(1\\):\\n {2}· ${shownWatchName} — \\d+ min\\n⏳ Workers that keep running \\(1\\) — their end will be noted here, the agent is not woken:\\n {2}· ${quietWatchName.replace(/^watch /, '')} — \\d+ min\\nEverything else that would wake the agent is removed too\\. Your next message wakes it\\.$`), first.text);
    assert.deepEqual(topic.getKeyboardLabels(first), [['💤 Sleep', 'Cancel']], 'two buttons, no choices to tick');
    await topic.tapAndAwaitAnswer(first, topic.getButtonData(first, 'Cancel'));
    await topic.waitForMessageText('the cancelled question', first, (text) => text === 'Cancelled — the topic stays awake.');
    assert.deepEqual(readPersistedSchedules().map((record) => record.id).sort(), schedulesBefore, 'nothing was removed');
    assert.equal(agentWorker?.exitCode, null, 'the worker runs on');

    const stale = await askToSleep();
    const current = await askToSleep();
    const staleAnswer = await topic.tapAndAwaitAnswer(stale, topic.getButtonData(stale, '💤 Sleep'));
    assert.equal(staleAnswer, 'Out of date — send /sleep again.');
    await topic.waitForMessageText('the stale question', stale, (text) => text === 'Out of date — send /sleep again.');
    assert.equal(agentWorker?.exitCode, null, 'an old button did nothing');

    const launchesBefore = countSessionLaunches();
    sleepResult = await confirmSleep(current);
    assert.equal(countSessionLaunches(), launchesBefore, 'the sleep resumed nothing');
  });

  it('the result: every job removed (in the topic\'s words), the agent\'s own job stopped inside it, the `claude` worker stopped with its places, the plain one running — and the processes and the persisted state agree', async () => {
    const lines = sleepResult.split('\n');
    assert.equal(lines[0], asleepTitle);
    assert.equal(lines[1], 'Removed:');
    // One job per line, a repeating one by its rhythm (never its next run, never a cron expression); the watches are workers, not jobs.
    const removedLines = lines.slice(2, 5);
    assert.ok(removedLines.includes(`  · every hour at :00 · ${hourlyJobName}`), sleepResult);
    assert.ok(removedLines.includes(`  · check · ${disk.name}`), sleepResult);
    assert.ok(removedLines.some((line) => new RegExp(`^ {2}· \\d{4}-\\d{2}-\\d{2} at \\d{2}:\\d{2} · queued ${quarterlyLabel}$`).test(line)), `a one-shot by its date and time: ${sleepResult}`);
    assert.equal(lines[5], 'Stopped inside the agent: its own scheduled jobs: 1.');
    assert.equal(lines[6], 'Workers stopped:');
    assert.equal(lines[7], `  · ${shownWatchName} (run folder ${agentWorkerRunDir}, worktree ${agentWorkerFolder})`);
    assert.equal(lines[8], '⏳ Workers still running: 1 — their end will be noted here, the agent is not woken.');
    assert.equal(lines.length, 9, sleepResult);

    assert.equal(await agentWorkerExit, 'SIGTERM', 'the `claude` worker\'s process group got SIGTERM');
    agentWorker = null;
    assert.equal(plainWorker?.exitCode, null, 'the plain worker was never signalled');
    await getCharness().waitFor('the sleep to be persisted', replyTimeoutMs, () => readPersistedSchedules().length === 1);
    const [quiet] = readPersistedSchedules();
    assert.equal(quiet.name, quietWatchName);
    assert.equal(quiet.isWakeQuiet, true);
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.match(report.text, /^💤 .+ · sleeping, resumes on the next message$/m);
    await waitForTopicName(`${deployBase} ⏳`);
  });

  it('nothing wakes it: the plain worker exits, its watch says so in one line that wakes nobody and is gone — no agent process starts, the name takes 💤', async () => {
    const launchesBefore = countSessionLaunches();
    const promptsBefore = listPrompts().length;
    await new Promise((resolve) => setTimeout(resolve, noWakeWatchMs));
    assert.equal(countSessionLaunches(), launchesBefore, 'no resume while it sleeps (a check tick came and went)');
    plainWorker?.kill('SIGKILL');
    const checkIsQuietEnd = (message: FakeTelegramMessage): boolean => message.text.startsWith(`🔔 Check "${quietWatchName}" fired.`);
    await getCharness().waitFor('the quiet watch\'s end', checkRunTimeoutMs, () => topic.listMessages().some(checkIsQuietEnd));
    const ended = topic.listMessages().find(checkIsQuietEnd);
    assert.ok(ended);
    assert.ok(ended.text.startsWith(`🔔 Check "${quietWatchName}" fired. The agent sleeps and is not woken for it.\n`), ended.text);
    assert.match(ended.text, /<blockquote expandable>exit 1\n\nworker \d+ exited<\/blockquote>$/, 'the failure folded under it, as any check\'s');
    assert.equal(ended.isSilent, true);
    plainWorker = null;
    await getCharness().waitFor('the quiet watch to be removed', replyTimeoutMs, () => readPersistedSchedules().length === 0);
    await waitForTopicName(`${deployBase} 💤`);
    await new Promise((resolve) => setTimeout(resolve, settleMs + gapMs));
    assert.equal(countSessionLaunches(), launchesBefore, 'the watch\'s end resumed nothing');
    assert.equal(listPrompts().length, promptsBefore, 'the agent read nothing');
  });

  it('a message wakes the agent: its prompt carries ONE note — the removed jobs with their prompts, the stopped worker with its places, what the process lost', async () => {
    const woken = await sendAndAwaitPrompt('WAKE-2', '[fake:answer] what happened?');
    const noteStart = woken.text.indexOf(sleepNoteStart);
    assert.ok(noteStart >= 0, 'the note rides the waking prompt');
    assert.equal(woken.text.split(sleepNoteStart).length, 2, 'one note');
    const note = woken.text.slice(noteStart, woken.text.indexOf('WAKE-2'));
    assert.match(note, /Your process took with it: 1 session-only CronCreate job\(s\)\./);
    assert.match(note, new RegExp(`- "${hourlyJobName}" — .+; prompt: ${hourlyJobName} \\[fake:answer\\] scheduled`));
    assert.match(note, new RegExp(`- "queued ${quarterlyLabel}" — `));
    assert.match(note, new RegExp(`- "${disk.name}" — `));
    assert.ok(note.includes(`- "${shownWatchName}" — PID `) && note.includes(`run directory ${agentWorkerRunDir}`) && note.includes(`working folder ${agentWorkerFolder}`), note);
    assert.ok(note.includes(`- "${quietWatchName.replace(/^watch /, '')}" — PID `), 'the worker left running is named too');
    assert.doesNotMatch(note, /This conversation's agent process ended while/, 'no second, lost-work block');
    await waitForTopicName(`${deployBase} 🟢`);
  });

  it('a running turn: /sleep asks first («The agent is working now»), «💤 Sleep» interrupts it and stops the process — the turn never answers', async () => {
    const busy = await sendAndAwaitPrompt('BUSY-1', `[fake:answer] [work-ms:${longTurnWorkMs}] a long task`);
    // The bot has read the turn's start once the name says the topic works.
    await waitForTopicName(`${deployBase} ⏳`);
    const confirmation = await askToSleep();
    assert.equal(confirmation.text, [
      '💤 Put this topic to sleep now?',
      'The agent is working now: its turn will be interrupted.',
      'Everything else that would wake the agent is removed too. Your next message wakes it.',
    ].join('\n'));
    const result = await confirmSleep(confirmation);
    assert.equal(result, asleepTitle);
    assert.throws(() => process.kill(busy.pid, 0), 'the agent\'s process is gone');
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.match(report.text, /^💤 .+ · sleeping, resumes on the next message$/m);
    assert.ok(!readJsonLines<{ issueKey: string }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.answers)).some((answer) => answer.issueKey === 'BUSY-1'), 'the interrupted turn never answered');
  });

  it('an armed usage-limit wait: /sleep cancels it and rewrites its notice — the reset comes and goes and nothing resumes the agent', async () => {
    // The note of the last sleep rides a plain wake first: it quotes the removed jobs' prompts, whose fake tokens would choose the
    // limit turn's mode before its own.
    await sendAndAwaitPrompt('WAKE-3', 'hello again');
    await waitForTopicName(`${deployBase} 🟢`);
    const resetsAt = new Date(Date.now() + limitResetAheadMs);
    await sendAndAwaitPrompt('LIMIT-1', `[fake:usage-limit-once] [limit-resets:${resetsAt.toISOString()}] carry on`);
    const notice = await topic.waitForMessage('the limit wait\'s notice', (message) => message.text.includes('Usage limit reached'));
    assert.match(notice.text, /will auto-resume after reset/, 'precondition: the notice promises a resume');
    // Read now: the edit below changes this very message.
    const resetText = /after reset \(~([^)]+)\)/.exec(notice.text)?.[1] ?? 'the reset';
    const result = await topic.sendAndAwaitReply('/sleep', asleepTitle);
    assert.equal(result.text, `${asleepTitle}\nThe wait for the usage limit's reset is cancelled.`);
    // The older notice no longer promises what will not happen — and still says which limit, and when it resets.
    await topic.waitForMessageText('the limit notice rewritten', notice, (text) => text.startsWith('🚧 Usage limit reached (resets ~'));
    assert.equal(notice.text, `🚧 Usage limit reached (resets ~${resetText}) — the wait was cancelled by /sleep: nothing resumes by itself.`);
    const launchesBefore = countSessionLaunches();
    const promptsBefore = listPrompts().length;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, resetsAt.getTime() - Date.now()) + afterResetWatchMs));
    assert.equal(listPrompts().length, promptsBefore, 'no «continue» reached the agent at the reset');
    assert.equal(countSessionLaunches(), launchesBefore, 'nothing resumed the conversation');
  });

  it('a usage-limit wait told as an open request\'s answer («the answer will come after…»): /sleep rewrites that answer too', async () => {
    await topic.sendAndAwaitReply('/verbosity stream_answers', '✅ This topic shows: Stream + answers');
    await sendAndAwaitPrompt('WAKE-4', 'hello again');
    const resetsAt = new Date(Date.now() + limitResetAheadMs);
    const limitId = fakeTelegram.pushOperatorMessage(topicThreadId, `LIMIT-2 [fake:usage-limit-once] [limit-resets:${resetsAt.toISOString()}] carry on`);
    const answer = await topic.waitForMessage('the request\'s limit answer', (message) => message.message_id > limitId && message.text.includes('the answer will come after'));
    const resetText = /the answer will come after ([^.]+)\./.exec(answer.text)?.[1] ?? 'the reset';
    const result = await topic.sendAndAwaitReply('/sleep', asleepTitle);
    assert.equal(result.text, `${asleepTitle}\nThe wait for the usage limit's reset is cancelled.`);
    await topic.waitForMessageText('the request\'s limit answer rewritten', answer, (text) => text.startsWith('🚧 Usage limit reached (resets ~'));
    assert.equal(answer.text, `🚧 Usage limit reached (resets ~${resetText}) — the wait was cancelled by /sleep: nothing resumes by itself.`);
  });
});
