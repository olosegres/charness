/**
 * @description General's OpenCode account and model reaching the topics that chose none of their own (`openCodeForAllTopics.ts`
 * over a real `StateStore`): which topics keep what they run until their next message and which just drop their record, the
 * owed move after a restart, a topic that cannot move, «Not set», «As in General», the limit waits and account removal. The
 * moves themselves are the bot's (`openCodeAccountsE2e`, `fallbackSwitchOpenCodeE2e`); here they are stand-ins that record.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { createOpenCodeForAllTopics } from '../openCodeForAllTopics';
import type { OpenCodeChoice } from '../topicChoices';

const chatId = -1001111111111;
const generalTopic = makeTelegramKey(chatId, 0);
const idle = makeTelegramKey(chatId, 11);
const working = makeTelegramKey(chatId, 12);
const serverDefault = makeTelegramKey(chatId, 13);
const own = makeTelegramKey(chatId, 14);
const stuck = makeTelegramKey(chatId, 15);
const onClaude = makeTelegramKey(chatId, 16);
const waiting = makeTelegramKey(chatId, 17);
const jiraIssue = makeJiraKey('PROJ-1');

const firstPick: OpenCodeChoice = { account: 'second', model: 'openai/gpt-5.5' };
const secondPick: OpenCodeChoice = { model: 'openai/gpt-5.5-mini' };

/** What the stand-in bot knows of the topics: their saved model, what they run and do, and what was done to them. */
interface World {
  models: Map<string, string>;
  conversations: Set<string>;
  onOpenCode: Set<string>;
  working: Set<string>;
  waitingForLimit: Set<string>;
  /** Topics whose limit covers General's pick: they keep waiting. */
  limitCovers: Set<string>;
  refusals: Map<string, string>;
  /** Topics whose agent turns out to be in a turn when the move would be made. */
  busyAtMove: Set<string>;
  /** Runs while a move looks its account's models up, ahead of the move itself. */
  duringLookup: ((key: SessionKey) => Promise<void>) | null;
  /** Runs while a topic's agent is asked for its model. */
  duringModelRead: ((key: SessionKey) => Promise<void>) | null;
  /** Topics whose agent cannot say which model it runs. */
  unreadableModels: Set<string>;
  moves: Array<{ topic: string; choice: OpenCodeChoice }>;
  limitMoves: Array<{ topic: string; choice: OpenCodeChoice }>;
  /** Topics where a person's pick of an account waits for the end of the agent's turn. */
  waitingPicks: Set<string>;
  /** Runs as a waiting topic's limit move begins. */
  atLimitMove: ((key: SessionKey) => void) | null;
  /** Runs while a limit move that is about to be refused still asks the account. */
  duringLimitMove: (() => Promise<void>) | null;
  notMoved: Array<{ topic: string; reason: string }>;
}

