/**
 * @description The idle compaction waits for the context to GROW, and a topic that only the bot itself wakes is compacted before it
 * sleeps once it has, at PROCESS level: the BUILT charness started the way an isolated instance is (`scripts/run-isolated.sh`) against
 * the fake Bot API of `telegramE2e/fakeTelegram.ts`, with the fake `claude` as the agent — it writes the context size the test sets
 * (`fakeClaudeContextTokensFileName`) into each turn's transcript record, as the real CLI leaves it — and the idle window cut to seconds
 * (`AGENT_IDLE_MINUTES`). The owner's rules (2026-11-22): «compaction first, then the topic goes to sleep» — but «if the context did not
 * grow much there is no point in compacting»: the baseline is the context of the FIRST model call after the last compaction (the
 * summary, the instructions and skills loaded again, the prompt), read from the transcript, and growth of 30 000 tokens over it is what
 * makes a compaction worth it. The incident behind it: a live
 * orchestrating topic, woken only by its own checks and worker watches, slept at every idle mark for 31 hours and was never compacted
 * again. One flow, in order:
 *
 *   boot → the topic is bound, its agent started, and one answered turn of a PERSON (context 40 000) is the baseline; the same turn
 *     arms a one-shot scheduler job (the fake agent creates it on the bot's MCP, as an orchestrating agent arms a check) that fires
 *     long after the first sleep
 *   → the topic sits idle: it has not grown, so the idle mark does NOT compact. A silent line explains why and the name takes 💤
 *   → the context grows to 80 000 and the scheduler job — not a person — wakes the sleeping conversation: the agent takes one turn
 *   → the topic sits idle again: it grew by 40 000, so the idle mark compacts it (a notice, the agent's `/compact`) BEFORE the second
 *     stop and the second 💤; the baseline is dropped with the compaction
 *   → a person's turn after the compaction is one big task: its first call saw 45 000, it ended at 120 000. The baseline starts over from
 *     the FIRST CALL — not the compaction's own `post=` figure, not where the turn ended — so at the next idle mark the context has grown
 *     by 75 000 and is compacted again before the third sleep (a baseline taken at the turn's end would have let it sleep at 120 000)
 *
 *   → the deploy: a turn grows the context again, then the bot is stopped and started with the saved figures removed — what every idle topic
 *     holds when a bot that has never kept them is replaced by one that does — and the idle mark reads the conversation's transcript AT the
 *     mark: it grew by 50 000 since its first call after the last compaction, so it is compacted (a bot that read the figures only at a turn's
 *     end would find none, and put the topic to sleep uncompacted)
 *   → the CLI's own overflow compaction replaces the epoch: a turn gives a baseline of 30 000; the next turn overflows (the CLI compacts by
 *     itself, the bot issued nothing) and its first call after that saw 52 000 — NOT below the old baseline, so no shrink shows it — and the
 *     baseline becomes the new epoch's 52 000, not the old epoch's 30 000 (which would read 22 000 of growth that did not happen)
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 * The decision's branches and the module's reading of the context are `compactOnIdle.test.ts`'s and `compactOnIdleGrowth.test.ts`'s.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeContextTokensFileName, fakeClaudeLogFileNames, fakeScheduleOnceToken, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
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
import { assertOnceSaved, getAgentTurns, restartCharnessWithState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { enDict } from '../i18n/en';
import { defaultCompactGrowthTokens } from '../utils/compactOnIdle';
import type { CompactIdleTrackingEntry } from '../state';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const topicBaseName = 'Orchestrator';
const sleepingName = `${topicBaseName} 💤`;

/** The idle window of the instance, in minutes (12 s): the fire comes this long after the last activity. */
const idleWindowMinutes = '0.2';
/** The windows of the topic marks in this flow (production: 20 s, 60 s, 5 min, 5 s), cut as `topicStatusIdleE2e` cuts them. */
const settleMs = 800;
const gapMs = 2000;
const sweepMs = 3000;
const bootWaveDelayMs = 1000;
const replyTimeoutMs = 20 * 1000;
/** A name that must wait out the settle time and the gap, with room for a loaded box. */
const renameTimeoutMs = gapMs + settleMs + 15 * 1000;
/** The idle mark, the compaction it makes and the stop, with room for a loaded box. */
const idleStopTimeoutMs = 120 * 1000;
/**
 * When the scheduler job fires, counted from the turn that arms it: well past the first idle mark (12 s), its compaction and its stop,
 * so the job meets a SLEEPING conversation, as a check or a worker watch of a live orchestrating topic does. The flow checks that
 * this held (it fails as «precondition not met» on a box too loaded for it) instead of passing a weaker scenario.
 */
