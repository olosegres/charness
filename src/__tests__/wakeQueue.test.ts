/**
 * @description The wake queue's service (`accountLoad/wakeQueue.ts`) on a fake clock: nothing admitted before it opens (a boot's waits
 * all join first, so the oldest goes first after a restart too), one entry per conversation whose waiters share the outcome, the next
 * pass at the end of an account's spacing / at a limit mark's end / on the tick, a conversation let go without a slot once it needs none,
 * a cancel, and the waiting line (once after the notice delay, again only when the count ahead changes, gone with the wait). The pass's
 * decisions themselves are `wakeAdmission.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWakeQueue, type WakeQueueConversation, type WakeSlotOutcome } from '../accountLoad/wakeQueue';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';

const spacingMs = 120_000;
const tickMs = 30_000;
const noticeAfterMs = 600_000;

/** A fake clock whose timers run when it is advanced past them, in order. */
function createFakeClock(startMs: number): { now: () => number; setTimer: (run: () => void, delayMs: number) => () => void; advance: (ms: number) => Promise<void>; pendingCount: () => number } {
  let nowMs = startMs;
  let nextId = 0;
  const timers = new Map<number, { dueMs: number; run: () => void }>();
  return {
    now: () => nowMs,
    setTimer: (run, delayMs) => {
      const id = nextId++;
      timers.set(id, { dueMs: nowMs + Math.max(0, delayMs), run });
      return () => { timers.delete(id); };
    },
    advance: async (ms) => {
      const targetMs = nowMs + ms;
      const takeNextDue = (): { dueMs: number; run: () => void } | undefined => {
        const due = [...timers.entries()].filter(([, timer]) => timer.dueMs <= targetMs).sort((a, b) => a[1].dueMs - b[1].dueMs)[0];
        if (due !== undefined) timers.delete(due[0]);
        return due?.[1];
      };
      let next = takeNextDue();
      while (next !== undefined) {
        nowMs = next.dueMs;
        next.run();
        await Promise.resolve();
        next = takeNextDue();
      }
      nowMs = targetMs;
      await Promise.resolve();
    },
    pendingCount: () => timers.size,
  };
}

interface Harness {
  clock: ReturnType<typeof createFakeClock>;
  conversations: Map<string, WakeQueueConversation>;
  admitted: Array<{ key: string; account: string; waitedMs: number }>;
  notices: Array<{ key: string; aheadCount: number }>;
  ended: string[];
  nextAccountChangeAtMs: number | null;
  queue: ReturnType<typeof createWakeQueue>;
}

function createHarness(startMs = 1_000_000): Harness {
  const clock = createFakeClock(startMs);
  const harness: Omit<Harness, 'queue'> & { queue?: Harness['queue'] } = {
    clock,
    conversations: new Map(),
    admitted: [],
    notices: [],
    ended: [],
    nextAccountChangeAtMs: null,
  };
  harness.queue = createWakeQueue({
    now: clock.now,
    readConversation: (key) => harness.conversations.get(keyToString(key)) ?? { isGoNow: true, rank: 0, candidates: [] },
    getNextAccountChangeAtMs: () => harness.nextAccountChangeAtMs,
    onAdmitted: (key, account, waitedMs) => { harness.admitted.push({ key: keyToString(key), account, waitedMs }); },
    onWaitNotice: (key, aheadCount) => { harness.notices.push({ key: keyToString(key), aheadCount }); },
    onWaitEnded: (key) => { harness.ended.push(keyToString(key)); },
    spacingMs,
    tickMs,
    noticeAfterMs,
    setTimer: clock.setTimer,
  });
  return harness as Harness;
}

function topic(threadId: number): SessionKey {
  return makeTelegramKey(-1001111111111, threadId);
}

function waitOn(harness: Harness, key: SessionKey, candidates: string[], heldSinceMs: number, rank = 0): Promise<WakeSlotOutcome> {
  harness.conversations.set(keyToString(key), { isGoNow: false, rank, candidates });
  return harness.queue.enqueue(key, { heldSinceMs });
}

