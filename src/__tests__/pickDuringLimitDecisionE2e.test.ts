/**
 * @description Another account, backend or model picked while the bot decides where a topic goes on after a usage limit, at PROCESS level:
 * the built charness, a loopback fake Bot API, the fake `claude` and a loopback fake OpenCode server. The decision reads the models of the
 * OpenCode account its fallback list names (`opencode models`); the flow's `opencode` holds that answer, so every pick below lands inside it.
 *
 * Each topic follows one wish: it ends where the person picked last, the agent is told to go on ONCE, and the notice names what hit the
 * limit and where the topic goes on (TGC-143).
 *   - a Claude account with «wait for reset» on (the pick carries the work on) and off (the bot does, on the picked account);
 *   - an OpenCode model on a Claude topic, and on an OpenCode topic whose model hit the limit;
 *   - General's Claude account and General's OpenCode model, each with «wait for reset» on and off, and «As in General»;
 *   - an account picked during the turn that then ends in the limit;
 *   - an account picked around a refused sign-in: during the turn the CLI refuses, and while the account the bot chose is starting;
 *   - an account or an OpenCode model picked that does not start: the bot goes to its own choice once and says so, but never to one paid per
 *     request; with nothing else free the wait for the reset stands, and resumes the work on the account that hit the limit (TGC-149);
 *   - `/claude <text>` and `/opencode <text>` once the topic is on OpenCode and its first prompt is still to come: the text arrives, once;
 *     the bot stops meanwhile: its sender is told to send it again, once (TGC-145).
 *
 * A pick made after the decision, while the account the bot chose is starting: `fallbackSwitchE2e.test.ts` and
 * `fallbackSwitchOpenCodeE2e.test.ts`; another OpenCode account of the topic: `openCodeAccountsE2e.test.ts`; a used-up API credit: `apiBilledAccountE2e.test.ts`. Which of two moves gives way: `topicMoves.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeOpenCodeServer, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getFreePort,
  IsolatedCharness,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  setBrokenFakeClaudeAccount,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import {
  assertOnceSaved,
  computeResetsAtIso,
  getAccountConfigDir,
  getResetClock,
  getSessionLaunches,
  listBridgePrompts,
  listContinuePrompts,
  listSwitchNotices,
  openLimitsBoard,
  readPersistedState,
  restartCharnessWithState,
  startCharnessOnInstance,
  type PersistedState,
} from './e2e/fallbackFlowKit';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import {
  fakeClaudeApiErrorDelayFileName,
  fakeClaudeApiErrorOnceFileName,
  fakeClaudeHoldReleaseFileName,
  fakeClaudeLogFileNames,
  fakeClaudeSlowStartOnceFileName,
  getLaunchSessionId,
  type FakeClaudePrompt,
} from './jiraE2e/fakeClaudeContract';
import { claudeJsonStreamAdapterName, openCodeAdapterName } from '../adapters/adapterNames';
import { enDict } from '../i18n/en';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

/** A topic per pick, each with a folder of its own. */
const topics = {
  waitOn: { threadId: 131, folder: 'pick-wait-on' },
  waitOff: { threadId: 132, folder: 'pick-wait-off' },
  openCodeRow: { threadId: 133, folder: 'pick-opencode-row' },
  openCodeModel: { threadId: 134, folder: 'pick-opencode-model' },
  general: { threadId: 135, folder: 'pick-general' },
  asInGeneral: { threadId: 136, folder: 'pick-as-general' },
  lastTurn: { threadId: 137, folder: 'pick-last-turn' },
  claudeText: { threadId: 138, folder: 'pick-claude-text' },
  openCodeText: { threadId: 139, folder: 'pick-opencode-text' },
  stoppedText: { threadId: 145, folder: 'pick-stopped-text' },
  generalOpenCode: { threadId: 140, folder: 'pick-general-opencode' },
  generalWaitOn: { threadId: 141, folder: 'pick-general-wait-on' },
  generalOpenCodeWaitOn: { threadId: 142, folder: 'pick-general-opencode-wait-on' },
  refusedTurn: { threadId: 143, folder: 'pick-refused-turn' },
  refusedStart: { threadId: 144, folder: 'pick-refused-start' },
  broken: { threadId: 146, folder: 'pick-broken' },
  brokenPaid: { threadId: 147, folder: 'pick-broken-paid' },
  brokenAsleep: { threadId: 148, folder: 'pick-broken-asleep' },
  brokenAsleepWaitOn: { threadId: 149, folder: 'pick-broken-asleep-wait-on' },
  brokenAsleepNoneFree: { threadId: 150, folder: 'pick-broken-asleep-none-free' },
  brokenOpenCode: { threadId: 151, folder: 'pick-broken-opencode' },
  brokenOpenCodeNoneFree: { threadId: 152, folder: 'pick-broken-opencode-none-free' },
  brokenGeneral: { threadId: 153, folder: 'pick-broken-general' },
  brokenGeneralAsleep: { threadId: 154, folder: 'pick-broken-general-asleep' },
} as const;
type PickTopic = (typeof topics)[keyof typeof topics];

/** `~/.claude` (id `default`) is «Main» until it is renamed. */
const mainName = 'Main';
/** The account the fallback list names first: where the bot goes by itself. */
const listAccount = 'work';
/** The account the person picks: in no list. */
const pickedAccount = 'spare';
/** How the topic hears of a picked account whose agent does not start. */
const failedPickPrefix = `⚠️ Switching to Claude «${pickedAccount}» failed: `;
const fakeOpenCodeVersion = '1.17.11';
const defaultOpenCodeModel = 'anthropic/claude-sonnet-4-6';
const listOpenCodeModel = 'openai/gpt-5';
const pickedOpenCodeModel = 'openai/gpt-5-mini';
const openCodeModels = [defaultOpenCodeModel, listOpenCodeModel, pickedOpenCodeModel, 'google/gemini-2.5-pro'] as const;
const waitKeptMessage = 'The wait for the reset stays armed';
const limitOverMessage = 'The limit window has reset';
const notReadMessage = 'did not reach';
/** The CLI's words for a login it refuses. */
const refusalText = 'Failed to authenticate: this login reached its time limit and cannot be renewed';

