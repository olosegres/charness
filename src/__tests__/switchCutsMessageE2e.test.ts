/**
 * @description A message sent right before `/terminal` or `/claude` is cut off by the switch, and the topic says so (TGC-170), at PROCESS
 * level: the BUILT charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of
 * `telegramE2e/fakeTelegram.ts`, with the fake `claude` and a real shell in a tmux server of the test's own.
 *
 *   boot → the topic is bound → `/claude`
 *   → a message Claude works on, `/terminal` right behind it: the topic says that the message was cut off, once
 *   → a command, `/claude` right behind it: the same
 *   → a message Claude answers, then `/terminal`: nothing was cut off, nothing is said
 *
 * Nothing leaves the machine; everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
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
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { enDict } from '../i18n/en';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const agentStartTimeoutMs = 60 * 1000;

const cutOffLine = enDict['agent.message_cut_off_by_switch'];
const notDeliveredLine = enDict['agent.queued_prompt_dropped_by_command'];

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
/** The same, patient enough for the start of an agent. */
let startingTopic: TopicDriver;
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

async function setUpInstance(): Promise<void> {
  if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
  layout = createIsolatedInstanceLayout('charness-cutoff-', [projectFolder], getFlowDeadlineMs());
  defaultTmuxSessionsBefore = listTmuxSessions([]);
  process.on('exit', removeInstanceSync);
  process.once('SIGINT', exitOnSignal);
  process.once('SIGTERM', exitOnSignal);

  fakeTelegram = new FakeTelegram({ botUser, operator, group });
  topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId);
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
}

async function tearDownInstance(): Promise<void> {
  await charness?.stop();
  removeInstanceSync();
  await fakeTelegram?.stop();
  process.off('exit', removeInstanceSync);
  process.off('SIGINT', exitOnSignal);
  process.off('SIGTERM', exitOnSignal);
  assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
}

/** How often the topic says after `messageId` that a message was cut off, or that it reached nobody. */
function countLostLinesAfter(messageId: number): { cutOff: number; notDelivered: number } {
  const texts = topic.listMessages().filter((message) => message.message_id > messageId).map((message) => message.text);
  return { cutOff: texts.filter((text) => text === cutOffLine).length, notDelivered: texts.filter((text) => text === notDeliveredLine).length };
}

/** Send `text` and `command` right behind it, wait until the switch is over. */
async function sendWithCommandBehind(text: string, command: string, startedText: string): Promise<number> {
  const messageId = fakeTelegram.pushOperatorMessage(topicThreadId, text);
  await startingTopic.sendAndAwaitReply(command, startedText);
  return messageId;
}

describe('A message a switch cuts off, end to end: built charness, fake Bot API, a real shell', () => {
  before(setUpInstance);
  after(tearDownInstance);

  it('boots, binds the topic and starts the fake agent', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    startingTopic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, agentStartTimeoutMs);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await startingTopic.sendAndAwaitReply('/claude', 'ready in');
  });

  it('a message to Claude, /terminal right behind it: the topic says that it was cut off', async () => {
    const messageId = await sendWithCommandBehind('[fake:hold-silent-once] look at the build', '/terminal', 'Terminal ready');
    await topic.waitForMessage('the line about the message', (message) => message.message_id > messageId && message.text === cutOffLine);
    assert.deepEqual(countLostLinesAfter(messageId), { cutOff: 1, notDelivered: 0 });
  });

  it('a command to the terminal, /claude right behind it: the same', async () => {
    const messageId = await sendWithCommandBehind('sleep 2; echo finished', '/claude', 'Claude');
    await topic.waitForMessage('the line about the command', (message) => message.message_id > messageId && message.text === cutOffLine);
    assert.deepEqual(countLostLinesAfter(messageId), { cutOff: 1, notDelivered: 0 });
  });

  it('a message that was answered before the switch: nothing is said', async () => {
    const answered = await topic.sendAndAwaitReply('[fake:answer] hello', '');
    await startingTopic.sendAndAwaitReply('/terminal', 'Terminal ready');
    const output = await topic.sendAndAwaitReply('echo shell-$((40 + 2))', 'shell-42');
    assert.ok(output.message_id > answered.message_id);
    assert.deepEqual(countLostLinesAfter(answered.message_id - 1), { cutOff: 0, notDelivered: 0 });
  });
});
