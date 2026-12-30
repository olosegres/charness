/**
 * @description OpenCode 2 accounts at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`, the bot owning a server per store, the
 * accounts of `openCodeE2e/fakeOpenCodeV2SignIns.ts`); the OpenCode 1 run is `openCodeAccountsE2e.test.ts`. Two named accounts
 * exist: «Work» (OpenAI) and «Paste» (a provider that takes a pasted code). One flow, in order:
 *
 *   boot → topic A answers on the default login; topic B, with no conversation, moves to «Work»: a server of its own starts for it
 *     (a conversation that goes along to another account: `openCodeV2MoveE2e.test.ts`)
 *   → «Work» is signed out: B's messages are not sent anywhere, no other model is chosen, one pinned notice with a
 *     sign-in button; `/compact` is answered with the same sentence, not pinned
 *   → the bot restarts: the messages are still kept, the notice's button still works and no second notice comes
 *   → `/login`: the menu comes from the account's own server; a device code, left with `/esc`; the browser way, its callback
 *     address pasted → signed in
 *   → the kept messages go by themselves, each once, with no «continue»
 *   → a turn is refused by the provider with the bot running: the notice's button, a device code → the agent is told to
 *     continue once; the button, tapped again, is out of date
 *   → «Paste»: a wrong code, the right one, then an API key, whose message is deleted; the earlier login stays stored
 *   → an attempt that expires, and one whose server stops
 *   → `/disconnect openai` deletes every login of the default store: A's next message is kept until a sign-in by key, which
 *     takes the pinned notice down and sends it
 *   → «Paste», signed in twice, is removed: no login is left in its store, its server stops
 *   → ➕ an account that runs Claude Code: its name, then which of the bot's Claude accounts pays; B's conversation goes on there
 *   → Claude Code says in the middle that this Claude account is signed out: one pinned notice; once it is signed in
 *     again the notice comes down and the topic goes on; signed in with an API key instead, which OpenCode may not spend: a message is
 *     held, and restarts of the bot say nothing until the subscription is back
 *   → its limit is used up: the Claude account is marked, and the OpenCode account's models show it
 *   → that account is removed: B's conversation is kept, its next message waits until a model is picked again
 *   → a topic quit while it waits for a sign-in: the notice loses its button and its promise, and nothing is sent after
 *
 * The same calls on the real binary: `openCodeV2Harness/openCodeV2SignInLive.test.ts`, `openCodeV2Harness/openCodeV2ClaudeAgentLive.test.ts`.
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { accountLoadSnapshotFileName } from '../accountLoad/snapshot';
import { enDict } from '../i18n/en';
import { getOpenCodeV2StoreDataHome } from '../openCodeV2/storePaths';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { readLinkedClaudeAccount } from '../utils/claudeAgentAccounts';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { createOpenCodeProfile, listOpenCodeProfiles } from '../utils/openCodeProfiles';
import { assertOnceSaved, getAccountConfigDir, openLimitsBoard, readPersistedState, restartCharnessWithState } from './e2e/fallbackFlowKit';
import { fakeClaudeLoginFileName } from './jiraE2e/fakeClaudeContract';
import { fakeDeviceCode, fakeSignInCode, type FakeSignInAttempt } from './openCodeE2e/fakeOpenCodeV2SignIns';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';

const defaultThreadId = 241;
const workThreadId = 242;
const defaultFolder = 'ocv2-accounts-default';
const workFolder = 'ocv2-accounts-work';
const flow = new OpenCodeV2Flow({
  prefix: 'charness-ocv2acc-',
  folders: [defaultFolder, workFolder],
  isServerOwned: true,
  isSigningIn: true,
  models: [{ providerID: 'openai', id: 'gpt-5.4', name: 'GPT-5.4' }, { providerID: claudeAgentProviderId, id: 'haiku', name: 'Haiku' }, { providerID: claudeAgentProviderId, id: 'opus', name: 'Opus' }],
});
/** One of the bot's Claude accounts, signed in with a subscription. */
const claudeAccount = 'subscription';
const claudeAgentLabel = 'Claude here';
const fakeKey = 'sk-fake-key-of-the-flow-0123456789';
let onDefault: TopicDriver;
let onWork: TopicDriver;
let workSessionId = '';
/** The id of the account that runs Claude Code. */
let claudeAgentStore = '';
let noticeMessageId = 0;
/** The answer to `/compact`, the last line of that outage about the sign-in. */
let lastSignInLineId = 0;

