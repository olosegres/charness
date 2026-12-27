/**
 * Which Claude account pays for an OpenCode account while it is changed (`connectClaudeAccount` of `openCodeV2/openCodeV2Adapter.ts`):
 * Claude Code is asked first, the account's file and its server change together or not at all, a change waits for the work that runs, and
 * the topic hears how it ended. The server is a stand-in that is started on whatever the file names. On the real pin:
 * `openCodeV2Harness/openCodeV2ClaudeAgentLive.test.ts`; what the topic reads: `claudeAgentPicker.test.ts`.
 *
 * Test case: N/A; Charness has no Jira tracker.
 */

// Ahead of everything of the bot's.
import './openCodeV2Harness/fakeClaude/useAsClaude';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { getOpenCodeProfileAdapter, takeOpenCodeAccountsOffClaudeAccount } from '../adapters/createAdapter';
import { getProcessIdentity } from '../installManager';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { OpenCodeV2Client } from '../openCodeV2/client';
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
import { createOpenCodeV2Server } from '../openCodeV2/openCodeV2Server';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2Store, getOpenCodeV2StoreDataHome } from '../openCodeV2/storePaths';
import type { SessionKey } from '../sessionKey';
import type { AgentApiErrorClass, ClaudeAccountChange } from '../types';
import { readLinkedClaudeAccount, readWaitingClaudeAccount, removeLinkedClaudeAccount, writeLinkedClaudeAccount } from '../utils/claudeAgentAccounts';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { pendingWorkHoldDefaultMs } from '../utils/jsonStreamPendingWork';
import { createOpenCodeProfile, removeOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Job, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';
import { setFakeClaudeAccount } from './openCodeV2Harness/fakeClaudeSetup';
import { createServerStub } from './openCodeV2ServerStub';
import { getTestDataDir } from './testOwnedDirectory';

const password = 'pw';
const settleMs = 300;
const createKey = (thread: string): SessionKey => ({ platform: 'telegram', space: '-1001111111111', thread });
const key = createKey('31');

describe('the Claude account of an OpenCode account is changed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-claude-change-'));
  const formerHome = process.env.HOME;
  const folders: Record<string, string> = {};
  let fake: FakeOpenCodeV2Server;
  let profile: OpenCodeProfile;
  let adapter: OpenCodeV2Adapter;
  /** The account's server: what it was started on, each start in its turn, and whether work runs in it. */
  const server = { account: null as string | null, starts: [] as Array<string | null>, isIdle: true, areSettingsCurrent: true, beforeStart: async () => {} };
  const adapters: OpenCodeV2Adapter[] = [];
  const told: Array<{ thread: string | null | undefined; change: ClaudeAccountChange }> = [];

  before(async () => {
    process.env.HOME = root;
    fs.mkdirSync(path.join(getTestDataDir(), 'opencode2'), { recursive: true });
    fs.writeFileSync(path.join(getTestDataDir(), 'opencode2', 'ACTIVE.json'), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version }));
    for (const name of ['first', 'second', 'third']) folders[name] = createClaudeProfileLayout({ dataDir: getTestDataDir(), name });
    fake = await startFakeOpenCodeV2Server({ password, isSigningIn: true, isEndingInterrupted: true, models: [{ providerID: claudeAgentProviderId, id: 'opus' }] });
  });

  beforeEach(() => {
    for (const folder of Object.values(folders)) setFakeClaudeAccount(folder, { state: 'ready' });
    fake.signIns.setClaudeProblem(null);
    fake.inbox.length = 0;
    profile = createOpenCodeProfile(getTestDataDir(), 'agent', 'Claude in OpenCode', claudeAgentProviderId);
    // The folder every sign-in call names, which a real server makes at its start.
    fs.mkdirSync(path.join(getOpenCodeV2Store(getTestDataDir(), 'agent').config, 'opencode'), { recursive: true });
    writeLinkedClaudeAccount(profile.dataHome, 'first');
    Object.assign(server, { account: 'first', starts: [], isIdle: true, areSettingsCurrent: true, beforeStart: async () => {} });
    told.length = 0;
    adapter = createAdapter();
  });

  afterEach(async () => {
    for (const each of adapters.splice(0)) await each.stopProfileServer();
    fs.rmSync(path.dirname(profile.dataHome), { recursive: true, force: true });
  });

  after(async () => {
    await fake.close();
    if (formerHome === undefined) delete process.env.HOME;
    else process.env.HOME = formerHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** `isServerAsked`: whether work runs is what the real server object of the bot makes of the answers of the fake one. */
  function createAdapter({ isServerAsked = false, ...options }: { signOutWaitMs?: number; isServerAsked?: boolean } = {}): OpenCodeV2Adapter {
    const connection = { baseUrl: fake.url, password, client: new OpenCodeV2Client({ baseUrl: fake.url, password }) };
    const created = new OpenCodeV2Adapter({
      ...options,
      profile,
      createServer: (serverOptions) => createServerStub({
        ensure: async () => connection,
        startOnCurrentSettings: async () => {
          const chosen = readLinkedClaudeAccount(profile.dataHome);
          if (chosen !== server.account || !server.areSettingsCurrent) {
            await server.beforeStart();
            server.starts.push(chosen);
            server.account = chosen;
          }
          return connection;
        },
        checkIsIdle: async () => {
          if (!isServerAsked) return server.isIdle;
          const asked = createOpenCodeV2Server({ ...serverOptions, externalUrl: fake.url, env: { ...process.env, OPENCODE_PASSWORD: password } });
          await asked.ensure();
          const isIdle = await asked.checkIsIdle();
          asked.close();
          return isIdle;
        },
        getClaudeAccount: () => server.account,
      }),
    });
    created.on('claudeAccountChanged', (topic: SessionKey, change: ClaudeAccountChange) => told.push({ thread: topic.thread, change }));
    adapters.push(created);
    return created;
  }

  async function waitUntil(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      assert.ok(Date.now() < deadline, `did not happen: ${label}`);
      await sleep(20);
    }
  }

  /** The Claude account the file names, the one the server is on, and the one that waits. */
  const getState = () => [readLinkedClaudeAccount(profile.dataHome), server.account, readWaitingClaudeAccount(profile.dataHome)?.claudeAccount ?? null];

  test('it is connected once its server runs on the picked one, anew each time and with one login left', async () => {
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'second'), { kind: 'connected' });
    assert.deepEqual([getState(), server.starts], [['second', 'second', null], ['second']]);
    const [first] = fake.signIns.listLogins('');
    assert.equal(first.value.type, 'external');
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'second'), { kind: 'connected' });
    const logins = fake.signIns.listLogins('');
    assert.equal(logins.length, 1);
    assert.notEqual(logins[0].id, first.id, 'OpenCode asks Claude Code who is signed in only at a new login');
    assert.deepEqual(server.starts, ['second'], 'one that is on it already is not started again');
  });

  test('the one it is on is picked again while a topic works, the settings of its server being others by now: the work is not cut off', async () => {
    Object.assign(server, { isIdle: false, areSettingsCurrent: false });
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'first'), { kind: 'connected' });
    assert.deepEqual([getState(), server.starts], [['first', 'first', null], []]);
    assert.equal(fake.signIns.listLogins('').length, 1, 'it is signed in anew all the same');
  });

  test('a picked one that is signed out, or gone, changes nothing: Claude Code is asked before anything is touched', async () => {
    setFakeClaudeAccount(folders.second, { state: 'signedOut' });
    for (const picked of ['second', 'removed-since']) {
      assert.deepEqual(await adapter.connectClaudeAccount(key, picked), { kind: 'failed', reason: null, isSignedOut: true });
      assert.deepEqual([getState(), server.starts], [['first', 'first', null], []]);
    }
  });

  test('OpenCode cannot use the picked one: file and server are back on the former, a new account on none', async () => {
    fake.signIns.setClaudeProblem('OpenCode requires Claude Code 2.1.248 or newer at /home/user/.local/bin/claude.');
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'second'), { kind: 'failed', reason: 'OpenCode requires Claude Code 2.1.248 or newer at …' });
    assert.deepEqual([getState(), server.starts], [['first', 'first', null], ['second', 'first']]);
    fake.signIns.setClaudeProblem('Claude Code is not logged in. Run `CLAUDE_CONFIG_DIR="/home/user/claude" claude auth login` in a terminal.');
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'second'), { kind: 'failed', reason: null, isSignedOut: true });

    fs.rmSync(path.join(profile.dataHome, 'claude-account'));
    server.account = null;
    assert.equal((await adapter.connectClaudeAccount(key, 'second')).kind, 'failed');
    assert.deepEqual(getState(), [null, null, null]);
  });

  test('while work runs on it the former one stays; the change is made when that ends, and the topic it was picked in is told', async () => {
    server.isIdle = false;
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'second'), { kind: 'waiting' });
    await sleep(settleMs);
    assert.deepEqual([getState(), server.starts, told], [['first', 'first', 'second'], [], []]);
    server.isIdle = true;
    await waitUntil(() => told.length > 0, 'the topic is told');
    assert.deepEqual(told, [{ thread: '31', change: { openCodeAccount: 'agent', claudeAccount: 'second', result: { kind: 'connected' } } }]);
    assert.deepEqual([getState(), server.starts], [['second', 'second', null], ['second']]);
  });

  test('a background command holds the change for some hours from its start, however much the topic is used meanwhile', async () => {
    fake.signIns.addLogin(getOpenCodeV2StoreDataHome(getTestDataDir(), profile.id), claudeAgentProviderId);
    adapter = createAdapter({ isServerAsked: true });
    await adapter.startSession(key, root);
    const sessionID = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionID);
    const minuteMs = 60_000;
    const command: FakeOpenCodeV2Job = { id: 'job_dev', sessionID, kind: 'shell', status: 'running', command: 'yarn dev', startedAt: Date.now() - pendingWorkHoldDefaultMs + minuteMs };
    fake.jobs.push(command);
    try {
      fake.emit('experimental.job.updated', { info: { ...command, time: { started: command.startedAt } } });
      await waitUntil(() => adapter.getPendingWork(key)?.backgroundTasks.length === 1, 'the bot to hear of the command');
      assert.deepEqual(await adapter.connectClaudeAccount(key, 'second'), { kind: 'waiting' });
      command.startedAt = Date.now() - pendingWorkHoldDefaultMs - minuteMs;
      assert.deepEqual(await adapter.connectClaudeAccount(key, 'second'), { kind: 'connected' });
      assert.deepEqual(getState(), ['second', 'second', null]);
    } finally {
      fake.jobs.length = 0;
      adapter.stopSession(key);
    }
  });

  test('a change that waited is made by the bot started since, and one that fails then leaves the former one and is told as well', async () => {
    server.isIdle = false;
    await adapter.connectClaudeAccount(key, 'second');
    await adapter.stopProfileServer();
    server.isIdle = true;
    setFakeClaudeAccount(folders.second, { state: 'signedOut' });
    await createAdapter().replaceMislaunchedServer();
    assert.deepEqual(told.map(({ change }) => change.result), [{ kind: 'failed', reason: null, isSignedOut: true }]);
    assert.deepEqual([getState(), server.starts], [['first', 'first', null], []]);
  });

  test('a change that waits gives way to a newer pick, to the pick of the one it is on, and to a sign-out', async () => {
    server.isIdle = false;
    await adapter.connectClaudeAccount(key, 'second');
    await adapter.connectClaudeAccount(createKey('32'), 'third');
    assert.deepEqual(getState(), ['first', 'first', 'third']);
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'first'), { kind: 'connected' }, 'nothing has to be started again');
    assert.deepEqual(getState(), ['first', 'first', null]);
    await adapter.connectClaudeAccount(key, 'second');
    await adapter.disconnectProvider(key, claudeAgentProviderId);
    assert.deepEqual(getState(), ['first', 'first', null]);
    server.isIdle = true;
    await sleep(settleMs);
    assert.deepEqual([server.starts, told], [[], []]);
  });

  test('a change that waits outlives a newer pick that fails, and is made as it was told', async () => {
    server.isIdle = false;
    await adapter.connectClaudeAccount(key, 'second');
    setFakeClaudeAccount(folders.third, { state: 'signedOut' });
    assert.deepEqual(await adapter.connectClaudeAccount(createKey('32'), 'third'), { kind: 'failed', reason: null, isSignedOut: true });
    assert.deepEqual(getState(), ['first', 'first', 'second']);
    server.isIdle = true;
    await waitUntil(() => told.length > 0, 'the topic is told');
    assert.deepEqual(told, [{ thread: '31', change: { openCodeAccount: 'agent', claudeAccount: 'second', result: { kind: 'connected' } } }]);
    assert.deepEqual(getState(), ['second', 'second', null]);
  });

  test('the Claude account a change waits for is removed: the topic it was picked in is told, and the work goes on where it is', async () => {
    server.isIdle = false;
    await adapter.connectClaudeAccount(key, 'second');
    await adapter.leaveClaudeAccount('second');
    assert.deepEqual(told, [{ thread: '31', change: { openCodeAccount: 'agent', claudeAccount: 'second', result: { kind: 'failed', reason: null, isRemoved: true } } }]);
    assert.deepEqual([getState(), server.starts], [['first', 'first', null], []]);
  });

  test('a message sent while it changes, in a conversation begun meanwhile too, reaches the server on the new one only', async () => {
    fake.signIns.addLogin(getOpenCodeV2StoreDataHome(getTestDataDir(), profile.id), claudeAgentProviderId);
    await adapter.startSession(key, root);
    const later = createKey('33');
    let postedBefore = -1;
    server.beforeStart = async () => {
      adapter.sendInput(key, 'to the one that was awake');
      await adapter.startSession(later, root);
      adapter.sendInput(later, 'to the one begun meanwhile');
      await sleep(settleMs);
      postedBefore = fake.inbox.length;
    };
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'second'), { kind: 'connected' });
    assert.equal(postedBefore, 0);
    await waitUntil(() => fake.inbox.length === 2, 'both are sent');
    for (const topic of [key, later]) adapter.stopSession(topic);
  });

  test('the Claude account it is on is removed: the work stops and the topic hears so, and the server is on none, not on whoever gets that id next', async () => {
    fake.signIns.addLogin(getOpenCodeV2StoreDataHome(getTestDataDir(), profile.id), claudeAgentProviderId);
    const apiErrors: AgentApiErrorClass[] = [];
    adapter.on('apiError', (_topic: SessionKey, error: AgentApiErrorClass) => apiErrors.push(error));
    await adapter.startSession(key, root);
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    fake.activeSessionIds.add(sessionId);
    server.isIdle = false;
    await adapter.leaveClaudeAccount('second');
    assert.deepEqual([getState(), server.starts, apiErrors], [['first', 'first', null], [], []], 'another one is no matter of this account');
    await adapter.leaveClaudeAccount('first');
    assert.deepEqual([getState(), server.starts, [...fake.activeSessionIds]], [[null, null, null], [null], []]);
    assert.deepEqual(apiErrors, [{ kind: 'auth', signedOutProvider: claudeAgentProviderId }]);
    adapter.stopSession(key);
  });

  test('the Claude account it is on is removed while a call of a topic hangs: the work stops all the same', async () => {
    fake.signIns.addLogin(getOpenCodeV2StoreDataHome(getTestDataDir(), profile.id), claudeAgentProviderId);
    adapter = createAdapter({ signOutWaitMs: 200 });
    const apiErrors: AgentApiErrorClass[] = [];
    adapter.on('apiError', (_topic: SessionKey, error: AgentApiErrorClass) => apiErrors.push(error));
    await adapter.startSession(key, root);
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    fake.activeSessionIds.add(sessionId);
    server.isIdle = false;
    const letPromptsThrough = fake.holdPrompts();
    adapter.sendInput(key, 'the one that hangs');
    await sleep(settleMs);
    try {
      await adapter.leaveClaudeAccount('first');
      assert.deepEqual([getState(), server.starts, [...fake.activeSessionIds]], [[null, null, null], [null], []]);
      assert.deepEqual(apiErrors, [{ kind: 'auth', signedOutProvider: claudeAgentProviderId }]);
    } finally {
      letPromptsThrough();
      adapter.stopSession(key);
    }
  });

  test('a removal the bot did not live to finish: the server still on that Claude account is found by the next one, its file naming none already', async () => {
    const bystander = createOpenCodeProfile(getTestDataDir(), 'bystander', 'On another one', claudeAgentProviderId);
    const decoy = spawn('sleep', ['60'], { stdio: 'ignore' });
    const asked: string[] = [];
    try {
      assert.ok(decoy.pid);
      const identity = getProcessIdentity(decoy.pid);
      assert.ok(identity);
      for (const [{ id }, claudeAccount] of [[profile, 'first'], [bystander, 'second']] as const) {
        const { recordFile } = getOpenCodeV2Store(getTestDataDir(), id);
        fs.mkdirSync(path.dirname(recordFile), { recursive: true });
        fs.writeFileSync(recordFile, JSON.stringify({ ...identity, port: 1, pin: pinnedOpenCodeV2Version, configHash: 'then', claudeAccount }));
        getOpenCodeProfileAdapter(id === profile.id ? profile : bystander).leaveClaudeAccount = async (name) => { asked.push(`${id} off ${name}`); };
      }
      removeLinkedClaudeAccount(profile.dataHome);
      await takeOpenCodeAccountsOffClaudeAccount(getTestDataDir(), 'first');
      assert.deepEqual(asked, ['agent off first']);
      decoy.kill();
      await once(decoy, 'exit');
      await takeOpenCodeAccountsOffClaudeAccount(getTestDataDir(), 'first');
      assert.deepEqual(asked, ['agent off first'], 'one that has ended pays for nothing');
    } finally {
      decoy.kill();
      removeOpenCodeProfile(bystander);
    }
  });

  test('the Claude account it is on is removed while a change to another one waits: that one takes over at once', async () => {
    server.isIdle = false;
    await adapter.connectClaudeAccount(key, 'second');
    server.beforeStart = async () => { server.isIdle = true; };
    await adapter.leaveClaudeAccount('first');
    assert.deepEqual([getState(), server.starts], [['second', 'second', null], [null, 'second']]);
    assert.deepEqual(told.map(({ change }) => change.result), [{ kind: 'connected' }]);
  });

  test('of an account removed meanwhile nothing is changed any more, now or later', async () => {
    server.isIdle = false;
    await adapter.connectClaudeAccount(key, 'second');
    removeOpenCodeProfile(profile);
    server.isIdle = true;
    // Longer than the pause between two looks.
    await sleep(2_500);
    assert.deepEqual([getState(), server.starts, told], [['first', 'first', 'second'], [], []]);
    assert.deepEqual(await adapter.connectClaudeAccount(key, 'third'), { kind: 'failed', reason: null });
    assert.deepEqual([getState(), server.starts], [['first', 'first', 'second'], []], 'what waits in the folder of a removed account is never made');
  });
});