describe('accountLoad/wakeQueue', () => {
  it('admits nothing before it opens; once open, the oldest wake goes first though it joined last', async () => {
    const harness = createHarness();
    const outcomes: string[] = [];
    void waitOn(harness, topic(2), ['a'], 2_000).then((outcome) => outcomes.push(`t2:${outcome.kind}`));
    void waitOn(harness, topic(1), ['a'], 1_000).then((outcome) => outcomes.push(`t1:${outcome.kind}`));
    await harness.clock.advance(5_000);
    assert.equal(harness.admitted.length, 0, 'not open yet');
    harness.queue.open(10_000);
    await harness.clock.advance(10_000);
    assert.deepEqual(harness.admitted.map((admission) => admission.key), [keyToString(topic(1))]);
    assert.deepEqual(outcomes, ['t1:admitted']);
    await harness.clock.advance(spacingMs);
    assert.deepEqual(harness.admitted.map((admission) => admission.key), [keyToString(topic(1)), keyToString(topic(2))], 'the next one when A\'s spacing ends');
    harness.queue.stop();
  });

  it('a second wake of a waiting conversation joins it: both get the one admission, the oldest moment counts', async () => {
    const harness = createHarness();
    harness.queue.open(0);
    await harness.clock.advance(0);
    const blocker = waitOn(harness, topic(9), ['a'], 0);
    await blocker;
    const first = waitOn(harness, topic(1), ['a'], 5_000);
    const second = harness.queue.enqueue(topic(1), { heldSinceMs: 3_000 });
    assert.equal(harness.queue.has(topic(1)), true);
    await harness.clock.advance(spacingMs);
    assert.deepEqual(await first, { kind: 'admitted', account: 'a' });
    assert.deepEqual(await second, { kind: 'admitted', account: 'a' });
    assert.equal(harness.admitted.filter((admission) => admission.key === keyToString(topic(1))).length, 1, 'one admission');
    assert.equal(harness.admitted[1].waitedMs, harness.clock.now() - 3_000, 'waited since the older moment');
    harness.queue.stop();
  });

  it('a wake with no account to go to is admitted at the next pass once one can take it — the tick, or the limit mark\'s end', async () => {
    const harness = createHarness();
    harness.queue.open(0);
    await harness.clock.advance(0);
    const outcome = waitOn(harness, topic(1), [], 0);
    harness.nextAccountChangeAtMs = harness.clock.now() + 45_000;
    await harness.clock.advance(tickMs);
    assert.equal(harness.admitted.length, 0, 'still nowhere to go at the tick');
    harness.conversations.set(keyToString(topic(1)), { isGoNow: false, rank: 0, candidates: ['b'] });
    await harness.clock.advance(15_000);
    assert.deepEqual(await outcome, { kind: 'admitted', account: 'b' }, 'admitted at the mark\'s end, before the next tick');
    assert.equal(harness.clock.pendingCount(), 0, 'nothing waits: no timer left');
    harness.queue.stop();
  });

  it('a requested pass admits at once (a usage poll, a mark cleared, an account usable again)', async () => {
    const harness = createHarness();
    harness.queue.open(0);
    await harness.clock.advance(0);
    const outcome = waitOn(harness, topic(1), [], 0);
    harness.conversations.set(keyToString(topic(1)), { isGoNow: false, rank: 0, candidates: ['a'] });
    harness.queue.requestPass();
    assert.deepEqual(await outcome, { kind: 'admitted', account: 'a' });
    harness.queue.stop();
  });

  it('a conversation that needs no slot any more (a person woke it) is let go without one, using no account\'s spacing', async () => {
    const harness = createHarness();
    harness.queue.open(0);
    await harness.clock.advance(0);
    const outcome = waitOn(harness, topic(1), [], 0);
    harness.conversations.set(keyToString(topic(1)), { isGoNow: true, rank: 0, candidates: [] });
    await harness.clock.advance(tickMs);
    assert.deepEqual(await outcome, { kind: 'goNow' });
    assert.equal(harness.admitted.length, 0);
    harness.queue.stop();
  });

  it('a cancel ends every waiter of the conversation with `cancelled`, and only its own', async () => {
    const harness = createHarness();
    harness.queue.open(0);
    await harness.clock.advance(0);
    const cancelled = [waitOn(harness, topic(1), [], 0), harness.queue.enqueue(topic(1), { heldSinceMs: 0 })];
    const other = waitOn(harness, topic(2), [], 0);
    harness.queue.cancel(topic(1));
    assert.deepEqual(await Promise.all(cancelled), [{ kind: 'cancelled' }, { kind: 'cancelled' }]);
    assert.equal(harness.queue.has(topic(1)), false);
    assert.equal(harness.queue.has(topic(2)), true);
    harness.queue.cancel(topic(3));
    harness.conversations.set(keyToString(topic(2)), { isGoNow: false, rank: 0, candidates: ['a'] });
    harness.queue.requestPass();
    assert.deepEqual(await other, { kind: 'admitted', account: 'a' });
    harness.queue.stop();
  });

  it('the waiting line: once after the notice delay with the count ahead, again only when that count changes, ended with the wait', async () => {
    const harness = createHarness();
    harness.queue.open(0);
    await harness.clock.advance(0);
    const first = waitOn(harness, topic(1), [], 0);
    const second = waitOn(harness, topic(2), [], 1);
    await harness.clock.advance(noticeAfterMs - tickMs);
    assert.equal(harness.notices.length, 0, 'not before the delay');
    await harness.clock.advance(tickMs);
    assert.deepEqual(harness.notices, [{ key: keyToString(topic(1)), aheadCount: 0 }, { key: keyToString(topic(2)), aheadCount: 1 }]);
    await harness.clock.advance(tickMs * 3);
    assert.equal(harness.notices.length, 2, 'an unchanged count is not told again');
    harness.conversations.set(keyToString(topic(1)), { isGoNow: false, rank: 0, candidates: ['a'] });
    await harness.clock.advance(tickMs);
    await first;
    assert.deepEqual(harness.notices.at(-1), { key: keyToString(topic(2)), aheadCount: 0 }, 'one ahead fewer');
    assert.deepEqual(harness.ended, [keyToString(topic(1))], 'the admitted one\'s line goes');
    harness.queue.cancel(topic(2));
    await second;
    assert.deepEqual(harness.ended, [keyToString(topic(1)), keyToString(topic(2))]);
    harness.queue.stop();
  });

  it('a wake that never had a line ends with none to remove', async () => {
    const harness = createHarness();
    harness.queue.open(0);
    await harness.clock.advance(0);
    await waitOn(harness, topic(1), ['a'], 0);
    assert.equal(harness.ended.length, 0);
    harness.queue.stop();
  });
});
