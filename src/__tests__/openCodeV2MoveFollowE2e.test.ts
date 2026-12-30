/**
 * @description OpenCode 2 conversations that go to another account with General's choice, onto an account nobody is signed in to, and
 * conversations two topics share, at PROCESS level (`openCodeE2e/openCodeV2MoveKit.ts`); a topic's own picks and the limit move are
 * `openCodeV2MoveE2e.test.ts`. One flow, in order:
 *
 *   boot → General picks «Work»: a topic waiting for a limit goes on there at once; a sleeping one and an idle one go with their next
 *     message, an album and a message typed right after it in order; a working one after its turn; one with its own choice stays
 *   → General changes twice in a row: a topic goes to the last choice and never to the one between
 *   → General changes and the bot restarts: the topic goes with its next message all the same
 *   → «Idle», with nobody signed in: a conversation on another provider's model goes there, its message is kept with one notice and
 *     nothing is asked of a model; after the sign-in a model of the account answers, also where the wanted one is not offered
 *   → General on «Idle», signed out since: a topic that follows goes there with its next message, and gets the notice
 *   → on the signed-out account a model of a provider that needs no sign-in, picked with `/model`, answers without a notice, over a
 *     restart too; a model of a third provider, signed out: its notice, whose button opens its ways, the message goes after that sign-in
 *   → two topics on one conversation: both on General's account; one with its own choice, each wake brings it there; both written to
 *     at the same moment, every turn is in the one live copy; one works while the other names another account and the bot
 *     restarts: the turn ends where it is
 *   → General changes while topics wait for a sign-in: those that follow it go on there; `/new` while the bot tells such a topic of the
 *     move: nothing it was stopped at is sent any more
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { enDict } from '../i18n/en';
import { assertOnceSaved } from './e2e/fallbackFlowKit';
import { getRung, getTopicKey, keylessModel, mainModel, miniModel, OpenCodeV2MoveFlow, otherModel, signInWords, type MoveTopic, type StoreName } from './openCodeE2e/openCodeV2MoveKit';
import { generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';

const asleepTopic: MoveTopic = { threadId: 321, folder: 'ocv2-follow-asleep' };
const idleTopic: MoveTopic = { threadId: 322, folder: 'ocv2-follow-idle' };
const busyTopic: MoveTopic = { threadId: 323, folder: 'ocv2-follow-busy' };
const waitTopic: MoveTopic = { threadId: 324, folder: 'ocv2-follow-wait' };
const ownTopic: MoveTopic = { threadId: 325, folder: 'ocv2-follow-own' };
const awayTopic: MoveTopic = { threadId: 326, folder: 'ocv2-follow-away' };
const oldModelTopic: MoveTopic = { threadId: 327, folder: 'ocv2-follow-old-model' };
const firstTopic: MoveTopic = { threadId: 328, folder: 'ocv2-follow-shared' };
const secondTopic: MoveTopic = { threadId: 329, folder: 'ocv2-follow-shared' };
// The sign-in waits have topics of their own: an earlier case leaves others with a line of the bot's still unread, so they count as working.
const refusedTopic: MoveTopic = { threadId: 330, folder: 'ocv2-follow-refused' };
const heldTopic: MoveTopic = { threadId: 331, folder: 'ocv2-follow-held' };
const choosingTopic: MoveTopic = { threadId: 332, folder: 'ocv2-follow-choosing' };
const renewedRefusedTopic: MoveTopic = { threadId: 333, folder: 'ocv2-follow-renewed-refused' };
const renewedHeldTopic: MoveTopic = { threadId: 334, folder: 'ocv2-follow-renewed-held' };
const continueNudge = enDict['apiRetry.continueNudge'];
const commandTakenMs = 1500;
const goneModel = { providerID: 'openai', id: 'gpt-4-old', name: 'GPT-4 old' };
const flow = new OpenCodeV2MoveFlow('charness-ocv2follow-', [asleepTopic, idleTopic, busyTopic, waitTopic, ownTopic, awayTopic, oldModelTopic, firstTopic, refusedTopic, heldTopic, choosingTopic, renewedRefusedTopic, renewedHeldTopic]);
let general: TopicDriver;
const sessionIds = new Map<MoveTopic, string>();

function getSessionId(topic: MoveTopic): string {
  const sessionId = sessionIds.get(topic);
  assert.ok(sessionId);
  return sessionId;
}

const countImports = (store: StoreName) => flow.fake.requests.filter((request) => request.path === '/api/experimental/session/import' && request.store === flow.getDataHome(store)).length;
const listNotices = (topic: MoveTopic) => flow.createDriver(topic.threadId).listMessages().filter((message) => message.text.includes(signInWords));

/** General's OpenCode account and model for all topics. */
async function pickForAllTopics(row: string, account: string | undefined): Promise<void> {
  await flow.pickOnBoard(general, generalTopicThreadId, row, mainModel);
  await assertOnceSaved(() => assert.deepEqual(flow.readState().topicDefaults?.openCode, { ...(account === undefined ? {} : { account }), model: `openai/${mainModel}` }));
}

