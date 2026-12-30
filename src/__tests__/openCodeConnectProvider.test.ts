/**
 * Test case: N/A — Charness has no Jira tracker
 *
 * @description OpenCode provider API-key connection through `/connect`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OpenCodeAdapter,
  buildProviderApiAuthPayload,
  buildProviderAuthPath,
  resetOpenCodeProviderCaches,
} from '../adapters/openCodeAdapter';
import type { SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { openCodePeekLimitMs } from '../utils/openCodeProviderCatalog';
import { useStubbedOpenCodeServer, type JsonValue, type OpenCodeApiRequest } from './openCodeServerStub';

const openCodeServer = useStubbedOpenCodeServer();

function createConnectAdapter(providerAuth: JsonValue, providers: JsonValue = { all: [] }): {
  adapter: OpenCodeAdapter;
  calls: OpenCodeApiRequest[];
} {
  const adapter = new OpenCodeAdapter();
  const calls: OpenCodeApiRequest[] = [];

  adapter['ensureProviderAuthServerReady'] = async () => {};
  openCodeServer.answerApiWith((request) => {
    calls.push(request);
    if (request.method === 'GET' && request.urlPath === '/provider/auth') return providerAuth;
    if (request.method === 'GET' && request.urlPath === '/provider') return providers;
    if (request.method === 'PUT') return undefined;
    throw new Error(`unexpected call ${request.method} ${request.urlPath}`);
  });

  return { adapter, calls };
}

describe('OpenCode provider connect helpers', () => {
  it('builds the API-key auth route and body without leaking the key into the URL', () => {
    assert.equal(buildProviderAuthPath('openai'), '/auth/openai');
    assert.equal(buildProviderAuthPath('github-copilot'), '/auth/github-copilot');
    assert.deepEqual(buildProviderApiAuthPayload('sk-test-secret'), {
      type: 'api',
      key: 'sk-test-secret',
    });
  });
});

describe('OpenCodeAdapter.connectProvider', () => {
  const key: SessionKey = makeTelegramKey(-100, 4242);

  it('checks provider auth support then PUTs the API-key auth payload', async () => {
    const { adapter, calls } = createConnectAdapter({
      openai: [{ type: 'api', label: 'Manually enter API Key' }],
    });

    const result = await adapter.connectProvider(key, 'openai', ' sk-test-secret ');

    assert.deepEqual(result, { kind: 'connected' });
    assert.deepEqual(calls, [
      { method: 'GET', urlPath: '/provider/auth', body: undefined },
      {
        method: 'PUT',
        urlPath: '/auth/openai',
        body: { type: 'api', key: 'sk-test-secret' },
      },
    ]);
  });

  it('does not PUT when the provider requires extra auth prompts', async () => {
    const { adapter, calls } = createConnectAdapter({ gitlab: [{ type: 'api', prompts: [{ key: 'instanceUrl' }] }] });

    const result = await adapter.connectProvider(key, 'gitlab', 'glpat-test-secret');

    assert.deepEqual(result, { kind: 'unsupportedProvider' });
    assert.deepEqual(calls, [{ method: 'GET', urlPath: '/provider/auth', body: undefined }]);
  });

  it('connects an ordinary API-key provider from the full OpenCode catalog', async () => {
    const { adapter, calls } = createConnectAdapter(
      { openai: [{ type: 'api', label: 'Manually enter API Key' }] },
      { all: [{ id: 'openrouter' }] },
    );

    const result = await adapter.connectProvider(key, 'openrouter', 'sk-or-test-secret');

    assert.deepEqual(result, { kind: 'connected' });
    assert.deepEqual(calls, [
      { method: 'GET', urlPath: '/provider/auth', body: undefined },
      { method: 'GET', urlPath: '/provider', body: undefined },
      {
        method: 'PUT',
        urlPath: '/auth/openrouter',
        body: { type: 'api', key: 'sk-or-test-secret' },
      },
    ]);
  });

  it('does not store a key for an unknown provider', async () => {
    const { adapter, calls } = createConnectAdapter({}, { all: [{ id: 'openrouter' }] });

    const result = await adapter.connectProvider(key, 'not-a-provider', 'sk-test-secret');

    assert.deepEqual(result, { kind: 'unsupportedProvider' });
    assert.deepEqual(calls, [
      { method: 'GET', urlPath: '/provider/auth', body: undefined },
      { method: 'GET', urlPath: '/provider', body: undefined },
    ]);
  });

  it('rejects an unsafe provider id before any OpenCode request', async () => {
    const { adapter, calls } = createConnectAdapter({ openai: [{ type: 'api' }] });

    const result = await adapter.connectProvider(key, '../openai', 'sk-test-secret');

    assert.deepEqual(result, { kind: 'invalidProvider' });
    assert.equal(calls.length, 0);
  });
});

describe('OpenCodeAdapter.getProviderCatalog', () => {
  const key: SessionKey = makeTelegramKey(-100, 4242);

  it('reads `/provider` once while the cache is fresh, and again after a connect changed the sign-ins', async () => {
    resetOpenCodeProviderCaches();
    const { adapter, calls } = createConnectAdapter(
      { openai: [{ type: 'api', label: 'Manually enter API Key' }] },
      { all: [{ id: 'openrouter', name: 'OpenRouter', source: 'env', env: ['OPENROUTER_API_KEY'], models: {} }], connected: ['openrouter'] },
    );
    const expected = { providers: [{ id: 'openrouter', name: 'OpenRouter', source: 'env', env: ['OPENROUTER_API_KEY'] }], connected: ['openrouter'] };

    assert.deepEqual(await adapter.getProviderCatalog(), expected);
    assert.deepEqual(await adapter.getProviderCatalog(), expected);
    assert.equal(calls.filter((call) => call.urlPath === '/provider').length, 1);

    assert.deepEqual(await adapter.connectProvider(key, 'openai', 'sk-test-secret'), { kind: 'connected' });
    await adapter.getProviderCatalog();
    assert.equal(calls.filter((call) => call.urlPath === '/provider').length, 2);
  });

  it('the peek never starts a server: the cached catalog, else a read only while the server runs, else null', async () => {
    resetOpenCodeProviderCaches();
    const { adapter, calls } = createConnectAdapter({}, { all: [{ id: 'openrouter', name: 'OpenRouter' }], connected: ['openrouter'] });
    let isRunning = false;
    adapter['ensureProviderAuthServerReady'] = async () => { throw new Error('a peek must never bring the server up'); };
    adapter['serverRestartOps'] = { ...adapter['serverRestartOps'], checkIsServerRunning: async () => isRunning };
    assert.equal(await adapter.peekProviderCatalog(), null);
    assert.equal(calls.length, 0);
    isRunning = true;
    assert.deepEqual((await adapter.peekProviderCatalog())?.connected, ['openrouter']);
    isRunning = false;
    assert.deepEqual((await adapter.peekProviderCatalog())?.connected, ['openrouter'], 'the cache answers while it is fresh');
    assert.equal(calls.length, 1);
  });

  it('the peek gives a running server that does not answer up, and its late answer still fills the cache', async (context) => {
    resetOpenCodeProviderCaches();
    const { adapter } = createConnectAdapter({}, { all: [{ id: 'openrouter', name: 'OpenRouter' }], connected: ['openrouter'] });
    adapter['serverRestartOps'] = { ...adapter['serverRestartOps'], checkIsServerRunning: async () => true };
    const request = adapter['apiRequest'].bind(adapter);
    let answer = (): void => {};
    const silence = new Promise<void>((resolve) => { answer = resolve; });
    adapter['apiRequest'] = async (...values) => { await silence; return request(...values); };
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const peek = assert.rejects(adapter.peekProviderCatalog(), /no answer within/);
    context.mock.timers.tick(openCodePeekLimitMs);
    await peek;
    answer();
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.deepEqual((await adapter.peekProviderCatalog())?.connected, ['openrouter']);
  });

  it('a named login\'s adapter keeps its own catalog and reads it again from a new server generation (a sign-in restarts it)', async () => {
    resetOpenCodeProviderCaches();
    const calls: OpenCodeApiRequest[] = [];
    openCodeServer.answerApiWith((request) => {
      calls.push(request);
      if (request.method === 'GET' && request.urlPath === '/provider') return { all: [{ id: 'openrouter', name: 'OpenRouter' }], connected: ['openrouter'] };
      throw new Error(`unexpected call ${request.method} ${request.urlPath}`);
    });
    const named = new OpenCodeAdapter({ id: 'team', provider: 'openrouter', label: 'Team', dataHome: '/nonexistent/team' });
    named['ensureProviderAuthServerReady'] = async () => {};
    named['getServerUrl'] = () => 'http://127.0.0.1:1';

    await named.getProviderCatalog();
    await named.getProviderCatalog();
    assert.equal(calls.length, 1);
    named['dropServerGenerationState']();
    await named.getProviderCatalog();
    assert.equal(calls.length, 2);
  });
});