const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;
/** Whatever a move that lost still had to send would come within it: a session's start and two sends. */
const settleMs = 6 * 1000;
const modelListAgeMs = 2500;
/** A tap reaches the bot over the loopback long poll within milliseconds. */
const pickBeginMs = 1000;
const takeoverDaysAhead = 2;
/** How long the turn that ends in a refusal works: enough for a pick inside it. */
const refusedTurnMs = 5 * 1000;
/** How long the account the bot chose takes to start: a pick lands inside it. */
const slowStartMs = 6 * 1000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let general: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
let resetsAtIso = '';
let resetClock = '';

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

async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), edit);
}

function getTopicKey(threadId: number): string {
  return `${group.id}:${threadId}`;
}

function getFolderPath(topic: PickTopic): string {
  return path.join(getLayout().workRoot, topic.folder);
}

function createDriver(topic: PickTopic): TopicDriver {
  return new TopicDriver(fakeTelegram, getCharness, topic.threadId, replyTimeoutMs);
}

/** While this file exists, `opencode models` does not answer: the bot's decision waits for it. */
function getModelsHoldPath(): string {
  return path.join(getLayout().fakeStateDir, 'hold-opencode-models');
}

/** Each `opencode models` that found the hold adds a line. */
function getHeldModelsPath(): string {
  return path.join(getLayout().fakeLogDir, 'held-opencode-models');
}

function countHeldModelCalls(): number {
  return fs.existsSync(getHeldModelsPath()) ? fs.readFileSync(getHeldModelsPath(), 'utf8').split('\n').length - 1 : 0;
}

/** The `opencode` on the instance's PATH: the fake one, whose model list can be held. */
function writeHoldableOpenCode(target: IsolatedInstanceLayout): void {
  const binary = writeFakeOpenCodeBinary(target.binDir, { version: fakeOpenCodeVersion, models: openCodeModels });
  const answering = `${binary}-answering`;
  fs.renameSync(binary, answering);
  const hold = path.join(target.fakeStateDir, 'hold-opencode-models');
  fs.writeFileSync(binary, `#!/bin/sh
if [ "$1" = models ] && [ -e '${hold}' ]; then
  echo held >> '${path.join(target.fakeLogDir, 'held-opencode-models')}'
  while [ -e '${hold}' ]; do sleep 0.1; done
fi
exec '${answering}' "$@"
`, { mode: 0o755 });
}

/** The state every topic starts from: no limit and no refused sign-in left over, the bot's own list, «wait for reset» as asked. */
function resetLimits(persisted: PersistedState, options: { isWaitOn: boolean; list?: PersistedState['fallbackChain'] }): void {
  for (const profile of Object.values(persisted.claudeProfiles ?? {})) {
    delete profile.limitedUntil;
    delete profile.authRefusal;
  }
  delete persisted.openCodeModelLimits;
  delete persisted.claudeProfileDefault;
  persisted.claudeAutoSwitchOnLimitEnabled = true;
  persisted.autoContinueOnLimitEnabled = options.isWaitOn;
  // The Claude account is first; the OpenCode one behind it is why the decision reads `opencode models`.
  persisted.fallbackChain = options.list ?? [{ backend: 'claude', profile: listAccount, model: null }, { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
}

/** Bind the topic and start `command` in it. */
async function openTopic(topic: PickTopic, command: '/claude' | '/opencode'): Promise<TopicDriver> {
  const driver = createDriver(topic);
  await driver.sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
  await driver.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
  await driver.sendAndAwaitReply(command, 'ready in');
  return driver;
}

/** The models of the OpenCode account, opened from the limits board. */
async function openModelPage(driver: TopicDriver, topic: { threadId: number }, title = 'OpenCode · openai — pick the model'): Promise<FakeTelegramMessage> {
  const board = await openLimitsBoard(fakeTelegram, driver, topic.threadId);
  await driver.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · openai'));
  await driver.waitForMessageText('the openai model page', board.message, (text) => text.startsWith(title));
  return board.message;
}

/** The page above has just read the model list, and a decision reads it again only once it is older than two seconds. */
async function letModelListAge(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, modelListAgeMs));
}

/**
 * Make the agent hit the limit and run `pick` while the bot decides where the topic goes on. `isListRead`: the pick reads the held model
 * list too, so it is only begun inside the decision, and answered once the list is.
 */
async function pickDuringDecision(hitLimit: () => void, pick: () => Promise<unknown>, options: { isListRead?: boolean } = {}): Promise<void> {
  const heldBefore = countHeldModelCalls();
  fs.writeFileSync(getModelsHoldPath(), '');
  let picking: Promise<unknown> = Promise.resolve();
  try {
    hitLimit();
    await getCharness().waitFor('the bot to be deciding', replyTimeoutMs, () => countHeldModelCalls() > heldBefore);
    picking = pick();
    await (options.isListRead === true ? new Promise((resolve) => setTimeout(resolve, pickBeginMs)) : picking);
  } finally {
    fs.rmSync(getModelsHoldPath(), { force: true });
  }
  await picking;
}

function hitClaudeLimit(topic: PickTopic, label: string): void {
  fakeTelegram.pushOperatorMessage(topic.threadId, `${label} [fake:usage-limit-once] [limit-resets:${resetsAtIso}] please carry on`);
}

/** The accounts the topic's «go on» prompts were read under since `promptsBefore`, by the process that read them. */
function listContinueAccounts(promptsBefore: number): Array<string | null> {
  return listContinuePrompts(getLayout()).slice(promptsBefore).map((prompt) => {
    const launch = getSessionLaunches(getLayout()).filter((candidate) => candidate.pid === prompt.pid).at(-1);
    if (!launch) throw new Error(`no launch recorded for the process ${prompt.pid}`);
    return launch.claudeConfigDir;
  });
}

