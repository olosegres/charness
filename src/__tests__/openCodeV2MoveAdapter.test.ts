/**
 * @description A topic takes its OpenCode 2 conversation up on another account (`openCodeV2/openCodeV2Adapter.ts` over
 * `moveConversation.ts`): the conversation comes along with what waited, a bot start moves nothing, one that cannot be brought is
 * told and not lost, and what is read of a sleeping conversation or taken back from it goes to the account that has it. Also the
 * model of an account nobody is signed in to, and an effort picked with `/effort` as the bot moves the topic. One adapter per account, each on a server with a store of its own. The store side of
 * a move, broken off at every call: `openCodeV2Move.test.ts`; the ways in through the topic: `openCodeV2AccountsE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { AgentBackendNoticeError, AgentBackendUnavailableError } from '../adapters/backendUnavailableError';
import { getThreadAdapter, setThreadAdapter } from '../adapters/createAdapter';
import { createModelProviders } from '../connectors/telegram/commands/modelProviders';
import { t } from '../i18n';
import { OpenCodeV2Client } from '../openCodeV2/client';
import { OpenCodeV2Conversations } from '../openCodeV2/moveConversation';
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { OpenCodeV2PromptStore } from '../openCodeV2/promptStore';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { resetSchedulerMcpInjection } from '../scheduler/injection';
import { keyToString, type SessionKey } from '../sessionKey';
import type { OutboundHints } from '../platform/outbound';
import type { AgentApiErrorClass } from '../types';
import { KeyedTransitionQueue } from '../utils/keyedTransitionQueue';
import { loadSavedModel, saveModelPref } from '../utils/openCodePrefs';
import { createOpenCodeProfile, getOpenCodeProfile, setOpenCodeAccountLabelReader } from '../utils/openCodeProfiles';
import { createCommandHarness, createInertModelProvidersPorts } from './commandModuleHarness';
import { startFakeStoreServer } from './openCodeE2e/fakeOpenCodeV2Serve';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server, type FakeOpenCodeV2StoreData } from './openCodeE2e/fakeOpenCodeV2Server';
import { createServerStub } from './openCodeV2ServerStub';
import { getTestDataDir } from './testOwnedDirectory';

const password = 'pw';
const waitLimitMs = 5_000;
const waitStepMs = 10;
/** Longer than a message that must not come needs to come. */
const quietMs = 400;
/** A move that takes longer is told of: longer than any here that no test holds up. */
const slowMoveMs = 1_500;
/** Long enough for a move to be over by then. */
const renameGraceMs = 600;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-move-adapter-'));
const labels: Record<string, string> = { work: 'Work', second: 'Second' };
const storeNames = ['default', 'work', 'second'];
const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
const otherKey = { ...key, thread: '8' };

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + waitLimitMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`did not happen: ${label}`);
    await sleep(waitStepMs);
  }
}

