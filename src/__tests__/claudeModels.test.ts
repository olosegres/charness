/**
 * @description What the bot does with what Claude Code tells of its models (`claudeModels.ts`), over a real `StateStore`: the model screens
 * learn the versions from starts and answers, and a topic whose model Claude Code did not take steps back to the one before, is told, and
 * goes on with its work — General's model staying for the topics on every other account.
 *
 * The pick, the refused turn and the way back through the real bot: `claudeModelVersionsE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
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

describe('claudeModels', () => {
  let dataDir: string;
  let store: StateStore;
  let openStores: StateStore[];
  let calls: string[];
  let isWorking: boolean;
  let logins: Record<string, string | null>;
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
    logins = { default: 'login-1', work: 'login-2' };
    whileRestarting = null;
  });

  afterEach(() => removeStoreFolder(dataDir, openStores));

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
      readLogin: (account) => logins[account] ?? null,
      getInstalledVersion: () => ({ kind: 'known', version: '2.1.358' }),
      tell: async (key, buildText) => { calls.push(`${getName(key)}: ${buildText()}`); },
      applyKeptModel: async (key, { isWorkAwaited }) => {
        await whileRestarting?.();
        if (isWorking && !isWorkAwaited) return false;
        calls.push(`${getName(key)} restarts on ${store.getClaudeModel(key) ?? 'the default'}`);
        return true;
      },
      runMove: (key, run) => run({ waitForPicks: async () => {}, continueWork: async () => { calls.push(`${getName(key)} goes on`); } }),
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
    assert.deepEqual(store.getClaudeModels().accounts.default.refused, ['claude-opus-9-9']);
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

  it('a pick that worked for long and is refused now is taken back too: the topic goes on with General\'s', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'sonnet');
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    models.noteAnswer(topic, buildAnswer({ launchedModel: 'claude-opus-9-9', reportedModel: 'claude-opus-9-9' }));
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'sonnet');
    assert.deepEqual(calls, ['topic restarts on sonnet', `topic: ${refusedLine}\nBack to Sonnet. ${goesOn}`, 'topic goes on']);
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

  it('a new sign-in on the account forgets what the one before was refused: the list offers it, and General\'s model is tried again', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-4-7');
    await models.handleRejection(workTopic, { ...refusalOnWork, model: 'claude-opus-4-7' });
    assert.equal(models.getLaunchModel(workTopic), null);
    assert.equal(models.getView('work').exactModels.includes('claude-opus-4-7'), false);
    logins.work = null;
    assert.equal(models.getLaunchModel(workTopic), null, 'a login that cannot be read is no new one');
    logins.work = 'login-3';
    assert.ok(models.getView('work').exactModels.includes('claude-opus-4-7'));
    assert.equal(models.getLaunchModel(workTopic), 'claude-opus-4-7');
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
