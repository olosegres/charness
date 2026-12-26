/**
 * `utils/openCodePendingMoves.ts` — the OpenCode login move that waits for the end of the agent's turn: made once the turn is over,
 * replaced by a newer pick, dropped (silently or with the operator told), cancelled with a word when the topic left OpenCode, and
 * waiting again when a new turn started just before the move, told as failed when it broke off, and claimed by the usage-limit planner.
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
function createHarness() {
  let turn: OpenCodeTurnState = 'working';
  const applyOutcomes: Array<'done' | 'busy'> = [];
  const applied: OpenCodeAccountTarget[] = [];
  const cancelled: OpenCodeAccountTarget[] = [];
  const failed: Array<{ to: OpenCodeAccountTarget; reason: string }> = [];
  const sleepers: Array<() => void> = [];
  let onApply: (() => void) | null = null;
  let onRead: (() => void) | null = null;
  const moves = createPendingOpenCodeMoves({
    readTurnState: () => {
      onRead?.();
      return turn;
    },
    apply: async (_key, to) => {
      applied.push(to);
      onApply?.();
      return applyOutcomes.shift() ?? 'done';
    },
    announceCancelled: async (_key, to) => { cancelled.push(to); },
    announceFailed: async (_key, to, error) => { failed.push({ to, reason: error instanceof Error ? error.message : '' }); },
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
    applied,
    cancelled,
    failed,
    applyOutcomes,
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
