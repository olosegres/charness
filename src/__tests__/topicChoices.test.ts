/**
 * @description What a topic takes from General and what stays its own (`topicChoices.ts`, `StateStore`): the one-time reading of
 * an older state (which stored values a person chose), the Claude account a person chose against the bot's own moves, General's
 * pick of the account for all topics, «↩ Account for all topics», removing an account, and the settings General holds. The
 * stores are reloaded from disk where persistence is the point. The screens and the limit waits are the flows' own
 * (`limitRecoveryE2e`, `topicsFollowGeneralE2e`).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import { keyToString } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';
import { claudeJsonStreamAdapterName, claudePerTurnAdapterName, claudeTmuxAdapterName, openCodeAdapterName } from '../adapters/adapterNames';
import { getStoreAfterClaudeModelAnswer } from '../utils/claudeModelVersions';
import { buildTopicChoicesFromOldState, openCodeModelPrefsFileName, type TopicDefaults } from '../topicChoices';

const chatId = -1001111111111;
const generalTopic = makeTelegramKey(chatId, 0);
/** General of the private chat with the bot. */
const privateGeneral = makeTelegramKey(424242, 0);
const topicA = makeTelegramKey(chatId, 11);
const topicB = makeTelegramKey(chatId, 12);
const topicC = makeTelegramKey(chatId, 13);
const jiraIssue = makeJiraKey('PROJ-1');

const checkIsTelegramKeyString = (keyString: string): boolean => !keyString.startsWith('jira:');

describe('buildTopicChoicesFromOldState: what a person chose, read from an older state', () => {
  it('takes every stored kind a person set, and leaves the bot\'s own records out', () => {
    const [byHand, byLimit, oldRecord, output, stamps, tmux, perTurn, defaultMode, openCode, parked, modelOnly] =
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((thread) => keyToString(makeTelegramKey(chatId, thread)));
    const choices = buildTopicChoicesFromOldState({
      state: {
        agents: {
          [tmux]: { name: claudeTmuxAdapterName },
          [perTurn]: { name: openCodeAdapterName },
          [defaultMode]: { name: claudeJsonStreamAdapterName },
          [openCode]: { name: openCodeAdapterName, openCodeProfileId: 'second' },
          [keyToString(jiraIssue)]: { name: claudeTmuxAdapterName },
        },
        parkedSessions: {
          [perTurn]: { adapterName: claudePerTurnAdapterName },
          [parked]: { adapterName: openCodeAdapterName, openCodeProfileId: 'third' },
        },
        displayPrefs: {
          [output]: { thinking: 'minimal', toolResults: 'short', view: 'stream' },
          [keyToString(jiraIssue)]: { thinking: 'full' },
        },
        timestampThreads: [stamps],
        claudeProfileOverrides: { [byHand]: 'work', [byLimit]: 'work', [oldRecord]: 'default', [keyToString(jiraIssue)]: 'work' },
        claudeProfileOverrideSources: { [byHand]: 'operator', [byLimit]: 'limit', [keyToString(jiraIssue)]: 'limit' },
      },
      openCodeModels: { [openCode]: 'openai/gpt-5.5', [modelOnly]: 'openai/gpt-5.5-mini', [keyToString(jiraIssue)]: 'openai/gpt-5.5' },
      checkIsTelegramKeyString,
    });
    assert.deepEqual(choices, {
      [byHand]: { claudeAccount: 'work' },
      // A record older than its author is a person's in a topic; `default` chosen there counts too.
      [oldRecord]: { claudeAccount: 'default' },
      // The level kept at the built-in default is a choice too.
      [output]: { thinking: 'minimal', toolResults: 'short', view: 'stream' },
      [stamps]: { timestamps: true },
      [tmux]: { claudeMode: claudeTmuxAdapterName },
      [perTurn]: { claudeMode: claudePerTurnAdapterName },
      [openCode]: { openCode: { account: 'second', model: 'openai/gpt-5.5' } },
      [parked]: { openCode: { account: 'third' } },
      [modelOnly]: { openCode: { model: 'openai/gpt-5.5-mini' } },
    });
  });

  it('a tracker conversation with no author on its account record is the bot\'s', () => {
    assert.deepEqual(
      buildTopicChoicesFromOldState({ state: { agents: {}, claudeProfileOverrides: { [keyToString(jiraIssue)]: 'work' } }, openCodeModels: {}, checkIsTelegramKeyString }),
      {},
    );
  });
});

