/**
 * @description Which OpenCode backend an instance runs (`openCodeV2/selectOpenCodeVersion.ts`): OpenCode 2 only with an
 * `ACTIVE.json` naming the pin in its data dir. The hot supervisor asks too, so the selector reaches no adapter. In the second half
 * this process has that file, pointing at the fake server: the bot's OpenCode topics, its model picker and its display commands run
 * on the OpenCode 2 backend. OpenCode 1 is what every other test file runs, `displayModes.test.ts` among them.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { AgentBackendNoticeError } from '../adapters/backendUnavailableError';
import { getAdapter, getOpenCodeProfileAdapter, registerTopicFolderReader, removeOpenCodeAccount, setThreadAdapter } from '../adapters/createAdapter';
import { createDisplayModes } from '../connectors/telegram/commands/displayModes';
import { createModelProviders } from '../connectors/telegram/commands/modelProviders';
import { t } from '../i18n';
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { readOpenCodeV2Activation } from '../openCodeV2/selectOpenCodeVersion';
import { modelPickerBackCallback } from '../utils/modelPickerPlan';
import { recentModelsOpenCallback } from '../utils/modelRecentPlan';
import { createOpenCodeProfile } from '../utils/openCodeProfiles';
import type { ProviderConnectResult } from '../utils/providerConnectPlan';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';
import { projectRoot, readProjectCompilerOptions, walkImportGraph } from './importGraphKit';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';
import { getTestDataDir } from './testOwnedDirectory';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-selector-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function writeActivation(dataDirectory: string, content: string): void {
  fs.mkdirSync(path.join(dataDirectory, 'opencode2'), { recursive: true });
  fs.writeFileSync(path.join(dataDirectory, 'opencode2', 'ACTIVE.json'), content);
}

describe('the activation of a data dir', () => {
  const read = (content: string | null) => {
    const dataDirectory = fs.mkdtempSync(path.join(root, 'data-'));
    if (content !== null) writeActivation(dataDirectory, content);
    return readOpenCodeV2Activation(dataDirectory);
  };
  const committed = { gen: 'g1', pin: pinnedOpenCodeV2Version, committedAt: '2026-01-01T00:00:00Z' };

  test('naming the pin it is OpenCode 2, with the operator\'s own server when one is named', () => {
    assert.deepEqual(read(JSON.stringify(committed)), { signInFirst: [] });
    assert.deepEqual(read(JSON.stringify({ ...committed, externalUrl: 'http://127.0.0.1:5000' })), { externalUrl: 'http://127.0.0.1:5000', signInFirst: [] });
  });

  test('it names the providers the default store must sign in to itself', () => {
    assert.deepEqual(read(JSON.stringify({ ...committed, signInFirst: ['openai', 7, 'anthropic'] })), { signInFirst: ['openai', 'anthropic'] });
    assert.deepEqual(read(JSON.stringify({ ...committed, signInFirst: 'openai' })), { signInFirst: [] });
  });

  test('absent, unreadable or for another version it is OpenCode 1', () => {
    assert.equal(read(null), null);
    assert.equal(read('not json'), null);
    assert.equal(read('null'), null);
    assert.equal(read(JSON.stringify({ ...committed, pin: '2.0.0' })), null);
    const dataDirectory = fs.mkdtempSync(path.join(root, 'data-'));
    fs.mkdirSync(path.join(dataDirectory, 'opencode2', 'ACTIVE.json'), { recursive: true });
    assert.equal(readOpenCodeV2Activation(dataDirectory), null);
  });
});

// That no product file names the live tests' binary variable: `openCodeV2Client.test.ts` › «the pin».
describe('what the selector reaches', () => {
  const sourceRoot = path.join(projectRoot, 'src');

  test('the selector\'s module graph is the pin and the data dir resolver with what that already loads', () => {
    const options = readProjectCompilerOptions();
    const selector = walkImportGraph(path.join(sourceRoot, 'openCodeV2', 'selectOpenCodeVersion.ts'), options);
    const resolver = walkImportGraph(path.join(sourceRoot, 'instanceLock.ts'), options);
    const allowed = new Set([...resolver.files, path.join(sourceRoot, 'openCodeV2', 'selectOpenCodeVersion.ts'), path.join(sourceRoot, 'openCodeV2', 'pin.ts')]);
    assert.deepEqual(selector.files.filter((file) => !allowed.has(file)), []);
  });
});

describe('an instance moved to OpenCode 2', () => {
  let fake: FakeOpenCodeV2Server;
  let harness: CommandHarness;
  let folder = '';
  let modelProviders: ReturnType<typeof createModelProviders>;
  const awaitingModelSelection = new Set<string>();
  const signedIn: string[] = [];

  before(async () => {
    folder = fs.mkdtempSync(path.join(root, 'project-'));
    fake = await startFakeOpenCodeV2Server({ password: 'pw', models: [{ providerID: 'openai', id: 'gpt-5.4' }] });
    process.env.OPENCODE_PASSWORD = 'pw';
    // Before the first OpenCode adapter is made: the file is read once.
    writeActivation(getTestDataDir(), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version, externalUrl: fake.url }));
    harness = await createCommandHarness();
    registerTopicFolderReader(() => folder);
    setThreadAdapter(harness.key, openCodeAdapterName);
    modelProviders = createModelProviders({
      ...harness.core,
      keepOpenCodeChoice: async () => {}, followGeneralOpenCode: async () => {}, forgetOpenCodeStoreLogin: async () => {}, adoptInheritedOpenCode: async () => {}, getTopicOpenCodeLoginId: () => undefined, moveOpenCodeAccount: async () => ({ status: 'refused', text: '' }), runPersonPick: (_key, pick) => pick(), runModelPick: (_key, pick) => pick(), noteClaudeModelForAll: () => {}, noteOpenCodeModelPicked: () => {}, onOpenCodeAccountSignedIn: async ({ provider, account }) => void signedIn.push(`${provider} ${account ?? 'store'}`), checkHasOpenCodeAccount: async () => false, getTopicWorkDir: () => folder,
      awaitingModelSelection,
      awaitingSessionSelection: new Set(),
      awaitingFolderName: new Set(),
      threadModelLists: new Map(),
      pendingProviderConnects: new Map(),
      connectMethodLists: new Map(),
      disconnectProviderLists: new Map(),
      showClaudeAccountPicker: async () => {},
      startOpenCodeOAuthLogin: async () => {},
      endPendingSignIns: () => async () => {},
      getOpenCodeAccountTitle: async (providerId: string) => ({ name: providerId, providerName: providerId }),
      checkIsOpenCodeAccountMissingFromLimitsList: () => false,
      getInstanceSettingsPath: () => path.join(root, 'settings.json'),
    });
    modelProviders.registerModelCommands();
    modelProviders.registerModelCallbacks();
    const displayModes = createDisplayModes(harness.core);
    displayModes.registerDisplayModeCommands();
  });

  after(async () => {
    delete process.env.OPENCODE_PASSWORD;
    await harness?.stop();
    await fake?.close();
  });

  test('the store login and a named one are the OpenCode 2 backend; on an external server the named one is refused', async () => {
    assert.ok(getAdapter(openCodeAdapterName) instanceof OpenCodeV2Adapter);
    const named = getOpenCodeProfileAdapter({ id: 'second', provider: 'openai', label: 'Second', dataHome: path.join(root, 'second') });
    assert.ok(named instanceof OpenCodeV2Adapter);
    await assert.rejects(named.startSession(harness.key, folder), (error: unknown) => {
      assert.ok(error instanceof AgentBackendNoticeError);
      assert.equal(error.notice, 'OpenCode: the account «Second» needs the bot\'s own OpenCode 2 server, and this instance uses an external one');
      return true;
    });
  });

  test('a key saved for the store or for a named account is told of as one sign-in; one the server refuses is not', async () => {
    const profile = createOpenCodeProfile(getTestDataDir(), 'keyed', 'Keyed', 'openai');
    assert.ok(profile);
    const adapters = [getAdapter(openCodeAdapterName), getOpenCodeProfileAdapter(profile)];
    const connects = adapters.map((adapter) => adapter.connectProvider);
    const answerWith = (result: ProviderConnectResult) => {
      for (const adapter of adapters) adapter.connectProvider = async () => result;
    };
    try {
      answerWith({ kind: 'connected' });
      await modelProviders.handleProviderConnectKey(harness.key, 'openai', 'sk-made-up-0123456789', null);
      await modelProviders.handleProviderConnectKey(harness.key, 'openai', 'sk-made-up-0123456789', null, profile);
      assert.deepEqual(signedIn, ['openai store', 'openai keyed']);
      answerWith({ kind: 'failed', reason: 'refused' });
      await modelProviders.handleProviderConnectKey(harness.key, 'openai', 'sk-made-up-0123456789', null);
      await modelProviders.handleProviderConnectKey(harness.key, 'openai', 'sk-made-up-0123456789', null, profile);
      assert.equal(signedIn.length, 2);
    } finally {
      adapters.forEach((adapter, index) => {
        adapter.connectProvider = connects[index];
      });
      await removeOpenCodeAccount(profile);
    }
  });

  test('/model lists the models of the topic\'s folder', async () => {
    await harness.runCommand('model');
    const picker = harness.replies.at(-1);
    assert.ok(harness.getKeyboardLabels(picker).flat().includes('gpt-5.4'));
    assert.equal(fake.requests.filter((request) => request.path === '/api/model').at(-1)?.query['location[directory]'], folder);
    assert.deepEqual(fake.unhandled, []);
  });

  test('a model only the topic\'s folder has is picked before a start', async () => {
    fake.setModels([{ providerID: 'openai', id: 'gpt-5.4' }, { providerID: 'project', id: 'own' }], folder);
    await harness.runCommand('model', 'project/own');
    assert.equal(getAdapter(openCodeAdapterName).getCurrentModel?.(harness.key), 'project/own');
    fake.setModels([{ providerID: 'openai', id: 'gpt-5.4' }], folder);
  });

  test('/model and its buttons name a wrong server instead of «no models available»', async () => {
    await harness.runCommand('model');
    const picker = harness.replies.at(-1)?.messageId;
    assert.ok(picker);
    assert.equal(awaitingModelSelection.size, 1, 'precondition: a bare digit picks from the page');
    const line = t('openCodeServer.wrongVersionNotice', { version: pinnedOpenCodeV2Version, found: '9.9.9' });
    fake.setVersion('9.9.9');
    try {
      await harness.runCommand('model');
      assert.equal(harness.replies.at(-1)?.text, line);
      assert.equal(awaitingModelSelection.size, 0, 'no page is shown, so a bare digit is an ordinary prompt');

      for (const button of ['mdlp_0_0', 'mdlhide_0', 'mdlshow_0']) {
        const answersBefore = harness.fakeTelegram.callbackAnswers.length;
        const repliesBefore = harness.replies.length;
        await harness.tapButton(picker, button);
        assert.deepEqual(harness.fakeTelegram.callbackAnswers.slice(answersBefore), [line], button);
        assert.equal(harness.replies.length, repliesBefore, `${button}: the toast says it`);
      }
      assert.deepEqual(harness.state.getHiddenModelProviders(), []);
      // These two are answered before the list is read, so the line is a message.
      for (const button of [modelPickerBackCallback, recentModelsOpenCallback]) {
        const repliesBefore = harness.replies.length;
        await harness.tapButton(picker, button);
        assert.deepEqual(harness.replies.slice(repliesBefore).map((reply) => reply.text), [line], button);
      }
    } finally {
      fake.setVersion(pinnedOpenCodeV2Version);
    }
  });

  test('the display commands keep their preference', async () => {
    await harness.runCommand('thinking', 'full');
    await harness.runCommand('subagent', 'short');
    assert.equal(harness.state.getDisplayPrefs(harness.key).thinking, 'full');
    assert.equal(harness.state.getDisplayPrefs(harness.key).subagent, 'short');
  });
});