const getStore = (name?: string) => getOpenCodeV2StoreDataHome(flow.getLayout().dataDir, name);
const getAttempt = (methodId: string, provider = 'openai'): FakeSignInAttempt => {
  const attempt = flow.fake.signIns.listAttempts().filter((entry) => entry.methodId === methodId && entry.provider === provider).at(-1);
  assert.ok(attempt, `an attempt of ${methodId}`);
  return attempt;
};
const listNotices = (topic: TopicDriver) => topic.listMessages().filter((message) => message.text.includes('needs signing in again'));
const listPinnedIds = (method: 'pinChatMessage' | 'unpinChatMessage') => flow.fakeTelegram.calls.filter((call) => call.method === method).map((call) => call.payload.message_id);
const listPromptTexts = () => flow.listPrompts().map((prompt) => prompt.text);
const signInButton = enDict['accounts.signInAgainButton'];
const promiseLine = enDict['apiRetry.goesOnAfterSignIn'];
const continueNudge = enDict['apiRetry.continueNudge'];
/** How many messages carry `fragment`: one posted again under its id is the same message to the server. */
const countPrompts = (fragment: string) => new Set(flow.listPrompts().filter((prompt) => prompt.text.includes(fragment)).map((prompt) => prompt.id)).size;
/** The posts of `fragment` that asked the server for a turn. */
const listTurnAsks = (fragment: string) => flow.fake.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/prompt') && JSON.stringify(request.body).includes(fragment) && !JSON.stringify(request.body).includes('"resume":false'));
const countModelSwitches = () => flow.fake.requests.filter((request) => request.method === 'POST' && /^\/api\/session\/[^/]+\/model$/.test(request.path)).length;

/** Whether the bot has on disk a prompt it keeps for the next one that carries `text`. */
function checkIsKept(text: string): boolean {
  const directory = path.join(flow.getLayout().dataDir, 'opencode2', 'prompts');
  return fs.existsSync(directory) && fs.readdirSync(directory, { withFileTypes: true }).some((entry) => entry.isFile() && fs.readFileSync(path.join(directory, entry.name), 'utf8').includes(text));
}

/** The method menu a sign-in command answers with. */
async function openSignInMenu(topic: TopicDriver, command: string): Promise<FakeTelegramMessage> {
  const messagesBefore = topic.listMessages().length;
  flow.fakeTelegram.pushOperatorMessage(topic === onWork ? workThreadId : defaultThreadId, command);
  return topic.waitForMessage(`the method menu of ${command}`, (message) => topic.listMessages().indexOf(message) >= messagesBefore && topic.getKeyboardLabels(message).flat().some((label) => label.startsWith('🔑')));
}

async function pickMethod(topic: TopicDriver, menu: FakeTelegramMessage, label: string): Promise<void> {
  await topic.tapAndAwaitAnswer(menu, topic.getButtonData(menu, label));
}

async function waitForNewMessage(topic: TopicDriver, fragment: string, act: () => void): Promise<FakeTelegramMessage> {
  const newest = Math.max(0, ...topic.listMessages().map((message) => message.message_id));
  act();
  return topic.waitForMessage(`«${fragment}»`, (message) => message.message_id > newest && message.text.includes(fragment));
}

/** Tap the notice's sign-in button: the menu of the account it asks for. */
async function tapSignInButton(topic: TopicDriver, notice: FakeTelegramMessage): Promise<FakeTelegramMessage> {
  const newest = Math.max(0, ...topic.listMessages().map((message) => message.message_id));
  await topic.tapAndAwaitAnswer(notice, topic.getButtonData(notice, signInButton));
  return topic.waitForMessage('the method menu', (message) => message.message_id > newest && topic.getKeyboardLabels(message).flat().some((label) => label.startsWith('🔑')));
}

/** The notice has lost its button and is unpinned. */
async function assertNoticeRetired(noticeId: number): Promise<void> {
  await flow.waitFor('the notice to be unpinned', () => listPinnedIds('unpinChatMessage').includes(noticeId));
  await flow.waitFor('its button to be taken away', () => (flow.fakeTelegram.getMessage(noticeId)?.reply_markup?.inline_keyboard ?? []).length === 0);
}

/** `claude auth login` of the Claude account: `auth status` answers by the one file, whether it is a new sign-in is told by the other. */
function signInClaudeAccount(refreshToken: string): void {
  const configDir = getAccountConfigDir(flow.getLayout(), claudeAccount);
  fs.writeFileSync(path.join(configDir, fakeClaudeLoginFileName), JSON.stringify({ method: 'claudeai' }));
  fs.writeFileSync(path.join(configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { refreshToken } }), { mode: 0o600 });
}

