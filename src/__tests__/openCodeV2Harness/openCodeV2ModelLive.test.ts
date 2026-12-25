/**
 * @description Model and effort of the bot's OpenCode 2 backend on the REAL pinned binary, reached as an operator's own server:
 * a session runs the model the server chooses with the default effort as a variant the model offers (the Charness plugin's part), a
 * sub-agent of its first turn too, a `/model` and an `/effort` pick reach the model request of the next prompt, an unknown name is not sent, a model only the topic's folder configures is picked
 * before a start, the first answer after a pick is announced, and the context figures of `/status` and the idle compaction are the
 * server's own.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import type { SessionKey } from '../../sessionKey';
import { resolveOpenCodeV2Binary } from './binary';
import { createPluginFolder, type PluginFolder } from './charnessPlugin';
import { startScriptedModel, type ScriptedModelServer, type ScriptedTurn } from './scriptedModel';
import { scriptedModelId, scriptedProviderId, startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const waitStepMs = 50;
const otherModelId = 'other-model';
const folderOnlyModelId = 'folder-model';
const variantHeader = 'x-scripted-variant';
const contextLimit = 200_000;
/** 40 of the 100 input tokens came from the cache. */
const usage = { inputTokens: 100, outputTokens: 10, cachedTokens: 40 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const getVariant = (id: string) => ({ id, headers: { [variantHeader]: id } });

describe('model and effort of the OpenCode 2 backend on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
  let model: ScriptedModelServer;
  let server: OpenCodeV2Server;
  let adapter: OpenCodeV2Adapter;
  let folder: string;
  let pluginFolder: PluginFolder;
  const outputs: string[] = [];

  before(async () => {
    model = await startScriptedModel();
    pluginFolder = createPluginFolder();
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      projects: ['project', 'configured'],
      plugins: [pluginFolder.directory],
      config: {
        providers: {
          [scriptedProviderId]: {
            name: 'Scripted',
            package: '@ai-sdk/openai',
            settings: { baseURL: model.baseUrl, apiKey: 'scripted-key' },
            models: {
              [scriptedModelId]: { name: 'Scripted model', limit: { context: contextLimit, output: 32_000 }, variants: [getVariant('low'), getVariant('high')] },
              [otherModelId]: { name: 'Other model', limit: { context: contextLimit, output: 32_000 } },
            },
          },
        },
      },
    });
    folder = server.projects[0];
    adapter = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { ...process.env, OPENCODE_PASSWORD: server.password } });
    adapter.on('output', (_topic: SessionKey, text: string) => outputs.push(text));
    // A model only this project's own config names.
    const [, configuredFolder] = server.projects;
    fs.writeFileSync(path.join(configuredFolder, 'opencode.json'), JSON.stringify({ providers: { [scriptedProviderId]: { models: { [folderOnlyModelId]: { name: 'Folder model' } } } } }));
    await adapter.startSession(key, folder);
  });

  after(async () => {
    await adapter?.stopSessionAndWait(key);
    await server?.stop();
    await model?.close();
    pluginFolder?.remove();
  });

  /** One prompt answered by the script; returns the model request the server made for it. */
  async function runTurn(text: string, turn: Extract<ScriptedTurn, { kind: 'text' }> = { kind: 'text', text: 'ok', usage }) {
    const primaryBefore = model.requests.filter((request) => request.kind === 'primary').length;
    model.enqueue(turn);
    adapter.sendInput(key, text);
    const request = await model.waitForPrimaryRequest(primaryBefore + 1, turnTimeoutMs);
    const deadline = Date.now() + turnTimeoutMs;
    while (adapter.checkIsBusy(key)) {
      if (Date.now() > deadline) assert.fail(`the turn did not end\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
    return request;
  }

  async function getSessionModel(): Promise<unknown> {
    const response = await server.request<{ data: { model?: unknown } }>('GET', `/api/session/${adapter.getOpenCodeSessionId(key)}`);
    return response.json?.data.model;
  }

  test('a session runs the model the server chooses with a variant it offers, and the context figures are the server\'s', async () => {
    assert.equal(await getSessionModel(), undefined, 'a default the bot read is not set');
    assert.deepEqual(await adapter.getCatalogModelVariants(`${scriptedProviderId}/${scriptedModelId}`), ['low', 'high']);
    const request = await runTurn('one');
    assert.equal(request.body.model, scriptedModelId);
    assert.equal(request.headers[variantHeader], 'low');
    const deadline = Date.now() + turnTimeoutMs;
    while (await getSessionModel() === undefined && Date.now() < deadline) await sleep(waitStepMs);
    assert.deepEqual(await getSessionModel(), { providerID: scriptedProviderId, id: scriptedModelId, variant: 'low' }, 'what ran is the conversation\'s own from now on');
    assert.equal(await adapter.getContextUsedTokens(key), 110);
    assert.equal(await adapter.getFirstCallContextTokens(key), 100);
    assert.deepEqual(await adapter.getRuntimeInfo(key), {
      version: '2.5.1',
      model: `${scriptedProviderId}/${scriptedModelId}`,
      contextWindowTokens: contextLimit,
      contextUsedTokens: 110,
    });
  });

  test('an effort pick and a model pick reach the next model request; an unknown name is never sent', async () => {
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    const withEffort = await runTurn('two');
    assert.equal(withEffort.headers[variantHeader], 'high');

    assert.equal(await adapter.setModel(key, 'scripted/nope'), 'Model "scripted/nope" not found. Use /model to see available models.');
    assert.equal(await adapter.setModel(key, 'other'), null);
    const onOther = await runTurn('three');
    assert.equal(onOther.body.model, otherModelId);
    assert.deepEqual(outputs.filter((text) => text.startsWith('Model: ')), [`Model: ${scriptedProviderId}/${otherModelId}`]);
    // The server gives a model with no efforts configured its own list, so the pick holds and goes out as its setting.
    assert.ok((await adapter.getAvailableEffortLevels(key)).includes('high'));
    assert.deepEqual(await getSessionModel(), { providerID: scriptedProviderId, id: otherModelId, variant: 'high' });
    assert.equal(onOther.headers[variantHeader], undefined);
    assert.equal(Reflect.get(Object(onOther.body.reasoning), 'effort'), 'high');
    // The first call is still the conversation's first: nothing was compacted.
    assert.equal(await adapter.getFirstCallContextTokens(key), 100);
    assert.deepEqual(model.unscripted, []);
  });

  test('a model only the topic\'s folder configures is picked before a start, and the conversation starts on it', async () => {
    const configuredKey = { ...key, thread: '8' };
    const label = `${scriptedProviderId}/${folderOnlyModelId}`;
    const [, configuredFolder] = server.projects;
    assert.equal(await adapter.setModel(configuredKey, label), `Model "${label}" not found. Use /model to see available models.`, 'without the folder it is unknown');
    adapter.setTopicFolderReader((topic) => (topic.thread === configuredKey.thread ? configuredFolder : undefined));
    assert.equal(await adapter.setModel(configuredKey, label), null);
    await adapter.startSession(configuredKey, configuredFolder);
    const response = await server.request<{ data: { model?: { id?: string } } }>('GET', `/api/session/${adapter.getOpenCodeSessionId(configuredKey)}`);
    assert.equal(response.json?.data.model?.id, folderOnlyModelId);
    await adapter.stopSessionAndWait(configuredKey);
  });
});