/** The operator writes a message the topic cannot send: the notice about `account` comes. */
async function writeUnsent(topic: MoveTopic, text: string, account: string): Promise<FakeTelegramMessage> {
  const notice = await flow.awaitSignInNotice(topic, () => flow.fakeTelegram.pushOperatorMessage(topic.threadId, text));
  assert.ok(notice.text.includes(account), notice.text);
  assert.equal(flow.checkIsTaken(text), false, 'no server is asked to run it');
  return notice;
}

describe('OpenCode 2 conversations follow General, wait for a sign-in and are shared: built charness, fake Bot API, a stand-in server per store', () => {
  before(async () => {
    await flow.setUpAccounts();
    await flow.boot();
    general = flow.createDriver(generalTopicThreadId);
    // The list has nothing to go to: a limited topic waits.
    await flow.restart((state) => {
      state.fallbackChain = [getRung('default')];
    });
  });

  after(() => flow.tearDown());

  it('General picks an account: topics asleep, idle, working and waiting for a limit go there, each in its time; one with its own choice stays', async () => {
    for (const topic of [asleepTopic, idleTopic, busyTopic, ownTopic, waitTopic]) {
      await flow.openTopic(topic);
      sessionIds.set(topic, await flow.ask(topic, `BEFORE-${topic.threadId} hello`, 'default'));
    }
    await flow.createDriver(ownTopic.threadId).sendAndAwaitReply('/accounts use Second', 'OpenCode account for this topic: Second');
    await flow.createDriver(asleepTopic.threadId).sendAndAwaitReply('/sleep', '💤 Asleep');
    await flow.beginTurn(busyTopic.threadId, 'BUSY-1 a long one');
    const busyInterrupts = flow.countInterrupts(getSessionId(busyTopic));
    await flow.beginTurn(waitTopic.threadId, 'WAIT-1 write the parser');
    await flow.useUpQuota(getSessionId(waitTopic));
    await flow.waitFor('the usage-limit wait', () => flow.readState().apiRetries?.[getTopicKey(waitTopic)]?.kind === 'usageLimit');

    await pickForAllTopics('OpenCode · Work', 'work');
    await flow.waitFor('the waiting topic to go on', () => flow.listArrivals(continueNudge).length > 0);
    assert.deepEqual(flow.listArrivals(continueNudge), [{ store: 'work', sessionId: getSessionId(waitTopic) }]);
    await flow.answer(waitTopic, getSessionId(waitTopic), [continueNudge]);
    flow.assertLivesIn(getSessionId(waitTopic), 'work', [`BEFORE-${waitTopic.threadId} hello"`, 'WAIT-1 write the parser"', 'Answer to Continue']);
    for (const topic of [asleepTopic, idleTopic, busyTopic]) assert.deepEqual(flow.listHomes(getSessionId(topic)), ['default'], `${topic.folder} waits for its message`);

    await flow.ask(asleepTopic, 'ASLEEP-1 wake up', 'work');
    flow.assertLivesIn(getSessionId(asleepTopic), 'work', [`BEFORE-${asleepTopic.threadId} hello"`, 'ASLEEP-1 wake up"']);

    assert.equal(flow.countInterrupts(getSessionId(busyTopic)), busyInterrupts, 'the turn under way is not cut');
    await flow.finishTurn(busyTopic, getSessionId(busyTopic), 'The long one is done.');
    await flow.ask(busyTopic, 'BUSY-2 next', 'work');
    flow.assertLivesIn(getSessionId(busyTopic), 'work', ['BUSY-1 a long one"', 'The long one is done.', 'BUSY-2 next"']);

    await flow.ask(ownTopic, 'OWN-1 stay', 'second');
  });

  it('an album and a message typed right after it, following General\'s change: both reach the new account, in order', async () => {
    const sessionId = getSessionId(idleTopic);
    const letImportsGo = flow.fake.holdCalls(/^POST \/api\/experimental\/session\/import$/);
    const importsBefore = countImports('work');
    for (const photo of ['first', 'second']) {
      const fileId = `album-${photo}`;
      flow.fakeTelegram.registerFile(fileId, Buffer.from(`fake ${photo} photo`));
      flow.fakeTelegram.pushOperatorFile(idleTopic.threadId, 'photo', fileId, { mediaGroupId: 'album-follow', ...(photo === 'first' ? { caption: 'ALBUM-1 the screens' } : {}) });
    }
    await flow.waitFor('the move to be under way', () => countImports('work') > importsBefore);
    flow.fakeTelegram.pushOperatorMessage(idleTopic.threadId, 'ALBUM-2 and the words');
    await flow.createDriver(ownTopic.threadId).sendAndAwaitReply('/version', 'Charness');
    assert.deepEqual(flow.listArrivals('ALBUM-'), [], 'both wait for the move');
    letImportsGo();
    await flow.waitFor('both messages', () => flow.listArrivals('ALBUM-').length === 2);
    assert.deepEqual([flow.listArrivals('ALBUM-1'), flow.listArrivals('ALBUM-2')], [[{ store: 'work', sessionId }], [{ store: 'work', sessionId }]]);
    const texts = flow.listPrompts().map((prompt) => prompt.text);
    assert.ok(texts.findIndex((text) => text.includes('ALBUM-1')) < texts.findIndex((text) => text.includes('ALBUM-2')), 'in the order they were written');
    await flow.answer(idleTopic, sessionId, ['ALBUM-1', 'ALBUM-2']);
  });

  it('General changes twice in a row: the topic goes to the last choice, never to the one between; a change still owed survives a restart', async () => {
    const importsBefore = countImports('second');
    await pickForAllTopics('OpenCode · Second', 'second');
    await pickForAllTopics('OpenCode · openai', undefined);
    await flow.ask(asleepTopic, 'TWICE-1 where are you', 'default');
    assert.equal(countImports('second'), importsBefore);

    await pickForAllTopics('OpenCode · Second', 'second');
    await flow.restart();
    assert.deepEqual(flow.listHomes(getSessionId(asleepTopic)), ['default'], 'the start moves nothing');
    await flow.ask(asleepTopic, 'TWICE-2 and now', 'second');
    flow.assertLivesIn(getSessionId(asleepTopic), 'second', ['ASLEEP-1 wake up"', 'TWICE-1 where are you"', 'TWICE-2 and now"']);
    await flow.ask(ownTopic, 'OWN-2 still here', 'second');
  });

  it('an account nobody is signed in to: the conversation goes there off another provider\'s model, asks no model, and runs on the account\'s own after the sign-in', async () => {
    const driver = await flow.openTopic(awayTopic);
    await driver.sendAndAwaitReply('/accounts use Work', 'OpenCode account for this topic: Work');
    await driver.sendAndAwaitReply(`/model ${keylessModel.providerID}/${keylessModel.id}`, keylessModel.id);
    const sessionId = await flow.ask(awayTopic, 'AWAY-1 hello', 'work');
    assert.equal(flow.getModel(sessionId), `${keylessModel.providerID}/${keylessModel.id}`, 'precondition');

    // Another topic runs a model of the account's own provider that the account will not offer.
    const oldDriver = await flow.openTopic(oldModelTopic);
    const oldDirectory = path.join(flow.getLayout().workRoot, oldModelTopic.folder);
    flow.fake.setModels([goneModel, { providerID: 'openai', id: miniModel, name: 'GPT-5.4 mini' }], oldDirectory);
    await oldDriver.sendAndAwaitReply(`/model openai/${goneModel.id}`, goneModel.id);
    const oldSessionId = await flow.ask(oldModelTopic, 'OLD-1 hello', 'second');
    assert.equal(flow.getModel(oldSessionId), `openai/${goneModel.id}`, 'precondition');
    flow.fake.setModels([{ providerID: 'openai', id: miniModel, name: 'GPT-5.4 mini' }], oldDirectory);

    await driver.sendAndAwaitReply('/accounts use Idle', 'OpenCode account for this topic: Idle');
    await oldDriver.sendAndAwaitReply('/accounts use Idle', 'OpenCode account for this topic: Idle');
    assert.deepEqual([flow.listHomes(sessionId), flow.listHomes(oldSessionId)], [['idle'], ['idle']]);
    await writeUnsent(awayTopic, 'AWAY-2 go on', '«Idle» (OpenAI)');
    await writeUnsent(oldModelTopic, 'OLD-2 go on', '«Idle» (OpenAI)');
    assert.deepEqual([listNotices(awayTopic).length, listNotices(oldModelTopic).length], [1, 1]);

    assert.ok((await flow.signInByKey(awayTopic)).includes(enDict['connect.method_chatGptDevice']));
    for (const [topic, id, words, model] of [[awayTopic, sessionId, 'AWAY', mainModel], [oldModelTopic, oldSessionId, 'OLD', miniModel]] as const) {
      assert.equal(await flow.sendPrompt(topic.threadId, `${words}-3 again`), id);
      assert.deepEqual([flow.listArrivals(`${words}-2`), flow.listArrivals(`${words}-3`)], [[{ store: 'idle', sessionId: id }], [{ store: 'idle', sessionId: id }]]);
      assert.equal(flow.getModel(id), `openai/${model}`);
      await flow.answer(topic, id, [`${words}-2`, `${words}-3`]);
      flow.assertLivesIn(id, 'idle', [`${words}-1 hello"`, `${words}-2 go on"`, `${words}-3 again"`]);
    }
  });

  it('General on an account signed out since: a topic that follows goes there with its next message, which waits for the sign-in', async () => {
    await pickForAllTopics('OpenCode · Idle', 'idle');
    flow.fake.signIns.removeLogins(flow.getDataHome('idle'), 'openai');
    await writeUnsent(busyTopic, 'SIGNEDOUT-1 go on', '«Idle» (OpenAI)');
    assert.deepEqual(flow.listHomes(getSessionId(busyTopic)), ['idle']);
    flow.fake.signIns.addLogin(flow.getDataHome('idle'), 'openai');
    assert.equal(await flow.sendPrompt(busyTopic.threadId, 'SIGNEDOUT-2 now'), getSessionId(busyTopic));
    assert.deepEqual(flow.listArrivals('SIGNEDOUT-').map((arrival) => arrival.store), ['idle', 'idle']);
    await flow.answer(busyTopic, getSessionId(busyTopic), ['SIGNEDOUT-1', 'SIGNEDOUT-2']);
    await pickForAllTopics('OpenCode · Work', 'work');
  });

  it('a model of another provider picked with /model on a signed-out account answers without a notice and stays; that provider signed out has its own notice and its own ways to sign in', async () => {
    flow.fake.signIns.removeLogins(flow.getDataHome('idle'), 'openai');
    const driver = flow.createDriver(awayTopic.threadId);
    const noticesBefore = listNotices(awayTopic).length;
    await driver.sendAndAwaitReply(`/model ${keylessModel.providerID}/${keylessModel.id}`, keylessModel.id);
    const sessionId = await flow.ask(awayTopic, 'KEYLESS-1 hello', 'idle');
    await flow.restart();
    assert.equal(await flow.ask(awayTopic, 'KEYLESS-2 again', 'idle'), sessionId);
    assert.equal(flow.getModel(sessionId), `${keylessModel.providerID}/${keylessModel.id}`, 'the pick stays');
    assert.equal(listNotices(awayTopic).length, noticesBefore, 'no notice');

    flow.fake.signIns.addLogin(flow.getDataHome('idle'), otherModel.providerID, 'key');
    await driver.sendAndAwaitReply(`/model ${otherModel.providerID}/${otherModel.id}`, otherModel.id);
    await flow.ask(awayTopic, 'OTHER-1 hello', 'idle');
    flow.fake.signIns.removeLogins(flow.getDataHome('idle'), otherModel.providerID);
    const notice = await writeUnsent(awayTopic, 'OTHER-2 go on', '«Idle»');
    assert.ok(!notice.text.includes('OpenAI'), notice.text);
    const ways = await flow.openSignInWays(awayTopic, () => driver.tapAndAwaitAnswer(notice, driver.getButtonData(notice, enDict['accounts.signInAgainButton'])));
    assert.ok((await flow.signInByKey(awayTopic, ways)).includes('🔓 Fake account'), 'the button opens the ways of the provider the notice is about');
    assert.deepEqual(flow.fake.signIns.listLogins(flow.getDataHome('idle')).map((login) => login.provider), [otherModel.providerID], 'signed in to the provider the notice names');
    await flow.sendPrompt(awayTopic.threadId, 'OTHER-3 now');
    assert.deepEqual(['OTHER-2', 'OTHER-3'].map((text) => flow.listArrivals(text)), [[{ store: 'idle', sessionId }], [{ store: 'idle', sessionId }]]);
    assert.equal(flow.getModel(sessionId), `${otherModel.providerID}/${otherModel.id}`);
    await flow.answer(awayTopic, sessionId, ['OTHER-2', 'OTHER-3']);
  });

  it('two topics on one conversation: every wake brings the one live copy to the account of the topic that wakes', async () => {
    await flow.openTopic(firstTopic);
    await flow.openTopic(secondTopic);
    const sessionId = await flow.ask(firstTopic, 'SHARED-1 hello', 'work');
    await flow.ask(secondTopic, 'ELSEWHERE hello', 'work');
    await flow.restart((state) => {
      const agent = state.agents?.[getTopicKey(secondTopic)];
      assert.ok(agent);
      agent.opencodeSessionId = sessionId;
    });
    await pickForAllTopics('OpenCode · openai', undefined);
    assert.equal(await flow.ask(firstTopic, 'SHARED-2 from the first', 'default'), sessionId);
    assert.equal(await flow.ask(secondTopic, 'SHARED-3 from the second', 'default'), sessionId);

    await flow.createDriver(secondTopic.threadId).sendAndAwaitReply('/accounts use Second', 'OpenCode account for this topic: Second');
    assert.equal(await flow.ask(secondTopic, 'SHARED-4 on another account', 'second'), sessionId);
    assert.equal(await flow.ask(firstTopic, 'SHARED-5 and back', 'default'), sessionId);
    assert.equal(await flow.ask(secondTopic, 'SHARED-6 and there', 'second'), sessionId);
    flow.assertLivesIn(sessionId, 'second', [1, 2, 3, 4, 5, 6].map((count) => `Answer to SHARED-${count}`));
  });

  it('two topics on one conversation written to at the same moment: every turn is in the one live copy', async () => {
    const sessionId = getSharedSessionId();
    const labels = ['MOMENT-1', 'MOMENT-2'] as const;
    const topics = { 'MOMENT-1': firstTopic, 'MOMENT-2': secondTopic };
    // Until the first of them runs, nothing stops it for the other.
    const letInterruptsGo = flow.fake.holdCalls(/^POST \/api\/session\/[^/]+\/interrupt$/);
    for (const label of labels) flow.fakeTelegram.pushOperatorMessage(topics[label].threadId, `${label} from a topic`);
    await flow.waitFor('one of the messages', () => labels.some((label) => flow.listArrivals(label).length > 0));
    const [earlier, later] = flow.listArrivals('MOMENT-1').length > 0 ? labels : [labels[1], labels[0]];
    assert.deepEqual(flow.listArrivals(later), [], 'one at a time');
    flow.deliver(sessionId, earlier);
    flow.store(sessionId, { id: 'msg_moment', type: 'assistant', content: [{ type: 'text', text: 'Half of an answer.' }] });
    letInterruptsGo();
    await flow.waitFor('the other message', () => flow.listArrivals(later).length > 0);
    const [home] = flow.listHomes(sessionId);
    assert.deepEqual([flow.listArrivals(earlier).length, flow.listArrivals(later)], [1, [{ store: home, sessionId }]]);
    assert.notEqual(flow.listArrivals(earlier)[0].store, home, 'the topics are on two accounts');
    await flow.answer(topics[later], sessionId, [later]);
    flow.assertLivesIn(sessionId, home, ['Answer to SHARED-6', `${earlier} from a topic"`, 'Half of an answer.', `${later} from a topic"`, `Answer to ${later}`]);
  });

  it('one topic works while the other names another account and the bot restarts: the turn ends where it is, and nothing was moved', async () => {
    const sessionId = getSharedSessionId();
    await flow.ask(firstTopic, 'RESTART-1 hello', 'default');
    await flow.beginTurn(firstTopic.threadId, 'RESTART-2 a long one');
    const interruptsBefore = flow.countInterrupts(sessionId);
    await flow.restart();
    for (const topic of [firstTopic, secondTopic]) await flow.createDriver(topic.threadId).sendAndAwaitReply('/version', 'Charness');
    await flow.finishTurn(firstTopic, sessionId, 'The long one is done.');
    assert.equal(flow.countInterrupts(sessionId), interruptsBefore);
    flow.assertLivesIn(sessionId, 'default', ['RESTART-1 hello"', 'RESTART-2 a long one"', 'The long one is done.']);
    await flow.ask(secondTopic, 'RESTART-3 and there', 'second');
    flow.assertLivesIn(sessionId, 'second', ['The long one is done.', 'RESTART-3 and there"']);
  });

  it('General changes while topics wait for a sign-in: those that follow it go on at once where it can answer, one with its own choice waits on', async () => {
    const getKeys = (...topics: MoveTopic[]) => topics.map(getTopicKey).sort();
    const ownKeys = getKeys(refusedTopic, heldTopic, choosingTopic);
    const waitingKeys = () => (flow.readState().openCodeSignInWaits ?? []).map((wait) => wait.key).filter((key) => ownKeys.includes(key)).sort();
    flow.fake.signIns.addLogin(flow.getDataHome('idle'), 'openai');
    const choosingDriver = await flow.openTopic(choosingTopic);
    await choosingDriver.sendAndAwaitReply('/accounts use Idle', 'OpenCode account for this topic: Idle');
    await pickForAllTopics('OpenCode · Idle', 'idle');
    for (const topic of [refusedTopic, heldTopic]) await flow.openTopic(topic);
    const refusedId = await flow.ask(refusedTopic, 'V16-1 hello', 'idle');
    const heldId = await flow.ask(heldTopic, 'V16-2 hello', 'idle');
    await flow.ask(choosingTopic, 'V16-3 hello', 'idle');
    assert.equal(await flow.beginTurn(refusedTopic.threadId, 'REFUSED-1 go on'), refusedId);

    flow.fake.signIns.removeLogins(flow.getDataHome('idle'), 'openai');
    const refusedNotice = await flow.awaitSignInNotice(refusedTopic, () => flow.endTurn(refusedId, 'failed', { type: 'provider.auth', message: 'Request failed: 401' }));
    const heldNotice = await writeUnsent(heldTopic, 'HELD-1 and this', '«Idle»');
    await writeUnsent(choosingTopic, 'HELD-2 mine', '«Idle»');
    await flow.waitFor('three waits', () => waitingKeys().length === 3);

    const nudgesBefore = flow.listArrivals(continueNudge).length;
    await pickForAllTopics('OpenCode · Work', 'work');
    await flow.waitFor('both to go on', () => flow.listArrivals(continueNudge).length > nudgesBefore && flow.listArrivals('HELD-1').some((arrival) => arrival.store === 'work'));
    assert.deepEqual(flow.listArrivals(continueNudge).slice(nudgesBefore), [{ store: 'work', sessionId: refusedId }], 'the refused turn alone is continued');
    assert.deepEqual(flow.listArrivals('HELD-1'), [{ store: 'work', sessionId: heldId }], 'the held message alone, once');
    for (const notice of [refusedNotice, heldNotice]) {
      await flow.waitFor('its button to be taken away', () => (flow.fakeTelegram.getMessage(notice.message_id)?.reply_markup?.inline_keyboard ?? []).length === 0);
    }
    assert.deepEqual(waitingKeys(), getKeys(choosingTopic));
    assert.deepEqual(flow.listArrivals('HELD-2'), []);
    await flow.answer(refusedTopic, refusedId, [continueNudge]);
    await flow.answer(heldTopic, heldId, ['HELD-1']);
  });

  it('/new while the bot tells a waiting topic that General moved it: the bot sends neither «continue» nor the message it held back', async () => {
    flow.fake.signIns.addLogin(flow.getDataHome('idle'), 'openai');
    await pickForAllTopics('OpenCode · Idle', 'idle');
    for (const topic of [renewedRefusedTopic, renewedHeldTopic]) await flow.openTopic(topic);
    const refusedId = await flow.ask(renewedRefusedTopic, 'RENEW-1 hello', 'idle');
    const heldId = await flow.ask(renewedHeldTopic, 'RENEW-2 hello', 'idle');
    await flow.beginTurn(renewedRefusedTopic.threadId, 'REFUSED-2 go on');
    flow.fake.signIns.removeLogins(flow.getDataHome('idle'), 'openai');
    await flow.awaitSignInNotice(renewedRefusedTopic, () => flow.endTurn(refusedId, 'failed', { type: 'provider.auth', message: 'Request failed: 401' }));
    await writeUnsent(renewedHeldTopic, 'HELD-3 and this', '«Idle»');

    const renewed = [{ topic: renewedRefusedTopic, sessionId: refusedId }, { topic: renewedHeldTopic, sessionId: heldId }];
    const countMoveNotices = (topic: MoveTopic) => flow.createDriver(topic.threadId).listMessages().filter((message) => message.text.startsWith('🔁')).length;
    const nudgesBefore = flow.listArrivals(continueNudge).length;
    const checkIsRenewed = ({ topic, sessionId }: { topic: MoveTopic; sessionId: string }) => flow.readState().agents?.[getTopicKey(topic)]?.opencodeSessionId !== sessionId;
    const renewWhileTold = async (waiting: { topic: MoveTopic; sessionId: string }): Promise<void> => {
      const { threadId } = waiting.topic;
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => { release = resolve; });
      flow.fakeTelegram.holdNextResponse('sendMessage', released, (payload) => payload.message_thread_id === threadId && String(payload.text).startsWith('🔁'));
      await flow.waitFor('the topic to be told of the move', () => countMoveNotices(waiting.topic) === 1);
      flow.fakeTelegram.pushOperatorMessage(threadId, '/new');
      // The command may wait for the line being sent; it is with the bot by then.
      await new Promise((resolve) => setTimeout(resolve, commandTakenMs));
      release();
      await flow.waitFor('another conversation', () => checkIsRenewed(waiting));
    };
    // The pick is answered once the topics have moved, one after another.
    await Promise.all([pickForAllTopics('OpenCode · Work', 'work'), ...renewed.map(renewWhileTold)]);
    for (const { topic } of renewed) await flow.createDriver(topic.threadId).sendAndAwaitReply('/version', 'Charness');
    assert.deepEqual([flow.listArrivals(continueNudge).slice(nudgesBefore), flow.listArrivals('HELD-3')], [[], []]);
    const waitingKeys = (flow.readState().openCodeSignInWaits ?? []).map((wait) => wait.key);
    assert.deepEqual(renewed.filter(({ topic }) => waitingKeys.includes(getTopicKey(topic))), []);
  });
});

function getSharedSessionId(): string {
  const sessionId = flow.listArrivals('SHARED-1')[0]?.sessionId;
  assert.ok(sessionId);
  return sessionId;
}
