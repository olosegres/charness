/**
 * @description OpenCode accounts in `/accounts` and `/limits` at PROCESS level (the /accounts redo, D1–D30): the BUILT charness started the
 * way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API (`telegramE2e/fakeTelegram.ts`), a fake OpenCode server
 * (`openCodeE2e/fakeOpenCodeServer.ts`, adopted, with OpenCode's own sign-in store modelled) and the fake `opencode` CLI of
 * `openCodeE2e/fakeOpenCodeLogins.ts` (the sign-ins, each login's models and each named login's own server, a relay that marks which login a
 * prompt came through). OpenCode's own store starts with one ChatGPT sign-in (`openai`). One flow, in order:
 *
 *   1. boot; topic A runs OpenCode on the store login; `/accounts` lists it in the «OpenCode» section, the hints, then «Choose active account:» close the screen;
 *   2. ➕ → OpenCode · OpenRouter → «Team» → the key: the provider's FIRST account goes into OpenCode's own store under that name;
 *   3. ➕ → OpenCode · OpenRouter → «Research» → the key: a second one becomes a named login with its own sign-in file;
 *   4. ➕ → OpenCode · OpenAI → «Second» → 🌐 the browser method: the link is relayed; meanwhile another topic's browser sign-in («Third»)
 *      is refused with the busy line, which removes the login that ➕ just made — the same name is accepted again; the pasted callback address is deleted and replayed, the account signs in with email and plan;
 *   5. the `/accounts` text: every account a block, one blank line apart, ✓ where the topic runs; buttons of the removed kinds answer
 *      «out of date»;
 *   6. a move while the agent works waits for the turn's end (same session, model kept); the ✓ row opens that login's model page;
 *      a move back to the store login now; `/esc` drops a waiting move; a move that breaks off with an internal error — from
 *      `/accounts`, from a login's model page on `/limits`, and one that waited for the turn's end — is told as failed, with the reason;
 *   7. a waiting move whose turn ends in a usage limit with auto switch ON and another rung in the list: ONE move, onto the operator's
 *      pick, ONE notice, and the pick is the topic's own choice;
 *      picked instead while the bot still decides after the limit, «wait for reset» off, another login takes the work the same way;
 *   8. `/limits`: a named login's row → its model page → a pick moves the topic onto it (same session); a signed-out login's 🔑 row starts
 *      its sign-in (📟 device code); a tap from an older drawing of the board, and one of the old format, are refused; the ChatGPT
 *      usage entries of the named logins, one blank line apart — also of a login whose models cannot be read;
 *   9. ⚙️ Manage → rename; `/status` in the topic on the renamed ChatGPT login names it as `/accounts` does, with its windows in the
 *      words of its `/limits` entry; → remove: the confirmation counts the topics; a topic mid-turn, a topic waiting on the removed login's usage
 *      limit (it continues at once) and a topic with an armed retry of a temporary error move to the store login with their
 *      conversations; a sign-in of that login under way stops and leaves no `auth.json`; the topic with the retry keeps it, and it fires
 *      under the store login.
 *  10. a new login whose first sign-in is cancelled by /esc — while its browser sign-in waits, or at its method menu — is gone within two
 *      seconds and its name is taken again;
 *  11. ➕ More providers… (10 a page), ✍️ a typed provider id, «Name it «…»»; an environment-key account's 🗑 screen (⬅️ Back only);
 *      `/disconnect` of it answers in its name that it stays active through its environment variable;
 *  12. `/login` in a topic on «Team» (OpenCode's own login, told by the topic's model) and on «Research» (a named login), awake and asleep:
 *      that account's sign-in opens, never the default provider's; nothing is sent to the agent and a sleeping one is not woken;
 *  13. ⚙️ → a store login → 🗑 Remove (the same button as every account): the removal question, «Yes», the sign-in gone from OpenCode's own store and the account from /accounts;
 *  14. /esc at the method menu of a provider's first account (the store login a ➕ is adding) gives its name back;
 *  15. /esc at the method menu of an environment-key account's sign-in again is not «was not kept»: the account and its name stay;
 *  16. `/login` in a topic on OpenCode, while an API key is awaited there, opens the sign-in of the account the topic runs on:
 *      nothing is sent to the agent, the key step is cancelled and the next message is an ordinary prompt;
 *  17. Claude's `/login` in a Claude topic cancels an awaited API key too: after the sign-in the next message reaches Claude;
 *  18. one sign-in at a time in a topic: Claude's sign-in started by a button ends an awaited API key (the next message is a prompt), an
 *      API key asked while Claude's link is open goes to OpenCode, never to Claude, and an API key asked while OpenCode's own browser
 *      sign-in waits is saved as the key; each time the topic says the earlier one was cancelled;
 *  19. /esc takes the buttons off `/login`'s menu: before any tap, at the API-key step and while the browser sign-in waits;
 *  20. General picks an OpenCode account and model for all topics: a topic with nothing chosen goes there with its next message, a working
 *      one after its turn, one with its own choice stays, and General's Claude agent stays on Claude;
 *  21. an album and a message typed right after it, following General's change, the message while the new account's models are looked up:
 *      both reach the new account, in order;
 *  22. an account that offers no models any more, though the bot listed them a moment ago: a topic that follows General, a pick by hand
 *      and a move off a usage limit all stay where they are, in the same conversation; so does a topic on Claude, by hand and in a limit wait;
 *  23. that account is signed in again through the bot: the topics it could not take go there with their next message;
 *  24. a model picked by hand in a topic General's change had still to move — by a button and by name of `/model`, on `/limits`, and on
 *      a page drawn before the topic moved — is picked on the account the screen showed, and the topic stays there;
 *  25. /quit in a topic General's change had still to move: nothing of the old account is left;
 *  26. `/login` in a topic whose conversation has ended and that chose nothing itself: the sign-in of General's account opens.
 *
 * Nothing leaves the machine: every server is on loopback, every agent a fake, and the fake ChatGPT tokens are expired (the usage
 * poller never sends one). Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeOpenCodeServer, type FakeOpenCodePrompt } from './openCodeE2e/fakeOpenCodeServer';
import {
  buildFakeChatGptCredential,
  fakeModelsHeldFileName,
  fakeModelsHoldFileName,
  fakeNoModelsFileName,
  fakeOpenCodeAuthLoginLog,
  fakeSignInHoldFileName,
  fakeStoreAccountName,
  getFakeChatGptEmail,
  writeFakeOpenCodeLoginsCli,
  type FakeOpenCodeAuthLogin,
} from './openCodeE2e/fakeOpenCodeLogins';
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
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { assertOnceSaved, computeResetsAtIso, listSwitchNotices, openLimitsBoard, readPersistedState, restartCharnessWithState, startCharnessOnInstance, type InstanceLaunch, type PersistedState } from './e2e/fallbackFlowKit';
import { createFailingStateSave, stateSaveError } from './e2e/failingStateSaveKit';
import { getOpenCodeLoginKey, parseOpenCodeCredentials } from '../utils/openCodeUsage';
import { enDict } from '../i18n/en';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { schedulerMcpServerName } from '../scheduler/injection';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { fakeClaudeLogFileNames, fakeClaudeLoginUrl, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

/** A: the topic that runs on every account in turn; B: the second sign-in; C: a usage-limit wait; D: a temporary error's retry. */
const topicA = { threadId: 211, folder: 'accounts-a' };
const topicB = { threadId: 212, folder: 'accounts-b' };
const topicC = { threadId: 213, folder: 'accounts-c' };
const topicD = { threadId: 214, folder: 'accounts-d' };
/** E: a Claude topic, for Claude's own `/login`. */
const topicE = { threadId: 215, folder: 'accounts-e' };
/** F: `/login` on accounts of a provider that is not the default one. */
const topicF = { threadId: 216, folder: 'accounts-f' };

const fakeOpenCodeVersion = '1.17.11';
const gpt = 'gpt-5.5';
const gptMini = 'gpt-5.5-mini';
const routerModel = 'model-a';
const routerModelB = 'model-b';
const openCodeModels = [`openai/${gpt}`, `openai/${gptMini}`, `openrouter/${routerModel}`, `openrouter/${routerModelB}`] as const;
/** Fake keys (never real ones): OpenRouter's shape, so the bot takes them for keys. */
const teamKey = `sk-or-v1-${'1a2b3c4d'.repeat(8)}`;
const researchKey = `sk-or-v1-${'9f8e7d6c'.repeat(8)}`;

const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;
/** One send pacer interval and a margin: a line already on its way is in the topic after it. */
const pacerSettleMs = 5000;
const modelListAgeMs = 2500;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let general: TopicDriver;
let driverA: TopicDriver;
let driverB: TopicDriver;
let driverC: TopicDriver;
/** The folder id of the login named «Third»: a removed login's id is never given out again, so the one re-added after its refusal has another. */
let thirdId = 'third';
let driverD: TopicDriver;
let driverE: TopicDriver;
let driverF: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
/** Topic A's one OpenCode conversation: every move keeps it. */
let sessionA = '';
/** Topic D's conversation, which the removal of its login leaves with an armed retry. */
let sessionOfD = '';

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

async function restartWithState(edit: (state: PersistedState) => void, launch?: InstanceLaunch): Promise<void> {
  charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), edit, launch);
}

function getTopicKey(threadId: number): string {
  return `${group.id}:${threadId}`;
}

function readAgent(threadId: number): NonNullable<PersistedState['agents']>[string] | undefined {
  return readPersistedState(getLayout()).agents?.[getTopicKey(threadId)];
}

/** What a person chose in the topic. */
function readChoices(threadId: number): NonNullable<PersistedState['topicChoices']>[string] | undefined {
  return readPersistedState(getLayout()).topicChoices?.[getTopicKey(threadId)];
}

/** OpenCode's own sign-in store of the instance. */
function getStoreAuthFile(): string {
  return path.join(getLayout().instanceHome, '.local', 'share', 'opencode', 'auth.json');
}

function getLoginFolder(id: string): string {
  return path.join(getLayout().dataDir, 'opencode-profiles', id);
}

/** The folder id of the named login called `label` now, if any: a removed login's id is never given out again, so a re-added one has another. */
function findLoginIdByLabel(label: string): string | undefined {
  const root = path.join(getLayout().dataDir, 'opencode-profiles');
  return fs.readdirSync(root).find((id) => {
    const labelFile = path.join(getLoginFolder(id), 'label');
    return fs.existsSync(labelFile) && fs.readFileSync(labelFile, 'utf8') === label;
  });
}

function getLoginAuthFile(id: string): string {
  return path.join(getLoginFolder(id), 'opencode', 'auth.json');
}

function readJson(file: string): Record<string, { type?: string; key?: string }> {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listAuthLogins(): FakeOpenCodeAuthLogin[] {
  return readJsonLines<FakeOpenCodeAuthLogin>(path.join(getLayout().fakeLogDir, fakeOpenCodeAuthLoginLog));
}

function getSessionOf(folder: string): string {
  const folderPath = path.join(getLayout().workRoot, folder);
  const session = [...fakeOpenCode.sessions.values()].filter((candidate) => candidate.directory === folderPath).at(-1);
  assert.ok(session, `a fake OpenCode session for ${folderPath}`);
  return session.id;
}

/** The message `screen` with its CURRENT text and keyboard. */
function getCurrent(screen: FakeTelegramMessage): FakeTelegramMessage {
  const current = fakeTelegram.getMessage(screen.message_id);
  assert.ok(current && !current.isDeleted, 'the screen message is still there');
  return current;
}

/** The callback data of the button `label` on the screen's CURRENT drawing. */
function findButton(driver: TopicDriver, screen: FakeTelegramMessage, label: string): string {
  const labels = driver.getKeyboardLabels(getCurrent(screen)).flat();
  const index = labels.indexOf(label);
  assert.ok(index >= 0, `the button «${label}» is on the screen: ${labels.join(' | ')}`);
  return driver.getKeyboardData(getCurrent(screen)).flat()[index];
}

async function tapButton(driver: TopicDriver, screen: FakeTelegramMessage, label: string): Promise<string> {
  return driver.tapAndAwaitAnswer(screen, findButton(driver, screen, label));
}

async function openAccounts(driver: TopicDriver): Promise<FakeTelegramMessage> {
  return driver.openAccounts((message) => driver.getKeyboardData(message).flat().includes('acct_addmenu'));
}

/** ➕ → the service menu → `service` → the name prompt (a new message); resolves it. */
async function startAdd(driver: TopicDriver, service: string, providerName: string): Promise<FakeTelegramMessage> {
  const screen = await openAccounts(driver);
  await driver.tapAndAwaitAnswer(screen, 'acct_addmenu');
  await driver.waitForMessageText('the ➕ service menu', screen, (text) => text.startsWith('➕ Add an account — which service?'));
  await tapButton(driver, screen, service);
  return driver.waitForMessage('the name prompt', (message) => message.message_id > screen.message_id && message.text.startsWith(`➕ Name for the new ${providerName} account`));
}

/** The operator pastes a secret; resolves its message id once the bot deleted it. */
async function pasteSecret(threadId: number, text: string, description: string): Promise<number> {
  const messageId = fakeTelegram.pushOperatorMessage(threadId, text);
  await getCharness().waitFor(`${description} to be deleted from the topic`, replyTimeoutMs, () => fakeTelegram.getMessage(messageId)?.isDeleted === true);
  return messageId;
}

/** A labelled message from the operator that opens a turn; resolves once its prompt reached the fake (through whichever login). */
async function ask(threadId: number, label: string): Promise<void> {
  fakeTelegram.pushOperatorMessage(threadId, `${label} please carry on`);
  await getCharness().waitFor(`the prompt ${label} to reach OpenCode`, agentStartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(label)));
}

function getPromptOf(label: string): FakeOpenCodePrompt {
  const prompt = fakeOpenCode.prompts.find((candidate) => candidate.text.includes(label));
  assert.ok(prompt, `the prompt ${label}`);
  return prompt;
}

/** What the fake Claude read with `label` in it, if it did. */
function getClaudePrompt(label: string): FakeClaudePrompt | undefined {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).find((prompt) => prompt.text.includes(label));
}

