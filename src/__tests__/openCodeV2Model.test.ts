/**
 * @description Model and effort of the OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`, `modelChoice.ts`,
 * `contextTokens.ts`): with no pick the server chooses the model and the bot stores the one that ran; a topic's `/model` and
 * `/effort` picks reach the session before its next prompt, also when the folder was being loaded anew as they were looked up, or the
 * first answer's model was just being stored; a name the folder's catalog lacks is never sent (the server takes any), and `/status`
 * and the idle compaction get the model and context figures.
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
import type { OutboundHints } from '../platform/outbound';
import type { SessionKey } from '../sessionKey';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Model, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-model-'));
/** A project whose own OpenCode config names a model. */
const configuredFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-model-own-'));
const password = 'pw';
const waitStepMs = 10;
const waitLimitMs = 5_000;
/** The wait before a list that lacks a model is read once more. */
const modelListRetryMs = 100;

/** Those of the person's config. */
const models: FakeOpenCodeV2Model[] = [
  { providerID: 'openai', id: 'gpt-5.4', variants: ['low', 'high', 'xhigh'] },
  { providerID: 'openai', id: 'gpt-5.4-mini', variants: ['low', 'medium'] },
  { providerID: 'local', id: 'plain' },
];
const defaultModel = { providerID: 'openai', id: 'gpt-5.4' };
/** The instance default effort is `medium`, which `gpt-5.4` lacks: the nearest below it. */
const defaultEffort = 'low';
/** The order the plugin gets it in: the nearest below first, then the ones above. */
const defaultEffortLevels = ['medium', 'low', 'none', 'high', 'xhigh', 'max'];
const miniNotFound = 'Model "openai/gpt-5.4-mini" not found. Use /model to see available models.';
/** What the real server lists while it loads a folder anew: its own models alone, the first of them as the default. */
const builtInModels: FakeOpenCodeV2Model[] = [
  { providerID: 'opencode', id: 'free', variants: ['high'] },
  { providerID: 'opencode', id: 'mini-free' },
];
/** What it lists otherwise: its own come first. */
const listedModels = [...builtInModels, ...models];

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
  /** Every adapter of the running test: each keeps the test process alive until its session is stopped. */
  const startedAdapters: OpenCodeV2Adapter[] = [];
  let outputs: string[];
  /** The hints of each of {@link outputs}. */
  let outputHints: OutboundHints[];
  /** The messages whose step's end has reached {@link adapter}: one started before it may still listen, and hear of them earlier. */
  let seenMessageIds: Set<string>;
  let announcedEndCount = 0;
  let topicCount = 0;
  let key: SessionKey;

  before(async () => {
    fake = await startFakeOpenCodeV2Server({ password, models: listedModels });
    fake.setModels([...listedModels, { providerID: 'project', id: 'own', variants: ['high'] }], configuredFolder);
  });

  after(async () => {
    await fake?.close();
    for (const directory of [folder, configuredFolder]) fs.rmSync(directory, { recursive: true, force: true });
  });

  afterEach(async () => {
    for (const startedAdapter of startedAdapters.splice(0)) await startedAdapter.stopSessionAndWait(key);
    fake.setModels(listedModels);
    fake.setDefaultModel(defaultModel);
    fake.setLoading(false);
    fake.setReloading(null);
    fake.plugin.isLoaded = true;
    fake.plugin.calls.length = 0;
    fake.inbox.length = 0;
    fake.activeSessionIds.clear();
  });

  /** The bot starts anew: the old adapter is stopped by nothing until the test ends, the new one knows what is saved. */
  function startBot(): void {
    adapter = new OpenCodeV2Adapter({ externalUrl: fake.url, env: { OPENCODE_PASSWORD: password }, pluginRetry: { budgetMs: 50, delayMs: 10 }, modelListRetryMs });
    startedAdapters.push(adapter);
    const ownSeenMessageIds = new Set<string>();
    seenMessageIds = ownSeenMessageIds;
    adapter.setSeenWatermarkWriter((_key, { opencodeMessageId }) => {
      if (opencodeMessageId !== undefined) ownSeenMessageIds.add(opencodeMessageId);
    });
    const ownOutputs: string[] = [];
    outputs = ownOutputs;
    const ownHints: OutboundHints[] = [];
    outputHints = ownHints;
    adapter.on('output', (_key: SessionKey, text: string, meta: OutboundHints) => {
      ownOutputs.push(text);
      ownHints.push(meta);
    });
  }

  /** A fresh adapter and a topic no earlier test has picked anything for. */
  function createTopic(): void {
    topicCount += 1;
    key = { platform: 'telegram', space: '-1001111111111', thread: `model-${topicCount}` };
    startBot();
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

  /** Returns once the prompt was started: one that only waits for the folder is there earlier. */
  async function send(sessionId: string, text: string): Promise<void> {
    adapter.sendInput(key, text);
    await waitUntil(() => fake.inbox.some((item) => item.text === text && item.sessionID === sessionId && item.resume), `the prompt «${text}»`);
  }

  /** A turn's step of the session on `model`, as the server announces it. */
  const beginStep = (sessionId: string, message: string, model: { providerID: string; id: string }) =>
    fake.emit('session.step.started', { sessionID: sessionId, assistantMessageID: message, agent: 'build', model });
  const mini = { providerID: 'openai', id: 'gpt-5.4-mini' };

  /** Returns once the bot has handled all the server has announced so far: one more step ends, with no figures, and the bot has seen it. */
  async function waitUntilAnnouncedIsHandled(sessionId: string): Promise<void> {
    announcedEndCount += 1;
    const message = `msg_end${announcedEndCount}`;
    const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    fake.emit('session.step.ended', { sessionID: sessionId, assistantMessageID: message, tokens });
    await waitUntil(() => seenMessageIds.has(message), 'the bot has handled what was announced');
  }

  /** The effort levels the plugin was last told for the session; `undefined`: none. */
  const getToldEffort = (sessionId: string) =>
    fake.plugin.calls.filter((call) => call.method === 'setSessionFlags' && call.input.sessionID === sessionId).at(-1)?.input.effortLevels;

  /**
   * Returns once the bot runs the conversation on the model of its first answer. A moment earlier only the server has it: its answer
   * to the bot's call is still on the way, and the bot knows of no effort that runs.
   */
  const waitUntilTakenOver = () => waitUntil(() => typeof adapter.getEffortState(key)?.running === 'string', 'the model of the first answer is taken over');

  /** A conversation whose first answer runs: the server chose the folder's default, and the bot has stored it. */
  async function startAnswered(): Promise<string> {
    const sessionId = await start();
    await send(sessionId, 'first');
    beginStep(sessionId, 'msg_a0', defaultModel);
    await waitUntilTakenOver();
    return sessionId;
  }

  /** The bot starts, comes back to the conversation, and the next message is answered on `model`. */
  async function answerAfterRestart(sessionId: string, text: string, model: { providerID: string; id: string }): Promise<void> {
    startBot();
    await adapter.resumeSession(key, folder, sessionId);
    await send(sessionId, text);
    beginStep(sessionId, `msg_${text}`, model);
    await waitUntilAnnouncedIsHandled(sessionId);
  }

  test('a start without a pick leaves the model to the server and the default effort to the plugin; what the first answer runs is stored', async () => {
    createTopic();
    const sessionId = await start();
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4', 'what the folder would run is shown');
    assert.deepEqual(adapter.getEffortState(key), { running: null, nextStart: defaultEffort });
    await send(sessionId, 'hi');
    assert.equal(getServerModel(sessionId), undefined, 'the bot has set none');
    assert.deepEqual(getToldEffort(sessionId), defaultEffortLevels);
    assert.deepEqual(getCalls(sessionId), ['prompt']);
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntilTakenOver();
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
    assert.equal(adapter.getEffort(key), defaultEffort);
    assert.equal(adapter.getOwnEffort(key), null);
    assert.deepEqual(adapter.getEffortState(key), { running: defaultEffort, nextStart: defaultEffort });
    await send(sessionId, 'again');
    assert.deepEqual(getCalls(sessionId), ['prompt', 'model', 'prompt'], 'the server already has the model');
    assert.equal(getToldEffort(sessionId), undefined, 'the stored model carries the effort');
    assert.deepEqual(outputs, []);
  });

  test('a model the plugin has stored for the first answer is taken over, not set again; an effort picked meanwhile goes out next', async () => {
    createTopic();
    const sessionId = await start();
    await send(sessionId, 'one');
    const session = fake.sessions.find((entry) => entry.id === sessionId);
    assert.ok(session);
    session.model = { ...defaultModel, variant: defaultEffort };
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntil(() => adapter.getEffortState(key)?.running === 'high', 'taken over');
    assert.deepEqual(getCalls(sessionId), ['prompt']);
    await send(sessionId, 'two');
    assert.deepEqual(getCalls(sessionId), ['prompt', 'model', 'prompt']);
    assert.equal(getServerModel(sessionId)?.variant, 'high');
  });

  /** What `act` does while the server's answer to the bot's own storing of the first answer's model is on its way. */
  async function actWhileModelIsStored(sessionId: string, act: () => Promise<void>): Promise<void> {
    const sendAnswer = fake.holdModelAnswers();
    try {
      beginStep(sessionId, 'msg_a1', defaultModel);
      await waitUntil(() => getServerModel(sessionId) !== undefined, 'the server has stored the model');
      await act();
    } finally {
      sendAnswer();
    }
    await waitUntilTakenOver();
  }

  test('an effort picked while the server is storing the first answer\'s model holds: it is shown, and goes out with the next message', async () => {
    createTopic();
    const sessionId = await start();
    await send(sessionId, 'one');
    await actWhileModelIsStored(sessionId, async () => {
      assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    });
    assert.deepEqual(adapter.getEffortState(key), { running: 'high', nextStart: 'high' });
    await send(sessionId, 'two');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: 'high' });
  });

  test('an effort dropped while the server is storing the first answer\'s model is gone: the next message runs the default one', async () => {
    createTopic();
    const sessionId = await start();
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    await send(sessionId, 'one');
    await actWhileModelIsStored(sessionId, () => adapter.clearEffort(key));
    assert.deepEqual(adapter.getEffortState(key), { running: defaultEffort, nextStart: defaultEffort });
    await send(sessionId, 'two');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
  });

  test('a start in a folder the server is still loading waits for the config\'s models: it never runs a built-in one', async () => {
    createTopic();
    // What the real server answers for up to a second on a busy machine: its own models, the first of them as the default.
    fake.setModels(builtInModels);
    fake.setDefaultModel({ providerID: 'opencode', id: 'free' });
    fake.setLoading(true);
    const requestCount = fake.requests.length;
    const started = start();
    let isStarted = false;
    void started.then(() => (isStarted = true));
    const countAsked = () => fake.requests.slice(requestCount).filter((request) => request.path === '/api/plugin').length;
    await waitUntil(() => isStarted || countAsked() >= 3, 'the folder is asked about again');
    fake.setModels(listedModels);
    fake.setDefaultModel(defaultModel);
    fake.setLoading(false);
    assert.equal(getServerModel(await started), undefined);
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4');
    assert.deepEqual(outputs, []);
  });

  // The server lists a loaded folder's plugins all through a reload, its config's models not: nothing it answers tells a part from the whole.
  test('a start while the folder is loaded anew never sets the built-in model it is shown', async () => {
    createTopic();
    fake.setReloading(builtInModels);
    const sessionId = await start();
    adapter.sendInput(key, 'hi');
    await waitUntil(() => getCalls(sessionId).includes('prompt'), 'the prompt is on its way');
    assert.equal(getServerModel(sessionId), undefined);
    fake.setReloading(null);
    await waitUntil(() => fake.inbox.some((item) => item.text === 'hi' && item.resume), 'the prompt starts its turn');
    assert.equal(getServerModel(sessionId), undefined, 'left to the server');
    assert.deepEqual(getToldEffort(sessionId), defaultEffortLevels, 'the effort is there before the turn starts');
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntil(() => getServerModel(sessionId) !== undefined, 'the model is stored');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
  });

  test('a model picked before a start that meets a reload is kept, not reported as gone', async () => {
    createTopic();
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    fake.setReloading(builtInModels);
    const sessionId = await start();
    adapter.sendInput(key, 'hi');
    await waitUntil(() => getCalls(sessionId).includes('prompt'), 'the prompt is on its way');
    fake.setReloading(null);
    await waitUntil(() => fake.inbox.some((item) => item.text === 'hi' && item.resume), 'the prompt starts its turn');
    assert.deepEqual(getServerModel(sessionId), { ...mini, variant: 'medium' });
    beginStep(sessionId, 'msg_a1', mini);
    await waitUntilAnnouncedIsHandled(sessionId);
    assert.deepEqual(outputs, []);
  });

  test('a conversation come back to while the folder is loaded anew stays on the model it ran', async () => {
    createTopic();
    const sessionId = await startAnswered();
    await adapter.stopSessionAndWait(key);
    fake.setReloading(builtInModels);
    await adapter.resumeSession(key, folder, sessionId);
    adapter.sendInput(key, 'on with it');
    await waitUntil(() => fake.requests.some((request) => request.path.endsWith('/prompt') && JSON.stringify(request.body).includes('on with it')), 'the prompt is on its way');
    fake.setReloading(null);
    await waitUntil(() => fake.inbox.some((item) => item.text === 'on with it' && item.resume), 'the prompt starts its turn');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntilAnnouncedIsHandled(sessionId);
    assert.deepEqual(outputs, []);
  });

  // The server answers an id it has at once, whatever the folder does: such an answer is no proof that the list is whole.
  test('a message that waited on the server through a bot restart, started while the folder is loaded anew, leaves the model alone', async () => {
    createTopic();
    const sessionId = await startAnswered();
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    startBot();
    fake.setReloading(builtInModels);
    const callCount = getCalls(sessionId).length;
    await adapter.resumeSession(key, folder, sessionId);
    await waitUntil(() => getCalls(sessionId).slice(callCount).includes('prompt'), 'the waiting message is posted again');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort }, 'its turn runs what the conversation ran');
    assert.deepEqual(getCalls(sessionId).slice(callCount), ['prompt'], 'once: nothing is learnt from the answer');
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntil(() => outputs.length > 0, 'the line');
    assert.deepEqual(outputs, ['Model: openai/gpt-5.4'], 'the pick is not reported as gone, and what runs instead is named');

    adapter.sendInput(key, 'next');
    await waitUntil(() => fake.requests.some((request) => request.path.endsWith('/prompt') && JSON.stringify(request.body).includes('next')), 'the next message is on its way');
    fake.setReloading(null);
    await waitUntil(() => fake.inbox.some((item) => item.text === 'next' && item.resume), 'the next message starts its turn');
    assert.deepEqual(getServerModel(sessionId), { ...mini, variant: 'medium' }, 'the next new message sets the pick');
  });

  test('a waiting message started so on the very model the topic wants says nothing of it', async () => {
    createTopic();
    const sessionId = await startAnswered();
    startBot();
    fake.setReloading(builtInModels);
    const callCount = getCalls(sessionId).length;
    await adapter.resumeSession(key, folder, sessionId);
    await waitUntil(() => getCalls(sessionId).slice(callCount).includes('prompt'), 'the waiting message is posted again');
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntilAnnouncedIsHandled(sessionId);
    assert.deepEqual(outputs, []);
  });

  test('a list that could not be read at the start costs neither the picked model nor its effort: the next prompt sets them', async () => {
    createTopic();
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    assert.deepEqual(await adapter.setEffort(key, 'low'), { status: 'applied' });
    const readAgain = fake.failCalls(/^GET \/api\/plugin$/, 500);
    const sessionId = await start();
    assert.equal(getServerModel(sessionId), undefined);
    // Still not to be read: the prompt is not held for it, and the topic learns what runs.
    adapter.sendInput(key, 'one');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'one' && item.resume), 'the first prompt');
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntil(() => outputs.length > 0, 'the line');
    assert.equal(getServerModel(sessionId), undefined, 'the pick is not given up for what ran');
    readAgain();
    adapter.sendInput(key, 'two');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'two' && item.resume), 'the second prompt');
    assert.deepEqual(getServerModel(sessionId), { ...mini, variant: 'low' });
    beginStep(sessionId, 'msg_a2', mini);
    await waitUntil(() => outputs.length > 1, 'the second line');
    assert.deepEqual(outputs, ['Model: openai/gpt-5.4', 'Model: openai/gpt-5.4-mini']);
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

  /** What `ask` answers when the folder is being loaded anew as it first looks at the list, and that is over at once. */
  async function askInReload<TAnswer>(ask: () => Promise<TAnswer>): Promise<TAnswer> {
    const countReads = () => fake.requests.filter((request) => request.path === '/api/model').length;
    const readCount = countReads();
    fake.setReloading(builtInModels);
    const answer = ask();
    await waitUntil(() => countReads() > readCount, 'the list is read');
    fake.setReloading(null);
    return answer;
  }

  // An automatic move at a limit has no second try of its own, and a person would be told something untrue.
  test('a model or an effort picked while the folder is loaded anew is found at a second look, one named in part too', async () => {
    createTopic();
    const sessionId = await startAnswered();
    assert.equal(await askInReload(() => adapter.setModel(key, 'openai/gpt-5.4-mini')), null);
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4-mini');
    assert.equal(await askInReload(() => adapter.setModel(key, 'plain')), null);
    assert.equal(await askInReload(() => adapter.setModel(key, 'mini')), null);
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4-mini', 'not the built-in one that has the word too');
    assert.deepEqual(await askInReload(() => adapter.setEffort(key, 'low')), { status: 'applied' });
    await send(sessionId, 'one');
    assert.deepEqual(getServerModel(sessionId), { ...mini, variant: 'low' });
  });

  test('a name given in part means a model of the person\'s own providers first, a built-in one only where none of theirs has it', async () => {
    createTopic();
    assert.equal(await adapter.setModel(key, 'mini'), null);
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4-mini');
    assert.equal(await adapter.setModel(key, 'free'), null);
    assert.equal(adapter.getCurrentModel(key), 'opencode/free');
    assert.equal(await adapter.setModel(key, 'opencode/mini-free'), null);
    assert.equal(adapter.getCurrentModel(key), 'opencode/mini-free', 'the whole name');
  });

  test('a provider\'s name given in part counts as well, ahead of a built-in model that has the word', async () => {
    createTopic();
    fake.setModels([{ providerID: 'opencode', id: 'acme-free' }, ...models, { providerID: 'acme', id: 'large' }]);
    assert.equal(await adapter.setModel(key, 'acme'), null);
    assert.equal(adapter.getCurrentModel(key), 'acme/large');
  });

  test('a model picked in the reload of a folder the bot has not read yet is found at a second look', async () => {
    createTopic();
    assert.equal(await askInReload(() => adapter.setModel(key, 'openai/gpt-5.4-mini')), null);
  });

  test('a pick that looks twice at the list does not undo a later one', async () => {
    createTopic();
    fake.setReloading(builtInModels);
    const first = adapter.setModel(key, 'openai/gpt-5.4-mini');
    const second = adapter.setModel(key, 'local/plain');
    fake.setReloading(null);
    assert.deepEqual(await Promise.all([first, second]), [null, null]);
    assert.equal(adapter.getCurrentModel(key), 'local/plain');
  });

  test('a list read while the folder is loaded anew is read once more; a model that is gone for good is waited for once', async () => {
    createTopic();
    const all = listedModels.map((model) => `${model.providerID}/${model.id}`);
    await start();
    assert.deepEqual(await askInReload(() => adapter.getAvailableModels(folder)), all);
    // The rungs of `/limits_autoswitch` are looked up in the server's own folder, which no topic has read.
    assert.deepEqual(await askInReload(() => adapter.getAvailableModels()), all);
    assert.deepEqual(await askInReload(() => adapter.getCatalogModelVariants('openai/gpt-5.4')), ['low', 'high', 'xhigh']);

    fake.setModels([models[0]]);
    const countReads = () => fake.requests.filter((request) => request.path === '/api/model').length;
    const readCount = countReads();
    assert.deepEqual(await adapter.getAvailableModels(folder), ['openai/gpt-5.4']);
    assert.equal(countReads() - readCount, 2);
    assert.deepEqual(await adapter.getAvailableModels(folder), ['openai/gpt-5.4']);
    assert.equal(countReads() - readCount, 3);
  });

  test('a start without a pick while the folder is loaded anew shows the folder\'s own default, once the folder was read before', async () => {
    createTopic();
    await adapter.getAvailableModels(folder);
    await askInReload(() => adapter.startSession(key, folder));
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4');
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
    await waitUntilAnnouncedIsHandled(sessionId);
    assert.deepEqual(outputs, []);
    await send(sessionId, 'two');
    beginStep(sessionId, 'msg_a3', mini);
    beginStep(sessionId, 'msg_a4', mini);
    await waitUntil(() => outputs.length > 0, 'the line');
    await waitUntilAnnouncedIsHandled(sessionId);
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
    await waitUntilAnnouncedIsHandled(sessionId);
    assert.deepEqual(outputs, ['Model: openai/gpt-5.4']);
  });

  test('an effort picked before the first answer reaches it through the plugin, and can be dropped again', async () => {
    createTopic();
    const sessionId = await start();
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    assert.equal(adapter.getEffort(key), 'high');
    await send(sessionId, 'one');
    assert.deepEqual(getToldEffort(sessionId), ['high', 'medium', 'low', 'none', 'xhigh', 'max']);
    await adapter.clearEffort(key);
    await send(sessionId, 'two');
    assert.deepEqual(getToldEffort(sessionId), defaultEffortLevels);
    assert.equal(getServerModel(sessionId), undefined, 'a default the bot read is never set');
  });

  test('an effort picked while the folder\'s list cannot be read is refused after one look at it, not two', async () => {
    createTopic();
    const readAgain = fake.failCalls(/^GET \/api\/plugin$/, 500);
    const requestCount = fake.requests.length;
    const outcome = await adapter.setEffort(key, 'high');
    readAgain();
    assert.deepEqual(outcome, { status: 'refused', reason: t('effort.not_supported', { model: '?' }) });
    assert.equal(fake.requests.slice(requestCount).filter((request) => request.path === '/api/plugin').length, 1);
  });

  test('without a pick the next start would run the folder default', async () => {
    createTopic();
    assert.equal(adapter.getCurrentModel(key), null);
    assert.equal(await adapter.getProspectiveModelLabel(key), 'openai/gpt-5.4');
  });

  test('a saved model the folder no longer has is not sent: the server\'s own choice runs and the topic is told once', async () => {
    createTopic();
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    fake.setModels([models[0]]);
    const sessionId = await start();
    assert.deepEqual(outputs, [], 'missing from one list is no proof');
    await send(sessionId, 'one');
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntil(() => getServerModel(sessionId) !== undefined, 'the model is stored');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
    await send(sessionId, 'two');
    assert.deepEqual(outputs, [miniNotFound, 'Model: openai/gpt-5.4'], 'what is gone, and what runs instead');
    assert.deepEqual(outputHints.map((hints) => hints?.isBackendNotice), [true, true], 'both are the backend\'s own lines');
  });

  test('a picked model that is gone gives way to the one the conversation ran: told once for a pick, also after a bot restart', async () => {
    createTopic();
    const sessionId = await startAnswered();
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    await adapter.stopSessionAndWait(key);
    fake.setModels([models[0]]);
    await answerAfterRestart(sessionId, 'one', defaultModel);
    assert.deepEqual(outputs, [miniNotFound, 'Model: openai/gpt-5.4']);
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
    await answerAfterRestart(sessionId, 'two', defaultModel);
    assert.deepEqual(outputs, [], 'the topic knows');

    // Back in the list it is picked again, and gone again: that is another pick.
    fake.setModels(listedModels);
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    await adapter.stopSessionAndWait(key);
    fake.setModels([models[0]]);
    await answerAfterRestart(sessionId, 'three', defaultModel);
    assert.deepEqual(outputs, [miniNotFound, 'Model: openai/gpt-5.4']);
  });

  /** A conversation on the folder's default whose topic was told that its pick, the mini one, is gone. The pick is back in the list. */
  async function startWithPickBack(): Promise<string> {
    const sessionId = await startAnswered();
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    await adapter.stopSessionAndWait(key);
    fake.setModels([models[0]]);
    await answerAfterRestart(sessionId, 'one', defaultModel);
    assert.deepEqual(outputs, [miniNotFound, 'Model: openai/gpt-5.4'], 'precondition: what the topic read last');
    fake.setModels(listedModels);
    return sessionId;
  }

  test('a picked model that is back after the topic was told it is gone is named by its first answer, once', async () => {
    createTopic();
    const sessionId = await startWithPickBack();
    // A bot start without a message in between does not use the line up.
    startBot();
    await adapter.resumeSession(key, folder, sessionId);
    await answerAfterRestart(sessionId, 'two', mini);
    assert.deepEqual(getServerModel(sessionId), { ...mini, variant: 'medium' });
    assert.deepEqual(outputs, ['Model: openai/gpt-5.4-mini']);
    await answerAfterRestart(sessionId, 'three', mini);
    assert.deepEqual(outputs, [], 'the topic knows');
  });

  test('a picked model that is back is named in a new conversation too', async () => {
    createTopic();
    await startWithPickBack();
    outputs.length = 0;
    const sessionId = await start();
    await send(sessionId, 'two');
    beginStep(sessionId, 'msg_new', mini);
    await waitUntil(() => outputs.length > 0, 'the line');
    assert.deepEqual(outputs, ['Model: openai/gpt-5.4-mini']);
  });

  test('a picked model that is back, found only after a reload of the folder, is named too', async () => {
    createTopic();
    const sessionId = await startWithPickBack();
    startBot();
    fake.setReloading(builtInModels);
    await adapter.resumeSession(key, folder, sessionId);
    const sent = send(sessionId, 'two');
    await waitUntil(() => fake.requests.some((request) => request.path.endsWith('/prompt') && JSON.stringify(request.body).includes('two')), 'the prompt is on its way');
    fake.setReloading(null);
    await sent;
    assert.deepEqual(getServerModel(sessionId), { ...mini, variant: 'medium' });
    beginStep(sessionId, 'msg_two', mini);
    await waitUntil(() => outputs.length > 0, 'the line');
    assert.deepEqual(outputs, ['Model: openai/gpt-5.4-mini']);
  });

  test('a conversation whose own model is gone as well moves to the default, and the topic is told though it knew of the pick', async () => {
    createTopic();
    fake.setDefaultModel({ providerID: 'local', id: 'plain' });
    const sessionId = await start();
    await send(sessionId, 'first');
    beginStep(sessionId, 'msg_a0', { providerID: 'local', id: 'plain' });
    await waitUntil(() => getServerModel(sessionId) !== undefined, 'the model of the first answer is stored');
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    await adapter.stopSessionAndWait(key);
    fake.setModels([models[0], models[2]]);
    await adapter.resumeSession(key, folder, sessionId);
    await send(sessionId, 'one');
    await waitUntil(() => outputs.length > 0, 'the pick is reported');
    assert.equal(getServerModel(sessionId)?.id, 'plain');
    await adapter.stopSessionAndWait(key);

    fake.setModels([models[0]]);
    fake.setDefaultModel(defaultModel);
    outputs.length = 0;
    await adapter.resumeSession(key, folder, sessionId);
    await send(sessionId, 'two');
    beginStep(sessionId, 'msg_a2', defaultModel);
    await waitUntil(() => outputs.length > 1, 'both lines');
    assert.deepEqual(outputs, [miniNotFound, 'Model: openai/gpt-5.4']);
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
  });

  test('an effort pick goes out with the next prompt and can be dropped again', async () => {
    createTopic();
    const sessionId = await startAnswered();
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
    assert.deepEqual(getCalls(sessionId).slice(2), ['model', 'prompt']);
    assert.equal(getServerModel(sessionId)?.variant, 'high');
    await adapter.clearEffort(key);
    assert.equal(adapter.getOwnEffort(key), null);
    await send(sessionId, 'two');
    assert.equal(getServerModel(sessionId)?.variant, defaultEffort);
  });

  test('an effort dropped while the folder is loaded anew gives way to the default one, not to none', async () => {
    createTopic();
    const sessionId = await startAnswered();
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    await send(sessionId, 'one');
    fake.setReloading(builtInModels);
    // Longer than the second look at the list waits.
    await adapter.clearEffort(key);
    fake.setReloading(null);
    await send(sessionId, 'two');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
    assert.deepEqual(outputs, []);
  });

  test('an effort dropped while the folder\'s list cannot be read is dropped all the same, for the default one', async () => {
    createTopic();
    const sessionId = await startAnswered();
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    await send(sessionId, 'one');
    const readAgain = fake.failCalls(/^GET \/api\/plugin$/, 500);
    await adapter.clearEffort(key).finally(readAgain);
    await send(sessionId, 'two');
    assert.deepEqual(getServerModel(sessionId), { ...defaultModel, variant: defaultEffort });
  });

  test('an effort dropped where the conversation\'s model has left the list: the next message moves to the default model and its default effort', async () => {
    createTopic();
    const sessionId = await startAnswered();
    assert.deepEqual(await adapter.setEffort(key, 'high'), { status: 'applied' });
    await send(sessionId, 'one');
    fake.setModels([models[1]]);
    fake.setDefaultModel(mini);
    await adapter.clearEffort(key);
    assert.equal(adapter.getEffort(key), null);
    await send(sessionId, 'two');
    assert.deepEqual(getServerModel(sessionId), { ...mini, variant: 'medium' });
    assert.deepEqual(outputs, ['Model "openai/gpt-5.4" not found. Use /model to see available models.']);
  });

  test('a picked effort the new model lacks is dropped with a notice', async () => {
    createTopic();
    const sessionId = await startAnswered();
    await adapter.setEffort(key, 'xhigh');
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    assert.deepEqual(outputs, [t('effort.cleared_on_model_switch', { level: 'xhigh', model: 'openai/gpt-5.4-mini' })]);
    assert.deepEqual(outputHints.map((hints) => hints?.isBackendNotice), [true]);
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
    const sessionId = await startAnswered();
    assert.equal(getServerModel(sessionId)?.variant, 'xhigh');
  });

  test('an effort the ranking does not know is still the one sent', async () => {
    createTopic();
    fake.setModels([{ providerID: 'openai', id: 'gpt-5.4', variants: ['minimal', 'high'] }]);
    assert.deepEqual(await adapter.setEffort(key, 'minimal'), { status: 'applied' });
    const sessionId = await start();
    await send(sessionId, 'one');
    assert.deepEqual(getToldEffort(sessionId), ['minimal', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
    beginStep(sessionId, 'msg_a1', defaultModel);
    await waitUntil(() => getServerModel(sessionId) !== undefined, 'the model is stored');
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
    // It ends a step the server has not counted yet.
    await waitUntilAnnouncedIsHandled(sessionId);
    assert.equal(await adapter.getContextUsedTokens(key), 1_260);
    assert.deepEqual(await adapter.getRuntimeInfo(key), { version: '2.5.1', model: 'openai/gpt-5.4', contextWindowTokens: 200_000, contextUsedTokens: 1_260 });

    // After a compaction the last step's figure is the old context.
    emit('session.compaction.ended', sessionId, { reason: 'auto', text: 'summary' });
    await waitUntilAnnouncedIsHandled(sessionId);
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
