/**
 * @description `/sleep` on the PER-TURN Claude backend, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API, with the fake `claude` as the agent and the idle window cut to seconds
 * (`AGENT_IDLE_MINUTES`). A per-turn process stops after every turn, but while the conversation's context grew past the idle
 * compaction's threshold its idle countdown stays armed: at the mark it RESUMES the conversation to compact it (L-D7). The owner's
 * decision of 2026-12-08 — nothing that would wake the agent survives `/sleep`, the idle compaction included — so a stopped per-turn
 * topic with that countdown armed is not «already asleep». One flow, in order:
 *
 *   boot → the topic «Build» is bound, its agent started on json-stream and given one turn (context 40 000), then switched to per-turn
 *   → a per-turn turn grows the context past the threshold; its process stops after it, the countdown stays armed
 *   → `/sleep` puts it to sleep (not «Already asleep»), and the idle mark comes and goes: no process starts, nothing is compacted
 *
 * The entry rule (`getSleepEntry` counts an armed countdown as work): `sleepPlan.test.ts` › "a stopped process with nothing left…"; the
 * json-stream sleep and its compaction before the stop: `sleepCommandE2e.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
import { fakeClaudeContextTokensFileName, fakeClaudeLogFileNames, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import { defaultCompactGrowthTokens } from '../utils/compactOnIdle';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const topicName = 'Build';

/** The idle window: long enough for `/sleep` to come before the mark on a loaded machine, short enough to wait it out. */
const idleWindowMinutes = '0.5';
const idleWindowMs = Number(idleWindowMinutes) * 60 * 1000;
/** Past the idle mark, how long nothing may start or compact. */
const afterIdleMarkWatchMs = 20 * 1000;
const replyTimeoutMs = 20 * 1000;
const agentTimeoutMs = 60 * 1000;
const baselineContextTokens = 40_000;
const grownContextTokens = baselineContextTokens + defaultCompactGrowthTokens + 10_000;
const asleepTitle = '💤 Asleep. Your next message wakes the agent.';
/** What the bot logs when it stops a json-stream process and keeps its conversation (the per-turn stop, the idle stop). */
const perTurnStopLine = 'suspended (code=';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let topicThreadId = 0;
let defaultTmuxSessionsBefore: string[] = [];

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

function listPrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

/** The session launches of the fake so far: a resume of the sleeping conversation is one. */
function countSessionLaunches(): number {
  return readJsonLines<{ isSessionLaunch: boolean }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.launches)).filter((launch) => launch.isSessionLaunch).length;
}

function countCompactions(): number {
  return readJsonLines(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.compactions)).length;
}

/** The context size the bot read at the topic's last turn end (`state.json`'s compaction record). */
function readLastContextTokens(): number | undefined {
  const persisted: { compactIdleTracking?: Record<string, { lastContextTokens?: number }> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return persisted.compactIdleTracking?.[`${group.id}:${topicThreadId}`]?.lastContextTokens;
}

function setContextTokens(tokens: number): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeContextTokensFileName), `${tokens} ${tokens}`);
}

function countPerTurnStops(): number {
  return getCharness().output.split(perTurnStopLine).length - 1;
}

/** The operator sends a message; resolves once the fake read it and the bot read the turn's context at its end. */
async function runTurn(label: string, contextTokens: number): Promise<void> {
  setContextTokens(contextTokens);
  fakeTelegram.pushOperatorMessage(topicThreadId, `${label} [fake:answer] a task`);
  await getCharness().waitFor(`the agent to read ${label}`, agentTimeoutMs, () => listPrompts().some((prompt) => prompt.text.includes(label)));
  await getCharness().waitFor(`the bot to read ${label}'s context at its end`, replyTimeoutMs, () => readLastContextTokens() === contextTokens);
}

describe('/sleep on the per-turn backend removes the idle compaction that would wake it, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-sleep-per-turn-', [projectFolder], getFlowDeadlineMs());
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
      AGENT_IDLE_MINUTES: idleWindowMinutes,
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

  it('boots, binds «Build», gives its agent one turn on json-stream (context 40 000) and switches it to per-turn', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    topicThreadId = fakeTelegram.pushTopicCreated(topicName);
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    await topic.waitForMessage('the welcome of the new topic', () => true);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    await runTurn('WARM-1', baselineContextTokens);
    const switchedId = fakeTelegram.pushOperatorMessage(topicThreadId, '/claude_mode per-turn');
    // The answer comes once the conversation is resumed on the new backend: a process start.
    await topic.waitForMessage('the backend switch answer', (message) => message.message_id > switchedId);
  });

  it('a per-turn turn grows the context past the threshold; its process stops after it, and /sleep puts the topic to sleep — not «Already asleep»', async () => {
    const stopsBefore = countPerTurnStops();
    await runTurn('GROW-1', grownContextTokens);
    await getCharness().waitFor('the per-turn process to stop after the turn', replyTimeoutMs, () => countPerTurnStops() > stopsBefore);
    const result = await topic.sendAndAwaitReply('/sleep', '💤');
    assert.equal(result.text, asleepTitle, 'the armed idle compaction would wake it: it is not already asleep');
  });

  it('the idle mark comes and goes: no process starts and nothing is compacted', async () => {
    const launchesBefore = countSessionLaunches();
    const compactionsBefore = countCompactions();
    await new Promise((resolve) => setTimeout(resolve, idleWindowMs + afterIdleMarkWatchMs));
    assert.equal(countSessionLaunches(), launchesBefore, 'nothing resumed the conversation');
    assert.equal(countCompactions(), compactionsBefore, 'nothing was compacted');
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.match(report.text, /^💤 .+ · sleeping, resumes on the next message$/m);
  });
});
