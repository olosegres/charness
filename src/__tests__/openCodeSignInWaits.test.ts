/**
 * @description A topic stopped by a lost OpenCode 2 sign-in (`openCodeSignInWaits.ts` over a real `StateStore` and the real pinned
 * notice slots): the one notice and its button, how the wait ends, and what goes on after the sign-in. What the bot does with each
 * port is a stand-in here; with a real bot and server: `openCodeV2AccountsE2e`, `openCodeV2SignInLive`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import { keyToString } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { PinnedNoticeSlots } from '../connectors/telegram/pinnedNoticeSlot';
import type { ThreadSendOutcome } from '../connectors/telegram/sendOutcome';
import { createOpenCodeSignInWaits, type OpenCodeSignInNeed, type OpenCodeSignInStanding, type OpenCodeSignInWaitPorts } from '../openCodeSignInWaits';

const chatId = -1001111111111;
const maxLooks = 20;
const first = makeTelegramKey(chatId, 11);
const second = makeTelegramKey(chatId, 12);
const otherAccount = makeTelegramKey(chatId, 14);

const promise = 'After that this topic goes on by itself.';
const firstLine = '⚠️ «Work» (OpenAI) needs signing in again.';
const idle = 'Then run /compact again.';

/** What the stand-in bot knows of the topics, and what was done in them. */
interface World {
  posts: Array<{ topic: string; text: string; messageId: number }>;
  pinned: number[];
  unpinned: number[];
  /** A notice given another text, its button kept. */
  rewritten: Array<{ messageId: number; text: string }>;
  /** A retired notice: the text it reads from now on, `null` when only its button is taken away. */
  retired: Array<{ messageId: number; text: string | null }>;
  silenced: string[];
  /** The topics that went on, and how: the agent told to continue, or the held messages sent alone. */
  goneOn: Array<{ topic: string; how: 'continue' | 'held' }>;
  /** Where a topic stands, when it is not free to go on. */
  standings: Map<string, OpenCodeSignInStanding>;
  /** When a person wrote last in a topic. */
  personWroteAtMs: Map<string, number>;
  /** What happens while the session of a topic that goes on comes up. */
  duringStart: ((topic: string) => Promise<void> | void) | null;
  /** The topics whose session does not start: they are told why. */
  notStarting: Set<string>;
  /** What happens between two looks at a topic that cannot go on yet. */
  betweenLooks: ((look: number) => Promise<void> | void) | null;
  looks: number;
  holdingMessages: Set<string>;
  /** Replaces the outcome of the next post. */
  nextSendOutcome: ThreadSendOutcome | null;
  duringSend: (() => Promise<void> | void) | null;
}