describe('StateStore: what a topic takes from General', () => {
  let dataDir = '';
  let openStores: StateStore[] = [];
  const folders: Array<{ dataDir: string; stores: StateStore[] }> = [];

  /** A store over the test's folder, read from disk. */
  async function openStore(): Promise<StateStore> {
    const store = new StateStore(dataDir);
    openStores.push(store);
    await store.init();
    return store;
  }

  async function openStoreWithAccounts(...names: string[]): Promise<StateStore> {
    const store = await openStore();
    for (const name of names) await store.upsertClaudeProfileRecord(name, { createdAt: '2026-10-01T00:00:00.000Z' });
    return store;
  }

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-choices-'));
    openStores = [];
    folders.push({ dataDir, stores: openStores });
  });

  after(async () => {
    for (const folder of folders) await removeStoreFolder(folder.dataDir, folder.stores);
  });

  const readStateFile = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  const writeOpenCodeModels = (models: Record<string, string>): void => fs.writeFileSync(path.join(dataDir, openCodeModelPrefsFileName), JSON.stringify(models));

  it('the first boot on an older state writes the choices once, changes nothing else, and a later boot reads no records as choices', async () => {
    const before = await openStoreWithAccounts('work');
    await before.setClaudeProfileOverride(topicA, 'work', 'operator');
    await before.setClaudeProfileOverride(topicB, 'work', 'limit');
    await before.flush();
    const oldState = readStateFile();
    delete oldState.topicChoices;
    // The release before already ran the person clock's own one-time pass.
    oldState.personActivityTrackingSince = 1;
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(oldState));
    writeOpenCodeModels({ [keyToString(topicC)]: 'openai/gpt-5.5' });

    const updated = await openStore();
    assert.deepEqual(updated.getTopicChoices(topicA), { claudeAccount: 'work' });
    assert.deepEqual(updated.getTopicChoices(topicB), {});
    assert.deepEqual(updated.getTopicChoices(topicC), { openCode: { model: 'openai/gpt-5.5' } });
    assert.equal(updated.resolveClaudeProfileName(topicA), 'work');
    assert.equal(updated.resolveClaudeProfileName(topicB), 'work');
    await updated.flush();
    const { topicChoices, ...rest } = readStateFile();
    assert.deepEqual(rest, oldState, 'the update changes nothing else');
    assert.ok(topicChoices);

    writeOpenCodeModels({ [keyToString(topicB)]: 'openai/gpt-5.5' });
    const rebooted = await openStore();
    assert.deepEqual(rebooted.getTopicChoices(topicB), {}, 'a record written after the pass is not a choice');
  });

  it('an older state with nothing chosen is marked as read, so a record written later never becomes a choice', async () => {
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 1, bindings: {}, agents: {}, messages: {} }));
    const updated = await openStore();
    await updated.flush();
    assert.deepEqual(readStateFile().topicChoices, {});

    writeOpenCodeModels({ [keyToString(topicA)]: 'openai/gpt-5.5' });
    const rebooted = await openStore();
    assert.deepEqual(rebooted.getTopicChoices(topicA), {});
  });

  it('a person\'s pick is the topic\'s choice and the bot\'s later move never erases it; a bot move alone chooses nothing', async () => {
    const store = await openStoreWithAccounts('work', 'spare');
    await store.setClaudeProfileOverride(topicA, 'work', 'operator');
    await store.setClaudeProfileOverride(topicA, 'spare', 'limit');
    await store.setClaudeProfileOverride(topicB, 'spare', 'spread');

    assert.deepEqual(store.getTopicChoices(topicA), { claudeAccount: 'work' });
    assert.equal(store.resolveClaudeProfileName(topicA), 'spare', 'the move is what the topic runs on');
    assert.equal(store.getClaudeAccountSource(topicA), 'limit');
    assert.deepEqual(store.getTopicChoices(topicB), {});
    assert.equal(store.getClaudeAccountSource(topicC), null);

    await store.setClaudeProfileOverride(topicA, null);
    assert.equal(store.resolveClaudeProfileName(topicA), 'work', 'without a record the choice applies');
    assert.equal(store.getClaudeAccountSource(topicA), 'operator');
  });

  it('General\'s account for all topics brings along the topics the bot moved; one chosen by hand stays, and returns to its choice when its present account is removed', async () => {
    const store = await openStoreWithAccounts('work', 'spare', 'team');
    await store.setClaudeProfileOverride(topicA, 'work', 'limit');
    await store.setClaudeProfileOverride(topicB, 'spare', 'operator');
    await store.setClaudeProfileOverride(topicB, 'work', 'limit');
    await store.setClaudeProfileOverride(generalTopic, 'work', 'limit');

    await store.setClaudeAccountForAllTopics(generalTopic, 'team');
    assert.equal(store.resolveClaudeProfileName(topicA), 'team');
    assert.equal(store.getClaudeProfileOverride(topicA), undefined);
    assert.equal(store.resolveClaudeProfileName(generalTopic), 'team', 'General\'s own agent comes along');
    assert.equal(store.resolveClaudeProfileName(topicB), 'work');
    assert.equal(store.resolveClaudeProfileName(topicC), 'team');

    const moved = await store.removeClaudeProfileRecord('work');
    assert.deepEqual(moved.map(keyToString), [keyToString(topicB)]);
    assert.equal(store.resolveClaudeProfileName(topicB), 'spare');
  });

  it('a choice equal to General\'s account counts: General\'s later pick leaves the topic on it', async () => {
    const store = await openStoreWithAccounts('work', 'spare');
    await store.setClaudeAccountForAllTopics(generalTopic, 'work');
    await store.setClaudeProfileOverride(topicA, 'work', 'operator');
    await store.setClaudeAccountForAllTopics(generalTopic, 'spare');
    assert.equal(store.resolveClaudeProfileName(topicA), 'work');
    assert.equal(store.resolveClaudeProfileName(topicB), 'spare');
  });

  it('«↩ Account for all topics» drops the topic\'s choice and record; removing an account drops the choices that name it', async () => {
    const store = await openStoreWithAccounts('work', 'spare');
    await store.setClaudeProfileOverride(topicA, 'work', 'operator');
    await store.setClaudeProfileOverride(topicB, 'spare', 'operator');
    await store.setClaudeProfileOverride(topicB, 'default', 'limit');

    await store.followGeneralClaudeAccount(topicA);
    assert.deepEqual(store.getTopicChoices(topicA), {});
    assert.equal(store.getClaudeProfileOverride(topicA), undefined);

    const moved = await store.removeClaudeProfileRecord('spare');
    assert.deepEqual(moved.map(keyToString), [keyToString(topicB)]);
    assert.deepEqual(store.getTopicChoices(topicB), {});
    assert.equal(store.resolveClaudeProfileName(topicB), 'default', 'the bot\'s record of another account stays');
  });

  it('what a topic runs on Claude is put back exactly: the account and who picked it, the models, and following General', async () => {
    const store = await openStoreWithAccounts('work', 'spare');
    await store.setClaudeProfileOverride(topicA, 'work', 'operator');
    await store.setClaudeModelChoice(topicA, 'haiku');
    await store.setClaudeModelChoice(topicA, 'opus');
    await store.setClaudeProfileOverride(topicB, 'work', 'limit');
    await store.setClaudeModelRun(topicB, 'sonnet');
    await store.flush();
    const before = readStateFile();
    const places = [topicA, topicB, topicC].map((key) => ({ key, place: store.getClaudePlace(key) }));

    const pickElsewhere = async (): Promise<void> => {
      for (const { key } of places) {
        await store.setClaudeProfileOverride(key, 'spare', 'operator');
        await store.setClaudeModelChoice(key, 'fable');
        await store.setClaudeModelRun(key, 'sonnet[1m]');
      }
    };
    await pickElsewhere();
    for (const { key, place } of places) await store.restoreClaudePlace(key, place);
    await store.flush();
    const after = readStateFile();
    for (const field of ['claudeProfileOverrides', 'claudeProfileOverrideSources', 'topicChoices', 'claudeModelRuns', 'claudeModelsBefore']) assert.deepEqual(after[field], before[field], field);
    assert.equal(store.getClaudeAccountSource(topicA), 'operator');
    assert.equal(store.getClaudeAccountSource(topicC), null, 'it follows General');

    // A person picked a model meanwhile: it stays.
    await pickElsewhere();
    await store.restoreClaudePlace(topicA, store.getClaudePlace(topicC), { isModelKept: true });
    assert.equal(store.getTopicChoices(topicA).claudeModel, 'fable');
  });

  it('a Claude model is the topic\'s choice, else General\'s; a limit move\'s model sits on top until a new conversation, a choice in the topic or General\'s pick', async () => {
    const store = await openStore();
    assert.equal(store.getClaudeModel(topicA), null, 'nothing chosen: Claude decides');
    await store.setClaudeModelForAllTopics(generalTopic, 'opus');
    await store.setClaudeModelChoice(topicB, 'haiku');
    await store.setClaudeModelRun(topicA, 'sonnet');
    await store.setClaudeModelRun(topicB, 'sonnet');
    await store.setClaudeModelRun(generalTopic, 'sonnet');
    await store.setClaudeModelRun(jiraIssue, 'sonnet');
    assert.equal(store.getClaudeModel(topicB), 'sonnet', 'the move is what the topic runs on');
    assert.equal(store.getClaudeModel(jiraIssue), null, 'a tracker conversation keeps none and takes none of General\'s');

    await store.flush();
    const rebooted = await openStore();
    assert.equal(rebooted.getClaudeModel(topicA), 'sonnet');

    await rebooted.clearAgentSessionIds(topicB);
    assert.equal(rebooted.getClaudeModel(topicB), 'haiku', 'a new conversation runs the topic\'s own model again');

    await rebooted.setClaudeModelRun(topicB, 'sonnet');
    await rebooted.setClaudeModelForAllTopics(generalTopic, 'fable');
    assert.equal(rebooted.getClaudeModel(topicA), 'fable');
    assert.equal(rebooted.getClaudeModel(generalTopic), 'fable', 'General\'s own agent follows the pick too');
    assert.equal(rebooted.getClaudeModel(topicB), 'sonnet', 'a topic with a model of its own is not touched');

    await rebooted.setClaudeModelChoice(topicB, 'opus');
    assert.equal(rebooted.getClaudeModel(topicB), 'opus', 'a choice replaces what the move brought');

    await rebooted.setClaudeModelForAllTopics(generalTopic, null);
    assert.equal(rebooted.getClaudeModel(topicA), null);
    await rebooted.flush();
    assert.equal(readStateFile().claudeModelRuns, undefined);
  });

  const refused = 'claude-opus-9-9';
  /** `account` answered on `models`, as `claudeModels.ts` notes it. */
  const noteAnswered = (store: StateStore, account: string, models: string[]): void => {
    store.setClaudeModels(models.reduce((kept, model) => getStoreAfterClaudeModelAnswer(kept, account, model, model), store.getClaudeModels()));
  };

  it('a topic goes back over its earlier picks to one its account runs, then to General\'s; what it goes back to outlives a restart', async () => {
    const store = await openStore();
    await store.setClaudeModelForAllTopics(generalTopic, 'haiku');
    for (const model of ['opus', 'claude-opus-9-1', refused]) await store.setClaudeModelChoice(topicA, model);
    store.noteClaudeModelRefusal('default', 'claude-opus-9-1');
    assert.equal(store.getClaudeModel(topicA), refused);
    store.noteClaudeModelRefusal('default', refused);
    await store.flush();
    const rebooted = await openStore();
    assert.equal(rebooted.getClaudeModel(topicA), 'opus');
    assert.equal(rebooted.getPassedOverClaudeModel(topicA), refused);
    rebooted.noteClaudeModelRefusal('default', 'opus');
    assert.equal(rebooted.getClaudeModel(topicA), 'haiku');
    assert.equal(rebooted.getPassedOverClaudeModel(topicB), null);

    await rebooted.setClaudeModelChoice(topicA, 'opus');
    assert.equal(rebooted.getClaudeModel(topicA), 'opus', 'picked again, it is tried again');
    assert.equal(rebooted.getPassedOverClaudeModel(topicA), null);
    await rebooted.setClaudeModelChoice(topicA, null);
    rebooted.noteClaudeModelRefusal('default', 'haiku');
    assert.equal(rebooted.getClaudeModel(topicA), null, '«As in General» leaves nothing of its own to go back to');
    await rebooted.flush();
    assert.equal(readStateFile().claudeModelsBefore, undefined);
  });

  it('General\'s Claude model stays for all topics: only those on an account that was refused it run the one General had before, else Claude decides', async () => {
    const store = await openStore();
    await store.upsertClaudeProfileRecord('work', {});
    await store.setClaudeProfileOverride(topicB, 'work', 'operator');
    await store.setClaudeModelForAllTopics(generalTopic, 'opus');
    await store.setClaudeModelForAllTopics(privateGeneral, 'claude-opus-9-9');
    store.noteClaudeModelRefusal('work', 'claude-opus-9-9');
    await store.flush();
    const rebooted = await openStore();
    assert.equal(rebooted.getClaudeModel(topicA), 'claude-opus-9-9');
    assert.equal(rebooted.getClaudeModel(topicB), 'opus');
    assert.deepEqual(rebooted.getClaudeModelForAllPickedIn(), privateGeneral, 'the one General hears of it');
    assert.equal(rebooted.getPassedOverClaudeModel(topicB), 'claude-opus-9-9');
    rebooted.noteClaudeModelRefusal('work', 'opus');
    assert.equal(rebooted.getClaudeModel(topicB), null);
    assert.equal(rebooted.getTopicDefaults().claudeModel, 'claude-opus-9-9');
  });

  it('a pick in General is tried on every account again, and «Claude decides» leaves nothing to go back to', async () => {
    const store = await openStore();
    await store.setClaudeModelForAllTopics(generalTopic, 'opus');
    await store.setClaudeModelForAllTopics(generalTopic, refused);
    for (const account of ['default', 'work']) store.noteClaudeModelRefusal(account, refused);
    await store.setClaudeModelForAllTopics(generalTopic, refused);
    assert.deepEqual([store.getClaudeModelForAllOn('default'), store.getClaudeModelForAllOn('work')], [refused, refused]);
    store.noteClaudeModelRefusal('default', refused);
    assert.equal(store.getClaudeModel(topicA), 'opus');
    await store.setClaudeModelForAllTopics(generalTopic, null);
    assert.equal(store.getClaudeModel(topicA), null);
    assert.equal(store.getClaudeModelForAllPickedIn(), null);
  });

  it('a refused model that never answered on any account is taken from the topic alone: what a limit move brought, then the topic\'s own pick', async () => {
    const store = await openStore();
    const refuse = async (model: string): Promise<void> => {
      store.noteClaudeModelRefusal('default', model);
      await store.takeBackClaudeModel(topicA, model, 'default');
    };
    await store.setClaudeModelForAllTopics(generalTopic, 'haiku');
    await store.setClaudeModelChoice(topicA, 'sonnet');
    await store.setClaudeModelRun(topicA, refused);
    await refuse(refused);
    assert.equal(store.getClaudeModel(topicA), 'sonnet', 'the move\'s model was nobody\'s pick');

    await store.setClaudeModelChoice(topicA, refused);
    await refuse(refused);
    await refuse(refused);
    assert.equal(store.getClaudeModel(topicA), 'sonnet', 'a model it does not have is not taken from it');
    await refuse('sonnet');
    assert.equal(store.getClaudeModel(topicA), 'haiku');
    await refuse('haiku');
    assert.equal(store.getTopicDefaults().claudeModel, 'haiku', 'General\'s is no topic\'s to take back');

    await store.setClaudeModelChoice(topicA, refused);
    noteAnswered(store, 'work', [refused]);
    await refuse(refused);
    assert.equal(store.getTopicChoices(topicA).claudeModel, refused, 'it did answer on another account');
  });

  it('a removed Claude account takes what was known of its models along: one added under its name starts anew', async () => {
    const store = await openStore();
    await store.upsertClaudeProfileRecord('work', {});
    await store.setClaudeModelForAllTopics(generalTopic, refused);
    for (const account of ['work', 'default']) {
      store.noteClaudeModelRefusal(account, refused);
      assert.equal(store.noteClaudeModelForAllTold(account), true);
    }
    await store.removeClaudeProfileRecord('work');
    assert.deepEqual(Object.keys(store.getClaudeModels().accounts), ['default']);
    assert.deepEqual([store.noteClaudeModelForAllTold('work'), store.noteClaudeModelForAllTold('default')], [true, false]);
  });

  it('what is known of the Claude models outlives a restart, and a broken record in the file is no model', async () => {
    const store = await openStore();
    assert.deepEqual(store.getClaudeModels(), { accounts: {}, seen: [] });
    const known = { accounts: { default: { claudeCodeVersion: '2.1.358', isOtherProvider: false, versions: { opus: 'claude-opus-5-6' } } }, seen: ['claude-opus-5-6'] };
    store.setClaudeModels(known);
    await store.flush();
    const rebooted = await openStore();
    assert.deepEqual(rebooted.getClaudeModels(), known);
  });

  it('a setting is the topic\'s choice, else General\'s value for a Telegram topic only, and General\'s pick replaces what its own agent kept', async () => {
    const store = await openStore();
    await store.setTopicChoice(generalTopic, 'view', 'stream');
    await store.setTopicDefault(generalTopic, 'view', 'answers');
    await store.setTopicChoice(topicA, 'view', 'stream');

    assert.deepEqual(store.getTopicChoices(generalTopic), {});
    assert.equal(store.getTopicSetting(generalTopic, 'view'), 'answers');
    assert.equal(store.getTopicSetting(topicA, 'view'), 'stream');
    assert.equal(store.getTopicSetting(topicB, 'view'), 'answers');
    assert.equal(store.getTopicSetting(jiraIssue, 'view'), undefined);

    await store.setTopicChoice(topicA, 'view', null);
    await store.setTopicDefault(generalTopic, 'view', null);
    assert.equal(store.getTopicSetting(topicA, 'view'), undefined);
    await store.flush();
    assert.equal(readStateFile().topicDefaults, undefined);
    assert.deepEqual(readStateFile().topicChoices, {});
  });

  it('a tracker conversation takes none of General\'s values, whichever are set', async () => {
    const store = await openStore();
    const jiraPrefsBefore = store.getDisplayPrefs(jiraIssue);
    const defaults: Required<TopicDefaults> = {
      thinking: 'full', toolResults: 'full', subagent: 'full', view: 'answers', timestamps: true,
      claudeModel: 'opus', claudeMode: 'claude-per-turn', openCode: { model: 'openai/o3' },
    };
    for (const setting of Object.keys(defaults) as (keyof TopicDefaults)[]) await store.setTopicDefault(generalTopic, setting, defaults[setting]);

    for (const setting of Object.keys(defaults) as (keyof TopicDefaults)[]) {
      assert.equal(store.getTopicSetting(jiraIssue, setting), undefined, setting);
      assert.notEqual(store.getTopicSetting(topicA, setting), undefined, `${setting}: a Telegram topic takes it`);
    }
    assert.deepEqual(store.getDisplayPrefs(jiraIssue), jiraPrefsBefore);
    assert.equal(store.getClaudeModel(jiraIssue), null);
  });
});
