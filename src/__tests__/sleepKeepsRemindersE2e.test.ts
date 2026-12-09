/**
 * @description `/sleep` keeps what the PERSON asked for, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API, with the fake `claude` (json-stream) as the agent. The owner's decision of
 * 2026-12-08 — «the user's own reminders always stay» — on the shapes the live bot really holds: a reminder made with `/reminders`, a
 * job the agent created because the person asked for it (`schedule_create`'s `isUserRequested`), and jobs made before that mark
 * existed (a one-shot months ahead — the owner's dated reminders — and a continuation due within the day). One flow, in order:
 *
 *   boot → the topic «Ops» is bound and its agent started; on the person's request it arms a one-shot three months ahead marked as
 *   asked for, and for its own work an hourly job
 *   → a restart with what an older version left in `state.json`: a `/reminders` reminder firing every minute, a one-shot three months
 *     ahead and one due in two hours made before the mark existed, and a watchdog that still carries an alert an earlier version pinned
 *   → `/sleep` sleeps at once: the result lists the removed jobs (the hourly one, the old continuation, the watchdog), the KEPT ones
 *     (the asked-for job, the old one-shot months ahead) and the reminder; `state.json` holds exactly those; the watchdog's old alert
 *     is unpinned (the one schedule removal — `scheduler/scheduleRemoval.ts`)
 *   → the reminder fires while the topic sleeps — posted and pinned in the topic — and no agent process starts for it
 *
 * The rule's branches (a check asked for, the day-ahead edge, a worker watch never kept): `sleepPlan.test.ts` › "what /sleep does with
 * the topic's schedules"; the mark on `schedule_create`: `schedulerMcp.test.ts` › "a job the user asked for carries the mark"; the rest
 * of `/sleep` end to end: `sleepCommandE2e.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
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
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { restartCharnessWithState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { fakeClaudeLogFileNames, fakeScheduleAskedToken, fakeScheduleHourlyToken, type FakeClaudePrompt, type FakeClaudeToolCall } from './jiraE2e/fakeClaudeContract';
import type { ScheduleRecord } from '../scheduler/types';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const topicName = 'Ops';

const replyTimeoutMs = 20 * 1000;
const agentTimeoutMs = 60 * 1000;
/** The schedules fire at most once a minute here (the production minimum is five). */
const scheduleMinFireIntervalMs = 60 * 1000;
/** A minute-cron fire: the next tick, plus the time a loaded machine needs to post it. */
const scheduleFireTimeoutMs = 2 * 60 * 1000;
const msPerHour = 60 * 60 * 1000;
const secondsPerQuarter = 90 * 24 * 60 * 60;

const hourlyJobName = 'check the deploy';
const askedLabel = 'domain renewal';
const askedJobName = `asked ${askedLabel}`;
const legacyLaterName = 'residence permit renewal';
const legacySoonName = 'resume the e2e run';
const watchdogName = 'disk alert';
const reminderText = 'Take the pills';
const asleepTitle = '💤 Asleep. Your next message wakes the agent.';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let topicThreadId = 0;
let defaultTmuxSessionsBefore: string[] = [];
let legacyAlertId = 0;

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

