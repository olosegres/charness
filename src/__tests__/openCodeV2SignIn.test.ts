/**
 * @description What the bot decides about an OpenCode 2 sign-in (`openCodeV2/signIn.ts`, the adapter's check before a prompt):
 * which provider has nothing to pay with, from the store's logins and, where the store does not tell, from the server; the
 * answers it gives to a way's questions; a key never in a failure's words. The whole path through the topic:
 * `openCodeV2AccountsE2e.test.ts`; the calls on the real binary: `openCodeV2Harness/openCodeV2SignInLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { OpenCodeV2Adapter, type OpenCodeV2AdapterOptions } from '../openCodeV2/openCodeV2Adapter';
import { OpenCodeV2Client } from '../openCodeV2/client';
import { getOpenCodeV2FailureReason } from '../openCodeV2/failureReason';
import { runWithLocale } from '../i18n';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { OpenCodeV2PromptStore } from '../openCodeV2/promptStore';
import { connectOpenCodeV2ClaudeAgent, getOpenCodeV2SignInAnswer, listOpenCodeV2SignInWays, saveOpenCodeV2ApiKey } from '../openCodeV2/signIn';
import { stopOpenCodeV2Conversations } from '../openCodeV2/stopRunning';
import { getOpenCodeV2Store, getOpenCodeV2StoreDataHome } from '../openCodeV2/storePaths';
import { keyToString } from '../sessionKey';
import { clearEffortPref, clearModelPref, registerFormerOpenCodeModelReader } from '../utils/openCodePrefs';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';
import { openAiModelIds } from './openCodeE2e/openAiModelIds';
import { createServerStub } from './openCodeV2ServerStub';
import { getTestDataDir } from './testOwnedDirectory';

const password = 'pw';
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-signin-'));
/** The first wait before what failed is tried again. */
const resyncRetryDelayMs = 30;
/** Longer than several such waits. */
const settleMs = 500;
const key = { platform: 'telegram', space: '-1001111111111', thread: '9' } as const;
/** A topic with no `/model` pick. */
const unpickedKey = { ...key, thread: '12' };
/** A topic whose `/model` pick has left the config. */
const gonePickKey = { ...key, thread: '13' };

const models = [{ providerID: 'openai', id: 'gpt-5.4' }, { providerID: 'local', id: 'qwen' }];

interface Check {
  /** The provider the topic is told to sign in to; `null`: the prompt goes on. */
  provider: string | null;
  /** Whether the server had to be asked anything. */
  isServerAsked: boolean;
}

