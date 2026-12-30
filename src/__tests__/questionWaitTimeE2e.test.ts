/**
 * @description The `/question_wait` screen and its typed «own time» at PROCESS level: the BUILT charness started the way an isolated
 * instance is (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with the fake `claude` in the
 * topic. The same walk is made twice, by an operator whose Telegram is English and then Russian:
 *
 *   boot → the topic is bound → `/claude`
 *   → General: the screen (24 h) → «My own time»: the prompt → three texts that are no usable time, each answered by its hint →
 *     «2d»: saved to `settings.json`, the screen shows it → 24 h again
 *   → the topic: «as in General» → 6 h → «My own time», «1d 12h»: saved for the topic → «My own time», then a message for the agent: it
 *     reaches the agent and the step is over → the prompt again, Cancel, and a bare number then is for the agent → the prompt again, a
 *     command, and a bare number then is for the agent → «Never withdraw» → «as in General»
 *
 * then a restart with the prompt open: a number is the agent's, and Cancel still draws the screen. No typed time ever reaches the agent.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage, type TelegramUser } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeLogFileNames, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  IsolatedCharness,
  isolatedSettingsFileName,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { readPersistedState, assertOnceSaved, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { enDict } from '../i18n/en';
import { ruDict } from '../i18n/ru';
import { formatHours } from '../utils/timeLengthText';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator: TelegramUser = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';

const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;

/** One pass of the walk: the operator's Telegram language, the screen's words in it, and what that person types. */
interface Walk {
  language: 'en' | 'ru';
  dict: Record<string, string>;
  from: TelegramUser;
  notATime: string;
  tooShort: string;
  tooLong: string;
  twoDays: string;
  dayAndHalf: string;
  message: string;
}

const englishWalk: Walk = {
  language: 'en', dict: enDict, from: { ...operator, language_code: 'en' },
  notATime: 'in 5 mins', tooShort: '0.5h', tooLong: '40d', twoDays: '2d', dayAndHalf: '1d 12h', message: 'fix the login page please',
};

const russianWalk: Walk = {
  language: 'ru', dict: ruDict, from: { ...operator, language_code: 'ru' },
  notATime: 'минут 5', tooShort: '0,5ч', tooLong: '40д', twoDays: '2 дня', dayAndHalf: '1д 12ч', message: 'почини страницу входа',
};

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let general: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
/** Every text typed as a time, to prove at the end that the agent read none of them. */
const typedTimes: string[] = [];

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
  layout = createIsolatedInstanceLayout('charness-qwait-', [projectFolder], getFlowDeadlineMs());
  defaultTmuxSessionsBefore = listTmuxSessions([]);

  process.on('exit', removeInstanceSync);
  process.once('SIGINT', exitOnSignal);
  process.once('SIGTERM', exitOnSignal);

  fakeTelegram = new FakeTelegram({ botUser, operator, group });
  topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
  general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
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

// ─── what the screen holds ───

function readInstanceHours(): unknown {
  const settings: Record<string, unknown> = JSON.parse(fs.readFileSync(path.join(getLayout().testRoot, isolatedSettingsFileName), 'utf8'));
  return settings.questionWithdrawHours;
}

function readTopicHours(): number | undefined {
  return readPersistedState(getLayout()).questionWithdrawOverrides?.[`${group.id}:${topicThreadId}`];
}

/** «after 6 hr», «never», as the walk's language names it. */
function nameValue(walk: Walk, hours: number): string {
  return hours === 0 ? walk.dict['questionWait.neverValue'] : walk.dict['questionWait.afterValue'].replace('{time}', formatHours(hours, walk.language));
}

function getGeneralTitle(walk: Walk, hours: number): string {
  return walk.dict['questionWait.titleGeneral'].replace('{value}', nameValue(walk, hours));
}

function getTopicTitle(walk: Walk, hours: number): string {
  return walk.dict['questionWait.titleTopic'].replace('{value}', nameValue(walk, hours));
}

/** The title of a topic that follows General, whose value is the default 24 h. */
function getFollowingTitle(walk: Walk): string {
  return walk.dict['questionWait.titleTopic'].replace('{value}', walk.dict['questionWait.valueAsGeneral'].replace('{value}', nameValue(walk, 24)));
}

/** The label of the button marked ✓: exactly one is. */
function getMarkedLabel(driver: TopicDriver, screen: FakeTelegramMessage): string {
  const marked = driver.getKeyboardLabels(screen).flat().filter((label) => label.endsWith(' ✓'));
  assert.equal(marked.length, 1, `one button is marked: ${driver.getKeyboardLabels(screen).flat().join(' | ')}`);
  return marked[0].slice(0, -' ✓'.length);
}

