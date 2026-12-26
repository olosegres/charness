/**
 * @description The conversations of all OpenCode 2 accounts in one list, and an account that is removed without losing any of them, at
 * PROCESS level (`openCodeE2e/openCodeV2MoveKit.ts`: a stand-in server and a store per account). How a removal goes when a step of it
 * fails is `openCodeAccountRemoval.test.ts`, `openCodeV2Move.test.ts` and `openCodeV2RemoveStore.test.ts`; the real binary is
 * `openCodeV2Harness/openCodeV2MoveLive.test.ts`. One flow, in order:
 *
 *   boot → three topics of one folder on three accounts: `/sessions` lists each conversation once, whichever topic asks
 *   → a conversation another topic has awake on another account is picked: it goes on here, and is still listed once
 *   → a store cannot be read: the account is named under the list of the others
 *   → General runs on «Work», and it is removed while a topic works with a message waiting, one sleeps, one waits for a usage limit,
 *     one left its conversation with `/new`, one is just waking up and one is just starting, and a topic on «Second» waits for the limit of
 *     «Work» to end: meanwhile a message waits and a pick of the
 *     account is refused; afterwards every conversation is on the default login, what was cut goes on, each message is read once, and
 *     nothing of the account is left, after a restart neither
 *   → «Second» is removed and a conversation cannot be moved: the account stays, and the topic goes on there
 *   → the bot is killed during the removal: nothing is lost, the cut turn goes on after the restart, and «Remove» again finishes it
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { enDict } from '../i18n/en';
import { getOpenCodeV2DatabasePath, getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { assertOnceSaved, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';
import { getRung, getTopicKey, mainModel, OpenCodeV2MoveFlow, type MoveTopic, type StoreName } from './openCodeE2e/openCodeV2MoveKit';

const listFolder = 'ocv2-remove-list';
const defaultTopic: MoveTopic = { threadId: 331, folder: listFolder };
const workTopic: MoveTopic = { threadId: 332, folder: listFolder };
const secondTopic: MoveTopic = { threadId: 333, folder: listFolder };
const workingTopic: MoveTopic = { threadId: 341, folder: 'ocv2-remove-working' };
const asleepTopic: MoveTopic = { threadId: 342, folder: 'ocv2-remove-asleep' };
const limitTopic: MoveTopic = { threadId: 343, folder: 'ocv2-remove-limit' };
const leftTopic: MoveTopic = { threadId: 344, folder: 'ocv2-remove-left' };
const followTopic: MoveTopic = { threadId: 345, folder: 'ocv2-remove-follow' };
const wakingTopic: MoveTopic = { threadId: 346, folder: 'ocv2-remove-waking' };
const startingTopic: MoveTopic = { threadId: 347, folder: 'ocv2-remove-starting' };
const topicsOnWork = [workingTopic, asleepTopic, limitTopic, leftTopic, wakingTopic, startingTopic];
const continueNudge = enDict['apiRetry.continueNudge'];
const importRoute = /^POST \/api\/experimental\/session\/import$/;
const flow = new OpenCodeV2MoveFlow('charness-ocv2remove-', [defaultTopic, ...topicsOnWork, followTopic]);
const sessionIds = new Map<MoveTopic, string>();

function getSessionId(topic: MoveTopic): string {
  const sessionId = sessionIds.get(topic);
  assert.ok(sessionId);
  return sessionId;
}

/** `/sessions` in the topic: the message, and its lines for conversations without their numbers and times. */
async function openSessions(topic: MoveTopic): Promise<{ message: FakeTelegramMessage; titles: string[] }> {
  const message = await flow.createDriver(topic.threadId).sendAndAwaitReply('/sessions', 'Sessions to resume');
  const titles = message.text.split('\n').flatMap((line) => /^\d+\. (.*) \([^()]*\)$/.exec(line)?.[1] ?? []);
  return { message, titles };
}

const getStoreRoot = (store: StoreName) => getOpenCodeV2Store(flow.getLayout().dataDir, store).root;
const countImports = () => flow.fake.requests.filter((request) => importRoute.test(`${request.method} ${request.path}`)).length;

