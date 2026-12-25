/**
 * @description The sign-in of a provider on the REAL pinned binary, as the bot's OpenCode 2 backend
 * (`openCodeV2/openCodeV2Adapter.ts`) reports it. The provider is the one of `fakeAccountPlugin/`, whose access tokens a
 * loopback endpoint renews. A renewal that fails for an outage is a provider hiccup, not a lost sign-in: the topic gets the
 * error line, the bot retries, and the next "continue" goes through on the same sign-in.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import type { OutboundHints } from '../../platform/outbound';
import type { SessionKey } from '../../sessionKey';
import type { AgentApiErrorClass } from '../../types';
import { resolveOpenCodeV2Binary } from './binary';
import { getInputTexts, startScriptedModel, type ScriptedModelServer } from './scriptedModel';
import { startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const waitStepMs = 50;
/** Longer than every batch window of the rendering. */
const quietMs = 1_000;
const accessLifetimeMs = 60 * 60_000;
const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '7' };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the sign-in of an OpenCode 2 provider on the real binary', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  let adapter: OpenCodeV2Adapter;
  let tokenServer: http.Server;
  let isEndpointDown = true;
  let renewals = 0;
  let accessToken = '';
  const outputs: Array<{ text: string; meta: OutboundHints }> = [];
  const failures: AgentApiErrorClass[] = [];

  async function waitForTurnEnd(expected: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    while (!expected() || adapter.checkIsBusy(key)) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}; outputs ${JSON.stringify(outputs.map((output) => output.text))}\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
    await sleep(quietMs);
  }

  before(async () => {
    tokenServer = http.createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        const isRenewal = request.url === '/refresh';
        if (isRenewal) renewals += 1;
        const isRefused = isRenewal && isEndpointDown;
        if (!isRefused) accessToken = `access-${renewals}`;
        response.writeHead(isRefused ? 503 : 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(isRefused ? { error: 'unavailable' } : { access: accessToken, refresh: `refresh-${renewals}`, expires: Date.now() + accessLifetimeMs }));
      });
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
    model = await startScriptedModel();
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      plugins: [path.join(__dirname, 'fakeAccountPlugin')],
      environment: { FAKE_TOKEN_URL: `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}` },
      config: {
        model: 'fakeai/fake-model',
        providers: { fakeai: { name: 'Fake AI', package: '@ai-sdk/openai', settings: { baseURL: model.baseUrl }, models: { 'fake-model': { name: 'Fake', limit: { context: 200_000, output: 32_000 } } } } },
      },
    });
    // A sign-in whose access token has run out: the first call to the model renews it.
    const planted = await server.request('POST', '/api/credential', { integrationID: 'fakeai', label: 'planted', value: { type: 'oauth', methodID: 'fake-oauth', access: 'access-0', refresh: 'refresh-0', expires: 1, metadata: { account: 'one' } } });
    assert.equal(planted.status, 200, planted.text);
    adapter = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { OPENCODE_PASSWORD: server.password } });
    adapter.on('output', (_of: SessionKey, text: string, meta: OutboundHints) => outputs.push({ text, meta }));
    adapter.on('apiError', (_of: SessionKey, error: AgentApiErrorClass) => failures.push(error));
  });

  after(async () => {
    await adapter?.stopSessionAndWait(key);
    adapter?.['server'].close();
    await server?.stop();
    await model?.close();
    tokenServer?.close();
  });

  test('a renewal that fails with 503 is not a lost sign-in: the next "continue" works with no sign-in', async () => {
    await adapter.startSession(key, server.projects[0]);
    outputs.length = 0;
    adapter.sendInput(key, 'the first task');
    await waitForTurnEnd(() => failures.length > 0, 'the turn fails');
    assert.deepEqual(failures, [{ kind: 'transient' }]);
    assert.deepEqual(outputs.map((output) => [output.text.includes('503'), output.meta.isBackendNotice]), [[true, true]], 'one error line, the backend\'s own');
    assert.equal(model.requests.filter((request) => request.kind === 'primary').length, 0, 'nothing reached the model');

    isEndpointDown = false;
    outputs.length = 0;
    model.enqueue({ kind: 'text', text: 'Went on.' });
    adapter.sendInput(key, 'continue');
    await waitForTurnEnd(() => outputs.some((output) => output.text.includes('Went on.')), 'the answer');
    assert.deepEqual(failures, [{ kind: 'transient' }], 'no new failure');
    assert.equal(outputs.map((output) => output.text).join(''), 'Went on.');
    const call = model.requests.filter((request) => request.kind === 'primary').at(-1);
    assert.equal(call?.headers.authorization, `Bearer ${accessToken}`, 'the renewed token, of the same sign-in');
    assert.ok((call?.body.input ?? []).flatMap((item) => getInputTexts(item)).some((text) => text.includes('the first task')), 'the first task is still in the conversation');
  });
});