/** The work went on once, on the picked Claude account, and the one notice names both accounts. */
async function assertGoesOnOnPickedAccount(driver: TopicDriver, promptsBefore: number, noticesBefore = 0): Promise<void> {
  await getCharness().waitFor('the interrupted work to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore);
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  assert.deepEqual(listContinueAccounts(promptsBefore), [getAccountConfigDir(getLayout(), pickedAccount)], 'told to go on once, on the picked account');
  assert.deepEqual(listSwitchNotices(driver).slice(noticesBefore).map((message) => message.text), [
    `🔁 Account «${mainName}» hit its usage limit — this topic continues on «${pickedAccount}». The limit resets ${resetClock}. Switch: /limits`,
  ]);
}

/** Until the returned function runs, no agent starts on what the person picks: the Claude account, or a new OpenCode conversation. */
function breakPick(pick: 'claude' | 'openCode'): () => void {
  if (pick === 'openCode') {
    fakeOpenCode.holdNextRequest('POST', /^\/session$/, Promise.resolve(500));
    return () => {};
  }
  setBrokenFakeClaudeAccount(getLayout(), getAccountConfigDir(getLayout(), pickedAccount));
  return () => { setBrokenFakeClaudeAccount(getLayout(), null); };
}

/** The topic starts on «Main», its agent stopped after every answer when `isPerTurn`. */
async function openClaudeTopic(topic: PickTopic, { isPerTurn }: { isPerTurn: boolean }): Promise<TopicDriver> {
  const driver = await openTopic(topic, '/claude');
  if (!isPerTurn) return driver;
  const switchedId = fakeTelegram.pushOperatorMessage(topic.threadId, '/claude_mode per-turn');
  await driver.waitForMessage('the answer that the topic runs per turn', (message) => message.message_id > switchedId);
  return driver;
}

/** The topic hits its limit, and while the bot decides, the person picks a place whose agent does not start. */
async function pickWhatDoesNotStart(topic: PickTopic, driver: TopicDriver, pick: 'claude' | 'openCode', label: string, { isPerTurn }: { isPerTurn: boolean }): Promise<void> {
  if (pick === 'openCode') {
    const page = await openModelPage(driver, topic);
    const pickData = driver.getButtonData(page, 'gpt-5-mini');
    await letModelListAge();
    await pickDuringDecision(() => { hitClaudeLimit(topic, label); }, () => driver.tapAndAwaitAnswer(page, pickData), { isListRead: true });
    return;
  }
  const stopsBefore = countAgentStops(topic);
  await pickDuringDecision(
    () => { hitClaudeLimit(topic, label); },
    async () => {
      if (isPerTurn) await getCharness().waitFor('the agent to be stopped', agentStartTimeoutMs, () => countAgentStops(topic) > stopsBefore);
      const pickedId = fakeTelegram.pushOperatorMessage(topic.threadId, `/accounts use ${pickedAccount}`);
      await driver.waitForMessage('the answer to the pick', (message) => message.message_id > pickedId);
    },
  );
}

/** The limits leave nothing to go on with but what the person picks: the account and the model of the bot's list hit theirs, for longer. */
function limitEveryRungOfList(persisted: PersistedState): void {
  const listed = persisted.claudeProfiles?.[listAccount];
  assert.ok(listed);
  const laterIso = new Date(Date.parse(resetsAtIso) + 24 * 60 * 60 * 1000).toISOString();
  listed.limitedUntil = laterIso;
  persisted.openCodeModelLimits = { [listOpenCodeModel]: laterIso };
}

/** The waits saved for the topics come due: the bot starts again after the reset. */
async function letWaitComeDue(waiting: readonly PickTopic[]): Promise<void> {
  await restartWithState((persisted) => {
    for (const topic of waiting) {
      const wait = persisted.apiRetries?.[getTopicKey(topic.threadId)];
      assert.ok(wait, 'the wait for the reset is saved');
      wait.fireAt = Date.now() - 1000;
    }
    delete persisted.claudeProfiles?.default?.limitedUntil;
  });
}

/** How often the topic's agent was put to sleep. */
function countAgentStops(topic: PickTopic): number {
  return getCharness().output.split(`${topic.threadId} suspended (code=`).length - 1;
}

/** What the topic was told of a picked account that did not start: the answer to the pick first, then what the bot does about the work. */
function listFailedPickNotices(driver: TopicDriver): string[] {
  return driver.listMessages().map((message) => message.text).filter((text) => text.startsWith(failedPickPrefix));
}

/** Every prompt the topic's folder got in OpenCode. */
function listOpenCodePrompts(topic: PickTopic): string[] {
  return fakeOpenCode.prompts.filter((prompt) => prompt.directory === getFolderPath(topic)).map((prompt) => prompt.text);
}

function listClaudePrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

function listNotReadNotices(driver: TopicDriver): string[] {
  return driver.listMessages().map((message) => message.text).filter((text) => text.includes(notReadMessage));
}

/** Hold the topic's next «🔁» notice: a move onto OpenCode then stands there with its first prompt still to be sent. */
function holdSwitchNotice(topic: PickTopic): () => void {
  let release = (): void => {};
  fakeTelegram.holdNextResponse('sendMessage', new Promise<void>((resolve) => { release = resolve; }), (payload) => payload.message_thread_id === topic.threadId && String(payload.text).startsWith('🔁'));
  return () => { release(); };
}

/** General picks another model for all topics while the bot decides where `topic`, which follows General, goes on after its model's limit. */
async function assertGoesOnOnGeneralModel(topic: PickTopic, label: string, { isWaitOn }: { isWaitOn: boolean }): Promise<void> {
  await restartWithState((persisted) => {
    resetLimits(persisted, { isWaitOn, list: [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }, { backend: 'opencode', providerId: 'google', modelId: 'gemini-2.5-pro' }] });
  });
  const firstPage = await openModelPage(general, { threadId: generalTopicThreadId }, 'OpenCode · openai — pick the model for all topics');
  await general.tapAndAwaitAnswer(firstPage, general.getButtonData(firstPage, 'gpt-5'));
  const driver = await openTopic(topic, '/opencode');
  fakeTelegram.pushOperatorMessage(topic.threadId, `${label} please carry on`);
  const listTopicPrompts = () => fakeOpenCode.prompts.filter((prompt) => prompt.directory === getFolderPath(topic));
  await getCharness().waitFor('the prompt to reach OpenCode', agentStartTimeoutMs, () => listTopicPrompts().some((prompt) => prompt.text.includes(label)));
  assert.equal(listTopicPrompts().at(-1)?.model, listOpenCodeModel, 'the topic runs what General chose');
  const session = [...fakeOpenCode.sessions.values()].find((candidate) => candidate.directory === getFolderPath(topic));
  assert.ok(session);
  const page = await openModelPage(general, { threadId: generalTopicThreadId }, 'OpenCode · openai — pick the model for all topics');
  const pickData = general.getButtonData(page, 'gpt-5-mini');
  await letModelListAge();
  const promptsBefore = listTopicPrompts().length;
  await pickDuringDecision(
    () => {
      fakeOpenCode.emitUsageLimit(session.id, resetsAtIso);
      fakeOpenCode.emitSessionIdle(session.id);
    },
    () => general.tapAndAwaitAnswer(page, pickData),
    { isListRead: true },
  );
  await getCharness().waitFor('the conversation to go on', agentStartTimeoutMs, () => listTopicPrompts().length > promptsBefore);
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  assert.deepEqual(listTopicPrompts().slice(promptsBefore).map((prompt) => [prompt.sessionId, prompt.model]), [[session.id, pickedOpenCodeModel]]);
  assert.deepEqual(listSwitchNotices(driver).map((message) => message.text), [
    `🔁 Model ${listOpenCodeModel} hit its usage limit — this topic continues on OpenCode ${pickedOpenCodeModel}. The limit resets ${resetClock}. Switch: /limits`,
  ]);
  fakeOpenCode.emitSessionIdle(session.id);
}

