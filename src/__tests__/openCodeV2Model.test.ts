/**
 * @description Model and effort of the OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`, `modelChoice.ts`,
 * `contextTokens.ts`): a topic's `/model` and `/effort` picks reach the session before its next prompt, a name the folder's
 * catalog lacks is never sent (the server takes any), and `/status` and the idle compaction get the model and context figures.
 * Against the fake server, reached as an operator's own; the same on the real binary: `openCodeV2Harness/openCodeV2ModelLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { t } from '../i18n';
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
import type { SessionKey } from '../sessionKey';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Model, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-model-'));
/** A project whose own OpenCode config names a model. */
const configuredFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-model-own-'));
const password = 'pw';
const waitStepMs = 10;
const waitLimitMs = 5_000;

const models: FakeOpenCodeV2Model[] = [
  { providerID: 'openai', id: 'gpt-5.4', variants: ['low', 'high', 'xhigh'] },
  { providerID: 'openai', id: 'gpt-5.4-mini', variants: ['low', 'medium'] },
  { providerID: 'local', id: 'plain' },
];
const defaultModel = { providerID: 'openai', id: 'gpt-5.4' };
/** The instance default effort is `medium`, which `gpt-5.4` lacks: the nearest below it. */
const defaultEffort = 'low';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + waitLimitMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`did not happen: ${label}`);
    await sleep(waitStepMs);
  }
}