describe('the sign-in of an OpenCode 2 account', () => {
  let fake: FakeOpenCodeV2Server;
  let isServerDown = false;
  let serverAsks = 0;
  /** A server that refuses a key with words that quote it. */
  let isKeyRefused = false;
  const fetchFromServer: typeof fetch = async (input, init) => {
    if (!isKeyRefused || !String(input).includes('/connect/key')) return fetch(input, init);
    const { key: sent }: { key: string } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ _tag: 'UnknownError', message: `refused: ${sent}` }), { status: 500, headers: { 'content-type': 'application/json' } });
  };

  /** The folder every sign-in call names, which a real server makes at its start. */
  const makeSignInFolder = () => fs.mkdirSync(path.join(getOpenCodeV2Store(getTestDataDir()).config, 'opencode'), { recursive: true });

  const getDataHome = (storeName?: string) => getOpenCodeV2StoreDataHome(getTestDataDir(), storeName);

  function createAdapter(options: OpenCodeV2AdapterOptions = {}): OpenCodeV2Adapter {
    return new OpenCodeV2Adapter({
      createServer: () => createServerStub({
        ensure: async () => {
          serverAsks += 1;
          if (isServerDown) throw new Error('the server does not start');
          return { baseUrl: fake.url, password, client: new OpenCodeV2Client({ baseUrl: fake.url, password, fetch: fetchFromServer }) };
        },
        checkIsRunning: () => false,
      }),
      ...options,
    });
  }

  const namedProfile: OpenCodeV2AdapterOptions = { profile: { id: 'work', provider: 'openai', label: 'Work', dataHome: getDataHome('work') } };
  const createNamedAdapter = () => createAdapter(namedProfile);

  async function checkBeforePrompt(adapter: OpenCodeV2Adapter, formerProviderId: string | null = null): Promise<Check> {
    serverAsks = 0;
    const provider = await adapter['findSignedOutProvider'](key, formerProviderId, folder);
    return { provider, isServerAsked: serverAsks > 0 };
  }

  before(async () => {
    const activation = path.join(getTestDataDir(), 'opencode2');
    fs.mkdirSync(activation, { recursive: true });
    fs.writeFileSync(path.join(activation, 'ACTIVE.json'), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version }));
    // The fake's own store (`''`) is what an asked server answers from; a store's database is written by hand below.
    fake = await startFakeOpenCodeV2Server({ password, isSigningIn: true, isEndingInterrupted: true, models });
  });

  beforeEach(() => {
    isServerDown = false;
    isKeyRefused = false;
    fake.signIns.removeLogins('', 'openai');
    for (const storeName of ['work', 'default']) fs.rmSync(path.dirname(getOpenCodeV2Store(getTestDataDir(), storeName).databasePath), { recursive: true, force: true });
  });

  after(async () => {
    await fake?.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test('a named account that never signed in is told, with no server started for it', async () => {
    assert.deepEqual(await checkBeforePrompt(createNamedAdapter()), { provider: 'openai', isServerAsked: false });
  });

  test('a login in the store is enough, with no server asked', async () => {
    fake.signIns.addLogin(getDataHome('work'), 'openai');
    assert.deepEqual(await checkBeforePrompt(createNamedAdapter()), { provider: null, isServerAsked: false });
  });

  test('a signed-out named account never runs on a model its server still lists for that provider', async () => {
    fake.signIns.addLogin('', 'openai');
    fake.signIns.addLogin(getDataHome('work'), 'openai');
    fake.signIns.removeLogins(getDataHome('work'), 'openai');
    assert.deepEqual(await checkBeforePrompt(createNamedAdapter()), { provider: 'openai', isServerAsked: false });
  });

  test('a store that cannot be read is asked over the server; with no answer the prompt goes on', async () => {
    const { databasePath } = getOpenCodeV2Store(getTestDataDir(), 'work');
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    fs.writeFileSync(databasePath, 'not a database');
    fake.signIns.addLogin('', 'openai');
    assert.deepEqual(await checkBeforePrompt(createNamedAdapter()), { provider: null, isServerAsked: true });
    isServerDown = true;
    assert.deepEqual(await checkBeforePrompt(createNamedAdapter()), { provider: null, isServerAsked: true });
  });

  test('the default login goes by the former model\'s provider: a model with no login (a key variable, the config) is enough', async () => {
    const adapter = createAdapter();
    assert.equal((await checkBeforePrompt(adapter, 'local')).provider, null);
    assert.equal((await checkBeforePrompt(adapter, 'openai')).provider, 'openai', 'no login and no model of it');
    assert.equal((await checkBeforePrompt(adapter, null)).provider, null, 'a conversation that never had a model');
    fake.signIns.addLogin('', 'openai');
    assert.equal((await checkBeforePrompt(adapter, 'openai')).provider, null, 'its model is listed');
  });

  test('a provider listed to sign in first is told for the default login too, whatever is listed', async () => {
    const adapter = createAdapter({ signInFirst: ['local'] });
    assert.equal((await checkBeforePrompt(adapter, 'local')).provider, 'local');
  });

  const startedAdapters: OpenCodeV2Adapter[] = [];

  afterEach(async () => {
    fake.setReloading(null);
    for (const adapter of startedAdapters.splice(0)) for (const topic of [key, unpickedKey, gonePickKey]) await adapter.stopSessionAndWait(topic);
    fake.inbox.length = 0;
    fake.activeSessionIds.clear();
    fake.plugin.calls.length = 0;
  });

  /** What a topic is told of a message held for a sign-in: nothing of it was sent. */
  const heldOutLine = { kind: 'auth', signedOutProvider: 'openai', isNothingSent: true };

  function createWatchedAdapter(options: OpenCodeV2AdapterOptions = {}): { adapter: OpenCodeV2Adapter; told: unknown[] } {
    const adapter = createAdapter({ resyncRetryDelayMs, ...options });
    const told: unknown[] = [];
    startedAdapters.push(adapter);
    adapter.on('apiError', (_key, error) => told.push(error));
    return { adapter, told };
  }

  /** A topic of the default login with a conversation on `model`, and what it is told of a sign-in. */
  async function startConversation(model: string): Promise<{ adapter: OpenCodeV2Adapter; told: unknown[] }> {
    const { adapter, told } = createWatchedAdapter();
    assert.equal(await adapter.setModel(key, model), null);
    await adapter.startSession(key, folder);
    return { adapter, told };
  }

  const listInboxTexts = () => fake.inbox.map((item) => [item.text, item.resume]);

  async function waitUntil(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      assert.ok(Date.now() < deadline, `did not happen: ${label}`);
      await sleep(20);
    }
  }

  test('a provider that a folder loaded anew does not list yet is not taken for signed out: the prompt goes in once the folder is loaded', async () => {
    const { adapter, told } = await startConversation('local/qwen');
    fake.setReloading([{ providerID: 'opencode', id: 'free' }]);
    adapter.sendInput(key, 'sent during the reload');
    await waitUntil(() => fake.requests.some((request) => request.method === 'POST' && request.path.endsWith('/prompt')), 'the prompt to be posted');
    assert.deepEqual(told, []);
    fake.setReloading(null);
    await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
    assert.deepEqual(listInboxTexts(), [['sent during the reload', true]]);
    assert.deepEqual(told, []);
  });

  test('a provider that the loaded folder does not list is signed out: nothing is left waiting at the server, and it is told once', async () => {
    fake.signIns.addLogin('', 'openai');
    const { adapter, told } = await startConversation('openai/gpt-5.4');
    fake.signIns.removeLogins('', 'openai');
    adapter.sendInput(key, 'sent while signed out');
    await waitUntil(() => told.length > 0, 'the sign-in to be told');
    await waitUntil(() => fake.inbox.length === 0, 'the message to be taken off the server');
    assert.deepEqual(told, [heldOutLine]);
  });

  /** After the sign-in the next message takes the kept one along: each is at the server once, and one turn is asked for. */
  async function checkIsReadOnceAfterSignIn(adapter: OpenCodeV2Adapter, told: unknown[]): Promise<void> {
    await sleep(settleMs);
    assert.deepEqual(fake.inbox.filter((item) => item.resume), [], 'no turn was asked for');
    assert.deepEqual(told, [heldOutLine]);
    fake.signIns.addLogin('', 'openai');
    adapter.sendInput(key, 'after the sign-in');
    await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
    assert.deepEqual(fake.inbox.map((item) => item.text), ['sent while signed out', 'after the sign-in']);
    assert.equal(told.length, 1);
  }

  async function startSignedOutConversation(): Promise<{ adapter: OpenCodeV2Adapter; told: unknown[] }> {
    fake.signIns.addLogin('', 'openai');
    const conversation = await startConversation('openai/gpt-5.4');
    fake.signIns.removeLogins('', 'openai');
    return conversation;
  }

  test('a message of a signed-out account that cannot be taken off the server is kept all the same, and starts no turn', async () => {
    const { adapter, told } = await startSignedOutConversation();
    const stopFailing = fake.failCalls(/^DELETE \/api\/session\/[^/]+\/inbox\//, 'unreachable', { count: 1 });
    adapter.sendInput(key, 'sent while signed out');
    await waitUntil(() => told.length > 0, 'the sign-in to be told');
    await checkIsReadOnceAfterSignIn(adapter, told);
    stopFailing();
  });

  test('a message of a signed-out account whose post got no answer is found at the server and starts no turn', async () => {
    const { adapter, told } = await startSignedOutConversation();
    // As often as the client itself repeats the call.
    const stopFailing = fake.failCalls(/^POST \/api\/session\/[^/]+\/prompt$/, 'noAnswer', { count: 3 });
    adapter.sendInput(key, 'sent while signed out');
    await waitUntil(() => told.length > 0, 'the sign-in to be told');
    await checkIsReadOnceAfterSignIn(adapter, told);
    stopFailing();
  });

  test('a bot restarted before it knew that the account is signed out finds the message at the server and starts no turn', async () => {
    const { adapter: former } = await startSignedOutConversation();
    const sessionId = former.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    former.stopSession(key);
    const text = 'sent while signed out';
    await new OpenCodeV2Client({ baseUrl: fake.url, password }).prompt(sessionId, { id: 'msg_posted', text, clearance: null });
    new OpenCodeV2PromptStore(getTestDataDir()).save(key, { records: [{ sessionId, messageId: 'msg_posted', text, isParked: false, isNote: false, isFromPerson: true }], runningChildren: [] });
    const { adapter, told } = createWatchedAdapter();
    await adapter.resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true });
    await waitUntil(() => told.length > 0, 'the sign-in to be told');
    await checkIsReadOnceAfterSignIn(adapter, told);
  });

  test('a starting bot does not wait for the folder of a message it finds unstarted; a message sent meanwhile still comes after it', async () => {
    const { adapter: former } = await startConversation('local/qwen');
    const sessionId = former.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    former.stopSession(key);
    const text = 'found by the restarted bot';
    await new OpenCodeV2Client({ baseUrl: fake.url, password }).prompt(sessionId, { id: 'msg_found', text, clearance: null });
    new OpenCodeV2PromptStore(getTestDataDir()).save(key, { records: [{ sessionId, messageId: 'msg_found', text, isParked: false, isNote: false, isFromPerson: true }], runningChildren: [] });
    fake.setReloading([{ providerID: 'opencode', id: 'free' }]);
    const { adapter, told } = createWatchedAdapter();
    const resumed = adapter.resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true }).then(() => 'back');
    // The next message arrives while the conversation is still being taken up.
    await waitUntil(() => adapter.checkIsActive(key), 'the topic to have its conversation');
    adapter.sendInput(key, 'sent meanwhile');
    const outcome = await Promise.race([resumed, sleep(settleMs * 2).then(() => 'still waiting')]);
    const startedDuringReload = fake.inbox.filter((item) => item.resume);
    fake.setReloading(null);
    assert.equal(outcome, 'back');
    assert.deepEqual(startedDuringReload, []);
    await waitUntil(() => fake.inbox.length === 2 && fake.inbox.some((item) => item.resume), 'both to be at the server');
    await sleep(settleMs);
    const posts = fake.requests.filter((request) => request.method === 'POST' && request.path === `/api/session/${sessionId}/prompt`).map(({ body }) => JSON.stringify(body));
    assert.ok(posts.findIndex((body) => body.includes('msg_found') && !body.includes('"resume":false')) < posts.findIndex((body) => body.includes('sent meanwhile')), 'the older one is started first');
    assert.deepEqual(fake.inbox.map((item) => item.text), [text, 'sent meanwhile']);
    assert.deepEqual(told, []);
  });

  test('a message already at the server waits for a folder that is being loaded, and then runs', async () => {
    const { adapter, told } = await startConversation('local/qwen');
    const stopFailing = fake.failCalls(/^POST \/api\/session\/[^/]+\/prompt$/, 'noAnswer', { count: 3 });
    // The answer is lost, and the folder is loaded anew before the bot looks what became of the message.
    const releaseInboxReads = fake.holdCalls(/^GET \/api\/session\/[^/]+\/inbox$/);
    const before = fake.requests.length;
    adapter.sendInput(key, 'already at the server');
    // Not the first post: the client repeats it, and a repeat behind the line below would start the message after all.
    await waitUntil(() => fake.requests.slice(before).some((request) => request.method === 'GET' && request.path.endsWith('/inbox')), 'the bot to look what became of it');
    assert.deepEqual(listInboxTexts(), [['already at the server', true]]);
    fake.setReloading([{ providerID: 'opencode', id: 'free' }]);
    fake.inbox[0].resume = false;
    releaseInboxReads();
    await sleep(settleMs);
    assert.deepEqual(fake.inbox.filter((item) => item.resume), []);
    fake.setReloading(null);
    await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
    await sleep(settleMs);
    assert.deepEqual(listInboxTexts(), [['already at the server', true]]);
    assert.deepEqual(told, []);
    stopFailing();
  });

  const getCompactCalls = () => fake.plugin.calls.filter((call) => call.method === 'compact');

  test('a signed-out account is not compacted: nothing is asked of the server, and the bot is told which provider needs a sign-in', async () => {
    const { adapter, told } = await startSignedOutConversation();
    const result = await adapter.compactContext(key);
    assert.deepEqual(result, { ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' });
    assert.deepEqual(getCompactCalls(), []);
    assert.deepEqual(told, [], 'who asked for it decides whether the topic hears of it');
    assert.deepEqual(fake.inbox, []);
    fake.signIns.addLogin('', 'openai');
    void adapter.compactContext(key);
    await waitUntil(() => getCompactCalls().length === 1, 'the compaction after the sign-in');
  });

  test('who asks ahead of a compaction hears at once that the account is signed out; one with a login is asked nothing about', async () => {
    const signedOut = { error: 'openai is not signed in', signedOutProvider: 'openai' };
    const { adapter, told } = await startSignedOutConversation();
    assert.deepEqual(await adapter.getCompactionRefusal(key), signedOut);
    fake.signIns.addLogin(getDataHome('default'), 'openai');
    const before = fake.requests.length;
    assert.equal(await adapter.getCompactionRefusal(key), null);
    assert.equal(fake.requests.length, before, 'the server is not waited for');

    const named = createNamedAdapter();
    startedAdapters.push(named);
    await named.startSession(key, folder);
    assert.deepEqual(await named.getCompactionRefusal(key), signedOut);
    assert.deepEqual([getCompactCalls(), fake.inbox, told], [[], [], []]);
  });

  test('nobody is told to sign in on a guess: while a turn runs in a folder being loaded, the compaction itself finds out', async () => {
    const { adapter } = await startConversation('local/qwen');
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    fake.activeSessionIds.add(sessionId);
    fake.setReloading([{ providerID: 'opencode', id: 'free' }]);
    assert.equal(await adapter.getCompactionRefusal(key), null);
    fake.setReloading(null);
  });

  test('a signed-out named account is not compacted on a key its server found elsewhere', async () => {
    fake.signIns.addLogin('', 'openai');
    clearModelPref(key);
    const adapter = createNamedAdapter();
    startedAdapters.push(adapter);
    await adapter.startSession(key, folder);
    assert.deepEqual(await adapter.compactContext(key), { ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' });
    assert.deepEqual(getCompactCalls(), []);
  });

  test('a compaction asked for while the folder is loaded anew waits for it, then runs', async () => {
    const { adapter } = await startConversation('local/qwen');
    fake.setReloading([{ providerID: 'opencode', id: 'free' }]);
    void adapter.compactContext(key);
    await sleep(settleMs);
    assert.deepEqual(getCompactCalls(), []);
    fake.setReloading(null);
    await waitUntil(() => getCompactCalls().length === 1, 'the compaction');
    assert.deepEqual(fake.inbox.map((item) => item.type), ['compaction'], 'nothing else is left waiting');
  });

  test('a running turn is given nothing to read while the bot cannot tell whether a compaction may run', async () => {
    const { adapter } = await startConversation('local/qwen');
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    fake.activeSessionIds.add(sessionId);
    fake.setReloading([{ providerID: 'opencode', id: 'free' }]);
    const before = fake.requests.length;
    void adapter.compactContext(key);
    await sleep(settleMs);
    assert.deepEqual(fake.requests.slice(before).filter((request) => request.path.endsWith('/prompt')), []);
    assert.deepEqual(getCompactCalls(), []);
    fake.setReloading(null);
    await waitUntil(() => getCompactCalls().length === 1, 'the compaction');
  });

  test('a compaction still waiting at the server when the account is signed out is taken off it by a restarted bot', async () => {
    fake.signIns.addLogin('', 'openai');
    const { adapter: former } = await startConversation('openai/gpt-5.4');
    const sessionId = former.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    void former.compactContext(key);
    await waitUntil(() => fake.inbox.length === 1, 'the compaction to wait');
    const saved = new OpenCodeV2PromptStore(getTestDataDir()).loadCompaction(key);
    assert.ok(saved);
    const { adapter, told } = createWatchedAdapter();
    const ends: unknown[] = [];
    adapter.on('compactionRecovered', (_key, result: Promise<unknown>) => void result.then((end) => ends.push(end)));
    fake.signIns.removeLogins('', 'openai');
    await adapter.resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true });
    await waitUntil(() => ends.length === 1 && fake.inbox.length === 0, 'the compaction to be given up');
    assert.deepEqual(ends, [{ ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' }]);
    assert.equal(getCompactCalls().length, 1);
    assert.deepEqual(told, []);
    startedAdapters.push(former);
  });

  test('a named account is never put on another provider\'s default: not on the screens, not in place of a model that is gone', async () => {
    fake.signIns.addLogin('', 'openai');
    fake.setDefaultModel({ providerID: 'local', id: 'qwen' });
    const adapter = createNamedAdapter();
    const unpicked = { ...key, thread: '10' };
    assert.equal(await adapter.getProspectiveModelLabel(unpicked), 'openai/gpt-5.4');
    const choice = await adapter['chooseModel'](unpicked, folder, { providerID: 'openai', id: 'gone' }, true);
    assert.deepEqual([choice.model?.providerID, choice.model?.id], ['openai', 'gpt-5.4']);
    assert.equal(await createAdapter().getProspectiveModelLabel(unpicked), 'local/qwen', 'the default login takes the server\'s');
    fake.setDefaultModel(null);
  });

  test('a named account nobody picked a model for starts on a general one, unless the person\'s config names the other', async () => {
    fake.signIns.addLogin('', 'openai');
    fake.setModels([...openAiModelIds.map((id) => ({ providerID: 'openai', id })), { providerID: 'local', id: 'qwen' }]);
    const adapter = createNamedAdapter();
    const unpicked = { ...key, thread: '11' };
    const readChoice = async () => {
      const { model, expectedModel } = await adapter['chooseModel'](unpicked, folder, null, true);
      return { model: model?.id ?? null, expected: expectedModel, onScreens: await adapter.getProspectiveModelLabel(unpicked) };
    };
    const general = { model: 'gpt-6.2-sol', expected: 'openai/gpt-6.2-sol', onScreens: 'openai/gpt-6.2-sol' };
    try {
      assert.deepEqual(await readChoice(), general, 'the server takes the first of its list');
      fake.setDefaultModel({ providerID: 'local', id: 'qwen' });
      assert.deepEqual(await readChoice(), general, 'the server takes a model of another provider');
      const special = { providerID: 'openai', id: openAiModelIds[0] };
      fake.setDefaultModel(special);
      fake.setConfigModel(special);
      assert.deepEqual(await readChoice(), { model: special.id, expected: `openai/${special.id}`, onScreens: `openai/${special.id}` }, 'the person\'s config names it');
    } finally {
      fake.setConfigModel(null);
      fake.setDefaultModel(undefined);
      fake.setModels(models);
    }
  });

  /** A topic of the named account, signed in, with nothing picked. */
  async function startUnpicked(options: { model?: { providerID: string; id: string }; reloading?: Array<{ providerID: string; id: string }> } = {}): Promise<{ adapter: OpenCodeV2Adapter; told: unknown[]; getServerModel: () => string | null }> {
    for (const store of ['', getDataHome('work')]) fake.signIns.addLogin(store, 'openai');
    const { adapter, told } = createWatchedAdapter(namedProfile);
    if (options.reloading) fake.setReloading(options.reloading);
    if (options.model) {
      const session = { id: `ses_unpicked${fake.sessions.length}`, directory: folder, created: Date.now(), model: options.model };
      fake.sessions.push(session);
      await adapter.resumeSession(unpickedKey, folder, session.id);
    } else await adapter.startSession(unpickedKey, folder);
    const sessionId = adapter.getOpenCodeSessionId(unpickedKey);
    const getServerModel = () => {
      const model = fake.sessions.find((session) => session.id === sessionId)?.model;
      return model ? `${model.providerID}/${model.id}` : null;
    };
    return { adapter, told, getServerModel };
  }

  test('a named account nobody picked a model for runs its own one, whatever the server\'s default has become since its start', async () => {
    const { adapter, getServerModel } = await startUnpicked();
    fake.setDefaultModel({ providerID: 'local', id: 'qwen' });
    try {
      adapter.sendInput(unpickedKey, 'the first message');
      await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
      assert.equal(getServerModel(), 'openai/gpt-5.4');
    } finally {
      fake.setDefaultModel(undefined);
    }
  });

  test('a conversation that ran another provider goes on with the account\'s own model once nothing is picked', async () => {
    const { adapter, getServerModel } = await startUnpicked({ model: { providerID: 'local', id: 'qwen' } });
    adapter.sendInput(unpickedKey, 'back on the account');
    await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
    assert.equal(getServerModel(), 'openai/gpt-5.4');
  });

  test('started while the folder is loaded anew, a named account waits for its models and then runs its own one', async () => {
    const { adapter, told, getServerModel } = await startUnpicked({ reloading: [{ providerID: 'opencode', id: 'free' }] });
    adapter.sendInput(unpickedKey, 'sent during the reload');
    await waitUntil(() => fake.requests.some((request) => request.method === 'POST' && request.path.endsWith('/prompt')), 'the prompt to be posted');
    await sleep(settleMs);
    assert.deepEqual(fake.inbox.filter((item) => item.resume), [], 'no turn while its models are not known');
    fake.setReloading(null);
    await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
    assert.equal(getServerModel(), 'openai/gpt-5.4');
    assert.deepEqual(told, []);
  });

  test('a signed-in account whose provider offers no model starts no turn: it asks for a sign-in and keeps the message', async () => {
    fake.setModels([{ providerID: 'local', id: 'qwen' }]);
    try {
      const { adapter, told, getServerModel } = await startUnpicked();
      adapter.sendInput(unpickedKey, 'nothing to run on');
      await waitUntil(() => told.length > 0, 'the sign-in to be told');
      await waitUntil(() => fake.inbox.length === 0, 'the message to be taken off the server');
      assert.deepEqual(await adapter.compactContext(unpickedKey), { ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' });
      assert.equal(getServerModel(), null);
      fake.setModels(models);
      adapter.sendInput(unpickedKey, 'after the sign-in');
      await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
      assert.deepEqual([getServerModel(), fake.inbox.map((item) => item.text), told], ['openai/gpt-5.4', ['nothing to run on', 'after the sign-in'], [heldOutLine]]);
    } finally {
      fake.setModels(models);
    }
  });

  describe('the pick of another provider is gone, so the turn would run on the account\'s own model', () => {
    /** The account is signed out, and its server lists OpenAI all the same: the project has a key for it. */
    async function comeBackWithoutPick(): Promise<{ adapter: OpenCodeV2Adapter; told: unknown[] }> {
      fake.signIns.addLogin('', 'openai');
      fake.setModels([...models, { providerID: 'local', id: 'old' }]);
      const { adapter, told } = createWatchedAdapter(namedProfile);
      assert.equal(await adapter.setModel(gonePickKey, 'local/old'), null);
      await adapter.startSession(gonePickKey, folder);
      const sessionId = adapter.getOpenCodeSessionId(gonePickKey);
      assert.ok(sessionId);
      await adapter.stopSessionAndWait(gonePickKey);
      fake.setModels(models);
      await adapter.resumeSession(gonePickKey, folder, sessionId);
      return { adapter, told };
    }

    test('a message is kept for the sign-in, and read once after it on the account\'s model', async () => {
      const { adapter, told } = await comeBackWithoutPick();
      for (const [index, text] of ['who pays for this', 'and for this'].entries()) {
        adapter.sendInput(gonePickKey, text);
        await waitUntil(() => told.length > index || fake.inbox.some((item) => item.resume), 'the message to be dealt with');
      }
      await sleep(settleMs);
      assert.deepEqual([told, fake.inbox.filter((item) => item.resume)], [[heldOutLine, heldOutLine], []]);
      fake.signIns.addLogin(getDataHome('work'), 'openai');
      adapter.sendInput(gonePickKey, 'after the sign-in');
      await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
      assert.deepEqual(fake.inbox.map((item) => item.text), ['who pays for this', 'and for this', 'after the sign-in']);
      const { model } = fake.sessions.find((session) => session.id === adapter.getOpenCodeSessionId(gonePickKey)) ?? {};
      assert.deepEqual([model?.providerID, model?.id, told.length], ['openai', 'gpt-5.4', 2]);
    });

    test('nor is the conversation compacted once a message has put it on that model', async () => {
      const { adapter, told } = await comeBackWithoutPick();
      adapter.sendInput(gonePickKey, 'who pays for this');
      await waitUntil(() => told.length > 0 || fake.inbox.some((item) => item.resume), 'the message to be dealt with');
      void adapter.compactContext(gonePickKey).then((result) => told.push(result));
      await waitUntil(() => told.length > 1 || getCompactCalls().length > 0, 'the compaction to be dealt with');
      assert.deepEqual([told, getCompactCalls()], [[heldOutLine, { ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' }], []]);
    });

    test('a `/model` pick of the signed-out provider made between the check and the turn is asked about too', async () => {
      const { adapter, told } = await comeBackWithoutPick();
      const release = fake.holdCalls(/^GET \/api\/model$/);
      const from = fake.requests.length;
      adapter.sendInput(gonePickKey, 'who pays for this');
      await waitUntil(() => fake.requests.slice(from).some((request) => request.path === '/api/model'), 'the model to be looked up');
      const session = adapter['sessions'].get(keyToString(gonePickKey));
      assert.ok(session);
      session.model = { providerID: 'openai', id: 'gpt-5.4' };
      session.isModelOpen = false;
      release();
      await waitUntil(() => told.length > 0 || fake.inbox.some((item) => item.resume), 'the message to be dealt with');
      assert.deepEqual([told, fake.inbox.filter((item) => item.resume)], [[heldOutLine], []]);
    });
  });

  describe('a conversation in place of one on OpenCode 1 whose model nobody knows, `local` standing for a key that lies around', () => {
    const stray = { providerID: 'local', id: 'qwen' };
    let isModelUnknown = true;
    /** In the store of the default login, and at the server that answers for it here. */
    const signIn = () => { for (const dataHome of ['', getDataHome()]) fake.signIns.addLogin(dataHome, 'openai'); };

    beforeEach(() => {
      isModelUnknown = true;
      registerFormerOpenCodeModelReader(() => null, () => isModelUnknown);
      fake.setDefaultModel(stray);
    });
    afterEach(() => {
      registerFormerOpenCodeModelReader(() => null);
      fake.setDefaultModel(undefined);
      fake.setConfigModel(null);
      for (const dataHome of ['', getDataHome()]) fake.signIns.removeLogins(dataHome, 'fakeai');
      clearModelPref(unpickedKey);
    });

    async function startMoved(signInFirst = ['openai'], modelListRetryMs = 20): Promise<{ adapter: OpenCodeV2Adapter; told: unknown[]; getServerModel: () => string | undefined }> {
      makeSignInFolder();
      const { adapter, told } = createWatchedAdapter({ signInFirst, modelListRetryMs });
      await adapter.startSession(unpickedKey, folder);
      const sessionId = adapter.getOpenCodeSessionId(unpickedKey);
      return { adapter, told, getServerModel: () => fake.sessions.find((session) => session.id === sessionId)?.model?.providerID };
    }

    test('waits for the login the person had, also after a restart of the bot, and then runs on it', async () => {
      const { adapter: former, getServerModel } = await startMoved();
      // Told by the first prompt, the handover is gone before its turn is looked at.
      isModelUnknown = false;
      const sessionId = former.getOpenCodeSessionId(unpickedKey);
      assert.ok(sessionId);
      await former.stopSessionAndWait(unpickedKey);
      const { adapter, told } = createWatchedAdapter({ signInFirst: ['openai'] });
      await adapter.resumeSession(unpickedKey, folder, sessionId);
      adapter.sendInput(unpickedKey, 'who pays for this');
      await waitUntil(() => told.length > 0 || fake.inbox.some((item) => item.resume), 'the message to be dealt with');
      assert.deepEqual([told, fake.inbox.filter((item) => item.resume)], [[heldOutLine], []]);
      signIn();
      adapter.sendInput(unpickedKey, 'after the sign-in');
      await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
      assert.deepEqual([getServerModel(), fake.inbox.map((item) => item.text)], ['openai', ['who pays for this', 'after the sign-in']]);
    });

    test('runs what the person\'s own config names once they are signed in', async () => {
      signIn();
      fake.setConfigModel(stray);
      const { adapter, told, getServerModel } = await startMoved();
      adapter.sendInput(unpickedKey, 'as in the config');
      await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
      assert.deepEqual([getServerModel(), told], ['local', []]);
    });

    /** No model is one the topic may run on: the person picks one, and nothing was sent. */
    const pickLine = { kind: 'auth', modelPickNeeded: { goneModel: null }, isNothingSent: true };
    const listStarted = () => fake.inbox.filter((item) => item.resume);

    /** Once the topic is told something, or a turn is asked for. */
    async function assertHeld(told: unknown[], line: unknown): Promise<void> {
      await waitUntil(() => told.length > 0 || listStarted().length > 0, 'the message to be dealt with');
      assert.deepEqual([told, listStarted()], [[line], []]);
    }

    test('the logins are back but offer no model: it waits for a pick and then runs on that, with the message kept', async () => {
      for (const dataHome of ['', getDataHome()]) fake.signIns.addLogin(dataHome, 'fakeai');
      const { adapter, told, getServerModel } = await startMoved(['fakeai']);
      adapter.sendInput(unpickedKey, 'kept');
      await assertHeld(told, pickLine);
      assert.equal(await adapter.setModel(unpickedKey, 'local/qwen'), null);
      adapter.sendInput(unpickedKey, 'after the pick');
      await waitUntil(() => listStarted().length > 0, 'the turn to be asked for');
      assert.deepEqual([getServerModel(), fake.inbox.map((item) => item.text), told.length], ['local', ['kept', 'after the pick'], 1]);
    });

    test('the server lists the models of a login a moment after the sign-in: the message goes on by itself, no pick is asked for', async () => {
      signIn();
      fake.setModels(models.filter(({ providerID }) => providerID !== 'openai'));
      try {
        const { adapter, told, getServerModel } = await startMoved(['openai'], 3 * settleMs);
        const before = fake.requests.length;
        adapter.sendInput(unpickedKey, 'right after the sign-in');
        await waitUntil(() => fake.requests.slice(before).some((request) => request.path === '/api/model'), 'the model to be looked up');
        await sleep(settleMs);
        assert.deepEqual([told, listStarted()], [[], []], 'the first look found none');
        fake.setModels(models);
        await waitUntil(() => told.length > 0 || listStarted().length > 0, 'the message to be dealt with');
        assert.deepEqual([getServerModel(), told, listStarted().map((item) => item.text)], ['openai', [], ['right after the sign-in']]);
      } finally {
        fake.setModels(models);
      }
    });

    test('whether a login is there cannot be told: the message waits, and it is asked again', async () => {
      const { databasePath } = getOpenCodeV2Store(getTestDataDir());
      fs.mkdirSync(path.dirname(databasePath), { recursive: true });
      fs.writeFileSync(databasePath, 'not a database');
      const { adapter, told } = await startMoved();
      const stopFailing = fake.failCalls(/^GET \/api\/credential$/, 'unreachable');
      try {
        adapter.sendInput(unpickedKey, 'nobody can tell');
        await sleep(settleMs);
        assert.deepEqual([told, listStarted()], [[], []]);
        stopFailing();
        await assertHeld(told, heldOutLine);
      } finally {
        stopFailing();
        fs.rmSync(databasePath, { force: true });
      }
    });

    test('that nobody knows the model cannot be saved: no conversation starts, and none is left at the server', async () => {
      const directory = path.join(getTestDataDir(), 'opencode2', 'unknown-former-models');
      const sessionCount = fake.sessions.length;
      fs.mkdirSync(directory, { recursive: true });
      fs.chmodSync(directory, 0o500);
      try {
        await assert.rejects(startMoved(), /could not be saved/);
      } finally {
        fs.chmodSync(directory, 0o700);
      }
      assert.equal(fake.sessions.length, sessionCount);
    });

    test('what was saved of it is damaged: the topic waits all the same', async () => {
      const { adapter, told } = await startMoved();
      isModelUnknown = false;
      const directory = path.join(getTestDataDir(), 'opencode2');
      const saved = fs.readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter((name) => name.includes('unknown-former-models') && name.endsWith('.json'));
      assert.ok(saved.length > 0);
      for (const name of saved) fs.writeFileSync(path.join(directory, name), '{');
      adapter.sendInput(unpickedKey, 'who pays for this');
      await assertHeld(told, heldOutLine);
    });

    test('the bot stops before the server took the model: it is still not known after the restart', async () => {
      signIn();
      const { adapter: former } = await startMoved();
      isModelUnknown = false;
      const sessionId = former.getOpenCodeSessionId(unpickedKey);
      assert.ok(sessionId);
      const stopFailing = fake.failCalls(/^POST \/api\/session\/[^/]+\/model$/, 'unreachable');
      const before = fake.requests.length;
      try {
        former.sendInput(unpickedKey, 'the model does not get through');
        await waitUntil(() => fake.requests.slice(before).some((request) => request.path.endsWith('/model')), 'the model to be sent');
        await former.stopSessionAndWait(unpickedKey);
      } finally {
        stopFailing();
      }
      for (const dataHome of ['', getDataHome()]) fake.signIns.removeLogins(dataHome, 'openai');
      const { adapter, told } = createWatchedAdapter({ signInFirst: ['openai'] });
      await adapter.resumeSession(unpickedKey, folder, sessionId);
      adapter.sendInput(unpickedKey, 'who pays for this');
      await assertHeld(told, heldOutLine);
    });

    test('nobody had a login: a key that lies around does not pay unasked, what the config names does', async () => {
      const { adapter, told, getServerModel } = await startMoved([]);
      adapter.sendInput(unpickedKey, 'kept');
      await assertHeld(told, pickLine);
      fake.setConfigModel(stray);
      adapter.sendInput(unpickedKey, 'as in the config');
      await waitUntil(() => listStarted().length > 0, 'the turn to be asked for');
      assert.deepEqual([getServerModel(), told.length], ['local', 1]);
    });

    test('every login it waits for is named, until the last one is back', async () => {
      const { adapter, told, getServerModel } = await startMoved(['openai', 'fakeai']);
      assert.equal(adapter.listAwaitedFormerLogins(unpickedKey), null, 'not looked at yet');
      adapter.sendInput(unpickedKey, 'first');
      await assertHeld(told, heldOutLine);
      assert.deepEqual(adapter.listAwaitedFormerLogins(unpickedKey), ['openai', 'fakeai']);
      signIn();
      adapter.sendInput(unpickedKey, 'second');
      await waitUntil(() => told.length > 1, 'the topic to be told again');
      assert.deepEqual([told[1], adapter.listAwaitedFormerLogins(unpickedKey)], [{ ...heldOutLine, signedOutProvider: 'fakeai' }, ['fakeai']]);
      for (const dataHome of ['', getDataHome()]) fake.signIns.addLogin(dataHome, 'fakeai');
      adapter.sendInput(unpickedKey, 'third');
      await waitUntil(() => listStarted().length > 0, 'the turn to be asked for');
      assert.deepEqual([getServerModel(), adapter.listAwaitedFormerLogins(unpickedKey)], ['openai', null]);
    });

    test('a login that OpenCode 2 has no sign-in for is not waited for', async () => {
      signIn();
      const { adapter, told, getServerModel } = await startMoved(['gone-ai', 'openai']);
      adapter.sendInput(unpickedKey, 'on the other login');
      await waitUntil(() => told.length > 0 || listStarted().length > 0, 'the message to be dealt with');
      assert.deepEqual([getServerModel(), told], ['openai', []]);
    });

    test('only such a login was there: a pick is asked for, not a sign-in', async () => {
      const { adapter, told } = await startMoved(['gone-ai']);
      adapter.sendInput(unpickedKey, 'kept');
      await assertHeld(told, pickLine);
    });

    test('a conversation on a known model of such a login asks for another model too', async () => {
      isModelUnknown = false;
      makeSignInFolder();
      const { adapter, told } = createWatchedAdapter({ signInFirst: ['local'] });
      assert.equal(await adapter.setModel(unpickedKey, 'local/qwen'), null);
      await adapter.startSession(unpickedKey, folder);
      adapter.sendInput(unpickedKey, 'kept');
      await assertHeld(told, { ...pickLine, modelPickNeeded: { goneModel: 'local/qwen' } });
    });

    test('a topic that had no conversation there runs what the server chooses, as ever', async () => {
      isModelUnknown = false;
      const { adapter, told, getServerModel } = await startMoved();
      adapter.sendInput(unpickedKey, 'a new topic');
      await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
      assert.deepEqual([getServerModel(), told], ['local', []]);
    });
  });

  describe('what is picked while a topic waits for a sign-in is what runs after it', () => {
    const mini = { providerID: 'openai', id: 'gpt-5.4-mini' };
    const environmentCall = /^PUT \/api\/session\/[^/]+\/environment$/;
    const withEfforts = [{ providerID: 'openai', id: 'gpt-5.4', variants: ['low', 'high'] }, { ...mini, variants: ['low', 'medium'] }];

    beforeEach(() => {
      // Saved for the topic: one a test before picked would already be what runs.
      clearEffortPref(key);
      fake.setModels(withEfforts);
    });
    afterEach(() => fake.setModels(models));

    /** A named account signs out and in again: in its store, and at the server that answers for it here. */
    const signIn = () => { for (const dataHome of ['', getDataHome('work')]) fake.signIns.addLogin(dataHome, 'openai'); };
    const signOut = () => { for (const dataHome of ['', getDataHome('work')]) fake.signIns.removeLogins(dataHome, 'openai'); };

    /** A conversation that waits for the sign-in, `held` messages kept back, and another model picked there meanwhile. */
    async function waitForSignIn(held: readonly string[]) {
      signIn();
      const { adapter, told } = createWatchedAdapter(namedProfile);
      assert.equal(await adapter.setModel(key, 'openai/gpt-5.4'), null);
      await adapter.startSession(key, folder);
      signOut();
      for (const [index, text] of held.entries()) {
        adapter.sendInput(key, text);
        await waitUntil(() => told.length > index, `«${text}» to be held`);
      }
      assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
      signIn();
      const sessionId = adapter.getOpenCodeSessionId(key);
      return { adapter, getServerModel: () => fake.sessions.find((session) => session.id === sessionId)?.model };
    }

    for (const { what, held, goOn, read } of [
      { what: 'the held message', held: ['held back'], goOn: (adapter: OpenCodeV2Adapter) => adapter.sendHeldInputs(key), read: [['held back', true]] },
      { what: 'the «continue» after a refused turn', held: [], goOn: (adapter: OpenCodeV2Adapter) => adapter.sendInput(key, 'continue'), read: [['continue', true]] },
    ]) {
      test(`${what} runs on the model and the effort picked meanwhile`, async () => {
        const { adapter, getServerModel } = await waitForSignIn(held);
        assert.deepEqual(await adapter.setEffort(key, 'low'), { status: 'applied' });
        goOn(adapter);
        await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
        assert.deepEqual(getServerModel(), { ...mini, variant: 'low' });
        assert.deepEqual(listInboxTexts(), read);
      });
    }

    test('an effort picked while the held message is being made ready is what it runs on, sent once', async () => {
      const { adapter, getServerModel } = await waitForSignIn(['held back']);
      const from = fake.requests.length;
      const release = fake.holdCalls(environmentCall);
      try {
        adapter.sendHeldInputs(key);
        await waitUntil(() => fake.requests.slice(from).some((request) => environmentCall.test(`${request.method} ${request.path}`)), 'the message to be made ready');
        assert.deepEqual(await adapter.setEffort(key, 'low'), { status: 'applied' });
      } finally {
        release();
      }
      await waitUntil(() => fake.inbox.some((item) => item.resume), 'the turn to be asked for');
      await sleep(settleMs);
      assert.deepEqual(getServerModel(), { ...mini, variant: 'low' });
      assert.deepEqual(listInboxTexts(), [['held back', true]]);
    });
  });

  test('a way\'s questions are answered with the default, else the first choice; a required one with neither makes the way unusable', () => {
    assert.deepEqual(getOpenCodeV2SignInAnswer(), {});
    assert.deepEqual(getOpenCodeV2SignInAnswer([
      { key: 'deploymentType', required: true, options: [{ value: 'github.com' }, { value: 'enterprise' }] },
      { key: 'enterpriseUrl', required: true, when: [{ key: 'deploymentType', op: 'eq', value: 'enterprise' }] },
      { key: 'region', default: 'eu', options: [{ value: 'us' }] },
    ]), { deploymentType: 'github.com', region: 'eu' });
    assert.equal(getOpenCodeV2SignInAnswer([{ key: 'instanceUrl', required: true }]), null);
  });

  /** A client of a server that lists the provider's ways as each of `reads` in turn, the last one from then on. */
  function createWaysClient(reads: Array<Array<Record<string, unknown>>>, posts: string[] = []): OpenCodeV2Client {
    let read = 0;
    const answer: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (init?.method === 'POST') posts.push(pathname);
      // A plugin listed: the folder is loaded, and the client waits for no more.
      const data = pathname.startsWith('/api/integration/') ? { id: 'fakeai', methods: reads[Math.min(read++, reads.length - 1)] } : pathname === '/api/plugin' ? [{}] : [];
      return new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } });
    };
    return new OpenCodeV2Client({ baseUrl: 'http://127.0.0.1:1', password, fetch: answer });
  }

  test('a folder just loaded is asked again until it lists ways; only those the bot can carry through are offered', async () => {
    const listed = [
      { type: 'key' },
      { type: 'env', names: ['FAKE_KEY'] },
      { type: 'oauth', id: 'browser', label: 'Browser' },
      { type: 'oauth', id: 'instance', form: [{ key: 'url', required: true }] },
    ];
    assert.deepEqual(await listOpenCodeV2SignInWays(createWaysClient([[], [], listed]), folder, 'fakeai'), [
      { type: 'api', label: 'Manually enter API Key', hasPrompts: false },
      { type: 'oauth', id: 'browser', label: 'Browser', hasPrompts: false },
    ]);
    assert.deepEqual(await listOpenCodeV2SignInWays(createWaysClient([[]]), folder, 'fakeai', 300), [], 'none after its time: no way');
  });

  test('a provider that takes no key is sent none', async () => {
    const posts: string[] = [];
    assert.equal(await saveOpenCodeV2ApiKey(createWaysClient([[{ type: 'oauth', id: 'browser' }]], posts), folder, 'fakeai', 'sk-made-up', 'Work'), false);
    assert.deepEqual(posts, []);
  });

  test('an attempt its server does not know any more has failed; one it does not answer about is left open', async () => {
    makeSignInFolder();
    const attempt = await createAdapter().startProviderSignIn('openai', 'chatgpt-headless');
    const endFailures = fake.failCalls(/^GET .*\/connect\/oauth\//, 500);
    await assert.rejects(attempt.readState());
    endFailures();
    assert.deepEqual(await attempt.readState(), { status: 'pending' });
    fake.signIns.dropAttempts();
    assert.equal((await attempt.readState()).status, 'failed');
  });

  test('a Claude Code that lists no models is given up on, and one OpenCode does not know is not asked for', async () => {
    const waits = { wayMs: 300, modelsMs: 300 };
    const silent = await startFakeOpenCodeV2Server({ password, isSigningIn: true, models: [{ providerID: 'local', id: 'qwen' }] });
    try {
      assert.equal(await connectOpenCodeV2ClaudeAgent(new OpenCodeV2Client({ baseUrl: silent.url, password }), undefined, 'Agent', waits), '');
    } finally {
      await silent.close();
    }
    const posts: string[] = [];
    assert.equal(await connectOpenCodeV2ClaudeAgent(createWaysClient([[]], posts), folder, 'Agent', waits), '');
    assert.deepEqual(posts, []);
  });

  test('after a disconnect a model still listed means a key from elsewhere, except where only the store\'s login counts', async () => {
    makeSignInFolder();
    // `local` needs no login, so it stays listed.
    assert.deepEqual(await createAdapter().disconnectProvider(key, 'local'), { kind: 'stillActiveViaEnv' });
    assert.deepEqual(await createAdapter({ signInFirst: ['local'] }).disconnectProvider(key, 'local'), { kind: 'removed' });
  });

  describe('signing out stops what runs on the provider', () => {
    /** A conversation at the server, running, with no topic awake. */
    function addRunning(id: string, model: string, parentID?: string): string {
      const [providerID, modelId] = model.split('/');
      fake.sessions.push({ id, directory: folder, created: Date.now(), model: { providerID, id: modelId }, ...(parentID ? { parentID } : {}) });
      fake.activeSessionIds.add(id);
      return id;
    }

    /** The interrupts and the deletions of a login since `from`, in the order the server got them. */
    const listSteps = (from: number) => fake.requests.slice(from).flatMap(({ method, path: called }) => {
      const interrupted = /^\/api\/session\/([^/]+)\/interrupt$/.exec(called)?.[1];
      if (method === 'POST' && interrupted) return [interrupted];
      return method === 'DELETE' && called.startsWith('/api/credential/') ? ['login'] : [];
    });

    async function startSignedInConversation(options: OpenCodeV2AdapterOptions = {}): Promise<{ adapter: OpenCodeV2Adapter; told: unknown[]; sessionId: string }> {
      makeSignInFolder();
      fake.signIns.addLogin('', 'openai');
      const { adapter, told } = createWatchedAdapter(options);
      assert.equal(await adapter.setModel(key, 'openai/gpt-5.4'), null);
      await adapter.startSession(key, folder);
      const sessionId = adapter.getOpenCodeSessionId(key);
      assert.ok(sessionId);
      return { adapter, told, sessionId };
    }

    test('the sub-agents first, then the turn, then the login goes; the topic is told', async () => {
      const { adapter, told, sessionId } = await startSignedInConversation();
      fake.activeSessionIds.add(sessionId);
      const child = addRunning('ses_child_out', 'openai/gpt-5.4', sessionId);
      const grandchild = addRunning('ses_grandchild_out', 'openai/gpt-5.4', child);
      const from = fake.requests.length;
      assert.deepEqual(await adapter.disconnectProvider(key, 'openai'), { kind: 'removed' });
      const steps = listSteps(from);
      assert.deepEqual([...new Set(steps)], [grandchild, child, sessionId, 'login']);
      assert.deepEqual([...fake.activeSessionIds], []);
      assert.deepEqual(told, [{ kind: 'auth', signedOutProvider: 'openai' }]);
    });

    test('one that no topic has awake is stopped too, one on another provider goes on', async () => {
      const { adapter, told } = await startSignedInConversation();
      const asleep = addRunning('ses_asleep_out', 'openai/gpt-5.4');
      const other = addRunning('ses_other_out', 'local/qwen');
      const from = fake.requests.length;
      assert.deepEqual(await adapter.disconnectProvider(key, 'openai'), { kind: 'removed' });
      assert.deepEqual([...new Set(listSteps(from))], [asleep, 'login']);
      assert.deepEqual([...fake.activeSessionIds], [other]);
      assert.deepEqual(told, [], 'nothing of the topic was stopped');
    });

    test('a background command goes too, also of a conversation that does nothing else; one on another provider runs on', async () => {
      const { adapter, sessionId } = await startSignedInConversation();
      const asleep = addRunning('ses_asleep_job', 'openai/gpt-5.4');
      const other = addRunning('ses_other_job', 'local/qwen');
      fake.activeSessionIds.clear();
      for (const owner of [sessionId, asleep, other]) fake.jobs.push({ id: `job_${owner}`, sessionID: owner, kind: 'shell', status: 'running', command: 'yarn test' });
      const from = fake.requests.length;
      assert.deepEqual(await adapter.disconnectProvider(key, 'openai'), { kind: 'removed' });
      const calls = fake.requests.slice(from).map(({ method, path: called }) => `${method} ${called}`);
      const isLoginGone = calls.findIndex((call) => call.startsWith('DELETE /api/credential/'));
      for (const owner of [sessionId, asleep]) {
        const cancelledAt = calls.indexOf(`POST /api/experimental/job/job_${owner}/cancel`);
        assert.ok(cancelledAt >= 0 && cancelledAt < isLoginGone, `${owner}: ended ahead of the login`);
      }
      assert.deepEqual(fake.jobs.splice(0).map((job) => job.sessionID), [other]);
      assert.deepEqual([...fake.activeSessionIds], [], 'the turns their reports started are over');
    });

    test('a sub-agent on another provider goes with the conversation its report would start again', async () => {
      const { adapter, sessionId } = await startSignedInConversation();
      const child = addRunning('ses_child_elsewhere', 'local/qwen', sessionId);
      const from = fake.requests.length;
      await adapter.disconnectProvider(key, 'openai');
      assert.equal(listSteps(from)[0], child);
      assert.deepEqual([...fake.activeSessionIds], []);
    });

    test('a message sent meanwhile starts no turn: it is kept, and the topic is told once the login is gone', async () => {
      const { adapter, told, sessionId } = await startSignedInConversation();
      fake.activeSessionIds.add(sessionId);
      const release = fake.holdCalls(/^POST \/api\/session\/[^/]+\/interrupt$/);
      const signedOut = adapter.disconnectProvider(key, 'openai');
      await waitUntil(() => fake.requests.some((request) => request.path === `/api/session/${sessionId}/interrupt`), 'the turn to be stopped').catch((error: unknown) => {
        release();
        throw error;
      });
      adapter.sendInput(key, 'sent during the sign-out');
      await sleep(settleMs);
      const sentMeanwhile = [...fake.inbox];
      release();
      assert.deepEqual(sentMeanwhile, [], 'nothing goes to the server while the login is there');
      assert.deepEqual(await signedOut, { kind: 'removed' });
      await waitUntil(() => told.length > 0, 'the sign-in to be told');
      await sleep(settleMs);
      assert.deepEqual(fake.inbox.filter((item) => item.resume), []);
      // The stopped turn was refused; the message held since carried nothing to the server.
      const lines = [{ kind: 'auth', signedOutProvider: 'openai' }, heldOutLine].map((line) => JSON.stringify(line));
      assert.ok(told.every((error) => lines.includes(JSON.stringify(error))), JSON.stringify(told));
    });

    test('a provider with no login in the store loses no work: nothing changes for it', async () => {
      const { adapter } = await startSignedInConversation();
      const local = addRunning('ses_local_out', 'local/qwen');
      const from = fake.requests.length;
      assert.deepEqual(await adapter.disconnectProvider(key, 'local'), { kind: 'stillActiveViaEnv' });
      assert.deepEqual(listSteps(from), []);
      assert.deepEqual([...fake.activeSessionIds], [local]);
    });

    test('where a key from elsewhere goes on paying, the stopped work is taken up again', async () => {
      const { adapter, told, sessionId } = await startSignedInConversation();
      fake.signIns.addLogin('', 'local');
      assert.equal(await adapter.setModel(key, 'local/qwen'), null);
      const session = fake.sessions.find((entry) => entry.id === sessionId);
      if (session) session.model = { providerID: 'local', id: 'qwen' };
      fake.activeSessionIds.add(sessionId);
      assert.deepEqual(await adapter.disconnectProvider(key, 'local'), { kind: 'stillActiveViaEnv' });
      assert.deepEqual(told, [{ kind: 'transient' }]);
    });

    test('work that cannot be stopped keeps the login: the person is told that the sign-out failed', async () => {
      const { adapter, sessionId } = await startSignedInConversation();
      fake.activeSessionIds.add(sessionId);
      const from = fake.requests.length;
      const endFailures = fake.failCalls(/^POST \/api\/session\/[^/]+\/interrupt$/, 403);
      const result = await adapter.disconnectProvider(key, 'openai');
      endFailures();
      assert.equal(result.kind, 'failed');
      assert.ok(!listSteps(from).includes('login'));
    });

    test('the login cannot be deleted after the work was stopped: the topic takes its work up again', async () => {
      const { adapter, told, sessionId } = await startSignedInConversation();
      fake.activeSessionIds.add(sessionId);
      const endFailures = fake.failCalls(/^DELETE \/api\/credential\//, 403);
      const { kind } = await adapter.disconnectProvider(key, 'openai');
      endFailures();
      assert.deepEqual([kind, [...fake.activeSessionIds], told], ['failed', [], [{ kind: 'transient' }]]);
    });

    test('one of two conversations cannot be stopped: the topic of the other takes its work up again, the running one hears nothing', async () => {
      const { adapter, told, sessionId } = await startSignedInConversation();
      const heard: string[] = [];
      adapter.on('apiError', (topic: { thread: string }) => heard.push(topic.thread));
      assert.equal(await adapter.setModel(gonePickKey, 'openai/gpt-5.4'), null);
      await adapter.startSession(gonePickKey, folder);
      const stuck = adapter.getOpenCodeSessionId(gonePickKey);
      assert.ok(stuck);
      // First: its refusal comes while the other one is still being stopped.
      fake.activeSessionIds.add(stuck).add(sessionId);
      const child = addRunning('ses_child_stopping', 'openai/gpt-5.4', sessionId);
      const endFailures = fake.failCalls(new RegExp(`^POST /api/session/${stuck}/interrupt$`), 403);
      const { kind } = await adapter.disconnectProvider(key, 'openai');
      endFailures();
      assert.deepEqual([kind, [...fake.activeSessionIds], told, heard], ['failed', [stuck], [{ kind: 'transient' }], [key.thread]]);
      assert.ok(!fake.activeSessionIds.has(child));
    });

    test('the login is gone and what came up meanwhile cannot be stopped: the stopped topic is asked to sign in', async () => {
      const { adapter, told, sessionId } = await startSignedInConversation();
      fake.activeSessionIds.add(sessionId);
      const release = fake.holdCalls(/^DELETE \/api\/credential\//);
      const from = fake.requests.length;
      const signedOut = adapter.disconnectProvider(key, 'openai');
      await waitUntil(() => listSteps(from).includes('login'), 'the login to be deleted').catch((error: unknown) => {
        release();
        throw error;
      });
      addRunning('ses_late_out', 'openai/gpt-5.4');
      const endFailures = fake.failCalls(/^POST \/api\/session\/ses_late_out\/interrupt$/, 403);
      release();
      const { kind } = await signedOut;
      endFailures();
      assert.deepEqual([kind, told], ['failed', [{ kind: 'auth', signedOutProvider: 'openai' }]]);
    });

    test('a named account signed out already: what still runs on its provider is stopped by another try', async () => {
      fs.mkdirSync(path.join(getOpenCodeV2Store(getTestDataDir(), 'work').config, 'opencode'), { recursive: true });
      const { adapter } = createWatchedAdapter(namedProfile);
      const left = addRunning('ses_left_running', 'openai/gpt-5.4');
      const from = fake.requests.length;
      assert.deepEqual(await adapter.disconnectProvider(key, 'openai'), { kind: 'removed' });
      assert.deepEqual([[...new Set(listSteps(from))], [...fake.activeSessionIds]], [[left], []]);
    });

    test('a topic whose own provider still pays is not told to sign in to its sub-agent\'s: it goes on', async () => {
      makeSignInFolder();
      fake.signIns.addLogin('', 'openai');
      const { adapter, told } = createWatchedAdapter();
      const root = addRunning('ses_root_local', 'local/qwen');
      await adapter.resumeSession(unpickedKey, folder, root);
      addRunning('ses_child_openai', 'openai/gpt-5.4', root);
      assert.deepEqual(await adapter.disconnectProvider(key, 'openai'), { kind: 'removed' });
      assert.deepEqual([[...fake.activeSessionIds], told], [[], [{ kind: 'transient' }]]);
    });

    test('a topic whose call takes long does not hold up the others: the sign-out fails, the login stays, and all go on', async () => {
      const { adapter } = await startSignedInConversation({ signOutWaitMs: settleMs });
      await adapter.startSession(unpickedKey, folder);
      const release = fake.holdPrompts();
      const from = fake.requests.length;
      adapter.sendInput(unpickedKey, 'a slow one');
      await waitUntil(() => fake.requests.slice(from).some((request) => request.path.endsWith('/prompt')), 'the slow call');
      const startedAt = Date.now();
      const result = await Promise.race([adapter.disconnectProvider(key, 'openai'), sleep(settleMs * 6).then(() => 'still waiting')]);
      release();
      assert.ok(typeof result === 'object', String(result));
      assert.deepEqual([result.kind, listSteps(from)], ['failed', []]);
      assert.ok(Date.now() - startedAt >= settleMs);
      adapter.sendInput(key, 'after it');
      await waitUntil(() => fake.inbox.filter((item) => item.resume).length === 2, 'both messages to run');
    });

    test('a conversation that starts again and again is given up on after a while', async () => {
      const restless = addRunning('ses_restless', 'openai/gpt-5.4');
      const restarting = setInterval(() => fake.activeSessionIds.add(restless), 5);
      try {
        const client = new OpenCodeV2Client({ baseUrl: fake.url, password });
        await assert.rejects(stopOpenCodeV2Conversations(client, () => true, { waitMs: settleMs }), (error: unknown) => {
          assert.match(String(error), /ses_restless/, 'the log names it');
          assert.equal(runWithLocale('ru', () => getOpenCodeV2FailureReason(error)), 'не удалось остановить то, что ещё работает');
          return true;
        });
      } finally {
        clearInterval(restarting);
      }
    });

    test('an ended command whose report never comes holds nobody up for ever', async () => {
      const silent = addRunning('ses_silent', 'openai/gpt-5.4');
      fake.jobs.push({ id: 'job_unreported', sessionID: silent, kind: 'shell', status: 'completed' });
      const client = new OpenCodeV2Client({ baseUrl: fake.url, password });
      const startedAt = Date.now();
      await stopOpenCodeV2Conversations(client, () => true, { waitMs: settleMs });
      assert.ok(Date.now() - startedAt >= settleMs, 'its report is waited for');
      assert.deepEqual([...fake.activeSessionIds], [], 'the turn is stopped');
      fake.jobs.length = 0;
    });

    test('removing the account stops its work as well', async () => {
      const { adapter } = await startSignedInConversation();
      const asleep = addRunning('ses_removed_out', 'openai/gpt-5.4');
      const from = fake.requests.length;
      // The store on disk says whether a server is needed at all.
      fs.mkdirSync(path.dirname(getOpenCodeV2Store(getTestDataDir()).databasePath), { recursive: true });
      fs.writeFileSync(getOpenCodeV2Store(getTestDataDir()).databasePath, '');
      await adapter.deleteProviderLogins('openai');
      assert.deepEqual([...new Set(listSteps(from))], [asleep, 'login']);
    });
  });

  test('a key the server refuses is not repeated in the reason', async () => {
    const adapter = createAdapter();
    makeSignInFolder();
    isKeyRefused = true;
    const secret = 'sk-made-up-key-of-the-test';
    const result = await adapter.connectProvider(key, 'openai', secret);
    assert.deepEqual(result, { kind: 'failed', reason: 'OpenCode POST /api/integration/openai/connect/key → 500 UnknownError: refused: …' });
  });
});
