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
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2SignInAnswer, listOpenCodeV2SignInWays, saveOpenCodeV2ApiKey } from '../openCodeV2/signIn';
import { getOpenCodeV2Store, getOpenCodeV2StoreDataHome } from '../openCodeV2/storePaths';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';
import { getTestDataDir } from './testOwnedDirectory';

const password = 'pw';
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-signin-'));
const key = { platform: 'telegram', space: '-1001111111111', thread: '9' } as const;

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
      createServer: () => ({
        ensure: async () => {
          serverAsks += 1;
          if (isServerDown) throw new Error('the server does not start');
          return { baseUrl: fake.url, password, client: new OpenCodeV2Client({ baseUrl: fake.url, password, fetch: fetchFromServer }) };
        },
        replaceMislaunched: async () => {},
        stop: async () => {},
        close: () => {},
        checkIsRunning: () => false,
        setRestartRetryBudgetMs: () => {},
      }),
      ...options,
    });
  }

  const createNamedAdapter = () => createAdapter({ profile: { id: 'work', provider: 'openai', label: 'Work', dataHome: getDataHome('work') } });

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
    fake = await startFakeOpenCodeV2Server({ password, isSigningIn: true, models: [{ providerID: 'openai', id: 'gpt-5.4' }, { providerID: 'local', id: 'qwen' }] });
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
    for (const adapter of startedAdapters.splice(0)) await adapter.stopSessionAndWait(key);
    fake.inbox.length = 0;
  });

  /** A topic of the default login with a conversation on `model`, and what it is told of a sign-in. */
  async function startConversation(model: string): Promise<{ adapter: OpenCodeV2Adapter; told: unknown[] }> {
    const adapter = createAdapter();
    const told: unknown[] = [];
    startedAdapters.push(adapter);
    adapter.on('apiError', (_key, error) => told.push(error));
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
    assert.deepEqual(told, [{ kind: 'auth', signedOutProvider: 'openai' }]);
    assert.deepEqual(listInboxTexts(), []);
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

  test('after a disconnect a model still listed means a key from elsewhere, except where only the store\'s login counts', async () => {
    makeSignInFolder();
    // `local` needs no login, so it stays listed.
    assert.deepEqual(await createAdapter().disconnectProvider(key, 'local'), { kind: 'stillActiveViaEnv' });
    assert.deepEqual(await createAdapter({ signInFirst: ['local'] }).disconnectProvider(key, 'local'), { kind: 'removed' });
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