describe('model and effort on OpenCode 2', () => {
  let fake: FakeOpenCodeV2Server;
  let adapter: OpenCodeV2Adapter;
  let outputs: string[];
  let topicCount = 0;
  let key: SessionKey;

  before(async () => {
    fake = await startFakeOpenCodeV2Server({ password, models });
    fake.setModels([...models, { providerID: 'project', id: 'own', variants: ['high'] }], configuredFolder);
  });

  after(async () => {
    await fake?.close();
    for (const directory of [folder, configuredFolder]) fs.rmSync(directory, { recursive: true, force: true });
  });

  afterEach(async () => {
    await adapter.stopSessionAndWait(key);
    fake.setModels(models);
    fake.setDefaultModel(defaultModel);
    fake.setLoading(false);
    fake.inbox.length = 0;
    fake.activeSessionIds.clear();
  });

  /** A fresh adapter and a topic no earlier test has picked anything for. */
  function createTopic(): void {
    topicCount += 1;
    key = { platform: 'telegram', space: '-1001111111111', thread: `model-${topicCount}` };
    adapter = new OpenCodeV2Adapter({ externalUrl: fake.url, env: { OPENCODE_PASSWORD: password } });
    outputs = [];
    adapter.on('output', (_key: SessionKey, text: string) => outputs.push(text));
    fake.setDefaultModel(defaultModel);
  }

  async function start(): Promise<string> {
    await adapter.startSession(key, folder);
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    return sessionId;
  }

  const getServerModel = (sessionId: string) => fake.sessions.find((session) => session.id === sessionId)?.model;

  /** The model switches and prompts of a session, in the order the server got them. */
  const getCalls = (sessionId: string) =>
    fake.requests
      .filter((request) => request.method === 'POST' && (request.path === `/api/session/${sessionId}/model` || request.path === `/api/session/${sessionId}/prompt`))
      .map((request) => (request.path.endsWith('/prompt') ? 'prompt' : 'model'));

  async function send(sessionId: string, text: string): Promise<void> {
    adapter.sendInput(key, text);
    await waitUntil(() => fake.inbox.some((item) => item.text === text && item.sessionID === sessionId), `the prompt «${text}»`);
  }

  test('a start runs the folder default model, with the default effort rounded to what it offers', async () => {
    createTopic();
    const sessionId = await start();
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4');
    assert.equal(adapter.getEffort(key), defaultEffort);
    assert.equal(adapter.getOwnEffort(key), null);
    assert.deepEqual(adapter.getEffortState(key), { running: defaultEffort, nextStart: defaultEffort });
    await send(sessionId, 'hi');
    assert.deepEqual(getCalls(sessionId), ['prompt'], 'the server already has the model');
  });

  test('a start in a folder the server is still loading waits for the config\'s models: it never runs a built-in one', async () => {
    createTopic();
    // What the real server answers for up to a second on a busy machine: its own models, the first of them as the default.
    fake.setModels([{ providerID: 'opencode', id: 'free' }]);
    fake.setDefaultModel({ providerID: 'opencode', id: 'free' });
    fake.setLoading(true);
    const requestCount = fake.requests.length;
    const started = start();
    let isStarted = false;
    void started.then(() => (isStarted = true));
    const countAsked = () => fake.requests.slice(requestCount).filter((request) => request.path === '/api/plugin').length;
    await waitUntil(() => isStarted || countAsked() >= 3, 'the folder is asked about again');
    fake.setModels([{ providerID: 'opencode', id: 'free' }, ...models]);
    fake.setDefaultModel(defaultModel);
    fake.setLoading(false);
    assert.deepEqual(getServerModel(await started), { ...defaultModel, variant: defaultEffort });
    assert.deepEqual(outputs, []);
  });

  test('a model picked mid-conversation is switched to before the next prompt, once; an unknown one is refused', async () => {
    createTopic();
    const sessionId = await start();
    assert.equal(await adapter.setModel(key, 'openai/nope'), 'Model "openai/nope" not found. Use /model to see available models.');
    await send(sessionId, 'one');
    assert.deepEqual(getCalls(sessionId), ['prompt']);
    assert.equal(await adapter.setModel(key, 'MINI'), null);
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4-mini');
    await send(sessionId, 'two');
    await send(sessionId, 'three');
    assert.deepEqual(getCalls(sessionId), ['prompt', 'model', 'prompt', 'prompt']);
    assert.deepEqual(getServerModel(sessionId), { providerID: 'openai', id: 'gpt-5.4-mini', variant: 'medium' });
  });

  test('a model picked before the start is what the session is created on, and the next start keeps it', async () => {
    createTopic();
    assert.equal(await adapter.setModel(key, 'OpenAI/GPT-5.4-mini'), null);
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4-mini', 'in the server spelling');
    assert.equal(await adapter.getProspectiveModelLabel(key), 'openai/gpt-5.4-mini');
    const sessionId = await start();
    assert.equal(getServerModel(sessionId)?.id, 'gpt-5.4-mini');
  });

  test('before a start and after a stop, the models and efforts are those of the topic\'s folder', async () => {
    createTopic();
    adapter.setTopicFolderReader((topic) => (topic.thread === key.thread ? configuredFolder : undefined));
    assert.equal(await adapter.setModel(key, 'project/own'), null, 'a model only this folder has');
    assert.equal(await adapter.getProspectiveModelLabel(key), 'project/own');
    assert.deepEqual(await adapter.getAvailableEffortLevels(key), ['high']);
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    await adapter.startSession(key, configuredFolder);
    const sessionId = adapter.getOpenCodeSessionId(key) ?? '';
    assert.deepEqual(getServerModel(sessionId), { providerID: 'project', id: 'own', variant: 'high' });
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(await adapter.getAvailableEffortLevels(key), ['high']);
  });

  /** A turn's step of the session on `model`, as the server announces it. */
  const beginStep = (sessionId: string, message: string, model: { providerID: string; id: string }) =>
    fake.emit('session.step.started', { sessionID: sessionId, assistantMessageID: message, agent: 'build', model });
  const mini = { providerID: 'openai', id: 'gpt-5.4-mini' };

  test('after a `/model` pick the first answer on it is announced, once; an ordinary start announces nothing', async () => {
    createTopic();
    const sessionId = await start();
    await send(sessionId, 'one');
    beginStep(sessionId, 'msg_a1', defaultModel);
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    // The turn under way still runs on the old one, and a sub-agent on its own.
    beginStep(sessionId, 'msg_a2', defaultModel);
    fake.emit('session.created', { sessionID: 'ses_child', parentID: sessionId, location: { directory: folder } });
    beginStep('ses_child', 'msg_c1', mini);
    await sleep(100);
    assert.deepEqual(outputs, []);
    await send(sessionId, 'two');
    beginStep(sessionId, 'msg_a3', mini);
    beginStep(sessionId, 'msg_a4', mini);
    await waitUntil(() => outputs.length > 0, 'the line');
    await sleep(100);
    assert.deepEqual(outputs, ['Model: openai/gpt-5.4-mini']);
  });

  /** A start at which the server could not say which model runs. */
  async function startWithoutModel(): Promise<string> {
    fake.setDefaultModel(null);
    const sessionId = await start();
    assert.equal(getServerModel(sessionId), undefined, 'precondition: the start chose none');
    fake.setDefaultModel(defaultModel);
    return sessionId;
  }

  test('a start that could not choose a model announces the one the first answer runs', async () => {
    createTopic();
    const sessionId = await startWithoutModel();
    await send(sessionId, 'one');
    beginStep(sessionId, 'msg_a1', defaultModel);
    beginStep(sessionId, 'msg_a2', defaultModel);
    await waitUntil(() => outputs.length > 0, 'the line');
    await sleep(100);
    assert.deepEqual(outputs, ['Model: openai/gpt-5.4']);
  });

  test('an effort picked in a conversation whose model was left to the server reaches it, and can be dropped again', async () => {
    createTopic();
    const sessionId = await startWithoutModel();
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    await send(sessionId, 'one');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: 'high' });
    await adapter.clearEffort(key);
    await send(sessionId, 'two');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
  });

  test('without a pick the next start would run the folder default', async () => {
    createTopic();
    assert.equal(adapter.getCurrentModel(key), null);
    assert.equal(await adapter.getProspectiveModelLabel(key), 'openai/gpt-5.4');
  });

  test('a saved model the folder no longer has is not sent: the default runs and the topic is told once', async () => {
    createTopic();
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    fake.setModels([models[0]]);
    const sessionId = await start();
    assert.equal(getServerModel(sessionId)?.id, 'gpt-5.4');
    assert.deepEqual(outputs, ['Model "openai/gpt-5.4-mini" not found. Use /model to see available models.']);
  });

  test('an effort pick goes out with the next prompt and can be dropped again', async () => {
    createTopic();
    const sessionId = await start();
    assert.deepEqual(await adapter.getAvailableEffortLevels(key), ['low', 'high', 'xhigh']);
    assert.deepEqual(await adapter.setEffort(key, 'max'), {
      status: 'refused',
      reason: t('effort.invalid_level', { level: 'max', valid: 'low, high, xhigh' }),
    });
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    assert.equal(adapter.getEffort(key), 'high');
    assert.equal(adapter.getOwnEffort(key), 'high');
    assert.deepEqual(adapter.getEffortState(key), { running: 'high', nextStart: 'high' });
    await send(sessionId, 'one');
    assert.deepEqual(getCalls(sessionId), ['model', 'prompt']);
    assert.equal(getServerModel(sessionId)?.variant, 'high');
    await adapter.clearEffort(key);
    assert.equal(adapter.getOwnEffort(key), null);
    await send(sessionId, 'two');
    assert.equal(getServerModel(sessionId)?.variant, defaultEffort);
  });

  test('an effort is dropped from the conversation also when its model has left the folder\'s list', async () => {
    createTopic();
    const sessionId = await start();
    await adapter.setEffort(key, 'high');
    await send(sessionId, 'one');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: 'high' });
    fake.setModels([models[1]]);
    await adapter.clearEffort(key);
    assert.equal(adapter.getEffort(key), null);
    await send(sessionId, 'two');
    assert.deepEqual(getServerModel(sessionId), defaultModel, 'the same model, with no effort asked');
  });

  test('a picked effort the new model lacks is dropped with a notice', async () => {
    createTopic();
    const sessionId = await start();
    await adapter.setEffort(key, 'xhigh');
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    assert.deepEqual(outputs, [t('effort.cleared_on_model_switch', { level: 'xhigh', model: 'openai/gpt-5.4-mini' })]);
    assert.equal(adapter.getOwnEffort(key), null);
    await send(sessionId, 'one');
    assert.equal(getServerModel(sessionId)?.variant, 'medium');
  });

  test('a model without variants has no effort', async () => {
    createTopic();
    const sessionId = await start();
    assert.equal(await adapter.setModel(key, 'local/plain'), null);
    assert.equal(adapter.getEffort(key), null);
    assert.equal(adapter.getEffortState(key), null);
    assert.deepEqual(await adapter.getAvailableEffortLevels(key), []);
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'refused', reason: t('effort.not_supported', { model: 'local/plain' }) });
    await send(sessionId, 'one');
    assert.deepEqual(getServerModel(sessionId), { providerID: 'local', id: 'plain' });
  });

  test('an effort picked before the start is what the session starts with', async () => {
    createTopic();
    assert.deepEqual(await adapter.getAvailableEffortLevels(key), ['low', 'high', 'xhigh']);
    assert.deepEqual(await adapter.setEffort(key, 'xhigh'), { status: 'applied' });
    assert.equal(adapter.getEffort(key), 'xhigh');
    const sessionId = await start();
    assert.equal(getServerModel(sessionId)?.variant, 'xhigh');
  });

  test('an effort the ranking does not know is still the one sent', async () => {
    createTopic();
    fake.setModels([{ providerID: 'openai', id: 'gpt-5.4', variants: ['minimal', 'high'] }]);
    assert.deepEqual(await adapter.setEffort(key, 'minimal'), { status: 'applied' });
    const sessionId = await start();
    assert.equal(getServerModel(sessionId)?.variant, 'minimal');
  });

  test('`/status` and the idle compaction read the newest step of the session itself, not of a sub-agent', async () => {
    createTopic();
    const sessionId = await start();
    const emit = (type: string, sessionID: string, data: Record<string, unknown> = {}) => fake.emit(type, { sessionID, ...data });
    const usage = (input: number) => ({ input, output: 50, reasoning: 7, cache: { read: 1_000, write: 200 } });
    assert.deepEqual(await adapter.getRuntimeInfo(key), { version: '2.5.1', model: null, contextWindowTokens: null, contextUsedTokens: null });
    assert.equal(await adapter.getContextUsedTokens(key), null);

    emit('session.step.started', sessionId, { assistantMessageID: 'msg_a1', agent: 'build', model: { providerID: 'openai', id: 'gpt-5.4' } });
    emit('session.step.ended', sessionId, { assistantMessageID: 'msg_a1', finish: 'stop', tokens: usage(10) });
    fake.emit('session.created', { sessionID: 'ses_child', parentID: sessionId, location: { directory: folder } });
    emit('session.step.ended', 'ses_child', { assistantMessageID: 'msg_c1', finish: 'stop', tokens: usage(90_000) });
    // A step the server has not counted yet.
    emit('session.step.ended', sessionId, { assistantMessageID: 'msg_a2', tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } });
    await sleep(100);
    assert.equal(await adapter.getContextUsedTokens(key), 1_260);
    assert.deepEqual(await adapter.getRuntimeInfo(key), { version: '2.5.1', model: 'openai/gpt-5.4', contextWindowTokens: 200_000, contextUsedTokens: 1_260 });

    // After a compaction the last step's figure is the old context.
    emit('session.compaction.ended', sessionId, { reason: 'auto', text: 'summary' });
    await sleep(100);
    assert.equal(await adapter.getContextUsedTokens(key), null);
  });

  test('the first call after the last completed compaction is read from the history', async () => {
    createTopic();
    const sessionId = await start();
    const assistant = (id: string, input: number) => ({ id, type: 'assistant', finish: 'stop', tokens: { input, output: 5, reasoning: 0, cache: { read: 100, write: 0 } }, time: { created: 1 } });
    const compaction = (id: string, status: string) => ({ id, type: 'compaction', status, reason: 'auto', summary: '', time: { created: 1 } });
    fake.messages.set(sessionId, [assistant('msg_1', 10)]);
    assert.equal(await adapter.getFirstCallContextTokens(key), 110);
    fake.messages.set(sessionId, [
      assistant('msg_1', 10),
      compaction('msg_2', 'completed'),
      { id: 'msg_3', type: 'assistant', content: [], time: { created: 1 } },
      assistant('msg_4', 40),
      compaction('msg_5', 'failed'),
      assistant('msg_6', 60),
    ]);
    assert.equal(await adapter.getFirstCallContextTokens(key), 140);
    fake.messages.set(sessionId, [assistant('msg_1', 10), compaction('msg_2', 'completed')]);
    assert.equal(await adapter.getFirstCallContextTokens(key), null);
  });
});
