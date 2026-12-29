/**
 * @description An OpenCode 2 conversation goes along to another account, at PROCESS level (`openCodeE2e/openCodeV2MoveKit.ts`: a
 * stand-in server and a store per account): what a person picks in the topic itself, and the bot's own move off a usage limit. What
 * comes from General, a signed-out account and two topics on one conversation are `openCodeV2MoveFollowE2e.test.ts`; a move broken off
 * at each of its steps is `openCodeV2Move.test.ts`; the real binary is `openCodeV2Harness/openCodeV2MoveLive.test.ts`. One flow, in order:
 *
 *   boot → `/accounts use Work`: the conversation goes on there, with its history
 *   → `/limits`, «Second» and a model; then the default login again: every turn of all three is there, one copy is live
 *   → an account picked while a turn runs: the turn ends on the old account, then the conversation goes
 *   → an account picked with no turn under way but a command of the agent running: the topic is told which one, `/status` too, and
 *     «Switch now» ends the command and takes the conversation there
 *   → the bot restarts while a pick waits for a turn and a command behind it: the turn is not cut, the pick still waits, and is offered
 *     and made as before the restart
 *   → a usage limit with two messages waiting: the topic goes to «Work» by itself, each message is answered there once
 *   → the person picks «Second» while the bot's own move off a limit is under way: the topic ends there, and goes on once
 *   → the person picks «Idle», with nobody signed in, while the bot still decides where to go after a limit, «wait for reset» off and on:
 *     the work waits there for the sign-in, not on the account of the list
 *   → a message left waiting by `/sleep`, the account changed while asleep, `/new`: the message never runs
 *   → a topic on Claude with an OpenCode conversation set aside: OpenCode on «Work» picked → that conversation, on «Work»
 *   → the bot stops during a turn and starts with another account recorded for the topic: the start moves nothing, the turn runs on;
 *     the next message moves the conversation, with what the turn had written
 *   → the disk is full when the topic's new account is to be saved: the topic goes on there; then the bot is killed and starts with the
 *     account before: the conversation is whole, in one place, and answers
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { enDict } from '../i18n/en';
import { assertOnceSaved, listSwitchNotices } from './e2e/fallbackFlowKit';
import { getRung, getTopicKey, keylessModel, mainModel, miniModel, OpenCodeV2MoveFlow, type MoveTopic } from './openCodeE2e/openCodeV2MoveKit';

const pickTopic: MoveTopic = { threadId: 311, folder: 'ocv2-move-pick' };
const limitTopic: MoveTopic = { threadId: 312, folder: 'ocv2-move-limit' };
const meetTopic: MoveTopic = { threadId: 313, folder: 'ocv2-move-meet' };
const signInTopics = [
  { topic: { threadId: 317, folder: 'ocv2-move-sign-in-off' }, isWaitOn: false },
  { topic: { threadId: 318, folder: 'ocv2-move-sign-in-on' }, isWaitOn: true },
];
const newTopic: MoveTopic = { threadId: 314, folder: 'ocv2-move-new' };
const claudeTopic: MoveTopic = { threadId: 315, folder: 'ocv2-move-claude' };
const downTopic: MoveTopic = { threadId: 316, folder: 'ocv2-move-down' };
const lostTopic: MoveTopic = { threadId: 319, folder: 'ocv2-move-lost' };
const continueNudge = enDict['apiRetry.continueNudge'];
const claudeStartTimeoutMs = 60 * 1000;
const flow = new OpenCodeV2MoveFlow('charness-ocv2move-', [pickTopic, limitTopic, meetTopic, ...signInTopics.map(({ topic }) => topic), newTopic, claudeTopic, downTopic, lostTopic]);
let pickSessionId = '';

describe('OpenCode 2 conversations between accounts end to end: built charness, fake Bot API, a stand-in server per store', () => {
  before(async () => {
    await flow.setUpAccounts();
    await flow.boot();
  });

  after(() => flow.tearDown());

  it('`/accounts use` in an idle topic: the conversation goes on there with its history, and one copy of it is live', async () => {
    const driver = await flow.openTopic(pickTopic);
    pickSessionId = await flow.ask(pickTopic, 'PICK-1 hello', 'default');
    await driver.sendAndAwaitReply('/accounts use Work', 'OpenCode account for this topic: Work');
    flow.assertLivesIn(pickSessionId, 'work', ['PICK-1 hello"', 'Answer to PICK-1']);
    assert.equal(await flow.ask(pickTopic, 'PICK-2 go on', 'work'), pickSessionId, 'the same conversation');
    flow.assertLivesIn(pickSessionId, 'work', ['PICK-1 hello"', 'Answer to PICK-1', 'PICK-2 go on"', 'Answer to PICK-2']);
  });

  it('a pick on /limits, then the first account again: the turns of every account are there', async () => {
    const driver = flow.createDriver(pickTopic.threadId);
    await flow.pickOnBoard(driver, pickTopic.threadId, 'OpenCode · Second', miniModel);
    await flow.waitFor('the conversation to be on «Second»', () => flow.listHomes(pickSessionId)[0] === 'second');
    assert.equal(await flow.ask(pickTopic, 'PICK-3 and on', 'second'), pickSessionId);
    assert.equal(flow.getModel(pickSessionId), `openai/${miniModel}`);

    await flow.pickOnBoard(driver, pickTopic.threadId, 'OpenCode · openai', mainModel);
    await flow.waitFor('the conversation to be back', () => flow.listHomes(pickSessionId)[0] === 'default');
    assert.equal(await flow.ask(pickTopic, 'PICK-4 back', 'default'), pickSessionId);
    flow.assertLivesIn(pickSessionId, 'default', ['PICK-1 hello"', 'PICK-2 go on"', 'PICK-3 and on"', 'PICK-4 back"', 'Answer to PICK-4']);
  });

  it('an account picked while a turn runs: the turn ends where it is, then the conversation goes', async () => {
    const driver = flow.createDriver(pickTopic.threadId);
    const interruptsBefore = flow.countInterrupts(pickSessionId);
    await flow.beginTurn(pickTopic.threadId, 'PICK-5 a long one');
    await driver.sendAndAwaitReply('/accounts use Work', 'when the current turn ends');
    assert.deepEqual(flow.listHomes(pickSessionId), ['default']);
    assert.equal(flow.countInterrupts(pickSessionId), interruptsBefore, 'the turn is not cut');
    await flow.finishTurn(pickTopic, pickSessionId, 'The long one is done.');
    await flow.waitFor('the conversation to go', () => flow.listHomes(pickSessionId)[0] === 'work');
    await flow.ask(pickTopic, 'PICK-6 next', 'work');
    flow.assertLivesIn(pickSessionId, 'work', ['PICK-5 a long one"', 'The long one is done.', 'PICK-6 next"']);
  });

  it('an account picked while a command the agent started runs on: the topic names it, and «Switch now» ends it and moves the conversation', async () => {
    const driver = flow.createDriver(pickTopic.threadId);
    const work = flow.getStore('work');
    const job = { id: 'job_dev', sessionID: pickSessionId, kind: 'shell', status: 'running', command: 'npm run dev' } as const;
    work.jobs.push({ ...job });
    work.emit('experimental.job.updated', { info: { ...job, time: { started: Date.now() } } });
    const waitText = 'Switches to «Second» when this ends: «npm run dev».';
    const offer = await driver.sendAndAwaitReply('/accounts use Second', waitText);
    assert.equal(offer.text, `${waitText}\n«Switch now» stops it.`);
    const status = await driver.sendAndAwaitReply('/status', '📊 Status');
    assert.ok(status.text.includes(`↪ ${waitText}`), status.text);
    assert.deepEqual([flow.listHomes(pickSessionId), work.jobs.map(({ status: jobStatus }) => jobStatus)], [['work'], ['running']], 'precondition: it waits');

    await driver.tapAndAwaitAnswer(offer, driver.getButtonData(offer, 'Switch now'));
    await flow.waitFor('the conversation to be on «Second»', () => flow.listHomes(pickSessionId)[0] === 'second');
    await driver.waitForMessage('the word of the switch', (message) => message.message_id > status.message_id && message.text.includes('OpenCode account for this topic: Second. Stopped: «npm run dev».'));
    assert.equal(work.jobs.some((entry) => entry.status === 'running'), false, 'the command is ended');
    const withdrawnOffer = driver.listMessages().find((message) => message.message_id === offer.message_id);
    assert.deepEqual([withdrawnOffer?.text, withdrawnOffer?.reply_markup], [waitText, undefined], 'the button is gone, and the line about it');
    await flow.ask(pickTopic, 'PICK-7 on the third', 'second');
    flow.assertLivesIn(pickSessionId, 'second', ['PICK-6 next"', 'PICK-7 on the third"', 'Answer to PICK-7']);
  });

  it('the bot restarts while a picked account waits: the turn goes on, then the topic is offered to switch now, and the conversation goes', async () => {
    await flow.beginTurn(pickTopic.threadId, 'PICK-8 one more');
    const second = flow.getStore('second');
    const job = { id: 'job_watch', sessionID: pickSessionId, kind: 'shell', status: 'running', command: 'npm run watch' } as const;
    second.jobs.push({ ...job });
    second.emit('experimental.job.updated', { info: { ...job, time: { started: Date.now() } } });
    await flow.createDriver(pickTopic.threadId).sendAndAwaitReply('/accounts use Work', 'when the current turn ends');
    const interruptsBefore = flow.countInterrupts(pickSessionId);
    await flow.restart();
    const driver = flow.createDriver(pickTopic.threadId);
    const status = await driver.sendAndAwaitReply('/status', '📊 Status');
    assert.match(status.text, /↪ .*«Work»/, 'it still waits');
    await flow.finishTurn(pickTopic, pickSessionId, 'One more is done.');
    const offer = await driver.waitForMessage('the offer to switch now', (message) => message.message_id > status.message_id && message.text.startsWith('Switches to «Work» when this ends: «npm run watch».'));
    assert.deepEqual([flow.listHomes(pickSessionId), flow.countInterrupts(pickSessionId)], [['second'], interruptsBefore], 'nothing is cut');
    await driver.tapAndAwaitAnswer(offer, driver.getButtonData(offer, 'Switch now'));
    await flow.waitFor('the conversation to be on «Work»', () => flow.listHomes(pickSessionId)[0] === 'work');
    await assertOnceSaved(() => assert.equal(flow.readState().openCodeWaitingMoves, undefined, 'made once'));
    await flow.ask(pickTopic, 'PICK-9 and there', 'work');
    flow.assertLivesIn(pickSessionId, 'work', ['PICK-8 one more"', 'One more is done.', 'PICK-9 and there"']);
  });

  it('a usage limit with two messages waiting: the topic goes on on the next account, and each message is answered there once', async () => {
    await flow.restart((state) => {
      state.fallbackChain = [getRung('default'), getRung('work')];
    });
    const driver = await flow.openTopic(limitTopic);
    const sessionId = await flow.beginTurn(limitTopic.threadId, 'LIMIT-1 write the parser');
    await flow.sendPrompt(limitTopic.threadId, 'LIMIT-2 and its tests');
    await flow.sendPrompt(limitTopic.threadId, 'LIMIT-3 and the docs');
    await flow.useUpQuota(sessionId);
    await flow.waitFor('the "continue" on the next account', () => flow.listArrivals(continueNudge).some((arrival) => arrival.sessionId === sessionId));
    assert.deepEqual(flow.listArrivals(continueNudge), [{ store: 'work', sessionId }]);
    assert.deepEqual(flow.listHomes(sessionId), ['work']);
    await flow.waitFor('the waiting messages on the next account', () => ['LIMIT-2', 'LIMIT-3'].every((text) => flow.getStore('work').inbox.some((item) => item.text.includes(text))));
    const waiting = flow.getStore('work').inbox.filter((item) => item.sessionID === sessionId).map((item) => item.text);
    assert.deepEqual(['LIMIT-2', 'LIMIT-3', continueNudge].map((text) => waiting.filter((entry) => entry.includes(text)).length), [1, 1, 1], waiting.join(' | '));
    await flow.answer(limitTopic, sessionId, ['LIMIT-2', 'LIMIT-3', continueNudge]);
    flow.assertLivesIn(sessionId, 'work', ['LIMIT-1', 'LIMIT-2 and its tests"', 'LIMIT-3 and the docs"', 'Answer to LIMIT-2']);
    assert.deepEqual(flow.getStore('default').inbox.filter((item) => item.sessionID === sessionId), [], 'nothing is left to run on the old account');
    assert.equal(listSwitchNotices(driver).length, 1);
    await assertOnceSaved(() => assert.ok(!flow.readState().apiRetries, 'no wait is left'));
  });

  it('the person picks another account while the bot\'s own move is under way: the topic ends there and goes on once', async () => {
    await flow.restart((state) => {
      delete state.openCodeModelLimits;
    });
    const driver = await flow.openTopic(meetTopic);
    const sessionId = await flow.beginTurn(meetTopic.threadId, 'MEET-1 write the parser');
    const nudgesBefore = flow.listArrivals(continueNudge).length;
    const exportRoute = /^GET \/api\/experimental\/session\/[^/]+\/export$/;
    const letExportsGo = flow.fake.holdCalls(exportRoute);
    const countExports = () => flow.fake.requests.filter((request) => exportRoute.test(`${request.method} ${request.path}`)).length;
    const exportsBefore = countExports();
    await flow.useUpQuota(sessionId);
    await flow.waitFor('the bot\'s move to be under way', () => countExports() > exportsBefore);
    flow.fakeTelegram.pushOperatorMessage(meetTopic.threadId, '/accounts use Second');
    // The pick waits for the move it met; the barrier shows it was taken in before that move goes on.
    await flow.createDriver(pickTopic.threadId).sendAndAwaitReply('/version', 'Charness');
    letExportsGo();
    await flow.waitFor('the conversation to be on the person\'s account', () => flow.listHomes(sessionId)[0] === 'second');
    await flow.waitFor('the "continue"', () => flow.listArrivals(continueNudge).length > nudgesBefore);
    await driver.sendAndAwaitReply('/version', 'Charness');
    const nudges = flow.listArrivals(continueNudge).slice(nudgesBefore);
    assert.deepEqual(nudges, [{ store: 'second', sessionId }], 'the work goes on once, on the account the person picked');
    const notices = listSwitchNotices(driver).map((message) => message.text);
    assert.equal(notices.length, 1, notices.join(' | '));
    assert.match(notices[0], /Second/, 'the bot names the account the topic is on, not the one its own move went to');
    assert.doesNotMatch(notices[0], /Work/);
    await flow.answer(meetTopic, sessionId, [continueNudge]);
    await flow.ask(meetTopic, 'MEET-2 next', 'second');
    flow.assertLivesIn(sessionId, 'second', ['MEET-1', 'MEET-2 next"']);
    await assertOnceSaved(() => assert.equal(flow.readState().agents?.[getTopicKey(meetTopic)]?.openCodeProfileId, 'second'));
  });

  it('the person picks an account nobody is signed in to while the bot decides where the work goes on: it waits there for the sign-in', async () => {
    for (const { topic, isWaitOn } of signInTopics) {
      await flow.restart((state) => {
        delete state.openCodeModelLimits;
        state.autoContinueOnLimitEnabled = isWaitOn;
        state.fallbackChain = [getRung('second')];
      });
      flow.fake.signIns.removeLogins(flow.getDataHome('idle'), 'openai');
      const driver = await flow.openTopic(topic);
      await driver.sendAndAwaitReply('/accounts use Work', 'OpenCode account for this topic: Work');
      // Not a model of the picked account's provider: there is none to name until somebody is signed in.
      await driver.sendAndAwaitReply(`/model ${keylessModel.providerID}/${keylessModel.id}`, keylessModel.id);
      const label = `DECIDE-${topic.threadId}`;
      const sessionId = await flow.beginTurn(topic.threadId, `${label} write the parser`);
      const nudgesBefore = flow.listArrivals(continueNudge).length;
      const modelsRoute = /^GET \/api\/model$/;
      const listHome = flow.getDataHome('second');
      const countDecisions = () => flow.fake.requests.filter((request) => request.store === listHome && modelsRoute.test(`${request.method} ${request.path}`)).length;
      const decisionsBefore = countDecisions();
      const letDecisionGo = flow.fake.holdCalls(modelsRoute, listHome);
      await flow.useUpQuota(sessionId);
      await flow.waitFor('the bot to be deciding', () => countDecisions() > decisionsBefore);
      await driver.sendAndAwaitReply('/accounts use Idle', 'OpenCode account for this topic: Idle');
      letDecisionGo();
      await driver.waitForMessage('the sign-in notice', (message) => message.text.includes('needs signing in again') && message.text.includes('«Idle»'));
      await driver.sendAndAwaitReply('/version', 'Charness');
      assert.deepEqual(flow.listHomes(sessionId), ['idle'], `the topic stays where the person took it, «wait for reset» ${isWaitOn ? 'on' : 'off'}`);
      assert.equal(flow.listArrivals(continueNudge).length, nudgesBefore, 'nobody is asked to go on yet');
      assert.deepEqual(listSwitchNotices(driver), [], 'no other account is named');

      flow.fake.signIns.addLogin(flow.getDataHome('idle'), 'openai');
      assert.equal(await flow.sendPrompt(topic.threadId, `${label}-next`), sessionId);
      assert.deepEqual(flow.listArrivals(continueNudge).slice(nudgesBefore), [{ store: 'idle', sessionId }], 'the work goes on once, after the sign-in');
      await flow.answer(topic, sessionId, [continueNudge, `${label}-next`]);
      flow.assertLivesIn(sessionId, 'idle', [`${label} write the parser"`, `${label}-next"`]);
    }
    await flow.restart((state) => {
      delete state.openCodeModelLimits;
      state.autoContinueOnLimitEnabled = true;
      state.fallbackChain = [getRung('default'), getRung('work')];
    });
  });

  it('a message left waiting, the account changed while the topic sleeps, then /new: the message never runs', async () => {
    const driver = await flow.openTopic(newTopic);
    const sessionId = await flow.beginTurn(newTopic.threadId, 'NEW-1 write the parser');
    await flow.sendPrompt(newTopic.threadId, 'NEW-2 and its tests');
    const question = await driver.sendAndAwaitReply('/sleep', enDict['sleep.confirmTurnText']);
    await driver.tapAndAwaitAnswer(question, driver.getButtonData(question, enDict['sleep.sleepButtonLabel']));
    await driver.waitForMessageText('the topic to sleep', question, (text) => text.startsWith('💤 Asleep'));
    await driver.sendAndAwaitReply('/accounts use Work', 'OpenCode account for this topic: Work');
    await driver.sendAndAwaitReply('/new', 'ready in');
    const freshId = await flow.ask(newTopic, 'NEW-3 something else', 'work');
    assert.notEqual(freshId, sessionId);
    const isWaiting = (['default', 'work', 'second', 'idle'] as const).some((name) => flow.getStore(name).inbox.some((item) => item.text.includes('NEW-2')));
    assert.equal(isWaiting, false, 'it waits in no store');
    assert.equal(flow.listArrivals('NEW-2').filter((arrival) => arrival.sessionId === freshId).length, 0);
  });

  it('a topic on Claude with its OpenCode conversation set aside: OpenCode on another account goes on with that conversation', async () => {
    const driver = await flow.openTopic(claudeTopic);
    const sessionId = await flow.ask(claudeTopic, 'CLAUDE-1 hello', 'default');
    const question = await driver.sendAndAwaitReply('/claude', 'Switch this topic from OpenCode to');
    await driver.tapAndAwaitAnswer(question, driver.getButtonData(question, enDict['handover.continueButton']));
    await driver.waitForMessage('the topic to be on Claude', () => countSwitched(driver) === 1, claudeStartTimeoutMs);
    assert.deepEqual(flow.listHomes(sessionId), ['default'], 'set aside where it was');

    const board = await flow.pickOnBoard(driver, claudeTopic.threadId, 'OpenCode · Work', mainModel);
    const back = await driver.waitForMessage('the question of the move back', (message) => message.message_id >= board.message_id && message.text.includes('Switch this topic from Claude'));
    await driver.tapAndAwaitAnswer(back, driver.getButtonData(back, enDict['handover.continueButton']));
    await driver.waitForMessage('the topic to be on OpenCode again', () => countSwitched(driver) === 2, claudeStartTimeoutMs);
    await flow.waitFor('the conversation to be on «Work»', () => flow.listHomes(sessionId)[0] === 'work');
    assert.equal(await flow.sendPrompt(claudeTopic.threadId, 'CLAUDE-2 go on'), sessionId);
    flow.assertLivesIn(sessionId, 'work', ['CLAUDE-1 hello"', 'Answer to CLAUDE-1']);
  });

  it('a turn runs on over a restart that finds another account recorded: nothing moves until the next message, which takes along what it wrote', async () => {
    const driver = await flow.openTopic(downTopic);
    const sessionId = await flow.beginTurn(downTopic.threadId, 'DOWN-1 a long one');
    const interruptsBefore = flow.countInterrupts(sessionId);
    await flow.restart((state) => {
      const agent = state.agents?.[getTopicKey(downTopic)];
      assert.ok(agent);
      agent.openCodeProfileId = 'work';
    });
    await driver.sendAndAwaitReply('/version', 'Charness');
    assert.deepEqual([flow.listHomes(sessionId), flow.countInterrupts(sessionId)], [['default'], interruptsBefore], 'the start leaves it alone');
    assert.ok(flow.getStore('default').activeSessionIds.has(sessionId), 'precondition: its turn still runs');
    flow.store(sessionId, { id: 'msg_down', type: 'assistant', content: [{ type: 'text', text: 'Half of the long one.' }] });
    assert.equal(await flow.ask(downTopic, 'DOWN-2 how far are you', 'work'), sessionId);
    assert.equal(flow.countInterrupts(sessionId), interruptsBefore + 1);
    flow.assertLivesIn(sessionId, 'work', ['DOWN-1 a long one"', 'Half of the long one.', 'DOWN-2 how far are you"']);
  });

  it('the topic\'s new account is never saved (a full disk), then the bot is killed: no turn is lost, and the conversation goes on in one place', async () => {
    const driver = await flow.openTopic(lostTopic);
    const sessionId = await flow.ask(lostTopic, 'LOST-1 hello', 'default');
    const getSavedAgent = () => flow.readState().agents?.[getTopicKey(lostTopic)];
    await flow.waitFor('the conversation to be saved', () => getSavedAgent()?.opencodeSessionId === sessionId);
    const crash = flow.failStateSaves();
    await driver.sendAndAwaitReply('/accounts use Work', 'OpenCode account for this topic: Work');
    assert.equal(await flow.ask(lostTopic, 'LOST-2 go on', 'work'), sessionId, 'the running bot goes by what it knows');
    await flow.waitFor('a save to have failed', () => flow.getCharness().output.includes('[state] background flush failed'));

    await crash();
    assert.deepEqual([getSavedAgent()?.opencodeSessionId, getSavedAgent()?.openCodeProfileId], [sessionId, undefined], 'precondition: the bot started with the account before');
    flow.assertLivesIn(sessionId, 'work', ['LOST-1 hello"', 'LOST-2 go on"', 'Answer to LOST-2']);
    assert.equal(await flow.ask(lostTopic, 'LOST-3 still there', 'default'), sessionId);
    flow.assertLivesIn(sessionId, 'default', ['LOST-1 hello"', 'Answer to LOST-1', 'LOST-2 go on"', 'Answer to LOST-2', 'LOST-3 still there"']);
  });
});

/** How many of the person's own switches between Claude and OpenCode are over in the topic. */
function countSwitched(driver: ReturnType<OpenCodeV2MoveFlow['createDriver']>): number {
  return driver.listMessages().filter((message) => message.text.startsWith('🔁 Switched this topic to')).length;
}
