/**
 * @description A topic quit, or given `/new`, in the seconds the bot takes to go on by itself after a usage limit or on another account, at
 * PROCESS level: the built charness, a loopback fake Bot API and the fake `claude`, whose next start takes some seconds — the command lands
 * inside them (TGC-178). In each of the bot's three ways to go on, and in a person's own pick (`/quitall`), the agent is not told to continue:
 *   - the wait for a limit is over and the sleeping conversation is resumed;
 *   - a conversation that waited for an account that can work is resumed;
 *   - the topic is moved from an account at its limit to the next one of the list;
 *   - a person picked another account for the work a limit stopped. The topic is not told that it continues there either.
 * And with no command in between it goes on, so that the assertions above cannot pass on a bot that never does.
 *
 * The order inside the resume of a limit: `apiRetryKick.test.ts` › "left while the session comes up"; which move gives way: `topicMoves.test.ts`.
 * The same after a new sign-in: `openCodeV2GoOnAfterSignInE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  IsolatedCharness,
  listTmuxSessions,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import {
  computeResetsAtIso,
  getSessionLaunches,
  listContinuePrompts,
  listSwitchNotices,
  readPersistedState,
  restartCharnessWithState,
  startCharnessOnInstance,
  type PersistedState,
} from './e2e/fallbackFlowKit';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { fakeClaudeSlowStartOnceFileName } from './jiraE2e/fakeClaudeContract';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const topics = {
  limitStays: { threadId: 151, folder: 'left-limit-stays' },
  limitQuit: { threadId: 152, folder: 'left-limit-quit' },
  limitNew: { threadId: 153, folder: 'left-limit-new' },
  accountQuit: { threadId: 154, folder: 'left-account-quit' },
  accountNew: { threadId: 155, folder: 'left-account-new' },
  moveQuit: { threadId: 156, folder: 'left-move-quit' },
  moveNew: { threadId: 157, folder: 'left-move-new' },
  pickQuitAll: { threadId: 158, folder: 'left-pick-quitall' },
} as const;
type LeftTopic = (typeof topics)[keyof typeof topics];
type LeavingCommand = '/quit' | '/quitall' | '/new';

/** The account the fallback list names: where the bot moves a topic whose account hit its limit. */
const listAccount = 'work';
const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;
/** How long the start the bot makes takes: the command lands inside it. */
const slowStartMs = 5 * 1000;
/** Whatever the bot still had to send would come within it: that start, a new conversation's and a few sends. */
const settleMs = slowStartMs + 4 * 1000;
const limitDaysAhead = 2;
/** What the bot logs when a per-turn process has stopped and its conversation sleeps. */
const asleepLine = 'suspended (code=';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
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

function getTopicKey(topic: LeftTopic): string {
  return `${group.id}:${topic.threadId}`;
}

async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), edit);
}

/** Bind the topic and start Claude in it. */
async function openTopic(topic: LeftTopic): Promise<TopicDriver> {
  const driver = new TopicDriver(fakeTelegram, getCharness, topic.threadId, replyTimeoutMs);
  await driver.sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
  await driver.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
  await driver.sendAndAwaitReply('/claude', 'ready in');
  return driver;
}

/** A topic whose conversation has had a turn and sleeps: the bot has to start its agent to go on. */
async function openSleepingTopic(topic: LeftTopic, label: string): Promise<TopicDriver> {
  const driver = await openTopic(topic);
  const switchedId = fakeTelegram.pushOperatorMessage(topic.threadId, '/claude_mode per-turn');
  await driver.waitForMessage('the answer that the topic runs per turn', (message) => message.message_id > switchedId);
  const countStops = (): number => getCharness().output.split(asleepLine).length;
  const stopsBefore = countStops();
  fakeTelegram.pushOperatorMessage(topic.threadId, `${label} do something`);
  await getCharness().waitFor('the conversation to be asleep', agentStartTimeoutMs, () => countStops() > stopsBefore);
  return driver;
}

/** The next start of an agent takes {@link slowStartMs}. Resolves a wait for that start. */
function slowNextStartDown(): () => Promise<void> {
  const launchesBefore = getSessionLaunches(getLayout()).length;
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeSlowStartOnceFileName), slowStartMs.toString());
  return () => getCharness().waitFor('the bot to be starting the agent', agentStartTimeoutMs, () => getSessionLaunches(getLayout()).length > launchesBefore);
}

/** Leave the conversation while the bot starts its agent (`/quitall` is General's): nobody is told to continue, in it or in the new one. */
async function assertNothingGoesOnAfter(driver: TopicDriver, topic: LeftTopic, command: LeavingCommand, promptsBefore: number): Promise<void> {
  fakeTelegram.pushOperatorMessage(command === '/quitall' ? generalTopicThreadId : topic.threadId, command);
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  assert.equal(listContinuePrompts(getLayout()).length, promptsBefore, `${command}: the agent is not told to continue`);
  const agent = readPersistedState(getLayout()).agents?.[getTopicKey(topic)];
  if (command !== '/new') assert.equal(agent?.claudeSessionId, undefined, 'the topic stays quit');
  // The topic takes the person's next message as ever.
  await driver.sendAndAwaitReply('/status', 'laude');
}

