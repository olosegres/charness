/**
 * @description The topic isolation for live checks (`settings.json` `ignoredTopics` / `devOnlyTopic`, `utils/topicIsolation.ts`) at
 * PROCESS level: the BUILT charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API
 * (`telegramE2e/fakeTelegram.ts`) and the fake `claude`. One flow, in order:
 *
 *   boot with `ignoredTopics` naming one topic → the served topic is bound and its agent started as usual
 *   → a message in the ignored topic gets nothing (no bind picker, no reply), while a message in another unbound topic gets its
 *     picker
 *   → the ignored topic is bound in the saved state with a missed prompt job (a restart catch-up), a failing check (a wake) and a
 *     reminder, the served topic with a missed prompt job; the bot restarts: the served topic's catch-up is announced and reaches
 *     its agent, while the ignored topic gets no message and no pin, and its agent gets none of its runs — each was attempted and
 *     refused (the refusal lines)
 *   → a hand edit to `devOnlyTopic` = the served topic applies with no restart: a message in General and one in another topic get
 *     nothing, a command in the served topic is answered.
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
import { fakeClaudeLogFileNames, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import { enDict } from '../i18n/en';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { createScheduleRecord } from '../scheduler/store';
import type { ScheduleDeliveryKind, ScheduleRecord, ScheduleSpec } from '../scheduler/types';
import { instanceSettingsFileName } from '../instanceSettings';
import { topicIsolationRefusedLogPrefix } from '../connectors/telegram/topicIsolationGate';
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
import { getStatePath, readPersistedState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const launchLine = 'Launching Telegraf bot (long polling';

const servedThreadId = 411;
const ignoredThreadId = 412;
const otherThreadId = 413;
const generalThreadId = 1;
const servedFolder = 'served-proj';
const ignoredFolder = 'ignored-proj';

const bootTimeoutMs = 60 * 1000;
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

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let servedTopic: TopicDriver;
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

function writeSettings(settings: object): void {
  fs.writeFileSync(path.join(path.dirname(getLayout().envFile), instanceSettingsFileName), JSON.stringify(settings));
}

function getAgentPrompts(label: string): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes(label));
}

function buildMissedJob(args: { threadId: number; name: string; prompt: string; deliveryKind?: ScheduleDeliveryKind; checkCommand?: string }): ScheduleRecord {
  const record = createScheduleRecord({
    threadKey: makeTelegramKey(group.id, args.threadId),
    name: args.name,
    spec: farOffSpec,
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
    writeSettings({ ignoredTopics: [{ chatId: group.id, topicId: ignoredThreadId }] });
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

  it('boots with ignoredTopics: the served topic is bound and its agent started as usual', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    assert.match(getCharness().output, new RegExp(`Topic isolation: +ignoredTopics ${group.id}:${ignoredThreadId}`));
    await servedTopic.sendAndAwaitReply(`/bind ${servedFolder}`, `Bound to \`${servedFolder}\``);
    await servedTopic.sendAndAwaitReply('/claude', 'ready in');
  });

  it('a message in the ignored topic gets nothing, while another unbound topic gets its bind picker', async () => {
    fakeTelegram.pushOperatorMessage(ignoredThreadId, 'hello from the ignored topic');
    const otherBefore = countBotMessages(otherThreadId);
    fakeTelegram.pushOperatorMessage(otherThreadId, 'hello from another topic');
    await getCharness().waitFor('the other topic\'s bind picker', replyTimeoutMs, () => countBotMessages(otherThreadId) > otherBefore);
    await waitForPolls(2);
    assert.equal(countBotMessages(ignoredThreadId), 0, 'no picker, no reply in the ignored topic');
  });

  it('after a restart, the served topic\'s catch-up runs; the ignored topic\'s catch-up, wake and reminder post nothing and reach no agent', async () => {
    await getCharness().stop();
    const persisted = readPersistedState(getLayout());
    const servedKey = keyToString(makeTelegramKey(group.id, servedThreadId));
    const servedBinding = persisted.bindings?.[servedKey];
    assert.ok(servedBinding, 'the served topic is bound');
    persisted.bindings = { ...persisted.bindings, [keyToString(makeTelegramKey(group.id, ignoredThreadId))]: { subdir: ignoredFolder, createdAt: servedBinding.createdAt } };
    const jobs = [
      buildMissedJob({ threadId: servedThreadId, ...servedHeartbeat }),
      buildMissedJob({ threadId: ignoredThreadId, ...ignoredHeartbeat }),
      buildMissedJob({ threadId: ignoredThreadId, ...ignoredCheck, deliveryKind: 'check', checkCommand: 'exit 3' }),
      buildMissedJob({ threadId: ignoredThreadId, ...ignoredReminder, deliveryKind: 'reminder' }),
    ];
    persisted.schedules = Object.fromEntries(jobs.map((job) => [job.id, job]));
    fs.writeFileSync(getStatePath(getLayout()), JSON.stringify(persisted));
    charness = new IsolatedCharness(getLayout());
    const pollsBefore = fakeTelegram.listCalls('getUpdates').length;
    await charness.start(bootTimeoutMs, (runOutput) => runOutput.includes(launchLine) && fakeTelegram.listCalls('getUpdates').length > pollsBefore);

    const [missedNotePrefix] = enDict['schedule.missedNote'].split('{time}');
    await servedTopic.waitForMessage('the served heartbeat\'s catch-up announcement', (message) => message.text.includes(servedHeartbeat.name) && message.text.includes(missedNotePrefix));
    await getCharness().waitFor('the served agent to get its catch-up', agentTimeoutMs, () => getAgentPrompts(servedHeartbeat.prompt).length === 1);

    // Each of the ignored topic's runs was attempted and stopped at the gate: the prompt delivery and the Bot API call refused.
    await getCharness().waitFor('the ignored topic\'s prompts to be refused', agentTimeoutMs, () => getCharness().output.includes(`[topic-isolation] ${keyToString(makeTelegramKey(group.id, ignoredThreadId))}: a prompt for a topic this instance does not serve`));
    await getCharness().waitFor('a post into the ignored topic to be refused', agentTimeoutMs, () => getCharness().output.includes(`${topicIsolationRefusedLogPrefix} sendMessage to topic ${group.id}:${ignoredThreadId}`));
    await waitForPolls(2);
    assert.equal(countBotMessages(ignoredThreadId), 0, 'nothing was posted in the ignored topic');
    const ignoredMessageIds = new Set(fakeTelegram.listBotMessages(ignoredThreadId).map((message) => message.message_id));
    assert.ok(fakeTelegram.listPinnedMessageIds().every((id) => !ignoredMessageIds.has(id)), 'nothing pinned there');
    for (const job of [ignoredHeartbeat, ignoredCheck, ignoredReminder]) {
      assert.equal(getAgentPrompts(job.prompt).length, 0, `${job.name} reached no agent`);
    }
  });

  it('a hand edit to devOnlyTopic applies at once: General and other topics get nothing, the dev topic is answered', async () => {
    writeSettings({ devOnlyTopic: { chatId: group.id, topicId: servedThreadId } });
    const generalBefore = countBotMessages(generalThreadId);
    const otherBefore = countBotMessages(otherThreadId);
    fakeTelegram.pushOperatorMessage(generalThreadId, '/status');
    fakeTelegram.pushOperatorMessage(otherThreadId, 'another message elsewhere');
    await servedTopic.sendAndAwaitReply('/status', 'Folder:');
    await waitForPolls(2);
    assert.equal(countBotMessages(generalThreadId), generalBefore, 'nothing in General');
    assert.equal(countBotMessages(otherThreadId), otherBefore, 'nothing in the other topic');
  });
});
