/**
 * @description The change of the OpenCode version as the topics live it (`openCodeHandover.ts` and `utils/openCodeCarryOver.ts` over a
 * real `StateStore`): which conversation each topic goes on with, on the way there, back and there again, and what its agent is told of
 * the one it cannot see. The adapters are stand-ins here; reading a real conversation: `openCodeRecentTurns.test.ts`,
 * `openCodeV2History.test.ts`; the first prompt: `openCodeHandoverWiring.test.ts`; with a real bot: `openCodeHandoverE2e.test.ts`.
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
import type { OpenCodePicks, OpenCodeSwitchRecord } from '../utils/openCodeCarryOver';
import { removeStoreFolder } from './stateStoreTestKit';

const chatId = -1001111111111;
const topic = makeTelegramKey(chatId, 11);
const other = makeTelegramKey(chatId, 12);
const behindClaude = makeTelegramKey(chatId, 13);
const there = { id: 'switch-1', runs: 2 as const, carriedAccounts: ['work'] };
const back = { id: 'switch-2', runs: 1 as const, carriedAccounts: ['work'] };

const said = (...texts: string[]): ConversationForHandover => ({
  turns: texts.map((text, index) => ({ role: index % 2 === 0 ? 'user' as const : 'assistant' as const, text })),
  compactionSummary: null,
  model: 'openai/gpt-6.2-sol',
});

describe('openCodeHandovers: the topics when the bot changes its OpenCode version', () => {
  let dataDir: string;
  let store: StateStore;
  let stores: StateStore[];
  /** What the running version's servers hold, by session id; an error or a promise that never ends is a conversation nobody can read. */
  let sessions: Map<string, ConversationForHandover | Error | Promise<never>>;
  let askedAccounts: Array<string | undefined>;
  let picks: Map<string, OpenCodePicks>;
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
    getPicks: (keyString) => ({ ...picks.get(keyString), choice: store.getTopicChoices(topicOf(keyString)).openCode }),
    restorePicks: (keyString, restored) => { picks.set(keyString, restored); },
    tellTopic: (key, getText) => { told.push({ topic: keyToString(key), text: getText() }); },
    readTimeoutMs: 50,
    ...overrides,
  });

  const topicOf = (keyString: string): SessionKey => [topic, other, behindClaude].find((key) => keyToString(key) === keyString) ?? topic;

  async function change(openCodeSwitch: OpenCodeSwitchRecord): Promise<void> {
    await handovers.collect(openCodeSwitch.id);
    // The bot restarts on the other version in between: only what is on the disk goes on.
    await store.flush();
    store = await openStore();
    handovers = createHandovers();
    await handovers.carryOver(openCodeSwitch);
  }

  /** The first prompt of the topic's conversation reached the agent, which answered in `sessionId`. */
  async function begin(key: SessionKey, sessionId: string, answered: ConversationForHandover): Promise<string | null> {
    const taken = handovers.take(key, openCodeAdapterName);
    await store.setAgent(key, { name: openCodeAdapterName, opencodeSessionId: sessionId });
    taken?.markDelivered();
    sessions.set(sessionId, answered);
    return taken?.block ?? null;
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openCodeHandover-'));
    stores = [];
    store = await openStore();
    sessions = new Map();
    askedAccounts = [];
    picks = new Map();
    told = [];
    handovers = createHandovers();
    await store.setAgent(topic, { name: openCodeAdapterName, opencodeSessionId: 'ses_one', openCodeProfileId: 'work', startedAt: '2026-12-01T10:00:00+00:00' });
    sessions.set('ses_one', said('Fix the login page', 'Fixed, the test is still red'));
  });

  afterEach(async () => {
    await removeStoreFolder(dataDir, stores);
  });

  it('there: the topic lets its conversation go, and its next prompt tells what was said, once', async () => {
    await change(there);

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
    await store.flush();
    store = await openStore();
    assert.equal(createHandovers().checkIsPending(topic, openCodeAdapterName), false, 'nor after a restart');
  });

  it('the topic is told by one line that its conversation is a new one, also after a restart', async () => {
    await change(there);
    assert.equal(handovers.tellTopicOfNewConversation(topic, openCodeAdapterName), true);
    assert.equal(handovers.tellTopic(topic, openCodeAdapterName), true);
    assert.deepEqual(told, [{ topic: keyToString(topic), text: 'OpenCode 2: a new conversation. The agent got a summary of the last one.' }]);
    await store.flush();
    store = await openStore();
    createHandovers().tellTopic(topic, openCodeAdapterName);
    assert.equal(told.length, 1);
  });

  it('a conversation nobody can read holds nobody up: its topic and its agent are told that it is missing', async () => {
    await store.setAgent(other, { name: openCodeAdapterName, opencodeSessionId: 'ses_two' });
    sessions.set('ses_two', new Promise<never>(() => {}));
    const { readCount, unread } = await handovers.collect(there.id);
    assert.equal(readCount, 1);
    assert.deepEqual(unread, [other]);

    await handovers.carryOver(there);
    handovers.tellTopic(other, openCodeAdapterName);
    assert.equal(told[0].text, 'OpenCode 2: a new conversation. The last one could not be read — tell the agent where you were.');
    assert.match(handovers.take(other, openCodeAdapterName)?.block ?? '', /could not be read/);
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /Fix the login page/, 'the others are read all the same');
  });

  it('a conversation of an account that is gone could not be read either', async () => {
    await store.setAgent(other, { name: openCodeAdapterName, opencodeSessionId: 'ses_two', openCodeProfileId: 'removed' });
    assert.deepEqual((await handovers.collect(there.id)).unread, [other]);
  });

  it('nothing was said yet: no line and nothing told, but the topic still has a conversation to go on with', async () => {
    sessions.set('ses_one', { turns: [], compactionSummary: null, model: null });
    await change(there);
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), true);
    assert.equal(handovers.checkHasNews(topic, openCodeAdapterName), false);
    assert.equal(handovers.tellTopic(topic, openCodeAdapterName), false);
    assert.equal(handovers.take(topic, openCodeAdapterName)?.block, null);
    assert.deepEqual(told, []);
  });

  it('what was read and is gone from the disk counts as unread', async () => {
    await change(there);
    fs.rmSync(path.join(dataDir, 'opencode2', 'handovers'), { recursive: true });
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /It could not be read/);
  });

  it('back: the earlier conversation again, with its account and picks, and its agent told only what was said since', async () => {
    picks.set(keyToString(topic), { model: 'openai/gpt-6.2-sol', effort: 'high' });
    await change(there);
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    picks.set(keyToString(topic), { model: 'openai/gpt-7' });
    await change(back);

    const agent = store.getAgent(topic);
    assert.equal(agent?.opencodeSessionId, 'ses_one');
    assert.equal(agent?.openCodeProfileId, 'work');
    assert.equal(agent?.startedAt, '2026-12-01T10:00:00+00:00');
    assert.equal(picks.get(keyToString(topic))?.model, 'openai/gpt-6.2-sol');
    assert.equal(picks.get(keyToString(topic))?.effort, 'high');
    const block = handovers.take(topic, openCodeAdapterName)?.block ?? '';
    assert.match(block, /And the logout page\?[^]*Done as well/);
    assert.doesNotMatch(block, /Fix the login page/, 'its own conversation has that');
    handovers.tellTopic(topic, openCodeAdapterName);
    assert.equal(told.at(-1)?.text, 'OpenCode 1 again: the earlier conversation goes on. The agent got a summary of what was said since.');
  });

  it('back, and what was said since cannot be read: the line and the agent say so', async () => {
    await change(there);
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    sessions.set('ses_new', new Error('the server is gone'));
    await change(back);
    handovers.tellTopic(topic, openCodeAdapterName);
    assert.equal(told.at(-1)?.text, 'OpenCode 1 again: the earlier conversation goes on. What was said since on OpenCode 2 is missing.');
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /could not be read/);
  });

  it('back before a word was said there: the earlier conversation goes on, and there is nothing to tell', async () => {
    await change(there);
    await change(back);
    assert.equal(store.getAgent(topic)?.opencodeSessionId, 'ses_one');
    assert.equal(store.getOpenCodeHandover(topic), null);
  });

  it('back, and the earlier conversation cannot be taken up: a new one, told as one with a part missing', async () => {
    await change(there);
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    await change(back);
    handovers.tellTopicOfNewConversation(topic, openCodeAdapterName);
    assert.match(told.at(-1)?.text ?? '', /^OpenCode 1: a new conversation\./);
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /A part of it could not be read[^]*And the logout page/);
  });

  it('there, back and there again: the second time tells the earlier conversation too', async () => {
    await change(there);
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    await change(back);
    const third = { ...there, id: 'switch-3' };
    await change(third);
    const block = handovers.take(topic, openCodeAdapterName)?.block ?? '';
    assert.match(block, /Fix the login page[^]*And the logout page\?/, 'in the order it was said, also what the way back had still to tell');
    assert.equal(store.getOpenCodeOrigin(topic)?.sessionId, 'ses_one');
  });

  describe('there, back and there again, with nobody writing in between: what the earlier conversation was still to be told', () => {
    const third = { ...there, id: 'switch-3' };
    const fourth = { ...back, id: 'switch-4' };
    beforeEach(async () => {
      await change(there);
      await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
      await change(back);
      await change(third);
    });

    it('is told when it goes on, also when nobody wrote there', async () => {
      await change(fourth);
      assert.equal(store.getAgent(topic)?.opencodeSessionId, 'ses_one');
      const block = handovers.take(topic, openCodeAdapterName)?.block ?? '';
      assert.match(block, /And the logout page\?[^]*Done as well/);
      assert.doesNotMatch(block, /Fix the login page/, 'its own conversation has that');
      handovers.tellTopic(topic, openCodeAdapterName);
      assert.match(told.at(-1)?.text ?? '', /the earlier conversation goes on\. The agent got a summary/);
    });

    it('is told ahead of what was said there', async () => {
      const block = handovers.take(topic, openCodeAdapterName)?.block ?? '';
      await begin(topic, 'ses_third', said(`${block}\n\nAnd the profile page?`, 'The profile page too'));
      await change(fourth);
      const again = handovers.take(topic, openCodeAdapterName)?.block ?? '';
      assert.match(again, /And the logout page\?[^]*And the profile page\?/);
      assert.doesNotMatch(again, /Fix the login page/);
    });

    it('that a part of it could not be read is not forgotten either', async () => {
      fs.rmSync(path.join(dataDir, 'opencode2', 'handovers', back.id), { recursive: true });
      await change(fourth);
      assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /could not be read/);
    });

    it('waits for OpenCode in a topic that runs Claude by then', async () => {
      await store.setAgent(topic, { name: claudeJsonStreamAdapterName, claudeSessionId: 'claude-1' });
      await change(fourth);
      assert.equal(store.getParkedSession(topic)?.opencodeSessionId, 'ses_one');
      assert.equal(handovers.checkIsPending(topic, claudeJsonStreamAdapterName), false);
      assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /And the logout page/);
    });
  });

  it('back, and the topic starts Claude before its first message: Claude is told all of it, and nothing is said to be missing', async () => {
    await change(there);
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    await change(back);
    const before = structuredClone(store.getOpenCodeHandover(topic));
    assert.equal(handovers.tellTopicOfNewConversation(topic, claudeJsonStreamAdapterName), false);
    assert.deepEqual(store.getOpenCodeHandover(topic), before);
    assert.doesNotMatch(handovers.take(topic, claudeJsonStreamAdapterName)?.block ?? '', /could not be read/);
  });

  it('the model of the conversation outlives a detour through Claude, until OpenCode has begun one', async () => {
    await change(there);
    handovers.take(topic, claudeJsonStreamAdapterName)?.markDelivered();
    await store.setAgent(topic, { name: claudeJsonStreamAdapterName, claudeSessionId: 'claude-1' });
    assert.equal(handovers.getFormerModel(topic), 'openai/gpt-6.2-sol');
    await store.flush();
    store = await openStore();
    assert.equal(createHandovers().getFormerModel(topic), 'openai/gpt-6.2-sol', 'also after a restart');
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    assert.equal(handovers.getFormerModel(topic), null, 'from here the new conversation knows its own');
  });

  it('nor does a conversation begun on OpenCode 2 and set aside behind Claude take the model of the one before', async () => {
    await change(there);
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    await store.setAgent(topic, { name: claudeJsonStreamAdapterName, claudeSessionId: 'claude-1' });
    await store.setParkedSession(topic, { adapterName: openCodeAdapterName, opencodeSessionId: 'ses_new', parkedAt: '2026-12-01T10:00:00.000Z' });
    assert.equal(handovers.getFormerModel(topic), null);
  });

  it('a topic that moves to Claude first takes it along; one that ran Claude already keeps it for OpenCode', async () => {
    await store.setAgent(behindClaude, { name: claudeJsonStreamAdapterName, claudeSessionId: 'claude-1' });
    await store.setParkedSession(behindClaude, { adapterName: openCodeAdapterName, opencodeSessionId: 'ses_parked', openCodeProfileId: 'work', parkedAt: '2026-12-01T10:00:00.000Z' });
    sessions.set('ses_parked', said('Rename the button', 'Renamed'));
    await change(there);

    assert.match(handovers.take(topic, claudeJsonStreamAdapterName)?.block ?? '', /Fix the login page/);
    assert.equal(handovers.tellTopic(topic, claudeJsonStreamAdapterName), false, 'the line is about OpenCode');
    assert.equal(handovers.checkIsPending(topic, terminalAdapterName), false, 'a shell is told nothing');

    assert.equal(handovers.checkIsPending(behindClaude, claudeJsonStreamAdapterName), false);
    assert.equal(store.getAgent(behindClaude)?.claudeSessionId, 'claude-1');
    assert.equal(store.getParkedSession(behindClaude)?.opencodeSessionId, undefined);
    assert.equal(store.getParkedSession(behindClaude)?.openCodeProfileId, 'work');
    assert.match(handovers.take(behindClaude, openCodeAdapterName)?.block ?? '', /Rename the button/);

    await change(back);
    assert.equal(store.getParkedSession(behindClaude)?.opencodeSessionId, 'ses_parked', 'and the way back brings it there again');
  });

  it('a conversation that was let go is not told of, nor brought back', async () => {
    await change(there);
    await store.clearAgentSessionIds(topic);
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), false);
    await change(back);
    assert.equal(store.getAgent(topic)?.opencodeSessionId, undefined);
  });

  it('another conversation picked: the same; picked for Claude, the way back still brings the OpenCode one', async () => {
    await change(there);
    await handovers.forgetAtPick(topic, claudeJsonStreamAdapterName);
    assert.equal(handovers.checkIsPending(topic, openCodeAdapterName), false);
    assert.equal(store.getOpenCodeOrigin(topic)?.sessionId, 'ses_one');
    await handovers.forgetAtPick(topic, openCodeAdapterName);
    assert.equal(store.getOpenCodeOrigin(topic), null);
  });

  it('only the conversations change hands: what waits for the topic stays', async () => {
    const lostWork: LostWorkRecord = { backgroundTasks: [], scheduledJobCount: 0, hasUnreadTaskResult: false, wasTurnInFlight: true, reason: 'restarted', lostAt: 1 };
    await store.setLostWork(topic, lostWork);
    await change(there);
    assert.deepEqual(store.getLostWork(topic), lostWork);
  });

  it('a save that fails changes nothing, and the next try starts from the same place', async () => {
    await handovers.collect(there.id);
    const before = structuredClone(store.getAgent(topic));
    const flush = store.flush.bind(store);
    store.flush = async () => { throw new Error('no space left on device'); };
    await assert.rejects(handovers.carryOver(there), /no space left/);
    assert.deepEqual(store.getAgent(topic), before);
    assert.equal(store.getOpenCodeSwitch(), null);
    assert.equal(store.getOpenCodeHandover(topic), null);

    store.flush = flush;
    await handovers.carryOver(there);
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /Fix the login page/);
  });

  it('what people said is for the bot\'s account alone, and goes once nothing needs it', async () => {
    const root = path.join(dataDir, 'opencode2', 'handovers');
    await change(there);
    const [fileName] = fs.readdirSync(path.join(root, there.id));
    assert.equal(fs.statSync(path.join(root, there.id, fileName)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(root, there.id)).mode & 0o777, 0o700);
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    await change(back);
    assert.deepEqual(fs.readdirSync(root), [back.id]);
    handovers.discardCollected(back.id);
    assert.deepEqual(fs.readdirSync(root), []);
    await assert.rejects(handovers.collect('../../elsewhere'));
  });

  describe('at a start', () => {
    const listFiles = (switchId: string): string[] => {
      const directory = path.join(dataDir, 'opencode2', 'handovers', switchId);
      return fs.existsSync(directory) ? fs.readdirSync(directory).filter((fileName) => fileName.endsWith('.json')) : [];
    };

    it('what was told goes, what is still to be told stays', async () => {
      await store.setAgent(other, { name: openCodeAdapterName, opencodeSessionId: 'ses_two' });
      sessions.set('ses_two', said('Rename the button', 'Renamed'));
      await change(there);
      assert.equal(listFiles(there.id).length, 2);
      handovers.removeToldFiles();
      assert.equal(listFiles(there.id).length, 2);

      await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
      assert.equal(listFiles(there.id).length, 2, 'the prompt may still be taken back');
      createHandovers().removeToldFiles();
      assert.equal(listFiles(there.id).length, 1);
      assert.match(handovers.take(other, openCodeAdapterName)?.block ?? '', /Rename the button/);
      handovers.take(other, openCodeAdapterName)?.markDelivered();
      createHandovers().removeToldFiles();
      assert.equal(fs.existsSync(path.join(dataDir, 'opencode2', 'handovers', there.id)), false);
    });

    it('what was read for a change that has not happened yet stays', async () => {
      await change(there);
      await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
      await handovers.collect(back.id);
      createHandovers().removeToldFiles();
      assert.deepEqual([listFiles(there.id).length, listFiles(back.id).length], [0, 1]);
      await handovers.carryOver(back);
      assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /And the logout page/);
    });

    it('what an earlier conversation is still to be told stays while the bot runs the other version', async () => {
      await change(there);
      await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
      await change(back);
      await change({ ...there, id: 'switch-3' });
      handovers.take(topic, openCodeAdapterName)?.markDelivered();
      createHandovers().removeToldFiles();
      assert.deepEqual([listFiles(back.id).length, listFiles('switch-3').length], [1, 0]);
    });

    it('a bot that never switched has nothing to clean up', () => {
      handovers.removeToldFiles();
      assert.equal(fs.existsSync(path.join(dataDir, 'opencode2')), false);
    });
  });

  it('a damaged file is named in the log without a word of what it holds', async (context) => {
    await change(there);
    const directory = path.join(dataDir, 'opencode2', 'handovers', there.id);
    const fileName = fs.readdirSync(directory).find((name) => name.endsWith('.json')) ?? '';
    fs.writeFileSync(path.join(directory, fileName), '{"text": private words');
    const warn = context.mock.method(console, 'warn', () => {});
    assert.match(handovers.take(topic, openCodeAdapterName)?.block ?? '', /could not be read/);
    assert.equal(warn.mock.callCount(), 1);
    assert.doesNotMatch(warn.mock.calls.flatMap((call) => call.arguments).join(' '), /private/);
  });

  it('the bot runs OpenCode 1 and the state says 2 (put back by hand): the earlier conversations again, a part missing once', async () => {
    await change(there);
    await begin(topic, 'ses_new', said('And the logout page?', 'Done as well'));
    await handovers.carryOver(back);
    assert.equal(store.getAgent(topic)?.opencodeSessionId, 'ses_one');
    const taken = handovers.take(topic, openCodeAdapterName);
    assert.match(taken?.block ?? '', /could not be read/);
    taken?.markDelivered();
    assert.equal(handovers.take(topic, openCodeAdapterName), null);
  });
});
