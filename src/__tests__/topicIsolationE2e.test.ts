/**
 * @description The topic isolation for live checks (`settings.json` `ignoredTopics` / `devOnlyTopic`, `utils/topicIsolation.ts`) at
 * PROCESS level: the BUILT charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API
 * (`telegramE2e/fakeTelegram.ts`) and the fake `claude`. One flow, in order:
 *
 *   boot with no isolation → two topics are bound and each runs an agent that took a prompt
 *   → a hand edit to `ignoredTopics` naming one of them applies with no restart: a message there gets nothing and reaches no agent,
 *     while a message in another, unbound topic gets its bind picker
 *   → the bot is stopped, the ignored topic's agent process ends (its conversation SLEEPS), and the state gets missed jobs: a prompt
 *     job, a failing check and a one-shot reminder in the ignored topic, a prompt job in the served one; the bot starts: the served
 *     topic's catch-up is announced and reaches its agent, while each of the ignored topic's jobs is held — no message, no pin, its
 *     agent is not even launched
 *   → the topic is served again (a hand edit): each held job fires once, late — so the silence above was the isolation's
 *   → a restart under `devOnlyTopic` = the served topic, with its saved banner text outdated and a reminder due elsewhere: the banner
 *     sent by the previous process is edited, the other topic gets nothing; a message in General and one in another topic get nothing,
 *     a command in the dev topic is answered
 *   → a restart with a broken `settings.json` keeps the isolation; with nothing kept, the start is refused with the reason.
 *
 * The rule, the gates, the settings and the wiring: `topicIsolation.test.ts`. Nothing leaves the machine; everything the test
 * starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeLogFileNames, getLaunchSessionId, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import { enDict } from '../i18n/en';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { createScheduleRecord } from '../scheduler/store';
import { unservedTopicRecheckMs } from '../utils/topicIsolation';
import type { ScheduleDeliveryKind, ScheduleRecord, ScheduleSpec } from '../scheduler/types';
import { instanceSettingsFileName } from '../instanceSettings';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  isolatedBaselineSettings,
  IsolatedCharness,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { getSessionLaunches, getStatePath, readPersistedState, restartCharnessWithState, startCharnessOnInstance, type FakeLaunch } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const servedThreadId = 411;
const ignoredThreadId = 412;
const otherThreadId = 413;
const generalThreadId = 1;
const servedFolder = 'served-proj';
const ignoredFolder = 'ignored-proj';

/** A held job looks again within this once its topic is served. */
const heldJobTimeoutMs = 4 * unservedTopicRecheckMs;
const refusedBootTimeoutMs = 60 * 1000;
const replyTimeoutMs = 20 * 1000;
const agentTimeoutMs = 60 * 1000;
const msPerHour = 60 * 60 * 1000;
const msPerDay = 24 * msPerHour;
const missedForMs = 2 * msPerHour;
const farOffDueDate = new Date(Date.now() + 180 * msPerDay);
const farOffSpec: ScheduleSpec = { kind: 'cron', cronExpr: `0 0 ${farOffDueDate.getDate()} ${farOffDueDate.getMonth() + 1} *` };

const servedHeartbeat = { name: 'heartbeat-served', prompt: 'ISO-SERVED-HEARTBEAT' };
const ignoredHeartbeat = { name: 'heartbeat-ignored', prompt: 'ISO-IGNORED-HEARTBEAT' };
const ignoredCheck = { name: 'watch-ignored', prompt: 'ISO-IGNORED-CHECK' };
const ignoredReminder = { name: 'reminder-ignored', prompt: 'ISO-IGNORED-REMINDER' };
const otherReminder = { name: 'reminder-other', prompt: 'ISO-OTHER-REMINDER' };
const missedOnceSpec: ScheduleSpec = { kind: 'once', onceAtIso: new Date(Date.now() - missedForMs).toISOString() };

