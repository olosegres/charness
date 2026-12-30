/**
 * @description The setting «after how long an unanswered question is withdrawn» as it is stored and read: the hours that apply (the
 * topic's own, else General's, else 24 h; 0 = never), the topics' own values in the StateStore and General's in `settings.json`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StateStore } from '../state';
import type { SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { createEmptyInstanceSettings, createQuestionWithdrawSettingsReader, resetInstanceSettingsCache, saveInstanceSettingsChange, validateInstanceSettings } from '../instanceSettings';
import { checkIsQuestionWithdrawHours, defaultQuestionWithdrawHours, resolveQuestionWithdrawHours } from '../utils/questionWithdrawHours';
import { removeStoreFolder } from './stateStoreTestKit';

const threadA: SessionKey = makeTelegramKey(-1001111111111, 11);
const threadB: SessionKey = makeTelegramKey(-1001111111111, 22);

describe('the hours that apply to a topic', () => {
  it('the topic\'s own value, else General\'s, else 24 h; never (0) is a value of its own', () => {
    assert.equal(defaultQuestionWithdrawHours, 24);
    assert.equal(resolveQuestionWithdrawHours(undefined, undefined), 24);
    assert.equal(resolveQuestionWithdrawHours(undefined, 6), 6);
    assert.equal(resolveQuestionWithdrawHours(3, 6), 3);
    assert.equal(resolveQuestionWithdrawHours(0, 6), 0, 'a topic\'s «never» beats General\'s hours');
    assert.equal(resolveQuestionWithdrawHours(undefined, 0), 0, 'General\'s «never» is not «unset»');
  });

  it('a value is whole hours from 1 to 30 days, or 0', () => {
    for (const value of [0, 1, 24, 36, 720]) assert.equal(checkIsQuestionWithdrawHours(value), true, `${value}`);
    for (const value of [-1, 0.5, 1.5, 721, Number.NaN, Number.POSITIVE_INFINITY, undefined, '24', null]) {
      assert.equal(checkIsQuestionWithdrawHours(value), false, `${value}`);
    }
  });
});

describe('General\'s value in settings.json', () => {
  let folder: string;
  let settingsPath: string;

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-qwd-'));
    settingsPath = path.join(folder, 'settings.json');
    resetInstanceSettingsCache();
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('`questionWithdrawHours` is whole hours or 0, not set in an empty file; a wrong value is an error naming the field', () => {
    for (const value of [0, 1, 48, 720]) {
      const result = validateInstanceSettings({ questionWithdrawHours: value });
      assert.equal(result.ok && result.config.questionWithdrawHours, value);
    }
    assert.equal(createEmptyInstanceSettings().questionWithdrawHours, null);
    for (const wrong of [-1, 1.5, 721, '24']) {
      const bad = validateInstanceSettings({ questionWithdrawHours: wrong });
      assert.equal(bad.ok, false, `${wrong}`);
      assert.match(bad.ok ? '' : bad.errors.join('\n'), /^settings\.json questionWithdrawHours: /);
    }
  });

  it('is written only when set, a change keeps it, and the reader sees the file as it is now', () => {
    const errors: string[] = [];
    const read = createQuestionWithdrawSettingsReader(() => settingsPath, (line) => errors.push(line));
    assert.equal(read(), null, 'no file: not set');
    assert.equal(saveInstanceSettingsChange(settingsPath, { questionWithdrawHours: 0 }), null);
    assert.equal(read(), 0);
    assert.equal(saveInstanceSettingsChange(settingsPath, { defaultEffort: 'high' }), null);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high', questionWithdrawHours: 0 });
    assert.equal(saveInstanceSettingsChange(settingsPath, { questionWithdrawHours: null }), null);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { defaultEffort: 'high' });
    assert.deepEqual(errors, []);
  });
});

describe('a topic\'s own value in the StateStore', () => {
  let dataDir: string;
  let fakeHome: string;
  let originalHome: string | undefined;
  let createdStores: StateStore[] = [];

  async function createStore(): Promise<StateStore> {
    const store = new StateStore(dataDir, { saveDebounceMs: 20 });
    createdStores.push(store);
    await store.init();
    return store;
  }

  function readStateFile(): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  }

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-qwd-'));
    dataDir = path.join(fakeHome, '.charness');
    fs.mkdirSync(dataDir, { recursive: true });
    originalHome = process.env.HOME;
    process.env.HOME = fakeHome;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await removeStoreFolder(fakeHome, createdStores);
    createdStores = [];
  });

  it('survives a reload, touches no other topic, and `null` hands the topic back to General', async () => {
    const store = await createStore();
    assert.equal(store.getQuestionWithdrawOverride(threadA), undefined);
    await store.setQuestionWithdrawOverride(threadA, 0);
    await store.setQuestionWithdrawOverride(threadB, 36);
    await store.flush();

    const reloaded = await createStore();
    assert.equal(reloaded.getQuestionWithdrawOverride(threadA), 0);
    assert.equal(reloaded.getQuestionWithdrawOverride(threadB), 36);
    await reloaded.setQuestionWithdrawOverride(threadA, null);
    await reloaded.flush();
    assert.deepEqual(readStateFile().questionWithdrawOverrides, { [`${threadB.space}:${threadB.thread}`]: 36 });
    await reloaded.setQuestionWithdrawOverride(threadB, null);
    await reloaded.flush();
    assert.equal('questionWithdrawOverrides' in readStateFile(), false);
  });

  it('a value that is no number of hours — a hand-edited state file — counts as none', async () => {
    const store = await createStore();
    await store.setQuestionWithdrawOverride(threadA, 6);
    await store.flush();
    const state = readStateFile();
    state.questionWithdrawOverrides = { [`${threadA.space}:${threadA.thread}`]: 1000 };
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(state));

    const reloaded = await createStore();
    assert.equal(reloaded.getQuestionWithdrawOverride(threadA), undefined);
  });
});

describe('the bot\'s one reader of the setting', () => {
  it('asks the topic\'s own value first, then General\'s file', () => {
    const botSource = fs.readFileSync(path.resolve(__dirname, '../bot.ts'), 'utf8');
    assert.match(botSource, /function readQuestionWithdrawHours\(key: SessionKey\): number \{\s*return resolveQuestionWithdrawHours\(state\.getQuestionWithdrawOverride\(key\), readInstanceQuestionWithdrawHours\(\) \?\? undefined\);\s*\}/);
  });
});
