/**
 * @description The sign-in of a provider on the REAL pinned binary, as the bot's OpenCode 2 backend
 * (`openCodeV2/openCodeV2Adapter.ts`) reports it. The provider is the one of `fakeAccountPlugin/`, whose access tokens a
 * loopback endpoint renews. A renewal that fails for an outage is a provider hiccup, not a lost sign-in: the topic gets the
 * error line, the bot retries, and the next "continue" goes through on the same sign-in.
 *
 * And the sign-in calls of a named account on the bot's own server: the ways, a pasted code refused and accepted, a cancelled
 * attempt, an API key, every login deleted, and a signed-out account whose message, and whose compaction, leave for no model
 * (also with the topic's pick of another provider gone) although a key for its provider lies in the bot's environment and in the project.
 * The same for the first message on the default login, whose model the server would choose.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import type { OutboundHints } from '../../platform/outbound';
import type { SessionKey } from '../../sessionKey';
import type { AgentApiErrorClass } from '../../types';
import { createOpenCodeV2Server } from '../../openCodeV2/openCodeV2Server';
import { defaultOpenCodeV2StoreName, getOpenCodeV2Store } from '../../openCodeV2/storePaths';
import { clearModelPref, saveModelPref } from '../../utils/openCodePrefs';
import { createOpenCodeProfile, type OpenCodeProfile } from '../../utils/openCodeProfiles';
import { readOpenCodeLogins } from '../../utils/openCodeStoreCredentials';
import { getTestDataDir } from '../testOwnedDirectory';
import { resolveOpenCodeV2Binary } from './binary';
import { activateOpenCodeV2, installBotServerBinary } from './botServerBinary';
import { getInputTexts, startScriptedModel, type ScriptedModelOptions, type ScriptedModelServer } from './scriptedModel';
import { killUntilGone, listProcessesWithEnvironmentEntry, startOpenCodeV2Server, writeConfig, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const waitStepMs = 50;
/** Longer than every batch window of the rendering. */
const quietMs = 1_000;
/** How long the command runs during which a person signs out. */
const commandMs = 3_000;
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