/** Restart the bot, `whileDown` in between, until it has looked at its start which accounts are signed in. */
async function restartBot(whileDown: Parameters<typeof restartCharnessWithState>[3] = () => {}): Promise<void> {
  let stoppedAtMs = 0;
  flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (persisted) => {
    stoppedAtMs = Date.now();
    whileDown(persisted);
  }));
  const snapshotPath = path.join(flow.getLayout().dataDir, accountLoadSnapshotFileName);
  // The same step of the start writes it, after that look.
  await flow.waitFor('the start to look at the accounts', () => fs.existsSync(snapshotPath) && fs.statSync(snapshotPath).mtimeMs > stoppedAtMs);
  // Not a screen of the accounts: opening one asks whether they are signed in.
  await onWork.sendAndAwaitReply('/version', 'Charness');
}

/** The `/accounts` screen, tapped through by its buttons' names. */
async function openAccountsScreen() {
  const screen = await onWork.openAccounts((message) => onWork.getKeyboardData(message).flat().includes('acct_mgl'));
  const getScreen = () => flow.fakeTelegram.getMessage(screen.message_id) ?? screen;
  const tap = async (label: string) => {
    await flow.waitFor(`the button «${label}»`, () => onWork.getKeyboardLabels(getScreen()).flat().includes(label));
    await onWork.tapAndAwaitAnswer(screen, onWork.getButtonData(getScreen(), label));
  };
  return { screen, tap };
}

async function removeAccount(title: string, label: string): Promise<void> {
  const { screen, tap } = await openAccountsScreen();
  await onWork.tapAndAwaitAnswer(screen, 'acct_mgl');
  // The main screen has a button of the same name, which switches: the ⚙️ one has to be drawn first.
  await onWork.waitForMessageText('⚙️', screen, (text) => text.startsWith(enDict['accounts.manageTitle']));
  await tap(title);
  await tap('🗑 Remove');
  await tap(`🗑 Yes, remove «${label}»`);
}

const typeOnWork = (text: string) => flow.fakeTelegram.pushOperatorMessage(workThreadId, text);

/** Play the answer of a turn that took `texts` in. */
async function answerTurn(topic: TopicDriver, sessionId: string, texts: readonly string[], messageId: string, answer: string): Promise<void> {
  for (const text of texts) flow.deliver(sessionId, text);
  flow.say(sessionId, messageId, answer);
  await topic.waitForMessage(`«${answer}»`, (message) => message.text.includes(answer));
  await flow.endTurn(sessionId);
}