/** ⚙️ → the account → 🗑 → the confirmation, on a new `/accounts` screen; resolves the screen once the tap is answered. */
async function tapRemove(driver: TopicDriver, name: string): Promise<FakeTelegramMessage> {
  const screen = await driver.openAccounts((message) => driver.getKeyboardData(message).flat().includes('acct_mgl'));
  const getScreen = () => flow.fakeTelegram.getMessage(screen.message_id) ?? screen;
  const tap = async (label: string) => {
    await flow.waitFor(`the button «${label}»`, () => driver.getKeyboardLabels(getScreen()).flat().includes(label));
    await driver.tapAndAwaitAnswer(screen, driver.getButtonData(getScreen(), label));
  };
  await driver.tapAndAwaitAnswer(screen, 'acct_mgl');
  await driver.waitForMessageText('⚙️', screen, (text) => text.startsWith(enDict['accounts.manageTitle']));
  await tap(`OpenCode · ${name} · openai`);
  await tap('🗑 Remove');
  const confirmLabel = `🗑 Yes, remove «${name}»`;
  await flow.waitFor('the question', () => driver.getKeyboardLabels(getScreen()).flat().includes(confirmLabel));
  const question = getScreen().text;
  assert.ok(!question.includes('Topics on it') || question.includes('they go to the account chosen for them or for all topics, else to «openai».'), question);
  await tap(confirmLabel);
  return screen;
}