describe('a named account\'s sign-in on the bot\'s own OpenCode 2 server, on the real binary', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  const accountKey: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '8' };
  let root: string;
  let project: string;
  let model: ScriptedModelServer;
  let tokenServer: http.Server;
  let isExchangeRefused = false;
  let profile: OpenCodeProfile;
  let outside: OpenCodeProfile;
  const adapters: OpenCodeV2Adapter[] = [];
  const failures: AgentApiErrorClass[] = [];
  /** What a test answers ahead of the scripted queue. */
  let respond: ScriptedModelOptions['respond'];
  let adapter: OpenCodeV2Adapter;
  let environment: NodeJS.ProcessEnv;

  function createAccountAdapter(account: OpenCodeProfile): OpenCodeV2Adapter {
    const created = new OpenCodeV2Adapter({ profile: account, env: environment, createServer: (options) => createOpenCodeV2Server({ ...options, env: environment }) });
    created.on('apiError', (_of: SessionKey, error: AgentApiErrorClass) => failures.push(error));
    adapters.push(created);
    return created;
  }

  /** The adapter of the default login, where the person has the bot sign in to `openai` before it is used. */
  function createDefaultAdapter(): OpenCodeV2Adapter {
    const created = new OpenCodeV2Adapter({ env: environment, signInFirst: ['openai'], createServer: (options) => createOpenCodeV2Server({ ...options, env: environment }) });
    created.on('apiError', (_of: SessionKey, error: AgentApiErrorClass) => failures.push(error));
    adapters.push(created);
    return created;
  }

  async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    while (!(await check())) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}`);
      await sleep(waitStepMs);
    }
  }

  const getActiveLogin = () => readOpenCodeLogins(profile.dataHome).credentials?.fakeai;

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-signin-')));
    project = path.join(root, 'project');
    const home = path.join(root, 'home');
    fs.mkdirSync(project);
    const dataDirectory = getTestDataDir();
    activateOpenCodeV2(dataDirectory);
    profile = createOpenCodeProfile(dataDirectory, 'work', 'Work', 'fakeai');
    outside = createOpenCodeProfile(dataDirectory, 'outside', 'Outside', 'openai');
    installBotServerBinary(dataDirectory, binary.binaryPath);
    tokenServer = http.createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        const isRefused = request.url === '/exchange' && isExchangeRefused;
        response.writeHead(isRefused ? 400 : 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(isRefused ? { error: 'invalid_grant' } : { access: 'fixture-access', refresh: 'fixture-refresh', expires: Date.now() + accessLifetimeMs }));
      });
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
    model = await startScriptedModel({ respond: (request) => respond?.(request) });
    // A key for the signed-out account's provider wherever a person may keep one, each pointing at the scripted model.
    const openai = { package: '@ai-sdk/openai', settings: { apiKey: 'sk-made-up-key-of-a-config', baseURL: model.baseUrl } };
    fs.writeFileSync(path.join(project, 'opencode.json'), JSON.stringify({ providers: { openai } }));
    writeConfig(path.join(home, '.config'), model.baseUrl, {
      plugins: [path.join(__dirname, 'fakeAccountPlugin')],
      config: { model: null, providers: { openai, fakeai: { name: 'Fake AI', package: '@ai-sdk/openai', settings: { baseURL: model.baseUrl }, models: { 'fake-model': { name: 'Fake', limit: { context: 200_000, output: 32_000 } } } } } },
    });
    environment = { PATH: process.env.PATH, HOME: home, OPENAI_API_KEY: 'sk-made-up-key-of-the-environment', FAKE_TOKEN_URL: `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}` };
    adapter = createAccountAdapter(profile);
  });

  after(async () => {
    for (const created of adapters) {
      await created.stopSessionAndWait(accountKey);
      await created.stopProfileServer();
    }
    for (const storeName of ['work', 'outside', defaultOpenCodeV2StoreName]) {
      await killUntilGone(() => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(getTestDataDir(), storeName).data}`), 5_000);
    }
    await model?.close();
    tokenServer?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('a store nobody used lists the ways; a refused code fails the attempt with a reason, a cancelled one is gone', async () => {
    const ways = await adapter.fetchProviderAuthMethods('fakeai');
    assert.deepEqual(ways.filter((way) => way.type === 'oauth').map((way) => [way.id, way.label]), [['fake-oauth', 'Fake sign-in']]);

    const refused = await adapter.startProviderSignIn('fakeai', 'fake-oauth');
    assert.deepEqual([refused.url, refused.isCodePasted, refused.deviceCode], ['http://127.0.0.1/authorize', true, null]);
    assert.ok(refused.expiresAt > Date.now());
    assert.deepEqual(await refused.readState(), { status: 'pending' });
    isExchangeRefused = true;
    await assert.rejects(refused.submitCode('wrong-code'));
    const state = await refused.readState();
    assert.equal(state.status, 'failed');
    assert.ok(state.status === 'failed' && state.reason, 'the server says why');
    isExchangeRefused = false;

    const cancelled = await adapter.startProviderSignIn('fakeai', 'fake-oauth');
    await cancelled.cancel();
    const gone = await cancelled.readState().then((after) => after.status, () => 'gone');
    assert.notEqual(gone, 'pending');
    assert.equal(getActiveLogin(), undefined);
  });

  test('a signed-out account sends nothing although a key for its provider is in the environment, the person\'s config and the project\'s', async () => {
    const onOutside = createAccountAdapter(outside);
    await onOutside.startSession(accountKey, project);
    failures.length = 0;
    onOutside.sendInput(accountKey, 'count the files');
    await waitFor(() => failures.length > 0, 'the sign-in is asked for');
    await sleep(quietMs);
    assert.deepEqual(failures, [{ kind: 'auth', signedOutProvider: 'openai' }]);
    assert.equal(model.requests.filter((request) => request.kind === 'primary').length, 0);
  });

  test('a pasted code signs the account in, and its next message runs with no restart', async () => {
    const attempt = await adapter.startProviderSignIn('fakeai', 'fake-oauth');
    await attempt.submitCode('good-code');
    await waitFor(async () => (await attempt.readState()).status === 'complete', 'the attempt completes');
    assert.equal(getActiveLogin()?.kind, 'subscription');

    await adapter.startSession(accountKey, project);
    model.enqueue({ kind: 'text', text: 'Counted.' });
    let answered = '';
    adapter.on('output', (_of: SessionKey, text: string) => {
      answered += text;
    });
    adapter.sendInput(accountKey, 'count the files');
    await waitFor(() => answered.includes('Counted.') && !adapter.checkIsBusy(accountKey), 'the answer');
    const call = model.requests.filter((request) => request.kind === 'primary').at(-1);
    assert.equal(call?.headers.authorization, 'Bearer fixture-access');
  });

  test('an API key becomes the login in use; /disconnect deletes every one', async () => {
    // `fakeai` offers no key; `openai` does.
    const onOutside = createAccountAdapter(outside);
    const getLogin = () => readOpenCodeLogins(outside.dataHome).credentials?.openai;
    assert.deepEqual(await adapter.connectProvider(accountKey, 'fakeai', 'sk-made-up-key-of-the-test'), { kind: 'unsupportedProvider' });
    for (const apiKey of ['sk-made-up-first-key', 'sk-made-up-second-key']) {
      assert.deepEqual(await onOutside.connectProvider(accountKey, 'openai', apiKey), { kind: 'connected' });
      assert.equal(getLogin()?.kind, 'apiKey');
    }
    const connection = await onOutside['server'].ensure();
    const countLogins = async () => (await connection.client.request<Array<{ integrationID: string }>>('GET', '/api/credential')).filter((login) => login.integrationID === 'openai').length;
    assert.ok(await countLogins() >= 1);
    assert.deepEqual(await onOutside.disconnectProvider(accountKey, 'openai'), { kind: 'removed' }, 'although a key of the environment is around');
    assert.equal(getLogin(), undefined);
    assert.equal(await countLogins(), 0);
  });

  test('a topic with nothing picked runs its account\'s own model, though another topic of the account ran another provider last', async () => {
    const onOutside = createAccountAdapter(outside);
    const otherKey: SessionKey = { ...accountKey, thread: '9' };
    const askedOfAccount = () => model.requests.filter((request) => request.kind === 'primary' && request.headers.authorization === 'Bearer sk-made-up-key-of-the-account');
    assert.deepEqual(await onOutside.connectProvider(accountKey, 'openai', 'sk-made-up-key-of-the-account'), { kind: 'connected' });
    const checkIsAsked = (text: string) => model.requests.some((request) => request.kind === 'primary' && JSON.stringify(request.body.input ?? '').includes(text));
    // The server's default is the model of the store's last conversation.
    const runOther = async (picked: string, text: string) => {
      assert.equal(await onOutside.setModel(otherKey, picked), null);
      onOutside.sendInput(otherKey, text);
      await waitFor(() => checkIsAsked(text) && !onOutside.checkIsBusy(otherKey), 'the other topic\'s answer');
    };
    try {
      await onOutside.startSession(otherKey, project);
      model.enqueue({ kind: 'text', text: 'of the account' });
      await runOther('openai/gpt-6.2-sol', 'on the account');
      await onOutside.startSession(accountKey, project);
      model.enqueue({ kind: 'text', text: 'of the other provider' });
      await runOther('scripted/scripted-model', 'on another provider');
      const askedBefore = askedOfAccount().length;
      const unscriptedBefore = model.unscripted.length;
      model.enqueue({ kind: 'text', text: 'of the account' });
      onOutside.sendInput(accountKey, 'with nothing picked');
      await waitFor(() => checkIsAsked('with nothing picked') && !onOutside.checkIsBusy(accountKey), 'the answer');
      const call = model.requests.filter((request) => request.kind === 'primary').at(-1);
      assert.equal(call?.headers.authorization, 'Bearer sk-made-up-key-of-the-account');
      assert.deepEqual([call?.body.model, onOutside.getCurrentModel(accountKey)], ['gpt-6.2-sol', 'openai/gpt-6.2-sol']);
      assert.ok(askedOfAccount().length > askedBefore);
      assert.equal(model.unscripted.length, unscriptedBefore, 'the turn was answered');
    } finally {
      await onOutside.stopSessionAndWait(otherKey);
      await onOutside.stopSessionAndWait(accountKey);
    }
  });

  test('a signed-out account sends nothing on the project\'s key when the topic\'s pick of another provider is gone, nor is it compacted', async () => {
    const onOutside = createAccountAdapter(outside);
    const askedSince = (from: number) => model.requests.slice(from).map((request) => [request.kind, request.headers.authorization]);
    // Not in the config of the provider, which is there: a model picked before it was taken out.
    saveModelPref(accountKey, 'scripted/gone-model');
    try {
      // A test before this one may have left its login.
      await onOutside.disconnectProvider(accountKey, 'openai');
      await onOutside.startSession(accountKey, project);
      failures.length = 0;
      const from = model.requests.length;
      onOutside.sendInput(accountKey, 'who pays for this');
      await waitFor(() => failures.length > 0 || model.requests.length > from, 'the message to be dealt with');
      const compaction = await onOutside.compactContext(accountKey);
      await sleep(quietMs);
      assert.deepEqual(askedSince(from), []);
      assert.deepEqual([failures, compaction], [[{ kind: 'auth', signedOutProvider: 'openai' }], { ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' }]);
      assert.deepEqual(await onOutside.connectProvider(accountKey, 'openai', 'sk-made-up-key-of-the-account'), { kind: 'connected' });
      respond = ({ kind }) => (kind === 'primary' ? { kind: 'text', text: 'answered' } : undefined);
      onOutside.sendInput(accountKey, 'after the sign-in');
      await waitFor(() => model.requests.slice(from).some((request) => JSON.stringify(request.body.input ?? '').includes('after the sign-in')) && !onOutside.checkIsBusy(accountKey), 'the answer');
      assert.deepEqual([...new Set(askedSince(from).map(([, authorization]) => authorization))], ['Bearer sk-made-up-key-of-the-account']);
      assert.ok(JSON.stringify(model.requests.filter((request) => request.kind === 'primary').at(-1)?.body.input).includes('who pays for this'), 'the kept message is read too');
    } finally {
      respond = undefined;
      clearModelPref(accountKey);
      await onOutside.stopSessionAndWait(accountKey);
      await onOutside.disconnectProvider(accountKey, 'openai');
    }
  });

  for (const { chooser, config, expectedModel } of [
    { chooser: 'the config\'s default', config: { model: 'openai/gpt-6.2-sol' }, expectedModel: 'gpt-6.2-sol' },
    { chooser: 'the agent\'s own', config: { model: 'scripted/scripted-model', agents: { build: { model: 'openai/gpt-6.2-sol' } } }, expectedModel: 'gpt-6.2-sol' },
  ]) {
    test(`the default login, its provider to be signed in first: the very first message of a topic with nothing picked is not paid by the project's key (${chooser})`, async () => {
      const folder = fs.mkdtempSync(path.join(root, 'default-login-'));
      const projectConfig = JSON.parse(fs.readFileSync(path.join(project, 'opencode.json'), 'utf8'));
      fs.writeFileSync(path.join(folder, 'opencode.json'), JSON.stringify({ ...projectConfig, ...config }));
      const onDefault = createDefaultAdapter();
      const from = model.requests.length;
      const listPaid = () => model.requests.slice(from).filter((request) => request.kind === 'primary').map((request) => [request.headers.authorization, request.body.model]);
      respond = ({ kind }) => (kind === 'primary' ? { kind: 'text', text: 'answered' } : undefined);
      try {
        await onDefault.startSession(accountKey, folder);
        failures.length = 0;
        onDefault.sendInput(accountKey, 'the very first message');
        await waitFor(() => failures.length > 0 || listPaid().length > 0, 'the message to be dealt with');
        await sleep(quietMs);
        assert.deepEqual(model.requests.slice(from).map((request) => [request.kind, request.headers.authorization]), [], 'nothing is asked');
        assert.deepEqual(failures, [{ kind: 'auth', signedOutProvider: 'openai' }]);

        assert.deepEqual(await onDefault.connectProvider(accountKey, 'openai', 'sk-made-up-key-of-the-account'), { kind: 'connected' });
        onDefault.sendInput(accountKey, 'after the sign-in');
        await waitFor(() => listPaid().length > 0 && !onDefault.checkIsBusy(accountKey), 'the answer');
        assert.deepEqual(listPaid(), [['Bearer sk-made-up-key-of-the-account', expectedModel]]);
        const input = JSON.stringify(model.requests.filter((request) => request.kind === 'primary').at(-1)?.body.input);
        for (const text of ['the very first message', 'after the sign-in']) assert.ok(input.includes(text), text);
      } finally {
        respond = undefined;
        await onDefault.stopSessionAndWait(accountKey);
        await onDefault.disconnectProvider(accountKey, 'openai');
      }
    });
  }

  test('the default login, its provider to be signed in first: a topic whose model is another provider\'s runs with no sign-in', async () => {
    const folder = fs.mkdtempSync(path.join(root, 'default-login-'));
    fs.writeFileSync(path.join(folder, 'opencode.json'), JSON.stringify({ model: 'scripted/scripted-model' }));
    const onDefault = createDefaultAdapter();
    const from = model.requests.length;
    respond = ({ kind }) => (kind === 'primary' ? { kind: 'text', text: 'answered' } : undefined);
    try {
      await onDefault.startSession(accountKey, folder);
      failures.length = 0;
      onDefault.sendInput(accountKey, 'no sign-in needed');
      await waitFor(() => failures.length > 0 || (model.requests.slice(from).some((request) => request.kind === 'primary') && !onDefault.checkIsBusy(accountKey)), 'the message to be dealt with');
      assert.deepEqual([failures, model.requests.slice(from).filter((request) => request.kind === 'primary').map((request) => request.body.model)], [[], ['scripted-model']]);
    } finally {
      respond = undefined;
      await onDefault.stopSessionAndWait(accountKey);
    }
  });

  for (const { worker, isDelegated } of [{ worker: 'a command', isDelegated: false }, { worker: 'a sub-agent', isDelegated: true }]) {
    test(`/disconnect during ${worker} ends the turn: nothing more goes to a model, on the project's key either`, async () => {
      const onOutside = createAccountAdapter(outside);
      const task = `TASK-OF-${isDelegated ? 'THE-CHILD' : 'THE-TOPIC'}`;
      assert.deepEqual(await onOutside.connectProvider(accountKey, 'openai', 'sk-made-up-key-of-the-account'), { kind: 'connected' });
      respond = ({ kind, body }) => {
        if (kind !== 'primary') return undefined;
        const input = JSON.stringify(body.input ?? '');
        if (input.includes('function_call_output') || !body.model) return { kind: 'text', text: 'went on' };
        if (input.includes(task)) return { kind: 'toolCall', name: 'shell', input: { command: `sleep ${commandMs / 1_000}`, description: 'work a while' } };
        return { kind: 'toolCall', name: 'subagent', input: { agent: 'general', description: 'a long job', prompt: task } };
      };
      try {
        await onOutside.startSession(accountKey, project);
        const from = model.requests.length;
        onOutside.sendInput(accountKey, isDelegated ? 'delegate it' : task);
        await waitFor(() => model.requests.slice(from).some((request) => request.body.model && JSON.stringify(request.body.input ?? '').includes(task) && request.closedAt !== undefined), 'the command to be asked for');
        await sleep(quietMs / 2);
        failures.length = 0;
        assert.deepEqual(await onOutside.disconnectProvider(accountKey, 'openai'), { kind: 'removed' });
        const askedBefore = model.requests.length;
        assert.deepEqual(failures, [{ kind: 'auth', signedOutProvider: 'openai' }]);
        await sleep(commandMs + quietMs);
        assert.deepEqual(model.requests.slice(askedBefore).map((request) => [request.kind, request.headers.authorization]), []);
        const { client } = await onOutside['server'].ensure();
        assert.deepEqual(await client.getActiveSessions(), {});
      } finally {
        respond = undefined;
        await onOutside.stopSessionAndWait(accountKey);
      }
    });
  }

  test('/disconnect ends a background command of a conversation at rest: its report starts no turn on the project\'s key', async () => {
    const onOutside = createAccountAdapter(outside);
    assert.deepEqual(await onOutside.connectProvider(accountKey, 'openai', 'sk-made-up-key-of-the-account'), { kind: 'connected' });
    const endFile = path.join(root, 'command-ended');
    respond = ({ kind, body }) => {
      if (kind !== 'primary') return undefined;
      if (!body.model || JSON.stringify(body.input ?? '').includes('function_call_output')) return { kind: 'text', text: 'went on' };
      return { kind: 'toolCall', name: 'shell', input: { command: `sleep ${commandMs / 1_000}; touch ${endFile}`, background: true, description: 'work a while' } };
    };
    try {
      await onOutside.startSession(accountKey, project);
      const from = model.requests.length;
      onOutside.sendInput(accountKey, 'start it');
      await waitFor(() => model.requests.slice(from).some((request) => JSON.stringify(request.body.input ?? '').includes('function_call_output') && request.closedAt !== undefined) && !onOutside.checkIsBusy(accountKey), 'the turn that started it ends');
      assert.deepEqual(await onOutside.disconnectProvider(accountKey, 'openai'), { kind: 'removed' });
      const askedBefore = model.requests.length;
      await sleep(commandMs + quietMs);
      assert.deepEqual(model.requests.slice(askedBefore).map((request) => [request.kind, request.headers.authorization]), []);
      assert.equal(fs.existsSync(endFile), false, 'it did not run to its end');
    } finally {
      respond = undefined;
      await onOutside.stopSessionAndWait(accountKey);
    }
  });

  test('a conversation of an account signed out since is not compacted on the key of the project: the model is asked nothing', async () => {
    const onOutside = createAccountAdapter(outside);
    assert.deepEqual(await onOutside.connectProvider(accountKey, 'openai', 'sk-made-up-key-of-the-account'), { kind: 'connected' });
    await onOutside.startSession(accountKey, project);
    let answered = '';
    onOutside.on('output', (_of: SessionKey, text: string) => {
      answered += text;
    });
    // The server's OpenAI provider makes a call with no body ahead of the turn's own (measured): it takes an answer too.
    model.enqueue({ kind: 'text', text: 'Counted: seven.' });
    model.enqueue({ kind: 'text', text: 'Counted: seven.' });
    onOutside.sendInput(accountKey, 'count the files');
    await waitFor(() => answered.includes('Counted: seven.') && !onOutside.checkIsBusy(accountKey), 'the answer');
    assert.equal(model.requests.filter((request) => request.kind === 'primary').at(-1)?.headers.authorization, 'Bearer sk-made-up-key-of-the-account');

    assert.deepEqual(await onOutside.disconnectProvider(accountKey, 'openai'), { kind: 'removed' });
    const askedBefore = model.requests.length;
    assert.deepEqual(await onOutside.compactContext(accountKey), { ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' });
    await sleep(quietMs);
    assert.equal(model.requests.length, askedBefore);

    assert.deepEqual(await onOutside.connectProvider(accountKey, 'openai', 'sk-made-up-key-of-the-account'), { kind: 'connected' });
    assert.deepEqual(await onOutside.compactContext(accountKey), { ok: true, preTokens: null, postTokens: null });
    assert.equal(model.requests.filter((request) => request.kind === 'compaction').at(-1)?.headers.authorization, 'Bearer sk-made-up-key-of-the-account');
  });
});