/** The CLI refuses the sign-in of the topic's account in the turn of the next message, after `workMs` of work. */
function refuseNextTurn(topic: PickTopic, label: string, workMs: number): void {
  if (workMs > 0) fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorDelayFileName), workMs.toString());
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), refusalText);
  fakeTelegram.pushOperatorMessage(topic.threadId, `${label} please carry on`);
}

/** Every «🔁» line of the topic: `listSwitchNotices` knows only those about a usage limit. */
function listMoveNotices(driver: TopicDriver): string[] {
  return driver.listMessages().map((message) => message.text).filter((text) => text.startsWith('🔁'));
}

function getRefusalNotice(account: string): string {
  return `🔁 Account «${mainName}» is signed out or its sign-in was refused — this topic continues on «${account}». Switch: /limits`;
}

/** The accounts marked as refused by the CLI, by id. */
function listRefusedAccounts(): string[] {
  return Object.entries(readPersistedState(getLayout()).claudeProfiles ?? {}).filter(([, profile]) => profile.authRefusal !== undefined).map(([name]) => name);
}

describe('A pick made while the bot decides where a limited topic goes on: built charness, fake Bot API, fake claude, fake OpenCode', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-pickdecide-', Object.values(topics).map((topic) => topic.folder), getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);
    resetsAtIso = computeResetsAtIso(takeoverDaysAhead);
    resetClock = getResetClock(resetsAtIso);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();
    fakeOpenCode = new FakeOpenCodeServer({ version: fakeOpenCodeVersion, models: openCodeModels, defaultModel: defaultOpenCodeModel });
    const openCodeUrl = await fakeOpenCode.start(await getFreePort());
    writeHoldableOpenCode(layout);
    writeInstanceEnvFile(layout, {
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
      OPENCODE_URL: openCodeUrl,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv(),
    });
  });

  after(async () => {
    if (layout) fs.rmSync(getModelsHoldPath(), { force: true });
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    await fakeOpenCode?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots with three Claude accounts, the zone UTC', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await general.sendAndAwaitReply('/timezone UTC', 'Timezone: UTC');
    for (const name of [listAccount, pickedAccount]) {
      writeIntoRunningInstance(getLayout(), () => createClaudeProfileLayout({ dataDir: getLayout().dataDir, name, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') }));
    }
    await restartWithState((persisted) => {
      for (const name of [listAccount, pickedAccount]) {
        persisted.claudeProfiles = { ...persisted.claudeProfiles, [name]: { createdAt: new Date().toISOString(), loggedIn: true, email: `${name}@example.com`, subscriptionType: 'max' } };
      }
      resetLimits(persisted, { isWaitOn: true });
    });
  });

  it('a Claude account, «wait for reset» on: the topic goes on there, not on the one from the list', async () => {
    const driver = await openTopic(topics.waitOn, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    await pickDuringDecision(
      () => { hitClaudeLimit(topics.waitOn, 'LIM-1'); },
      () => driver.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for this topic: ${pickedAccount}`),
    );
    await assertGoesOnOnPickedAccount(driver, promptsBefore);
  });

  it('a Claude account, «wait for reset» off: the pick itself carries nothing on, so the bot does, on the picked account', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: false }); });
    const driver = await openTopic(topics.waitOff, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    await pickDuringDecision(
      () => { hitClaudeLimit(topics.waitOff, 'LIM-2'); },
      () => driver.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for this topic: ${pickedAccount}`),
    );
    await assertGoesOnOnPickedAccount(driver, promptsBefore);
  });

  it('a picked account that does not start: the topic is told, and goes on once on the account from the list (TGC-149)', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: false }); });
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const driver = await openTopic(topics.broken, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    setBrokenFakeClaudeAccount(getLayout(), getAccountConfigDir(getLayout(), pickedAccount));
    try {
      await pickDuringDecision(
        () => { hitClaudeLimit(topics.broken, 'LIM-21'); },
        () => driver.sendAndAwaitReply(`/accounts use ${pickedAccount}`, failedPickPrefix),
      );
      await getCharness().waitFor('the interrupted work to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore);
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    } finally {
      setBrokenFakeClaudeAccount(getLayout(), null);
    }
    assert.deepEqual(listContinueAccounts(promptsBefore), [getAccountConfigDir(getLayout(), listAccount)], "told to go on once, on the bot's own choice");
    const told = listFailedPickNotices(driver);
    assert.equal(told.length, 2, told.join('\n---\n'));
    assert.match(told[1], new RegExp(`\\nTrying Claude «${listAccount}» instead\\.$`));
    const conversations = getSessionLaunches(getLayout()).slice(launchesBefore).map((launch) => getLaunchSessionId(launch.argv));
    assert.equal(conversations.length, 2, 'started, and brought to the account from the list');
    assert.equal(conversations[1], conversations[0], 'the same conversation goes on');
    assert.deepEqual(listSwitchNotices(driver).map((message) => message.text), [
      `🔁 Account «${mainName}» hit its usage limit — this topic continues on «${listAccount}». The limit resets ${resetClock}. Switch: /limits`,
    ]);
  });

  it('the same in a topic whose agent is stopped after every answer: the pick starts nothing, so the failure shows only as the work goes on (TGC-149)', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: false }); });
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const driver = await openTopic(topics.brokenAsleep, '/claude');
    const switchedId = fakeTelegram.pushOperatorMessage(topics.brokenAsleep.threadId, '/claude_mode per-turn');
    await driver.waitForMessage('the answer that the topic runs per turn', (message) => message.message_id > switchedId);
    const promptsBefore = listContinuePrompts(getLayout()).length;
    const stopsBefore = countAgentStops(topics.brokenAsleep);
    setBrokenFakeClaudeAccount(getLayout(), getAccountConfigDir(getLayout(), pickedAccount));
    try {
      await pickDuringDecision(
        () => { hitClaudeLimit(topics.brokenAsleep, 'LIM-23'); },
        async () => {
          await getCharness().waitFor('the agent to be stopped', agentStartTimeoutMs, () => countAgentStops(topics.brokenAsleep) > stopsBefore);
          await driver.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for this topic: ${pickedAccount}`);
        },
      );
      await getCharness().waitFor('the interrupted work to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore);
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    } finally {
      setBrokenFakeClaudeAccount(getLayout(), null);
    }
    assert.deepEqual(listContinueAccounts(promptsBefore), [getAccountConfigDir(getLayout(), listAccount)], "told to go on once, on the bot's own choice");
    assert.match(listFailedPickNotices(driver).at(-1) ?? '', new RegExp(`\\nTrying Claude «${listAccount}» instead\\.$`));
    const conversations = new Set(getSessionLaunches(getLayout()).slice(launchesBefore).map((launch) => getLaunchSessionId(launch.argv)));
    assert.equal(conversations.size, 1, 'the same conversation goes on');
  });

  it('a picked account that does not start, with only an account paid per request left: nothing goes on, and the topic hears why (TGC-149)', async () => {
    await restartWithState((persisted) => {
      resetLimits(persisted, { isWaitOn: true });
      const paid = persisted.claudeProfiles?.[listAccount];
      assert.ok(paid);
      paid.billing = 'api';
      persisted.fallbackChain = [{ backend: 'claude', profile: listAccount, model: null }, { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }];
      persisted.openCodeModelLimits = { [listOpenCodeModel]: resetsAtIso };
      persisted.autoContinueOnLimitEnabled = false;
    });
    const driver = await openTopic(topics.brokenPaid, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    setBrokenFakeClaudeAccount(getLayout(), getAccountConfigDir(getLayout(), pickedAccount));
    try {
      await pickDuringDecision(
        () => { hitClaudeLimit(topics.brokenPaid, 'LIM-22'); },
        () => driver.sendAndAwaitReply(`/accounts use ${pickedAccount}`, failedPickPrefix),
      );
      await getCharness().waitFor('the topic to hear why nothing goes on', agentStartTimeoutMs, () => listFailedPickNotices(driver).length > 1);
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    } finally {
      setBrokenFakeClaudeAccount(getLayout(), null);
      await restartWithState((persisted) => {
        delete persisted.claudeProfiles?.[listAccount]?.billing;
        resetLimits(persisted, { isWaitOn: false });
      });
    }
    assert.match(listFailedPickNotices(driver)[1], new RegExp(`\\nOf the others only Claude «${listAccount}» .* paid per request`));
    assert.deepEqual(listContinueAccounts(promptsBefore), [], 'no work went on');
    assert.deepEqual(listSwitchNotices(driver), []);
  });

  for (const { pick, isPerTurn, own, noneFree, label } of [
    { pick: 'claude', isPerTurn: true, own: topics.brokenAsleepWaitOn, noneFree: topics.brokenAsleepNoneFree, label: 'an account picked while the agent sleeps' },
    { pick: 'openCode', isPerTurn: false, own: topics.brokenOpenCode, noneFree: topics.brokenOpenCodeNoneFree, label: 'an OpenCode model picked while the Claude agent is up' },
  ] as const) {
    it(`${label} that does not start, «wait for reset» on: the topic is told, and goes on once on the account from the list (TGC-149)`, async () => {
      await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: true }); });
      const launchesBefore = getSessionLaunches(getLayout()).length;
      const driver = await openClaudeTopic(own, { isPerTurn });
      const promptsBefore = listContinuePrompts(getLayout()).length;
      const mend = breakPick(pick);
      try {
        await pickWhatDoesNotStart(own, driver, pick, 'LIM-31', { isPerTurn });
        await getCharness().waitFor('the interrupted work to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore);
        await new Promise((resolve) => setTimeout(resolve, settleMs));
      } finally {
        mend();
      }
      assert.deepEqual(listContinueAccounts(promptsBefore), [getAccountConfigDir(getLayout(), listAccount)], "told to go on once, on the bot's own choice");
      const told = driver.listMessages().map((message) => message.text);
      assert.equal(told.filter((text) => text.endsWith(`\nTrying Claude «${listAccount}» instead.`)).length, 1, told.join('\n---\n'));
      assert.deepEqual(told.filter((text) => text.includes(waitKeptMessage)), [], 'nothing is said of a wait the bot does not leave the topic with');
      const conversations = new Set(getSessionLaunches(getLayout()).slice(launchesBefore).map((launch) => getLaunchSessionId(launch.argv)));
      assert.equal(conversations.size, 1, 'the same conversation goes on');
      assert.equal(readPersistedState(getLayout()).apiRetries?.[getTopicKey(own.threadId)], undefined, 'the wait is over');
    });

    it(`${label} that does not start, with nothing else free: the wait stands, and at the reset the work goes on on the account that hit the limit (TGC-149)`, async () => {
      await restartWithState((persisted) => {
        resetLimits(persisted, { isWaitOn: true });
        limitEveryRungOfList(persisted);
      });
      const launchesBefore = getSessionLaunches(getLayout()).length;
      const driver = await openClaudeTopic(noneFree, { isPerTurn });
      const promptsBefore = listContinuePrompts(getLayout()).length;
      const mend = breakPick(pick);
      try {
        await pickWhatDoesNotStart(noneFree, driver, pick, 'LIM-32', { isPerTurn });
        await driver.waitForMessage('the topic to hear that nothing else is free', (message) => message.text.endsWith(enDict['fallback.pickFailedNothingFree']));
        await new Promise((resolve) => setTimeout(resolve, settleMs));
      } finally {
        mend();
      }
      assert.deepEqual(listContinueAccounts(promptsBefore), [], 'nothing goes on before the reset');
      await letWaitComeDue([noneFree]);
      await getCharness().waitFor('the work to go on at the reset', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore);
      await new Promise((resolve) => setTimeout(resolve, settleMs));
      assert.deepEqual(listContinueAccounts(promptsBefore), [null], 'told to go on once, on the account that hit the limit');
      const conversations = new Set(getSessionLaunches(getLayout()).slice(launchesBefore).map((launch) => getLaunchSessionId(launch.argv)));
      assert.equal(conversations.size, 1, 'the same conversation goes on');
    });
  }

  it("General's account for all topics does not start, with nothing else free: a topic that waits hears it, waits on, and goes on at the reset on the account that hit the limit (TGC-149)", async () => {
    await restartWithState((persisted) => {
      resetLimits(persisted, { isWaitOn: true });
      limitEveryRungOfList(persisted);
    });
    const waiting: Array<{ topic: PickTopic; driver: TopicDriver; fireAt: number }> = [];
    for (const [topic, isPerTurn] of [[topics.brokenGeneral, false], [topics.brokenGeneralAsleep, true]] as const) {
      const driver = await openClaudeTopic(topic, { isPerTurn });
      hitClaudeLimit(topic, 'LIM-33');
      const readWait = (): number | undefined => readPersistedState(getLayout()).apiRetries?.[getTopicKey(topic.threadId)]?.fireAt;
      await getCharness().waitFor('the wait for the reset to be saved', agentStartTimeoutMs, () => readWait() !== undefined);
      waiting.push({ topic, driver, fireAt: readWait() ?? 0 });
    }
    const promptsBefore = listContinuePrompts(getLayout()).length;
    const mend = breakPick('claude');
    try {
      await general.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for all topics: ${pickedAccount}`);
      for (const { driver } of waiting) await getCharness().waitFor('the topic to hear that the account did not start', agentStartTimeoutMs, () => listFailedPickNotices(driver).length > 0);
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    } finally {
      mend();
    }
    assert.deepEqual(listContinueAccounts(promptsBefore), [], 'nothing goes on before the reset');
    await assertOnceSaved(() => {
      for (const { topic, fireAt } of waiting) assert.equal(readPersistedState(getLayout()).apiRetries?.[getTopicKey(topic.threadId)]?.fireAt, fireAt, 'the same wait stands');
    });
    for (const { driver } of waiting) assert.equal(listFailedPickNotices(driver).length, 1, listFailedPickNotices(driver).join('\n---\n'));
    await letWaitComeDue(waiting.map(({ topic }) => topic));
    await getCharness().waitFor('both topics to go on at the reset', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore + 1);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    assert.deepEqual(listContinueAccounts(promptsBefore), [null, null], 'each told to go on once, on the account that hit the limit');
  });

  it("General's account for all topics, «wait for reset» off: a topic that follows General goes on there", async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: false }); });
    const driver = await openTopic(topics.general, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    await pickDuringDecision(
      () => { hitClaudeLimit(topics.general, 'LIM-3'); },
      () => general.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for all topics: ${pickedAccount}`),
    );
    await assertGoesOnOnPickedAccount(driver, promptsBefore);
  });

  it("General's account for all topics, «wait for reset» on: the topic goes on there once and hears which account hit the limit, not that the limit is over", async () => {
    // The pick re-aims the topic's wait and fires it at once, beside the decision still under way: `apiRetryKick.test.ts` has the two orders.
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: true }); });
    const driver = await openTopic(topics.generalWaitOn, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    const textsBefore = driver.listMessages().length;
    await pickDuringDecision(
      () => { hitClaudeLimit(topics.generalWaitOn, 'LIM-11'); },
      () => general.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for all topics: ${pickedAccount}`),
    );
    await assertGoesOnOnPickedAccount(driver, promptsBefore);
    assert.deepEqual(driver.listMessages().slice(textsBefore).map((message) => message.text).filter((text) => text.includes(limitOverMessage)), []);
  });

  it('«As in General»: a topic with an account of its own goes on with General\'s', async () => {
    await restartWithState((persisted) => {
      resetLimits(persisted, { isWaitOn: false });
      persisted.claudeProfileDefault = pickedAccount;
    });
    const driver = await openTopic(topics.asInGeneral, '/claude');
    await driver.sendAndAwaitReply('/accounts use default', `Claude account for this topic: ${mainName}`);
    const screen = await driver.openAccounts((message) => driver.getKeyboardData(message).flat().includes('acct_follow'));
    const promptsBefore = listContinuePrompts(getLayout()).length;
    await pickDuringDecision(
      () => { hitClaudeLimit(topics.asInGeneral, 'LIM-4'); },
      () => driver.tapAndAwaitAnswer(screen, 'acct_follow'),
    );
    await assertGoesOnOnPickedAccount(driver, promptsBefore);
  });

  it('an account picked during the turn that then ends in the limit: the topic goes on there, not on the one from the list', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: false }); });
    const driver = await openTopic(topics.lastTurn, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    fakeTelegram.pushOperatorMessage(topics.lastTurn.threadId, `LIM-5 [fake:usage-limit-once] [limit-resets:${resetsAtIso}] [tool-hold] please carry on`);
    await getCharness().waitFor('the turn to be under way', agentStartTimeoutMs, () => listClaudePrompts().some((prompt) => prompt.text.includes('LIM-5')));
    await driver.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for this topic: ${pickedAccount}`);
    assert.equal(listSwitchNotices(driver).length, 0, 'the turn still runs');
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeHoldReleaseFileName), '');
    await assertGoesOnOnPickedAccount(driver, promptsBefore);
  });

  it('an OpenCode model on a Claude topic: the topic goes on in OpenCode with the bridge, and no Claude account is told to go on', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: true }); });
    const driver = await openTopic(topics.openCodeRow, '/claude');
    const page = await openModelPage(driver, topics.openCodeRow);
    const promptsBefore = listContinuePrompts(getLayout()).length;
    const pickData = driver.getButtonData(page, 'gpt-5-mini');
    await letModelListAge();
    await pickDuringDecision(
      () => { hitClaudeLimit(topics.openCodeRow, 'LIM-6'); },
      () => driver.tapAndAwaitAnswer(page, pickData),
      { isListRead: true },
    );
    await getCharness().waitFor('the bridge', agentStartTimeoutMs, () => listOpenCodePrompts(topics.openCodeRow).length > 0);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const prompts = listOpenCodePrompts(topics.openCodeRow);
    assert.equal(prompts.length, 1, prompts.map((text) => text.slice(0, 80)).join(' | '));
    assert.ok(prompts[0].includes('[Backend switch]'));
    assert.equal(listContinuePrompts(getLayout()).length, promptsBefore);
    assert.deepEqual(listSwitchNotices(driver).map((message) => message.text), [
      `🔁 Account «${mainName}» hit its usage limit — this topic continues on OpenCode ${pickedOpenCodeModel}. The limit resets ${resetClock}. Switch: /limits`,
    ]);
    assert.equal(readPersistedState(getLayout()).agents?.[getTopicKey(topics.openCodeRow.threadId)]?.name, openCodeAdapterName);
  });

  it('another model on an OpenCode topic, «wait for reset» off: the same conversation goes on with it once, not with the list\'s account', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: false }); });
    const topic = topics.openCodeModel;
    const driver = await openTopic(topic, '/opencode');
    const firstPage = await openModelPage(driver, topic);
    await driver.tapAndAwaitAnswer(firstPage, driver.getButtonData(firstPage, 'gpt-5'));
    fakeTelegram.pushOperatorMessage(topic.threadId, 'LIM-7 please carry on');
    await getCharness().waitFor('the prompt to reach OpenCode', agentStartTimeoutMs, () => listOpenCodePrompts(topic).some((text) => text.includes('LIM-7')));
    const session = [...fakeOpenCode.sessions.values()].find((candidate) => candidate.directory === getFolderPath(topic));
    assert.ok(session);
    const page = await openModelPage(driver, topic);
    const pickData = driver.getButtonData(page, 'gpt-5-mini');
    await letModelListAge();
    const promptsBefore = listOpenCodePrompts(topic).length;
    const claudeLaunchesBefore = getSessionLaunches(getLayout()).length;
    await pickDuringDecision(
      () => {
        fakeOpenCode.emitUsageLimit(session.id, resetsAtIso);
        fakeOpenCode.emitSessionIdle(session.id);
      },
      () => driver.tapAndAwaitAnswer(page, pickData),
      { isListRead: true },
    );
    await getCharness().waitFor('the conversation to go on', agentStartTimeoutMs, () => listOpenCodePrompts(topic).length > promptsBefore);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const prompts = fakeOpenCode.prompts.filter((prompt) => prompt.directory === getFolderPath(topic)).slice(promptsBefore);
    assert.deepEqual(prompts.map((prompt) => [prompt.sessionId, prompt.model]), [[session.id, pickedOpenCodeModel]]);
    assert.equal(getSessionLaunches(getLayout()).length, claudeLaunchesBefore, 'no Claude account was started');
    assert.deepEqual(listSwitchNotices(driver).map((message) => message.text), [
      `🔁 Model ${listOpenCodeModel} hit its usage limit — this topic continues on OpenCode ${pickedOpenCodeModel}. The limit resets ${resetClock}. Switch: /limits`,
    ]);
    fakeOpenCode.emitSessionIdle(session.id);
  });

  it('/claude with a text while the bot takes the topic to OpenCode: the Claude conversation is back and gets the text, once', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: true, list: [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }] }); });
    const topic = topics.claudeText;
    const driver = await openTopic(topic, '/claude');
    const sessionId = getLaunchSessionId(getSessionLaunches(getLayout()).at(-1)?.argv ?? []);
    const bridgesBefore = listBridgePrompts(getLayout()).length;
    const releaseNotice = holdSwitchNotice(topic);
    const launchesBefore = getSessionLaunches(getLayout()).length;
    const words = 'BACK-TEXT look at the login first';
    const countText = (): number => listClaudePrompts().filter((prompt) => prompt.text.includes(words)).length;
    try {
      hitClaudeLimit(topic, 'LIM-8');
      await driver.waitForMessage('the switch notice', (message: FakeTelegramMessage) => message.text.startsWith('🔁'));
      fakeTelegram.pushOperatorMessage(topic.threadId, `/claude ${words}`);
      await getCharness().waitFor('the Claude conversation to be back', agentStartTimeoutMs, () =>
        getSessionLaunches(getLayout()).slice(launchesBefore).some((launch) => getLaunchSessionId(launch.argv) === sessionId));
      await getCharness().waitFor('the text or the notice that it was lost', agentStartTimeoutMs, () => countText() > 0 || listNotReadNotices(driver).length > 0);
    } finally {
      releaseNotice();
    }
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    assert.deepEqual(listNotReadNotices(driver), []);
    assert.equal(countText(), 1);
    assert.equal(listBridgePrompts(getLayout()).length, bridgesBefore, 'the bridge written for OpenCode does not reach Claude');
    assert.deepEqual(listOpenCodePrompts(topic), [], 'nor OpenCode');
    assert.equal(readPersistedState(getLayout()).agents?.[getTopicKey(topic.threadId)]?.name, claudeJsonStreamAdapterName);
  });

  it('/opencode with a text while the bot takes the topic to OpenCode: the agent there reads the bridge first, then the text, each once', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: true, list: [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }] }); });
    const topic = topics.openCodeText;
    const driver = await openTopic(topic, '/claude');
    const releaseNotice = holdSwitchNotice(topic);
    const words = 'STAY-TEXT look at the login first';
    try {
      hitClaudeLimit(topic, 'LIM-9');
      await driver.waitForMessage('the switch notice', (message: FakeTelegramMessage) => message.text.startsWith('🔁'));
      fakeTelegram.pushOperatorMessage(topic.threadId, `/opencode ${words}`);
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    } finally {
      releaseNotice();
    }
    await getCharness().waitFor('the text or the notice that it was lost', agentStartTimeoutMs, () => listOpenCodePrompts(topic).some((text) => text.includes(words)) || listNotReadNotices(driver).length > 0);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    assert.deepEqual(listNotReadNotices(driver), []);
    const prompts = listOpenCodePrompts(topic);
    assert.equal(prompts.length, 2, prompts.map((text) => text.slice(0, 80)).join(' | '));
    assert.ok(prompts[0].includes('[Backend switch]') && !prompts[0].includes(words));
    assert.ok(prompts[1].includes(words));
  });

  it('the bot stops while /opencode with a text waits for the move that is under way: its sender is told under the command to send it again, once, and no agent gets it', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: true, list: [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }] }); });
    const topic = topics.stoppedText;
    const driver = await openTopic(topic, '/claude');
    const releaseNotice = holdSwitchNotice(topic);
    const words = 'STOP-TEXT look at the login first';
    let commandId = 0;
    const listLostNotices = (): Array<number | undefined> => driver.listMessages().filter((message) => message.text === enDict['message.lostByStop']).map((message) => message.replyToMessageId);
    try {
      hitClaudeLimit(topic, 'LIM-13');
      await driver.waitForMessage('the switch notice', (message: FakeTelegramMessage) => message.text.startsWith('🔁'));
      commandId = fakeTelegram.pushOperatorMessage(topic.threadId, `/opencode ${words}`);
      await new Promise((resolve) => setTimeout(resolve, pickBeginMs));
      await getCharness().stop();
    } finally {
      releaseNotice();
    }
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await getCharness().waitFor('the line under the command', agentStartTimeoutMs, () => listLostNotices().length > 0);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    assert.deepEqual(listLostNotices(), [commandId]);
    assert.deepEqual([...listOpenCodePrompts(topic), ...listClaudePrompts().map((prompt) => prompt.text)].filter((text) => text.includes(words)), []);
  });

  it("General's OpenCode model for all topics, «wait for reset» off: a topic that follows General goes on with it once, not with the list's", async () => {
    await assertGoesOnOnGeneralModel(topics.generalOpenCode, 'LIM-10', { isWaitOn: false });
  });

  it("General's OpenCode model for all topics, «wait for reset» on: the same, and the wait resumes nothing beside it", async () => {
    await assertGoesOnOnGeneralModel(topics.generalOpenCodeWaitOn, 'LIM-12', { isWaitOn: true });
  });

  it("an account picked during the turn whose sign-in the CLI then refuses: the topic goes on there once, not on the bot's choice", async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: false }); });
    const topic = topics.refusedTurn;
    const driver = await openTopic(topic, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    refuseNextTurn(topic, 'REF-1', refusedTurnMs);
    await getCharness().waitFor('the turn to be under way', agentStartTimeoutMs, () => listClaudePrompts().some((prompt) => prompt.text.includes('REF-1')));
    await driver.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for this topic: ${pickedAccount}`);
    assert.deepEqual(listMoveNotices(driver), [], 'the turn still runs');
    await getCharness().waitFor('the interrupted work to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    assert.deepEqual(listContinueAccounts(promptsBefore), [getAccountConfigDir(getLayout(), pickedAccount)], 'told to go on once, on the picked account');
    assert.deepEqual(listMoveNotices(driver), [getRefusalNotice(pickedAccount)]);
    assert.deepEqual(listRefusedAccounts(), ['default'], 'the account the turn ran on is the refused one, not the picked one');
  });

  it('an account picked after a refused sign-in, while the account the bot chose is starting: the work goes on on the picked one, once', async () => {
    await restartWithState((persisted) => { resetLimits(persisted, { isWaitOn: false }); });
    const topic = topics.refusedStart;
    const driver = await openTopic(topic, '/claude');
    const promptsBefore = listContinuePrompts(getLayout()).length;
    const launchesBefore = getSessionLaunches(getLayout()).length;
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeSlowStartOnceFileName), slowStartMs.toString());
    refuseNextTurn(topic, 'REF-2', 0);
    const listAccountDir = getAccountConfigDir(getLayout(), listAccount);
    await getCharness().waitFor("the bot's account to be starting", agentStartTimeoutMs, () => getSessionLaunches(getLayout()).slice(launchesBefore).some((launch) => launch.claudeConfigDir === listAccountDir));
    await driver.sendAndAwaitReply(`/accounts use ${pickedAccount}`, `Claude account for this topic: ${pickedAccount}`);
    await getCharness().waitFor('the interrupted work to go on', agentStartTimeoutMs, () => listContinuePrompts(getLayout()).length > promptsBefore);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    assert.deepEqual(listContinueAccounts(promptsBefore), [getAccountConfigDir(getLayout(), pickedAccount)], 'told to go on once, on the picked account');
    assert.deepEqual(listMoveNotices(driver), []);
    assert.deepEqual(listRefusedAccounts(), ['default']);
  });
});
