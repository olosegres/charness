/**
 * @description The way of an OpenCode 2 conversation from one account's store to another's (`openCodeV2/moveConversation.ts`):
 * where it lives, what goes along, and that a move broken off at any call — the bot killed there, the call refused, or done with
 * its answer lost — leaves one copy that goes on with every turn. Over the fake server with a database per store. How the adapter
 * takes a brought conversation up: `openCodeV2MoveAdapter.test.ts`; the same moves on the real binary:
 * `openCodeV2Harness/openCodeV2MoveLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OpenCodeV2Client } from '../openCodeV2/client';
import { OpenCodeV2Conversations, OpenCodeV2ConversationStuckError, OpenCodeV2StoreUnreadError, type OpenCodeV2ConversationHome } from '../openCodeV2/moveConversation';
import type { OpenCodePromptRecord } from '../openCodeV2/promptTracking';
import { OpenCodeV2PromptStore } from '../openCodeV2/promptStore';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { KeyedTransitionQueue } from '../utils/keyedTransitionQueue';
import { fakeStoreHeaderName } from './openCodeE2e/fakeOpenCodeV2SignIns';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server, type FakeOpenCodeV2StoreData } from './openCodeE2e/fakeOpenCodeV2Server';

const password = 'pw';
const topic = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
const otherTopic = { platform: 'telegram', space: '-1001111111111', thread: '8' } as const;
const root = 'ses_root';
const child = 'ses_child';
const grandchild = 'ses_grandchild';
const storeNames = ['default', 'work', 'second'];

/** What befalls one call of a move, and all after it when the bot is killed there. */
type Fault = 'killed' | 'refused' | 'answerLost';

