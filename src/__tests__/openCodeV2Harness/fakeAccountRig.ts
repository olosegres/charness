/**
 * @description A conversation on the provider of `fakeAccountPlugin/`, on the real pinned binary as an external server: the token
 * endpoint that renews its sign-in, which a test takes down, makes refuse or makes short-lived, the scripted model, and the bot's
 * OpenCode 2 adapter with what it put out and which errors it reported.
 */

import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import type { OutboundHints } from '../../platform/outbound';
import type { SessionKey } from '../../sessionKey';
import type { AgentApiErrorClass } from '../../types';
import { startScriptedModel } from './scriptedModel';
import { startOpenCodeV2Server } from './server';

export const fakeAccountAccessLifetimeMs = 60 * 60_000;
const turnTimeoutMs = 180_000;
const waitStepMs = 50;
/** Longer than every batch window of the rendering. */
const quietMs = 1_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startFakeAccountRig(binaryPath: string, key: SessionKey) {
  /** How the token endpoint answers a renewal; a test changes it at any time. */
  const renewal = { isDown: false, isRefused: false, lifetimeMs: fakeAccountAccessLifetimeMs };
  let renewals = 0;
  let accessToken = '';
  const tokenServer = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const isRenewal = request.url === '/refresh';
      if (isRenewal) renewals += 1;
      const failure = isRenewal && renewal.isRefused ? 400 : isRenewal && renewal.isDown ? 503 : null;
      if (failure === null) accessToken = `access-${renewals}`;
      response.writeHead(failure ?? 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(failure !== null ? { error: failure === 400 ? 'invalid_grant' : 'unavailable' } : { access: accessToken, refresh: `refresh-${renewals}`, expires: Date.now() + renewal.lifetimeMs }));
    });
  });
  await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
  const model = await startScriptedModel();
  const server = await startOpenCodeV2Server({
    binaryPath,
    model,
    plugins: [path.join(__dirname, 'fakeAccountPlugin')],
    environment: { FAKE_TOKEN_URL: `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}` },
    config: {
      model: 'fakeai/fake-model',
      providers: { fakeai: { name: 'Fake AI', package: '@ai-sdk/openai', settings: { baseURL: model.baseUrl }, models: { 'fake-model': { name: 'Fake', limit: { context: 200_000, output: 32_000 } } } } },
    },
  });
  const adapter = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { OPENCODE_PASSWORD: server.password } });
  const outputs: Array<{ text: string; meta: OutboundHints }> = [];
  const failures: AgentApiErrorClass[] = [];
  adapter.on('output', (_of: SessionKey, text: string, meta: OutboundHints) => outputs.push({ text, meta }));
  adapter.on('apiError', (_of: SessionKey, error: AgentApiErrorClass) => failures.push(error));

  return {
    server,
    model,
    adapter,
    outputs,
    failures,
    renewal,
    /** The access token the endpoint gave last. */
    getAccessToken: () => accessToken,
    /** Sign in with a token that has run out: the next call to the model renews it. */
    async plantExpiredSignIn(label: string): Promise<void> {
      const planted = await server.request('POST', '/api/credential', { integrationID: 'fakeai', label, value: { type: 'oauth', methodID: 'fake-oauth', access: 'access-planted', refresh: 'refresh-planted', expires: 1, metadata: { account: 'one' } } });
      assert.equal(planted.status, 200, planted.text);
    },
    async waitForTurnEnd(expected: () => boolean, label: string): Promise<void> {
      const deadline = Date.now() + turnTimeoutMs;
      while (!expected() || adapter.checkIsBusy(key)) {
        if (Date.now() > deadline) assert.fail(`did not happen: ${label}; outputs ${JSON.stringify(outputs.map((output) => output.text))}\n${server.log().slice(-2000)}`);
        await sleep(waitStepMs);
      }
      await sleep(quietMs);
    },
    async stop(): Promise<void> {
      await adapter.stopSessionAndWait(key);
      adapter['server'].close();
      await server.stop();
      await model.close();
      tokenServer.close();
    },
  };
}
