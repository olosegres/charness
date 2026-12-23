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
import { getAdapter, getOpenCodeProfileAdapter, setThreadAdapter } from '../adapters/createAdapter';
import { createDisplayModes } from '../connectors/telegram/commands/displayModes';
import { createModelProviders } from '../connectors/telegram/commands/modelProviders';
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { readOpenCodeV2Activation } from '../openCodeV2/selectOpenCodeVersion';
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
    assert.deepEqual(read(JSON.stringify(committed)), {});
    assert.deepEqual(read(JSON.stringify({ ...committed, externalUrl: 'http://127.0.0.1:5000' })), { externalUrl: 'http://127.0.0.1:5000' });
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

describe('what the selector and the product code reach', () => {
  const sourceRoot = path.join(projectRoot, 'src');

  test('the selector\'s module graph is the pin and the data dir resolver with what that already loads', () => {
    const options = readProjectCompilerOptions();
    const selector = walkImportGraph(path.join(sourceRoot, 'openCodeV2', 'selectOpenCodeVersion.ts'), options);
    const resolver = walkImportGraph(path.join(sourceRoot, 'instanceLock.ts'), options);
    const allowed = new Set([...resolver.files, path.join(sourceRoot, 'openCodeV2', 'selectOpenCodeVersion.ts'), path.join(sourceRoot, 'openCodeV2', 'pin.ts')]);
    assert.deepEqual(selector.files.filter((file) => !allowed.has(file)), []);
  });

  test('no product file knows the variable that names the binary of the live tests', () => {
    const listFiles = (directory: string): string[] => fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === '__tests__' || entry.name === 'node_modules') return [];
      const target = path.join(directory, entry.name);
      return entry.isDirectory() ? listFiles(target) : [target];
    });
    const files = ['src', 'agent-plugin', 'scripts', 'docker', 'runner-scripts'].flatMap((name) => listFiles(path.join(projectRoot, name)));
    assert.ok(files.length > 100);
    assert.deepEqual(files.filter((file) => fs.readFileSync(file, 'utf8').includes('CHARNESS_OPENCODE2_BIN')), []);
  });
});

describe('an instance moved to OpenCode 2', () => {
  let fake: FakeOpenCodeV2Server;
  let harness: CommandHarness;
  let folder = '';

  before(async () => {
    folder = fs.mkdtempSync(path.join(root, 'project-'));
    fake = await startFakeOpenCodeV2Server({ password: 'pw', models: [{ providerID: 'openai', id: 'gpt-5.4' }] });
    process.env.OPENCODE_PASSWORD = 'pw';
    // Before the first OpenCode adapter is made: the file is read once.
    writeActivation(getTestDataDir(), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version, externalUrl: fake.url }));
    harness = await createCommandHarness();
    setThreadAdapter(harness.key, openCodeAdapterName);
    const modelProviders = createModelProviders({
      ...harness.core,
      getTopicWorkDir: () => folder,
      awaitingModelSelection: new Set(),
      awaitingSessionSelection: new Set(),
      awaitingFolderName: new Set(),
      threadModelLists: new Map(),
      pendingProviderConnects: new Map(),
      connectMethodLists: new Map(),
      disconnectProviderLists: new Map(),
      startOpenCodeOAuthLogin: async () => {},
      getOpenCodeAccountTitle: async (providerId: string) => ({ name: providerId, providerName: providerId }),
      checkIsOpenCodeAccountMissingFromLimitsList: () => false,
      getInstanceSettingsPath: () => path.join(root, 'settings.json'),
    });
    modelProviders.registerModelCommands();
    const displayModes = createDisplayModes(harness.core);
    displayModes.registerDisplayModeCommands();
  });

  after(async () => {
    delete process.env.OPENCODE_PASSWORD;
    await harness?.stop();
    await fake?.close();
  });

  test('the store login is the OpenCode 2 backend; a named login is refused', async () => {
    assert.ok(getAdapter(openCodeAdapterName) instanceof OpenCodeV2Adapter);
    const named = getOpenCodeProfileAdapter({ id: 'second', provider: 'openai', label: 'Second', dataHome: path.join(root, 'second') });
    assert.ok(named instanceof OpenCodeV2Adapter);
    await assert.rejects(named.startSession(harness.key, folder), (error: unknown) => {
      assert.ok(error instanceof AgentBackendNoticeError);
      assert.equal(error.notice, 'OpenCode: the account «Second» is not built for OpenCode 2 yet, only the default one');
      return true;
    });
  });

  test('/model lists the models of the topic\'s folder', async () => {
    await harness.runCommand('model');
    const picker = harness.replies.at(-1);
    assert.ok(harness.getKeyboardLabels(picker).flat().includes('gpt-5.4'));
    assert.equal(fake.requests.filter((request) => request.path === '/api/model').at(-1)?.query['location[directory]'], folder);
    assert.deepEqual(fake.unhandled, []);
  });

  test('the display commands keep their preference', async () => {
    await harness.runCommand('thinking', 'full');
    await harness.runCommand('subagent', 'short');
    assert.equal(harness.state.getDisplayPrefs(harness.key).thinking, 'full');
    assert.equal(harness.state.getDisplayPrefs(harness.key).subagent, 'short');
  });
});
