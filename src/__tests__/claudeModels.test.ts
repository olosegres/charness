/**
 * @description What the bot does with what Claude Code tells of its models (`claudeModels.ts`), over a real `StateStore`: the model screens
 * learn the versions from starts and answers, and a topic whose model Claude Code did not take steps back to the one before, is told, and
 * goes on with its work — General's model staying for the topics on every other account.
 *
 * The pick, the refused turn and the way back through the real bot: `claudeModelVersionsE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createClaudeModels, type ClaudeModelsPorts } from '../claudeModels';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';
import { StateStore } from '../state';
import type { TurnModelAnswer } from '../types';
import { removeStoreFolder } from './stateStoreTestKit';

const chatId = -1001111111111;
/** General of the group, and of the private chat with the bot: threads of their own (`GENERAL_THREAD_ID`, `DM_GENERAL_THREAD_ID`). */
const general = makeTelegramKey(chatId, 1);
const privateGeneral = makeTelegramKey(424242, 0);
const topic = makeTelegramKey(chatId, 11);
const workTopic = makeTelegramKey(chatId, 12);
const names: Record<string, string> = {
  [keyToString(general)]: 'general', [keyToString(privateGeneral)]: 'private general', [keyToString(topic)]: 'topic', [keyToString(workTopic)]: 'work topic',
};
const workDir = '/data/dir/claude-profiles/work';
const refusedLine = '⚠️ Claude Code did not take the model Opus 9.9: it may not exist, or this account has no access to it.';
const replacedLine = '⚠️ Claude Code no longer runs Opus 4.1: it started Opus 5.6 instead.';
const goesOn = 'The agent goes on with it.';
const dayMs = 24 * 60 * 60_000;
const account = { email: 'user@example.com', orgName: 'Example', subscriptionType: 'max', billing: 'subscription' } as const;

