/**
 * @description What the bot does with what Claude Code tells of its models (`claudeModels.ts`), over a real `StateStore`: the model screens
 * learn the versions from starts and answers, and a model Claude Code did not take is taken back — in the topic it was picked in, or in
 * General for all topics —, the topic is told, and the interrupted work goes on.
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

import { createClaudeModels } from '../claudeModels';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';
import { StateStore } from '../state';
import type { TurnModelAnswer } from '../types';
import { removeStoreFolder } from './stateStoreTestKit';

const chatId = -1001111111111;
const general = makeTelegramKey(chatId, 0);
const topic = makeTelegramKey(chatId, 11);
const workDir = '/data/dir/claude-profiles/work';
const refusedLine = '⚠️ Claude Code did not take the model Opus 9.9: it may not exist, or this account has no access to it.';
const replacedLine = '⚠️ Claude Code no longer runs Opus 4.1: it started Opus 5.6 instead.';

describe('claudeModels', () => {
  let dataDir: string;
  let store: StateStore;
  let openStores: StateStore[];
  let calls: string[];
  let isWorking: boolean;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-models-'));
    openStores = [];
    await openStore();
    calls = [];
    isWorking = false;
  });

  afterEach(() => removeStoreFolder(dataDir, openStores));

  /** The bot started (again) over the test's folder. */
  async function openStore(): Promise<void> {
    store = new StateStore(dataDir);
    openStores.push(store);
    await store.init();
  }

  function createModels() {
    const name = (key: SessionKey): string => (keyToString(key) === keyToString(general) ? 'general' : 'topic');
    return createClaudeModels({
      getState: () => store,
      resolveAccount: (configDir) => (configDir === null ? 'default' : configDir === workDir ? 'work' : null),
      getInstalledVersion: () => '2.1.358',
      getGeneralKey: () => general,
      checkIsWorking: () => isWorking,
      tell: async (key, buildText) => { calls.push(`${name(key)}: ${buildText()}`); },
      applyKeptModel: async (key) => { calls.push(`${name(key)} restarts on ${store.getClaudeModel(key) ?? 'the default'}`); },
      continueWork: async (key) => { calls.push(`${name(key)} goes on`); },
    });
  }

  const buildAnswer = (fields: Partial<TurnModelAnswer>): TurnModelAnswer =>
    ({ configDir: null, processLaunchedAtMs: 1, launchedModel: null, reportedModel: 'claude-opus-5-6', ...fields });
  const refusal = { configDir: null, model: 'claude-opus-9-9', actualModel: null };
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
    store.endClaudeModelTrial(topic);
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'opus');
    assert.deepEqual(calls, ['topic restarts on opus', `topic: ${refusedLine}\nBack to Opus. The agent goes on with it.`, 'topic goes on']);
  });

  it('a refused first pick goes back to what the topic followed: General\'s model, or Claude\'s own choice', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.equal(store.getTopicChoices(topic).claudeModel, undefined, 'no choice of its own is left');
    assert.match(calls[1], /\nBack to default\. The agent goes on with it\.$/);
  });

  it('General\'s refused pick is taken back for all topics; General hears of it too', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.equal(store.getTopicDefaults().claudeModel, undefined);
    assert.deepEqual(calls, [
      'topic restarts on the default',
      `topic: ${refusedLine}\nAll topics are back to default. The agent goes on with it.`,
      `general: ${refusedLine}\nAll topics are back to default.`,
      'topic goes on',
    ]);
    calls = [];
    await models.handleRejection(makeTelegramKey(chatId, 12), refusal);
    assert.equal(calls.some((call) => call.startsWith('general:')), false, 'the next topic that ran it goes on too, General is told once');
    assert.ok(calls.includes('topic goes on'));
  });

  it('General\'s own agent refused is told once, in General', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-9-9');
    await models.handleRejection(general, refusal);
    assert.deepEqual(calls.filter((call) => call.startsWith('general: ')), [`general: ${refusedLine}\nAll topics are back to default. The agent goes on with it.`]);
  });

  it('a pick that had answered before is kept when it is refused later: the topic is told where to pick another, and no work is repeated', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    models.noteAnswer(topic, buildAnswer({ launchedModel: 'claude-opus-9-9', reportedModel: 'claude-opus-9-9' }));
    await models.handleRejection(topic, refusal);
    assert.equal(store.getClaudeModel(topic), 'claude-opus-9-9');
    assert.deepEqual(calls, [`topic: ${refusedLine}\nPick another: /model.`]);
  });

  it('General\'s pick is proven by a topic that follows it, not by one with a model of its own', async () => {
    const models = createModels();
    await store.setClaudeModelForAllTopics(general, 'claude-opus-5-5');
    await store.setClaudeModelChoice(topic, 'claude-opus-5-5');
    const answer = buildAnswer({ launchedModel: 'claude-opus-5-5', reportedModel: 'claude-opus-5-5' });
    models.noteAnswer(topic, answer);
    assert.equal(store.getClaudeModelTrial(topic), null);
    assert.notEqual(store.getClaudeModelTrial(general), null);
    models.noteAnswer(makeTelegramKey(chatId, 12), answer);
    assert.equal(store.getClaudeModelTrial(general), null);
  });

  it('a picked version Claude Code runs another one for is taken back; its answered turn is not repeated', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-4-1');
    await models.handleRejection(topic, replacement);
    models.noteAnswer(topic, buildAnswer({ launchedModel: 'claude-opus-4-1' }));
    assert.equal(store.getTopicChoices(topic).claudeModel, undefined);
    assert.deepEqual(calls, ['topic restarts on the default', `topic: ${replacedLine}\nBack to default.`]);
  });

  it('a working agent is not cut short for it', async () => {
    const models = createModels();
    isWorking = true;
    await store.setClaudeModelChoice(topic, 'claude-opus-4-1');
    await models.handleRejection(topic, replacement);
    assert.deepEqual(calls, [`topic: ${replacedLine}\nBack to default.`]);
  });

  it('a version kept for long and retired meanwhile is told once in the topic, not at every start', async () => {
    const models = createModels();
    await store.setClaudeModelChoice(topic, 'claude-opus-4-1');
    store.endClaudeModelTrial(topic);
    await models.handleRejection(topic, replacement);
    await models.handleRejection(topic, replacement);
    assert.deepEqual(calls, [`topic: ${replacedLine}\nPick another: /model.`]);
    assert.equal(models.getView('default').exactModels.some((model) => model.includes('opus-4-1')), false);
  });

  it('a restart that fails is not hidden: the way back is told, and the start that follows says why it cannot run', async () => {
    const models = createClaudeModels({
      getState: () => store,
      resolveAccount: () => 'default',
      getInstalledVersion: () => null,
      getGeneralKey: () => general,
      checkIsWorking: () => false,
      tell: async (_key, buildText) => { calls.push(buildText()); },
      applyKeptModel: async () => { throw new Error('no claude'); },
      continueWork: async () => { calls.push('goes on'); },
    });
    await store.setClaudeModelChoice(topic, 'claude-opus-9-9');
    await models.handleRejection(topic, refusal);
    assert.deepEqual(calls, [`${refusedLine}\nBack to default.`, 'goes on']);
  });
});