// ─── what the operator does ───

function type(walk: Walk, threadId: number, text: string): number {
  return fakeTelegram.pushOperatorMessage(threadId, text, { from: walk.from });
}

async function tap(walk: Walk, driver: TopicDriver, screen: FakeTelegramMessage, data: string): Promise<string> {
  return driver.tapAndAwaitAnswer(screen, data, walk.from);
}

async function openScreen(walk: Walk, driver: TopicDriver, threadId: number): Promise<FakeTelegramMessage> {
  const sentMessageId = type(walk, threadId, '/question_wait');
  return driver.waitForMessage('the /question_wait screen', (message) => message.message_id > sentMessageId && driver.getKeyboardData(message).flat().includes('qwd_own'));
}

/** Tap «My own time» and wait until the screen message is the prompt with its Cancel. */
async function openPrompt(walk: Walk, driver: TopicDriver, screen: FakeTelegramMessage): Promise<void> {
  await tap(walk, driver, screen, 'qwd_own');
  await driver.waitForMessageText('the prompt for a typed time', screen, (text) => text === walk.dict['questionWait.inputPrompt']);
  assert.deepEqual(driver.getKeyboardData(screen), [['qwd_cancel']]);
}

/** Type `text` as a time that cannot be taken: the hint answers and the prompt keeps waiting. */
async function typeUnusableTime(walk: Walk, driver: TopicDriver, threadId: number, screen: FakeTelegramMessage, text: string, hintKey: string): Promise<void> {
  typedTimes.push(text);
  const sentMessageId = type(walk, threadId, text);
  await driver.waitForMessage(`the hint for «${text}»`, (message) => message.message_id > sentMessageId && message.text === walk.dict[hintKey]);
  assert.equal(screen.text, walk.dict['questionWait.inputPrompt'], 'the prompt still waits');
}

/** Type a usable time: the short reply names it and the screen is drawn with it. */
async function typeTime(walk: Walk, driver: TopicDriver, threadId: number, screen: FakeTelegramMessage, text: string, hours: number, title: string): Promise<void> {
  typedTimes.push(text);
  const sentMessageId = type(walk, threadId, text);
  const reply = walk.dict['questionWait.appliedToast'].replace('{value}', nameValue(walk, hours));
  await driver.waitForMessage(`the reply to «${text}»`, (message) => message.message_id > sentMessageId && message.text === reply);
  await driver.waitForMessageText('the screen with the typed time', screen, (current) => current.startsWith(title));
  assert.equal(getMarkedLabel(driver, screen), walk.dict['questionWait.ownTimeValueButton'].replace('{time}', formatHours(hours, walk.language)));
}

// ─── what the agent reads ───

function listAgentPrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

/** Whether a prompt of the agent carries `text` as a line of its own: what a person typed stands so. */
function checkIsReadByAgent(prompts: FakeClaudePrompt[], text: string): boolean {
  return prompts.some((prompt) => prompt.text.split('\n').includes(text));
}

/** Type `text` in the topic and wait until the agent reads it. */
async function typeForAgent(walk: Walk, text: string): Promise<void> {
  const promptsBefore = listAgentPrompts().length;
  type(walk, topicThreadId, text);
  await getCharness().waitFor(`the agent to read «${text}»`, agentStartTimeoutMs, () => checkIsReadByAgent(listAgentPrompts().slice(promptsBefore), text));
}

// ─── the walk ───

async function walkGeneral(walk: Walk): Promise<void> {
  const screen = await openScreen(walk, general, generalTopicThreadId);
  assert.ok(screen.text.startsWith(getGeneralTitle(walk, 24)), screen.text);
  assert.ok(screen.text.includes(walk.dict['questionWait.generalScopeNote']), screen.text);
  assert.equal(getMarkedLabel(general, screen), formatHours(24, walk.language));
  assert.ok(!general.getKeyboardData(screen).flat().includes('qwd_same'), 'General has nothing to follow');

  await openPrompt(walk, general, screen);
  await typeUnusableTime(walk, general, generalTopicThreadId, screen, walk.notATime, 'questionWait.inputUnclear');
  await typeUnusableTime(walk, general, generalTopicThreadId, screen, walk.tooShort, 'questionWait.inputTooShort');
  await typeUnusableTime(walk, general, generalTopicThreadId, screen, walk.tooLong, 'questionWait.inputTooLong');
  await typeTime(walk, general, generalTopicThreadId, screen, walk.twoDays, 48, getGeneralTitle(walk, 48));
  await assertOnceSaved(() => assert.equal(readInstanceHours(), 48));

  await tap(walk, general, screen, 'qwd_h_24');
  await general.waitForMessageText('24 h again', screen, (text) => text.startsWith(getGeneralTitle(walk, 24)));
  assert.equal(readInstanceHours(), 24);
}

