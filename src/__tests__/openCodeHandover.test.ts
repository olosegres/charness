/**
 * @description The move to OpenCode 2 as the topics live it (`openCodeHandover.ts` and `utils/openCodeCarryOver.ts` over a real
 * `StateStore`): each topic begins a new conversation, and its agent is told of the one it cannot see. The adapter is a stand-in here;
 * reading a real conversation: `openCodeRecentTurns.test.ts`; the first prompt: `openCodeHandoverWiring.test.ts`; with a real bot:
 * `openCodeHandoverE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeJsonStreamAdapterName, openCodeAdapterName, terminalAdapterName } from '../adapters/adapterNames';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { createOpenCodeHandovers, type OpenCodeHandoverPorts, type OpenCodeHandovers } from '../openCodeHandover';
import { keyToString, type SessionKey } from '../sessionKey';
import { StateStore } from '../state';
import type { ConversationForHandover } from '../types';
import type { LostWorkRecord } from '../utils/lostWork';
import { removeStoreFolder } from './stateStoreTestKit';

const chatId = -1001111111111;
const topic = makeTelegramKey(chatId, 11);
const other = makeTelegramKey(chatId, 12);
const behindClaude = makeTelegramKey(chatId, 13);
const openCodeSwitch = { id: 'switch-1', signInFirst: [] };

const said = (...texts: string[]): ConversationForHandover => ({
  turns: texts.map((text, index) => ({ role: index % 2 === 0 ? 'user' as const : 'assistant' as const, text })),
  compactionSummary: null,
  model: 'openai/gpt-6.2-sol',
});

describe('openCodeHandovers: the topics when the bot moves to OpenCode 2', () => {
  let dataDir: string;
  let store: StateStore;
  let stores: StateStore[];
  /** What the running version's servers hold, by session id; an error or a promise that never ends is a conversation nobody can read. */
  let sessions: Map<string, ConversationForHandover | Error | Promise<never>>;
  let askedAccounts: Array<string | undefined>;
  let told: Array<{ topic: string; text: string }>;
  let handovers: OpenCodeHandovers;

  async function openStore(): Promise<StateStore> {
    const opened = new StateStore(dataDir, { saveDebounceMs: 5 });
    stores.push(opened);
    await opened.init();
    return opened;
  }

  const createHandovers = (overrides: Partial<OpenCodeHandoverPorts> = {}): OpenCodeHandovers => createOpenCodeHandovers({
    getState: () => store,
    getDataDirectory: () => dataDir,
    getOpenCodeAdapter: (account) => {
      askedAccounts.push(account);
      if (account === 'removed') return undefined;
      return {
        readConversationForHandover: async (_key, _workDir, sessionId) => {
          const session = await sessions.get(sessionId);
          if (session === undefined || session instanceof Error) throw session ?? new Error('no such session');
          return session;
        },
      };
    },
    getWorkDir: () => '/home/user/projects/app',
    tellTopic: (key, getText) => { told.push({ topic: keyToString(key), text: getText() }); },
    readTimeoutMs: 50,
    rereadTimeoutMs: 50,
    ...overrides,
  });

  async function change(): Promise<void> {
    await handovers.collect(openCodeSwitch.id);
    // The bot restarts on OpenCode 2 in between: only what is on the disk goes on.
    await store.flush();
    store = await openStore();
    handovers = createHandovers();
    await handovers.carryOver(openCodeSwitch);
  }

  /** The first prompt of the topic's OpenCode 2 conversation reached the agent. */
  async function begin(key: SessionKey, sessionId: string): Promise<void> {
    await store.setAgent(key, { name: openCodeAdapterName, opencodeSessionId: sessionId });
    handovers.take(key, openCodeAdapterName)?.markDelivered();
  }

  async function restart(): Promise<void> {
    await store.flush();
    store = await openStore();
    handovers = createHandovers();
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openCodeHandover-'));
    stores = [];
    store = await openStore();
    sessions = new Map();
    askedAccounts = [];
    told = [];
    handovers = createHandovers();
    await store.setAgent(topic, { name: openCodeAdapterName, opencodeSessionId: 'ses_one', openCodeProfileId: 'work', startedAt: '2026-12-01T10:00:00+00:00' });
    sessions.set('ses_one', said('Fix the login page', 'Fixed, the test is still red'));
  });

  afterEach(async () => {
    await removeStoreFolder(dataDir, stores);
  });

  it('the topic lets its conversation go, and its next prompt tells what was said, once', async () => {
    await change();

    assert.equal(store.getAgent(topic)?.opencodeSessionId, undefined);
    assert.equal(store.getAgent(topic)?.openCodeProfileId, 'work', 'its account stays');
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), true, 'it still has a conversation to go on with');
    assert.equal(handovers.getFormerModel(topic), 'openai/gpt-6.2-sol');

    const taken = handovers.take(topic, openCodeAdapterName);
    assert.match(taken?.block ?? '', /Fix the login page[^]*the test is still red/);
    taken?.markInFlight();
    assert.equal(handovers.take(topic, openCodeAdapterName), null, 'a second message at the same time carries nothing');
    taken?.release();
    assert.notEqual(handovers.take(topic, openCodeAdapterName), null, 'a write that failed leaves it for the next message');
    taken?.markDelivered();
    assert.equal(handovers.take(topic, openCodeAdapterName), null);
    await restart();
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), false, 'nor after a restart');
  });

  it('the topic is told by one line that its conversation is a new one, also after a restart', async () => {
    await change();
    assert.equal(handovers.tellTopic(topic, openCodeAdapterName), true);
    assert.equal(handovers.tellTopic(topic, openCodeAdapterName), true);
    assert.deepEqual(told, [{ topic: keyToString(topic), text: 'OpenCode 2: a new conversation. The agent got a summary of the last one.' }]);
    await restart();
    handovers.tellTopic(topic, openCodeAdapterName);
    assert.equal(told.length, 1);
  });

  it('a conversation nobody can read holds nobody up: its topic and its agent are told that it is missing', async () => {
    await store.setAgent(other, { name: openCodeAdapterName, opencodeSessionId: 'ses_two' });
    sessions.set('ses_two', new Promise<never>(() => {}));
    const { readCount, unread } = await handovers.collect(openCodeSwitch.id);
    assert.equal(readCount, 1);
    assert.deepEqual(unread, [{ key: other, account: null }]);

    await handovers.carryOver(openCodeSwitch);
    handovers.tellTopic(other, openCodeAdapterName);
    assert.equal(told[0].text, 'OpenCode 2: a new conversation. The last one could not be read — tell the agent where you were.');
    assert.match(handovers.take(other, openCodeAdapterName)?.block ?? '', /could not be read/);
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /Fix the login page/, 'the others are read all the same');
  });

  it('a conversation of an account that is gone could not be read either', async () => {
    await store.setAgent(other, { name: openCodeAdapterName, opencodeSessionId: 'ses_two', openCodeProfileId: 'removed' });
    assert.deepEqual((await handovers.collect(openCodeSwitch.id)).unread, [{ key: other, account: 'removed' }]);
  });

  describe('the second look at what could not be read', () => {
    /** How many are being read at once, and the most there were since the first look. */
    let rereadingCount: number;
    let mostAtOnce: number;
    let looks: string[];

    /** Every conversation takes `readMs`, more than the first look waits. */
    const createSlow = (readMs: number, overrides: Partial<OpenCodeHandoverPorts> = {}): OpenCodeHandovers => createHandovers({
      getOpenCodeAdapter: () => ({
        readConversationForHandover: async (_key, _workDir, sessionId) => {
          const isSecondLook = looks.includes(sessionId);
          looks.push(sessionId);
          if (isSecondLook) rereadingCount += 1;
          mostAtOnce = Math.max(mostAtOnce, rereadingCount);
          await new Promise((resolve) => { setTimeout(resolve, readMs); });
          if (isSecondLook) rereadingCount -= 1;
          return said(`said in ${sessionId}`);
        },
      }),
      readTimeoutMs: 10,
      rereadTimeoutMs: 2000,
      ...overrides,
    });

    beforeEach(async () => {
      rereadingCount = 0;
      mostAtOnce = 0;
      looks = [];
      await store.setAgent(other, { name: openCodeAdapterName, opencodeSessionId: 'ses_two' });
    });

    it('is one after another and more patient: servers that were asked for everything at once are given time', async () => {
      const { readCount, unread } = await createSlow(60).collect(openCodeSwitch.id);
      assert.deepEqual([readCount, unread], [2, []]);
      assert.equal(looks.length, 4);
      assert.equal(mostAtOnce, 1);
      await handovers.carryOver(openCodeSwitch);
      assert.match(handovers.take(other, openCodeAdapterName)?.block ?? '', /said in ses_two/);
    });

    it('leaves out an account whose server does not start, and has an end', async () => {
      const slow = createSlow(5000, { rereadTimeoutMs: 40, rereadLimitMs: 60 });
      const startedAt = Date.now();
      const { unread } = await slow.collect(openCodeSwitch.id, { deadAccounts: ['work'] });
      assert.deepEqual(unread.map(({ account }) => account).sort(), [null, 'work'].sort());
      assert.deepEqual(looks.filter((sessionId) => sessionId === 'ses_one').length, 1, 'the one on «work»');
      assert.ok(Date.now() - startedAt < 1000);
    });

    it('ends with a cancel', async () => {
      const { unread } = await createSlow(5000).collect(openCodeSwitch.id, { signal: AbortSignal.abort() });
      assert.equal(unread.length, 2);
      assert.equal(looks.length, 2);
    });
  });

  it('what was read and cannot be written is a failure, not a conversation that could not be read', async () => {
    const folder = path.join(dataDir, 'opencode2', 'handovers', openCodeSwitch.id);
    const refusing = createHandovers({
      getOpenCodeAdapter: () => ({
        readConversationForHandover: async () => {
          fs.chmodSync(folder, 0o500);
          return said('Fix the login page');
        },
      }),
    });
    try {
      await assert.rejects(refusing.collect(openCodeSwitch.id), { code: 'EACCES' });
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  });

  it('nothing was said yet: no line and nothing told, but the topic still has a conversation to go on with', async () => {
    sessions.set('ses_one', { turns: [], compactionSummary: null, model: null });
    await change();
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), true);
    assert.equal(handovers.checkHasNews(topic, openCodeAdapterName), false);
    assert.equal(handovers.tellTopic(topic, openCodeAdapterName), false);
    assert.equal(handovers.take(topic, openCodeAdapterName)?.block, null);
    assert.deepEqual(told, []);
  });

  it('what was read and is gone from the disk counts as unread', async () => {
    await change();
    fs.rmSync(path.join(dataDir, 'opencode2', 'handovers'), { recursive: true });
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /It could not be read/);
  });

  it('the model of the conversation outlives a detour through Claude, until OpenCode has begun one', async () => {
    await change();
    const taken = handovers.take(topic, claudeJsonStreamAdapterName);
    assert.match(taken?.block ?? '', /Fix the login page/);
    taken?.markDelivered();
    await store.setAgent(topic, { name: claudeJsonStreamAdapterName, claudeSessionId: 'claude-1' });
    for (const isAfterRestart of [false, true]) {
      if (isAfterRestart) await restart();
      assert.equal(handovers.getFormerModel(topic), 'openai/gpt-6.2-sol');
      assert.equal(handovers.checkIsPending(topic, claudeJsonStreamAdapterName), false, 'Claude is told once');
      assert.equal(handovers.checkHasNews(topic, openCodeAdapterName), false, 'what Claude was told comes over with the rest of its conversation');
    }
    await begin(topic, 'ses_new');
    assert.equal(handovers.getFormerModel(topic), null, 'from here the new conversation knows its own');
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), false);
  });

  it('that nobody knows the model of the conversation outlives a detour through Claude too', async () => {
    assert.equal(handovers.checkIsFormerModelUnknown(topic), false, 'nothing has changed yet');
    sessions.set('ses_one', new Promise<never>(() => {}));
    await change();
    assert.equal(handovers.checkIsFormerModelUnknown(topic), true);
    handovers.take(topic, claudeJsonStreamAdapterName)?.markDelivered();
    assert.equal(handovers.checkIsFormerModelUnknown(topic), true);
    assert.equal(handovers.checkHasNews(topic, openCodeAdapterName), false, 'Claude was told');
    handovers.take(topic, openCodeAdapterName)?.markDelivered();
    assert.equal(handovers.checkIsFormerModelUnknown(topic), false);
  });

  it('a message Claude never read, taken back by `/sleep`: the next one tells all of it', async () => {
    await change();
    const taken = handovers.take(topic, claudeJsonStreamAdapterName);
    taken?.markDelivered();
    assert.ok(taken);
    store.restoreOpenCodeHandover(topic, taken.record);
    assert.match(handovers.take(topic, claudeJsonStreamAdapterName)?.block ?? '', /Fix the login page/);
  });

  it('a topic that moves to Claude first takes it along; one that ran Claude already keeps it for OpenCode', async () => {
    await store.setAgent(behindClaude, { name: claudeJsonStreamAdapterName, claudeSessionId: 'claude-1' });
    await store.setParkedSession(behindClaude, { adapterName: openCodeAdapterName, opencodeSessionId: 'ses_parked', openCodeProfileId: 'work', parkedAt: '2026-12-01T10:00:00.000Z' });
    sessions.set('ses_parked', said('Rename the button', 'Renamed'));
    await change();

    assert.match(handovers.take(topic, claudeJsonStreamAdapterName)?.block ?? '', /Fix the login page/);
    assert.equal(handovers.tellTopic(topic, claudeJsonStreamAdapterName), false, 'the line is about OpenCode');
    assert.equal(handovers.checkIsPending(topic, terminalAdapterName), false, 'a shell is told nothing');

    assert.equal(handovers.checkIsPending(behindClaude, claudeJsonStreamAdapterName), false);
    assert.equal(store.getAgent(behindClaude)?.claudeSessionId, 'claude-1');
    assert.equal(store.getParkedSession(behindClaude)?.opencodeSessionId, undefined);
    assert.equal(store.getParkedSession(behindClaude)?.openCodeProfileId, 'work');
    assert.match(handovers.take(behindClaude, openCodeAdapterName)?.block ?? '', /Rename the button/);
  });

  it('a conversation that was let go is not told of', async () => {
    await change();
    await store.clearAgentSessionIds(topic);
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), false);
    assert.equal(handovers.getFormerModel(topic), null);
  });

  it('another conversation picked: the same; one picked for Claude leaves OpenCode the model', async () => {
    await change();
    handovers.forgetAtPick(topic, claudeJsonStreamAdapterName);
    assert.equal(handovers.take(topic, claudeJsonStreamAdapterName), null);
    assert.equal(handovers.checkHasNews(topic, openCodeAdapterName), false);
    assert.equal(handovers.getFormerModel(topic), 'openai/gpt-6.2-sol');
    handovers.forgetAtPick(topic, openCodeAdapterName);
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), false);
    assert.equal(handovers.getFormerModel(topic), null);
  });

  it('only the conversations change hands: what waits for the topic stays', async () => {
    const lostWork: LostWorkRecord = { backgroundTasks: [], scheduledJobCount: 0, hasUnreadTaskResult: false, wasTurnInFlight: true, reason: 'restarted', lostAt: 1 };
    await store.setLostWork(topic, lostWork);
    await change();
    assert.deepEqual(store.getLostWork(topic), lostWork);
  });

  it('a save that fails changes nothing, and the next try starts from the same place', async () => {
    await handovers.collect(openCodeSwitch.id);
    const before = structuredClone(store.getAgent(topic));
    const flush = store.flush.bind(store);
    store.flush = async () => { throw new Error('no space left on device'); };
    await assert.rejects(handovers.carryOver(openCodeSwitch), /no space left/);
    assert.deepEqual(store.getAgent(topic), before);
    assert.equal(store.getOpenCodeSwitch(), null);
    assert.equal(store.getOpenCodeHandover(topic), null);

    store.flush = flush;
    await handovers.carryOver(openCodeSwitch);
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /Fix the login page/);
  });

  it('what people said is for the bot\'s account alone, and goes with a change that does not happen', async () => {
    const root = path.join(dataDir, 'opencode2', 'handovers');
    await change();
    const [fileName] = fs.readdirSync(path.join(root, openCodeSwitch.id));
    assert.equal(fs.statSync(path.join(root, openCodeSwitch.id, fileName)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(root, openCodeSwitch.id)).mode & 0o777, 0o700);
    handovers.discardCollected(openCodeSwitch.id);
    assert.deepEqual(fs.readdirSync(root), []);
    await assert.rejects(handovers.collect('../../elsewhere'));
  });

  describe('at a start', () => {
    const getRoot = (): string => path.join(dataDir, 'opencode2', 'handovers');
    const listFiles = (): string[] => fs.readdirSync(path.join(getRoot(), openCodeSwitch.id));

    it('what was told goes, what is still to be told stays', async () => {
      await store.setAgent(other, { name: openCodeAdapterName, opencodeSessionId: 'ses_two' });
      sessions.set('ses_two', said('Rename the button', 'Renamed'));
      await change();
      handovers.removeToldFiles();
      assert.equal(listFiles().length, 2);

      await begin(topic, 'ses_new');
      assert.equal(listFiles().length, 2, 'the prompt may still be taken back');
      createHandovers().removeToldFiles();
      assert.equal(listFiles().length, 1);
      const taken = handovers.take(other, claudeJsonStreamAdapterName);
      assert.match(taken?.block ?? '', /Rename the button/);
      taken?.markDelivered();
      createHandovers().removeToldFiles();
      assert.deepEqual(fs.readdirSync(getRoot()), []);
    });

    it('what was read for a change that has not happened yet stays', async () => {
      await handovers.collect(openCodeSwitch.id);
      createHandovers().removeToldFiles();
      assert.equal(listFiles().length, 1);
    });

    it('a bot that never switched has nothing to clean up', () => {
      handovers.removeToldFiles();
      assert.equal(fs.existsSync(path.join(dataDir, 'opencode2')), false);
    });
  });

  it('a damaged file is named in the log without a word of what it holds', async (context) => {
    await change();
    const directory = path.join(dataDir, 'opencode2', 'handovers', openCodeSwitch.id);
    const fileName = fs.readdirSync(directory).find((name) => name.endsWith('.json')) ?? '';
    fs.writeFileSync(path.join(directory, fileName), '{"text": private words');
    const warn = context.mock.method(console, 'warn', () => {});
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /could not be read/);
    assert.equal(warn.mock.callCount(), 1);
    assert.doesNotMatch(warn.mock.calls.flatMap((call) => call.arguments).join(' '), /private/);
  });
});