/**
 * Every prompt sent in the topic of `folder`, its new conversations included, in order. What a step says about a topic's prompts is read
 * off these alone: the bot has work of its own in the other topics (a limit wait it finds at a start and carries on), at any moment.
 */
function listPromptsOf(folder: string): FakeOpenCodePrompt[] {
  const folderPath = path.join(getLayout().workRoot, folder);
  return fakeOpenCode.prompts.filter((prompt) => prompt.directory === folderPath);
}

/** In General's `/limits`: the account of row `row`, called `name` on its page, and `model` for all topics. */
async function pickForAllTopics(row: string, name: string, model: string): Promise<void> {
  const board = await openLimitsBoard(fakeTelegram, general, generalTopicThreadId);
  await general.tapAndAwaitAnswer(board.message, board.rowData(row));
  await general.waitForMessageText(`${name}'s model page for all topics`, board.message, (text) => text === `OpenCode · ${name} — pick the model for all topics:`);
  await tapButton(general, board.message, model);
  await assertOnceSaved(() => assert.ok(readPersistedState(getLayout()).topicDefaults?.openCode?.model?.endsWith(`/${model}`)));
}

/** A turn of topic `threadId` that keeps working: its prompt is in, the session is busy. */
async function startWorkingTurn(threadId: number, folder: string, label: string): Promise<string> {
  await ask(threadId, label);
  const sessionId = getSessionOf(folder);
  fakeOpenCode.emitSessionBusy(sessionId);
  return sessionId;
}

/** Wait until the topic's agent record says it runs on `account` (`undefined`: the store login). */
async function waitForLogin(threadId: number, account: string | undefined, description: string): Promise<void> {
  await getCharness().waitFor(description, agentStartTimeoutMs, () => readAgent(threadId)?.name === openCodeAdapterName && readAgent(threadId)?.openCodeProfileId === account);
}

/**
 * After a usage limit, wait until the bot has decided that the topic stays and waits for the reset: only then comes the notice, newer than
 * `afterMessageId` and in the words for an open request when the topic has one. The wait in `state.json` is no sign of it: it is armed from
 * the error on, while the bot still reads where the work could go on, and a pick made in that time is answered in other words
 * (`pickDuringLimitDecisionE2e.test.ts`).
 */
async function waitForLimitWaitNotice(driver: TopicDriver, afterMessageId: number, description: string): Promise<void> {
  const noticeStarts = [enDict['apiRetry.usageLimitResetNotice'], enDict['requests.limit.answerAfterResetNotice']].map((notice) => notice.split('{time}')[0]);
  await driver.waitForMessage(description, (message) => message.message_id > afterMessageId && noticeStarts.some((start) => message.text.startsWith(start)), agentStartTimeoutMs);
}

/**
 * A labelled prompt reaches the session through the login's server (`store`: OpenCode's own login, the shared server), and so does every
 * other prompt of that conversation sent since: one the bot adds by itself carries no label.
 */
async function assertPromptRoute(threadId: number, label: string, expected: { sessionId: string; login: string; model?: string }): Promise<void> {
  const promptsBefore = fakeOpenCode.prompts.length;
  await ask(threadId, label);
  const prompt = getPromptOf(label);
  assert.equal(prompt.sessionId, expected.sessionId, `${label}: the same conversation`);
  if (expected.model !== undefined) assert.equal(prompt.model, expected.model, `${label}: the model`);
  const laterPrompts = fakeOpenCode.prompts.slice(promptsBefore).filter(({ sessionId }) => sessionId === expected.sessionId);
  const logins = new Set(laterPrompts.map(({ login }) => login ?? fakeStoreAccountName));
  assert.deepEqual([...logins], [expected.login], `${label}: the login whose server the conversation's prompts came through`);
}

/** `/connect openrouter` down to the key prompt: the next plain message of the topic is now taken for the key. */
async function armKeyStep(driver: TopicDriver): Promise<void> {
  await driver.sendAndAwaitReply('/connect openrouter', '🔑 Send the API key for');
}

/** `/accounts` → ⚙️ Manage → Claude's main account: its screen, whose «🔑 Sign in again» stays tappable while other sign-ins wait. */
async function openMainClaudeAccount(driver: TopicDriver): Promise<FakeTelegramMessage> {
  const screen = await openAccounts(driver);
  await driver.tapAndAwaitAnswer(screen, 'acct_mgl');
  await driver.waitForMessageText('⚙️ Which account?', screen, (text) => text.startsWith(enDict['accounts.manageTitle']));
  await driver.tapAndAwaitAnswer(screen, 'acct_mg_default');
  await driver.waitForMessageText('the main Claude account\'s own screen', screen, (text) => text.startsWith('👤 Claude account «Main»'));
  return screen;
}

/** Claude's sign-in link, started by the button of {@link openMainClaudeAccount}'s screen. */
async function tapClaudeSignIn(driver: TopicDriver, screen: FakeTelegramMessage): Promise<FakeTelegramMessage> {
  const newestId = Math.max(...driver.listMessages().map((message) => message.message_id));
  await tapButton(driver, screen, '🔑 Sign in again');
  return driver.waitForMessage('Claude\'s sign-in link', (message) => message.message_id > newestId && message.text.includes(fakeClaudeLoginUrl));
}

/** The lines after `messageId` saying that the sign-in waiting in the topic was cancelled by a new one. */
function listReplacedLines(driver: TopicDriver, messageId: number): FakeTelegramMessage[] {
  return driver.listMessages().filter((message) => message.message_id > messageId && message.text === '✖ The sign-in that was waiting here was cancelled: a new one has started.');
}

/**
 * `/login`, then `/esc`, in a topic on an OpenRouter account: the key prompt names `account`, and the conversation is left alone.
 * OpenRouter has one way to sign in, so the key is asked for at once.
 */
async function assertLoginOpens(driver: TopicDriver, threadId: number, account: string): Promise<void> {
  const promptsBefore = fakeOpenCode.prompts.length;
  const sessionsBefore = [...fakeOpenCode.sessions.keys()];
  const commandId = fakeTelegram.pushOperatorMessage(threadId, '/login');
  const signIn = await driver.waitForMessage(`the sign-in /login opens for ${account}`, (message) => message.message_id > commandId && /^(🔐|🔑) /u.test(message.text));
  assert.ok(signIn.text.startsWith(`🔑 Send the API key for «${account}» (OpenRouter) as the next message`), `the sign-in of ${account}: ${signIn.text}`);
  await driver.sendAndAwaitReply('/esc', enDict['connect.cancelled']);
  assert.equal(fakeOpenCode.prompts.length, promptsBefore, '/login is not a prompt');
  assert.deepEqual([...fakeOpenCode.sessions.keys()], sessionsBefore, 'no new conversation');
}

/** `/model` in an OpenCode topic: its page, a new message. */
async function openModelPage(driver: TopicDriver, threadId: number): Promise<FakeTelegramMessage> {
  const commandId = fakeTelegram.pushOperatorMessage(threadId, '/model');
  return driver.waitForMessage('the /model page', (message) => message.message_id > commandId && driver.getKeyboardData(message).flat().includes('mdsameoc'));
}

/** `/model`, opened at the models of OpenRouter. */
async function openRouterModelPage(driver: TopicDriver, threadId: number): Promise<FakeTelegramMessage> {
  const page = await openModelPage(driver, threadId);
  const listLabels = (): string[] => driver.getKeyboardLabels(getCurrent(page)).flat();
  // An account with one provider opens at its models.
  if (!listLabels().includes(routerModel)) await tapButton(driver, page, '📦 openrouter (2)');
  await getCharness().waitFor('the models of OpenRouter', replyTimeoutMs, () => listLabels().includes(routerModel));
  return page;
}

/** «As in General» of `/model`: the topic follows General again. */
async function takeGeneralsOpenCode(driver: TopicDriver, threadId: number): Promise<void> {
  await driver.tapAndAwaitAnswer(await openModelPage(driver, threadId), 'mdsameoc');
  await assertOnceSaved(() => assert.equal(readChoices(threadId)?.openCode, undefined));
}

/** The topic's agent answers and its turn ends. */
function endTurn(sessionId: string, label: string): void {
  fakeOpenCode.emitSessionBusy(sessionId);
  fakeOpenCode.emitAssistantText(sessionId, `msg_${label}`, `Answer to ${label}.`);
  fakeOpenCode.emitSessionIdle(sessionId);
}

/**
 * {@link endTurn} of an agent that answered the request first, as a real one does: nothing is left to remind it of. A reminder is a
 * message too: it would make the move a topic still owes, ahead of what the step does in it.
 */