const ignoredTopicKey = keyToString(makeTelegramKey(group.id, ignoredThreadId));
const servedTopicKey = keyToString(makeTelegramKey(group.id, servedThreadId));

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let servedTopic: TopicDriver;
let ignoredTopic: TopicDriver;
/** The conversation the ignored topic's agent held before the topic was ignored. */
let ignoredSessionId: string;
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

function writeSettingsText(text: string): void {
  fs.writeFileSync(path.join(path.dirname(getLayout().envFile), instanceSettingsFileName), text);
}

/** A hand edit of `settings.json`; the automatic update stays off, as in every isolated instance. */
function writeSettings(settings: object): void {
  writeSettingsText(JSON.stringify({ ...isolatedBaselineSettings, ...settings }));
}

function getAgentPrompts(label: string): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes(label));
}

function buildMissedJob(args: { threadId: number; name: string; prompt: string; spec?: ScheduleSpec; deliveryKind?: ScheduleDeliveryKind; checkCommand?: string }): ScheduleRecord {
  const record = createScheduleRecord({
    threadKey: makeTelegramKey(group.id, args.threadId),
    name: args.name,
    spec: args.spec ?? farOffSpec,
    prompt: args.prompt,
    createdBy: 'agent',
    nowMs: Date.now() - missedForMs,
    ...(args.deliveryKind === undefined ? {} : { deliveryKind: args.deliveryKind }),
    ...(args.checkCommand === undefined ? {} : { checkCommand: args.checkCommand }),
  });
  return { ...record, nextRunAt: Date.now() - missedForMs };
}

/** Bot messages in a thread of the group. */
function countBotMessages(threadId: number): number {
  return fakeTelegram.listBotMessages(threadId).length;
}

/** The launches of the ignored topic's agent. */
function getIgnoredAgentLaunches(): FakeLaunch[] {
  return getSessionLaunches(getLayout()).filter((launch) => getLaunchSessionId(launch.argv) === ignoredSessionId);
}

/** The pins made on messages of a thread. */
function countPins(threadId: number): number {
  const threadMessageIds = new Set(fakeTelegram.listAllMessages().filter((message) => message.message_thread_id === threadId).map((message) => message.message_id));
  return fakeTelegram.listCalls('pinChatMessage').filter((call) => threadMessageIds.has(Number(call.payload.message_id))).length;
}

/** Bind the topic, start its agent and have it take one prompt: a conversation there is something to resume of. */
async function startTopicAgent(topic: TopicDriver, threadId: number, folder: string, firstPrompt: string): Promise<void> {
  await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
  await topic.sendAndAwaitReply('/claude', 'ready in');
  fakeTelegram.pushOperatorMessage(threadId, firstPrompt);
  await getCharness().waitFor(`the agent of ${folder} to take its prompt`, agentTimeoutMs, () => getAgentPrompts(firstPrompt).length === 1);
}

/** Resolves after the bot polled `count` more times — every update handed out before that has been taken in by then. */
async function waitForPolls(count: number): Promise<void> {
  const target = fakeTelegram.listCalls('getUpdates').length + count;
  await getCharness().waitFor(`${count} more polls`, replyTimeoutMs, () => fakeTelegram.listCalls('getUpdates').length >= target);
}