/** The wait for a limit that is over by now: the bot goes on a moment after its start. */
function armOverdueLimitWait(persisted: PersistedState, topic: LeftTopic): void {
  persisted.apiRetries = { [getTopicKey(topic)]: { kind: 'usageLimit', attempt: 1, fireAt: Date.now() } };
}

/** Nobody is at a limit, and the list names {@link listAccount}: the bot moves a limited topic there by itself, or leaves it to a person. */
function offerListAccount(persisted: PersistedState, { isSwitchedByItself }: { isSwitchedByItself: boolean }): void {
  persisted.claudeProfiles = { ...persisted.claudeProfiles, [listAccount]: { createdAt: new Date().toISOString(), loggedIn: true, email: `${listAccount}@example.com`, subscriptionType: 'max' } };
  for (const profile of Object.values(persisted.claudeProfiles)) delete profile.limitedUntil;
  persisted.fallbackChain = [{ backend: 'claude', profile: listAccount, model: null }];
  persisted.claudeAutoSwitchOnLimitEnabled = isSwitchedByItself;
}

describe('A topic left while the bot is about to go on by itself: built charness, fake Bot API, fake claude', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-leftgoing-', Object.values(topics).map((topic) => topic.folder), getFlowDeadlineMs());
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
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv({ wakeSpacingMs: 100, wakeQueueTickMs: 100, wakeQueueBootSettleMs: 100 }),
    });
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    writeIntoRunningInstance(getLayout(), () => createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: listAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') }));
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

  it('nobody leaves: once the limit is over the sleeping conversation is resumed and told to continue', async () => {
    await openSleepingTopic(topics.limitStays, 'STAY-1');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    const waitForStart = slowNextStartDown();
    await restartWithState((persisted) => { armOverdueLimitWait(persisted, topics.limitStays); });
    await waitForStart();
    await getCharness().waitFor('the agent to be told to continue', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore);
  });

  for (const [command, topic] of [['/quit', topics.limitQuit], ['/new', topics.limitNew]] as const) {
    it(`${command} while the bot resumes the conversation after a limit: nothing goes on`, async () => {
      const driver = await openSleepingTopic(topic, `LIMIT-${topic.threadId}`);
      const promptsBefore = listContinuePrompts(getLayout()).length;
      const waitForStart = slowNextStartDown();
      await restartWithState((persisted) => { armOverdueLimitWait(persisted, topic); });
      await waitForStart();
      await assertNothingGoesOnAfter(driver, topic, command, promptsBefore);
    });
  }

  for (const [command, topic] of [['/quit', topics.accountQuit], ['/new', topics.accountNew]] as const) {
    it(`${command} while the bot resumes a conversation that waited for an account: nothing goes on`, async () => {
      const driver = await openSleepingTopic(topic, `ACCOUNT-${topic.threadId}`);
      const promptsBefore = listContinuePrompts(getLayout()).length;
      const waitForStart = slowNextStartDown();
      await restartWithState((persisted) => { persisted.claudeAccountWaits = [{ key: getTopicKey(topic), sinceMs: Date.now() }]; });
      await waitForStart();
      await assertNothingGoesOnAfter(driver, topic, command, promptsBefore);
    });
  }

  for (const [command, topic] of [['/quit', topics.moveQuit], ['/new', topics.moveNew]] as const) {
    it(`${command} while the bot moves the topic from an account at its limit to the next one: nothing goes on`, async () => {
      await restartWithState((persisted) => { offerListAccount(persisted, { isSwitchedByItself: true }); });
      const driver = await openTopic(topic);
      const promptsBefore = listContinuePrompts(getLayout()).length;
      const waitForStart = slowNextStartDown();
      fakeTelegram.pushOperatorMessage(topic.threadId, `MOVE-${topic.threadId} [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(limitDaysAhead)}] please carry on`);
      await waitForStart();
      await assertNothingGoesOnAfter(driver, topic, command, promptsBefore);
    });
  }

  // A topic's own `/quit` waits in the topic's queue until a pick made there is over; `/quitall` in General comes in between.
  it('/quitall while the agent restarts on the account a person picked after a limit: nothing goes on, and the topic is not told that it does', async () => {
    const topic = topics.pickQuitAll;
    await restartWithState((persisted) => { offerListAccount(persisted, { isSwitchedByItself: false }); });
    const driver = await openTopic(topic);
    const promptsBefore = listContinuePrompts(getLayout()).length;
    fakeTelegram.pushOperatorMessage(topic.threadId, `PICK-${topic.threadId} [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(limitDaysAhead)}] please carry on`);
    await getCharness().waitFor('the topic to wait for the reset', agentStartTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[getTopicKey(topic)]?.kind === 'usageLimit');
    const waitForStart = slowNextStartDown();
    fakeTelegram.pushOperatorMessage(topic.threadId, `/accounts use ${listAccount}`);
    await waitForStart();
    await assertNothingGoesOnAfter(driver, topic, '/quitall', promptsBefore);
    assert.deepEqual(listSwitchNotices(driver).map((message) => message.text), []);
  });
});