function getThreadKey(): string {
  return `${group.id}:${topicThreadId}`;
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

function readPersistedSchedules(): ScheduleRecord[] {
  const persisted: { schedules?: Record<string, ScheduleRecord> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return Object.values(persisted.schedules ?? {});
}

/** When the bot saw the topic's last turn end (`state.json`'s compaction record); `undefined` before the first. */
function readLastTurnEndAt(): number | undefined {
  const persisted: { compactIdleTracking?: Record<string, { lastTurnEndAt?: number }> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return persisted.compactIdleTracking?.[getThreadKey()]?.lastTurnEndAt;
}

/** A schedule as an older version of the bot wrote it into `state.json`: no `isUserRequested`. */
function createLegacyRecord(id: string, name: string, overrides: Partial<ScheduleRecord>): ScheduleRecord {
  const nowIso = new Date().toISOString();
  return { id, threadKey: getThreadKey(), name, spec: { kind: 'cron', cronExpr: '* * * * *' }, prompt: `${name} [fake:answer] scheduled`, createdBy: 'agent', createdAt: nowIso, updatedAt: nowIso, nextRunAt: null, ...overrides };
}

/** A one-shot due `aheadMs` from now. */
function createOnceAhead(aheadMs: number): Pick<ScheduleRecord, 'spec' | 'nextRunAt'> {
  const at = Date.now() + aheadMs;
  return { spec: { kind: 'once', onceAtIso: new Date(at).toISOString() }, nextRunAt: at };
}

/** The next minute boundary a `* * * * *` cron fires at. */
function getNextMinuteMs(): number {
  return Math.ceil((Date.now() + 1) / 60_000) * 60_000;
}

/** An hour boundary a `0 * * * *` cron fires at, at least an hour from now: never inside the flow. */
function getNextHourAfterAnHourMs(): number {
  return Math.ceil((Date.now() + msPerHour) / msPerHour) * msPerHour;
}

describe('/sleep keeps what the person asked for, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-sleep-keeps-', [projectFolder], getFlowDeadlineMs());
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
      ...getTelegramFlowTestTimingsEnv({ scheduleMinFireIntervalMs }),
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

  it('boots, binds «Ops», and its agent arms a job the person asked for (three months ahead) and an hourly job of its own', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    topicThreadId = fakeTelegram.pushTopicCreated(topicName);
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    await topic.waitForMessage('the welcome of the new topic', () => true);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    fakeTelegram.pushOperatorMessage(topicThreadId, `ARM-1 [fake:answer] ${fakeScheduleAskedToken(secondsPerQuarter, askedLabel)} ${fakeScheduleHourlyToken(hourlyJobName)}`);
    await getCharness().waitFor('the agent to arm both jobs', agentTimeoutMs, () => getToolCalls('schedule_create').length === 2);
    for (const created of getToolCalls('schedule_create')) assert.doesNotMatch(created.outcome, /^error:/, created.outcome);
    await getCharness().waitFor('both jobs to be persisted', replyTimeoutMs, () => readPersistedSchedules().length === 2);
    // The turn ends before the restart: a turn still running when `/sleep` comes would make it ask first.
    await getCharness().waitFor('the arming turn to end', agentTimeoutMs, () => readLastTurnEndAt() !== undefined);
    const byName = new Map(readPersistedSchedules().map((record) => [record.name, record]));
    assert.equal(byName.get(askedJobName)?.isUserRequested, true, 'the job the person asked for is marked');
    assert.equal(byName.get(hourlyJobName)?.isUserRequested, false, 'the agent\'s own job is marked as not asked for');
  });

  it('a restart with what an older version left: a /reminders reminder, two jobs made before the mark existed, a watchdog with an old pinned alert', async () => {
    legacyAlertId = fakeTelegram.seedPinnedBotMessage(topicThreadId, `🚨 Check "${watchdogName}" failed: exit 1 (every 1h)\n$ test -d .\n\nold output`);
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      const schedules = (persisted.schedules ?? {}) as Record<string, ScheduleRecord>;
      const records = [
        createLegacyRecord('legacy-later', legacyLaterName, createOnceAhead(secondsPerQuarter * 1000)),
        createLegacyRecord('legacy-soon', legacySoonName, createOnceAhead(2 * msPerHour)),
        // Its next run is an hour away: a run of the job releases the old pins by itself, and `/sleep` has to be what unpins it here.
        createLegacyRecord('legacy-watchdog', watchdogName, { deliveryKind: 'check', checkCommand: 'test -d .', alertPinMessageIds: [legacyAlertId], spec: { kind: 'cron', cronExpr: '0 * * * *' }, nextRunAt: getNextHourAfterAnHourMs() }),
        createLegacyRecord('reminder-pills', reminderText, { deliveryKind: 'reminder', createdBy: 'user', prompt: reminderText, nextRunAt: getNextMinuteMs() }),
      ];
      for (const record of records) schedules[record.id] = record;
      persisted.schedules = schedules;
    });
    assert.ok(fakeTelegram.listPinnedMessageIds().includes(legacyAlertId), 'precondition: the old alert is pinned');
  });

  it('/sleep sleeps at once: removed — the hourly job, the old continuation, the watchdog; kept — the asked-for job, the old one-shot months ahead, the reminder; the old alert unpinned', async () => {
    const result = await topic.sendAndAwaitReply('/sleep', asleepTitle);
    assert.equal(result.reply_markup, undefined, 'nothing ran: no question');
    const lines = result.text.split('\n');
    assert.equal(lines[0], asleepTitle);
    const removedAt = lines.indexOf('Removed:');
    const keptAt = lines.indexOf('Kept:');
    assert.ok(removedAt > 0 && keptAt > removedAt, result.text);
    const removedLines = lines.slice(removedAt + 1, keptAt);
    assert.deepEqual(removedLines.map((line) => line.replace(/^ {2}· .+ · /, '')).sort(), [hourlyJobName, legacySoonName, watchdogName].sort(), result.text);
    assert.ok(removedLines.includes(`  · every hour at :00 · ${hourlyJobName}`), 'a repeating job by its rhythm');
    assert.ok(removedLines.includes(`  · check · ${watchdogName}`));
    assert.deepEqual(lines.slice(keptAt + 1).map((line) => line.replace(/^ {2}· .+ · /, '')).sort(), [askedJobName, legacyLaterName, 'Your reminders stay: 1.'].sort(), result.text);
    for (const keptLine of lines.slice(keptAt + 1, keptAt + 3)) assert.match(keptLine, /^ {2}· \d{4}-\d{2}-\d{2} at \d{2}:\d{2} · /, 'a kept one-shot reads with its date and time');
    assert.equal(lines.at(-1), 'Your reminders stay: 1.');

    assert.deepEqual(readPersistedSchedules().map((record) => record.name).sort(), [askedJobName, legacyLaterName, reminderText].sort(), 'state.json holds exactly what was kept');
    await getCharness().waitFor('the old alert to be unpinned', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(legacyAlertId));
  });

  it('the reminder fires while the topic sleeps — posted and pinned — and no agent process starts for it', async () => {
    const launchesBefore = countSessionLaunches();
    const promptsBefore = listPrompts().length;
    const messagesBefore = topic.listMessages().length;
    const checkIsReminderPost = (message: FakeTelegramMessage): boolean => message.text.includes(reminderText);
    await getCharness().waitFor('the reminder to fire', scheduleFireTimeoutMs, () => topic.listMessages().slice(messagesBefore).some(checkIsReminderPost));
    const fired = topic.listMessages().slice(messagesBefore).find(checkIsReminderPost);
    assert.ok(fired);
    await getCharness().waitFor('the reminder to be pinned', replyTimeoutMs, () => fakeTelegram.listPinnedMessageIds().includes(fired.message_id));
    assert.equal(countSessionLaunches(), launchesBefore, 'no agent process started');
    assert.equal(listPrompts().length, promptsBefore, 'the agent read nothing');
    const report = await topic.sendAndAwaitReply('/status', 'Status:');
    assert.match(report.text, /Session: sleeping — resumes on the next message/);
  });

  it('where there is nothing to put to sleep it only answers, in plain words: in General, in a topic with no agent, in a topic on the deprecated tmux mode', async () => {
    const general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    const generalReply = await general.sendAndAwaitReply('/sleep', '💤');
    assert.equal(generalReply.text, '💤 Send /sleep in a topic: it puts that topic\'s agent to sleep.');

    const legacyThreadId = fakeTelegram.pushTopicCreated('Legacy');
    const legacy = new TopicDriver(fakeTelegram, getCharness, legacyThreadId, replyTimeoutMs);
    await legacy.waitForMessage('the welcome of the second topic', () => true);
    await legacy.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    const noAgent = await legacy.sendAndAwaitReply('/sleep', '💤');
    assert.equal(noAgent.text, '💤 Nothing to put to sleep here.');
    await legacy.sendAndAwaitReply('/claude_mode tmux', 'tmux');
    const tmuxReply = await legacy.sendAndAwaitReply('/sleep', '💤');
    // Sent as plain text: an escaped underscore would show its backslash.
    assert.equal(tmuxReply.text, '💤 /sleep does not work in the tmux Claude mode (deprecated). Switch this topic to another Claude mode first: /claude_mode.');
  });
});