describe('The topic isolation for live checks, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-isolation-', [servedFolder, ignoredFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);
    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    servedTopic = new TopicDriver(fakeTelegram, getCharness, servedThreadId, replyTimeoutMs);
    ignoredTopic = new TopicDriver(fakeTelegram, getCharness, ignoredThreadId, replyTimeoutMs);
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
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv(),
    });
    writeSettings({});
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

  it('with no isolation, both topics are bound and run an agent', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    assert.doesNotMatch(getCharness().output, /Topic isolation:/);
    await startTopicAgent(servedTopic, servedThreadId, servedFolder, 'ISO-SERVED-FIRST');
    await startTopicAgent(ignoredTopic, ignoredThreadId, ignoredFolder, 'ISO-IGNORED-FIRST');
    const [{ pid }] = getAgentPrompts('ISO-IGNORED-FIRST');
    const launch = getSessionLaunches(getLayout()).find((candidate) => candidate.pid === pid);
    const sessionId = launch === undefined ? undefined : getLaunchSessionId(launch.argv);
    assert.ok(sessionId, 'the ignored topic\'s conversation is known');
    ignoredSessionId = sessionId;
  });

  it('a hand edit to ignoredTopics applies at once: a message there gets nothing, while another unbound topic gets its bind picker', async () => {
    // Everything the first prompt brought is out before the count is taken.
    await servedTopic.sendAndAwaitReply('/status', 'Folder:');
    await ignoredTopic.sendAndAwaitReply('/status', 'Folder:');
    writeSettings({ ignoredTopics: [{ chatId: group.id, topicId: ignoredThreadId }] });
    const ignoredBefore = countBotMessages(ignoredThreadId);
    fakeTelegram.pushOperatorMessage(ignoredThreadId, 'ISO-IGNORED-SECOND');
    const otherBefore = countBotMessages(otherThreadId);
    fakeTelegram.pushOperatorMessage(otherThreadId, 'hello from another topic');
    await getCharness().waitFor('the other topic\'s bind picker', replyTimeoutMs, () => countBotMessages(otherThreadId) > otherBefore);
    await waitForPolls(2);
    assert.equal(countBotMessages(ignoredThreadId), ignoredBefore, 'no reply in the ignored topic');
    assert.equal(getAgentPrompts('ISO-IGNORED-SECOND').length, 0, 'its agent got no prompt');
  });

  it('after a restart, the served topic\'s catch-up runs; the ignored topic\'s missed jobs are held: nothing posted or pinned, its sleeping agent not launched', async () => {
    const jobs = [
      buildMissedJob({ threadId: servedThreadId, ...servedHeartbeat }),
      buildMissedJob({ threadId: ignoredThreadId, ...ignoredHeartbeat }),
      buildMissedJob({ threadId: ignoredThreadId, ...ignoredCheck, deliveryKind: 'check', checkCommand: 'exit 3' }),
      buildMissedJob({ threadId: ignoredThreadId, ...ignoredReminder, deliveryKind: 'reminder', spec: missedOnceSpec }),
    ];
    const ignoredAgentPid = getIgnoredAgentLaunches().at(-1)?.pid;
    assert.ok(ignoredAgentPid);
    const launchesBefore = getIgnoredAgentLaunches().length;
    const messagesBefore = countBotMessages(ignoredThreadId);
    const pinsBefore = countPins(ignoredThreadId);
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      persisted.schedules = Object.fromEntries(jobs.map((job) => [job.id, job]));
      // While the bot is down: its conversation sleeps from now on, and anything that acts there has to launch it.
      process.kill(ignoredAgentPid, 'SIGKILL');
    });
    assert.match(getCharness().output, new RegExp(`Topic isolation: +ignoredTopics ${group.id}:${ignoredThreadId}`));

    const [missedNotePrefix] = enDict['schedule.missedNote'].split('{time}');
    await servedTopic.waitForMessage('the served heartbeat\'s catch-up announcement', (message) => message.text.includes(servedHeartbeat.name) && message.text.includes(missedNotePrefix));
    await getCharness().waitFor('the served agent to get its catch-up', agentTimeoutMs, () => getAgentPrompts(servedHeartbeat.prompt).length === 1);
    for (const job of jobs.slice(1)) {
      await getCharness().waitFor(`${job.name} to be held`, agentTimeoutMs, () => getCharness().output.includes(`[scheduler] job ${job.id} of ${ignoredTopicKey} is due but held`));
    }
    await waitForPolls(2);
    assert.equal(countBotMessages(ignoredThreadId), messagesBefore, 'nothing was posted in the ignored topic');
    assert.equal(countPins(ignoredThreadId), pinsBefore, 'nothing was pinned there');
    assert.equal(getIgnoredAgentLaunches().length, launchesBefore, 'its agent was not launched');
    for (const job of [ignoredHeartbeat, ignoredCheck, ignoredReminder]) {
      assert.equal(getAgentPrompts(job.prompt).length, 0, `${job.name} reached no agent`);
    }
  });

  it('served again, the topic gets each held job once: the reminder posted and pinned, its agent launched for the job and the failed check', async () => {
    const pinsBefore = countPins(ignoredThreadId);
    writeSettings({});
    await ignoredTopic.waitForMessage('the held reminder', (message) => message.text.includes(ignoredReminder.prompt), heldJobTimeoutMs);
    await getCharness().waitFor('the reminder\'s pin', replyTimeoutMs, () => countPins(ignoredThreadId) > pinsBefore);
    for (const job of [ignoredHeartbeat, ignoredCheck]) {
      await getCharness().waitFor(`the agent to get ${job.name}`, heldJobTimeoutMs + agentTimeoutMs, () => getAgentPrompts(job.prompt).length === 1);
    }
    assert.equal(ignoredTopic.listMessages().filter((message) => message.text.includes(ignoredReminder.prompt)).length, 1);
  });

  it('a restart under devOnlyTopic: the dev topic\'s old banner is edited; General and other topics get nothing, a due reminder included', async () => {
    const reminder = buildMissedJob({ threadId: otherThreadId, ...otherReminder, deliveryKind: 'reminder', spec: missedOnceSpec });
    const generalBefore = countBotMessages(generalThreadId);
    const otherBefore = countBotMessages(otherThreadId);
    writeSettings({ devOnlyTopic: { chatId: group.id, topicId: servedThreadId } });
    let bannerId: number | undefined;
    const editsBefore = fakeTelegram.listCalls('editMessageText').length;
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      persisted.schedules = { [reminder.id]: reminder };
      const binding = persisted.bindings?.[servedTopicKey];
      assert.ok(binding?.pinnedStatusMessageId !== undefined, 'the served topic has a banner');
      bannerId = binding.pinnedStatusMessageId;
      // The saved text no longer says what the banner should: the boot edits a message only the previous process ever saw.
      binding.pinnedStatusText = 'outdated';
    });
    await getCharness().waitFor('the old banner to be edited', agentTimeoutMs, () => fakeTelegram.listCalls('editMessageText').slice(editsBefore).some((call) => Number(call.payload.message_id) === bannerId));
    await getCharness().waitFor('the other topic\'s reminder to be held', agentTimeoutMs, () => getCharness().output.includes(`[scheduler] job ${reminder.id} of`));

    fakeTelegram.pushOperatorMessage(generalThreadId, '/status');
    fakeTelegram.pushOperatorMessage(otherThreadId, 'another message elsewhere');
    await servedTopic.sendAndAwaitReply('/status', 'Folder:');
    await waitForPolls(2);
    assert.equal(countBotMessages(generalThreadId), generalBefore, 'nothing in General');
    assert.equal(countBotMessages(otherThreadId), otherBefore, 'nothing in the other topic');
  });

  it('a broken settings.json at the start: the isolation kept from before stays in force; with none kept, the start is refused with the reason', async () => {
    writeSettingsText('{ "devOnlyTopic": { "chatId": ');
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});
    assert.match(getCharness().output, new RegExp(`Topic isolation: +devOnlyTopic ${group.id}:${servedThreadId}`));

    await getCharness().stop();
    const persisted = readPersistedState(getLayout());
    delete persisted.topicIsolationInForce;
    fs.writeFileSync(getStatePath(getLayout()), JSON.stringify(persisted));
    const refused = new IsolatedCharness(getLayout());
    charness = refused;
    const pollsBefore = fakeTelegram.listCalls('getUpdates').length;
    await assert.rejects(refused.start(refusedBootTimeoutMs, (runOutput) => runOutput.includes('Launching Telegraf bot')));
    assert.match(refused.output, /\[startup\] settings\.json .*devOnlyTopic \/ ignoredTopics/);
    assert.equal(fakeTelegram.listCalls('getUpdates').length, pollsBefore, 'it never polled');
  });
});