describe('claudeModels', () => {
  let dataDir: string;
  let store: StateStore;
  let openStores: StateStore[];
  let calls: string[];
  let isWorking: boolean;
  /** `/quit`, `/new` or `/sleep` came. */
  let isConversationOver: boolean;
  /** What a person does while the way back waits for the agent. */
  let whileRestarting: (() => Promise<void>) | null;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-models-'));
    openStores = [];
    await openStore();
    await store.upsertClaudeProfileRecord('work', {});
    await store.setClaudeProfileOverride(workTopic, 'work', 'operator');
    calls = [];
    isWorking = false;
    isConversationOver = false;
    whileRestarting = null;
  });

  afterEach(async () => {
    mock.timers.reset();
    await removeStoreFolder(dataDir, openStores);
  });

  /** The bot started (again) over the test's folder. */
  async function openStore(): Promise<void> {
    store = new StateStore(dataDir);
    openStores.push(store);
    await store.init();
  }

  const getName = (key: SessionKey): string => names[keyToString(key)] ?? 'another topic';

  function createModels(overrides: Partial<ClaudeModelsPorts> = {}) {
    return createClaudeModels({
      getState: () => store,
      resolveAccount: (configDir) => (configDir === null ? 'default' : configDir === workDir ? 'work' : null),
      getInstalledVersion: () => ({ kind: 'known', version: '2.1.358' }),
      tell: async (key, buildText) => { calls.push(`${getName(key)}: ${buildText()}`); },
      applyKeptModel: async (key, { isWorkAwaited }) => {
        await whileRestarting?.();
        if (isWorking && !isWorkAwaited) return false;
        if (store.getClaudeModel(key) === refusal.model && store.resolveClaudeProfileName(key) === 'default') return true; // it runs that one, there
        calls.push(`${getName(key)} restarts on ${store.getClaudeModel(key) ?? 'the default'}`);
        return true;
      },
      runMove: (key, run) => run({ waitForPicks: async () => {}, continueWork: async () => { calls.push(`${getName(key)} goes on`); }, checkIsConversationOver: () => isConversationOver }),
      ...overrides,
    });
  }

  const getCallsOf = (name: string): string[] => calls.filter((call) => call.startsWith(`${name}: `) || call.startsWith(`${name} `));
  const buildAnswer = (fields: Partial<TurnModelAnswer>): TurnModelAnswer =>
    ({ configDir: null, processLaunchedAtMs: 1, launchedModel: null, reportedModel: 'claude-opus-5-6', ...fields });
  const refusal = { configDir: null, model: 'claude-opus-9-9', actualModel: null };
  const refusalOnWork = { ...refusal, configDir: workDir };
  const replacement = { configDir: null, model: 'claude-opus-4-1', actualModel: 'claude-opus-5-6' };

  it('a start tells what the short names stand for on its account, kept over a restart of the bot', async () => {
    createModels().noteStart(workDir, { claudeCodeVersion: '2.1.358', isOtherProvider: false, versions: { opus: 'claude-opus-5-7' } });
    await store.flush();
    await openStore();
    const models = createModels();
    assert.deepEqual(models.getView('work').versions, { opus: 'claude-opus-5-7' });
    assert.ok(models.getView('default').exactModels.includes('claude-opus-5-7'), 'a version seen on one account is offered on the others');
    assert.deepEqual(models.getView('default').versions, {});
  });

  it('a folder that is no account of the bot is not noted', () => {
    const models = createModels();
    models.noteStart('/elsewhere', { claudeCodeVersion: '2.1.358', isOtherProvider: false, versions: { opus: 'claude-opus-5-7' } });
    assert.equal(models.getView('default').exactModels.includes('claude-opus-5-7'), false);
  });

  it('a refused pick is taken back in its topic, which goes on with the model before; the account no longer offers it', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'opus');
    models.noteAnswer(topic, buildAnswer({ launchedModel: 'opus' }));
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'opus');
    assert.deepEqual(calls, ['topic restarts on opus', `topic: ${refusedLine}\nBack to Opus. ${goesOn}`, 'topic goes on']);
    await store.setClaudeModelChoice(topic, 'claude-opus-4-7');
    await models.handleRejection(topic, { ...refusal, model: 'claude-opus-4-7' });
    assert.equal(store.getTopicChoices(topic).claudeModel, 'opus');
    assert.equal(models.getView('default').exactModels.includes('claude-opus-4-7'), false);
    assert.ok(models.getView('work').exactModels.includes('claude-opus-4-7'));
  });

  it('a refused first pick goes back to what the topic followed: General\'s model, or Claude\'s own choice', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.equal(store.getTopicChoices(topic).claudeModel, undefined, 'no choice of its own is left');
    assert.match(calls[1], /\nBack to default\. The agent goes on with it\.$/);
  });

  it('two messages refused one after the other make one way back: one restart, one notice, one «continue»', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    whileRestarting = async () => {
      whileRestarting = null;
      void models.handleRejection(topic, refusal);
    };
    await models.handleRejection(topic, refusal);
    assert.deepEqual(calls, ['topic restarts on the default', `topic: ${refusedLine}\nBack to default. ${goesOn}`, 'topic goes on']);
    calls = [];
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.equal(calls.length, 3, 'picked again and refused again: a way back of its own');
  });

  for (const isWorkFirst of [true, false]) {
    it(`General's model refused on one account only, ${isWorkFirst ? 'before' : 'after'} it answered on another: the topics there keep it`, async () => {
      const models = createModels();
      await store.setClaudeModelForAllTopics(general, 'opus');
      await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
      const steps = [
        () => models.handleRejection(workTopic, refusalOnWork),
        async () => models.noteAnswer(topic, buildAnswer({ launchedModel: 'claude-opus-9-9', reportedModel: 'claude-opus-9-9' })),
      ];
      for (const step of isWorkFirst ? steps : steps.reverse()) await step();
      assert.equal(store.getTopicDefaults().claudeModel, 'claude-opus-9-9');
      assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
      assert.equal(store.getClaudeModel(workTopic), 'opus');
      assert.deepEqual(calls, [
        'work topic restarts on opus',
        `work topic: ${refusedLine}\nBack to Opus. ${goesOn}`,
        `general: ${refusedLine}\nOn the account work it does not work. Topics there: Opus.`,
        'work topic goes on',
      ]);
    });
  }

  it('General is told once for an account, in the chat the model was picked in, whichever chat the topic is in', async () => {
    for (const [pickedIn, name] of [[privateGeneral, 'private general'], [general, 'general']] as const) {
      const models = createModels();
      calls = [];
      await store.setClaudeModelForAllTopics(pickedIn, 'claude-opus-9-9');
      await models.handleRejection(topic, refusal);
      await models.handleRejection(makeTelegramKey(424242, 7), refusal);
      const told = calls.filter((call) => call.includes('general: '));
      assert.deepEqual(told, [`${name}: ${refusedLine}\nOn the account Main it does not work. Topics there: Claude decides.`]);
      assert.deepEqual(calls.filter((call) => call.endsWith(' goes on')), ['topic goes on', 'another topic goes on']);
      assert.equal(calls.some((call) => call.includes('Pick another')), false);
    }
  });

  it('General\'s own agent refused is told once, in General', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    await models.handleRejection(general, refusal);
    assert.deepEqual(getCallsOf('general'), [
      'general restarts on the default',
      `general: ${refusedLine}\nOn the account Main it does not work. Topics there: Claude decides. ${goesOn}`,
      'general goes on',
    ]);
  });

  it('the model General had before is refused as well: Claude decides, and nothing goes round', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-4-1');
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'claude-opus-4-1');
    await models.handleRejection(topic, { ...refusal, model: 'claude-opus-4-1' });
    assert.equal(store.getClaudeModel(topic), null);
  });

  it('a pick that has answered on this account stays the person\'s: passed over for a day for the one before it, then tried again', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'sonnet');
    await store.setClaudeModelChoice(topic, 'haiku');
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    models.noteAnswer(topic, buildAnswer({ launchedModel: 'claude-opus-9-9', reportedModel: 'claude-opus-9-9' }));
    await models.handleRejection(topic, refusal);
    assert.deepEqual(calls, ['topic restarts on haiku', `topic: ${refusedLine}\nBack to Haiku. ${goesOn}`, 'topic goes on']);
    assert.equal(store.getTopicChoices(topic).claudeModel, 'claude-opus-9-9');
    mock.timers.tick(dayMs - 1);
    await store.flush();
    await openStore();
    assert.equal(store.getClaudeModel(topic), 'haiku');
    mock.timers.tick(1);
    assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
  });

  it('a pick refused on the account a limit move brought the topic to stays: it is back with the account it was made on', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await store.setClaudeProfileOverride(topic, 'work', 'limit');
    await models.handleRejection(topic, refusalOnWork);
    assert.equal(store.getClaudeModel(topic), null);
    await store.setClaudeProfileOverride(topic, 'default', 'limit');
    assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
  });

  it('a pick that has answered on one account is not lost to a refusal on another a person moves the topic to: it runs again back there', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'sonnet');
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    models.noteAnswer(topic, buildAnswer({ launchedModel: 'claude-opus-9-9', reportedModel: 'claude-opus-9-9' }));
    await store.setClaudeProfileOverride(topic, 'work', 'operator');
    await models.handleRejection(topic, refusalOnWork);
    assert.deepEqual(calls, ['topic restarts on sonnet', `topic: ${refusedLine}\nBack to Sonnet. ${goesOn}`, 'topic goes on']);
    await store.setClaudeProfileOverride(topic, 'default', 'operator');
    assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
  });

  for (const isMovedFirst of [true, false]) {
    it(`refused on the account a person ${isMovedFirst ? 'has just taken' : 'takes, during the way back,'} the topic from: the pick is tried on the new one, with the message, and nothing is said`, async () => {
      const models = createModels();
      const moveToWork = (): Promise<void> => store.setClaudeProfileOverride(topic, 'work', 'operator');
      await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
      if (isMovedFirst) await moveToWork();
      else whileRestarting = moveToWork;
      await models.handleRejection(topic, refusal);
      assert.deepEqual(calls, ['topic restarts on claude-opus-9-9', 'topic goes on']);
      assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
      assert.equal(models.getView('default').exactModels.includes('claude-opus-9-9'), false, 'the account it left does not have it');
    });
  }

  it('General moved to another account itself still hears that its model does not work on the one it left', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    await store.setClaudeProfileOverride(general, 'work', 'operator');
    await models.handleRejection(general, refusal);
    assert.deepEqual(calls, [
      'general restarts on claude-opus-9-9',
      `general: ${refusedLine}\nOn the account Main it does not work. Topics there: Claude decides.`,
      'general goes on',
    ]);
  });

  it('the same model picked again during the way back is a new pick, in a topic and in General: the old refusal does not take it back', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'sonnet');
    const pick = (): Promise<void> => store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await pick();
    whileRestarting = pick;
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
    assert.deepEqual(calls, ['topic goes on']);
    whileRestarting = null;
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'sonnet', 'refused once more, it goes');

    calls = [];
    const pickForAll = (): Promise<void> => store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    await store.setClaudeModelChoice(topic, null);
    await pickForAll();
    whileRestarting = pickForAll;
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
    assert.deepEqual(calls, ['topic goes on'], 'General is not told of a pick that was not tried yet');
  });

  for (const isProven of [true, false]) {
    it(`the ${isProven ? 'proven' : 'new'} pick answers the message behind the refused one: no restart, no notice, no «continue», the pick stays`, async () => {
      const models = createModels();
      const answer = buildAnswer({ launchedModel: 'claude-opus-9-9', reportedModel: 'claude-opus-9-9' });
      await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
      if (isProven) models.noteAnswer(topic, answer);
      whileRestarting = async () => models.noteAnswer(topic, answer);
      await models.handleRejection(topic, refusal);
      assert.deepEqual(calls, []);
      assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');

      whileRestarting = async () => {
        whileRestarting = null;
        models.noteAnswer(topic, answer);
        void models.handleRejection(topic, refusal);
      };
      await models.handleRejection(topic, refusal);
      assert.deepEqual(calls, ['topic restarts on the default', `topic: ${refusedLine}\nBack to default. ${goesOn}`, 'topic goes on'], 'refused after it answered: the last word counts');
    });
  }

  it('an answer in another topic is none here: the work goes on, on the model that proved to run', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    whileRestarting = async () => models.noteAnswer(makeTelegramKey(chatId, 13), buildAnswer({ launchedModel: 'claude-opus-9-9', reportedModel: 'claude-opus-9-9' }));
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
    assert.deepEqual(calls, ['topic goes on'], 'no one is told that a model does not work which does');
  });

  it('`/quit`, `/new` or `/sleep` during the way back ends it: nothing is said and nothing goes on', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    whileRestarting = async () => { isConversationOver = true; };
    await models.handleRejection(topic, refusal);
    assert.deepEqual(calls.filter((call) => !call.includes('restarts')), []);
    assert.equal(store.getClaudeModel(topic), null, 'the next conversation does not run into it');

    isConversationOver = false;
    whileRestarting = null;
    const slowModels = createModels({ tell: async () => { isConversationOver = true; } });
    await slowModels.handleRejection(topic, refusal);
    assert.equal(calls.includes('topic goes on'), false, 'it came while the notice waited in line');
  });

  it('a refused model a limit move brought gives way to the topic\'s own, and the agent goes on', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'sonnet');
    await store.setClaudeModelRun(topic, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.deepEqual(calls, ['topic restarts on sonnet', `topic: ${refusedLine}\nBack to Sonnet. ${goesOn}`, 'topic goes on']);
  });

  it('a model a person picks during the way back stands: the topic hears why the first one was not run, not that it is back', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    whileRestarting = () => store.setClaudeModelChoice(topic, 'haiku');
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'haiku');
    assert.deepEqual(calls, ['topic restarts on haiku', `topic: ${refusedLine}`, 'topic goes on']);
  });

  it('a process of an account the bot does not have: the topic is told where to pick another', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    await models.handleRejection(topic, { ...refusal, configDir: '/elsewhere' });
    assert.deepEqual(calls, [`topic: ${refusedLine}\nPick another: /model.`]);
  });

  it('General\'s model is tried again after a day, and when the account or its plan changes, not at every look at it; General hears once', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const models = createModels();
    await store.upsertClaudeProfileRecord('work', account);
    await store.setClaudeModelForAllTopics(general, 'claude-opus-4-7');
    const refuse = (): Promise<void> => models.handleRejection(workTopic, { ...refusalOnWork, model: 'claude-opus-4-7' });
    const checkIsTried = (): boolean => {
      const isOffered = models.getView('work').exactModels.includes('claude-opus-4-7');
      assert.equal(store.getClaudeModel(workTopic), isOffered ? 'claude-opus-4-7' : null, 'the list and the start say the same');
      return isOffered;
    };
    await refuse();
    assert.equal(checkIsTried(), false);
    await store.upsertClaudeProfileRecord('work', { ...account, statusCheckedAt: new Date().toISOString() });
    assert.equal(checkIsTried(), false, 'looked at again: the same account and plan');
    await store.upsertClaudeProfileRecord('work', { email: undefined, orgName: undefined, subscriptionType: undefined, loggedIn: false });
    assert.equal(checkIsTried(), false, 'whose it is cannot be read: no news');
    await store.upsertClaudeProfileRecord('work', { ...account, subscriptionType: 'pro' });
    assert.equal(checkIsTried(), true, 'another plan');
    await refuse();
    await store.upsertClaudeProfileRecord('work', { ...account, subscriptionType: 'pro', email: 'other@example.com' });
    assert.equal(checkIsTried(), true, 'another account');
    await refuse();
    mock.timers.tick(dayMs);
    assert.equal(checkIsTried(), true, 'a day later');
    await store.flush();
    await openStore();
    await refuse();
    assert.equal(getCallsOf('work topic').filter((call) => call.startsWith('work topic: ')).length, 4);
    assert.equal(getCallsOf('general').length, 1);
    await store.setClaudeModelForAllTopics(general, 'claude-opus-4-7');
    await refuse();
    assert.equal(getCallsOf('general').length, 2, 'picked again: a pick of its own');
  });

  it('what General had before is chosen by account: one refused on another account is still what the topics here go back to', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'sonnet');
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    await models.handleRejection(workTopic, refusalOnWork);
    await store.setClaudeModelForAllTopics(general, 'claude-fable-9-2');
    assert.equal(store.getClaudeModel(workTopic), 'claude-fable-9-2');
    await models.handleRejection(topic, { ...refusal, model: 'claude-fable-9-2' });
    await models.handleRejection(workTopic, { ...refusalOnWork, model: 'claude-fable-9-2' });
    assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
    assert.equal(store.getClaudeModel(workTopic), 'sonnet');
  });

  it('a picked version Claude Code runs another one for is taken back; its answered turn is not repeated', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-4-1');
    await models.handleRejection(topic, replacement);
    models.noteAnswer(topic, buildAnswer({ launchedModel: 'claude-opus-4-1' }));
    assert.equal(store.getTopicChoices(topic).claudeModel, undefined);
    assert.deepEqual(calls, ['topic restarts on the default', `topic: ${replacedLine}\nBack to default.`]);
  });

  it('a working agent is not cut short for it, and the notice says when it changes', async () => {
    const models = createModels();
    isWorking = true;
    await store.setClaudeModelChoice(topic, 'claude-opus-4-1');
    await models.handleRejection(topic, replacement);
    assert.deepEqual(calls, [`topic: ${replacedLine}\nBack to default. The agent is at work and takes it at its next start.`]);
  });

  it('a restart that fails is not hidden: the way back is told, and the start that follows says why it cannot run', async () => {
    const models = createModels({ applyKeptModel: async () => { throw new Error('no claude'); } });
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.deepEqual(calls, [`topic: ${refusedLine}\nBack to default.`, 'topic goes on']);
  });
});