const schedulerJobDelaySeconds = 50;
const schedulerJobLabel = 'SCHED-1';
/** The prompt the scheduler job delivers (the fake's `schedule-once` text) — not the warm-up's own, which only names the label. */
const schedulerJobPrompt = `${schedulerJobLabel} [fake:answer] scheduled`;
/** The job's turn, with room for the wait for the job itself. */
const schedulerWakeTimeoutMs = (schedulerJobDelaySeconds + 60) * 1000;
/**
 * The context sizes of the conversation's turns, in tokens: the baseline (the first turn's first and last calls both), what the
 * scheduler job's turn grows it to, and the big task after the compaction — whose first call saw 45 000 and last call 120 000.
 */
const baselineContextTokens = 40_000;
const grownContextTokens = baselineContextTokens + defaultCompactGrowthTokens + 10_000;
const bigTaskFirstCallTokens = 45_000;
const bigTaskLastCallTokens = 120_000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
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

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

function listPrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

/** One record per `/compact` turn the fake agent ran. */
function countCompactions(): number {
  return readJsonLines<{ sessionId: string; pid: number }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.compactions)).length;
}

/** How many times the bot's console said `line`. */
function countConsoleLines(line: string): number {
  return getCharness().output.split(line).length - 1;
}

/** The notice the idle compaction posts into the topic (its first line). */
const idleNoticeStart = enDict['compactOnIdle.notice'].split('\n')[0];
const getSleepExplanations = () => fakeTelegram.calls.filter(({ method, payload }) => method === 'sendMessage' &&
  payload.message_thread_id === topicThreadId && String(payload.text).startsWith('💤 Asleep without compacting:'));

function countIdleNotices(): number {
  return topic.listMessages().filter((message) => message.text.startsWith(idleNoticeStart)).length;
}

/** What the bot logs when an idle mark finds the context has not grown enough: the compaction is skipped, the stop still follows. */
function getNotGrownSkipLine(): string {
  return `[compact-on-idle] ${topicKey} timer fired but the compaction is skipped: the context grew by`;
}

/** The context sizes the fake agent writes into the transcript of every turn it ends from now on: its first model call's and its last's. */
function setContextTokens(firstCallTokens: number, lastCallTokens: number = firstCallTokens): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeContextTokensFileName), `${firstCallTokens} ${lastCallTokens}`);
}