describe('OpenCode 2 accounts end to end: built charness, fake Bot API, a stand-in server per store', () => {
  before(async () => {
    await flow.setUp();
    const { dataDir } = flow.getLayout();
    createClaudeProfileLayout({ dataDir, name: claudeAccount, homeClaudeDir: path.join(flow.getLayout().instanceHome, '.claude') });
    signInClaudeAccount('fake-refresh-token-of-the-first-sign-in');
    createOpenCodeProfile(dataDir, 'work', 'Work', 'openai');
    createOpenCodeProfile(dataDir, 'paste', 'Paste', 'fakeai');
    flow.fake.signIns.addLogin(getStore(), 'openai');
    flow.fake.signIns.addLogin(getStore('work'), 'openai');
    onDefault = flow.createDriver(defaultThreadId);
    onWork = flow.createDriver(workThreadId);
    await flow.boot();
  });

  after(() => flow.tearDown());

  it('a topic with no conversation moves to an account, which runs a server of its own', async () => {
    await onDefault.sendAndAwaitReply(`/bind ${defaultFolder}`, `Bound to \`${defaultFolder}\``);
    await onDefault.sendAndAwaitReply('/opencode', 'ready in');
    // One turn: the conversation has a model, which the check before a prompt goes by on the default login.
    await answerTurn(onDefault, await flow.sendPrompt(defaultThreadId, 'FIRST-0 hello'), ['FIRST-0'], 'msg_d0', 'Hello.');

    await onWork.sendAndAwaitReply(`/bind ${workFolder}`, `Bound to \`${workFolder}\``);
    await onWork.sendAndAwaitReply('/opencode', 'ready in');
    await onWork.sendAndAwaitReply('/quit', 'OpenCode');
    await onWork.sendAndAwaitReply('/accounts use Work', 'Work');
    await onWork.sendAndAwaitReply('/opencode', 'ready in');
    const workPid = flow.findServerPid('work');
    assert.ok(workPid, 'the account has a server');
    assert.notEqual(workPid, flow.findServerPid(), 'its own');
  });

  it('a signed-out account: nothing is sent, no other model is chosen, one pinned notice per outage', async () => {
    flow.fake.signIns.removeLogins(getStore('work'), 'openai');
    const switchesBefore = countModelSwitches();
    typeOnWork('HELD-1 count the files');
    const notice = await onWork.waitForMessage('the notice', (message) => message.text.includes('needs signing in again'));
    noticeMessageId = notice.message_id;
    assert.equal(notice.text, `⚠️ «Work» (OpenAI) needs signing in again.\n${promiseLine}`);
    assert.deepEqual(onWork.getKeyboardLabels(notice), [[signInButton]]);
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(noticeMessageId));
    typeOnWork('HELD-2 and sort them');
    await flow.waitFor('the second message to be kept', () => checkIsKept('HELD-2'));
    assert.equal(listNotices(onWork).length, 1);
    assert.equal(countPrompts('HELD-'), 0, 'no request left');
    assert.equal(countModelSwitches(), switchesBefore);
    // Asked for by the person, so it is answered although the notice is up: the same sentence, not pinned.
    const compactAnswer = await onWork.sendAndAwaitReply('/compact', 'needs signing in again');
    assert.ok(!compactAnswer.text.includes(promiseLine), 'the compaction itself does not go on');
    lastSignInLineId = compactAnswer.message_id;
    assert.deepEqual([listNotices(onWork).length, listNotices(onWork).filter((message) => listPinnedIds('pinChatMessage').includes(message.message_id)).length], [2, 1]);
  });

  it('the kept messages and the wait survive a restart of the bot: the old notice\'s button still works', async () => {
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await openLimitsBoard(flow.fakeTelegram, onWork, workThreadId);
    assert.ok(checkIsKept('HELD-1') && checkIsKept('HELD-2'));
    assert.equal(countPrompts('HELD-'), 0);
    const notice = flow.fakeTelegram.getMessage(noticeMessageId);
    assert.ok(notice);
    const menu = await tapSignInButton(onWork, notice);
    assert.ok(menu.text.includes('«Work» (OpenAI)'), menu.text);
    assert.deepEqual(listNotices(onWork).filter((message) => message.message_id > lastSignInLineId), [], 'no second notice');
  });

  it('/login asks the account\'s own server: a device code left with /esc, then the browser way by its pasted address', async () => {
    const menu = await openSignInMenu(onWork, '/login');
    assert.deepEqual(onWork.getKeyboardLabels(menu).flat(), [
      enDict['connect.method_apiKey'],
      enDict['connect.method_chatGptBrowser'],
      '🔓 Codex browser (legacy)',
      enDict['connect.method_chatGptDevice'],
    ]);
    assert.match(menu.text, /\n🔓 Codex browser \(legacy\): /, 'every way is explained');
    const device = await waitForNewMessage(onWork, fakeDeviceCode, () => void pickMethod(onWork, menu, enDict['connect.method_chatGptDevice']));
    assert.ok(device.text.includes('«Work» (OpenAI)'));
    await onWork.sendAndAwaitReply('/esc', enDict['login.cancelled']);
    await flow.waitFor('the attempt to be cancelled', () => getAttempt('chatgpt-headless').status === 'cancelled');

    const again = await openSignInMenu(onWork, '/login');
    await waitForNewMessage(onWork, 'localhost', () => void pickMethod(onWork, again, enDict['connect.method_chatGptBrowser']));
    const attempt = getAttempt('chatgpt-token-sharing');
    const address = `${flow.fake.url}/auth/callback?code=fake-code-from-the-browser&state=${attempt.id}`;
    const confirmation = await onWork.sendAndAwaitReply(address, 'OpenCode account «Work» signed in');
    assert.equal(attempt.status, 'complete');
    const resuming = await onWork.waitForMessage('«Resuming»', (message) => message.text === enDict['apiRetry.resuming']);
    assert.ok(resuming.message_id > confirmation.message_id, 'said under the confirmation');
    await assertNoticeRetired(noticeMessageId);
  });

  it('the kept messages go by themselves after the sign-in, each once and with nothing of the bot\'s own', async () => {
    await flow.waitFor('the last kept message to ask for a turn', () => listTurnAsks('HELD-2').length === 1);
    workSessionId = flow.listPrompts().find((prompt) => prompt.text.includes('HELD-1'))?.sessionId ?? '';
    const texts = listPromptTexts();
    assert.ok(texts.findIndex((text) => text.includes('HELD-1')) < texts.findIndex((text) => text.includes('HELD-2')), 'in the order they were written');
    assert.deepEqual(['HELD-1', 'HELD-2'].map(countPrompts), [1, 1]);
    assert.deepEqual(listTurnAsks('HELD-1'), [], 'the last one alone starts the turn');
    assert.equal(countPrompts(continueNudge), 0);
    await answerTurn(onWork, workSessionId, ['HELD-1', 'HELD-2'], 'msg_w1', 'Twelve files.');
    const checkIsIn = (storeName?: string) => flow.fake.getStoreData(getStore(storeName)).sessions.some((session) => session.id === workSessionId);
    assert.deepEqual([checkIsIn('work'), checkIsIn()], [true, false], 'the conversation is in the account\'s own store');
  });

  it('a turn refused while the bot runs: the notice\'s button signs the account in, and the agent is told to continue once', async () => {
    const sessionId = await flow.beginTurn(workThreadId, 'TURN-6 one more thing');
    const newest = Math.max(0, ...onWork.listMessages().map((message) => message.message_id));
    flow.fake.signIns.removeLogins(getStore('work'), 'openai');
    await flow.endTurn(sessionId, 'failed', { type: 'provider.auth', message: 'Request failed: 400' });
    const notice = await onWork.waitForMessage('the notice of this outage', (message) => message.message_id > newest && message.text.includes('needs signing in again'));
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(notice.message_id));
    assert.equal(notice.text, `⚠️ «Work» (OpenAI) needs signing in again.\n${promiseLine}`);
    const buttonData = onWork.getButtonData(notice, signInButton);

    const menu = await tapSignInButton(onWork, notice);
    await waitForNewMessage(onWork, fakeDeviceCode, () => void pickMethod(onWork, menu, enDict['connect.method_chatGptDevice']));
    assert.equal(countPrompts(continueNudge), 0, 'nothing goes on before the sign-in');
    await waitForNewMessage(onWork, enDict['apiRetry.resuming'], () => flow.fake.signIns.approve(getAttempt('chatgpt-headless').id));
    await assertNoticeRetired(notice.message_id);
    assert.ok(flow.fakeTelegram.getMessage(notice.message_id)?.text.endsWith(promiseLine), 'the topic did what the notice promised');
    await flow.waitFor('the agent to be told to continue', () => countPrompts(continueNudge) === 1);
    assert.equal(await onWork.tapAndAwaitAnswer(notice, buttonData), enDict['apiRetry.signInButtonOutdated']);
    await answerTurn(onWork, sessionId, [continueNudge], 'msg_w2', 'Done.');
    assert.equal(countPrompts(continueNudge), 1);
  });

  it('a pasted code: a wrong one ends the sign-in, the right one signs in; an API key leaves the older login stored', async () => {
    const menu = await openSignInMenu(onWork, '/accounts login Paste');
    assert.deepEqual(onWork.getKeyboardLabels(menu).flat(), [enDict['connect.method_apiKey'], '🔓 Fake account']);
    await waitForNewMessage(onWork, 'paste the code', () => void pickMethod(onWork, menu, '🔓 Fake account'));
    await onWork.sendAndAwaitReply('wrong-code-0001', 'the code was not accepted');
    assert.deepEqual(flow.fake.signIns.listLogins(getStore('paste')), []);

    const second = await openSignInMenu(onWork, '/accounts login Paste');
    await waitForNewMessage(onWork, 'paste the code', () => void pickMethod(onWork, second, '🔓 Fake account'));
    await onWork.sendAndAwaitReply(fakeSignInCode, 'OpenCode account «Paste» signed in');

    const third = await openSignInMenu(onWork, '/accounts login Paste');
    await waitForNewMessage(onWork, '«Paste»', () => void pickMethod(onWork, third, enDict['connect.method_apiKey']));
    const keyMessageId = typeOnWork(fakeKey);
    await onWork.waitForMessage('the key confirmation', (message) => message.text.includes('· API key'));
    await flow.waitFor('the key message to be deleted', () => flow.fakeTelegram.calls.some((call) => call.method === 'deleteMessage' && call.payload.message_id === keyMessageId));
    assert.deepEqual(flow.fake.signIns.listLogins(getStore('paste')).map((login) => [login.methodId, login.isActive]), [['fake-oauth', false], ['key', true]]);
  });

  it('an attempt that expires and one whose server stops both end with the failure line', async () => {
    const failureLine = 'was not signed in';
    flow.fake.signIns.setAttemptLifetime(1_500);
    const menu = await openSignInMenu(onWork, '/login');
    await waitForNewMessage(onWork, failureLine, () => void pickMethod(onWork, menu, enDict['connect.method_chatGptDevice']));

    flow.fake.signIns.setAttemptLifetime(10 * 60_000);
    const again = await openSignInMenu(onWork, '/login');
    await waitForNewMessage(onWork, fakeDeviceCode, () => void pickMethod(onWork, again, enDict['connect.method_chatGptDevice']));
    const workPid = flow.findServerPid('work');
    assert.ok(workPid);
    await waitForNewMessage(onWork, failureLine, () => {
      flow.fake.signIns.dropAttempts();
      flow.killServer(workPid);
    });
  });

  it('/disconnect deletes every login of the default store; its topic keeps the next message until a sign-in by key', async () => {
    flow.fake.signIns.addLogin(getStore(), 'openai', 'key');
    await onDefault.sendAndAwaitReply('/disconnect openai', 'removed');
    assert.deepEqual(flow.fake.signIns.listLogins(getStore()), []);
    flow.fakeTelegram.pushOperatorMessage(defaultThreadId, 'HELD-4 and the tests');
    const notice = await onDefault.waitForMessage('the notice', (message) => message.text.includes('needs signing in again'));
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(notice.message_id));
    // The store does not answer alone for this provider, so the message was posted starting nothing, then taken back.
    assert.deepEqual(listTurnAsks('HELD-4'), []);
    assert.deepEqual(flow.fake.inbox.filter((item) => item.text.includes('HELD-4')), []);

    const menu = await openSignInMenu(onDefault, '/login');
    await waitForNewMessage(onDefault, 'API key', () => void pickMethod(onDefault, menu, enDict['connect.method_apiKey']));
    await onDefault.sendAndAwaitReply(fakeKey, '· API key');
    await assertNoticeRetired(notice.message_id);
    await flow.waitFor('the kept message to ask for a turn', () => listTurnAsks('HELD-4').length === 1);
    const sessionId = flow.listPrompts().find((prompt) => prompt.text.includes('HELD-4'))?.sessionId ?? '';
    assert.equal(countPrompts('HELD-4'), 1);
    await answerTurn(onDefault, sessionId, ['HELD-4'], 'msg_d1', 'All green.');
  });

  it('removing an account signs every login of its provider out of its store and stops its server', async () => {
    assert.equal(flow.fake.signIns.listLogins(getStore('paste')).length, 2, 'precondition: signed in twice');
    assert.ok(flow.findServerPid('paste'), 'precondition: its server runs');
    await removeAccount('OpenCode · Paste · fakeai', 'Paste');
    await flow.waitFor('every login to be deleted', () => flow.fake.signIns.listLogins(getStore('paste')).length === 0);
    await flow.waitFor('its server to be stopped', () => flow.findServerPid('paste') === null);
  });

  it('➕ an account that runs Claude Code: its name, then which Claude account pays; the conversation goes on there', async () => {
    const { screen, tap } = await openAccountsScreen();
    await onWork.tapAndAwaitAnswer(screen, 'acct_addmenu');
    await tap('OpenCode · Claude Agent');
    await onWork.waitForMessage('the name prompt', (message) => message.message_id > screen.message_id && message.text.startsWith('➕ Name for the new Claude Agent account'));
    const question = await waitForNewMessage(onWork, `Which Claude account should «${claudeAgentLabel}» use?`, () => typeOnWork(claudeAgentLabel));
    const row = onWork.getKeyboardLabels(question).flat().find((label) => label.startsWith(claudeAccount));
    assert.match(row ?? '', / · Max$/);
    const ready = await waitForNewMessage(onWork, `«${claudeAgentLabel}» is ready`, () => void onWork.tapAndAwaitAnswer(question, onWork.getButtonData(question, row ?? '')));
    assert.ok(ready.text.includes(`Claude account «${claudeAccount}» (Max)`), ready.text);
    claudeAgentStore = listOpenCodeProfiles(flow.getLayout().dataDir).find(({ label }) => label === claudeAgentLabel)?.id ?? '';
    assert.equal(readLinkedClaudeAccount(getStore(claudeAgentStore)), claudeAccount);

    await onWork.sendAndAwaitReply(`/accounts use ${claudeAgentLabel}`, claudeAgentLabel);
    const sessionId = await flow.sendPrompt(workThreadId, 'CLAUDE-1 go on');
    assert.equal(sessionId, workSessionId, 'the same conversation');
    const session = flow.fake.getStoreData(getStore(claudeAgentStore)).sessions.find(({ id }) => id === sessionId);
    assert.deepEqual([session?.model?.providerID, session?.model?.id], [claudeAgentProviderId, 'opus']);
    await answerTurn(onWork, sessionId, ['CLAUDE-1'], 'msg_c1', 'On Claude now.');
  });

  it('Claude Code says that the Claude account is signed out: one pinned notice, and the topic goes on once it is signed in again', async () => {
    const sessionId = await flow.beginTurn(workThreadId, 'CLAUDE-2 and more');
    const notice = await waitForNewMessage(onWork, 'needs signing in again', () => void flow.endTurn(sessionId, 'failed', {
      type: 'provider.unknown', message: 'Claude Code is not logged in. Run `CLAUDE_CONFIG_DIR="/srv/claude/work" claude auth login` in a terminal.',
    }));
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(notice.message_id));
    assert.ok(!onWork.listMessages().some((message) => message.text.includes('claude auth login')), 'no command for a terminal');
    typeOnWork('CLAUDE-3 meanwhile');
    await flow.waitFor('the message to be kept', () => checkIsKept('CLAUDE-3'));
    const nudgesBefore = countPrompts(continueNudge);
    signInClaudeAccount('fake-refresh-token-of-a-new-sign-in');
    // The screen asks every Claude account whether it is signed in.
    await openAccountsScreen();
    await assertNoticeRetired(notice.message_id);
    await flow.waitFor('the agent to be told to continue', () => countPrompts(continueNudge) === nudgesBefore + 1);
    assert.equal(countPrompts('CLAUDE-3'), 1, 'the kept message goes with it');
    await answerTurn(onWork, sessionId, ['CLAUDE-3', continueNudge], 'msg_c2', 'Back.');
  });

  it('the Claude account is signed in while the bot is down: a start without it changes nothing, the start after it goes on once', async () => {
    const sessionId = await flow.beginTurn(workThreadId, 'CLAUDE-4 and the rest');
    const notice = await waitForNewMessage(onWork, 'needs signing in again', () => void flow.endTurn(sessionId, 'failed', {
      type: 'provider.unknown', message: 'Claude Code is not logged in. Run `CLAUDE_CONFIG_DIR="/srv/claude/work" claude auth login` in a terminal.',
    }));
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(notice.message_id));
    const nudgesBefore = countPrompts(continueNudge);
    await restartBot();
    assert.equal(countPrompts(continueNudge), nudgesBefore, 'nobody signed in');
    assert.equal(flow.fakeTelegram.getMessage(notice.message_id)?.reply_markup?.inline_keyboard?.length, 1, 'the button is still there');
    await restartBot(({ claudeProfiles }) => {
      signInClaudeAccount('fake-refresh-token-of-a-sign-in-while-away');
      // The scan of the accounts at the start is often ahead of the restored topics: by then nothing is left that says the account was refused.
      const record = claudeProfiles?.[claudeAccount];
      assert.ok(record?.authRefusal, 'precondition');
      delete record.authRefusal;
    });
    await flow.waitFor('the agent to be told to continue', () => countPrompts(continueNudge) === nudgesBefore + 1);
    await assertNoticeRetired(notice.message_id);
    await answerTurn(onWork, sessionId, [continueNudge], 'msg_c4', 'Back once more.');
  });

  it('the Claude account is signed in with an API key: a message is held, two restarts say nothing more, and with the subscription back it goes, alone', async () => {
    const configDir = getAccountConfigDir(flow.getLayout(), claudeAccount);
    fs.writeFileSync(path.join(configDir, fakeClaudeLoginFileName), JSON.stringify({ method: 'console' }));
    await openAccountsScreen();
    const checkIsPaidPerUse = () => readPersistedState(flow.getLayout()).claudeProfiles?.[claudeAccount]?.billing === 'api';
    await flow.waitFor('the account to be known as paid per use', checkIsPaidPerUse);
    const listResumed = () => onWork.listMessages().filter((message) => message.text === enDict['apiRetry.resuming']);
    const resumedBefore = listResumed().length;
    const nudgesBefore = countPrompts(continueNudge);
    const notice = await waitForNewMessage(onWork, 'needs signing in again', () => void typeOnWork('KEPT-7 and this'));
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(notice.message_id));
    const noticesBefore = listNotices(onWork).length;
    await restartBot();
    await restartBot();
    assert.deepEqual([listNotices(onWork).length, listResumed().length], [noticesBefore, resumedBefore], 'nobody signed in, so the topic is told nothing');
    assert.ok(checkIsPaidPerUse(), 'precondition');

    signInClaudeAccount('fake-refresh-token-of-the-subscription-again');
    await openAccountsScreen();
    await flow.waitFor('the held message to be sent', () => countPrompts('KEPT-7') === 1);
    await assertNoticeRetired(notice.message_id);
    await onWork.waitForMessage('«Resuming»', () => listResumed().length === resumedBefore + 1);
    assert.deepEqual([listNotices(onWork).length, countPrompts(continueNudge)], [noticesBefore, nudgesBefore], 'no second notice, and nothing of the bot\'s own is sent');
    await answerTurn(onWork, workSessionId, ['KEPT-7'], 'msg_c5', 'On the subscription.');
  });

  it('the subscription is used up through OpenCode: the Claude account itself is limited, and the OpenCode account shows it for every model', async () => {
    await onDefault.sendAndAwaitReply(`/accounts use ${claudeAgentLabel}`, claudeAgentLabel);
    const sessionId = await flow.beginTurn(defaultThreadId, 'LIMIT-1 hello');
    await waitForNewMessage(onDefault, 'Usage limit reached', () => void flow.endTurn(sessionId, 'failed', {
      type: 'provider.quota', message: "You've hit your session limit", retryAfterMs: 3 * 60 * 60_000,
    }));
    await assertOnceSaved(() => {
      const { claudeProfiles, openCodeModelLimits } = readPersistedState(flow.getLayout());
      assert.ok(Date.parse(claudeProfiles?.[claudeAccount]?.limitedUntil ?? '') > Date.now(), JSON.stringify(claudeProfiles));
      assert.deepEqual(openCodeModelLimits ?? {}, {}, 'kept once, with the account that is used up');
    });
    // The Claude account's own row says it too; here it is the one of the OpenCode account.
    const checkIsShownLimited = (text: string, accountName: string) => new RegExp(`${accountName} [^\\n]*(\\n {4}[^\\n]*)*⛔ at its limit until`).test(text);
    const { message: board } = await openLimitsBoard(flow.fakeTelegram, onWork, workThreadId);
    assert.ok(checkIsShownLimited(board.text, claudeAgentLabel), board.text);
    // The other topic runs on that account.
    const { screen, tap } = await openAccountsScreen();
    assert.ok(checkIsShownLimited(screen.text, `✓ ${claudeAgentLabel}`), screen.text);
    await tap(`✓ OpenCode · ${claudeAgentLabel} · ${claudeAgentProviderId}`);
    const page = await onWork.waitForMessage('the models', (message) => message.message_id === screen.message_id && onWork.getKeyboardLabels(message).flat().some((label) => label.includes('⛔')));
    assert.ok(onWork.getKeyboardLabels(page).flat().some((label) => /opus.*⛔/.test(label)), JSON.stringify(onWork.getKeyboardLabels(page)));
    // The work goes on elsewhere, so the wait is over.
    await onDefault.sendAndAwaitReply('/model openai/gpt-5.4', 'gpt-5.4');
  });

  it('that account is removed: the conversation is kept, and its next message waits until a model is picked again', async () => {
    await removeAccount(`OpenCode · ${claudeAgentLabel} · ${claudeAgentProviderId}`, claudeAgentLabel);
    await flow.waitFor('its server to be stopped', () => flow.findServerPid(claudeAgentStore) === null);
    const notice = await waitForNewMessage(onWork, 'pick a model again', () => typeOnWork('CLAUDE-5 who answers'));
    assert.equal(notice.text, `⚠️ Your model claude-agent/opus is not available any more — pick a model again: /model\n${enDict['apiRetry.messagesKept']}`);
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(notice.message_id));
    assert.deepEqual(listTurnAsks('CLAUDE-5'), []);
    await onWork.sendAndAwaitReply('/model openai/gpt-5.4', 'gpt-5.4');
    const sessionId = await flow.sendPrompt(workThreadId, 'CLAUDE-6 now');
    assert.equal(sessionId, workSessionId, 'the same conversation');
    assert.deepEqual(['CLAUDE-5', 'CLAUDE-6'].map(countPrompts), [1, 1]);
    await answerTurn(onWork, sessionId, ['CLAUDE-5', 'CLAUDE-6'], 'msg_c3', 'Here I am.');
    await flow.waitFor('the notice to be unpinned', () => listPinnedIds('unpinChatMessage').includes(notice.message_id));
  });

  it('a topic quit while it waits for a sign-in loses the button and the promise, and nothing is sent after the sign-in', async () => {
    flow.fake.signIns.removeLogins(getStore(), 'openai');
    const newest = Math.max(0, ...onWork.listMessages().map((message) => message.message_id));
    typeOnWork('HELD-9 never mind');
    const notice = await onWork.waitForMessage('the notice', (message) => message.message_id > newest && message.text.includes('needs signing in again'));
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(notice.message_id));
    const firstLine = notice.text.split('\n')[0];
    await onWork.sendAndAwaitReply('/quit', 'OpenCode');
    await assertNoticeRetired(notice.message_id);
    assert.equal(flow.fakeTelegram.getMessage(notice.message_id)?.text, firstLine);

    const menu = await openSignInMenu(onDefault, '/login');
    await waitForNewMessage(onDefault, 'API key', () => void pickMethod(onDefault, menu, enDict['connect.method_apiKey']));
    const promptsBefore = flow.listPrompts().length;
    await onDefault.sendAndAwaitReply(fakeKey, '· API key');
    // A barrier: what the sign-in would send is out ahead of a later command's answer.
    await openLimitsBoard(flow.fakeTelegram, onWork, workThreadId);
    assert.equal(flow.listPrompts().length, promptsBefore);
    assert.ok(!onWork.listMessages().some((message) => message.message_id > notice.message_id && message.text === enDict['apiRetry.resuming']));
  });
});