describe('openCodeSignInWaits: a topic stopped by a lost sign-in', () => {
  let dataDir = '';
  let openStores: StateStore[] = [];
  let store: StateStore;
  let slots: PinnedNoticeSlots;
  let world: World;
  let lastMessageId = 0;
  const folders: Array<{ dataDir: string; stores: StateStore[] }> = [];

  async function openStore(): Promise<StateStore> {
    const opened = new StateStore(dataDir);
    openStores.push(opened);
    await opened.init();
    return opened;
  }

  /** The module over the current store, slots and world. */
  function createModule(overrides: Partial<OpenCodeSignInWaitPorts> = {}) {
    return createOpenCodeSignInWaits({
      state: store,
      slots,
      send: async (key, text) => {
        const outcome = world.nextSendOutcome ?? { kind: 'sent', messageId: ++lastMessageId };
        world.nextSendOutcome = null;
        await world.duringSend?.();
        if (outcome.kind === 'sent') world.posts.push({ topic: keyToString(key), text, messageId: outcome.messageId });
        return outcome;
      },
      pin: async (_key, messageId) => { world.pinned.push(messageId); },
      unpin: async (_key, messageId) => { world.unpinned.push(messageId); },
      rewriteNotice: async (_key, messageId, text) => { world.rewritten.push({ messageId, text }); },
      retireNotice: async (_key, messageId, text) => { world.retired.push({ messageId, text }); },
      stopReminders: (key) => { world.silenced.push(keyToString(key)); },
      refreshIndicator: () => {},
      readStanding: (key) => world.standings.get(keyToString(key)) ?? 'free',
      checkHasHeldMessage: (key) => world.holdingMessages.has(keyToString(key)),
      checkHasPersonWritten: (key, sinceMs) => (world.personWroteAtMs.get(keyToString(key)) ?? 0) >= sinceMs,
      carryOn: async (key, claim) => {
        const topic = keyToString(key);
        await world.duringStart?.(topic);
        if (world.notStarting.has(topic)) return false;
        const wait = claim();
        if (wait !== null) world.goneOn.push({ topic, how: wait.isTurnRefused ? 'continue' : 'held' });
        return true;
      },
      sleep: async () => {
        world.looks += 1;
        // A topic that is looked at for ever must fail its test, not hang it.
        if (world.looks > maxLooks) throw new Error('the topic is still looked at');
        await world.betweenLooks?.(world.looks);
      },
      ...overrides,
    });
  }

  /** What the bot says of a refused turn on «Work», the store login's provider `openai`. */
  function need(overrides: Partial<OpenCodeSignInNeed> = {}): OpenCodeSignInNeed {
    return { provider: 'openai', account: 'work', isTurnRefused: true, getNoticeLine: async () => firstLine, promiseLine: promise, idleLine: null, ...overrides };
  }

  /** The bot after a restart: the store reread, no notice slot held. */
  async function restart() {
    await store.flush();
    store = await openStore();
    slots = new Map();
    const waits = createModule();
    waits.restore();
    return waits;
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-sign-in-wait-'));
    openStores = [];
    folders.push({ dataDir, stores: openStores });
    store = await openStore();
    slots = new Map();
    lastMessageId = 0;
    world = {
      posts: [], pinned: [], unpinned: [], rewritten: [], retired: [], silenced: [], goneOn: [], standings: new Map(), personWroteAtMs: new Map(), duringStart: null, notStarting: new Set(),
      betweenLooks: null, looks: 0, holdingMessages: new Set(), nextSendOutcome: null, duringSend: null,
    };
  });

  after(async () => {
    for (const folder of folders) await removeStoreFolder(folder.dataDir, folder.stores);
  });

  it('one pinned notice that promises to go on, however often the turn is refused, and the reminders stop', async () => {
    const waits = createModule();
    assert.equal((await waits.surface(first, need())).isPosted, true);
    assert.equal((await waits.surface(first, need())).isPosted, false);
    assert.deepEqual(world.posts.map(({ text }) => text), [`${firstLine}\n${promise}`]);
    assert.deepEqual(world.pinned, [1]);
    assert.equal(waits.checkIsWaiting(first), true);
    assert.deepEqual(world.silenced, [keyToString(first), keyToString(first)]);
    assert.equal(store.getOpenCodeSignInWait(first)?.noticeMessageId, 1);
  });

  it('a notice whose post failed is posted by the next refusal', async () => {
    const waits = createModule();
    world.nextSendOutcome = { kind: 'failed', isRetryable: true };
    assert.equal((await waits.surface(first, need())).isPosted, false);
    assert.equal(waits.checkIsWaiting(first), true);
    assert.equal((await waits.surface(first, need())).isPosted, true);
    assert.equal(world.posts.length, 1);
  });

  it('another account needed replaces the notice and the wait', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    assert.equal((await waits.surface(first, need({ account: 'home' }))).isPosted, true);
    assert.deepEqual(world.unpinned, [1]);
    assert.deepEqual(world.retired, [{ messageId: 1, text: firstLine }]);
    assert.equal(store.getOpenCodeSignInWait(first)?.account, 'home');
    assert.equal(world.posts.length, 2);
  });

  it('a notice of something else in the topic gives way to the wait', async () => {
    slots.set(keyToString(first), 90);
    const waits = createModule();
    assert.equal((await waits.surface(first, need())).isPosted, true);
    assert.deepEqual(world.unpinned, [90]);
    assert.equal(world.posts.length, 1);
  });

  // V8
  it('the sign-in makes the stopped topics of that account continue once each, and no other', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    await waits.surface(second, need());
    await waits.surface(otherAccount, need({ account: 'home' }));

    await waits.goOnAfterSignIn('openai', 'work');
    await waits.goOnAfterSignIn('openai', 'work');

    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }, { topic: keyToString(second), how: 'continue' }]);
    assert.deepEqual(world.unpinned, [1, 2]);
    // The button goes, the text stays: the topic did what it promised.
    assert.deepEqual(world.retired.map(({ text }) => text), [null, null]);
    assert.equal(waits.checkIsWaiting(otherAccount), true);
  });

  it('what ends the wait while the session comes up also keeps the bot from sending anything, and the promise goes', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    await waits.surface(second, need());
    world.duringStart = (topic) => { if (topic === keyToString(first)) waits.end(first); };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(second), how: 'continue' }]);
    assert.deepEqual(world.retired.find(({ messageId }) => messageId === 1), { messageId: 1, text: firstLine });
  });

  it('a topic taken elsewhere while the session comes up is not told to continue there', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    world.duringStart = (topic) => { world.standings.set(topic, 'left'); };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual([world.goneOn, waits.checkIsWaiting(first)], [[], false]);
    assert.deepEqual(world.retired, [{ messageId: 1, text: firstLine }]);
  });

  it('a topic held for a moment keeps its wait and goes on once it is free', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    world.standings.set(keyToString(first), 'held');
    world.betweenLooks = (look) => {
      assert.deepEqual([world.goneOn, waits.checkIsWaiting(first)], [[], true]);
      if (look === 3) world.standings.delete(keyToString(first));
    };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }]);
    assert.equal(world.looks, 3);
  });

  it('a turn of the person\'s that ran after the sign-in and was not refused is the topic at work: nothing is added to it', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    world.standings.set(keyToString(first), 'turnRuns');
    world.personWroteAtMs.set(keyToString(first), Date.now() + 1);
    world.betweenLooks = () => { world.standings.delete(keyToString(first)); };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual([world.goneOn, waits.checkIsWaiting(first)], [[], false]);
    assert.deepEqual(world.retired, [{ messageId: 1, text: null }]);
  });

  it('a turn of the bot\'s own that ran after the sign-in, as a scheduled run: the refused turn is continued behind it', async () => {
    const waits = createModule();
    // Written ahead of the sign-in: it says nothing of the turn that runs.
    world.personWroteAtMs.set(keyToString(first), Date.now() - 1);
    await waits.surface(first, need());
    world.standings.set(keyToString(first), 'turnRuns');
    world.betweenLooks = () => {
      assert.deepEqual(world.goneOn, [], 'not into the turn that runs');
      world.standings.delete(keyToString(first));
    };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual([world.goneOn, waits.checkIsWaiting(first)], [[{ topic: keyToString(first), how: 'continue' }], false]);
  });

  it('a second sign-in while the person\'s turn runs: that turn is still theirs, and nothing is added to it', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    world.standings.set(keyToString(first), 'turnRuns');
    world.betweenLooks = async (look) => {
      if (look > 1) {
        world.standings.delete(keyToString(first));
        return;
      }
      const wroteAtMs = Date.now();
      world.personWroteAtMs.set(keyToString(first), wroteAtMs);
      while (Date.now() === wroteAtMs) await new Promise((resolve) => { setImmediate(resolve); });
      await waits.goOnAfterSignIn('openai', 'work');
    };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual([world.goneOn, waits.checkIsWaiting(first)], [[], false]);
  });

  it('a turn that was still being refused as the sign-in came is continued', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    world.standings.set(keyToString(first), 'turnRuns');
    world.betweenLooks = async () => {
      await waits.surface(first, need());
      world.standings.delete(keyToString(first));
    };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }]);
  });

  it('a session that does not start ends the wait, and the notice promises no more', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    world.notStarting.add(keyToString(first));
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual([world.goneOn, waits.checkIsWaiting(first), world.looks], [[], false, 0]);
    assert.deepEqual(world.retired, [{ messageId: 1, text: firstLine }]);
  });

  it('a second sign-in while the topic still goes on after the first makes it go on once', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    let isFirstStart = true;
    world.duringStart = async () => {
      if (!isFirstStart) return;
      isFirstStart = false;
      await waits.goOnAfterSignIn('openai', 'work');
    };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }]);
  });

  it('a sign-in of another provider on the same account changes nothing', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    await waits.goOnAfterSignIn('google', 'work');
    await waits.goOnAfterSignIn('openai', undefined);
    assert.deepEqual(world.goneOn, []);
    assert.equal(waits.checkIsWaiting(first), true);
  });

  // V9, the unit half: the flow restarts a real bot
  it('a wait survives a restart: its notice is not posted again, and the sign-in ends it', async () => {
    await createModule().surface(first, need());
    const waits = await restart();
    assert.equal(waits.checkIsWaiting(first), true);
    assert.equal((await waits.surface(first, need())).isPosted, false);
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }]);
    assert.deepEqual(world.unpinned, [1]);
    assert.equal((await restart()).checkIsWaiting(first), false);
  });

  it('a restart between the sign-in and the going on does not forget it', async () => {
    const before = createModule({ carryOn: () => new Promise(() => {}) });
    await before.surface(first, need());
    await before.surface(otherAccount, need({ account: 'home' }));
    void before.goOnAfterSignIn('openai', 'work');
    const waits = await restart();
    await waits.goOnAfterRestart();
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }]);
    assert.equal(waits.checkIsWaiting(otherAccount), true);
  });

  it('a refused compaction alone: the notice promises nothing, and after the sign-in nothing is sent', async () => {
    const waits = createModule();
    await waits.surface(first, need({ isTurnRefused: false, idleLine: idle }));
    assert.deepEqual(world.posts.map(({ text }) => text), [`${firstLine}\n${idle}`]);
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual([world.goneOn, waits.checkIsWaiting(first)], [[], false]);
  });

  it('a message held back, or a turn refused, after that notice gives it the promise, once', async () => {
    const waits = createModule();
    await waits.surface(first, need({ isTurnRefused: false, idleLine: idle }));
    await waits.surface(second, need({ isTurnRefused: false, idleLine: idle }));
    world.holdingMessages.add(keyToString(first));
    await waits.surface(first, need({ isTurnRefused: false }));
    await waits.surface(first, need());
    await waits.surface(second, need());
    assert.deepEqual(world.rewritten, [{ messageId: 1, text: `${firstLine}\n${promise}` }, { messageId: 2, text: `${firstLine}\n${promise}` }]);
    assert.equal(world.posts.length, 2);
  });

  it('a message held back while that notice is on its way gives it the promise too', async () => {
    const waits = createModule();
    world.duringSend = () => { world.holdingMessages.add(keyToString(first)); };
    await waits.surface(first, need({ isTurnRefused: false, idleLine: idle }));
    assert.deepEqual(world.rewritten, [{ messageId: 1, text: `${firstLine}\n${promise}` }]);
    assert.equal(store.getOpenCodeSignInWait(first)?.isGoingOnPromised, true);
  });

  it('General\'s choice ends the wait of a topic it takes away, and is where a topic about to go on goes on', async () => {
    const waits = createModule();
    const chosen = { provider: 'openai', account: 'home' };
    await waits.surface(first, need());
    waits.followGeneral(first, chosen);
    assert.equal(waits.checkIsWaiting(first), false);

    await waits.surface(second, need());
    world.duringStart = () => { waits.followGeneral(second, chosen); };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(second), how: 'continue' }]);
  });

  it('a wait taken along by a move of the bot ends in the tick its prompt goes, unless something ended it before', async () => {
    const waits = createModule();
    assert.equal(waits.moveAlong(first, { provider: 'openai', account: 'home' }), null);
    await waits.surface(first, need());
    await waits.surface(second, need());
    const taken = waits.moveAlong(first, { provider: 'openai', account: 'home' });
    const ended = waits.moveAlong(second, { provider: 'openai', account: 'home' });
    assert.ok(taken !== null && ended !== null);
    waits.end(second);
    assert.deepEqual([waits.checkIsSame(first, taken), waits.checkIsSame(second, ended)], [true, false]);
    assert.deepEqual([waits.endSame(first, taken, 'goingOn'), waits.endSame(first, taken, 'goingOn'), waits.endSame(second, ended, 'goingOn')], [true, false, false]);
  });

  // V10
  it('a wait ended some other way unpins at once, takes the button and the promise, and nothing is continued', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    waits.end(first);
    assert.deepEqual(world.unpinned, [1]);
    assert.deepEqual(world.retired, [{ messageId: 1, text: firstLine }]);
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, []);
  });

  it('a move to another account or provider ends the wait, another model of the same provider does not', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    waits.endIfMovedAway(first, { provider: 'openai', account: 'work' });
    assert.equal(waits.checkIsWaiting(first), true);
    waits.endIfMovedAway(first, { provider: 'google', account: 'work' });
    assert.equal(waits.checkIsWaiting(first), false);
    await waits.surface(second, need());
    waits.endIfMovedAway(second, { provider: 'openai', account: undefined });
    assert.equal(waits.checkIsWaiting(second), false);
  });

  it('a wait that ends while its notice is being posted leaves no button and no promise behind', async () => {
    const waits = createModule();
    world.duringSend = () => { waits.end(first); };
    await waits.surface(first, need());
    assert.deepEqual(world.pinned, []);
    assert.deepEqual(world.retired, [{ messageId: 1, text: firstLine }]);
    assert.equal(slots.has(keyToString(first)), false);
  });

  it('the topic waits from the refusal on: a sign-in while the notice is still being worded goes on, and no notice follows', async () => {
    const waits = createModule();
    let word: (line: string) => void = () => {};
    const posting = waits.surface(first, need({ getNoticeLine: () => new Promise((resolve) => { word = resolve; }) }));
    assert.equal(waits.checkIsWaiting(first), true);
    await waits.goOnAfterSignIn('openai', 'work');
    word(firstLine);
    assert.deepEqual(await posting, { isPosted: false, noticeLine: firstLine });
    assert.deepEqual([world.posts, world.goneOn, slots.size], [[], [{ topic: keyToString(first), how: 'continue' }], 0]);
  });

  it('a turn refused while the notice of a held message is being worded is not forgotten', async () => {
    const waits = createModule();
    let word: (line: string) => void = () => {};
    const posting = waits.surface(first, need({ isTurnRefused: false, getNoticeLine: () => new Promise((resolve) => { word = resolve; }) }));
    const refused = waits.surface(first, need());
    await refused;
    word(firstLine);
    await posting;
    assert.equal(store.getOpenCodeSignInWait(first)?.isTurnRefused, true);
    assert.equal(world.posts.length, 1);
  });

  // V11
  it('a sign-in that did not work leaves the notice; the one that does continues once', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    // A cancelled or failed sign-in calls nothing; a second refusal in the same wait posts nothing.
    await waits.surface(first, need());
    assert.deepEqual(world.unpinned, []);
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }]);
  });

  // V17
  it('a topic stopped before anything was sent goes on with its held message alone, after a restart too', async () => {
    world.holdingMessages.add(keyToString(first));
    await createModule().surface(first, need({ isTurnRefused: false }));
    await createModule().surface(second, need({ isTurnRefused: false }));
    const waits = await restart();
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'held' }]);
    assert.equal(waits.checkIsWaiting(second), false);
  });

  it('a turn refused later in the same wait continues it, and a held message after it does not take that back', async () => {
    const waits = createModule();
    await waits.surface(first, need({ isTurnRefused: false }));
    await waits.surface(first, need());
    await waits.surface(first, need({ isTurnRefused: false }));
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }]);
  });

  it('the store login is an account like the others', async () => {
    const waits = createModule();
    await waits.surface(first, need({ account: undefined }));
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, []);
    await waits.goOnAfterSignIn('openai', undefined);
    assert.deepEqual(world.goneOn, [{ topic: keyToString(first), how: 'continue' }]);
  });

  it('one topic that fails to go on does not keep the others', async () => {
    const waits = createModule();
    await waits.surface(first, need());
    await waits.surface(second, need());
    world.duringStart = (topic) => { if (topic === keyToString(first)) throw new Error('the session did not start'); };
    await waits.goOnAfterSignIn('openai', 'work');
    assert.deepEqual(world.goneOn, [{ topic: keyToString(second), how: 'continue' }]);
    assert.equal(waits.checkIsWaiting(first), false);
  });

  it('a button is found by its notice, and by the topic alone while the notice has no known message', async () => {
    const waits = createModule();
    world.nextSendOutcome = { kind: 'unknown' };
    await waits.surface(second, need());
    await waits.surface(first, need());
    assert.equal(waits.getNoticedWait(first, 1)?.provider, 'openai');
    assert.equal(waits.getNoticedWait(first, 2), null);
    assert.equal(waits.getNoticedWait(second, 7)?.provider, 'openai');
    waits.end(first);
    assert.equal(waits.getNoticedWait(first, 1), null);
  });
});
