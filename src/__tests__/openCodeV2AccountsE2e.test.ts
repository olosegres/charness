/**
 * @description OpenCode 2 accounts at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`, the bot owning a server per store, the
 * accounts of `openCodeE2e/fakeOpenCodeV2SignIns.ts`); the OpenCode 1 run is `openCodeAccountsE2e.test.ts`. Two named accounts
 * exist: «Work» (OpenAI) and «Paste» (a provider that takes a pasted code). One flow, in order:
 *
 *   boot → topic A's conversation on the default login refuses a move to «Work»
 *   → topic B, with no conversation, moves to «Work»: a server of its own starts for it
 *   → «Work» is signed out: B's messages are not sent anywhere, no other model is chosen, one pinned notice;
 *     `/compact` is answered with the same sentence, not pinned
 *   → the bot restarts: the messages are still kept
 *   → `/login`: the menu comes from the account's own server; a device code, left with `/esc`; the browser way, its callback
 *     address pasted → signed in
 *   → the next message runs, after the kept ones, each once
 *   → signed out again with the bot running: a device code signs it in, the pinned notice comes down
 *   → «Paste»: a wrong code, the right one, then an API key, whose message is deleted; the earlier login stays stored
 *   → an attempt that expires, and one whose server stops
 *   → `/disconnect openai` deletes every login of the default store: A's next message is kept until a sign-in by key, which
 *     takes the pinned notice down (a notice pinned before a bot restart stays pinned: the bot keeps it in memory only)
 *   → «Paste», signed in twice, is removed: no login is left in its store, its server stops
 *
 * The same sign-in calls on the real binary: `openCodeV2Harness/openCodeV2SignInLive.test.ts`. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { enDict } from '../i18n/en';
import { getOpenCodeV2StoreDataHome } from '../openCodeV2/storePaths';
import { createOpenCodeProfile } from '../utils/openCodeProfiles';
import { openLimitsBoard, restartCharnessWithState } from './e2e/fallbackFlowKit';
import { fakeDeviceCode, fakeSignInCode, type FakeSignInAttempt } from './openCodeE2e/fakeOpenCodeV2SignIns';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';

const defaultThreadId = 241;
const workThreadId = 242;
const defaultFolder = 'ocv2-accounts-default';
const workFolder = 'ocv2-accounts-work';
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2acc-', folders: [defaultFolder, workFolder], isServerOwned: true, isSigningIn: true });
const fakeKey = 'sk-fake-key-of-the-flow-0123456789';
let onDefault: TopicDriver;
let onWork: TopicDriver;
let workSessionId = '';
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
    createOpenCodeProfile(dataDir, 'work', 'Work', 'openai');
    createOpenCodeProfile(dataDir, 'paste', 'Paste', 'fakeai');
    flow.fake.signIns.addLogin(getStore(), 'openai');
    flow.fake.signIns.addLogin(getStore('work'), 'openai');
    onDefault = flow.createDriver(defaultThreadId);
    onWork = flow.createDriver(workThreadId);
    await flow.boot();
  });

  after(() => flow.tearDown());

  it('a conversation stays on its account; a topic without one moves, and the account runs a server of its own', async () => {
    await onDefault.sendAndAwaitReply(`/bind ${defaultFolder}`, `Bound to \`${defaultFolder}\``);
    await onDefault.sendAndAwaitReply('/opencode', 'ready in');
    // One turn: the conversation has a model, which the check before a prompt goes by on the default login.
    await answerTurn(onDefault, await flow.sendPrompt(defaultThreadId, 'FIRST-0 hello'), ['FIRST-0'], 'msg_d0', 'Hello.');
    await onDefault.sendAndAwaitReply('/accounts use Work', enDict['accounts.openCodeConversationStays']);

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
    assert.match(notice.text, /«Work» \(OpenAI\) needs signing in again: \/login/);
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(noticeMessageId));
    typeOnWork('HELD-2 and sort them');
    await flow.waitFor('the second message to be kept', () => checkIsKept('HELD-2'));
    assert.equal(listNotices(onWork).length, 1);
    assert.equal(countPrompts('HELD-'), 0, 'no request left');
    assert.equal(countModelSwitches(), switchesBefore);
    // Asked for by the person, so it is answered although the notice is up: the same sentence, not pinned.
    const compactAnswer = await onWork.sendAndAwaitReply('/compact', 'needs signing in again');
    lastSignInLineId = compactAnswer.message_id;
    assert.deepEqual([listNotices(onWork).length, listNotices(onWork).filter((message) => listPinnedIds('pinChatMessage').includes(message.message_id)).length], [2, 1]);
  });

  it('the kept messages survive a restart of the bot', async () => {
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await openLimitsBoard(flow.fakeTelegram, onWork, workThreadId);
    assert.ok(checkIsKept('HELD-1') && checkIsKept('HELD-2'));
    assert.equal(countPrompts('HELD-'), 0);
  });

  it('/login asks the account\'s own server: a device code left with /esc, then the browser way by its pasted address', async () => {
    const menu = await openSignInMenu(onWork, '/login');
    assert.deepEqual(onWork.getKeyboardLabels(menu).flat(), [
      enDict['connect.method_apiKey'],
      enDict['connect.method_chatGptBrowser'],
      '🔓 Codex browser (legacy)',
      enDict['connect.method_chatGptDevice'],
    ]);
    const device = await waitForNewMessage(onWork, fakeDeviceCode, () => void pickMethod(onWork, menu, enDict['connect.method_chatGptDevice']));
    assert.ok(device.text.includes('«Work» (OpenAI)'));
    await onWork.sendAndAwaitReply('/esc', enDict['login.cancelled']);
    await flow.waitFor('the attempt to be cancelled', () => getAttempt('chatgpt-headless').status === 'cancelled');

    const again = await openSignInMenu(onWork, '/login');
    await waitForNewMessage(onWork, 'localhost', () => void pickMethod(onWork, again, enDict['connect.method_chatGptBrowser']));
    const attempt = getAttempt('chatgpt-token-sharing');
    const address = `${flow.fake.url}/auth/callback?code=fake-code-from-the-browser&state=${attempt.id}`;
    await onWork.sendAndAwaitReply(address, 'OpenCode account «Work» signed in');
    assert.equal(attempt.status, 'complete');
  });

  it('the next message runs after the kept ones, each once', async () => {
    workSessionId = await flow.sendPrompt(workThreadId, 'NEW-3 report');
    const texts = listPromptTexts();
    const order = ['HELD-1', 'HELD-2', 'NEW-3'].map((fragment) => texts.findIndex((text) => text.includes(fragment)));
    assert.deepEqual(order, [...order].sort((one, other) => one - other), 'in the order they were written');
    assert.deepEqual(['HELD-1', 'HELD-2', 'NEW-3'].map(countPrompts), [1, 1, 1]);
    await answerTurn(onWork, workSessionId, ['HELD-1', 'HELD-2', 'NEW-3'], 'msg_w1', 'Twelve files.');
    const checkIsIn = (storeName?: string) => flow.fake.getStoreData(getStore(storeName)).sessions.some((session) => session.id === workSessionId);
    assert.deepEqual([checkIsIn('work'), checkIsIn()], [true, false], 'the conversation is in the account\'s own store');
  });

  it('signed out again while the bot runs: a device code signs the account in and takes the notice down', async () => {
    flow.fake.signIns.removeLogins(getStore('work'), 'openai');
    typeOnWork('HELD-6 one more thing');
    const notice = await onWork.waitForMessage('the notice of this outage', (message) => message.message_id > lastSignInLineId && message.text.includes('needs signing in again'));
    await flow.waitFor('the notice to be pinned', () => listPinnedIds('pinChatMessage').includes(notice.message_id));
    const menu = await openSignInMenu(onWork, '/login');
    await waitForNewMessage(onWork, fakeDeviceCode, () => void pickMethod(onWork, menu, enDict['connect.method_chatGptDevice']));
    await waitForNewMessage(onWork, 'OpenCode account «Work» signed in', () => flow.fake.signIns.approve(getAttempt('chatgpt-headless').id));
    await flow.waitFor('the notice to be unpinned', () => listPinnedIds('unpinChatMessage').includes(notice.message_id));
    const sessionId = await flow.sendPrompt(workThreadId, 'NEW-7 again');
    assert.deepEqual(['HELD-6', 'NEW-7'].map(countPrompts), [1, 1]);
    await answerTurn(onWork, sessionId, ['HELD-6', 'NEW-7'], 'msg_w2', 'Done.');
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
    await flow.waitFor('the notice to be unpinned', () => listPinnedIds('unpinChatMessage').includes(notice.message_id));
    const sessionId = await flow.sendPrompt(defaultThreadId, 'NEW-5 now');
    assert.deepEqual(['HELD-4', 'NEW-5'].map(countPrompts), [1, 1]);
    await answerTurn(onDefault, sessionId, ['HELD-4', 'NEW-5'], 'msg_d1', 'All green.');
  });

  it('removing an account signs every login of its provider out of its store and stops its server', async () => {
    assert.equal(flow.fake.signIns.listLogins(getStore('paste')).length, 2, 'precondition: signed in twice');
    assert.ok(flow.findServerPid('paste'), 'precondition: its server runs');
    const screen = await onWork.openAccounts((message) => onWork.getKeyboardData(message).flat().includes('acct_mgl'));
    const getScreen = () => flow.fakeTelegram.getMessage(screen.message_id) ?? screen;
    const tap = async (label: string) => {
      await flow.waitFor(`the button «${label}»`, () => onWork.getKeyboardLabels(getScreen()).flat().includes(label));
      await onWork.tapAndAwaitAnswer(screen, onWork.getButtonData(getScreen(), label));
    };
    await onWork.tapAndAwaitAnswer(screen, 'acct_mgl');
    // The main screen has a button of the same name, which switches: the ⚙️ one has to be drawn first.
    await onWork.waitForMessageText('⚙️', screen, (text) => text.startsWith(enDict['accounts.manageTitle']));
    await tap('OpenCode · Paste · fakeai');
    await tap('🗑 Remove');
    await tap('🗑 Yes, remove «Paste»');
    await flow.waitFor('every login to be deleted', () => flow.fake.signIns.listLogins(getStore('paste')).length === 0);
    await flow.waitFor('its server to be stopped', () => flow.findServerPid('paste') === null);
  });
});