async function answerAndEndTurn(sessionId: string, label: string): Promise<void> {
  const requestId = /\[Request (req_[A-Za-z0-9_-]+)/.exec(fakeOpenCode.prompts.find((prompt) => prompt.text.includes(label))?.text ?? '')?.[1];
  assert.ok(requestId, `${label}: the prompt carries a request`);
  const result = await fakeOpenCode.callMcpTool(sessionId, schedulerMcpServerName, 'answer_request', { requestId, kind: 'final', body: `Done: ${label}.` });
  assert.ok(!result.startsWith('error: '), `${label}: ${result}`);
  endTurn(sessionId, label);
}

describe('OpenCode accounts end to end: built charness, fake Bot API, fake OpenCode server and CLI', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-ocaccounts-', [topicA.folder, topicB.folder, topicC.folder, topicD.folder, topicE.folder, topicF.folder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    driverA = new TopicDriver(fakeTelegram, getCharness, topicA.threadId, replyTimeoutMs);
    driverB = new TopicDriver(fakeTelegram, getCharness, topicB.threadId, replyTimeoutMs);
    driverC = new TopicDriver(fakeTelegram, getCharness, topicC.threadId, replyTimeoutMs);
    driverD = new TopicDriver(fakeTelegram, getCharness, topicD.threadId, replyTimeoutMs);
    driverE = new TopicDriver(fakeTelegram, getCharness, topicE.threadId, replyTimeoutMs);
    driverF = new TopicDriver(fakeTelegram, getCharness, topicF.threadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();

    // OpenCode's own store holds one ChatGPT sign-in, as `/connect` or `opencode auth login` by hand would have left it.
    fs.mkdirSync(path.dirname(getStoreAuthFile()), { recursive: true });
    fs.writeFileSync(getStoreAuthFile(), JSON.stringify({ openai: buildFakeChatGptCredential('store') }), { mode: 0o600 });
    fakeOpenCode = new FakeOpenCodeServer({ version: fakeOpenCodeVersion, models: openCodeModels, defaultModel: `openai/${gpt}`, store: { authFile: getStoreAuthFile() } });
    const openCodeUrl = await fakeOpenCode.start(await getFreePort());
    writeFakeOpenCodeLoginsCli(layout, { version: fakeOpenCodeVersion, upstream: openCodeUrl, models: openCodeModels });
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
      ...getTelegramFlowTestTimingsEnv({}),
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    await fakeOpenCode?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
    assert.deepEqual(fakeOpenCode.unhandled, [], 'the bot asked the fake OpenCode for nothing it does not model');
  });

  it('boots against the fake OpenCode (adopted), binds four topics; topic A runs on the store login; /accounts lists it in the OpenCode section', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await general.sendAndAwaitReply('/timezone UTC', 'Timezone: UTC');
    await general.sendAndAwaitReply('/limits switch on', 'Auto switch to a fallback model: ON for ALL topics');
    for (const [driver, topic] of [[driverA, topicA], [driverB, topicB], [driverC, topicC], [driverD, topicD]] as const) {
      await driver.sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
      await driver.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    }
    await driverA.sendAndAwaitReply('/opencode', 'ready in');
    sessionA = getSessionOf(topicA.folder);

    const screen = await openAccounts(driverA);
    assert.match(screen.text, new RegExp(`^👤 This topic runs on: OpenCode «openai» · openai/${gpt.replace('.', '\\.')}\\n\\nClaude Code\\n\\n`));
    assert.ok(screen.text.includes(`\n\nOpenCode\n\n✓ openai — OpenAI · ChatGPT plus, ${getFakeChatGptEmail('store')} · topics: 1\n\n`), screen.text);
    assert.ok(screen.text.endsWith(`\n\n${enDict['account.usageHint']}\n${enDict['accounts.tapHint']}\n${enDict['account.autoSwitchHint']}\n\nChoose active account:`), 'the three hints, then «Choose active account:» on its own after an empty line, right above the account buttons');
    assert.deepEqual(driverA.getKeyboardLabels(screen).at(-1), ['⚙️ Manage', '➕ Add']);
  });

  it('➕ → OpenCode · OpenRouter → «Team» → the key: the provider\'s first account goes into OpenCode\'s own store under that name; the key message is deleted', async () => {
    const prompt = await startAdd(driverA, 'OpenCode · OpenRouter', 'OpenRouter');
    assert.ok(driverA.getKeyboardLabels(prompt).flat().includes('Name it «openrouter»'), 'a one-tap name while the provider id is free');
    fakeTelegram.pushOperatorMessage(topicA.threadId, 'Team');
    await driverA.waitForMessage('the key prompt of the store login', (message) => message.message_id > prompt.message_id && message.text.startsWith('🔑 Send the API key for «Team» (OpenRouter) as the next message'));
    await pasteSecret(topicA.threadId, teamKey, 'the Team key');
    await driverA.waitForMessage('the store connect confirmation', (message) => message.message_id > prompt.message_id && message.text.startsWith('✅ OpenCode account «Team» signed in: OpenRouter · API key.'));

    assert.deepEqual(readJson(getStoreAuthFile()).openrouter, { type: 'api', key: teamKey }, 'the store holds the key (PUT /auth/openrouter)');
    assert.equal(readPersistedState(getLayout()).openCodeDefaultLabels && (readPersistedState(getLayout()).openCodeDefaultLabels as Record<string, string>).openrouter, 'Team', 'the bot keeps the name');
    assert.ok(!fs.existsSync(path.join(getLayout().dataDir, 'opencode-profiles')) || fs.readdirSync(path.join(getLayout().dataDir, 'opencode-profiles')).length === 0, 'no named login was made');
  });

  it('➕ → OpenCode · OpenRouter → «Research» → the key: a second account of the provider is a named login with its own sign-in file; the store is untouched', async () => {
    const storeBefore = fs.readFileSync(getStoreAuthFile(), 'utf8');
    const prompt = await startAdd(driverA, 'OpenCode · OpenRouter', 'OpenRouter');
    fakeTelegram.pushOperatorMessage(topicA.threadId, 'Research');
    await driverA.waitForMessage('the key prompt of the named login', (message) => message.message_id > prompt.message_id && message.text.startsWith('🔑 Send the API key for «Research» (OpenRouter) as the next message'));
    await pasteSecret(topicA.threadId, researchKey, 'the Research key');
    await driverA.waitForMessage('the named login confirmation', (message) => message.message_id > prompt.message_id && message.text.startsWith('✅ OpenCode account «Research» signed in: OpenRouter · API key.'));

    assert.deepEqual(readJson(getLoginAuthFile('research')).openrouter, { type: 'api', key: researchKey });
    assert.equal(fs.readFileSync(path.join(getLoginFolder('research'), 'provider'), 'utf8'), 'openrouter');
    assert.equal(fs.readFileSync(getStoreAuthFile(), 'utf8'), storeBefore, 'OpenCode\'s own store is untouched');
    assert.ok(!driverA.listMessages().some((message) => message.text.includes(researchKey) || message.text.includes(teamKey)), 'no key is ever echoed');
  });

  it('➕ → OpenCode · OpenAI → «Second» → 🌐 browser: the link is relayed; another topic\'s browser sign-in is refused meanwhile; the pasted callback is deleted and replayed, and the account signs in with its email and plan', async () => {
    const storeBefore = fs.readFileSync(getStoreAuthFile(), 'utf8');
    const prompt = await startAdd(driverA, 'OpenCode · OpenAI', 'OpenAI');
    fakeTelegram.pushOperatorMessage(topicA.threadId, 'Second');
    const menu = await driverA.waitForMessage('the method menu', (message) => message.message_id > prompt.message_id && message.text.startsWith('🔐 «Second» (OpenAI) — how to sign in?'));
    assert.deepEqual(driverA.getKeyboardLabels(menu), [['🌐 ChatGPT in the browser'], ['📟 ChatGPT with a device code'], ['🔑 API key']]);
    assert.ok(menu.text.includes('\n🌐 ChatGPT in the browser: ') && menu.text.includes('\n📟 ChatGPT with a device code: '), 'one line per method');
    await tapButton(driverA, menu, '🌐 ChatGPT in the browser');
    const link = await driverA.waitForMessage('the sign-in link', (message) => message.message_id > menu.message_id && message.text.startsWith('🔓 To sign in «Second» (OpenAI): open https://auth.example.test/oauth/authorize?'));
    await driverA.waitForMessage('the loopback hint', (message) => message.message_id > menu.message_id && message.text.startsWith('🔑 Your browser then opens a localhost page'));
    const authorize = new URL(/https:\/\/\S+/.exec(link.text)?.[0] ?? '');
    const redirect = new URL(authorize.searchParams.get('redirect_uri') ?? '');
    const state = authorize.searchParams.get('state') ?? '';
    assert.ok(redirect.hostname === 'localhost' && state !== '', 'a loopback redirect and a state');

    // Another topic: a browser sign-in of the same provider cannot listen while this one waits — refused before any CLI runs.
    const loginsBefore = listAuthLogins().length;
    const promptB = await startAdd(driverB, 'OpenCode · OpenAI', 'OpenAI');
    fakeTelegram.pushOperatorMessage(topicB.threadId, 'Third');
    const menuB = await driverB.waitForMessage('the method menu in topic B', (message) => message.message_id > promptB.message_id && message.text.startsWith('🔐 «Third» (OpenAI) — how to sign in?'));
    await tapButton(driverB, menuB, '🌐 ChatGPT in the browser');
    const busy = await driverB.waitForMessage('the busy line', (message) => message.message_id > menuB.message_id && message.text.startsWith('⏳ Another OpenAI sign-in in the browser is waiting ('));
    assert.doesNotMatch(busy.text, /#\d/, 'the other topic is named, or «another topic» — never by its thread id');
    assert.equal(listAuthLogins().length, loginsBefore, 'no second `opencode auth login` was started');
    // The refused first sign-in of a login this ➕ just made ends it: «Third» is gone at once, and the same name is taken again (final
    // review 2, Critical 1). Its new menu is left untapped: «Third» stays, signed out, for the steps that sign it in later.
    await getCharness().waitFor('the refused new login to be removed', replyTimeoutMs, () => !fs.existsSync(path.join(getLoginFolder('third'), 'label')));
    assert.ok(!(await openAccounts(driverB)).text.includes('• Third — '), '«Third» is gone from /accounts');
    const retryB = await startAdd(driverB, 'OpenCode · OpenAI', 'OpenAI');
    fakeTelegram.pushOperatorMessage(topicB.threadId, 'Third');
    await driverB.waitForMessage('the same name accepted', (message) => message.message_id > retryB.message_id && message.text.startsWith('🔐 «Third» (OpenAI) — how to sign in?'));
    assert.ok(!driverB.listMessages().some((message) => message.message_id > retryB.message_id && message.text.includes('already has that name')), 'not refused as taken');
    thirdId = findLoginIdByLabel('Third') ?? '';
    assert.ok(thirdId !== '' && thirdId !== 'third', `«Third» is a new login of its own: ${thirdId}`);

    // Back in A: the address the browser could not open, pasted — deleted, replayed to the CLI's own callback.
    const callback = `http://localhost:${redirect.port}/auth/callback?code=fake-authorization-code-1234&state=${state}`;
    await pasteSecret(topicA.threadId, callback, 'the pasted callback address');
    await driverA.waitForMessage('the relayed line', (message) => message.message_id > link.message_id && message.text === enDict['agent.login_code_relayed'].replace('{agent}', 'OpenCode'));
    await driverA.waitForMessage('the sign-in confirmation with email and plan', (message) => message.message_id > link.message_id && message.text.startsWith(`✅ OpenCode account «Second» signed in: OpenAI · ChatGPT plus, ${getFakeChatGptEmail('second')}.`));
    assert.equal(readJson(getLoginAuthFile('second')).openai?.type, 'oauth', 'the login is in the named folder');
    assert.equal(fs.readFileSync(getStoreAuthFile(), 'utf8'), storeBefore, 'OpenCode\'s own store is untouched');
    assert.deepEqual(listAuthLogins().filter((login) => login.account === 'second').map(({ provider, method }) => ({ provider, method })), [{ provider: 'openai', method: 'ChatGPT Pro/Plus (browser)' }]);
  });

  it('/accounts: every account a block one blank line apart, ✓ on the store login the topic runs on, a signed-out login as 🔑; old buttons of removed kinds answer «out of date» and act on nothing', async () => {
    const screen = await openAccounts(driverA);
    const openCodeSection = screen.text.slice(screen.text.indexOf('\n\nOpenCode\n\n') + 2, screen.text.indexOf(`\n\n${enDict['account.usageHint']}`));
    assert.equal(openCodeSection, [
      'OpenCode',
      `✓ openai — OpenAI · ChatGPT plus, ${getFakeChatGptEmail('store')} · topics: 1`,
      `• Second — OpenAI · ChatGPT plus, ${getFakeChatGptEmail('second')}`,
      `• Third — OpenAI · 🔑 ${enDict['account.row.loggedOut']}`,
      '• Team — OpenRouter · API key',
      '• Research — OpenRouter · API key',
    ].join('\n\n'));
    const openCodeRows = driverA.getKeyboardLabels(screen).flat().filter((label) => label.includes('OpenCode · '));
    assert.deepEqual(openCodeRows, ['✓ OpenCode · openai', 'OpenCode · Second · openai', '🔑 OpenCode · Third · openai', 'OpenCode · Team · openrouter', 'OpenCode · Research · openrouter']);

    const agentBefore = JSON.stringify(readAgent(topicA.threadId));
    for (const retired of ['acct_ocuse_0', 'acct_addchatgpt', 'acct_chatgpt_use_second']) {
      assert.equal(await driverA.tapAndAwaitAnswer(screen, retired), enDict['accounts.stale'], `${retired} answers «out of date»`);
    }
    assert.equal(JSON.stringify(readAgent(topicA.threadId)), agentBefore, 'nothing moved');
  });

  it('a move while the agent works waits for the turn\'s end, then the SAME conversation runs on the login, model kept; the ✓ row opens that login\'s model page', async () => {
    await startWorkingTurn(topicA.threadId, topicA.folder, 'MOVE-1');
    const screen = await openAccounts(driverA);
    assert.equal(await tapButton(driverA, screen, 'OpenCode · Second · openai'), 'Switches to «Second» when the current turn ends.');
    // Load-bearing: the move waits — the agent record does not change while the turn runs.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(readAgent(topicA.threadId)?.openCodeProfileId, undefined, 'still on the store login while the turn runs');
    endTurn(sessionA, 'MOVE-1');
    await waitForLogin(topicA.threadId, 'second', 'the waiting move to land at the turn\'s end');
    await assertPromptRoute(topicA.threadId, 'MOVE-2', { sessionId: sessionA, login: 'second', model: `openai/${gpt}` });
    endTurn(sessionA, 'MOVE-2');

    const again = await openAccounts(driverA);
    assert.ok(again.text.startsWith('👤 This topic runs on: OpenCode «Second» · '), again.text.split('\n')[0]);
    await tapButton(driverA, again, '✓ OpenCode · Second · openai');
    await driverA.waitForMessageText('Second\'s model page', again, (text) => text === 'OpenCode · openai — pick the model for this topic:');
    await tapButton(driverA, again, gptMini);
    await assertPromptRoute(topicA.threadId, 'MOVE-3', { sessionId: sessionA, login: 'second', model: `openai/${gptMini}` });
    endTurn(sessionA, 'MOVE-3');
  });

  it('an idle topic moves to the store login at once, same conversation and model; /esc drops a move that waits for the turn\'s end', async () => {
    const screen = await openAccounts(driverA);
    const moved = await tapButton(driverA, screen, 'OpenCode · openai');
    assert.equal(moved, enDict['accounts.openCodeProfilePicked'].replace('{name}', 'openai'), 'the move names the store login as every screen does (final review W1)');
    await waitForLogin(topicA.threadId, undefined, 'the move onto the store login');
    await assertPromptRoute(topicA.threadId, 'BACK-1', { sessionId: sessionA, login: 'store', model: `openai/${gptMini}` });
    endTurn(sessionA, 'BACK-1');

    await startWorkingTurn(topicA.threadId, topicA.folder, 'ESC-1');
    const picker = await openAccounts(driverA);
    assert.equal(await tapButton(driverA, picker, 'OpenCode · Second · openai'), 'Switches to «Second» when the current turn ends.');
    fakeTelegram.pushOperatorMessage(topicA.threadId, '/esc');
    await driverA.waitForMessage('the line that the waiting move is cancelled', (message) => message.text === enDict['accounts.openCodeMoveCancelled'].replace('{name}', 'Second'));
    // The abort ends the turn: a move still waiting would land within its one-second poll.
    await getCharness().waitFor('the abort of the turn', replyTimeoutMs, () => fakeOpenCode.listRequests('POST', `/session/${sessionA}/abort`).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(readAgent(topicA.threadId)?.openCodeProfileId, undefined, 'the dropped move never lands');
    await assertPromptRoute(topicA.threadId, 'ESC-2', { sessionId: sessionA, login: 'store' });
    endTurn(sessionA, 'ESC-2');
  });

  it('a move onto another login that breaks off with an internal error is told as failed, with the reason: picked in /accounts, on a login\'s model page on /limits, and put off to the turn\'s end', async () => {
    const recordSave = createFailingStateSave(getLayout(), 'setAgent');
    await restartWithState(() => undefined, recordSave.launch);
    const getFailedLine = (target: string): string => enDict['backendSwitch.failed'].replace('{to}', target).replace('{error}', stateSaveError);

    const screen = await openAccounts(driverA);
    recordSave.failNext();
    assert.equal(await tapButton(driverA, screen, 'OpenCode · Second · openai'), getFailedLine('OpenCode «Second»'));
    await assertPromptRoute(topicA.threadId, 'BROKEN-1', { sessionId: sessionA, login: 'store', model: `openai/${gptMini}` });
    endTurn(sessionA, 'BROKEN-1');

    const board = await openLimitsBoard(fakeTelegram, driverA, topicA.threadId);
    await driverA.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · Research'));
    await driverA.waitForMessageText('Research\'s model page', board.message, (text) => text === 'OpenCode · openrouter — pick the model for this topic:');
    recordSave.failNext();
    assert.equal(await tapButton(driverA, board.message, routerModel), getFailedLine(`OpenCode «Research» openrouter/${routerModel}`));

    // The failed pick named a model of another provider: the topic keeps its own.
    await startWorkingTurn(topicA.threadId, topicA.folder, 'BROKEN-2');
    assert.equal(getPromptOf('BROKEN-2').model, `openai/${gptMini}`);
    const picker = await openAccounts(driverA);
    assert.equal(await tapButton(driverA, picker, 'OpenCode · Second · openai'), 'Switches to «Second» when the current turn ends.');
    recordSave.failNext();
    endTurn(sessionA, 'BROKEN-2');
    const waitedLine = getFailedLine(`OpenCode «Second» openai/${gptMini}`);
    await driverA.waitForMessage('the waiting move to be told as failed', (message) => message.text === waitedLine);
    await assertPromptRoute(topicA.threadId, 'BROKEN-3', { sessionId: sessionA, login: 'store', model: `openai/${gptMini}` });
    endTurn(sessionA, 'BROKEN-3');
    assert.equal(driverA.listMessages().filter((message) => message.text === waitedLine).length, 1, 'told once');
  });

  it('a waiting move whose turn ends in a usage limit, auto switch ON and another rung in the list: ONE move, onto the operator\'s pick, and ONE notice', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openrouter', modelId: routerModel, account: 'research' }];
    });
    await startWorkingTurn(topicA.threadId, topicA.folder, 'LIMIT-1');
    const noticesBefore = listSwitchNotices(driverA).length;
    const promptsBefore = listPromptsOf(topicA.folder).length;
    const screen = await openAccounts(driverA);
    assert.equal(await tapButton(driverA, screen, 'OpenCode · Second · openai'), 'Switches to «Second» when the current turn ends.');
    const cancelLine = enDict['accounts.openCodeMoveCancelled'].replace('{name}', 'Second');
    const cancelLinesBefore = driverA.listMessages().filter((message) => message.text === cancelLine).length;
    fakeOpenCode.emitUsageLimit(sessionA, computeResetsAtIso(2));
    fakeOpenCode.emitSessionIdle(sessionA);

    await waitForLogin(topicA.threadId, 'second', 'the limit move onto the operator\'s pick');
    await getCharness().waitFor('the continue prompt through Second', agentStartTimeoutMs, () => listPromptsOf(topicA.folder).slice(promptsBefore).some((prompt) => prompt.login === 'second'));
    await new Promise((resolve) => setTimeout(resolve, pacerSettleMs));
    assert.equal(listSwitchNotices(driverA).length, noticesBefore + 1, 'one notice');
    assert.ok(listSwitchNotices(driverA).at(-1)?.text.includes('Second'), listSwitchNotices(driverA).at(-1)?.text);
    assert.ok(!listPromptsOf(topicA.folder).slice(promptsBefore).some((prompt) => prompt.login === 'research'), 'never onto the list\'s rung');
    assert.equal(readAgent(topicA.threadId)?.openCodeProfileId, 'second', 'one move: it stays on the pick');
    assert.equal(driverA.listMessages().filter((message) => message.text === cancelLine).length, cancelLinesBefore, 'the pick is not called off');
    endTurn(sessionA, 'LIMIT-1');
    await assertOnceSaved(() => assert.deepEqual(readChoices(topicA.threadId)?.openCode, { account: 'second', model: `openai/${gptMini}` }, 'the pick is the topic\'s own choice: General no longer moves it'));
  });

  it('another login picked while the bot decides after a usage limit, «wait for reset» off: the same conversation goes on there once, not on the list\'s login (TGC-143)', async () => {
    await restartWithState((persisted) => {
      delete persisted.openCodeModelLimits;
      persisted.autoContinueOnLimitEnabled = false;
    });
    await startWorkingTurn(topicA.threadId, topicA.folder, 'LIMIT-2');
    const screen = await openAccounts(driverA);
    // The screen has just read the model lists, and a decision reads them again only once they are older than two seconds.
    await new Promise((resolve) => setTimeout(resolve, modelListAgeMs));
    const researchFolder = path.dirname(getLoginAuthFile('research'));
    const holdFile = path.join(researchFolder, fakeModelsHoldFileName);
    const heldFile = path.join(researchFolder, fakeModelsHeldFileName);
    fs.rmSync(heldFile, { force: true });
    const noticesBefore = listSwitchNotices(driverA).length;
    const promptsBefore = listPromptsOf(topicA.folder).length;
    fs.writeFileSync(holdFile, '');
    try {
      fakeOpenCode.emitUsageLimit(sessionA, computeResetsAtIso(2));
      fakeOpenCode.emitSessionIdle(sessionA);
      await getCharness().waitFor('the bot to be deciding', replyTimeoutMs, () => fs.existsSync(heldFile));
      await tapButton(driverA, screen, 'OpenCode · openai');
    } finally {
      fs.rmSync(holdFile, { force: true });
      fs.rmSync(heldFile, { force: true });
    }
    await getCharness().waitFor('the conversation to go on', agentStartTimeoutMs, () => listPromptsOf(topicA.folder).length > promptsBefore);
    await new Promise((resolve) => setTimeout(resolve, pacerSettleMs));
    assert.deepEqual(
      listPromptsOf(topicA.folder).slice(promptsBefore).map(({ sessionId, model, login }) => ({ sessionId, model, login })),
      [{ sessionId: sessionA, model: `openai/${gptMini}`, login: null }],
      'told to go on once, through the store login',
    );
    assert.equal(readAgent(topicA.threadId)?.openCodeProfileId, undefined);
    const notices = listSwitchNotices(driverA).slice(noticesBefore).map((message) => message.text);
    assert.equal(notices.length, 1, notices.join(' | '));
    assert.ok(notices[0].startsWith(`🔁 Account «Second» hit its usage limit — this topic continues on OpenCode openai/${gptMini}. The limit resets `), notices[0]);
    endTurn(sessionA, 'LIMIT-2');

    // Back on Second for the steps below.
    await restartWithState((persisted) => {
      delete persisted.openCodeModelLimits;
      delete persisted.autoContinueOnLimitEnabled;
    });
    await tapButton(driverA, await openAccounts(driverA), 'OpenCode · Second · openai');
    await waitForLogin(topicA.threadId, 'second', 'the move back onto Second');
  });

  it('/limits: a named login\'s row → its model page → a pick moves the topic onto it (same session); a signed-out login\'s 🔑 row starts its sign-in (📟 device code); a tap from an older drawing is refused', async () => {
    const board = await openLimitsBoard(fakeTelegram, driverA, topicA.threadId);
    const rows = driverA.getKeyboardLabels(board.message).flat().filter((label) => label.includes('OpenCode · '));
    assert.deepEqual(rows, ['OpenCode · openai', '✓ OpenCode · Second · openai', '🔑 OpenCode · Third · openai', 'OpenCode · Team · openrouter', 'OpenCode · Research · openrouter']);
    const olderStoreRow = board.rowData('OpenCode · openai');

    await driverA.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · Research'));
    await driverA.waitForMessageText('Research\'s model page', board.message, (text) => text === 'OpenCode · openrouter — pick the model for this topic:');
    await tapButton(driverA, board.message, routerModel);
    await waitForLogin(topicA.threadId, 'research', 'the move onto Research');
    await assertPromptRoute(topicA.threadId, 'BOARD-1', { sessionId: sessionA, login: 'research', model: `openrouter/${routerModel}` });
    endTurn(sessionA, 'BOARD-1');

    // The board is drawn again after the pick: a button of its older drawing is refused, never acted on.
    await getCharness().waitFor('the board drawn again', replyTimeoutMs, () => driverA.getKeyboardData(getCurrent(board.message)).flat().some((data) => data.startsWith('lim_')) && !driverA.getKeyboardData(getCurrent(board.message)).flat().includes(olderStoreRow));
    const drawingBeforeStaleTap = JSON.stringify(driverA.getKeyboardData(getCurrent(board.message)));
    assert.equal(await driverA.tapAndAwaitAnswer(board.message, olderStoreRow), enDict['accounts.stale']);
    assert.equal(readAgent(topicA.threadId)?.openCodeProfileId, 'research', 'the older tap moved nothing');
    // The refusal draws the board anew (new revision): its buttons are read once that drawing is there.
    await getCharness().waitFor('the board drawn anew after the refusal', replyTimeoutMs, () => JSON.stringify(driverA.getKeyboardData(getCurrent(board.message))) !== drawingBeforeStaleTap);

    // Third's models cannot be read once it signs in: its row then goes, its usage entry stays (the next step).
    fs.mkdirSync(path.dirname(getLoginAuthFile(thirdId)), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(getLoginAuthFile(thirdId)), fakeNoModelsFileName), '');
    const signInAnswer = await tapButton(driverA, board.message, '🔑 OpenCode · Third · openai');
    assert.equal(signInAnswer, '', 'the 🔑 row is answered without a toast: the sign-in is the answer');
    const menu = await driverA.waitForMessage('Third\'s method menu', (message) => message.message_id > board.message.message_id && message.text.startsWith('🔐 «Third» (OpenAI) — how to sign in?'))
      .catch((error: Error) => { throw new Error(`${error.message.split('\n')[0]}; the topic's last lines: ${JSON.stringify(driverA.listMessages().slice(-4).map((message) => message.text.slice(0, 100)))}`); });
    await tapButton(driverA, menu, '📟 ChatGPT with a device code');
    await driverA.waitForMessage('the device code', (message) => message.message_id > menu.message_id && message.text.startsWith('🔓 To sign in «Third» (OpenAI): open https://auth.example.test/codex/device and enter the code TEST-1234.'));
    await driverA.waitForMessage('Third signed in', (message) => message.message_id > menu.message_id && message.text.startsWith(`✅ OpenCode account «Third» signed in: OpenAI · ChatGPT plus, ${getFakeChatGptEmail(thirdId)}.`));
    assert.equal(readJson(getLoginAuthFile(thirdId)).openai?.type, 'oauth');
  });

  it('/limits: the named logins\' ChatGPT usage entries, each one blank line from the others; a login whose models cannot be read keeps its entry, not its row (after the main builder\'s S6 fix)', async () => {
    const inHours = (hours: number): string => new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString();
    const loginKeyOf = (id: string): string => {
      const credential = parseOpenCodeCredentials(JSON.parse(fs.readFileSync(getLoginAuthFile(id), 'utf8')))?.openai;
      assert.ok(credential, `${id} is signed in`);
      return getOpenCodeLoginKey(credential);
    };
    const usage = (session: number, week: number) => ({
      fetchedAt: new Date().toISOString(),
      source: 'api',
      buckets: [{ kind: 'session', percent: session, resetsAt: inHours(1), scopeModel: null }, { kind: 'weekly_all', percent: week, resetsAt: inHours(6 * 24), scopeModel: null }],
    });
    // Read before the restart: an edit that threw would leave the bot stopped for every later step.
    const accountUsage = {
      second: { authKind: 'subscription', loginKey: loginKeyOf('second'), usage: usage(91, 58) },
      [thirdId]: { authKind: 'subscription', loginKey: loginKeyOf(thirdId), usage: usage(33, 12) },
    };
    await restartWithState((persisted) => {
      persisted.openCodeAccountUsage = accountUsage;
    });
    const board = await openLimitsBoard(fakeTelegram, driverA, topicA.threadId);
    assert.match(board.message.text, /\n\nSecond \(ChatGPT plus\) — ⏱ 5h 91% 🔄 in 1h · week 58% 🔄 in 6d[^\n]*\n\n/, 'Second\'s windows, one blank line from the other entries');
    assert.ok(!driverA.getKeyboardLabels(board.message).flat().some((label) => label.includes('Third')), 'a login with no models has no row');
    assert.match(board.message.text, /\n\nThird \(ChatGPT plus\) — ⏱ 5h 33% 🔄 in 1h · week 12% 🔄 in 6d[^\n]*\n\n/, 'but keeps its usage entry (D23) — the main builder\'s fix of the S6 review\'s Warning 2');
  });

  it('/limits: a row button of the format before the revision (`lim_o_<i>`) answers «out of date» and acts on nothing (after the main builder\'s S6 fix)', async () => {
    const board = await openLimitsBoard(fakeTelegram, driverA, topicA.threadId);
    const agentBefore = JSON.stringify(readAgent(topicA.threadId));
    assert.equal(await driverA.tapAndAwaitAnswer(board.message, 'lim_o_0'), enDict['accounts.stale'], 'the S6 review\'s Warning 1');
    assert.equal(JSON.stringify(readAgent(topicA.threadId)), agentBefore);
  });

  it('⚙️ Manage → an OpenCode account\'s own screen → ✏️ Rename: the name changes on its screen and in its folder', async () => {
    const screen = await openAccounts(driverA);
    // Topic A goes back onto Second for the removal below (from Research, another provider: its model page, then a pick).
    if (readAgent(topicA.threadId)?.openCodeProfileId !== 'second') {
      await tapButton(driverA, screen, 'OpenCode · Second · openai');
      await driverA.waitForMessageText('Second\'s model page', screen, (text) => text.endsWith('pick the model for this topic:'));
      await tapButton(driverA, screen, gpt);
      await waitForLogin(topicA.threadId, 'second', 'topic A back on Second');
    }

    const manage = await openAccounts(driverA);
    await driverA.tapAndAwaitAnswer(manage, 'acct_mgl');
    await driverA.waitForMessageText('⚙️ Which account?', manage, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tapButton(driverA, manage, 'OpenCode · Second · openai');
    await driverA.waitForMessageText('Second\'s own screen', manage, (text) => text.startsWith('🔌 OpenCode account «Second»'));
    assert.deepEqual(driverA.getKeyboardLabels(getCurrent(manage)), [['🔑 Sign in again'], ['✏️ Rename'], ['🗑 Remove'], ['⬅️ Back']]);
    await tapButton(driverA, manage, '✏️ Rename');
    await driverA.waitForMessage('the rename prompt', (message) => message.message_id > manage.message_id && message.text.startsWith('✏️ New name for «Second»'));
    fakeTelegram.pushOperatorMessage(topicA.threadId, 'Second Plus');
    await getCharness().waitFor('the new name in the login\'s folder', replyTimeoutMs, () => fs.readFileSync(path.join(getLoginFolder('second'), 'label'), 'utf8') === 'Second Plus');
    const after = await openAccounts(driverA);
    assert.ok(after.text.includes(`\n\n✓ Second Plus — OpenAI · ChatGPT plus, ${getFakeChatGptEmail('second')} · topics: 1\n`), after.text);
    assert.equal(readAgent(topicA.threadId)?.openCodeProfileId, 'second', 'the topic keeps the account');
  });

  it('/status names the named ChatGPT login the topic runs on as /accounts does, with its windows in the words of its /limits entry', async () => {
    const status = await driverA.sendAndAwaitReply('/status', 'Account:');
    const accountBlock = status.text.split('\n\n').find((block) => block.startsWith('👤 Account: '));
    assert.ok(accountBlock, status.text);
    const [accountLine, usageLine, ...rest] = accountBlock.split('\n');
    assert.equal(accountLine, `👤 Account: Second Plus — OpenAI · ChatGPT plus, ${getFakeChatGptEmail('second')}`);
    assert.match(usageLine, /^ {4}⏱ 5h 91% 🔄 in 1h · week 58% 🔄 in 6d/, status.text);
    assert.deepEqual(rest, [], 'no limit mark, no hint');
    const board = await openLimitsBoard(fakeTelegram, driverA, topicA.threadId);
    const entry = board.message.text.split('\n\n').find((block) => block.startsWith('Second Plus (ChatGPT plus) — '));
    assert.equal(usageLine.trimStart(), entry?.slice('Second Plus (ChatGPT plus) — '.length), `the /limits entry: ${board.message.text}`);
  });

  it('⚙️ → 🗑 Remove a named login: its topics — mid-turn, waiting on its usage limit, with an armed retry of a temporary error — move to the store login with their conversations; a sign-in of it under way stops and leaves no auth.json', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [];
      delete persisted.openCodeModelLimits;
    });
    // Topics C and D run on Second Plus too.
    for (const [driver, topic] of [[driverC, topicC], [driverD, topicD]] as const) {
      await driver.sendAndAwaitReply('/opencode', 'ready in');
      const screen = await openAccounts(driver);
      await tapButton(driver, screen, 'OpenCode · Second Plus · openai');
      await waitForLogin(topic.threadId, 'second', `topic ${topic.folder} on Second Plus`);
    }
    const sessionC = getSessionOf(topicC.folder);
    const sessionD = getSessionOf(topicD.folder);
    sessionOfD = sessionD;
    // C: its turn hits Second Plus's usage limit, nothing else in the list — the wait is armed.
    // A real turn is busy before it fails (an idle with no turn behind it reads as a wedged prompt, and the request is run again).
    await startWorkingTurn(topicC.threadId, topicC.folder, 'WAIT-C');
    fakeOpenCode.emitUsageLimit(sessionC, computeResetsAtIso(2));
    fakeOpenCode.emitSessionIdle(sessionC);
    await getCharness().waitFor('C\'s usage-limit wait', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[getTopicKey(topicC.threadId)]?.kind === 'usageLimit');
    // D: its turn fails with a temporary error — a retry is armed minutes ahead.
    await startWorkingTurn(topicD.threadId, topicD.folder, 'RETRY-D');
    // As the real server fails a turn: the step's assistant message stored with the error, then the error and the idle.
    const overloaded = { name: 'APIError', data: { message: 'The provider is overloaded (529)', statusCode: 529, isRetryable: false } };
    fakeOpenCode.emitFailedAssistantMessage(sessionD, 'msg_retry_d', overloaded);
    fakeOpenCode.emitSessionError(sessionD, overloaded);
    fakeOpenCode.emitSessionIdle(sessionD);
    await getCharness().waitFor('D\'s retry', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[getTopicKey(topicD.threadId)]?.kind === 'transient');
    // A: mid-turn.
    await startWorkingTurn(topicA.threadId, topicA.folder, 'REMOVE-A');
    // B: signs Second Plus in again; the CLI waits (the hold file) — a sign-in under way.
    fs.writeFileSync(path.join(path.dirname(getLoginAuthFile('second')), fakeSignInHoldFileName), '');
    const manageB = await openAccounts(driverB);
    await driverB.tapAndAwaitAnswer(manageB, 'acct_mgl');
    await driverB.waitForMessageText('⚙️ in B', manageB, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tapButton(driverB, manageB, 'OpenCode · Second Plus · openai');
    await driverB.waitForMessageText('Second Plus\'s screen in B', manageB, (text) => text.startsWith('🔌 OpenCode account «Second Plus»'));
    await tapButton(driverB, manageB, '🔑 Sign in again');
    const menuB = await driverB.waitForMessage('the method menu in B', (message) => message.message_id > manageB.message_id && message.text.startsWith('🔐 «Second Plus» (OpenAI) — how to sign in?'));
    await tapButton(driverB, menuB, '📟 ChatGPT with a device code');
    await driverB.waitForMessage('the device code in B', (message) => message.message_id > menuB.message_id && message.text.includes('TEST-1234'));
    const heldSignIn = listAuthLogins().filter((login) => login.account === 'second').at(-1);
    assert.ok(heldSignIn && heldSignIn.method === 'ChatGPT Pro/Plus (headless)', 'the sign-in under way');

    // The bot has seen the store login's models; while the account is removed that login gives no answer about them.
    await openLimitsBoard(fakeTelegram, driverA, topicA.threadId);
    const noModelsFile = path.join(path.dirname(getStoreAuthFile()), fakeNoModelsFileName);
    fs.writeFileSync(noModelsFile, '');
    const promptsOfC = fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === sessionC).length;
    const manage = await openAccounts(driverA);
    await driverA.tapAndAwaitAnswer(manage, 'acct_mgl');
    await driverA.waitForMessageText('⚙️ in A', manage, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tapButton(driverA, manage, 'OpenCode · Second Plus · openai');
    await driverA.waitForMessageText('Second Plus\'s screen', manage, (text) => text.startsWith('🔌 OpenCode account «Second Plus»'));
    await tapButton(driverA, manage, '🗑 Remove');
    await driverA.waitForMessageText('the confirmation', manage, (text) => text.startsWith('🗑 Remove the OpenCode account «Second Plus»'));
    assert.ok(getCurrent(manage).text.includes('Topics on it: 3 — they move to «openai» with their conversation.'), getCurrent(manage).text);
    assert.equal(readPersistedState(getLayout()).apiRetries?.[getTopicKey(topicD.threadId)]?.kind, 'transient', 'precondition: D\'s retry is armed when the login is removed');
    assert.equal(readPersistedState(getLayout()).apiRetries?.[getTopicKey(topicC.threadId)]?.kind, 'usageLimit', 'precondition: C waits on the limit when the login is removed');
    const answer = await tapButton(driverA, manage, '🗑 Yes, remove «Second Plus»');
    const removedLine = '✅ OpenCode account «Second Plus» removed.';
    await getCharness().waitFor('the removal confirmed', replyTimeoutMs, () => answer.includes(removedLine) || driverA.listMessages().some((message) => message.text.startsWith(removedLine)));
    const confirmation = answer.includes(removedLine) ? answer : driverA.listMessages().find((message) => message.text.startsWith(removedLine))?.text ?? '';
    assert.ok(confirmation.includes('Topics moved to «openai»: 3.'), confirmation);
    fs.rmSync(noModelsFile);

    await assertOnceSaved(() => {
      for (const topic of [topicA, topicC, topicD]) assert.equal(readAgent(topic.threadId)?.openCodeProfileId, undefined, `${topic.folder} runs on the store login`);
    });
    assert.ok(!fs.existsSync(getLoginAuthFile('second')), 'the sign-in is deleted — and the stopped one wrote none');
    assert.ok(!fs.existsSync(path.join(getLoginFolder('second'), 'label')), 'the name is gone');
    await driverB.waitForMessage('B told its sign-in stopped', (message) => message.text === enDict['connect.accountGone'].replace('{name}', 'Second Plus'));
    assert.throws(() => process.kill(heldSignIn.pid, 0), 'the held `opencode auth login` was stopped');

    // A: the same conversation, now through the store login.
    fakeOpenCode.emitSessionIdle(sessionA);
    await assertPromptRoute(topicA.threadId, 'AFTER-A', { sessionId: sessionA, login: 'store' });
    // C: no longer waits for Second Plus's reset — it continues at once, on the store login.
    await getCharness().waitFor('C to continue at once', agentStartTimeoutMs, () => fakeOpenCode.prompts.filter((prompt) => prompt.sessionId === sessionC).length > promptsOfC);
    await assertOnceSaved(() => assert.equal(readPersistedState(getLayout()).apiRetries?.[getTopicKey(topicC.threadId)], undefined, 'C\'s wait is dropped'));
  });

  it('the topic of the removal with an armed retry of a temporary error keeps it, and it fires under the store login (after the main builder\'s fix: the move\'s stop must not cancel it)', async () => {
    // D: keeps its retry; when it comes due it fires on the store login (moved forward through a restart: its backoff is minutes).
    assert.equal(readPersistedState(getLayout()).apiRetries?.[getTopicKey(topicD.threadId)]?.kind, 'transient', 'D keeps its armed retry');
    const promptsBefore = listPromptsOf(topicD.folder).length;
    await restartWithState((persisted) => {
      const retry = persisted.apiRetries?.[getTopicKey(topicD.threadId)];
      assert.ok(retry, 'D\'s retry is persisted');
      retry.fireAt = Date.now() + 2000;
    });
    await getCharness().waitFor('D\'s retry to fire', agentStartTimeoutMs, () => listPromptsOf(topicD.folder).length > promptsBefore);
    assert.deepEqual(
      listPromptsOf(topicD.folder).slice(promptsBefore).map(({ sessionId, login }) => ({ sessionId, login })),
      [{ sessionId: sessionOfD, login: null }],
      'the retry went into the same conversation, to the store login\'s server',
    );
  });
  it('a login this ➕ just made whose first sign-in is cancelled (/esc) — while its browser sign-in waits, or at its method menu before any tap — is removed at once: gone from /accounts, and the same name is taken again (final review 2 Critical 1, final review 3 W1)', async () => {
    /** ➕ → OpenAI → «Fourth»: its method menu, and with `isTapped` its browser sign-in started. */
    const addFourth = async (isTapped: boolean): Promise<FakeTelegramMessage> => {
      const prompt = await startAdd(driverC, 'OpenCode · OpenAI', 'OpenAI');
      fakeTelegram.pushOperatorMessage(topicC.threadId, 'Fourth');
      const menu = await driverC.waitForMessage('Fourth\'s method menu', (message) => message.message_id > prompt.message_id && message.text.startsWith('🔐 «Fourth» (OpenAI) — how to sign in?'));
      assert.ok(!driverC.listMessages().some((message) => message.message_id > prompt.message_id && message.text.includes('already has that name')), 'the name is free');
      if (!isTapped) return menu;
      await tapButton(driverC, menu, '🌐 ChatGPT in the browser');
      await driverC.waitForMessage('Fourth\'s sign-in link', (message) => message.message_id > menu.message_id && message.text.startsWith('🔓 To sign in «Fourth» (OpenAI): open https://auth.example.test/oauth/authorize?'));
      return menu;
    };
    /** `/esc`: the cancel line, and the login gone within two seconds of it — at once, not by the minute sweep — and from /accounts. */
    /** At the menu the line says the new account was not kept; during a running sign-in it is the sign-in driver's own cancel line. */
    const cancel = async (after: FakeTelegramMessage, isAtMenu = false): Promise<void> => {
      const fourthId = findLoginIdByLabel('Fourth');
      assert.ok(fourthId, 'the login exists while its sign-in is offered');
      fakeTelegram.pushOperatorMessage(topicC.threadId, '/esc');
      const line = isAtMenu ? enDict['connect.newAccountCancelled'].replace('{account}', '«Fourth» (OpenAI)') : enDict['login.cancelled'];
      await driverC.waitForMessage('the cancel line', (message) => message.message_id > after.message_id && message.text === line);
      await getCharness().waitFor('the cancelled new login to be removed at once', 2000, () => !fs.existsSync(path.join(getLoginFolder(fourthId), 'label')));
      assert.ok(!(await openAccounts(driverC)).text.includes('• Fourth — '), '«Fourth» is gone from /accounts');
    };
    await cancel(await addFourth(true));
    // The same name again — accepted; this time /esc at the menu itself, before any method is tapped (final review 3, W1).
    await cancel(await addFourth(false), true);
    // And once more: the name is free after the cancel at the menu too.
    await cancel(await addFourth(true));
  });

  it('➕ → OpenCode · More providers…: the providers OpenCode knows beyond its featured ones, 10 a page by name; ✍️ Type a provider id names one by its id; «Name it «…»» gives its account the provider id as its name and starts its sign-in (final review 2, Critical 2)', async () => {
    const extra = Array.from({ length: 12 }, (_, index) => ({ id: `acme${String(index + 1).padStart(2, '0')}`, name: `Acme ${String(index + 1).padStart(2, '0')}` }));
    fakeOpenCode.addCatalogProviders(extra);
    await restartWithState(() => {});
    const screen = await openAccounts(driverC);
    await driverC.tapAndAwaitAnswer(screen, 'acct_addmenu');
    await driverC.waitForMessageText('the ➕ service menu', screen, (text) => text.startsWith('➕ Add an account — which service?'));
    await tapButton(driverC, screen, enDict['accounts.addMoreProviders']);
    await driverC.waitForMessageText('the providers page', screen, (text) => text === enDict['accounts.addProvidersTitle']);
    const pageLabels = () => driverC.getKeyboardLabels(getCurrent(screen)).flat();
    assert.deepEqual(pageLabels().filter((label) => label.startsWith('Acme')), extra.slice(0, 10).map(({ name }) => name), 'the first 10 by name');
    assert.ok(pageLabels().includes('1 / 2'), pageLabels().join(' | '));
    await tapButton(driverC, screen, '▶');
    await getCharness().waitFor('page 2', replyTimeoutMs, () => pageLabels().includes('2 / 2'));
    assert.deepEqual(pageLabels().filter((label) => label.startsWith('Acme')), ['Acme 11', 'Acme 12'], 'the rest on page 2');

    // A provider of the page: its name step, with «Name it «acme12»» — the tap makes the provider id its name and starts its sign-in.
    await tapButton(driverC, screen, 'Acme 12');
    const prompt = await driverC.waitForMessage('Acme 12\'s name prompt', (message) => message.message_id > screen.message_id && message.text.startsWith('➕ Name for the new Acme 12 account'));
    assert.deepEqual(driverC.getKeyboardLabels(prompt), [[enDict['accounts.nameItButton'].replace('{name}', 'acme12')]]);
    await tapButton(driverC, prompt, enDict['accounts.nameItButton'].replace('{name}', 'acme12'));
    // A provider the catalog knows with no plugin method of its own signs in by API key: its one method starts at once — the first account
    // of a provider is OpenCode's own store login, asked for its key by the name just given (final review 3, nit 4).
    const keyPrompt = await driverC.waitForMessage('acme12\'s sign-in', (message) => message.message_id > prompt.message_id && message.text.startsWith('🔑 Send the API key for «acme12» (Acme 12) as the next message'))
      .catch((error: Error) => { throw new Error(`${error.message.split('\n')[0]}; the topic's last lines: ${JSON.stringify(driverC.listMessages().slice(-4).map((message) => message.text.slice(0, 120)))}`); });
    fakeTelegram.pushOperatorMessage(topicC.threadId, '/esc');
    await driverC.waitForMessage('the key prompt cancelled', (message) => message.message_id > keyPrompt.message_id && message.text === enDict['connect.cancelled']);

    // ✍️ Type a provider id: the id typed is the provider of the name step.
    const typeScreen = await openAccounts(driverC);
    await driverC.tapAndAwaitAnswer(typeScreen, 'acct_addmenu');
    await driverC.waitForMessageText('the ➕ service menu', typeScreen, (text) => text.startsWith('➕ Add an account — which service?'));
    await tapButton(driverC, typeScreen, enDict['accounts.addTypeProvider']);
    const ask = await driverC.waitForMessage('the provider id prompt', (message) => message.message_id > typeScreen.message_id && message.text.startsWith(enDict['accounts.askProvider']));
    fakeTelegram.pushOperatorMessage(topicC.threadId, 'acme03');
    const typedPrompt = await driverC.waitForMessage('acme03\'s name prompt', (message) => message.message_id > ask.message_id && message.text.startsWith('➕ Name for the new Acme 03 account'));
    assert.deepEqual(driverC.getKeyboardLabels(typedPrompt), [[enDict['accounts.nameItButton'].replace('{name}', 'acme03')]]);
    fakeTelegram.pushOperatorMessage(topicC.threadId, '/esc');
    await driverC.waitForMessage('the name step cancelled', (message) => message.message_id > typedPrompt.message_id && message.text.startsWith('✖'));
  });

  it('a provider OpenCode enables from an environment variable: its account names the variable; its 🗑 Remove says it stays active while that variable is set and how to drop it, with ⬅️ Back only (final review 2, Critical 2 and nit 4)', async () => {
    fakeOpenCode.addCatalogProviders([{ id: 'google', name: 'Google', source: 'env', env: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'], isConnected: true }]);
    fs.appendFileSync(getLayout().envFile, 'GEMINI_API_KEY=fixture-gemini-key\n');
    await restartWithState(() => {});
    const screen = await openAccounts(driverC);
    assert.ok(screen.text.includes('\n\n• google — Google · key from GEMINI_API_KEY'), screen.text);
    await driverC.tapAndAwaitAnswer(screen, 'acct_mgl');
    await driverC.waitForMessageText('⚙️ Which account?', screen, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tapButton(driverC, screen, 'OpenCode · google');
    await driverC.waitForMessageText('google\'s own screen', screen, (text) => text.startsWith('🔌 OpenCode account «google»'));
    await tapButton(driverC, screen, '🗑 Remove');
    await driverC.waitForMessageText('the disconnect screen', screen, (text) => text === '🔌 «google» (Google) runs on the key in GEMINI_API_KEY, and OpenCode stores nothing for it: it stays active while that variable is set. To drop it, unset the variable and restart OpenCode.');
    assert.deepEqual(driverC.getKeyboardLabels(getCurrent(screen)), [['⬅️ Back']], 'nothing to remove: no «Yes» that would change nothing');
    assert.ok(!driverC.listMessages().some((message) => message.text.includes('fixture-gemini-key')), 'the key is never shown');
  });
  it('`/disconnect` of that provider removes what OpenCode stored for it, and the answer names the account and says it stays active through its environment variable (mini-review 4, W1)', async () => {
    const deletesBefore = fakeOpenCode.listRequests('DELETE', '/auth/google').length;
    const reply = await driverC.sendAndAwaitReply('/disconnect google', 'still active');
    assert.equal(reply.text, '⚠️ The stored sign-in of «google» (Google) was removed, but it is still active: OpenCode enables it from an environment variable. Unset that variable and restart OpenCode to drop it, or hide it from the picker via /model.');
    assert.equal(fakeOpenCode.listRequests('DELETE', '/auth/google').length, deletesBefore + 1, 'through the server (DELETE /auth/google)');
  });
  it('`/login` opens the sign-in of the account the topic runs on when that is not the default provider\'s: OpenCode\'s own login of the model\'s provider, and a named login — awake, and asleep without waking the agent (TGC-96)', async () => {
    const model = `openrouter/${routerModel}`;
    await driverF.sendAndAwaitReply(`/bind ${topicF.folder}`, `Bound to \`${topicF.folder}\``);
    await driverF.sendAndAwaitReply('/opencode', 'ready in');
    const sessionId = getSessionOf(topicF.folder);
    /** The topic answers one message on the account, so that nothing runs any more. */
    const answerOn = async (label: string, login: string): Promise<void> => {
      await assertPromptRoute(topicF.threadId, label, { sessionId, login, model });
      endTurn(sessionId, label);
      await driverF.waitForMessage(`the answer to ${label}`, (message) => message.text.includes(`Answer to ${label}.`));
    };

    const toTeam = await openAccounts(driverF);
    await tapButton(driverF, toTeam, 'OpenCode · Team · openrouter');
    await driverF.waitForMessageText('Team\'s model page', toTeam, (text) => text === 'OpenCode · openrouter — pick the model for this topic:');
    await tapButton(driverF, toTeam, routerModel);
    for (const { account, login } of [{ account: 'Team', login: 'store' }, { account: 'Research', login: 'research' }]) {
      if (login !== 'store') {
        await tapButton(driverF, await openAccounts(driverF), `OpenCode · ${account} · openrouter`);
        await waitForLogin(topicF.threadId, login, `topic F on ${account}`);
      }
      await answerOn(`LOGIN-${account}`, login);
      await assertLoginOpens(driverF, topicF.threadId, account);

      await driverF.sendAndAwaitReply('/sleep', enDict['sleep.resultTitleText']);
      await assertLoginOpens(driverF, topicF.threadId, account);
      await driverF.sendAndAwaitReply('/status', 'sleeping, resumes on the next message');
      await answerOn(`WOKEN-${account}`, login);
    }
  });
  it('⚙️ → a store login → 🗑 Remove, as on every account\'s screen: the removal question names it and its provider in the words of every account\'s removal, «🗑 Yes, remove …» removes its sign-in from OpenCode\'s own store, the answer says it was removed, and it leaves /accounts with its name (final review 3, Critical 1)', async () => {
    assert.equal(readJson(getStoreAuthFile()).openrouter?.type, 'api', 'step 2 left «Team» signed in in the store');
    const screen = await openAccounts(driverA);
    assert.ok(screen.text.includes('\n\n• Team — OpenRouter · '), screen.text);
    await driverA.tapAndAwaitAnswer(screen, 'acct_mgl');
    await driverA.waitForMessageText('⚙️ Which account?', screen, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tapButton(driverA, screen, 'OpenCode · Team · openrouter');
    await driverA.waitForMessageText('Team\'s own screen', screen, (text) => text.startsWith('🔌 OpenCode account «Team»'));
    assert.deepEqual(driverA.getKeyboardLabels(getCurrent(screen)), [['🔑 Sign in again'], ['✏️ Rename'], ['🗑 Remove'], ['⬅️ Back']], 'the store login\'s screen has the 🗑 Remove of every account');
    await tapButton(driverA, screen, '🗑 Remove');
    await driverA.waitForMessageText('the removal question', screen, (text) => text === '🗑 Remove «Team» (OpenRouter)? Its sign-in is removed from OpenCode\'s own store (also used by opencode run by hand).');
    assert.deepEqual(driverA.getKeyboardLabels(getCurrent(screen)), [['🗑 Yes, remove Team'], ['⬅️ Back']], 'the «Yes» speaks as the 🗑 tapped, never «🔌 Disconnect»');
    assert.equal(readJson(getStoreAuthFile()).openrouter?.type, 'api', 'the question changes nothing');

    await tapButton(driverA, screen, '🗑 Yes, remove Team');
    await driverA.waitForMessage('the removal answer', (message) => message.message_id > screen.message_id && message.text === '✅ «Team» (OpenRouter) removed — its sign-in left OpenCode’s own store.');
    assert.equal(readJson(getStoreAuthFile()).openrouter, undefined, 'the sign-in left OpenCode\'s own store');
    assert.ok(fakeOpenCode.listRequests('DELETE', '/auth/openrouter').length > 0, 'through the server (DELETE /auth/openrouter)');
    const after = await openAccounts(driverA);
    assert.ok(!after.text.includes('• Team — '), `«Team» left /accounts: ${after.text}`);
    assert.ok(after.text.includes('\n\n• Research — OpenRouter · '), 'the named login of the same provider stays');
    await assertOnceSaved(() => assert.equal((readPersistedState(getLayout()).openCodeDefaultLabels as Record<string, string> | undefined)?.openrouter, undefined, 'its name went with it'));
  });
  it('/esc at the method menu of a provider\'s FIRST account (OpenCode\'s own store login a ➕ is adding) says the new account was not kept, and its name is taken again (final review 4, W1)', async () => {
    // acme01 (from the More providers step) has no store login yet, and two sign-in methods of its own: its first account gets a menu.
    fakeOpenCode.addAuthMethods('acme01', [{ type: 'oauth', label: 'Acme browser' }, { type: 'api', label: 'Manually enter API Key' }]);
    const addAcmeMain = async (): Promise<FakeTelegramMessage> => {
      const screen = await openAccounts(driverC);
      await driverC.tapAndAwaitAnswer(screen, 'acct_addmenu');
      await driverC.waitForMessageText('the ➕ service menu', screen, (text) => text.startsWith('➕ Add an account — which service?'));
      await tapButton(driverC, screen, enDict['accounts.addMoreProviders']);
      await driverC.waitForMessageText('the providers page', screen, (text) => text === enDict['accounts.addProvidersTitle']);
      await tapButton(driverC, screen, 'Acme 01');
      const prompt = await driverC.waitForMessage('Acme 01\'s name prompt', (message) => message.message_id > screen.message_id && message.text.startsWith('➕ Name for the new Acme 01 account'));
      fakeTelegram.pushOperatorMessage(topicC.threadId, 'Acme Main');
      const menu = await driverC.waitForMessage('the first account\'s method menu', (message) => message.message_id > prompt.message_id && message.text.startsWith('🔐 «Acme Main» (Acme 01) — how to sign in?'))
        .catch((error: Error) => { throw new Error(`${error.message.split('\n')[0]}; the topic's last lines: ${JSON.stringify(driverC.listMessages().slice(-3).map((message) => message.text.slice(0, 120)))}`); });
      assert.ok(!driverC.listMessages().some((message) => message.message_id > prompt.message_id && message.text.includes('already has that name')), 'the name is free');
      return menu;
    };
    const escAtMenu = async (menu: FakeTelegramMessage): Promise<void> => {
      fakeTelegram.pushOperatorMessage(topicC.threadId, '/esc');
      await driverC.waitForMessage('the cancel line', (message) => message.message_id > menu.message_id && message.text === enDict['connect.newAccountCancelled'].replace('{account}', '«Acme Main» (Acme 01)'));
    };
    await escAtMenu(await addAcmeMain());
    // The same name again: accepted — the cancelled first account no longer holds it.
    await escAtMenu(await addAcmeMain());
    assert.equal(readJson(getStoreAuthFile()).acme01, undefined, 'nothing was signed in');
  });
  it('/esc at the method menu of an environment-key account signing in again is NOT «the new account … was not kept»: the account and its name stay (mini-review 13, W1)', async () => {
    // google (the environment-key step) has nothing in OpenCode's own store; renamed, the bot keeps a name for it — the two things a
    // provider's first account being added also has. Its 🔑 opens a method menu of its own.
    fakeOpenCode.addAuthMethods('google', [{ type: 'oauth', label: 'Google browser' }, { type: 'api', label: 'Manually enter API Key' }]);
    const screen = await openAccounts(driverC);
    await driverC.tapAndAwaitAnswer(screen, 'acct_mgl');
    await driverC.waitForMessageText('⚙️ Which account?', screen, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tapButton(driverC, screen, 'OpenCode · google');
    await driverC.waitForMessageText('google\'s own screen', screen, (text) => text.startsWith('🔌 OpenCode account «google»'));
    await tapButton(driverC, screen, '✏️ Rename');
    const renamePrompt = await driverC.waitForMessage('the rename prompt', (message) => message.message_id > screen.message_id && message.text.startsWith('✏️ New name for «google»'));
    fakeTelegram.pushOperatorMessage(topicC.threadId, 'Gemini Work');
    await driverC.waitForMessage('the rename answer', (message) => message.message_id > renamePrompt.message_id && message.text === enDict['account.renamed'].replace('{old}', 'google').replace('{name}', 'Gemini Work'));

    const manage = await openAccounts(driverC);
    await driverC.tapAndAwaitAnswer(manage, 'acct_mgl');
    await driverC.waitForMessageText('⚙️ Which account?', manage, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tapButton(driverC, manage, 'OpenCode · Gemini Work · google');
    await driverC.waitForMessageText('Gemini Work\'s own screen', manage, (text) => text.startsWith('🔌 OpenCode account «Gemini Work»'));
    await tapButton(driverC, manage, '🔑 Sign in again');
    const menu = await driverC.waitForMessage('the method menu', (message) => message.message_id > manage.message_id && message.text.startsWith('🔐 «Gemini Work» (Google) — how to sign in?'));
    fakeTelegram.pushOperatorMessage(topicC.threadId, '/esc');
    // The bot handles one topic's updates one after another, in the order it fetched them (its per-topic serial queue,
    // `createUpdateDispatcher`): the /accounts pushed after the /esc into the SAME topic is answered only once the /esc is done.
    // Across two topics there is no such order.
    const after = await openAccounts(driverC);
    const wrongLine = enDict['connect.newAccountCancelled'].replace('{account}', '«Gemini Work» (Google)');
    assert.ok(!driverC.listMessages().some((message) => message.message_id > menu.message_id && message.text === wrongLine), 'no «was not kept» for an account that stays');
    assert.ok(after.text.includes('\n\n• Gemini Work — Google · key from GEMINI_API_KEY'), `the account keeps its name: ${after.text}`);
    assert.equal((readPersistedState(getLayout()).openCodeDefaultLabels as Record<string, string> | undefined)?.google, 'Gemini Work', 'its name is still kept');
  });

  it('`/login` in a topic on OpenCode opens the sign-in of the topic\'s own account: nothing is sent to the agent, an awaited API key is cancelled and the next message is a prompt (TGC-96)', async () => {
    await armKeyStep(driverA);
    const promptsBefore = fakeOpenCode.prompts.length;
    const commandId = fakeTelegram.pushOperatorMessage(topicA.threadId, '/login');
    const menu = await driverA.waitForMessage('the sign-in menu of the topic\'s account', (message) => message.message_id > commandId && message.text.startsWith('🔐 «openai» (OpenAI) — how to sign in?'));
    assert.deepEqual(driverA.getKeyboardLabels(menu), [['🌐 ChatGPT in the browser'], ['📟 ChatGPT with a device code'], ['🔑 API key']]);
    assert.ok(driverA.listMessages().some((message) => message.message_id > commandId && message.text === enDict['connect.cancelled']), 'the awaited key is cancelled out loud');
    assert.equal(fakeOpenCode.prompts.length, promptsBefore, '/login is not a prompt');

    await ask(topicA.threadId, 'AFTER-LOGIN');
    assert.equal(fakeOpenCode.prompts.length, promptsBefore + 1, 'only the message after /login reached the agent');
    endTurn(getPromptOf('AFTER-LOGIN').sessionId, 'AFTER-LOGIN');
    await driverA.waitForMessage('the answer', (message) => message.text.includes('Answer to AFTER-LOGIN.'));
  });

  it('Claude\'s `/login` cancels an awaited API key too: once signed in, the next message reaches Claude and is not taken for a key (TGC-96)', async () => {
    await driverE.sendAndAwaitReply(`/bind ${topicE.folder}`, `Bound to \`${topicE.folder}\``);
    await driverE.sendAndAwaitReply('/claude', 'ready in');
    await armKeyStep(driverE);
    await driverE.sendAndAwaitReply('/login', fakeClaudeLoginUrl);
    await driverE.sendAndAwaitReply('the-pasted-login-code', 'Signed in to Claude');

    const messageId = fakeTelegram.pushOperatorMessage(topicE.threadId, 'CLAUDE-AFTER-LOGIN please carry on');
    await getCharness().waitFor('the message to reach Claude', agentStartTimeoutMs, () => getClaudePrompt('CLAUDE-AFTER-LOGIN') !== undefined);
    assert.ok(!driverE.listMessages().some((message) => message.message_id > messageId && message.text === enDict['connect.invalid_key']), 'not answered as a bad key');
  });

  it('Claude\'s sign-in started by a button ends an awaited API key and says so: the code goes to Claude and the next message to the agent, not into a key (TGC-134)', async () => {
    const screen = await openMainClaudeAccount(driverA);
    await armKeyStep(driverA);
    const link = await tapClaudeSignIn(driverA, screen);
    const replaced = listReplacedLines(driverA, screen.message_id);
    await pasteSecret(topicA.threadId, 'the-pasted-login-code', 'the login code');
    await driverA.waitForMessage('the outcome of Claude\'s sign-in', (message) => message.message_id > link.message_id && /signed in|sign-in/iu.test(message.text) && /^(✅|❌)/u.test(message.text));

    await ask(topicA.threadId, 'AFTER-CLAUDE-SIGN-IN');
    endTurn(getPromptOf('AFTER-CLAUDE-SIGN-IN').sessionId, 'AFTER-CLAUDE-SIGN-IN');
    await driverA.waitForMessage('the answer', (message) => message.text.includes('Answer to AFTER-CLAUDE-SIGN-IN.'));
    assert.equal(replaced.length, 1, 'the topic says the awaited key was cancelled');
    assert.ok(replaced[0].message_id < link.message_id, 'before the new link');
  });

  it('an API key asked while Claude\'s sign-in link is open ends that sign-in and says so: the pasted key is saved for its account, never typed into Claude\'s sign-in (TGC-134)', async () => {
    const link = await tapClaudeSignIn(driverA, await openMainClaudeAccount(driverA));
    await armKeyStep(driverA);
    await pasteSecret(topicA.threadId, teamKey, 'the API key');
    await driverA.waitForMessage('the confirmation of the key', (message) => message.message_id > link.message_id && message.text.startsWith('✅ OpenCode account «openrouter» signed in: OpenRouter · API key.'));
    assert.deepEqual(readJson(getStoreAuthFile()).openrouter, { type: 'api', key: teamKey });
    assert.equal(listReplacedLines(driverA, link.message_id).length, 1, 'the topic says Claude\'s sign-in was cancelled');
  });

  it('an API key asked while OpenCode\'s browser sign-in still waits ends it and says so: the pasted key is the key, not the answer of the browser sign-in (TGC-134)', async () => {
    const openMenu = async (): Promise<FakeTelegramMessage> => {
      const commandId = fakeTelegram.pushOperatorMessage(topicA.threadId, '/login');
      return driverA.waitForMessage('the method menu', (message) => message.message_id > commandId && message.text.startsWith('🔐 «openai» (OpenAI) — how to sign in?'));
    };
    const firstMenu = await openMenu();
    await tapButton(driverA, firstMenu, '🌐 ChatGPT in the browser');
    const hint = await driverA.waitForMessage('the loopback hint', (message) => message.message_id > firstMenu.message_id && message.text.startsWith('🔑 Your browser then opens a localhost page'));
    const secondMenu = await openMenu();
    await tapButton(driverA, secondMenu, '🔑 API key');
    await driverA.waitForMessage('the key prompt', (message) => message.message_id > secondMenu.message_id && message.text.startsWith('🔑 Send the API key for «openai» (OpenAI)'));
    // Were it taken for the browser sign-in's code, that sign-in would finish and the bot would replace its OpenCode server: here the test
    // process itself, which then ends with exit code 143.
    const openAiKey = `sk-proj-${'5a6b7c8d'.repeat(6)}`;
    await pasteSecret(topicA.threadId, openAiKey, 'the API key');
    await driverA.waitForMessage('the confirmation of the key', (message) => message.message_id > secondMenu.message_id && message.text.startsWith('✅ OpenCode account «openai» signed in: OpenAI · API key.'));
    assert.deepEqual(readJson(getStoreAuthFile()).openai, { type: 'api', key: openAiKey });
    assert.equal(listReplacedLines(driverA, hint.message_id).length, 1, 'the topic says the browser sign-in was cancelled');
  });

  it('/esc takes the buttons off the /login menu — before any tap, at the API-key step and while the browser sign-in waits —, a late tap starts nothing, and the next message reaches the agent (TGC-71)', async () => {
    const openMenu = async (): Promise<FakeTelegramMessage> => {
      const commandId = fakeTelegram.pushOperatorMessage(topicA.threadId, '/login');
      return driverA.waitForMessage('the method menu', (message) => message.message_id > commandId && message.text.startsWith('🔐 «openai» (OpenAI) — how to sign in?'));
    };
    const waitForNoButtons = async (menu: FakeTelegramMessage): Promise<void> => {
      await getCharness().waitFor('the menu to lose its buttons', replyTimeoutMs, () => {
        const current = driverA.listMessages().find((message) => message.message_id === menu.message_id);
        return current !== undefined && driverA.getKeyboardData(current).length === 0;
      });
      assert.equal(await driverA.tapAndAwaitAnswer(menu, 'connm_2'), enDict['cb.connect_method_expired'], 'a late tap starts no sign-in');
    };

    const untappedMenu = await openMenu();
    fakeTelegram.pushOperatorMessage(topicA.threadId, '/esc');
    await waitForNoButtons(untappedMenu);

    const keyMenu = await openMenu();
    await tapButton(driverA, keyMenu, '🔑 API key');
    await driverA.waitForMessage('the key prompt', (message) => message.message_id > keyMenu.message_id && message.text.startsWith('🔑 Send the API key for «openai» (OpenAI)'));
    await driverA.sendAndAwaitReply('/esc', enDict['connect.cancelled']);
    await waitForNoButtons(keyMenu);

    const browserMenu = await openMenu();
    await tapButton(driverA, browserMenu, '🌐 ChatGPT in the browser');
    await driverA.waitForMessage('the loopback hint', (message) => message.message_id > browserMenu.message_id && message.text.startsWith('🔑 Your browser then opens a localhost page'));
    await driverA.sendAndAwaitReply('/esc', enDict['login.cancelled']);
    await waitForNoButtons(browserMenu);

    await ask(topicA.threadId, 'AFTER-ESC');
    endTurn(getPromptOf('AFTER-ESC').sessionId, 'AFTER-ESC');
    await driverA.waitForMessage('the answer', (message) => message.text.includes('Answer to AFTER-ESC.'));
  });

  it('General picks an OpenCode account and model in /limits: a topic with nothing chosen goes there with its next message in the same conversation, a working one\'s turn is not cut, one with its own choice stays, and General\'s Claude agent stays on Claude', async () => {
    const sessionC = getSessionOf(topicC.folder);
    endTurn(sessionC, 'BEFORE-C');
    endTurn(sessionOfD, 'BEFORE-D');
    // A chooses a model of its own on the store login (the removal above took the choice it had).
    const boardA = await openLimitsBoard(fakeTelegram, driverA, topicA.threadId);
    await driverA.tapAndAwaitAnswer(boardA.message, boardA.rowData('OpenCode · openai'));
    await driverA.waitForMessageText('the store login\'s model page', boardA.message, (text) => text.endsWith('pick the model for this topic:'));
    await tapButton(driverA, boardA.message, gptMini);
    await assertPromptRoute(topicA.threadId, 'OWN-A', { sessionId: sessionA, login: 'store', model: `openai/${gptMini}` });
    await answerAndEndTurn(sessionA, 'OWN-A');
    // General's own agent runs Claude.
    await general.sendAndAwaitReply('/claude', 'ready in');
    fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'GENERAL-1 please carry on');
    await getCharness().waitFor('GENERAL-1 to reach Claude', agentStartTimeoutMs, () => getClaudePrompt('GENERAL-1') !== undefined);
    await startWorkingTurn(topicD.threadId, topicD.folder, 'BUSY-D');
    const abortsBefore = fakeOpenCode.listRequests('POST', `/session/${sessionOfD}/abort`).length;

    const board = await openLimitsBoard(fakeTelegram, general, generalTopicThreadId);
    assert.ok(board.message.text.endsWith(enDict['limits.boardCaptionGeneral']), board.message.text);
    await general.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · Research'));
    await general.waitForMessageText('Research\'s model page for all topics', board.message, (text) => text === 'OpenCode · Research — pick the model for all topics:');
    await tapButton(general, board.message, routerModelB);
    await assertOnceSaved(() => assert.deepEqual(readPersistedState(getLayout()).topicDefaults?.openCode, { account: 'research', model: `openrouter/${routerModelB}` }));

    // The idle topic moves only now, with its next message.
    await assertPromptRoute(topicC.threadId, 'NEXT-C', { sessionId: sessionC, login: 'research', model: `openrouter/${routerModelB}` });
    assert.equal(readAgent(topicC.threadId)?.openCodeProfileId, 'research');
    await answerAndEndTurn(sessionC, 'NEXT-C');
    // The working topic: its turn goes on untouched, and it moves once that turn is over.
    assert.equal(fakeOpenCode.listRequests('POST', `/session/${sessionOfD}/abort`).length, abortsBefore, 'the turn under way was not cut');
    assert.equal(readAgent(topicD.threadId)?.openCodeProfileId, undefined, 'still on the store login while its turn runs');
    await answerAndEndTurn(sessionOfD, 'BUSY-D');
    await assertPromptRoute(topicD.threadId, 'NEXT-D', { sessionId: sessionOfD, login: 'research', model: `openrouter/${routerModelB}` });
    await answerAndEndTurn(sessionOfD, 'NEXT-D');
    // The topic with a model of its own stays; General stays on Claude, in the same process.
    await assertPromptRoute(topicA.threadId, 'STAYS-A', { sessionId: sessionA, login: 'store', model: `openai/${gptMini}` });
    await answerAndEndTurn(sessionA, 'STAYS-A');
    fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'GENERAL-2 please carry on');
    await getCharness().waitFor('GENERAL-2 to reach Claude', agentStartTimeoutMs, () => getClaudePrompt('GENERAL-2') !== undefined);
    assert.equal(getClaudePrompt('GENERAL-2')?.pid, getClaudePrompt('GENERAL-1')?.pid, 'the same Claude process and conversation');
  });

  it('an album and a message typed right after it, following General\'s change: both reach the new account, in order, though its models are still being looked up when the message comes (TGC-71)', async () => {
    await pickForAllTopics('OpenCode · openai', 'openai', gpt);
    const sessionC = getSessionOf(topicC.folder);
    await assertPromptRoute(topicC.threadId, 'ON-STORE-C', { sessionId: sessionC, login: 'store', model: `openai/${gpt}` });
    await answerAndEndTurn(sessionC, 'ON-STORE-C');
    await pickForAllTopics('OpenCode · Research', 'Research', routerModelB);
    // After a restart the account's models are not known yet: the move has to ask for them.
    await restartWithState(() => undefined);
    const researchFolder = path.dirname(getLoginAuthFile('research'));
    const holdFile = path.join(researchFolder, fakeModelsHoldFileName);
    fs.writeFileSync(holdFile, '');
    const promptsBefore = listPromptsOf(topicC.folder).length;
    // An album is handed over on a timer, outside the topic's queue: what is typed after it does not wait for it.
    for (const photo of ['first', 'second']) {
      const fileId = `album-c-${photo}`;
      fakeTelegram.registerFile(fileId, Buffer.from(`fake ${photo} photo`));
      fakeTelegram.pushOperatorFile(topicC.threadId, 'photo', fileId, { mediaGroupId: 'album-c', ...(photo === 'first' ? { caption: 'FIRST-C please carry on' } : {}) });
    }
    await getCharness().waitFor('the move to look the models up', replyTimeoutMs, () => fs.existsSync(path.join(researchFolder, fakeModelsHeldFileName)));
    fakeTelegram.pushOperatorMessage(topicC.threadId, 'SECOND-C please carry on');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const isWrittenEarly = fakeOpenCode.prompts.some((prompt) => prompt.text.includes('SECOND-C'));
    fs.rmSync(holdFile);
    await getCharness().waitFor('both messages to reach OpenCode', agentStartTimeoutMs, () => ['FIRST-C', 'SECOND-C'].every((label) => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(label))));
    assert.equal(isWrittenEarly, false, 'the typed message waits for the move');
    // Two posts, which the server may take in either order: the order OpenCode reads them in is their ids', given as the bot posts.
    const posted = listPromptsOf(topicC.folder).slice(promptsBefore).sort((first, second) => ((first.messageId ?? '') < (second.messageId ?? '') ? -1 : 1));
    assert.deepEqual(posted.map(({ sessionId, login, model, text }) => [sessionId, login, model, /(FIRST|SECOND)-C/u.exec(text)?.[0]]), [
      [sessionC, 'research', `openrouter/${routerModelB}`, 'FIRST-C'],
      [sessionC, 'research', `openrouter/${routerModelB}`, 'SECOND-C'],
    ]);
    assert.equal(readAgent(topicC.threadId)?.openCodeProfileId, 'research');
    await answerAndEndTurn(sessionC, 'SECOND-C');
  });

  it('an account that no longer offers its models takes no topic, though the bot listed them a moment ago: one that follows General, a pick by hand and a move off a usage limit all stay on the account they run, in the same conversation (TGC-71)', async () => {
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'opencode', providerId: 'openrouter', modelId: routerModel, account: 'research' }];
    });
    const onStore = { login: 'store', model: `openai/${gpt}` };
    await pickForAllTopics('OpenCode · openai', 'openai', gpt);
    const sessionC = getSessionOf(topicC.folder);
    await assertPromptRoute(topicC.threadId, 'ALIVE-C', { sessionId: sessionC, ...onStore });
    await answerAndEndTurn(sessionC, 'ALIVE-C');
    await assertPromptRoute(topicD.threadId, 'ALIVE-D', { sessionId: sessionOfD, ...onStore });
    await answerAndEndTurn(sessionOfD, 'ALIVE-D');
    await pickForAllTopics('OpenCode · Research', 'Research', routerModelB);
    const board = await openLimitsBoard(fakeTelegram, driverD, topicD.threadId);
    await driverD.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · Research'));
    await driverD.waitForMessageText('Research\'s model page', board.message, (text) => text.endsWith('pick the model for this topic:'));
    /** Research's models in `/limits` of topic E, which runs Claude. */
    const openResearchInE = async (): Promise<FakeTelegramMessage> => {
      const { message, rowData } = await openLimitsBoard(fakeTelegram, driverE, topicE.threadId);
      await driverE.tapAndAwaitAnswer(message, rowData('OpenCode · Research'));
      await driverE.waitForMessageText('Research\'s model page in E', message, (text) => text.endsWith('pick the model for this topic:'));
      return message;
    };
    const pagesOfE = [await openResearchInE(), await openResearchInE()];
    // The bot has just listed Research's models; from here on the account offers none.
    const noModelsFile = path.join(path.dirname(getLoginAuthFile('research')), fakeNoModelsFileName);
    fs.writeFileSync(noModelsFile, '');

    const refusal = enDict['accounts.openCodeProfileUnavailable'];
    const notApplied = enDict['topicSetting.openCodeNotApplied'].replace('{name}', `Research · ${routerModelB}`).replace('{reason}', refusal);
    await assertPromptRoute(topicC.threadId, 'GONE-C-1', { sessionId: sessionC, ...onStore });
    await driverC.waitForMessage('why C stays where it is', (message) => message.text === notApplied);
    await answerAndEndTurn(sessionC, 'GONE-C-1');
    await assertPromptRoute(topicC.threadId, 'GONE-C-2', { sessionId: sessionC, ...onStore });
    assert.equal(driverC.listMessages().filter((message) => message.text === notApplied).length, 1, 'told once');

    assert.ok((await tapButton(driverD, board.message, routerModel)).includes(refusal), 'the pick by hand is refused');
    await assertPromptRoute(topicD.threadId, 'GONE-D', { sessionId: sessionOfD, ...onStore });
    await answerAndEndTurn(sessionOfD, 'GONE-D');
    assert.equal(readChoices(topicD.threadId)?.openCode, undefined, 'and chooses nothing');

    // E runs Claude: the switch to OpenCode is refused after the question, and as the move out of a limit wait.
    const research = `OpenCode «Research» openrouter/${routerModel}`;
    await tapButton(driverE, pagesOfE[0], routerModel);
    const question = await driverE.waitForMessage('the question before the switch', (message) => message.message_id > pagesOfE[1].message_id && driverE.getKeyboardLabels(message).flat().includes('✅ Continue'));
    await tapButton(driverE, question, '✅ Continue');
    await driverE.waitForMessageText('why E stays on Claude', question, (text) => text === enDict['backendSwitch.failed'].replace('{to}', research).replace('{error}', refusal));
    fakeTelegram.pushOperatorMessage(topicE.threadId, 'STAYS-E [fake:answer] carry on');
    await getCharness().waitFor('STAYS-E to reach Claude', agentStartTimeoutMs, () => getClaudePrompt('STAYS-E') !== undefined);
    assert.equal(getClaudePrompt('STAYS-E')?.pid, getClaudePrompt('CLAUDE-AFTER-LOGIN')?.pid, 'the same Claude process and conversation');
    const limitedMessageId = fakeTelegram.pushOperatorMessage(topicE.threadId, `LIMIT-E [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(2)}] carry on`);
    const checkIsEWaiting = (): boolean => readPersistedState(getLayout()).apiRetries?.[getTopicKey(topicE.threadId)]?.kind === 'usageLimit';
    await waitForLimitWaitNotice(driverE, limitedMessageId, 'E to be told of its usage-limit wait');
    assert.ok(checkIsEWaiting(), 'precondition: E waits for the reset');
    const answerE = await tapButton(driverE, pagesOfE[1], routerModel);
    const refusedMove = enDict['fallback.switchFailed'].replace('{to}', `OpenCode · Research · openrouter/${routerModel}`).replace('{error}', refusal);
    await driverE.waitForMessage('the refused move of E', (message) => message.message_id > question.message_id && message.text === refusedMove);
    assert.ok(answerE.includes(refusal), answerE);
    assert.ok(checkIsEWaiting(), 'the wait stays armed');
    assert.notEqual(readAgent(topicE.threadId)?.name, openCodeAdapterName, 'E stays on Claude');

    // C's turn ends in a usage limit, and the list's one other rung is on the account that offers nothing.
    const noticesBefore = listSwitchNotices(driverC).length;
    const lastMessageIdOfC = Math.max(...driverC.listMessages().map((message) => message.message_id));
    fakeOpenCode.emitUsageLimit(sessionC, computeResetsAtIso(2));
    fakeOpenCode.emitSessionIdle(sessionC);
    await waitForLimitWaitNotice(driverC, lastMessageIdOfC, 'C to be told of its usage-limit wait');
    assert.equal(listSwitchNotices(driverC).length, noticesBefore, 'no move is announced');
    assert.equal(readAgent(topicC.threadId)?.openCodeProfileId, undefined, 'C waits on its own account');
    assert.equal(getSessionOf(topicC.folder), sessionC, 'and keeps its conversation');
    // E is done. The restart drops its wait, not the limit its turn ended on: the bot would find that one and carry the work on to
    // Research, which offers its models again, in the middle of the steps below (`limitRecoveryE2e.test.ts` covers the recovery itself).
    await driverE.sendAndAwaitReply('/quit', 'stopped');
    fs.rmSync(noModelsFile);
    // The limit is over for the steps below.
    await restartWithState((persisted) => {
      delete persisted.openCodeModelLimits;
      delete persisted.apiRetries;
      delete persisted.claudeProfiles?.default?.limitedUntil;
    });
  });

  it('the account is signed in again through the bot: the topics it could not take go there with their next message, in the same conversation (TGC-71)', async () => {
    const sessionC = getSessionOf(topicC.folder);
    await assertPromptRoute(topicC.threadId, 'STILL-C', { sessionId: sessionC, login: 'store', model: `openai/${gpt}` });
    await answerAndEndTurn(sessionC, 'STILL-C');

    const screen = await openAccounts(driverB);
    await driverB.tapAndAwaitAnswer(screen, 'acct_mgl');
    await driverB.waitForMessageText('⚙️ Which account?', screen, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tapButton(driverB, screen, 'OpenCode · Research · openrouter');
    await driverB.waitForMessageText('Research\'s own screen', screen, (text) => text.startsWith('🔌 OpenCode account «Research»'));
    await tapButton(driverB, screen, '🔑 Sign in again');
    await driverB.waitForMessage('the key prompt', (message) => message.message_id > screen.message_id && message.text.startsWith('🔑 Send the API key for «Research»'));
    const keyMessageId = await pasteSecret(topicB.threadId, researchKey, 'the key');
    await driverB.waitForMessage('the confirmation', (message) => message.message_id > keyMessageId && message.text.startsWith('✅ OpenCode account «Research» signed in'));

    await assertPromptRoute(topicC.threadId, 'BACK-C', { sessionId: sessionC, login: 'research', model: `openrouter/${routerModelB}` });
    await answerAndEndTurn(sessionC, 'BACK-C');
    await assertPromptRoute(topicD.threadId, 'BACK-D', { sessionId: sessionOfD, login: 'research', model: `openrouter/${routerModelB}` });
    await answerAndEndTurn(sessionOfD, 'BACK-D');
  });

  it('a model picked by hand in a topic General\'s change had still to move is picked on the account the screen showed, and the topic stays there: a button and a name of /model, /limits, a page drawn before the topic moved (TGC-71)', async () => {
    const sessionC = getSessionOf(topicC.folder);
    const onResearch = { login: 'research', model: `openrouter/${routerModel}` };
    const chosenOnResearch = { account: 'research', model: `openrouter/${routerModel}` };
    await pickForAllTopics('OpenCode · openai', 'openai', gpt);
    const page = await openRouterModelPage(driverC, topicC.threadId);
    await tapButton(driverC, page, routerModel);
    await assertOnceSaved(() => assert.deepEqual(readChoices(topicC.threadId)?.openCode, chosenOnResearch));
    await assertPromptRoute(topicC.threadId, 'BUTTON-C', { sessionId: sessionC, ...onResearch });
    await answerAndEndTurn(sessionC, 'BUTTON-C');

    fakeTelegram.pushOperatorMessage(topicD.threadId, `/model openrouter/${routerModel}`);
    await assertOnceSaved(() => assert.deepEqual(readChoices(topicD.threadId)?.openCode, chosenOnResearch));
    await assertPromptRoute(topicD.threadId, 'NAME-D', { sessionId: sessionOfD, ...onResearch });
    await answerAndEndTurn(sessionOfD, 'NAME-D');

    // C goes to General's account, and the page drawn while it ran on Research is tapped then.
    await takeGeneralsOpenCode(driverC, topicC.threadId);
    await assertPromptRoute(topicC.threadId, 'GENERAL-C', { sessionId: sessionC, login: 'store', model: `openai/${gpt}` });
    await answerAndEndTurn(sessionC, 'GENERAL-C');
    await tapButton(driverC, page, routerModelB);
    await assertPromptRoute(topicC.threadId, 'OLD-PAGE-C', { sessionId: sessionC, login: 'research', model: `openrouter/${routerModelB}` });
    await answerAndEndTurn(sessionC, 'OLD-PAGE-C');

    await takeGeneralsOpenCode(driverC, topicC.threadId);
    await pickForAllTopics('OpenCode · Research', 'Research', routerModelB);
    const board = await openLimitsBoard(fakeTelegram, driverC, topicC.threadId);
    await driverC.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · openai'));
    await driverC.waitForMessageText('the page of the account the topic runs', board.message, (text) => text.endsWith('pick the model for this topic:'));
    await tapButton(driverC, board.message, gptMini);
    await assertPromptRoute(topicC.threadId, 'LIMITS-C', { sessionId: sessionC, login: 'store', model: `openai/${gptMini}` });
    await answerAndEndTurn(sessionC, 'LIMITS-C');
    assert.deepEqual(readChoices(topicC.threadId)?.openCode, { model: `openai/${gptMini}` });

    // The steps below start from topics that follow General.
    await takeGeneralsOpenCode(driverC, topicC.threadId);
    await takeGeneralsOpenCode(driverD, topicD.threadId);
  });

  it('/quit in a topic General\'s change had still to move: nothing of the old account is left, /login opens General\'s (TGC-71)', async () => {
    await pickForAllTopics('OpenCode · openai', 'openai', gpt);
    await assertPromptRoute(topicD.threadId, 'ON-STORE-D', { sessionId: sessionOfD, login: 'store', model: `openai/${gpt}` });
    await answerAndEndTurn(sessionOfD, 'ON-STORE-D');
    await pickForAllTopics('OpenCode · Research', 'Research', routerModelB);
    await driverD.sendAndAwaitReply('/quit', 'stopped');
    await assertLoginOpens(driverD, topicD.threadId, 'Research');
    assert.ok(!readPersistedState(getLayout()).openCodeOwed?.includes(getTopicKey(topicD.threadId)), 'and it waits for no move');
  });

  it('`/login` in a topic whose conversation has ended and that chose nothing itself opens the sign-in of General\'s account, not of the provider\'s login in OpenCode\'s own store (TGC-71)', async () => {
    await driverC.sendAndAwaitReply('/quit', 'stopped');
    // General's next pick leaves nothing recorded for a topic without a conversation.
    const board = await openLimitsBoard(fakeTelegram, general, generalTopicThreadId);
    await general.tapAndAwaitAnswer(board.message, board.rowData('OpenCode · Research'));
    await general.waitForMessageText('Research\'s model page for all topics', board.message, (text) => text === 'OpenCode · Research — pick the model for all topics:');
    await tapButton(general, board.message, routerModel);
    await assertOnceSaved(() => assert.equal(readPersistedState(getLayout()).topicDefaults?.openCode?.model, `openrouter/${routerModel}`));
    assert.equal(readAgent(topicC.threadId)?.openCodeProfileId, undefined, 'nothing of its own is recorded');

    await assertLoginOpens(driverC, topicC.threadId, 'Research');
  });
});
