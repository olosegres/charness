/**
 * @description A topic waits for ONE typed text at a time, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with the fake `claude` (its `auth login` too).
 *
 *   boot → the topic is bound → `/claude`
 *   → 🔑 of an account: its link → ✏️: the sign-in is over and said to be; the text typed next is the name, not the sign-in's code
 *   → ✏️ → 🔑: the text typed next is the code, not the name
 *   → ✏️ → `/stt`, a server of one's own: the text typed next is the address, not the name
 *   → ✏️ → «Type a name» of `/model`: the text typed next is the model, not the account's name; the other way round it is the name
 *   → ✏️ → a command: the text typed next is the agent's
 *
 * The rule itself: `typedTextWaits.test.ts`. Nothing leaves the machine; everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeLogFileNames, fakeClaudeLoginUrl, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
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
import { enDict } from '../i18n/en';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const agentStartTimeoutMs = 60 * 1000;

const renameTap = 'acct_ren_default';
const signInTap = 'acct_login_default';
/** Long enough to pass for a sign-in code. */
const longName = 'Marketing';
const signInCode = 'pasted-code-for-the-fake-cli#state';
const speechServerAddress = 'http://speech.example.test:8000';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let accountsScreen: FakeTelegramMessage;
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
  layout = createIsolatedInstanceLayout('charness-typed-', [projectFolder], getFlowDeadlineMs());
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

/** Tap `data` on the accounts screen and wait for a message of the bot that comes after the tap. */
async function tapAndAwaitMessage(data: string, description: string, check: (text: string) => boolean): Promise<FakeTelegramMessage> {
  const lastMessageId = topic.listMessages().at(-1)?.message_id ?? 0;
  await topic.tapAndAwaitAnswer(accountsScreen, data);
  return topic.waitForMessage(description, (message) => message.message_id > lastMessageId && check(message.text));
}

async function askForNewName(): Promise<FakeTelegramMessage> {
  return tapAndAwaitMessage(renameTap, 'the question for a new name', (text) => text.startsWith('✏️ New name for'));
}

async function openSignIn(): Promise<FakeTelegramMessage> {
  return tapAndAwaitMessage(signInTap, 'the sign-in link', (text) => text.includes(fakeClaudeLoginUrl));
}

/** The first message with exactly `text` after `earlier`. */
function findAfter(earlier: FakeTelegramMessage, text: string): FakeTelegramMessage | undefined {
  return topic.listMessages().find((message) => message.message_id > earlier.message_id && message.text === text);
}

/** Whether any answer after `earlier` says that an account has a new name. */
function checkIsRenamedAfter(earlier: FakeTelegramMessage): boolean {
  return topic.listMessages().some((message) => message.message_id > earlier.message_id && message.text.includes('is now called'));
}

describe('A topic waits for one typed text at a time, end to end: built charness, fake Bot API', () => {
  before(setUpInstance);
  after(tearDownInstance);

  it('boots, binds the topic, starts the fake agent and opens the accounts', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await new TopicDriver(fakeTelegram, getCharness, topicThreadId, agentStartTimeoutMs).sendAndAwaitReply('/claude', 'ready in');
    accountsScreen = await topic.openAccounts((message) => topic.getKeyboardData(message).flat().includes('acct_mgl'));
  });

  it('a new name asked for while a sign-in waits: the sign-in ends, the topic says so, and the text is the name', async () => {
    const link = await openSignIn();
    const question = await askForNewName();
    await topic.sendAndAwaitReply(longName, `is now called «${longName}»`);
    const ended = findAfter(link, enDict['login.endedByQuestion']);
    assert.ok(ended !== undefined && ended.message_id < question.message_id, 'said before the new question');
  });

  it('a sign-in opened while a name is awaited: the text is the code, not the name', async () => {
    const question = await askForNewName();
    await openSignIn();
    await topic.sendAndAwaitReply(signInCode, '🔐 Login code relayed');
    assert.ok(findAfter(question, enDict['typedText.replaced']), 'the topic says that the name is no longer awaited');
    assert.ok(!checkIsRenamedAfter(question), 'the code is nobody\'s name');
  });

  it('a speech server asked for while a name is awaited: the text is the address, not the name', async () => {
    const question = await askForNewName();
    const settings = await topic.sendAndAwaitReply('/stt', '');
    // The command ended the first question; the name is asked for again beside the open screen.
    const secondQuestion = await askForNewName();
    await topic.tapAndAwaitAnswer(settings, topic.getButtonData(settings, enDict['stt.btn.addEngine']));
    await topic.waitForMessageText('the list of engines to add', settings, () => topic.getKeyboardLabels(settings).flat().includes(enDict['stt.btn.customUrl']));
    await topic.tapAndAwaitAnswer(settings, topic.getButtonData(settings, enDict['stt.btn.customUrl']));
    await topic.waitForMessageText('the prompt for the address', settings, (text) => text === enDict['stt.prompt.url']);
    fakeTelegram.pushOperatorMessage(topicThreadId, speechServerAddress);
    await topic.waitForMessageText('the address taken', settings, (text) => text !== enDict['stt.prompt.url']);
    assert.ok(findAfter(secondQuestion, enDict['typedText.replaced']), 'the topic says that the name is no longer awaited');
    assert.ok(!checkIsRenamedAfter(question));
  });

  it('a model\'s name asked for while an account\'s name is awaited: the text is the model; and the other way round it is the account\'s name', async () => {
    const modelScreen = await topic.sendAndAwaitReply('/model', '');
    const question = await askForNewName();
    await topic.tapAndAwaitAnswer(modelScreen, 'mdltype');
    await topic.waitForMessageText('the prompt for a model', modelScreen, (text) => text === enDict['model.inputPrompt']);
    await topic.sendAndAwaitReply('Sonnet 5.5', 'Sonnet 5.5');
    assert.ok(findAfter(question, enDict['typedText.replaced']), 'the topic says that the name is no longer awaited');
    assert.ok(!checkIsRenamedAfter(question), 'the model is nobody\'s name');

    await topic.tapAndAwaitAnswer(modelScreen, 'mdltype');
    await topic.waitForMessageText('the prompt for a model again', modelScreen, (text) => text === enDict['model.inputPrompt']);
    const secondQuestion = await askForNewName();
    await topic.waitForMessageText('the model screen with its buttons', modelScreen, (text) => text !== enDict['model.inputPrompt']);
    await topic.sendAndAwaitReply(longName, `is now called «${longName}»`);
    assert.ok(checkIsRenamedAfter(secondQuestion));
  });

  it('a command ends the question for a name: the next text is the agent\'s', async () => {
    const question = await askForNewName();
    await topic.sendAndAwaitReply('/timezone', '');
    const text = 'please look at the build';
    fakeTelegram.pushOperatorMessage(topicThreadId, text);
    await getCharness().waitFor('the agent to read the text', agentStartTimeoutMs, () =>
      readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).some((prompt) => prompt.text.split('\n').includes(text)));
    assert.ok(!checkIsRenamedAfter(question));
  });
});