describe('OpenCode 2: the conversations of all accounts, and removing an account, end to end', () => {
  before(async () => {
    await flow.setUpAccounts();
    await flow.boot();
  });

  after(() => flow.tearDown());

  it('`/sessions` lists the folder\'s conversations of every account once, whichever account the topic is on', async () => {
    const accounts = [[defaultTopic, 'default', null], [workTopic, 'work', 'Work'], [secondTopic, 'second', 'Second']] as const;
    for (const [topic, store, name] of accounts) {
      const driver = await flow.openTopic(topic);
      if (name !== null) await driver.sendAndAwaitReply(`/accounts use ${name}`, `OpenCode account for this topic: ${name}`);
      sessionIds.set(topic, await flow.ask(topic, `LIST-${store} hello`, store));
    }
    const checkIsNamed = (topic: MoveTopic) => flow.fake.findStoreOf(getSessionId(topic)).sessions.find((session) => session.id === getSessionId(topic))?.title !== undefined;
    await flow.waitFor('the conversations to be named', () => accounts.every(([topic]) => checkIsNamed(topic)));
    for (const [topic] of accounts) {
      const { message, titles } = await openSessions(topic);
      assert.deepEqual([...titles].sort(), ['LIST-default hello', 'LIST-second hello', 'LIST-work hello'], message.text);
      assert.doesNotMatch(message.text, /could not be read/, 'an account that was only created has nothing to read');
    }
  });

  it('one that another topic has awake on another account is picked: it goes on here, and is listed once', async () => {
    const driver = flow.createDriver(defaultTopic.threadId);
    const { message } = await openSessions(defaultTopic);
    const label = driver.getKeyboardLabels(message).flat().find((entry) => entry.includes('LIST-work'));
    assert.ok(label);
    await driver.tapAndAwaitAnswer(message, driver.getButtonData(message, label));
    await driver.waitForMessage('the conversation to be resumed', (entry) => entry.message_id > message.message_id && entry.text.includes('Session resumed'));
    const picked = getSessionId(workTopic);
    assert.equal(await flow.ask(defaultTopic, 'LIST-picked go on', 'default'), picked);
    flow.assertLivesIn(picked, 'default', ['LIST-work hello"', 'LIST-picked go on"']);
    const { titles } = await openSessions(secondTopic);
    assert.deepEqual(titles, ['LIST-work hello', 'LIST-second hello', 'LIST-default hello'], 'the one used last first');
  });

  it('a store that cannot be read: its account is named, the others are listed', async () => {
    const databasePath = getOpenCodeV2DatabasePath(flow.getDataHome('second'));
    const release = flow.fake.failCalls(/^GET \/api\/session$/, 500);
    fs.renameSync(databasePath, `${databasePath}.aside`);
    fs.writeFileSync(databasePath, 'not a database at all, not a database at all');
    const { message, titles } = await openSessions(defaultTopic);
    fs.renameSync(`${databasePath}.aside`, databasePath);
    release();
    assert.deepEqual(titles, ['LIST-work hello', 'LIST-default hello']);
    assert.match(message.text, /⚠️ The conversations of «Second» could not be read\. Try again later\.$/);
  });

  it('an account in use is removed: its conversations go on on the default login, and nothing of the account is left', async () => {
    // The list has nothing to go to: the topic on a used-up account waits.
    await flow.restart((state) => {
      state.fallbackChain = [getRung('work')];
    });
    const general = flow.createDriver(generalTopicThreadId);
    await flow.pickOnBoard(general, generalTopicThreadId, 'OpenCode · Work', mainModel);
    for (const topic of topicsOnWork) {
      const driver = await flow.openTopic(topic);
      await driver.sendAndAwaitReply('/accounts use Work', 'OpenCode account for this topic: Work');
      sessionIds.set(topic, await flow.ask(topic, `BEFORE-${topic.threadId} hello`, 'work'));
    }
    await flow.openTopic(followTopic);
    sessionIds.set(followTopic, await flow.ask(followTopic, `BEFORE-${followTopic.threadId} hello`, 'work'));
    await flow.createDriver(asleepTopic.threadId).sendAndAwaitReply('/sleep', '💤 Asleep');
    await flow.createDriver(leftTopic.threadId).sendAndAwaitReply('/new', 'ready in');
    await flow.beginTurn(limitTopic.threadId, 'LIMIT-1 write the parser');
    await flow.useUpQuota(getSessionId(limitTopic));
    await flow.waitFor('the usage-limit wait', () => flow.readState().apiRetries?.[getTopicKey(limitTopic)]?.kind === 'usageLimit');
    await flow.beginTurn(secondTopic.threadId, 'AIMED-1 write the lexer');
    await flow.useUpQuota(getSessionId(secondTopic), 5 * 60 * 60 * 1000);
    await flow.waitFor('the wait for the account that comes back first', () => JSON.stringify(flow.readState().apiRetries?.[getTopicKey(secondTopic)]?.resumeOn) === JSON.stringify(getRung('work')));
    const waitBefore = flow.readState().apiRetries?.[getTopicKey(secondTopic)]?.fireAt;
    await flow.beginTurn(workingTopic.threadId, 'WORKING-1 a long one');
    await flow.sendPrompt(workingTopic.threadId, 'WORKING-2 and this');
    const linkedFolder = path.join(flow.getLayout().dataDir, '..', 'skills-of-the-person');
    fs.mkdirSync(linkedFolder);
    fs.writeFileSync(path.join(linkedFolder, 'SKILL.md'), 'mine');
    fs.symlinkSync(linkedFolder, path.join(getStoreRoot('work'), 'config', 'linked-skills'));
    const serverPid = flow.findServerPid('work');
    assert.ok(serverPid, 'precondition: its server runs');

    const waking = flow.createDriver(wakingTopic.threadId);
    await waking.sendAndAwaitReply('/sleep', '💤 Asleep');
    const wakeRoute = new RegExp(`^GET /api/session/${getSessionId(wakingTopic)}$`);
    const startRoute = /^POST \/api\/session$/;
    const comingUp = [[wakingTopic, wakeRoute, 'WAKING-1 are you there'], [startingTopic, startRoute, '/new']] as const;
    const releases: Array<() => void> = [];
    for (const [topic, route, text] of comingUp) {
      const countCalls = () => flow.fake.requests.filter((request) => route.test(`${request.method} ${request.path}`)).length;
      const callsBefore = countCalls();
      releases.push(flow.fake.holdCalls(route));
      flow.fakeTelegram.pushOperatorMessage(topic.threadId, text);
      await flow.waitFor(`topic ${topic.threadId} to be coming up`, () => countCalls() > callsBefore);
    }
    flow.fakeTelegram.pushOperatorMessage(startingTopic.threadId, 'STARTING-1 first words');

    const letImportsGo = flow.fake.holdCalls(importRoute);
    const importsBefore = countImports();
    const screen = await tapRemove(general, 'Work');
    await general.waitForMessageText('the removal to be shown', screen, (text) => text.includes('⏳ Removing «Work»'));
    for (const release of releases) release();
    await flow.waitFor('the first conversation to be on its way', () => countImports() > importsBefore);
    flow.fakeTelegram.pushOperatorMessage(asleepTopic.threadId, 'DURING-1 wake up');
    flow.fakeTelegram.pushOperatorMessage(followTopic.threadId, 'DURING-2 go on');
    const asker = flow.createDriver(defaultTopic.threadId);
    await asker.sendAndAwaitReply('/accounts use Work', '«Work» is being removed');
    await asker.sendAndAwaitReply('/accounts remove Work', '«Work» is being removed');
    assert.deepEqual(['DURING-1', 'DURING-2'].map((text) => flow.checkIsTaken(text)), [false, false]);
    letImportsGo();

    const result = await general.waitForMessage('the result', (message) => message.text.includes('«Work» removed'));
    assert.equal(result.text, '✅ OpenCode account «Work» removed.\nTopics moved to «openai»: 8.');
    await flow.waitFor('the cut and the waiting work to go on', () => flow.listArrivals(continueNudge).length === 2);
    assert.deepEqual(flow.listArrivals(continueNudge).map(({ store }) => store), ['default', 'default']);
    await flow.waitFor('the messages written meanwhile', () => ['DURING-1', 'DURING-2'].every((text) => flow.checkIsTaken(text)));
    const goesOnLine = 'OpenCode account «Work» was removed. This topic continues on «openai».';
    const countGoesOnLines = (topic: MoveTopic) => flow.fakeTelegram.listBotMessages(topic.threadId).filter(({ text }) => text === goesOnLine).length;
    await flow.waitFor('the topics to be told', () => [workingTopic, limitTopic].every((topic) => countGoesOnLines(topic) > 0));
    assert.deepEqual([workingTopic, limitTopic, asleepTopic, leftTopic, followTopic, wakingTopic, secondTopic].map(countGoesOnLines), [1, 1, 0, 0, 0, 0, 0], 'only where work goes on by itself');
    await flow.answer(workingTopic, getSessionId(workingTopic), ['WORKING-2', continueNudge]);
    flow.assertLivesIn(getSessionId(workingTopic), 'default', [`BEFORE-${workingTopic.threadId} hello"`, 'WORKING-1 a long one"', 'WORKING-2 and this"', 'Answer to WORKING-2']);
    await flow.answer(limitTopic, getSessionId(limitTopic), [continueNudge]);
    flow.assertLivesIn(getSessionId(limitTopic), 'default', [`BEFORE-${limitTopic.threadId} hello"`, 'LIMIT-1 write the parser"', 'Answer to Continue']);
    for (const [topic, text] of [[asleepTopic, 'DURING-1 wake up'], [followTopic, 'DURING-2 go on']] as const) {
      assert.deepEqual(flow.listArrivals(text), [{ store: 'default', sessionId: getSessionId(topic) }]);
      await flow.answer(topic, getSessionId(topic), [text]);
      flow.assertLivesIn(getSessionId(topic), 'default', [`BEFORE-${topic.threadId} hello"`, `${text}"`]);
    }
    flow.assertLivesIn(getSessionId(leftTopic), 'default', [`BEFORE-${leftTopic.threadId} hello"`]);

    await flow.waitFor('the messages of the topics that were coming up', () => ['WAKING-1', 'STARTING-1'].every((text) => flow.listArrivals(text).length > 0));
    assert.deepEqual(flow.listArrivals('WAKING-1'), [{ store: 'default', sessionId: getSessionId(wakingTopic) }], 'in the conversation it had');
    await flow.answer(wakingTopic, getSessionId(wakingTopic), ['WAKING-1 are you there']);
    flow.assertLivesIn(getSessionId(wakingTopic), 'default', [`BEFORE-${wakingTopic.threadId} hello"`, 'WAKING-1 are you there"']);
    const [started] = flow.listArrivals('STARTING-1');
    assert.equal(started.store, 'default');
    assert.notEqual(started.sessionId, getSessionId(startingTopic), 'a new conversation was asked for');
    await flow.answer(startingTopic, started.sessionId, ['STARTING-1 first words']);
    for (const { threadId } of [wakingTopic, startingTopic]) {
      const lines = flow.fakeTelegram.listBotMessages(threadId).map(({ text }) => text).join('\n');
      assert.doesNotMatch(lines, /could not be resumed|Failed|is being removed|not delivered/i);
    }

    const assertGone = () => {
      assert.equal(fs.existsSync(getStoreRoot('work')), false, 'its store is deleted');
      assert.equal(fs.existsSync(`/proc/${serverPid}`), false, 'its server is stopped');
      assert.equal(fs.readFileSync(path.join(linkedFolder, 'SKILL.md'), 'utf8'), 'mine', 'a folder that was only linked is untouched');
    };
    assertGone();
    await assertOnceSaved(() => {
      const state = flow.readState();
      assert.equal(state.topicDefaults?.openCode, undefined);
      assert.doesNotMatch(JSON.stringify(state), /"work["/:]|\bWork\b/, 'nothing that is saved names the account');
      const wait = state.apiRetries?.[getTopicKey(secondTopic)];
      assert.ok(wait && waitBefore && wait.fireAt > waitBefore + 60 * 60 * 1000, 'the topic that waited for it waits for its own account');
    });
    const waitNotices = flow.fakeTelegram.listBotMessages(secondTopic.threadId).map(({ text }) => text).filter((text) => text.includes('Usage limit reached'));
    assert.equal(waitNotices.length, 2, waitNotices.join('\n---\n'));
    assert.match(waitNotices[0], /Work/);
    assert.doesNotMatch(waitNotices[1], /Work/);
    await flow.restart();
    await flow.ask(asleepTopic, 'AFTER-1 still here', 'default');
    assertGone();
  });

  it('a conversation cannot be moved: the account is not removed, and the topic goes on there', async () => {
    const driver = flow.createDriver(secondTopic.threadId);
    const release = flow.fake.failCalls(importRoute, 500);
    await tapRemove(driver, 'Second');
    const result = await driver.waitForMessage('the result', (message) => message.text.includes('was not removed'));
    release();
    assert.match(result.text, /^⚠️ «Second» was not removed: the conversation «LIST-second hello» could not be moved \(.+\)\. Nothing is lost\.$/);
    assert.equal(await flow.ask(secondTopic, 'STAY-1 go on', 'second'), getSessionId(secondTopic));
    flow.assertLivesIn(getSessionId(secondTopic), 'second', ['LIST-second hello"', 'STAY-1 go on"']);
  });

  it('the bot is killed in the middle: nothing is lost, the turn that was cut goes on, and the removal asked for again finishes', async () => {
    await flow.beginTurn(secondTopic.threadId, 'KILLED-0 a long one');
    const nudgesBefore = flow.listArrivals(continueNudge).length;
    const importsBefore = countImports();
    const letImportsGo = flow.fake.holdCalls(importRoute);
    await tapRemove(flow.createDriver(defaultTopic.threadId), 'Second');
    await flow.waitFor('the conversation to be on its way', () => countImports() > importsBefore);
    // It ends any other retry of the topic, but not the one that keeps the turn the removal cut.
    const meanwhile = flow.fakeTelegram.pushOperatorMessage(secondTopic.threadId, 'KILLED-MEANWHILE and this');
    await assertOnceSaved(() => assert.ok(flow.readState().messages?.[getTopicKey(secondTopic)]?.includes(meanwhile), 'the bot has read it'));
    await flow.getCharness().kill();
    letImportsGo();
    flow.setCharness(await startCharnessOnInstance(flow.getLayout(), flow.fakeTelegram));
    await flow.waitFor('the cut turn to go on', () => flow.listArrivals(continueNudge).length > nudgesBefore);
    assert.deepEqual(flow.listArrivals(continueNudge).slice(nudgesBefore), [{ store: 'second', sessionId: getSessionId(secondTopic) }]);
    await flow.answer(secondTopic, getSessionId(secondTopic), [continueNudge]);
    await assertOnceSaved(() => assert.equal(flow.readState().apiRetries?.[getTopicKey(secondTopic)], undefined, 'the next restart sends nothing'));
    assert.equal(await flow.ask(secondTopic, 'KILLED-1 still here', 'second'), getSessionId(secondTopic));
    flow.assertLivesIn(getSessionId(secondTopic), 'second', ['LIST-second hello"', 'STAY-1 go on"', 'KILLED-1 still here"']);

    await flow.createDriver(secondTopic.threadId).sendAndAwaitReply('/accounts remove Second', '«Second» removed');
    assert.equal(await flow.ask(secondTopic, 'KILLED-2 and here', 'default'), getSessionId(secondTopic));
    flow.assertLivesIn(getSessionId(secondTopic), 'default', ['LIST-second hello"', 'STAY-1 go on"', 'KILLED-1 still here"', 'KILLED-2 and here"']);
    assert.equal(fs.existsSync(getStoreRoot('second')), false);
  });
});
