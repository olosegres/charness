/**
 * Test case: N/A — Charness has no Jira tracker
 *
 * @description OpenCode provider disconnect through `/disconnect`.
 *
 * The interesting half is what happens AFTER the delete: `DELETE /auth/:id`
 * only clears OpenCode's own credential store, so the adapter re-reads
 * `GET /config/providers` and must report the honest outcome — a provider
 * OpenCode enables from an environment variable (`openrouter` ←
 * `OPENROUTER_API_KEY`) is still fully active and must NOT be announced as
 * disconnected.
 *
 * Mirrors `openCodeConnectProvider.test.ts`'s stubbed-server harness.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenCodeAdapter, resetOpenCodeProviderCaches } from '../adapters/openCodeAdapter';
import type { SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { useStubbedOpenCodeServer } from './openCodeServerStub';

interface ApiCall {
  method: string;
  urlPath: string;
}

const openCodeServer = useStubbedOpenCodeServer();

/**
 * @param activeProvidersAfterDelete provider ids `GET /config/providers`
 *   reports once the credentials are gone — the env-var providers.
 */
function createDisconnectAdapter(activeProvidersAfterDelete: string[]): {
  adapter: OpenCodeAdapter;
  calls: ApiCall[];
} {
  // The providers cache is module-level: a neighbouring case's response would
  // otherwise be served instead of this one's.
  resetOpenCodeProviderCaches();
  const adapter = new OpenCodeAdapter();
  const calls: ApiCall[] = [];

  adapter['ensureProviderAuthServerReady'] = async () => {};
  openCodeServer.answerApiWith(({ method, urlPath }) => {
    calls.push({ method, urlPath });
    if (method === 'DELETE') return undefined;
    if (method === 'GET' && urlPath === '/config/providers') {
      return {
        providers: activeProvidersAfterDelete.map((id) => ({ id, models: { 'some-model': {} } })),
      };
    }
    throw new Error(`unexpected call ${method} ${urlPath}`);
  });

  return { adapter, calls };
}

describe('OpenCodeAdapter.disconnectProvider', () => {
  const key: SessionKey = makeTelegramKey(-100, 4242);

  it('DELETEs the provider auth route and reports a clean disconnect', async () => {
    const { adapter, calls } = createDisconnectAdapter(['anthropic']);

    const result = await adapter.disconnectProvider(key, 'openai');

    assert.deepEqual(result, { kind: 'removed' });
    assert.deepEqual(calls, [
      { method: 'DELETE', urlPath: '/auth/openai' },
      { method: 'GET', urlPath: '/config/providers' },
    ]);
  });

  it('reports the env-var caveat when the provider survives the delete', async () => {
    // THE openrouter case — credentials removed, provider still serving models.
    const { adapter } = createDisconnectAdapter(['anthropic', 'openrouter']);

    const result = await adapter.disconnectProvider(key, 'openrouter');

    assert.deepEqual(result, { kind: 'stillActiveViaEnv' }, 'not a silent success: the command words the caveat (modelProviders.test.ts)');
  });

  it('normalizes the provider id before deleting', async () => {
    const { adapter, calls } = createDisconnectAdapter([]);

    const result = await adapter.disconnectProvider(key, '  OpenRouter  ');

    assert.deepEqual(result, { kind: 'removed' });
    assert.deepEqual(calls[0], { method: 'DELETE', urlPath: '/auth/openrouter' });
  });

  it('rejects an unsafe provider id before any OpenCode request', async () => {
    // Same path-segment guard `/connect` uses — the id lands in a URL.
    const { adapter, calls } = createDisconnectAdapter([]);

    const result = await adapter.disconnectProvider(key, '../openai');

    assert.deepEqual(result, { kind: 'invalidProvider' });
    assert.equal(calls.length, 0);
  });

  it('surfaces a server failure instead of claiming success', async () => {
    resetOpenCodeProviderCaches();
    const adapter = new OpenCodeAdapter();
    adapter['ensureProviderAuthServerReady'] = async () => {};
    adapter['apiRequest'] = async () => {
      throw new Error('OpenCode server not available');
    };

    const result = await adapter.disconnectProvider(key, 'openai');

    assert.deepEqual(result, { kind: 'failed', reason: 'OpenCode server not available' });
  });
});