describe('an OpenCode 2 conversation taken up on another account', () => {
  let fake: FakeOpenCodeV2Server;
  const servers = new Map<string, http.Server>();
  const adapters = new Map<string, OpenCodeV2Adapter>();
  /** Of every run: a bot that a test «restarted» still listens. */
  const startedAdapters: OpenCodeV2Adapter[] = [];
  /** The accounts whose server was asked for. */
  const connected: string[] = [];
  const downStores = new Set<string>();
  const stopped: string[] = [];
  const lost: string[] = [];
  const notices: string[] = [];
  /** What a topic was told of its work: `account topic kind`. */
  const failures: string[] = [];
  let threadCount = 100;

  const getStore = (name: string): FakeOpenCodeV2StoreData => fake.getStoreData(getOpenCodeV2Store(getTestDataDir(), name).data);

  const getAdapter = (name: string): OpenCodeV2Adapter => {
    const adapter = adapters.get(name);
    assert.ok(adapter, name);
    return adapter;
  };

  /** The adapters of one run of the bot. */
  function startBot(): void {
    const conversations = new OpenCodeV2Conversations({
      dataDirectory: getTestDataDir(),
      listStores: () => ({ storeNames, unreadNames: [] }),
      getHome: getAdapter,
      promptStore: new OpenCodeV2PromptStore(getTestDataDir()),
    });
    for (const name of storeNames) {
      const adapter = new OpenCodeV2Adapter({
        profile: name === 'default' ? undefined : getOpenCodeProfile(getTestDataDir(), name),
        conversations,
        env: {},
        toolServerWaitMs: 50,
        modelListRetryMs: 10,
        slowMoveMs,
        fallbackRenameGraceMs: renameGraceMs,
        createServer: () => createServerStub({
          ensure: async () => {
            connected.push(name);
            if (downStores.has(name)) throw new Error("ENOENT: no such file or directory, open '/home/user/.charness/opencode2/stores/work/server.json'");
            const address = servers.get(name)?.address();
            assert.ok(address && typeof address === 'object');
            const baseUrl = `http://127.0.0.1:${address.port}`;
            return { baseUrl, password, client: new OpenCodeV2Client({ baseUrl, password }) };
          },
          checkIsRunning: () => !downStores.has(name),
        }),
      });
      adapter.on('stopped', (topic: SessionKey) => stopped.push(`${name} ${topic.thread}`));
      adapter.on('messagesLost', (topic: SessionKey, texts: string[]) => lost.push(`${topic.thread}: ${texts.join(', ')}`));
      adapter.on('output', (topic: SessionKey, text: string, hints?: OutboundHints) => {
        if (hints?.isBackendNotice) notices.push(`${topic.thread}: ${text}`);
      });
      adapter.on('apiError', (topic: SessionKey, { kind }: AgentApiErrorClass) => failures.push(`${name} ${topic.thread} ${kind}`));
      adapters.set(name, adapter);
      startedAdapters.push(adapter);
    }
  }

  before(async () => {
    fake = await startFakeOpenCodeV2Server({ password, isSigningIn: true, isEndingInterrupted: true });
    fs.mkdirSync(path.join(getTestDataDir(), 'opencode2'), { recursive: true });
    fs.writeFileSync(path.join(getTestDataDir(), 'opencode2', 'ACTIVE.json'), JSON.stringify({ pin: pinnedOpenCodeV2Version }));
    for (const name of ['work', 'second']) createOpenCodeProfile(getTestDataDir(), name, labels[name], 'openai');
    setOpenCodeAccountLabelReader((id) => labels[id]);
    for (const name of storeNames) {
      const { data: store, config } = getOpenCodeV2Store(getTestDataDir(), name);
      // The folder every sign-in call names, which a real server makes at its start.
      fs.mkdirSync(path.join(config, 'opencode'), { recursive: true });
      const server = startFakeStoreServer(0, new URL(fake.url), password, password, store);
      await once(server, 'listening');
      servers.set(name, server);
      fake.signIns.addLogin(store, 'openai');
    }
  });

  after(async () => {
    resetSchedulerMcpInjection();
    setOpenCodeAccountLabelReader(() => undefined);
    for (const server of servers.values()) {
      server.closeAllConnections();
      server.close();
    }
    await fake?.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  beforeEach(() => {
    startBot();
    for (const list of [connected, stopped, lost, failures, notices]) list.length = 0;
    downStores.clear();
  });

  afterEach(async () => {
    downStores.clear();
    for (const adapter of startedAdapters.splice(0)) for (const topic of [key, otherKey]) await adapter.stopSessionAndWait(topic);
    fake.requests.length = 0;
  });

  const getPrompts = (name: string) => fake.requests
    .filter((request) => request.method === 'POST' && request.path.endsWith('/prompt') && request.store === getOpenCodeV2Store(getTestDataDir(), name).data)
    .map((request) => String(Reflect.get(Object(request.body), 'text')));

  const getLiveStores = (sessionId: string) => storeNames.filter((name) => getStore(name).sessions.some((session) => session.id === sessionId && session.archived === undefined));

  /** A conversation of `topic` on the account, with one exchange behind it. */
  async function startOn(name: string, topic: SessionKey = key): Promise<string> {
    await getAdapter(name).startSession(topic, folder);
    const sessionId = getAdapter(name).getOpenCodeSessionId(topic);
    assert.ok(sessionId);
    getStore(name).messages.set(sessionId, [{ id: `msg_hello_${sessionId}`, type: 'user', text: 'hello', time: { created: Date.now() } }]);
    return sessionId;
  }

  /** A turn is under way, and a message waits for its next step. */
  async function work(name: string, sessionId: string, topic: SessionKey = key, { isMessageWaiting = true } = {}): Promise<void> {
    const adapter = getAdapter(name);
    const store = getStore(name);
    adapter.sendInput(topic, 'work');
    await waitUntil(() => store.inbox.some((item) => item.text === 'work'), 'the prompt is posted');
    store.activeSessionIds.add(sessionId);
    store.emit('session.execution.started', { sessionID: sessionId });
    store.emit('session.inbox.delivered', { sessionID: sessionId, inboxID: store.inbox.find((item) => item.text === 'work')?.id });
    await waitUntil(() => !adapter.checkHasUnconsumedInput(topic), 'the prompt is read');
    if (!isMessageWaiting) return;
    adapter.sendInput(topic, 'and this', { isPersonInput: true });
    await waitUntil(() => store.inbox.some((item) => item.text === 'and this'), 'the second message waits');
  }

  test('the conversation comes along in the middle of a turn, and the message that waited is read once, with the next one', async () => {
    const sessionId = await startOn('work');
    await work('work', sessionId);
    await getAdapter('work').stopSessionForResume(key);
    await getAdapter('second').resumeSession(key, folder, sessionId);
    assert.deepEqual(getLiveStores(sessionId), ['second']);
    assert.deepEqual([getAdapter('second').checkIsActive(key), getAdapter('work').checkIsActive(key)], [true, false]);
    assert.deepEqual([[...getStore('work').activeSessionIds], getStore('work').inbox], [[], []]);
    assert.deepEqual(getStore('second').messages.get(sessionId)?.slice(0, 2).map((message) => message.text), ['hello', 'work']);

    await sleep(quietMs);
    assert.deepEqual(getPrompts('second'), [], 'nothing runs by itself after a move');
    getAdapter('second').sendInput(key, 'go on');
    await waitUntil(() => getPrompts('second').length === 2, 'both go to the new account');
    await sleep(quietMs);
    assert.deepEqual(getPrompts('second').sort(), ['and this', 'go on']);
    assert.deepEqual([getPrompts('work'), lost], [['work', 'and this'], []]);
    getStore('second').inbox.length = 0;
  });

  test('a topic still awake on the account it leaves lets go there and keeps its message', async () => {
    const sessionId = await startOn('work');
    await work('work', sessionId);
    await getAdapter('second').resumeSession(key, folder, sessionId);
    assert.deepEqual([getAdapter('second').checkIsActive(key), getAdapter('work').checkIsActive(key), getLiveStores(sessionId)], [true, false, ['second']]);
    assert.deepEqual([stopped, lost], [['work 7'], []]);
    getAdapter('second').sendInput(key, 'go on');
    await waitUntil(() => getPrompts('second').length === 2, 'both go to the new account');
    assert.deepEqual(getPrompts('second').sort(), ['and this', 'go on']);
    getStore('second').inbox.length = 0;
  });

  test('a message the account left never took does not run by itself on the new one: it goes with the next message', async () => {
    const sessionId = await startOn('work');
    const release = fake.failCalls(/^POST \/api\/session\/[^/]+\/prompt$/, 500);
    getAdapter('work').sendInput(key, 'never arrived', { isPersonInput: true });
    await waitUntil(() => getPrompts('work').length === 1, 'the refused post');
    release();
    await getAdapter('second').resumeSession(key, folder, sessionId);
    await sleep(quietMs);
    assert.deepEqual([getPrompts('work'), getPrompts('second')], [['never arrived'], []]);
    getAdapter('second').sendInput(key, 'go on');
    await waitUntil(() => getPrompts('second').length === 2, 'both go to the new account');
    assert.deepEqual(getPrompts('second').sort(), ['go on', 'never arrived']);
    getStore('second').inbox.length = 0;
  });

  test('picked by another topic on another account: the topic that has it awake lets go and is told what was not read', async () => {
    const sessionId = await startOn('work');
    await work('work', sessionId);
    await getAdapter('second').resumeSession(otherKey, folder, sessionId, { isWithRecentContext: true });
    assert.deepEqual([getAdapter('second').checkIsActive(otherKey), getAdapter('work').checkIsActive(key), getLiveStores(sessionId)], [true, false, ['second']]);
    assert.deepEqual([stopped, lost], [['work 7'], ['7: and this']]);
    getAdapter('second').sendInput(otherKey, 'mine');
    await waitUntil(() => getPrompts('second').length > 0, 'the message of the new topic');
    await sleep(quietMs);
    assert.deepEqual(getPrompts('second'), ['mine']);
    getStore('second').inbox.length = 0;
  });

  test('two topics swap their conversations at the same moment: neither waits for the other', async () => {
    const [one, other] = [await startOn('work'), await startOn('second', otherKey)];
    await Promise.all([
      getAdapter('second').resumeSession(key, folder, one),
      getAdapter('work').resumeSession(otherKey, folder, other),
    ]);
    assert.deepEqual([getLiveStores(one), getLiveStores(other)], [['second'], ['work']]);
  });

  test('both topics of one conversation wake at the same moment, on two accounts: it goes to one after the other, whole', async () => {
    const sessionId = await startOn('work');
    await getAdapter('work').stopSessionForResume(key);
    await Promise.all([
      getAdapter('second').resumeSession(key, folder, sessionId),
      getAdapter('default').resumeSession(otherKey, folder, sessionId),
    ]);
    const live = getLiveStores(sessionId);
    assert.equal(live.length, 1);
    const awake = [getAdapter('second').checkIsActive(key), getAdapter('default').checkIsActive(otherKey)];
    assert.deepEqual(awake, live[0] === 'second' ? [true, false] : [false, true], 'only the topic whose account has it is awake');
  });

  test('a move that takes long says so once, in the topic that waits for it; a quick one says nothing', async () => {
    const sessionId = await startOn('work');
    await getAdapter('second').resumeSession(key, folder, sessionId);
    const release = fake.holdCalls(/^POST \/api\/experimental\/session\/import$/);
    const moved = getAdapter('work').resumeSession(key, folder, sessionId);
    await sleep(quietMs);
    assert.deepEqual(notices, [], 'neither the quick one nor this one yet');
    await sleep(slowMoveMs * 2);
    release();
    await moved;
    await sleep(slowMoveMs);
    assert.deepEqual(notices, [`7: ${t('openCodeServer.conversationMovingNotice', { name: 'Work' })}`]);
  });

  describe('a bot start', () => {
    test('moves nothing: the turn goes on where it runs, and the new account\'s server is not even started', async () => {
      const sessionId = await startOn('work');
      await work('work', sessionId);
      const before = fake.requests.length;
      startBot();
      connected.length = 0;
      await assert.rejects(getAdapter('second').resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true }), (error: unknown) =>
        error instanceof AgentBackendUnavailableError && !(error instanceof AgentBackendNoticeError));
      assert.deepEqual([connected, fake.requests.length - before], [[], 0]);
      assert.deepEqual([[...getStore('work').activeSessionIds], getLiveStores(sessionId)], [[sessionId], ['work']]);
      // The first resume since the restart: what the agent wrote while the bot was away is told first.
      await getAdapter('second').resumeSession(key, folder, sessionId, { isBotRestart: true });
      assert.deepEqual(getLiveStores(sessionId), ['second'], 'its next message brings it');
      getStore('work').activeSessionIds.clear();
    });

    test('takes a conversation up where it is', async () => {
      const sessionId = await startOn('work');
      startBot();
      await getAdapter('work').resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true });
      assert.equal(getAdapter('work').checkIsActive(key), true);
    });

    const checkIsUnavailable = (error: unknown) => error instanceof AgentBackendUnavailableError && !(error instanceof AgentBackendNoticeError);

    test('does not pull a conversation back that another topic takes to its account just then', async () => {
      const sessionId = await startOn('work');
      startBot();
      const release = fake.holdCalls(/^POST \/api\/experimental\/session\/import$/);
      const taken = getAdapter('second').resumeSession(otherKey, folder, sessionId);
      await waitUntil(() => fake.requests.some((request) => request.path === '/api/experimental/session/import'), 'the move is under way');
      const cameBack = getAdapter('work').resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true }).then(() => null, (error: unknown) => error);
      await sleep(quietMs);
      release();
      await taken;
      const failure = await cameBack;
      assert.deepEqual([getLiveStores(sessionId), getAdapter('second').checkIsActive(otherKey), getAdapter('work').checkIsActive(key)], [['second'], true, false]);
      assert.ok(checkIsUnavailable(failure), 'the topic sleeps until its next message');
      assert.deepEqual(stopped, []);
    });

    test('takes a conversation out again that a broken move left put away here; one that cannot be is not lost', async () => {
      const sessionId = await startOn('work');
      const session = getStore('work').sessions.find((entry) => entry.id === sessionId);
      assert.ok(session);
      session.archived = 2_000;
      startBot();
      const release = fake.failCalls(/^PATCH \/api\/session\//, 500);
      await assert.rejects(getAdapter('work').resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true }), checkIsUnavailable);
      release();
      await getAdapter('work').resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true });
      assert.deepEqual([getLiveStores(sessionId), getAdapter('work').checkIsActive(key)], [['work'], true]);
    });
  });

  describe('a conversation that cannot be brought', () => {
    const importRoute = /^POST \/api\/experimental\/session\/import$/;

    async function readNotice(name: string, sessionId: string, options?: { isWithRecentContext: boolean }): Promise<string> {
      let notice = '';
      await assert.rejects(getAdapter(name).resumeSession(key, folder, sessionId, options), (error: unknown) => {
        assert.ok(error instanceof AgentBackendNoticeError, String(error));
        notice = error.notice;
        return true;
      });
      return notice;
    }

    test('the topic is told on which account and why, keeps its messages, and the next message tries again', async () => {
      const sessionId = await startOn('work');
      await work('work', sessionId);
      await getAdapter('work').stopSessionForResume(key);
      const release = fake.failCalls(importRoute, 500);
      assert.equal(await readNotice('second', sessionId), t('openCodeServer.conversationNotMovedNotice', { name: 'Second', reason: 'a test fails this call' }));
      assert.equal(await readNotice('second', sessionId, { isWithRecentContext: true }), t('openCodeServer.pickNotMovedNotice', { name: 'Second', reason: 'a test fails this call' }));
      release();
      assert.deepEqual([getLiveStores(sessionId), getAdapter('second').checkIsActive(key)], [['work'], false]);
      await getAdapter('second').resumeSession(key, folder, sessionId);
      getAdapter('second').sendInput(key, 'go on');
      await waitUntil(() => getPrompts('second').length === 2, 'both messages');
      assert.deepEqual([getPrompts('second').sort(), getLiveStores(sessionId)], [['and this', 'go on'], ['second']]);
      getStore('second').inbox.length = 0;
    });

    describe('picked by another topic while its own works on it', () => {
      const pickElsewhere = (sessionId: string) => assert.rejects(getAdapter('second').resumeSession(otherKey, folder, sessionId, { isWithRecentContext: true }), AgentBackendNoticeError);

      test('its turn is stopped and the move fails: the topic takes the work up again', async () => {
        const sessionId = await startOn('work');
        await work('work', sessionId);
        const release = fake.failCalls(importRoute, 500);
        await pickElsewhere(sessionId);
        release();
        assert.deepEqual([getLiveStores(sessionId), [...getStore('work').activeSessionIds], failures], [['work'], [], ['work 7 transient']]);
      });

      /** The first look finds the turn, those after its stop fail: the conversation stays, its turn gone. */
      const failLooksAfterStop = () => fake.failCalls(/^GET \/api\/session\/active$/, 500, { after: 1 });

      test('its turn is stopped, and what became of it cannot be read: the same, and it keeps the conversation', async () => {
        const sessionId = await startOn('work');
        await work('work', sessionId, key, { isMessageWaiting: false });
        const release = failLooksAfterStop();
        await pickElsewhere(sessionId);
        release();
        assert.deepEqual([stopped, getAdapter('work').checkIsActive(key), failures], [[], true, ['work 7 transient']]);
      });

      test('the same with a message of it waiting: that one starts the work, and no retry comes on top', async () => {
        const sessionId = await startOn('work');
        await work('work', sessionId);
        const release = failLooksAfterStop();
        await pickElsewhere(sessionId);
        release();
        const from = fake.requests.length;
        getStore('work').emit('session.execution.interrupted', { sessionID: sessionId, reason: 'user' });
        await waitUntil(() => fake.requests.slice(from).some((request) => request.path === `/api/session/${sessionId}/prompt`), 'the waiting message to be started');
        assert.deepEqual(failures, []);
        getStore('work').inbox.length = 0;
      });

      test('its turn cannot be stopped: it runs on, and the topic hears nothing', async () => {
        const sessionId = await startOn('work');
        await work('work', sessionId);
        const release = fake.failCalls(new RegExp(`^POST /api/session/${sessionId}/interrupt$`), 500);
        await pickElsewhere(sessionId);
        release();
        assert.deepEqual([[...getStore('work').activeSessionIds], getAdapter('work').checkIsActive(key), failures], [[sessionId], true, []]);
        getStore('work').activeSessionIds.clear();
        getStore('work').inbox.length = 0;
      });

      test('it did nothing: a failed move tells it nothing', async () => {
        const sessionId = await startOn('work');
        const release = fake.failCalls(importRoute, 500);
        await pickElsewhere(sessionId);
        release();
        assert.deepEqual(failures, []);
      });
    });

    test('the account that has it does not start: told the same way', async () => {
      const sessionId = await startOn('work');
      await getAdapter('work').stopSessionForResume(key);
      downStores.add('work');
      const reason = "ENOENT: no such file or directory, open '…'";
      assert.equal(await readNotice('second', sessionId), t('openCodeServer.conversationNotMovedNotice', { name: 'Second', reason }), 'the path stays out of the chat');
      downStores.clear();
      await getAdapter('second').resumeSession(key, folder, sessionId);
      assert.deepEqual(getLiveStores(sessionId), ['second']);
    });

    test('where it is cannot be told: no fresh conversation, and no file of the bot is named', async () => {
      const sessionId = await startOn('work');
      await getAdapter('work').stopSessionForResume(key);
      const { databasePath } = getOpenCodeV2Store(getTestDataDir(), 'work');
      const saved = `${databasePath}.saved`;
      fs.renameSync(databasePath, saved);
      fs.mkdirSync(databasePath);
      downStores.add('work');
      const notice = await readNotice('second', sessionId);
      fs.rmSync(databasePath, { recursive: true });
      fs.renameSync(saved, databasePath);
      assert.equal(notice, t('openCodeServer.conversationNotMovedNotice', { name: 'Second', reason: 'the conversations of an account cannot be read now' }));
      assert.deepEqual(getStore('second').sessions.filter((session) => session.id === sessionId), []);
    });
  });

  test('an id no account knows is refused as a lost conversation, as ever', async () => {
    await assert.rejects(getAdapter('second').resumeSession(key, folder, 'ses_unknown'), (error: unknown) => !(error instanceof AgentBackendUnavailableError));
  });

  describe('a conversation asleep on another account', () => {
    test('what was said is read there, without a move', async () => {
      const sessionId = await startOn('work');
      await getAdapter('work').stopSessionForResume(key);
      const turns = await getAdapter('second').getRecentTurns(key, folder, sessionId, 5);
      const recap = await getAdapter('second').getReattachRecap(key, folder, sessionId, null);
      assert.deepEqual([turns.map((turn) => turn.text), recap.turns.map((turn) => turn.text)], [['hello'], ['hello']]);
      assert.deepEqual(getLiveStores(sessionId), ['work']);
    });

    test('a waiting message given up after the account changed is taken off there, and never runs', async () => {
      const sessionId = await startOn('work');
      await work('work', sessionId);
      await getAdapter('work').stopSessionForResume(key);
      assert.deepEqual(getStore('work').inbox.map((item) => item.text), ['and this']);
      downStores.add('work');
      await getAdapter('second').stopSessionAndWait(key);
      assert.deepEqual(getStore('work').inbox.map((item) => item.text), ['and this'], 'its server is down');
      downStores.clear();
      await getAdapter('second').resumeSession(key, folder, sessionId);
      assert.deepEqual(getStore('work').inbox, []);
      getAdapter('second').sendInput(key, 'fresh');
      await waitUntil(() => getPrompts('second').length > 0, 'the next message');
      await sleep(quietMs);
      assert.deepEqual([getPrompts('second'), getStore('second').inbox.map((item) => item.text)], [['fresh'], ['fresh']]);
      getStore('second').inbox.length = 0;
    });

    test('with its server up it goes at once', async () => {
      const sessionId = await startOn('work');
      await work('work', sessionId);
      await getAdapter('work').stopSessionForResume(key);
      await getAdapter('second').stopSessionAndWait(key);
      assert.deepEqual(getStore('work').inbox, []);
      assert.deepEqual(new OpenCodeV2PromptStore(getTestDataDir()).loadLeftBehind(sessionId), []);
    });
  });

  test('a conversation that goes to another account right after its first message is named after that message there', async () => {
    const sessionId = await startOn('work');
    getAdapter('work').sendInput(key, 'refactor the lexer');
    await waitUntil(() => getStore('work').inbox.length > 0, 'the message arrives');
    await getAdapter('work').stopSessionForResume(key);
    await getAdapter('second').resumeSession(key, folder, sessionId);
    const getTitle = () => getStore('second').sessions.find((session) => session.id === sessionId)?.title;
    assert.equal(getTitle(), undefined, 'precondition: not named before it went');
    await waitUntil(() => getTitle() === 'refactor the lexer', 'the name');
  });

  test('every account lists the conversations of all, each once, and names one it cannot read', async () => {
    const onWork = await startOn('work');
    const onSecond = await startOn('second', otherKey);
    await getAdapter('work').stopSessionForResume(key);
    await getAdapter('second').resumeSession(key, folder, onWork);
    const onDefault = await startOn('default');
    for (const name of storeNames) {
      const { sessions, unreadAccounts } = await getAdapter(name).getSessionsOfAccounts(key, folder);
      const listed = sessions.map((session) => session.id).filter((id) => [onWork, onSecond, onDefault].includes(id));
      assert.deepEqual([listed.sort(), unreadAccounts], [[onWork, onSecond, onDefault].sort(), []], name);
    }
    const { databasePath } = getOpenCodeV2Store(getTestDataDir(), 'work');
    const setAside = `${databasePath}.aside`;
    fs.renameSync(databasePath, setAside);
    fs.writeFileSync(databasePath, 'not a database at all, not a database at all');
    downStores.add('work');
    try {
      const { sessions, unreadAccounts } = await getAdapter('default').getSessionsOfAccounts(key, folder);
      assert.deepEqual(unreadAccounts, ['Work'], 'by the name a person knows');
      assert.ok(sessions.some((session) => session.id === onDefault));
    } finally {
      fs.renameSync(setAside, databasePath);
    }
  });

  test('an effort picked with `/effort` as the bot moves the topic to another account is what the conversation runs there', async (context) => {
    const harness = await createCommandHarness();
    context.after(() => harness.stop());
    const topic = harness.key;
    // The topic's queue of `bot.ts`, which every move of it by the bot goes through (`topicMovesWiring.test.ts`).
    const transitions = new KeyedTransitionQueue();
    const runInTransition = <TResult>(_topic: SessionKey, step: () => Promise<TResult>) => transitions.run(keyToString(topic), step);
    let account = 'work';
    setThreadAdapter(topic, openCodeAdapterName);
    getThreadAdapter(topic).setEffort = (_topic, level) => getAdapter(account).setEffort(topic, level);
    createModelProviders({ ...harness.core, ...createInertModelProvidersPorts(), runInTransition }).registerModelCommands();

    const sessionId = await startOn('work', topic);
    context.after(() => Promise.all(['work', 'second'].map((name) => getAdapter(name).stopSessionAndWait(topic))));
    assert.equal(await getAdapter('work').setModel(topic, 'openai/gpt-5.4'), null);
    assert.equal(getAdapter('work').getEffortState(topic)?.running, 'low');
    const from = fake.requests.length;
    const release = fake.holdCalls(/^GET \/api\/model$/, getOpenCodeV2Store(getTestDataDir(), 'work').data);
    const picked = harness.runCommand('effort', 'high');
    let moved: Promise<void> | null = null;
    try {
      await waitUntil(() => fake.requests.slice(from).some((request) => request.path === '/api/model'), 'the effort is looked up');
      moved = runInTransition(topic, async () => {
        await getAdapter('work').stopSessionForResume(topic);
        account = 'second';
        await getAdapter('second').resumeSession(topic, folder, sessionId);
      });
      await Promise.race([moved, sleep(quietMs)]);
    } finally {
      release();
    }
    await Promise.all([picked, moved]);
    assert.equal(harness.replies.at(-1)?.text, t('effort.set_success', { level: 'high' }));
    getAdapter('second').sendInput(topic, 'next');
    await waitUntil(() => getPrompts('second').includes('next'), 'the next message');
    assert.equal(getStore('second').sessions.find((session) => session.id === sessionId)?.model?.variant, 'high', 'what the message runs');
  });

  describe('the model of an account nobody is signed in to', () => {
    const signOut = (name: string) => fake.signIns.removeLogins(getOpenCodeV2Store(getTestDataDir(), name).data, 'openai');
    const signIn = (name: string) => fake.signIns.addLogin(getOpenCodeV2Store(getTestDataDir(), name).data, 'openai');
    /** A topic with no pick yet. */
    const createTopic = () => {
      threadCount += 1;
      return { ...key, thread: String(threadCount) };
    };

    test('it is taken as named, the topic is asked to sign in, and the model runs after that', async () => {
      const topic = createTopic();
      signOut('second');
      const adapter = getAdapter('second');
      const signInNotices: unknown[] = [];
      adapter.on('apiError', (_topic: SessionKey, error: unknown) => signInNotices.push(error));
      assert.equal(await adapter.setModel(topic, 'openai/gpt-5.4'), null);
      assert.deepEqual(loadSavedModel(topic), { providerID: 'openai', modelID: 'gpt-5.4' });
      await adapter.startSession(topic, folder);
      adapter.sendInput(topic, 'hello');
      await waitUntil(() => signInNotices.length > 0, 'the notice');
      assert.deepEqual([Reflect.get(Object(signInNotices[0]), 'signedOutProvider'), getPrompts('second')], ['openai', []]);
      signIn('second');
      adapter.sendInput(topic, 'again');
      await waitUntil(() => getPrompts('second').includes('again'), 'the message after the sign-in');
      const sessionId = adapter.getOpenCodeSessionId(topic);
      assert.deepEqual(getStore('second').sessions.find((session) => session.id === sessionId)?.model?.id, 'gpt-5.4');
      await adapter.stopSessionAndWait(topic);
    });

    test('a conversation just moved there is not compacted before the sign-in', async () => {
      const sessionId = await startOn('work');
      signOut('second');
      await getAdapter('second').resumeSession(key, folder, sessionId);
      const countCalls = () => fake.plugin.calls.filter((call) => call.method === 'compact').length;
      const callsBefore = countCalls();
      assert.deepEqual(await getAdapter('second').compactContext(key), { ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' });
      assert.equal(countCalls(), callsBefore, 'the server is asked for no summary');
      signIn('second');
    });

    test('one picked while a message chooses the account\'s own model in place of a pick that is gone counts: that message waits for the sign-in', async (context) => {
      const topic = createTopic();
      const adapter = getAdapter('second');
      context.after(() => adapter.stopSessionAndWait(topic));
      const signInNotices: unknown[] = [];
      adapter.on('apiError', (_topic: SessionKey, error: unknown) => signInNotices.push(error));
      saveModelPref(topic, 'openai/gpt-gone');
      await adapter.startSession(topic, folder);
      const from = fake.requests.length;
      const release = fake.holdCalls(/^GET \/api\/config$/);
      try {
        adapter.sendInput(topic, 'hello');
        await waitUntil(() => fake.requests.slice(from).some((request) => request.path === '/api/config'), 'the account\'s own model is looked for');
        assert.equal(await adapter.setModel(topic, 'fakeai/any'), null);
      } finally {
        release();
      }
      await waitUntil(() => signInNotices.length > 0 || getStore('second').inbox.some((item) => item.text === 'hello' && item.resume), 'the message is started or kept');
      assert.deepEqual(signInNotices.map((notice) => Reflect.get(Object(notice), 'signedOutProvider')), ['fakeai']);
      assert.equal(adapter.getCurrentModel(topic), 'fakeai/any');
    });

    test('a model of a provider the server knows is taken too; any other name is not', async () => {
      const topic = createTopic();
      signOut('second');
      const adapter = getAdapter('second');
      assert.equal(await adapter.setModel(topic, 'fakeai/any'), null);
      for (const name of ['nobody/any', 'gpt-nothing']) {
        assert.equal(typeof await adapter.setModel(topic, name), 'string', name);
        assert.deepEqual(loadSavedModel(topic), { providerID: 'fakeai', modelID: 'any' });
      }
      signIn('second');
      assert.equal(typeof await adapter.setModel(topic, 'openai/gpt-nothing'), 'string', 'signed in, the list decides');
    });
  });
});
