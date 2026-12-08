/**
 * @description `/quit` after `/sleep`, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API, with the fake `claude` (json-stream) as the agent and the checks ticking every
 * minute. `/sleep` leaves a worker it cannot prove to be an agent's running under a QUIET watch: its end wakes nobody while the topic
 * sleeps. `/quit` releases the conversation; the quiet must go with it — otherwise that still-running watch would never wake the NEXT
 * conversation of the topic either. One flow, in order:
 *
 *   boot → the topic «Train» is bound, its agent started; it arms a watch on a worker that is no agent (a plain script)
 *   → `/sleep`: the worker runs on, its watch is made quiet
 *   → `/quit` releases the conversation: the watch is no longer quiet
 *   → the worker exits: its watch wakes an agent with the failure — a new conversation — as any watch does
 *
 * The state step itself: `state.test.ts` › "clearAgentSessionIds: a released conversation takes its /sleep with it"; a quiet watch's
 * end while the topic still sleeps: `sleepCommandE2e.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram } from './telegramE2e/fakeTelegram';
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
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { fakeCheckSpecFileName, fakeClaudeLogFileNames, type FakeCheckSpec, type FakeClaudePrompt, type FakeClaudeToolCall } from './jiraE2e/fakeClaudeContract';
import type { ScheduleRecord } from '../scheduler/types';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const topicName = 'Train';

const replyTimeoutMs = 20 * 1000;
const agentTimeoutMs = 60 * 1000;
/** The checks run every minute (the production minimum is five). */
const checkCronIntervalMs = 60 * 1000;
/** A check run: the next tick, plus the time a loaded machine needs to run it and wake the agent. */
const checkWakeTimeoutMs = 2 * 60 * 1000 + agentTimeoutMs;
/** The worker outlives the flow: only the test ends it. */
const workerLifetimeMs = 60 * 60 * 1000;
const watchName = 'watch training';
const asleepTitle = '💤 Asleep. Your next message wakes the agent.';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let topicThreadId = 0;
let defaultTmuxSessionsBefore: string[] = [];
/** The worker that is no agent's (a plain node script): `/sleep` leaves it running under a quiet watch. */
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

function listPrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

function readWatch(): ScheduleRecord | undefined {
  const persisted: { schedules?: Record<string, ScheduleRecord> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return Object.values(persisted.schedules ?? {}).find((record) => record.name === watchName);
}

/** When the bot saw the topic's last turn end (`state.json`'s compaction record); `undefined` before the first. */
function readLastTurnEndAt(): number | undefined {
  const persisted: { compactIdleTracking?: Record<string, { lastTurnEndAt?: number }> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return persisted.compactIdleTracking?.[`${group.id}:${topicThreadId}`]?.lastTurnEndAt;
}

describe('/quit after /sleep takes the quiet of the watches with it, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-sleep-quit-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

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
      ...getTelegramFlowTestTimingsEnv({ scheduleMinFireIntervalMs: checkCronIntervalMs }),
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

  it('boots, binds «Train», and its agent arms a watch on a worker that is no agent (a plain script)', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    topicThreadId = fakeTelegram.pushTopicCreated(topicName);
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    await topic.waitForMessage('the welcome of the new topic', () => true);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');

    const script = path.join(getLayout().testRoot, 'train.js');
    fs.writeFileSync(script, `setTimeout(() => {}, ${workerLifetimeMs});\n`);
    const started = spawn(process.execPath, [script], { stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      started.once('spawn', resolve);
      started.once('error', reject);
    });
    worker = started;
    const spec: FakeCheckSpec = { name: watchName, cron: '* * * * *', checkCommand: `kill -0 ${started.pid ?? 0} 2>/dev/null || { echo "worker exited"; exit 1; }` };
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeCheckSpecFileName), JSON.stringify(spec));
    fakeTelegram.pushOperatorMessage(topicThreadId, 'ARM-1 [fake:arm-check] watch the training you started');
    await getCharness().waitFor('the agent to arm the watch', agentTimeoutMs, () => getToolCalls('schedule_create').length === 1);
    await getCharness().waitFor('the watch to be persisted', replyTimeoutMs, () => readWatch() !== undefined);
    // The turn ends before `/sleep`: a turn still running would make it ask first.
    await getCharness().waitFor('the arming turn to end', agentTimeoutMs, () => readLastTurnEndAt() !== undefined);
  });

  it('/sleep leaves the worker running under a quiet watch', async () => {
    const result = await topic.sendAndAwaitReply('/sleep', asleepTitle);
    assert.ok(result.text.includes('⏳ Workers still running: 1'), result.text);
    await getCharness().waitFor('the watch to be made quiet', replyTimeoutMs, () => readWatch()?.isWakeQuiet === true);
    assert.equal(worker?.exitCode, null, 'the worker runs on');
  });

  it('/quit releases the conversation, and the watch is no longer quiet', async () => {
    await topic.sendAndAwaitReply('/quit', 'session');
    await getCharness().waitFor('the quiet to be dropped with the conversation', replyTimeoutMs, () => readWatch()?.isWakeQuiet === undefined);
  });

  it('the worker exits: its watch wakes an agent with the failure, as any watch does', async () => {
    const promptsBefore = listPrompts().length;
    worker?.kill('SIGKILL');
    worker = null;
    await getCharness().waitFor('the watch\'s failure to reach an agent', checkWakeTimeoutMs, () => listPrompts().slice(promptsBefore).some((prompt) => prompt.text.includes(watchName)));
    assert.ok(!topic.listMessages().some((message) => message.text.includes('The agent sleeps and is not woken for it.')), 'not the quiet end of a sleeping topic');
  });
});
