/**
 * @description Conversations started and come back to while the REAL pinned binary loads a folder anew (its `plugins` changed; the
 * bot's update of the Charness plugin does the same). For that time the server lists its built-in models alone and names a REMOTE
 * one of them as the default, with every plugin listed as before: no conversation may land there, and a picked model, an effort and
 * the model a conversation ran must all survive, also where a message waited on the server through a bot restart. The slow plugin
 * makes that time long enough for all of it to happen inside.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import { OpenCodeV2PromptStore } from '../../openCodeV2/promptStore';
import type { SessionKey } from '../../sessionKey';
import { createOpenCodeMessageId } from '../../utils/openCodeMessageId';
import { getTestDataDir } from '../testOwnedDirectory';
import { resolveOpenCodeV2Binary } from './binary';
import { createPluginFolder, type PluginFolder } from './charnessPlugin';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';
import { getLocationQuery, scriptedModelId, scriptedProviderId, startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const waitLimitMs = 60_000;
const waitStepMs = 20;
const pickedModelId = 'picked-model';
const variantHeader = 'x-scripted-variant';
const slowPlugin = path.join(__dirname, 'slowPlugin');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const getVariant = (id: string) => ({ id, headers: { [variantHeader]: id } });
const getTopic = (thread: string): SessionKey => ({ platform: 'telegram', space: '-1001111111111', thread });

interface Listing<TData> {
  data: TData;
}
interface ListedModel {
  providerID: string;
  id: string;
  variant?: string;
}

describe('OpenCode 2: a folder that is loaded anew', { skip: binary.skipReason, timeout: 5 * 60_000 }, () => {
  let model: ScriptedModelServer;
  let server: OpenCodeV2Server;
  let adapter: OpenCodeV2Adapter;
  let pluginFolder: PluginFolder;
  let folder: string;
  const outputs: string[] = [];
  const topicsToStop = ['10', '11', '12', '14', '15', '20'].map(getTopic);

  before(async () => {
    model = await startScriptedModel();
    pluginFolder = createPluginFolder();
    const variants = [getVariant('low'), getVariant('high')];
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      plugins: [pluginFolder.directory, slowPlugin],
      config: {
        providers: {
          [scriptedProviderId]: {
            name: 'Scripted',
            package: '@ai-sdk/openai',
            settings: { baseURL: model.baseUrl, apiKey: 'scripted-key' },
            models: { [scriptedModelId]: { name: 'Scripted model', variants }, [pickedModelId]: { name: 'Picked model', variants } },
          },
        },
      },
    });
    [folder] = server.projects;
    adapter = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { ...process.env, OPENCODE_PASSWORD: server.password } });
    adapter.on('output', (_topic: SessionKey, text: string) => outputs.push(text));
  });

  after(async () => {
    for (const topic of topicsToStop) await adapter?.stopSessionAndWait(topic);
    await server?.stop();
    await model?.close();
    pluginFolder?.remove();
  });

  async function waitUntil(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
    const deadline = Date.now() + waitLimitMs;
    let isDone = await check();
    while (!isDone) {
      if (Date.now() > deadline) assert.fail(`did not happen within ${waitLimitMs / 1000} s: ${label}\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
      isDone = await check();
    }
  }

  /** What the server names as the folder's default at this moment. */
  async function getDefaultProvider(): Promise<string | undefined> {
    const response = await server.request<Listing<ListedModel | null>>('GET', `/api/model/default?${getLocationQuery(folder)}`);
    return response.json?.data?.providerID;
  }

  async function getSessionModel(topic: SessionKey): Promise<ListedModel | undefined> {
    const response = await server.request<Listing<{ model?: ListedModel }>>('GET', `/api/session/${adapter.getOpenCodeSessionId(topic)}`);
    return response.json?.data.model;
  }

  /** The model request that carries `text` (and not `otherText`), as `model#variant`. */
  const findRun = (text: string, otherText?: string) => {
    const request = model.requests.find((entry) => {
      const input = JSON.stringify(entry.body.input);
      return entry.kind === 'primary' && input.includes(text) && (otherText === undefined || !input.includes(otherText));
    });
    return request && `${request.body.model}#${request.headers[variantHeader]}`;
  };

  test('nothing started or come back to meanwhile runs on a built-in model, and no pick, effort or former model is lost', async () => {
    const [fresh, withEffort, withPick, before, former, waiting] = ['10', '11', '12', '13', '14', '15'].map(getTopic);
    const scripted = { providerID: scriptedProviderId, id: scriptedModelId };
    const picked = { providerID: scriptedProviderId, id: pickedModelId };

    // Before: a conversation that ran the picked model, whose topic has no pick any more.
    assert.equal(await adapter.setModel(before, `${scriptedProviderId}/${pickedModelId}`), null, 'the first load is waited for');
    await adapter.startSession(before, folder);
    const formerSession = adapter.getOpenCodeSessionId(before) ?? '';
    await adapter.stopSessionAndWait(before);
    adapter.setTopicFolderReader(() => folder);
    assert.deepEqual(await adapter.setEffort(withEffort, 'high'), { status: 'applied' });
    assert.equal(await adapter.setModel(withPick, `${scriptedProviderId}/${pickedModelId}`), null);

    // One whose message reached the server from a bot that is gone: it waits there, started by nothing.
    assert.equal(await adapter.setModel(waiting, `${scriptedProviderId}/${pickedModelId}`), null);
    await adapter.startSession(waiting, folder);
    const waitingSession = adapter.getOpenCodeSessionId(waiting) ?? '';
    await adapter.stopSessionAndWait(waiting);
    const waitingMessage = { messageId: createOpenCodeMessageId(null), text: 'prompt of waiting' };
    await server.request('POST', `/api/session/${waitingSession}/prompt`, { id: waitingMessage.messageId, text: waitingMessage.text, resume: false });
    new OpenCodeV2PromptStore(getTestDataDir()).save(waiting, {
      records: [{ sessionId: waitingSession, ...waitingMessage, isParked: false, isNote: false, isFromPerson: true }],
      runningChildren: [],
    });

    server.changePlugins(['-opencode.websearch.*', pluginFolder.directory, slowPlugin]);
    await waitUntil(async () => await getDefaultProvider() !== scriptedProviderId, 'the server loads the folder anew');
    const remoteProvider = await getDefaultProvider();
    for (const topic of [fresh, withEffort, withPick]) await adapter.startSession(topic, folder);
    await adapter.resumeSession(former, folder, formerSession);
    model.enqueue({ kind: 'text', text: 'ok' });
    // Its message may not run before the folder can tell whether its provider is signed in, and coming back to it lasts as long.
    let isWaitingBack = false;
    const waitingBack = adapter.resumeSession(waiting, folder, waitingSession).then(() => { isWaitingBack = true; });
    const topics = { fresh, withEffort, withPick, former, waiting };
    for (const [name, topic] of Object.entries(topics)) {
      if (topic === waiting) continue;
      model.enqueue({ kind: 'text', text: 'ok' });
      adapter.sendInput(topic, `prompt of ${name}`);
    }
    assert.equal(await getDefaultProvider(), remoteProvider, 'precondition not met: the reload was over before the conversations were started');
    assert.equal(remoteProvider, 'opencode', 'precondition: the default is a remote model meanwhile');
    assert.equal(isWaitingBack, false, 'the waiting message was started before the folder was loaded');
    await waitingBack;

    const getStored = () => Promise.all(Object.values(topics).map(getSessionModel));
    await waitUntil(async () => {
      const providers = (await getStored()).map((entry) => entry?.providerID ?? 'none yet');
      assert.ok(!providers.includes('opencode'), `a conversation was put on a remote model: ${providers.join(', ')}`);
      return Object.keys(topics).every((name) => findRun(`prompt of ${name}`) !== undefined);
    }, 'the five model requests');
    await waitUntil(() => Object.values(topics).every((topic) => !adapter.checkIsBusy(topic)), 'the five turns end');
    assert.deepEqual(Object.fromEntries(Object.keys(topics).map((name) => [name, findRun(`prompt of ${name}`)])), {
      fresh: `${scriptedModelId}#low`,
      withEffort: `${scriptedModelId}#high`,
      withPick: `${pickedModelId}#low`,
      former: `${pickedModelId}#low`,
      waiting: `${pickedModelId}#low`,
    });
    assert.deepEqual(await getStored(), [{ ...scripted, variant: 'low' }, { ...scripted, variant: 'high' }, { ...picked, variant: 'low' }, { ...picked, variant: 'low' }, { ...picked, variant: 'low' }]);
    assert.deepEqual(outputs.filter((text) => /not found|opencode\//.test(text)), []);
    assert.deepEqual(model.unscripted, []);
  });

  test('a sub-agent of a conversation\'s first turn runs the model and the effort of the topic', async () => {
    const topic = getTopic('20');
    await adapter.startSession(topic, folder);
    model.enqueue({ kind: 'toolCall', name: 'subagent', input: { agent: 'general', description: 'child', prompt: 'words for the child' } });
    model.enqueue({ kind: 'text', text: 'the child is done' }, { kind: 'text', text: 'all done' }, { kind: 'text', text: 'all done' });
    adapter.sendInput(topic, 'ask a child');
    await waitUntil(() => findRun('words for the child', 'ask a child') !== undefined, 'the sub-agent\'s model request');
    await waitUntil(() => !adapter.checkIsBusy(topic), 'the turn ends');
    assert.equal(findRun('words for the child', 'ask a child'), `${scriptedModelId}#low`);
  });
});