async function walkTopic(walk: Walk): Promise<void> {
  const screen = await openScreen(walk, topic, topicThreadId);
  assert.ok(screen.text.startsWith(getFollowingTitle(walk)), screen.text);
  assert.ok(topic.getKeyboardData(screen).flat().includes('qwd_same'));

  await tap(walk, topic, screen, 'qwd_h_6');
  await topic.waitForMessageText('the topic on 6 h', screen, (text) => text.startsWith(getTopicTitle(walk, 6)));
  assert.equal(getMarkedLabel(topic, screen), formatHours(6, walk.language));
  await assertOnceSaved(() => assert.equal(readTopicHours(), 6));

  await openPrompt(walk, topic, screen);
  await typeTime(walk, topic, topicThreadId, screen, walk.dayAndHalf, 36, getTopicTitle(walk, 36));
  await assertOnceSaved(() => assert.equal(readTopicHours(), 36));
  assert.equal(readInstanceHours(), 24, 'General keeps its own');

  // A message for the agent is not taken for a time and is not lost.
  await openPrompt(walk, topic, screen);
  await typeForAgent(walk, walk.message);
  await topic.waitForMessageText('the buttons back', screen, (text) => text.startsWith(getTopicTitle(walk, 36)));
  assert.equal(readTopicHours(), 36);

  // After Cancel a number is the agent's.
  await openPrompt(walk, topic, screen);
  await tap(walk, topic, screen, 'qwd_cancel');
  await topic.waitForMessageText('the buttons after Cancel', screen, (text) => text.startsWith(getTopicTitle(walk, 36)));
  await typeForAgent(walk, '12');
  assert.equal(readTopicHours(), 36);

  // So it is after a command.
  await openPrompt(walk, topic, screen);
  type(walk, topicThreadId, '/thinking');
  await topic.waitForMessageText('the buttons after a command', screen, (text) => text.startsWith(getTopicTitle(walk, 36)));
  await typeForAgent(walk, '7');
  assert.equal(readTopicHours(), 36);

  await tap(walk, topic, screen, 'qwd_h_0');
  await topic.waitForMessageText('never', screen, (text) => text.startsWith(getTopicTitle(walk, 0)));
  assert.equal(getMarkedLabel(topic, screen), walk.dict['questionWait.neverButton']);
  await assertOnceSaved(() => assert.equal(readTopicHours(), 0));

  await tap(walk, topic, screen, 'qwd_same');
  await topic.waitForMessageText('as in General again', screen, (text) => text.startsWith(getFollowingTitle(walk)));
  await assertOnceSaved(() => assert.equal(readTopicHours(), undefined));
}

describe('The question wait screen and its typed time, end to end: built charness, fake Bot API', () => {
  before(setUpInstance);

  after(tearDownInstance);

  it('boots, binds the topic and starts the fake agent', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await new TopicDriver(fakeTelegram, getCharness, topicThreadId, agentStartTimeoutMs).sendAndAwaitReply('/claude', 'ready in');
  });

  for (const walk of [englishWalk, russianWalk]) {
    it(`General, operator in ${walk.language}: the usual times, a typed time and its hints`, async () => {
      await walkGeneral(walk);
    });

    it(`a topic, operator in ${walk.language}: its own value, typed or tapped, and what is meant for the agent reaches it`, async () => {
      await walkTopic(walk);
    });
  }

  it('after a restart the step is gone: a number is the agent\'s, and Cancel still draws the screen', async () => {
    const screen = await openScreen(englishWalk, topic, topicThreadId);
    await openPrompt(englishWalk, topic, screen);
    await getCharness().stop();
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);

    await typeForAgent(englishWalk, '5');
    assert.equal(readTopicHours(), undefined);
    await tap(englishWalk, topic, screen, 'qwd_cancel');
    await topic.waitForMessageText('the buttons after the restart', screen, (text) => text.startsWith(getFollowingTitle(englishWalk)));
  });

  it('the agent read no typed time', () => {
    assert.equal(typedTimes.length, 10);
    for (const text of typedTimes) assert.ok(!checkIsReadByAgent(listAgentPrompts(), text), `«${text}» reached the agent`);
  });
});