/** The topic's idle-compaction bookkeeping as the bot saved it. */
function readTracking(): CompactIdleTrackingEntry | undefined {
  const persisted: { compactIdleTracking?: Record<string, CompactIdleTrackingEntry> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return persisted.compactIdleTracking?.[topicKey];
}

const getStopLine = (): string => `[compact-on-idle] ${topicKey} process stopped; the session sleeps`;
const getCompactedLine = (): string => `[ClaudeJson] compacted ${topicKey}`;

/** The topic's idle notices and the renames to 💤, in the order the fake Bot API received them. */
function listNoticeAndSleepCalls(): Array<'notice' | 'sleep'> {
  return fakeTelegram.calls.flatMap((call): Array<'notice' | 'sleep'> => {
    if (call.method === 'sendMessage' && call.payload.message_thread_id === topicThreadId && String(call.payload.text).startsWith(idleNoticeStart)) return ['notice'];
    if (call.method === 'editForumTopic' && call.payload.message_thread_id === topicThreadId && call.payload.name === sleepingName) return ['sleep'];
    return [];
  });
}

describe('The idle compaction waits for the context to grow, and a topic woken only by the bot is then compacted before it sleeps, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-compactsleep-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fs.mkdirSync(layout.fakeStateDir, { recursive: true });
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
        topicIndicatorSettleMs: settleMs,
        topicIndicatorMinRenameGapMs: gapMs,
        topicIndicatorSweepMs: sweepMs,
        topicIndicatorBootWaveDelayMs: bootWaveDelayMs,
      }),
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

  it('boots, binds the topic, starts its agent; a person\'s turn is the baseline (40 000 tokens) and arms a one-shot scheduler job that fires long after the first sleep', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    topicThreadId = fakeTelegram.pushTopicCreated(topicBaseName);
    topicKey = `${group.id}:${topicThreadId}`;
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    await topic.waitForMessage('the welcome of the new topic', () => true);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    setContextTokens(baselineContextTokens);
    const warmUpMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `WARM-1 [fake:answer] hello ${fakeScheduleOnceToken(schedulerJobDelaySeconds, schedulerJobLabel)}`);
    await topic.waitForMessage('the warm-up answer', (message) => message.message_id > warmUpMessageId && message.text.includes('WARM-1'));
    await getCharness().waitFor('the bot to read the turn\'s context size', replyTimeoutMs, () => readTracking()?.baselineContextTokens === baselineContextTokens);
    assert.equal(readTracking()?.lastContextTokens, baselineContextTokens, 'the first turn of a conversation never compacted is its baseline');
  });

  it('the first idle mark finds no growth: the process stops, one silent line says why, and the name takes 💤', async () => {
    await getCharness().waitFor('the first idle stop', idleStopTimeoutMs, () => countConsoleLines(getStopLine()) === 1);
    assert.equal(countCompactions(), 0, 'the agent was not asked to /compact');
    assert.equal(countConsoleLines(getCompactedLine()), 0);
    assert.equal(countConsoleLines(getNotGrownSkipLine()), 1, 'the console says the context did not grow');
    assert.equal(countIdleNotices(), 0, 'no compaction notice');
    await getCharness().waitFor('the sleep explanation', replyTimeoutMs, () => getSleepExplanations().length > 0);
    const lines = getSleepExplanations();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].payload.disable_notification, true);
    assert.match(String(lines[0].payload.text), /grew by 0 tokens; the threshold is 30k/);
    await getCharness().waitFor(`the topic to be called «${sleepingName}»`, renameTimeoutMs, () => fakeTelegram.getTopicName(topicThreadId) === sleepingName);
    assert.deepEqual(listNoticeAndSleepCalls(), ['sleep']);
    assert.ok(
      !listPrompts().some((prompt) => prompt.text.includes(schedulerJobPrompt)),
      'precondition not met: the scheduler job fired before the first sleep — the box is too loaded for this flow\'s window',
    );
  });

  it('the context grows to 80 000 and the scheduler job — not a person — wakes the sleeping conversation: the agent takes one turn, and the bot reads its size', async () => {
    setContextTokens(grownContextTokens);
    // The job's prompt is no request of a person: the fake takes it as a turn of its own (logged under the job's label).
    await getCharness().waitFor('the agent to take the scheduler job\'s turn', schedulerWakeTimeoutMs, () => getAgentTurns(getLayout(), schedulerJobLabel).length === 1);
    assert.equal(listPrompts().filter((prompt) => prompt.text.includes(schedulerJobPrompt)).length, 1, 'the job\'s prompt reached the agent once');
    await getCharness().waitFor('the bot to read the grown context', replyTimeoutMs, () => readTracking()?.lastContextTokens === grownContextTokens);
    assert.equal(readTracking()?.baselineContextTokens, baselineContextTokens, 'growth moves the newest figure only: the baseline stays the first turn\'s');
  });

  it('the next idle mark finds the growth (40 000 of the 30 000 needed) and compacts BEFORE the stop — a notice and a /compact come before the second stop and the second 💤; the baseline is dropped', async () => {
    await getCharness().waitFor('the second idle stop', idleStopTimeoutMs, () => countConsoleLines(getStopLine()) === 2);
    assert.equal(countCompactions(), 1, 'the agent ran a /compact');
    assert.equal(countConsoleLines(getCompactedLine()), 1, 'the bot saw the compaction complete');
    assert.equal(countIdleNotices(), 1, 'the topic got the idle compaction notice');
    assert.equal(countConsoleLines(getNotGrownSkipLine()), 1, 'only the first idle mark was skipped for the context not having grown');
    // In the console's own order: the compaction completed, then the second stop (the stop line is logged once the process is gone).
    const output = getCharness().output;
    const compactedAt = output.indexOf(getCompactedLine());
    const secondStopAt = output.indexOf(getStopLine(), output.indexOf(getStopLine()) + 1);
    assert.ok(compactedAt >= 0 && compactedAt < secondStopAt, 'the compaction completed BEFORE the second stop');
    await getCharness().waitFor('the second 💤', renameTimeoutMs, () => listNoticeAndSleepCalls().filter((call) => call === 'sleep').length >= 2);
    // In the Bot API's order: 💤 (1), the job's turn, the notice, 💤 (2) — the notice is before the second 💤.
    assert.deepEqual(listNoticeAndSleepCalls(), ['sleep', 'notice', 'sleep']);
    assert.equal(getSleepExplanations().length, 1, 'no second explanation after a compaction');
    await assertOnceSaved(() => {
      const tracking = readTracking();
      assert.equal(tracking?.baselineContextTokens, undefined, 'the compaction dropped the baseline: the next turn that ends starts it over');
      assert.equal(tracking?.lastContextTokens, undefined);
    });
  });

  it('a person\'s big task after the compaction — its first call saw 45 000, it ended at 120 000 — gives a baseline of 45 000, the FIRST call, and the next idle mark compacts again BEFORE the third sleep', async () => {
    setContextTokens(bigTaskFirstCallTokens, bigTaskLastCallTokens);
    const wakeMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, 'WAKE-1 [fake:answer] a big task: read the repository');
    await topic.waitForMessage('the answer of the woken agent', (message) => message.message_id > wakeMessageId && message.text.includes('WAKE-1'));
    await getCharness().waitFor('the bot to read the turn\'s context size', replyTimeoutMs, () => readTracking()?.lastContextTokens === bigTaskLastCallTokens);
    assert.equal(readTracking()?.baselineContextTokens, bigTaskFirstCallTokens, 'the baseline is the first call after the compaction — not the compaction\'s own figure, not where the turn ended');

    await getCharness().waitFor('the third idle stop', idleStopTimeoutMs, () => countConsoleLines(getStopLine()) === 3);
    assert.equal(countCompactions(), 2, 'the context grew by 75 000 since the first call: compacted again before the sleep');
    assert.equal(getSleepExplanations().length, 1);
    assert.equal(countConsoleLines(getCompactedLine()), 2);
    assert.equal(countIdleNotices(), 2);
    assert.equal(countConsoleLines(getNotGrownSkipLine()), 1, 'only the first idle mark found no growth');
    const output = getCharness().output;
    const secondCompactedAt = output.indexOf(getCompactedLine(), output.indexOf(getCompactedLine()) + 1);
    const thirdStopAt = output.indexOf(getStopLine(), output.indexOf(getStopLine(), output.indexOf(getStopLine()) + 1) + 1);
    assert.ok(secondCompactedAt >= 0 && secondCompactedAt < thirdStopAt, 'the second compaction completed BEFORE the third stop');
    await assertOnceSaved(() => assert.equal(readTracking()?.baselineContextTokens, undefined, 'dropped again by the compaction'));
  });
  it('the deploy: the bot is replaced while the topic holds no figures (a state kept before they existed) — the idle mark measures the conversation from its transcript and compacts it, though it was compacted before', async () => {
    setContextTokens(50_000, 100_000);
    const wakeMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, 'WAKE-2 [fake:answer] one more task');
    await topic.waitForMessage('the answer of the woken agent', (message) => message.message_id > wakeMessageId && message.text.includes('WAKE-2'));
    await getCharness().waitFor('the bot to read the turn\'s context size', replyTimeoutMs, () => readTracking()?.lastContextTokens === 100_000);
    assert.equal(readTracking()?.baselineContextTokens, 50_000, 'the first call after the second compaction');
    assert.equal(countCompactions(), 2, 'precondition: compacted twice, the third idle mark is still to come');

    // The bot goes down and comes back with no figures in its state — the compaction stamps and the turn marks stay. The saved activity is
    // dated ahead, so the countdown it arms on boot is a full window, never an overdue one (a box that boots slowly would otherwise
    // find the mark passed): the mark is the one this step looks at.
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      const tracking = persisted.compactIdleTracking?.[topicKey];
      assert.ok(tracking, 'the topic has saved compact-on-idle instants');
      assert.ok(tracking.lastCompactionAt !== undefined && tracking.lastTurnEndAt !== undefined, 'a compaction and a turn since are saved');
      delete tracking.baselineContextTokens;
      delete tracking.lastContextTokens;
      tracking.lastActivityAt = Date.now() + 2 * 60 * 1000;
    });
    await getCharness().waitFor('the compaction at the idle mark, from the figures it measured', idleStopTimeoutMs, () => countConsoleLines(getCompactedLine()) === 1);
    await getCharness().waitFor('the stop after it', idleStopTimeoutMs, () => countConsoleLines(getStopLine()) === 1);
    assert.equal(countCompactions(), 3, 'compacted at the mark although it had no figures: it was measured there');
    assert.equal(getSleepExplanations().length, 1);
    assert.equal(countIdleNotices(), 3);
    assert.equal(countConsoleLines('the context size since the last compaction is not known yet'), 0, 'never held back as «not measured»');
  });
  it('the CLI\'s own overflow compaction replaces the epoch: the baseline becomes the new epoch\'s first call (52 000), though that is no smaller than the old baseline (30 000)', async () => {
    setContextTokens(30_000, 60_000);
    const firstMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, 'WAKE-3 [fake:answer] a task');
    await topic.waitForMessage('the answer of the woken agent', (message) => message.message_id > firstMessageId && message.text.includes('WAKE-3'));
    await getCharness().waitFor('the bot to read the turn\'s context size', replyTimeoutMs, () => readTracking()?.lastContextTokens === 60_000);
    assert.equal(readTracking()?.baselineContextTokens, 30_000, 'precondition: the first call of this epoch');

    // The next turn overflows: the CLI compacts by itself (no `/compact` of the bot's), and the turn goes on in the new epoch.
    const compactionsBefore = countCompactions();
    setContextTokens(52_000, 70_000);
    const overflowMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, 'OVER-1 [fake:overflow] a task so big the CLI compacts by itself');
    await topic.waitForMessage('the answer of the overflowing turn', (message) => message.message_id > overflowMessageId && message.text.includes('OVER-1'));
    await getCharness().waitFor('the bot to read the overflowing turn\'s context size', replyTimeoutMs, () => readTracking()?.lastContextTokens === 70_000);
    assert.equal(readTracking()?.baselineContextTokens, 52_000, 'measured from the new epoch\'s first call: the growth is 18 000, not the 40 000 the old baseline would read');
    assert.equal(countCompactions(), compactionsBefore, 'the bot issued no compaction: the CLI\'s own is not one of its `/compact` turns');
  });
});