describe('moving a conversation between the stores of accounts', () => {
  let fake: FakeOpenCodeV2Server;
  let dataDirectory: string;
  let promptStore: OpenCodeV2PromptStore;
  const directories: string[] = [];
  /** The stores whose server is down and may not be started. */
  const downStores = new Set<string>();
  /** Those of them that were started all the same. */
  const startedStores: string[] = [];
  const letGo: string[] = [];
  let unreadNames: string[] = [];
  /** The calls of the servers so far, and what befalls the one at `at`. */
  let callCount = 0;
  let fault: { at: number; kind: Fault } | null = null;

  before(async () => {
    fake = await startFakeOpenCodeV2Server({ password, isEndingInterrupted: true });
  });

  after(async () => {
    await fake?.close();
    for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
  });

  beforeEach(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-move-'));
    directories.push(dataDirectory);
    promptStore = new OpenCodeV2PromptStore(dataDirectory);
    downStores.clear();
    startedStores.length = 0;
    letGo.length = 0;
    unreadNames = [];
    callCount = 0;
    fault = null;
  });

  const getStore = (name: string): FakeOpenCodeV2StoreData => fake.getStoreData(getOpenCodeV2Store(dataDirectory, name).data);

  function createClient(name: string): OpenCodeV2Client {
    return new OpenCodeV2Client({
      baseUrl: fake.url,
      password,
      fetch: async (input, init) => {
        const place = callCount;
        callCount += 1;
        const isHit = fault !== null && (fault.kind === 'killed' ? place >= fault.at : place === fault.at);
        if (isHit && fault?.kind === 'killed') throw new Error('the bot is gone');
        if (isHit && fault?.kind === 'refused') return new Response(JSON.stringify({ _tag: 'UnknownError', message: 'database or disk is full' }), { status: 500 });
        const response = await fetch(input, { ...init, headers: { ...init?.headers, [fakeStoreHeaderName]: getOpenCodeV2Store(dataDirectory, name).data } });
        if (isHit) throw new Error('no answer');
        return response;
      },
    });
  }

  /** The bot's side as one run of it has it: a new one is a bot that was started again. */
  function startBot(): { conversations: OpenCodeV2Conversations; getHome: (name: string) => OpenCodeV2ConversationHome } {
    const homes = new Map<string, OpenCodeV2ConversationHome>();
    const getHome = (storeName: string): OpenCodeV2ConversationHome => {
      const known = homes.get(storeName);
      if (known) return known;
      const client = createClient(storeName);
      const calls = new KeyedTransitionQueue();
      const home: OpenCodeV2ConversationHome = {
        storeName,
        connectClient: async () => {
          if (downStores.delete(storeName)) startedStores.push(storeName);
          return client;
        },
        findRunningClient: async () => (downStores.has(storeName) ? null : client),
        runSessionCall: (sessionId, call) => calls.run(sessionId, () => call(client)),
        letGoOfConversation: (_topic, sessionId) => letGo.push(`${storeName} ${sessionId}`),
        // Who is told of a failed move: openCodeV2MoveAdapter.test.ts › "picked by another topic while its own works on it".
        listAwakeTopics: () => [],
        resumeStoppedWork: async () => {},
      };
      homes.set(storeName, home);
      return home;
    };
    const conversations = new OpenCodeV2Conversations({ dataDirectory, listStores: () => ({ storeNames, unreadNames }), getHome, promptStore });
    return { conversations, getHome };
  }

  const bring = async (to: string, bot = startBot()): Promise<void> => {
    await bot.conversations.hold(root, () => bot.conversations.bring(root, bot.getHome(to), topic));
  };

  const locate = async (): Promise<string | null> => {
    const place = await startBot().conversations.locate(root);
    return place && `${place.home.storeName}${place.isArchived ? ' archived' : ''}`;
  };

  const addSession = (store: string, id: string, parentID?: string) => {
    getStore(store).sessions.push({ id, directory: os.tmpdir(), created: 1_000, title: `title of ${id}`, ...(parentID === undefined ? {} : { parentID }) });
    getStore(store).messages.set(id, [{ id: `msg_${id}_1`, type: 'user', text: `first of ${id}` }]);
    fake.syncStores();
  };

  /** A conversation with a sub-agent that had one of its own. */
  const createConversation = (store = 'work') => {
    addSession(store, root);
    addSession(store, child, root);
    addSession(store, grandchild, child);
  };

  const addTurn = (store: string, messageId: string, sessionId = root) => getStore(store).messages.get(sessionId)?.push({ id: messageId, type: 'user', text: messageId });

  const readHistory = (store: string, sessionId = root) => (getStore(store).messages.get(sessionId) ?? []).map((message) => message.id);

  const getLiveStores = () => storeNames.filter((name) => getStore(name).sessions.some((session) => session.id === root && session.archived === undefined));

  const record = (messageId: string, overrides: Partial<OpenCodePromptRecord> = {}): OpenCodePromptRecord =>
    ({ sessionId: root, messageId, text: messageId, isParked: false, isNote: false, isFromPerson: true, ...overrides });

  const wait = (store: string, messageId: string, overrides: { type?: 'synthetic' | 'compaction'; text?: string } = {}) => {
    const { text = messageId, type } = overrides;
    getStore(store).inbox.push({ id: messageId, sessionID: root, text, resume: true, ...(type ? { type } : {}), payload: { text, metadata: {} } });
  };

  test('the whole conversation arrives: sub-agents at any depth, titles, folder, history; the copy left behind is deleted', async () => {
    createConversation();
    await bring('second');
    assert.equal(await locate(), 'second');
    assert.deepEqual([getLiveStores(), getStore('work').sessions], [['second'], []]);
    const arrived = getStore('second').sessions;
    assert.deepEqual(arrived.map(({ id, parentID, title, directory, archived }) => ({ id, parentID, title, directory, archived })), [
      { id: root, parentID: undefined, title: `title of ${root}`, directory: os.tmpdir(), archived: undefined },
      { id: child, parentID: root, title: `title of ${child}`, directory: os.tmpdir(), archived: undefined },
      { id: grandchild, parentID: child, title: `title of ${grandchild}`, directory: os.tmpdir(), archived: undefined },
    ]);
    for (const id of [root, child, grandchild]) assert.deepEqual(readHistory('second', id), [`msg_${id}_1`]);
    assert.deepEqual(letGo, [`work ${root}`]);
    assert.deepEqual(fake.unhandled, []);
  });

  describe('what the provider keeps for one login', () => {
    const model = { providerID: 'openai', id: 'gpt-5.4' };
    const answer = (id: string, content: object[], native?: object) => ({ id, type: 'assistant', model, content, ...(native ? { native } : {}) });

    /** How the messages, put behind the first one of the conversation or of its sub-agent, arrive. */
    async function bringMessages(messages: Array<Record<string, unknown>>, sessionId = root): Promise<unknown[]> {
      createConversation();
      getStore('work').messages.get(sessionId)?.push(...messages);
      await bring('second');
      return (getStore('second').messages.get(sessionId) ?? []).slice(1);
    }

    for (const sessionId of [root, child]) {
      test(`encrypted reasoning and the ids of its items stay behind, the words come along (${sessionId})`, async () => {
        const state = { status: 'completed', input: { path: 'a.txt' }, content: [{ type: 'text', text: 'of the file' }] };
        const arrived = await bringMessages([answer('msg_a', [
          { type: 'reasoning', text: 'the readable summary', native: { itemId: 'rs_1', reasoningEncryptedContent: 'gAAAA' } },
          { type: 'text', text: 'words', native: { itemId: 'msg_1', phase: 'commentary' } },
          { type: 'text', text: 'more words', native: { itemId: 'msg_2' } },
          { type: 'tool', id: 'call_1', name: 'read', native: { itemId: 'fc_1', custom: true, header: '{}' }, state },
          { type: 'tool', id: 'call_2', name: 'read', native: { thoughtSignature: 'c2ln' }, state },
        ], { responseId: 'resp_1' })], sessionId);
        assert.deepEqual(arrived, [answer('msg_a', [
          { type: 'reasoning', text: 'the readable summary' },
          { type: 'text', text: 'words', native: { phase: 'commentary' } },
          { type: 'text', text: 'more words' },
          { type: 'tool', id: 'call_1', name: 'read', native: { custom: true, header: '{}' }, state },
          { type: 'tool', id: 'call_2', name: 'read', state },
        ])]);
      });
    }

    test('a thought keeps the name of the field its provider sends it in: the next request would send it in another', async () => {
      const thought = { type: 'reasoning', text: 'a thought' };
      const sealed = { reasoningOpaque: 'c2VhbGVk', reasoningDetails: [{ type: 'reasoning.encrypted', data: 'gAAAA' }] };
      const arrived = await bringMessages([answer('msg_a', [{ ...thought, native: { reasoningField: 'reasoning', ...sealed } }, { ...thought, native: sealed }])]);
      assert.deepEqual(arrived, [answer('msg_a', [{ ...thought, native: { reasoningField: 'reasoning' } }, thought])]);
    });

    test('a search the provider ran keeps its result: without it the request would be refused', async () => {
      const native = { blockType: 'web_search_tool_result', result: [{ type: 'web_search_result', url: 'https://example.com' }] };
      const search = answer('msg_a', [{ type: 'tool', id: 'srvtoolu_1', name: 'web_search', executed: true, native, state: { status: 'completed', input: {}, content: [] } }]);
      assert.deepEqual(await bringMessages([search]), [search]);
    });

    test('a compaction keeps its summary; one only the provider can read is left out, and what it stood for goes along', async () => {
      const compaction = { type: 'compaction', status: 'completed', reason: 'auto' };
      const readable = { ...compaction, id: 'msg_readable', summary: 'the summary', metadata: { keepID: 'msg_x' } };
      const arrived = await bringMessages([
        { ...readable, native: { responseId: 'resp_1' } },
        { id: 'msg_said', type: 'user', text: 'said since' },
        { ...compaction, id: 'msg_sealed', summary: '', native: { messages: [{ type: 'compaction', encrypted_content: 'gAAAA' }] } },
        { id: 'msg_last', type: 'user', text: 'the last' },
      ]);
      assert.deepEqual(arrived, [readable, { id: 'msg_said', type: 'user', text: 'said since' }, { id: 'msg_last', type: 'user', text: 'the last' }]);
    });
  });

  test('there and back with a turn on each: the older copy is replaced, every turn is there', async () => {
    createConversation();
    await bring('second');
    addTurn('second', 'msg_on_second');
    await bring('work');
    assert.deepEqual([await locate(), getLiveStores()], ['work', ['work']]);
    addTurn('work', 'msg_on_work');
    await bring('default');
    await bring('second');
    assert.deepEqual([await locate(), getLiveStores()], ['second', ['second']]);
    assert.deepEqual(readHistory('second'), [`msg_${root}_1`, 'msg_on_second', 'msg_on_work']);
    assert.equal(getStore('second').sessions.length, 3, 'its sub-agents once');
  });

  test('a deletion cut in the middle left a sub-agent with no parent there: the conversation comes back all the same', async () => {
    createConversation();
    addSession('second', child, root);
    addSession('second', grandchild, child);
    await bring('second');
    assert.deepEqual([await locate(), getLiveStores()], ['second', ['second']]);
    assert.deepEqual(getStore('second').sessions.map(({ id, parentID }) => [id, parentID]), [[root, undefined], [child, root], [grandchild, child]]);
  });

  test('a conversation that is there already is not touched; one put away there is taken out again; one no store has is left to the server', async () => {
    createConversation();
    await bring('work');
    assert.deepEqual([callCount, letGo], [0, []]);
    getStore('work').sessions[0].archived = 77;
    fake.syncStores();
    assert.equal(await locate(), 'work archived');
    await bring('work');
    assert.deepEqual([await locate(), letGo], ['work', []]);

    const { conversations, getHome } = startBot();
    assert.equal(await conversations.locate('ses_unknown'), null);
    await conversations.bring('ses_unknown', getHome('second'), topic);
    assert.deepEqual(getStore('second').sessions, []);
  });

  test('all copies put away: the one put away last is the conversation, never one that was still arriving', async () => {
    addSession('work', root);
    addSession('second', root);
    addSession('default', root);
    getStore('work').sessions[0].archived = 500;
    getStore('second').sessions[0].archived = 1;
    getStore('default').sessions[0].archived = 900;
    fake.syncStores();
    assert.equal(await locate(), 'default archived');
  });

  const breakDatabase = (name: string) => {
    const { databasePath } = getOpenCodeV2Store(dataDirectory, name);
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${databasePath}${suffix}`, { force: true });
    fs.writeFileSync(databasePath, 'not a database at all, not a database at all');
  };

  /** As another version of OpenCode may leave it. */
  const renameTable = (name: string) => {
    const database = new DatabaseSync(getOpenCodeV2Store(dataDirectory, name).databasePath);
    database.exec('ALTER TABLE session_v2 RENAME TO session_v3');
    database.close();
  };

  describe('a store that cannot be read', () => {
    test('its server is asked when it runs; a live copy elsewhere settles it; otherwise nothing is guessed', async () => {
      createConversation();
      breakDatabase('work');
      downStores.add('second');
      assert.equal(await locate(), 'work', 'the running server knows');
      downStores.add('work');
      await assert.rejects(startBot().conversations.locate(root), /cannot be read now/);
      await assert.rejects(bring('second'), /cannot be read now/);
      assert.deepEqual(getStore('second').sessions, []);

      addSession('second', root);
      assert.equal(await locate(), 'second', 'a live copy is the conversation, whatever the other store holds');
    });

    test('with tables the bot does not know: the server is started and asked, unless another store has the live copy', async () => {
      createConversation();
      addSession('second', 'ses_other');
      renameTable('work');
      renameTable('second');
      for (const name of ['work', 'second']) downStores.add(name);
      assert.equal(await locate(), 'work');
      assert.deepEqual(startedStores, ['work'], 'the first that has it ends the search');
      downStores.add('work');
      await bring('second');
      assert.deepEqual([await locate(), readHistory('second')], ['second', [`msg_${root}_1`]]);

      startedStores.length = 0;
      addSession('default', 'ses_on_default');
      downStores.add('work');
      const place = await startBot().conversations.locate('ses_on_default');
      assert.deepEqual([place?.home.storeName, startedStores], ['default', []]);
    });

    test('with none the bot can read (Node without SQLite): the server of the topic\'s own account is asked first, at a bot start it alone', async () => {
      createConversation();
      addSession('second', 'ses_other');
      addSession('default', 'ses_on_default');
      const takeDown = () => {
        for (const name of storeNames) downStores.add(name);
        startedStores.length = 0;
      };
      for (const name of storeNames) renameTable(name);
      const { conversations } = startBot();

      for (const isStartingOthers of [false, true]) {
        takeDown();
        const place = await conversations.locate(root, { firstStoreName: 'work', isStartingOthers });
        assert.deepEqual([place?.home.storeName, startedStores], ['work', ['work']], 'the others stay down');
      }
      takeDown();
      await assert.rejects(conversations.locate(root, { firstStoreName: 'second', isStartingOthers: false }), /cannot be read now/);
      assert.deepEqual(startedStores, ['second'], 'where it is stays open until the topic\'s next message');
      takeDown();
      await bring('second');
      assert.equal(startedStores[0], 'second');
      assert.deepEqual(readHistory('second'), [`msg_${root}_1`]);
    });

    test('locked for a moment: no server is started, nothing is guessed', async () => {
      createConversation();
      downStores.add('work');
      const database = new DatabaseSync(getOpenCodeV2Store(dataDirectory, 'work').databasePath);
      database.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
      try {
        await assert.rejects(startBot().conversations.locate(root), /cannot be read now/);
      } finally {
        database.exec('ROLLBACK');
        database.close();
      }
      assert.deepEqual(startedStores, []);
      assert.equal(await locate(), 'work');
    });

    test('its server says that it has none, or does not answer', async () => {
      addSession('second', child);
      breakDatabase('work');
      assert.equal(await locate(), null);
      const release = fake.failCalls(new RegExp(`^GET /api/session/${root}$`), 500);
      await assert.rejects(startBot().conversations.locate(root), /cannot be read now/);
      release();
    });

    test('an account whose files cannot be told may have it', async () => {
      unreadNames = ['third'];
      await assert.rejects(startBot().conversations.locate(root), /cannot be read now/);
      createConversation();
      assert.equal(await locate(), 'work');
    });
  });

  describe('the list of all accounts', () => {
    const list = async (directory: string | undefined = os.tmpdir()) => {
      const { conversations, unreadStoreNames } = await startBot().conversations.list(directory);
      return { listed: conversations.map(({ id, storeName }) => `${storeName} ${id}`), unreadStoreNames };
    };
    const change = (name: string, id: string, fields: Partial<FakeOpenCodeV2StoreData['sessions'][number]>) => {
      const session = getStore(name).sessions.find((entry) => entry.id === id);
      assert.ok(session);
      Object.assign(session, fields);
      fake.syncStores();
    };

    test('each conversation once, the one used last first, no sub-agents, no other folder, and no server asked', async () => {
      createConversation();
      addSession('second', 'ses_second');
      addSession('default', 'ses_default');
      addSession('default', 'ses_elsewhere');
      change('default', 'ses_elsewhere', { directory: '/home/user/elsewhere' });
      change('second', 'ses_second', { updated: 9_000 });
      change('default', 'ses_default', { updated: 5_000 });
      for (const name of storeNames) downStores.add(name);
      assert.deepEqual(await list(), { listed: ['second ses_second', 'default ses_default', `work ${root}`], unreadStoreNames: [] });
      assert.deepEqual([callCount, startedStores], [0, []]);
      const { conversations } = await startBot().conversations.list();
      assert.deepEqual(conversations.map(({ id }) => id).sort(), ['ses_default', 'ses_elsewhere', root, 'ses_second'].sort(), 'of every folder');
    });

    test('a move does not make a conversation look used just now', async () => {
      createConversation();
      addSession('second', 'ses_second');
      change('work', root, { busy: 2_000, idle: 3_000, updated: 3_000 });
      change('second', 'ses_second', { busy: 4_000, idle: 5_000, updated: 5_000 });
      await bring('default');
      const { conversations } = await startBot().conversations.list(os.tmpdir());
      assert.deepEqual(conversations.map(({ id, usedAt }) => [id, usedAt]), [['ses_second', 5_000], [root, 3_000]]);
      change('second', 'ses_second', { busy: 6_000, updated: 6_500 });
      const { conversations: withRunning } = await startBot().conversations.list(os.tmpdir());
      assert.equal(withRunning[0].usedAt, 6_500, 'a turn runs since');
    });

    test('of several copies the live one, else the one put away last: the store a pick finds it in', async () => {
      addSession('work', root);
      addSession('second', root);
      change('work', root, { archived: 500 });
      change('second', root, { archived: 900 });
      assert.deepEqual((await list()).listed, [`second ${root}`]);
      assert.equal(await locate(), 'second archived');
      change('second', root, { archived: 1 });
      assert.deepEqual((await list()).listed, [`work ${root}`]);
      addSession('default', root);
      assert.deepEqual((await list()).listed, [`default ${root}`]);
    });

    test('a store that cannot be read is named, the others are listed; what may go on there is not', async () => {
      createConversation();
      addSession('default', 'ses_default');
      addSession('default', 'ses_moved');
      change('default', 'ses_moved', { archived: 500 });
      addSession('second', 'ses_moved');
      breakDatabase('second');
      downStores.add('second');
      assert.deepEqual(await list(), { listed: ['default ses_default', `work ${root}`], unreadStoreNames: ['second'] });
      assert.deepEqual(startedStores, []);
      downStores.clear();
      const answered = await list();
      assert.deepEqual([[...answered.listed].sort(), answered.unreadStoreNames], [['default ses_default', 'second ses_moved', `work ${root}`], []], 'its running server knows');
      unreadNames = ['third'];
      assert.deepEqual((await list()).unreadStoreNames, ['third']);
    });

    test('with tables the bot does not know the server is started and asked', async () => {
      createConversation();
      renameTable('work');
      downStores.add('work');
      assert.deepEqual(await list(), { listed: [`work ${root}`], unreadStoreNames: [] });
      assert.deepEqual(startedStores, ['work']);
    });
  });

  test('what waits goes along with the bot: its messages wait for the next prompt under their ids, a report becomes a note, what was given up is gone', async () => {
    createConversation();
    promptStore.save(topic, { records: [record('msg_mine'), record('msg_elsewhere', { sessionId: 'ses_other' })], runningChildren: [] });
    promptStore.save(otherTopic, { records: [record('msg_of_other_topic')], runningChildren: [] });
    promptStore.addLeftBehind(root, 'msg_given_up');
    for (const id of ['msg_mine', 'msg_of_other_topic', 'msg_given_up']) wait('work', id);
    wait('work', 'msg_report', { type: 'synthetic', text: 'the sub-agent is done' });
    wait('work', 'msg_compaction', { type: 'compaction', text: '' });
    await bring('second');
    assert.deepEqual(getStore('work').inbox, []);
    assert.deepEqual(promptStore.load(topic).records, [
      record('msg_mine', { isParked: true }),
      record('msg_elsewhere', { sessionId: 'ses_other' }),
      record('msg_report', { text: 'the sub-agent is done', isParked: true, isNote: true, isFromPerson: false }),
    ]);
    assert.deepEqual(promptStore.load(otherTopic).records, [record('msg_of_other_topic', { isParked: true })]);
  });

  test('a report that cannot be saved stays in the inbox, and the conversation where it is', async () => {
    createConversation();
    wait('work', 'msg_report', { type: 'synthetic', text: 'the sub-agent is done' });
    const promptsFolder = path.join(dataDirectory, 'opencode2', 'prompts');
    fs.mkdirSync(path.dirname(promptsFolder), { recursive: true });
    fs.writeFileSync(promptsFolder, 'a file where the folder should be');
    await assert.rejects(bring('second'), /could not be saved/);
    assert.deepEqual([await locate(), getStore('work').inbox.map((item) => item.id)], ['work', ['msg_report']]);
    fs.rmSync(promptsFolder);
    await bring('second');
    assert.deepEqual([await locate(), promptStore.load(topic).records.map((entry) => entry.messageId)], ['second', ['msg_report']]);
  });

  test('a turn and a sub-agent that no topic follows are stopped first', async () => {
    createConversation();
    getStore('work').activeSessionIds.add(root).add(child);
    await bring('second');
    assert.deepEqual([...getStore('work').activeSessionIds], []);
    assert.equal(await locate(), 'second');
    const arrived = getStore('second').messages.get(root)?.some((message) => message.type === 'synthetic');
    assert.equal(arrived, true, 'the report of the stopped sub-agent arrives too');
  });

  const runJob = (store: string, id: string, sessionID: string) => getStore(store).jobs.push({ id, sessionID, kind: 'shell', status: 'running', command: 'yarn test' });

  test('background commands of the conversation and of its sub-agent are ended first; those of another conversation run on', async () => {
    createConversation();
    addSession('work', 'ses_other');
    runJob('work', 'job_own', root);
    runJob('work', 'job_of_child', child);
    runJob('work', 'job_other', 'ses_other');
    const from = fake.requests.length;
    await bring('second');
    const calls = fake.requests.slice(from).map(({ method, path: called }) => `${method} ${called}`);
    const lastCancel = calls.lastIndexOf('POST /api/experimental/job/job_own/cancel');
    assert.ok(lastCancel >= 0 && calls.includes('POST /api/experimental/job/job_of_child/cancel'), 'both are ended');
    assert.ok(lastCancel < calls.indexOf(`PATCH /api/session/${root}`), 'before the conversation is put away');
    assert.deepEqual(getStore('work').jobs.map((job) => job.id), ['job_other']);
    assert.deepEqual([...getStore('work').activeSessionIds], [], 'the turns their reports started are over');
    const checkIsReported = (id: string, jobID: string) => JSON.stringify(getStore('second').messages.get(id)).includes(`"jobID":"${jobID}"`);
    assert.deepEqual([checkIsReported(root, 'job_own'), checkIsReported(child, 'job_of_child')], [true, true], 'what they said last arrives');
  });

  test('a copy left behind that cannot be deleted stays put away and harms nothing', async () => {
    createConversation();
    const release = fake.failCalls(/^DELETE \/api\/session\/ses_root$/, 500, { after: 1 });
    await bring('second');
    release();
    assert.deepEqual([await locate(), getLiveStores(), getStore('work').sessions.length], ['second', ['second'], 3]);
    addTurn('second', 'msg_on_second');
    await bring('work');
    assert.deepEqual([await locate(), readHistory('work')], ['work', [`msg_${root}_1`, 'msg_on_second']]);
  });

  test('two takers at once: one after the other, one live copy with every turn', async () => {
    createConversation();
    const bot = startBot();
    const takeUp = (name: string) => bot.conversations.hold(root, async () => {
      await bot.conversations.bring(root, bot.getHome(name), topic);
      addTurn(name, `msg_on_${name}`);
    });
    await Promise.all([takeUp('second'), takeUp('default')]);
    assert.deepEqual(getLiveStores(), ['default']);
    assert.deepEqual(readHistory('default'), [`msg_${root}_1`, 'msg_on_second', 'msg_on_default']);
  });

  describe('an account gives up all its conversations', () => {
    const empty = async (bot = startBot()) => bot.conversations.bringAll(bot.getHome('work'), bot.getHome('default'));
    const listRoots = (store: string) => getStore(store).sessions.filter((session) => session.parentID === undefined && session.archived === undefined).map(({ id }) => id).sort();

    test('those no topic holds too, with their sub-agents; the other accounts keep theirs, and nothing is started for an account without any', async () => {
      createConversation();
      addSession('work', 'ses_forgotten');
      addSession('second', 'ses_second');
      await empty();
      assert.deepEqual(['default', 'work', 'second'].map(listRoots), [['ses_forgotten', root], [], ['ses_second']]);
      assert.deepEqual([child, grandchild].map((id) => readHistory('default', id)), [[`msg_${child}_1`], [`msg_${grandchild}_1`]]);
      downStores.add('work');
      await empty();
      assert.deepEqual(startedStores, []);
    });

    test('a copy an earlier move could not delete is not brought back over the conversation', async () => {
      createConversation('second');
      addTurn('second', 'msg_later');
      addSession('work', root);
      const leftover = getStore('work').sessions.find(({ id }) => id === root);
      if (leftover) leftover.archived = 5;
      fake.syncStores();
      await empty();
      assert.deepEqual([listRoots('default'), listRoots('second')], [[], [root]]);
      assert.deepEqual(readHistory('second'), [`msg_${root}_1`, 'msg_later']);
    });

    test('what a sub-agent reported and nobody has read is kept with the conversation, and is the topic\'s that comes back to it', async () => {
      createConversation();
      wait('work', 'msg_report', { type: 'synthetic', text: 'the sub-agent is done' });
      await empty();
      assert.deepEqual(getStore('default').inbox, [], 'it would start a turn no topic sees');
      const reopened = new OpenCodeV2PromptStore(dataDirectory);
      reopened.handOverKeptReports(topic, 'ses_other');
      assert.deepEqual(reopened.load(topic).records, []);
      for (const key of [topic, otherTopic]) reopened.handOverKeptReports(key, root);
      assert.deepEqual(reopened.load(topic).records.map(({ sessionId, text, isParked, isNote }) => ({ sessionId, text, isParked, isNote })), [
        { sessionId: root, text: 'the sub-agent is done', isParked: true, isNote: true },
      ]);
      assert.deepEqual(reopened.load(otherTopic).records, [], 'once');
    });

    test('a store that cannot be read: its own ends it, another\'s only where a leftover may be the conversation', async () => {
      createConversation();
      downStores.add('second');
      breakDatabase('second');
      await empty();
      assert.deepEqual(listRoots('default'), [root], 'a live copy is the conversation, whatever the other store holds');
      createConversation();
      downStores.add('work');
      breakDatabase('work');
      await assert.rejects(empty(), OpenCodeV2StoreUnreadError);
    });

    test('tables the bot does not know are read through the account\'s server', async () => {
      createConversation();
      renameTable('work');
      downStores.add('work');
      await empty();
      assert.deepEqual([startedStores, listRoots('default')], [['work'], [root]]);
    });

    test('one that cannot be moved is named and stays; asked again, the rest goes too', async () => {
      createConversation();
      const release = fake.failCalls(/^POST \/api\/experimental\/session\/import$/, 500);
      await assert.rejects(empty(), (error: unknown) => error instanceof OpenCodeV2ConversationStuckError && error.title === `title of ${root}`);
      release();
      assert.deepEqual([listRoots('work'), listRoots('default')], [[root], []]);
      await empty();
      assert.deepEqual([listRoots('work'), listRoots('default')], [[], [root]]);
    });
  });

  describe('broken off', () => {
    /** An older copy is there to be deleted, a sub-agent has one of its own, a message waits: every step has something to do. */
    function prepare(): void {
      createConversation('second');
      getStore('second').sessions[0].archived = 2_000;
      createConversation('work');
      addTurn('work', 'msg_newest');
      promptStore.save(topic, { records: [record('msg_waiting')], runningChildren: [] });
      wait('work', 'msg_waiting');
      callCount = 0;
    }

    async function countCalls(): Promise<number> {
      prepare();
      await bring('second');
      return callCount;
    }

    function reset(): void {
      for (const name of storeNames) {
        const { sessions, messages, inbox } = getStore(name);
        sessions.length = 0;
        messages.clear();
        inbox.length = 0;
      }
      fake.syncStores();
      fault = null;
    }

    const newest = [`msg_${root}_1`, 'msg_newest'];

    // Killed, the bot repairs nothing itself, so that one is taken up on every account.
    const nextStores = { killed: ['second', 'work', 'default'], refused: ['second'], answerLost: ['second', 'work'] };
    for (const kind of ['killed', 'refused', 'answerLost'] as const) {
      for (const next of nextStores[kind]) {
        test(`at any call (${kind}), then taken up on ${next}: one copy goes on, with every turn and the waiting message`, async () => {
          const total = await countCalls();
          assert.ok(total > 10, `a move has its calls: ${total}`);
          for (let at = 0; at < total; at += 1) {
            reset();
            prepare();
            fault = { at, kind };
            const label = `${kind} at call ${at} of ${total}`;
            const isBrokenOff = await bring('second').then(() => false, () => true);
            // The last call deletes the copy left behind: the conversation is there by then.
            if (kind !== 'answerLost') assert.equal(isBrokenOff, at < total - 1, label);
            fault = null;
            assert.ok(getLiveStores().length <= 1, `${label}: never two live copies`);
            const place = await startBot().conversations.locate(root);
            const { storeName = '' } = place?.home ?? {};
            assert.deepEqual(readHistory(storeName), newest, `${label}: ${storeName} is named, and has it whole`);
            for (const id of [child, grandchild]) assert.deepEqual(readHistory(storeName, id), [`msg_${id}_1`], `${label}: with its sub-agents`);
            await bring(next);
            assert.deepEqual(getLiveStores(), [next], label);
            assert.equal(await locate(), next, label);
            assert.deepEqual(readHistory(next), newest, label);
            for (const id of [child, grandchild]) assert.deepEqual(readHistory(next, id), [`msg_${id}_1`], label);
            assert.deepEqual(promptStore.load(topic).records.map((entry) => entry.messageId), ['msg_waiting'], label);
          }
        });
      }
    }

    test('the conversation goes on where it was, and what is said there arrives with the next move', async () => {
      prepare();
      const release = fake.failCalls(/^POST \/api\/experimental\/session\/import$/, 500, { after: 1, count: 1 });
      await assert.rejects(bring('second'));
      release();
      assert.deepEqual([await locate(), getStore('second').sessions], ['work', []], 'no part of a copy is left');
      addTurn('work', 'msg_said_since');
      await bring('second');
      assert.deepEqual(readHistory('second'), [...newest, 'msg_said_since']);
    });

    test('what the new account took in cannot be deleted: never two live copies, the old one is the conversation', async () => {
      prepare();
      const releases = [
        fake.failCalls(/^POST \/api\/experimental\/session\/import$/, 500, { after: 1, count: 1 }),
        fake.failCalls(/^DELETE \/api\/session\/ses_root$/, 500, { after: 1 }),
      ];
      await assert.rejects(bring('second'));
      for (const release of releases) release();
      assert.deepEqual([getLiveStores(), await locate()], [[], 'work archived']);
      await bring('work');
      assert.deepEqual([getLiveStores(), readHistory('work')], [['work'], newest]);
    });

    test('a turn that cannot be stopped: nothing is moved', async () => {
      prepare();
      getStore('work').activeSessionIds.add(root);
      const release = fake.failCalls(/^POST \/api\/session\/ses_root\/interrupt$/, 500);
      await assert.rejects(bring('second'), /its work could not be stopped/);
      release();
      assert.deepEqual([await locate(), letGo], ['work', []], 'the topic that has it awake keeps it');
      getStore('work').activeSessionIds.clear();
    });

    test('a message that cannot be taken off the inbox: nothing is moved', async () => {
      prepare();
      const release = fake.failCalls(/^DELETE \/api\/session\/ses_root\/inbox\//, 500);
      await assert.rejects(bring('second'));
      release();
      assert.deepEqual([await locate(), getStore('work').inbox.map((item) => item.id)], ['work', ['msg_waiting']]);
    });
  });
});