describe('openCodeForAllTopics: General\'s OpenCode account and model', () => {
  let dataDir = '';
  let openStores: StateStore[] = [];
  let store: StateStore;
  let world: World;
  const folders: Array<{ dataDir: string; stores: StateStore[] }> = [];

  async function openStore(): Promise<StateStore> {
    const opened = new StateStore(dataDir);
    openStores.push(opened);
    await opened.init();
    return opened;
  }

  /** The module over the current store and world; a second one after `openStore()` stands for the bot after a restart. */
  function createModule() {
    const state = store;
    return createOpenCodeForAllTopics({
      state,
      loadRecordedModel: (key) => world.models.get(keyToString(key)) ?? null,
      saveRecordedModel: (key, label) => { world.models.set(keyToString(key), label); },
      clearRecordedModel: (key) => { world.models.delete(keyToString(key)); },
      listConversationKeys: () => [idle, working, serverDefault, own, stuck, onClaude, waiting, jiraIssue],
      checkHasOpenCodeConversation: (key) => world.onOpenCode.has(keyToString(key)) && world.conversations.has(keyToString(key)),
      checkRunsOpenCode: (key) => world.onOpenCode.has(keyToString(key)),
      checkIsWorking: (key) => world.working.has(keyToString(key)),
      readRunningModel: async (key) => {
        await world.duringModelRead?.(key);
        return world.unreadableModels.has(keyToString(key)) ? null : 'openai/server-default';
      },
      checkIsWaitingForLimit: (key) => world.waitingForLimit.has(keyToString(key)),
      checkIsWaitingClearOf: async (key) => world.waitingForLimit.has(keyToString(key)) && !world.limitCovers.has(keyToString(key)),
      moveWaiting: async (key, choice) => {
        world.atLimitMove?.(key);
        const refusal = world.refusals.get(keyToString(key)) ?? null;
        await world.duringLimitMove?.();
        if (refusal === null) world.limitMoves.push({ topic: keyToString(key), choice });
        return refusal === null ? { status: 'moved' } : { status: 'refused', reason: refusal };
      },
      checkIsPickWaiting: (key) => world.waitingPicks.has(keyToString(key)),
      moveSession: async (key, choice) => {
        const refusal = world.refusals.get(keyToString(key)) ?? null;
        await world.duringLookup?.(key);
        if (refusal !== null) return { status: 'refused', reason: refusal };
        if (world.busyAtMove.has(keyToString(key))) return { status: 'busy' };
        world.moves.push({ topic: keyToString(key), choice });
        if (choice.model !== undefined) world.models.set(keyToString(key), choice.model);
        await state.setAgent(key, { name: openCodeAdapterName, openCodeProfileId: choice.account });
        return { status: 'moved' };
      },
      runInTransition: (_key, move) => move(),
      tellNotMoved: async (key, _choice, reason) => { world.notMoved.push({ topic: keyToString(key), reason }); },
    });
  }

  /** A topic on OpenCode with a conversation, running `model` on the store login. */
  async function addOpenCodeTopic(key: SessionKey, model: string | null): Promise<void> {
    world.onOpenCode.add(keyToString(key));
    world.conversations.add(keyToString(key));
    if (model !== null) world.models.set(keyToString(key), model);
    await store.setAgent(key, { name: openCodeAdapterName });
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-for-all-'));
    openStores = [];
    folders.push({ dataDir, stores: openStores });
    store = await openStore();
    world = {
      models: new Map(), conversations: new Set(), onOpenCode: new Set(), working: new Set(), waitingForLimit: new Set(),
      limitCovers: new Set(), refusals: new Map(), busyAtMove: new Set(), duringLookup: null, duringModelRead: null, unreadableModels: new Set(), moves: [], limitMoves: [], waitingPicks: new Set(), atLimitMove: null, duringLimitMove: null, notMoved: [],
    };
  });

  after(async () => {
    for (const folder of folders) await removeStoreFolder(folder.dataDir, folder.stores);
  });

  it('a topic on OpenCode keeps what it runs until its next message, also over a restart; its own choice and a tracker issue are left alone', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    await addOpenCodeTopic(working, 'openai/gpt-5');
    await addOpenCodeTopic(serverDefault, null);
    await addOpenCodeTopic(own, 'openai/gpt-5');
    await addOpenCodeTopic(stuck, 'openai/gpt-5');
    await addOpenCodeTopic(jiraIssue, 'openai/gpt-5');
    await store.setOpenCodeChoice(own, { model: 'openai/gpt-5' });
    world.working.add(keyToString(working));
    world.refusals.set(keyToString(stuck), 'the account offers no such model');

    await createModule().pickForAllTopics(generalTopic, firstPick);
    assert.deepEqual([...world.moves], [], 'no turn is cut and nothing moves at the pick');
    assert.equal(world.models.get(keyToString(serverDefault)), 'openai/server-default', 'a topic on the server\'s default keeps what it ran');
    assert.deepEqual([idle, working, serverDefault, stuck].map((key) => store.checkIsOpenCodeOwed(key)), [true, true, true, true]);
    assert.deepEqual([own, jiraIssue].map((key) => store.checkIsOpenCodeOwed(key)), [false, false]);

    await store.flush();
    store = await openStore();
    const restarted = createModule();
    assert.equal(restarted.checkIsMoveDue(working), false, 'a working topic gets its prompt as it is');
    for (const key of [idle, working, serverDefault, own, stuck, jiraIssue]) await restarted.moveOwedTopic(key);
    assert.deepEqual(world.moves, [{ topic: keyToString(idle), choice: firstPick }, { topic: keyToString(serverDefault), choice: firstPick }]);
    assert.deepEqual(world.notMoved, [{ topic: keyToString(stuck), reason: 'the account offers no such model' }]);
    assert.equal(world.models.get(keyToString(stuck)), 'openai/gpt-5', 'the one that could not move keeps what it had');
    assert.equal(restarted.checkIsMoveDue(stuck), false, 'and is not tried again');
    assert.equal(store.checkIsOpenCodeOwed(working), true, 'the working one stays owed');
    world.working.clear();
    await restarted.moveOwedTopic(working);
    assert.equal(world.moves.at(-1)?.topic, keyToString(working));

    // A limit move afterwards: after another restart the topic is not compared with General again.
    world.models.set(keyToString(idle), 'openai/fallback');
    await store.flush();
    store = await openStore();
    assert.equal(createModule().checkIsMoveDue(idle), false);
  });

  it('a move that finds the agent working again leaves the topic owed, quietly, and is made with the first message after that turn', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    world.busyAtMove.add(keyToString(idle));
    await module.moveOwedTopic(idle);
    assert.deepEqual(world.moves, []);
    assert.deepEqual(world.notMoved, []);
    assert.equal(store.checkIsOpenCodeOwed(idle), true, 'the topic is not left on the old account for good');

    world.busyAtMove.clear();
    await module.moveOwedTopic(idle);
    assert.deepEqual(world.moves, [{ topic: keyToString(idle), choice: firstPick }]);
    assert.equal(module.checkIsMoveDue(idle), false);
  });

  it('a message that comes while the new account\'s models are looked up still finds the move due, so it is not written to the old account', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    const seenDuringLookup: boolean[] = [];
    world.duringLookup = async (key) => { seenDuringLookup.push(module.checkIsMoveDue(key)); };
    await module.moveOwedTopic(idle);
    assert.deepEqual(seenDuringLookup, [true]);
    assert.equal(module.checkIsMoveDue(idle), false, 'the move is made');
  });

  it('General changing again while a topic moves takes the topic on to the last pick; a refusal of the earlier pick is not told', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    await addOpenCodeTopic(stuck, 'openai/gpt-5');
    const module = createModule();
    for (const key of [idle, stuck]) {
      await module.pickForAllTopics(generalTopic, firstPick);
      world.moves = [];
      if (key === stuck) world.refusals.set(keyToString(stuck), 'the account is signed out');
      world.duringLookup = async () => {
        world.duringLookup = null;
        world.refusals.clear();
        await module.pickForAllTopics(generalTopic, secondPick);
      };
      await module.moveOwedTopic(key);
      assert.deepEqual(world.moves.at(-1), { topic: keyToString(key), choice: secondPick });
      assert.equal(store.checkIsOpenCodeOwed(key), false);
    }
    assert.deepEqual(world.notMoved, []);
  });

  it('an owed topic whose model could not be read stays on the account it runs on until it moves', async () => {
    await addOpenCodeTopic(serverDefault, null);
    world.unreadableModels.add(keyToString(serverDefault));
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.equal(store.checkIsOpenCodeOwed(serverDefault), true);
    assert.equal(module.getAccountId(serverDefault), undefined, 'its conversation still lives on the store login');
    assert.equal(module.getInheritedModel(serverDefault), null);
    await module.adoptInherited(serverDefault);
    assert.equal(store.getAgent(serverDefault)?.openCodeProfileId, undefined);

    await module.moveOwedTopic(serverDefault);
    assert.equal(module.getAccountId(serverDefault), 'second');
  });

  it('a topic that starts its first OpenCode conversation while General\'s pick is worked through takes the new value', async () => {
    await addOpenCodeTopic(serverDefault, null);
    const module = createModule();
    await store.setOpenCodeForAllTopics(generalTopic, firstPick, []);
    world.duringModelRead = async () => {
      await module.adoptInherited(onClaude);
      world.onOpenCode.add(keyToString(onClaude));
      world.conversations.add(keyToString(onClaude));
    };
    await module.pickForAllTopics(generalTopic, secondPick);
    assert.equal(world.models.get(keyToString(onClaude)), 'openai/gpt-5.5-mini');
    assert.equal(module.getAccountId(onClaude), undefined);
  });

  it('a topic that does not run OpenCode drops its record, and takes the last pick, account and model, when it next does', async () => {
    await store.setAgent(onClaude, { name: openCodeAdapterName, openCodeProfileId: 'third' });
    world.models.set(keyToString(onClaude), 'openai/gpt-5');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.equal(world.models.has(keyToString(onClaude)), false);
    assert.equal(store.getAgent(onClaude)?.openCodeProfileId, undefined);
    assert.equal(module.getAccountId(onClaude), 'second');
    assert.equal(module.getInheritedModel(onClaude), 'openai/gpt-5.5');

    await module.pickForAllTopics(generalTopic, secondPick);
    await module.adoptInherited(onClaude);
    assert.equal(world.models.get(keyToString(onClaude)), 'openai/gpt-5.5-mini');
    assert.equal(store.getAgent(onClaude)?.openCodeProfileId, undefined, 'the last pick is the store login: no account comes along from the first');
  });

  it('a topic\'s own choice is what it takes, never General\'s account beside its own model', async () => {
    await store.setOpenCodeChoice(own, { model: 'openai/own-model' });
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.equal(module.getAccountId(own), undefined);
    assert.equal(module.getInheritedModel(own), 'openai/own-model');
  });

  it('«Not set» moves nothing: a started conversation keeps its model, the next one runs the server\'s default', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5.5');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, null);
    assert.equal(module.checkIsMoveDue(idle), false);
    await module.moveOwedTopic(idle);
    assert.equal(world.models.get(keyToString(idle)), 'openai/gpt-5.5');
    await module.releaseOwedTopic(idle);
    assert.equal(world.models.has(keyToString(idle)), false, '/new keeps nothing of it');
  });

  it('a topic waiting for a limit General\'s account is not under goes on there at once; one still under it waits and is owed', async () => {
    await addOpenCodeTopic(waiting, 'openai/gpt-5');
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    world.waitingForLimit.add(keyToString(waiting));
    world.waitingForLimit.add(keyToString(idle));
    world.limitCovers.add(keyToString(idle));
    await createModule().pickForAllTopics(generalTopic, firstPick);
    assert.deepEqual(world.limitMoves, [{ topic: keyToString(waiting), choice: firstPick }]);
    assert.deepEqual([waiting, idle].map((key) => store.checkIsOpenCodeOwed(key)), [false, true]);
  });

  it('a waiting topic General\'s account cannot take keeps waiting where it is and is told why, once: on General\'s pick and on «As in General»', async () => {
    const module = createModule();
    await addOpenCodeTopic(waiting, 'openai/gpt-5');
    world.waitingForLimit.add(keyToString(waiting));
    // The account answers the look ahead of the move and is gone when the move itself asks.
    world.atLimitMove = (key) => { world.refusals.set(keyToString(key), 'the account offers no model'); };
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.deepEqual(world.notMoved, [{ topic: keyToString(waiting), reason: 'the account offers no model' }]);
    await store.setOpenCodeChoice(waiting, { model: 'openai/gpt-5' });
    await module.followGeneral(waiting);
    assert.equal(world.notMoved.length, 2);
    assert.deepEqual([world.limitMoves, world.moves], [[], []]);
    assert.equal(world.models.get(keyToString(waiting)), 'openai/gpt-5');
  });

  it('a waiting topic with nothing recorded is moved from the login it runs on, not from General\'s new one', async () => {
    await addOpenCodeTopic(waiting, null);
    world.waitingForLimit.add(keyToString(waiting));
    const module = createModule();
    const seenAtMove: Array<{ account: string | undefined; model: string | undefined }> = [];
    world.atLimitMove = (key) => { seenAtMove.push({ account: module.getAccountId(key), model: world.models.get(keyToString(key)) }); };
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.deepEqual(seenAtMove, [{ account: undefined, model: 'openai/server-default' }]);
  });

  it('a waiting topic whose model cannot be read is not moved at once: it stays owed, on the login it runs on', async () => {
    await addOpenCodeTopic(waiting, null);
    world.waitingForLimit.add(keyToString(waiting));
    world.unreadableModels.add(keyToString(waiting));
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.deepEqual(world.limitMoves, []);
    assert.equal(module.checkIsMoveDue(waiting), true);
    assert.equal(module.getAccountId(waiting), undefined);
  });

  it('«As in General» drops the topic\'s choice and takes General\'s now, during a limit wait, or with the next message while working', async () => {
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    for (const key of [idle, working, waiting]) {
      await addOpenCodeTopic(key, 'openai/own-model');
      await store.setOpenCodeChoice(key, { model: 'openai/own-model' });
    }
    world.working.add(keyToString(working));
    world.waitingForLimit.add(keyToString(waiting));
    for (const key of [idle, working, waiting]) await module.followGeneral(key);
    assert.deepEqual(world.moves, [{ topic: keyToString(idle), choice: firstPick }]);
    assert.deepEqual(world.limitMoves, [{ topic: keyToString(waiting), choice: firstPick }]);
    assert.equal(store.checkIsOpenCodeOwed(working), true);
    assert.deepEqual([idle, working, waiting].map((key) => store.getTopicChoices(key).openCode), [undefined, undefined, undefined]);
    // The next General pick takes all three along.
    await module.pickForAllTopics(generalTopic, secondPick);
    assert.equal(store.checkIsOpenCodeOwed(idle), true);
  });

  it('a waiting topic General\'s account gives no answer for is not tried at the pick: it stays owed, and is told when its wait is over', async () => {
    await addOpenCodeTopic(waiting, 'openai/gpt-5');
    world.waitingForLimit.add(keyToString(waiting));
    // With no answer nothing says the limit does not cover the account.
    world.limitCovers.add(keyToString(waiting));
    world.refusals.set(keyToString(waiting), 'the account does not answer');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.deepEqual(world.notMoved, []);
    assert.equal(store.checkIsOpenCodeOwed(waiting), true);
    await module.moveOwedTopic(waiting);
    assert.deepEqual(world.notMoved, [{ topic: keyToString(waiting), reason: 'the account does not answer' }]);
  });

  it('while a person picks in an owed topic General\'s move is not made; the pick ends it, a refused pick leaves the topic owed', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    await module.runPersonPick(idle, async () => {
      assert.equal(module.checkIsMoveDue(idle), false);
      // The pick wakes the conversation, which is where the owed move is made otherwise.
      await module.moveOwedTopic(idle);
      assert.equal(module.getAccountId(idle), undefined, 'the login whose models the screen showed');
    });
    assert.deepEqual(world.moves, []);
    assert.equal(module.checkIsMoveDue(idle), true, 'nothing was picked: General\'s move is due again');

    await assert.rejects(module.runPersonPick(idle, async () => { throw new Error('the pick broke off'); }), /broke off/);
    assert.equal(module.checkIsMoveDue(idle), true, 'also after a pick that broke off');

    await module.runPersonPick(idle, async () => {
      await module.moveOwedTopic(idle);
      await store.setOpenCodeChoice(idle, { model: 'openai/gpt-5-mini' });
    });
    await module.moveOwedTopic(idle);
    assert.deepEqual(world.moves, []);
    assert.equal(module.checkIsMoveDue(idle), false);
  });

  it('a person\'s pick that waits for the end of the turn wins over General\'s move; once it is dropped, that move is due again', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    world.waitingPicks.add(keyToString(idle));
    await module.moveOwedTopic(idle);
    assert.deepEqual(world.moves, []);
    world.waitingPicks.clear();
    await module.moveOwedTopic(idle);
    assert.equal(world.moves.length, 1);
  });

  it('topics General\'s account refused go there with their next message once it is signed in again, also after a restart; another account\'s sign-in brings none', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    await addOpenCodeTopic(waiting, 'openai/gpt-5');
    await addOpenCodeTopic(own, 'openai/gpt-5');
    await addOpenCodeTopic(onClaude, 'openai/gpt-5');
    for (const key of [idle, waiting, own, onClaude]) world.refusals.set(keyToString(key), 'signed out');
    world.waitingForLimit.add(keyToString(waiting));
    let module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    for (const key of [idle, own, onClaude]) await module.moveOwedTopic(key);
    assert.equal(world.notMoved.length, 4);
    // One then gets a choice of its own, another goes over to Claude.
    await store.setOpenCodeChoice(own, { model: 'openai/gpt-5' });
    world.onOpenCode.delete(keyToString(onClaude));

    await store.flush();
    store = await openStore();
    module = createModule();
    world.refusals.clear();
    world.waitingForLimit.clear();
    await module.retryAfterSignIn('openai', 'third');
    await module.retryAfterSignIn('openai', undefined);
    assert.deepEqual([idle, waiting, own, onClaude].map((key) => module.checkIsMoveDue(key)), [false, false, false, false]);

    await module.retryAfterSignIn('openai', 'second');
    assert.deepEqual(world.moves, [], 'nothing moves at the sign-in itself');
    assert.deepEqual([idle, waiting, own, onClaude].map((key) => module.checkIsMoveDue(key)), [true, true, false, false]);
    assert.equal(world.models.has(keyToString(onClaude)), false, 'one that left OpenCode takes General\'s when it is back');
    for (const key of [idle, waiting]) await module.moveOwedTopic(key);
    assert.deepEqual(world.moves, [idle, waiting].map((key) => ({ topic: keyToString(key), choice: firstPick })));

    // Tried once more: a second sign-in finds nobody.
    await module.retryAfterSignIn('openai', 'second');
    assert.equal(module.checkIsMoveDue(idle), false);
  });

  it('a refused move back onto OpenCode\'s own login waits for a sign-in of the model\'s provider; General\'s next pick drops what was refused', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    world.refusals.set(keyToString(idle), 'signed out');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, secondPick);
    await module.moveOwedTopic(idle);
    await module.retryAfterSignIn('openrouter', undefined);
    assert.equal(module.checkIsMoveDue(idle), false);
    await module.retryAfterSignIn('openai', undefined);
    assert.equal(module.checkIsMoveDue(idle), true);

    await module.moveOwedTopic(idle);
    await module.pickForAllTopics(generalTopic, null);
    await module.pickForAllTopics(generalTopic, secondPick);
    await store.setOpenCodeChoice(idle, { model: 'openai/gpt-5' });
    await module.retryAfterSignIn('openai', undefined);
    assert.equal(module.checkIsMoveDue(idle), false);
  });

  it('a sign-in that ends while a topic\'s move asks the account counts: the old answer refuses nobody, and nothing is said about it', async () => {
    await addOpenCodeTopic(idle, 'openai/gpt-5');
    await addOpenCodeTopic(waiting, 'openai/gpt-5');
    world.waitingForLimit.add(keyToString(waiting));
    for (const key of [idle, waiting]) world.refusals.set(keyToString(key), 'signed out');
    const module = createModule();
    const signIn = async (): Promise<void> => {
      world.refusals.clear();
      await module.retryAfterSignIn('openai', 'second');
    };
    world.duringLimitMove = signIn;
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.equal(module.checkIsMoveDue(waiting), true, 'the waiting one goes there with its next message, like any refused topic after a sign-in');

    world.refusals.set(keyToString(idle), 'signed out');
    world.duringLookup = async () => {
      world.duringLookup = null;
      await signIn();
    };
    await module.moveOwedTopic(idle);
    assert.deepEqual(world.moves, [{ topic: keyToString(idle), choice: firstPick }]);
    assert.deepEqual(world.notMoved, []);

    // Another account's sign-in changes nothing about the refusal.
    world.refusals.set(keyToString(waiting), 'signed out');
    world.duringLookup = () => module.retryAfterSignIn('openai', 'third');
    await module.moveOwedTopic(waiting);
    assert.equal(world.notMoved.length, 1);
    assert.equal(module.checkIsMoveDue(waiting), false);
  });

  it('a person\'s pick during a waiting topic\'s limit move stays, with or without a sign-in ending after it: the topic is not owed, not marked and not told', async () => {
    const ownPick = { account: 'third', model: 'openai/gpt-5' };
    for (const isSignInEnding of [true, false]) {
      await addOpenCodeTopic(waiting, 'openai/gpt-5');
      world.waitingForLimit.add(keyToString(waiting));
      world.refusals.set(keyToString(waiting), 'signed out');
      const module = createModule();
      world.duringLimitMove = async () => {
        await store.setOpenCodeChoice(waiting, ownPick);
        if (isSignInEnding) await module.retryAfterSignIn('openai', 'second');
      };
      await store.setOpenCodeChoice(waiting, null);
      await module.pickForAllTopics(generalTopic, firstPick);
      assert.deepEqual(store.getTopicChoices(waiting).openCode, ownPick);
      assert.deepEqual([store.checkIsOpenCodeOwed(waiting), store.checkIsOpenCodeRefused(waiting)], [false, false], `sign-in: ${isSignInEnding}`);
    }
    assert.deepEqual(world.notMoved, []);
  });

  it('General changing while a waiting topic\'s limit move is refused: nothing is said about the earlier pick, and the topic is not marked for it', async () => {
    await addOpenCodeTopic(waiting, 'openai/gpt-5');
    world.waitingForLimit.add(keyToString(waiting));
    world.refusals.set(keyToString(waiting), 'signed out');
    const module = createModule();
    world.duringLimitMove = async () => {
      world.duringLimitMove = null;
      world.limitCovers.add(keyToString(waiting));
      await module.pickForAllTopics(generalTopic, secondPick);
    };
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.deepEqual(world.notMoved, []);
    assert.deepEqual([store.checkIsOpenCodeOwed(waiting), store.checkIsOpenCodeRefused(waiting)], [true, false]);
  });

  it('a sign-in makes every refused topic owed before it touches any; one that has a choice of its own by then is left alone', async () => {
    for (const key of [idle, own, stuck]) await addOpenCodeTopic(key, 'openai/gpt-5');
    await store.setOpenCodeForAllTopics(generalTopic, firstPick, []);
    // A version without the refused mark kept it through the person's pick.
    await store.setOpenCodeChoice(own, { model: 'openai/gpt-5' });
    for (const key of [idle, own, stuck]) store.addOpenCodeRefused(key);
    world.conversations.delete(keyToString(idle));
    const retried = createModule().retryAfterSignIn('openai', 'second');
    assert.equal(store.checkIsOpenCodeOwed(stuck), true, 'also when the bot stops here');
    await retried;
    assert.deepEqual([idle, own, stuck].map((key) => store.checkIsOpenCodeOwed(key)), [false, false, true]);
    assert.equal(world.models.get(keyToString(own)), 'openai/gpt-5');
  });

  it('a refused topic whose model could not be read stays on the login it runs on, not on the one that refused it', async () => {
    await addOpenCodeTopic(serverDefault, null);
    world.unreadableModels.add(keyToString(serverDefault));
    world.refusals.set(keyToString(serverDefault), 'signed out');
    const module = createModule();
    await module.pickForAllTopics(generalTopic, firstPick);
    await module.moveOwedTopic(serverDefault);
    assert.equal(module.getAccountId(serverDefault), undefined);
    assert.equal(module.getInheritedModel(serverDefault), null);
  });

  it('removing an account clears General\'s value and every choice of it, and nothing else', async () => {
    await store.setOpenCodeForAllTopics(generalTopic, firstPick, []);
    await store.setOpenCodeChoice(own, firstPick);
    await store.setOpenCodeChoice(idle, secondPick);
    assert.equal(await store.clearOpenCodeAccountChoices((choice) => choice.account === 'nobody has it'), false);
    assert.equal(await store.clearOpenCodeAccountChoices((choice) => choice.account === 'second'), true, 'somebody had it chosen');
    store = await openStore();
    assert.equal(store.getTopicDefaults().openCode, undefined);
    assert.equal(store.getTopicChoices(own).openCode, undefined);
    assert.deepEqual(store.getTopicChoices(idle).openCode, secondPick);
  });

  it('a topic is moving from the first step of its owed move to the last, however it ends: what is written meanwhile waits behind it', async () => {
    const module = createModule();
    await addOpenCodeTopic(idle, 'openai/gpt-5.4');
    await module.pickForAllTopics(generalTopic, firstPick);
    assert.equal(module.checkIsMoving(idle), false, 'owed is not moving');
    const seen: boolean[] = [];
    world.duringLookup = async () => { seen.push(module.checkIsMoving(idle), module.checkIsMoving(working)); };
    await module.moveOwedTopic(idle);
    assert.deepEqual([seen, module.checkIsMoving(idle)], [[true, false], false]);

    await module.pickForAllTopics(generalTopic, secondPick);
    world.duringLookup = async () => { throw new Error('the lookup broke off'); };
    await assert.rejects(module.moveOwedTopic(idle), /broke off/);
    assert.equal(module.checkIsMoving(idle), false);
  });
});
