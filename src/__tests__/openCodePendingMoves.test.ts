/**
 * `utils/openCodePendingMoves.ts` — the OpenCode login move that waits for the end of the agent's turn: made once the turn is over,
 * replaced by a newer pick, dropped (silently or with the operator told), cancelled with a word when the topic left OpenCode, and
 * waiting again when a new turn started just before the move, told as failed when it broke off, and claimed by the usage-limit planner.
 * Behind work the agent left running (a command, a sub-agent) with no turn under way, the topic is offered to switch now, once per
 * waiting move; the offer goes with the move it is of, and a tap makes the move without waiting for that work. A waiting move is
 * saved, and waits again after a restart of the bot.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SessionKey } from '../sessionKey';
import { createPendingOpenCodeMoves, getRungOfAccountTarget, type OpenCodeAccountTarget, type OpenCodeMoveTarget, type OpenCodeTurnState } from '../utils/openCodePendingMoves';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '7' };
const second: OpenCodeMoveTarget = { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'second' };
const third: OpenCodeMoveTarget = { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'third' };

/** A harness whose clock advances one poll per `tick()`; the turn state and the move's outcome are the test's to set. */
function createHarness(savedBefore: OpenCodeAccountTarget | null = null) {
  let turn: OpenCodeTurnState = 'working';
  const applyOutcomes: Array<'done' | 'busy'> = [];
  const applied: OpenCodeAccountTarget[] = [];
  const workIgnored: boolean[] = [];
  const offers: Array<{ to: OpenCodeAccountTarget; token: number }> = [];
  const withdrawn: number[] = [];
  let isOfferSent = true;
  const cancelled: OpenCodeAccountTarget[] = [];
  const failed: Array<{ to: OpenCodeAccountTarget; reason: string }> = [];
  const sleepers: Array<() => void> = [];
  let onApply: (() => void) | null = null;
  let onRead: (() => void) | null = null;
  /** What a restart of the bot would find. */
  let saved = savedBefore;
  const moves = createPendingOpenCodeMoves({
    readTurnState: () => {
      onRead?.();
      return turn;
    },
    apply: async (_key, to, { isWorkIgnored }) => {
      applied.push(to);
      workIgnored.push(isWorkIgnored);
      onApply?.();
      return applyOutcomes.shift() ?? 'done';
    },
    // The offer's message id is its place in the list.
    offerNow: async (_key, to, token) => {
      if (!isOfferSent) return null;
      return offers.push({ to, token }) - 1;
    },
    withdrawOffer: async (_key, messageId) => { withdrawn.push(messageId); },
    announceCancelled: async (_key, to) => { cancelled.push(to); },
    announceFailed: async (_key, to, error) => { failed.push({ to, reason: error instanceof Error ? error.message : '' }); },
    save: (_key, to) => { saved = to; },
    sleep: () => new Promise<void>((resolve) => { sleepers.push(resolve); }),
    pollMs: 1000,
    log: () => {},
  });
  /** One poll: wake every sleeper, then let the loops run to their next sleep. */
  async function tick(): Promise<void> {
    for (const wake of sleepers.splice(0)) wake();
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  return {
    moves,
    getSaved: () => saved,
    applied,
    workIgnored,
    offers,
    withdrawn,
    cancelled,
    failed,
    applyOutcomes,
    setOfferSent: (next: boolean) => { isOfferSent = next; },
    tick,
    setTurn: (next: OpenCodeTurnState) => { turn = next; },
    setOnApply: (callback: () => void) => { onApply = callback; },
    setOnRead: (callback: () => void) => { onRead = callback; },
  };
}

test('the move waits while the agent works and is made once, when the turn is over', async () => {
  const harness = createHarness();
  harness.moves.defer(key, second);
  await harness.tick();
  await harness.tick();
  assert.deepEqual(harness.applied, [], 'nothing moves mid-turn');
  assert.deepEqual(harness.moves.peek(key), second);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual(harness.applied, [second]);
  assert.equal(harness.moves.peek(key), undefined);
  await harness.tick();
  assert.deepEqual(harness.applied, [second], 'made once');
});

test('a newer pick replaces the waiting one: only the newest is made', async () => {
  const harness = createHarness();
  harness.moves.defer(key, second);
  harness.moves.defer(key, third);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual(harness.applied, [third]);
});

test('a drop forgets the move: silently, or telling the operator when asked; a drop with nothing waiting says nothing', async () => {
  const harness = createHarness();
  harness.moves.defer(key, second);
  assert.equal(await harness.moves.drop(key), true);
  assert.deepEqual(harness.cancelled, []);
  harness.moves.defer(key, third);
  assert.equal(await harness.moves.drop(key, { isAnnounced: true }), true);
  assert.deepEqual(harness.cancelled, [third]);
  assert.equal(await harness.moves.drop(key, { isAnnounced: true }), false);
  assert.deepEqual(harness.cancelled, [third]);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual(harness.applied, [], 'a dropped move is never made');
});

test('forget drops the move at once, with no await and no word: the move is gone before the caller\'s next statement and never made', async () => {
  const harness = createHarness();
  harness.moves.defer(key, second);
  assert.equal(harness.moves.forget(key), true);
  assert.equal(harness.moves.peek(key), undefined, 'gone synchronously');
  assert.equal(harness.moves.forget(key), false, 'nothing waiting any more');
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual([harness.applied, harness.cancelled], [[], []]);
});

test('the topic left OpenCode while the move waited: it is cancelled and the operator told, never made', async () => {
  const harness = createHarness();
  harness.moves.defer(key, second);
  harness.setTurn('left');
  await harness.tick();
  assert.deepEqual(harness.applied, []);
  assert.deepEqual(harness.cancelled, [second]);
  assert.equal(harness.moves.peek(key), undefined);
});

test('a turn that started just before the move: the move waits for that turn too, unless a newer pick came meanwhile', async () => {
  const harness = createHarness();
  harness.applyOutcomes.push('busy');
  harness.moves.defer(key, second);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual(harness.applied, [second]);
  assert.deepEqual(harness.moves.peek(key), second, 'waiting again');
  await harness.tick();
  assert.deepEqual(harness.applied, [second, second], 'made once the new turn is over');

  const raced = createHarness();
  raced.applyOutcomes.push('busy');
  raced.setOnApply(() => raced.moves.defer(key, third));
  raced.moves.defer(key, second);
  raced.setTurn('over');
  await raced.tick();
  assert.deepEqual(raced.moves.peek(key), third, 'the newer pick stays; the busy one is not put back over it');
});

test('a take claims the waiting move: returned once, unannounced, and the poll never makes it', async () => {
  const harness = createHarness();
  harness.moves.defer(key, second);
  assert.deepEqual(harness.moves.take(key), second);
  assert.equal(harness.moves.take(key), undefined, 'claimed once');
  assert.equal(harness.moves.peek(key), undefined);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual(harness.applied, [], 'the taken move is the taker\'s to make');
  assert.deepEqual(harness.cancelled, [], 'a take tells the operator nothing by itself');
});

test('a move that breaks off is told as failed, once, and waits no more; a later pick moves the topic', async () => {
  const harness = createHarness();
  harness.setOnApply(() => { throw new Error('the disk is full'); });
  harness.setTurn('over');
  harness.moves.defer(key, second);
  await harness.tick();
  assert.deepEqual(harness.failed, [{ to: second, reason: 'the disk is full' }]);
  assert.equal(harness.moves.peek(key), undefined);
  await harness.tick();
  assert.equal(harness.failed.length, 1);
  harness.setOnApply(() => {});
  harness.moves.defer(key, third);
  await harness.tick();
  assert.deepEqual(harness.applied, [second, third]);
  assert.equal(harness.failed.length, 1);
});

test('a look at the turn that breaks off is told too, and the move is not left waiting with nobody to make it', async () => {
  const harness = createHarness();
  harness.setOnRead(() => { throw new Error('no state'); });
  harness.moves.defer(key, second);
  await harness.tick();
  assert.deepEqual(harness.failed, [{ to: second, reason: 'no state' }]);
  assert.equal(harness.moves.peek(key), undefined);
});

test('an account nobody is signed in to, with no model yet, waits like any other, and is no rung for the limit move', async () => {
  const harness = createHarness();
  const signedOut: OpenCodeAccountTarget = { backend: 'opencode', providerId: 'openai', account: 'second', modelId: null };
  harness.moves.defer(key, signedOut);
  assert.equal(getRungOfAccountTarget(harness.moves.peek(key)), undefined);
  assert.equal(getRungOfAccountTarget(second), second);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual(harness.applied, [signedOut]);
});

test('no turn runs but a command does: the switch is offered at once, one time however long it waits, and is made when the command ends', async () => {
  const harness = createHarness();
  harness.setTurn('workLeft');
  assert.equal(await harness.moves.defer(key, second), true, 'the topic was told by the offer');
  await harness.tick();
  await harness.tick();
  assert.deepEqual(harness.offers.map((offer) => offer.to), [second]);
  assert.deepEqual([harness.applied, harness.withdrawn], [[], []]);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual([harness.applied, harness.workIgnored], [[second], [false]]);
  assert.deepEqual(harness.withdrawn, [0], 'the button goes with the move');
});

test('while a turn runs nothing is offered; the turn ends and leaves a command running: offered then', async () => {
  const harness = createHarness();
  assert.equal(await harness.moves.defer(key, second), false, 'the caller tells the topic that it waits for the turn');
  await harness.tick();
  assert.deepEqual(harness.offers, []);
  harness.setTurn('workLeft');
  await harness.tick();
  harness.setTurn('working');
  await harness.tick();
  harness.setTurn('workLeft');
  await harness.tick();
  assert.equal(harness.offers.length, 1, 'not again after every turn');
});

test('an offer that could not be sent leaves the word to the caller', async () => {
  const harness = createHarness();
  harness.setOfferSent(false);
  harness.setTurn('workLeft');
  assert.equal(await harness.moves.defer(key, second), false);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual([harness.applied, harness.withdrawn], [[second], []]);
});

test('«Switch now» makes the move without waiting for the command, once', async () => {
  const harness = createHarness();
  harness.setTurn('workLeft');
  await harness.moves.defer(key, second);
  const { token } = harness.offers[0];
  assert.equal(harness.moves.switchNow(key, token), 'made');
  assert.equal(harness.moves.switchNow(key, token), 'stale', 'a second tap');
  await harness.tick();
  assert.deepEqual([harness.applied, harness.workIgnored], [[second], [true]]);
  assert.deepEqual(harness.withdrawn, [], 'the tapped message is the button\'s to change');
});

test('«Switch now» while a turn runs again: the move waits for that turn alone, not for the command', async () => {
  const harness = createHarness();
  harness.setTurn('workLeft');
  await harness.moves.defer(key, second);
  harness.setTurn('working');
  assert.equal(harness.moves.switchNow(key, harness.offers[0].token), 'waitsForTurn');
  await harness.tick();
  assert.deepEqual(harness.applied, []);
  harness.setTurn('workLeft');
  await harness.tick();
  assert.deepEqual([harness.applied, harness.workIgnored, harness.offers.length], [[second], [true], 1]);
});

test('«Switch now» met by a turn that started just before the move: it waits for that turn, still not for the command', async () => {
  const harness = createHarness();
  harness.applyOutcomes.push('busy');
  harness.setTurn('workLeft');
  await harness.moves.defer(key, second);
  harness.moves.switchNow(key, harness.offers[0].token);
  await harness.tick();
  await harness.tick();
  assert.deepEqual([harness.applied, harness.workIgnored, harness.offers.length], [[second, second], [true, true], 1]);
});

test('«Switch now» that breaks off is told as failed', async () => {
  const harness = createHarness();
  harness.setTurn('workLeft');
  await harness.moves.defer(key, second);
  harness.setOnApply(() => { throw new Error('the disk is full'); });
  harness.moves.switchNow(key, harness.offers[0].token);
  await harness.tick();
  assert.deepEqual(harness.failed, [{ to: second, reason: 'the disk is full' }]);
});

test('however a waiting move ends, its offer is withdrawn and its button does nothing any more', async () => {
  const ends: Array<[string, (harness: ReturnType<typeof createHarness>) => unknown]> = [
    ['a newer pick', (harness) => harness.moves.defer(key, third)],
    ['taken', (harness) => harness.moves.take(key)],
    ['forgotten', (harness) => harness.moves.forget(key)],
    ['dropped', (harness) => harness.moves.drop(key)],
    ['the topic left', (harness) => harness.setTurn('left')],
  ];
  for (const [label, end] of ends) {
    const harness = createHarness();
    harness.setTurn('workLeft');
    await harness.moves.defer(key, second);
    await end(harness);
    await harness.tick();
    assert.deepEqual(harness.withdrawn, [0], label);
    assert.equal(harness.moves.switchNow(key, harness.offers[0].token), 'stale', label);
    assert.deepEqual(harness.applied, [], label);
  }
});

test('a button from before a restart of the bot never makes a move of after it', async () => {
  const before = createHarness();
  before.setTurn('workLeft');
  await before.moves.defer(key, second);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const after = createHarness();
  after.setTurn('workLeft');
  await after.moves.defer(key, third);
  assert.equal(after.moves.switchNow(key, before.offers[0].token), 'stale');
});

test('a waiting move is saved until it is made, dropped or claimed; a newer pick replaces what is saved', async () => {
  const harness = createHarness();
  harness.moves.defer(key, second);
  assert.deepEqual(harness.getSaved(), second);
  harness.moves.defer(key, third);
  assert.deepEqual(harness.getSaved(), third);
  harness.moves.take(key);
  assert.equal(harness.getSaved(), null);
  harness.moves.defer(key, second);
  harness.moves.forget(key);
  assert.equal(harness.getSaved(), null);
  harness.moves.defer(key, second);
  harness.setOnApply(() => { assert.equal(harness.getSaved(), null, 'a bot that dies during the move does not make it again'); });
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual(harness.applied, [second]);
});

test('after a restart the saved move waits again, for the turn and then for the work left running, with an offer of its own', async () => {
  const harness = createHarness();
  harness.moves.restore(key, second);
  assert.deepEqual([harness.moves.peek(key), harness.getSaved()], [second, second]);
  await harness.tick();
  assert.deepEqual([harness.applied, harness.offers], [[], []]);
  harness.setTurn('workLeft');
  await harness.tick();
  assert.deepEqual(harness.offers.map(({ to }) => to), [second]);
  harness.setTurn('over');
  await harness.tick();
  assert.deepEqual(harness.applied, [second]);
});

test('what a person does before the saved moves are back counts: a newer pick stays, and a dropped one is not saved any more', async () => {
  const harness = createHarness();
  await harness.moves.defer(key, third);
  harness.moves.restore(key, second);
  assert.deepEqual([harness.moves.peek(key), harness.getSaved()], [third, third]);

  const restarted = createHarness(second);
  restarted.moves.forget(key);
  assert.equal(restarted.getSaved(), null);
});
