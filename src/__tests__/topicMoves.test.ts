/**
 * @description The moves of one topic that run at the same time (`utils/topicMoves.ts`): which one carries the interrupted work on, and
 * what the others wait for. The whole of it in a running bot: `fallbackSwitchE2e.test.ts` and `fallbackSwitchOpenCodeE2e.test.ts`, the steps
 * about a pick made while the account the bot moved to is still starting.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TopicMoves } from '../utils/topicMoves';

const topic = '-1001111111111:7';
const otherTopic = '-1001111111111:8';

const createMoves = () => new TopicMoves<{ limitedAccount?: string }>(() => ({}));

/** What `promise` has resolved to once every pending microtask ran; `waiting` while it has not. */
async function peek<T>(promise: Promise<T>): Promise<T | 'waiting'> {
  return Promise.race([promise, new Promise<'waiting'>((resolve) => { setImmediate(() => resolve('waiting')); })]);
}

describe('TopicMoves: one of several overlapping moves of a topic carries the work on', () => {
  it('a move alone leads at once', async () => {
    const move = createMoves().begin(topic);
    assert.equal(move.checkIsAlone(), true);
    assert.equal(await peek(move.checkIsLeading()), true);
  });

  it('an older move waits for the newer one, and gives way when that one took the work over', async () => {
    const moves = createMoves();
    const older = moves.begin(topic);
    const newer = moves.begin(topic);
    const isLeading = older.checkIsLeading();
    newer.takeOver();
    assert.equal(await peek(isLeading), 'waiting', 'not before the newer one is over: messages stay refused until then');
    assert.equal(await peek(newer.checkIsLeading()), true, 'the newer one waits for nobody');
    newer.end();
    assert.equal(await isLeading, false);
    assert.equal(older.checkIsAlone(), false, 'for good');
  });

  it('a newer move that failed, or only changed the model, leaves the work to the older one', async () => {
    const moves = createMoves();
    const older = moves.begin(topic);
    const newer = moves.begin(topic);
    assert.equal(older.checkIsAlone(), false);
    newer.end();
    assert.equal(older.checkIsAlone(), true);
    assert.equal(await older.checkIsLeading(), true);
  });

  it('a third move that begins during the wait is waited for too, and overtakes both', async () => {
    const moves = createMoves();
    const first = moves.begin(topic);
    const isLeading = first.checkIsLeading();
    const second = moves.begin(topic);
    const isLeadingAfterSecond = first.checkIsLeading();
    const third = moves.begin(topic);
    second.end();
    assert.equal(await peek(isLeadingAfterSecond), 'waiting');
    third.takeOver();
    third.end();
    assert.equal(await isLeadingAfterSecond, false);
    assert.equal(await isLeading, true, 'asked before any newer one began');
  });

  it('a move that took over is still overtaken by a newer one that does', async () => {
    const moves = createMoves();
    const older = moves.begin(topic);
    older.takeOver();
    const newer = moves.begin(topic);
    newer.takeOver();
    newer.end();
    assert.equal(await older.checkIsLeading(), false);
  });

  it('a newer move waits out a switch under way, a failed one too, and is told that there was one', async () => {
    const moves = createMoves();
    const older = moves.begin(topic);
    let failSwitch = (_error: Error): void => {};
    const switching = older.runSwitch(() => new Promise<void>((_resolve, reject) => { failSwitch = reject; }));
    const newer = moves.begin(topic);
    const waited = newer.waitForSwitch();
    assert.equal(await peek(waited), 'waiting');
    failSwitch(new Error('no agent'));
    await assert.rejects(switching, /no agent/);
    assert.equal(await waited, true);
    assert.equal(await newer.waitForSwitch(), false, 'nothing under way any more');
  });

  it('a model picked during a move is known to the moves before it, not to its own or a later one', () => {
    const moves = createMoves();
    const older = moves.begin(topic);
    const pick = moves.begin(topic);
    pick.noteModelPicked();
    const later = moves.begin(topic);
    assert.deepEqual([older, pick, later].map((move) => move.isModelPicked), [true, false, false]);
  });

  it('a model for all topics is known to the moves of the topics it is meant for', () => {
    const moves = createMoves();
    const follower = moves.begin(topic);
    const withOwnModel = moves.begin(otherTopic);
    moves.noteModelPickedForAll((topicKey) => topicKey === topic);
    assert.equal(follower.isModelPicked, true);
    assert.equal(withOwnModel.isModelPicked, false);
  });

  it('what the moves tell each other lives from the first begin to the last end, per topic', () => {
    const moves = createMoves();
    const older = moves.begin(topic);
    older.shared.limitedAccount = 'work';
    const newer = moves.begin(topic);
    assert.equal(newer.shared.limitedAccount, 'work');
    assert.equal(moves.begin(otherTopic).shared.limitedAccount, undefined);
    older.end();
    older.end();
    assert.equal(moves.begin(topic).shared.limitedAccount, 'work', 'the newer one is still under way');
    newer.end();
  });

  it('a move after all of them ended starts from nothing', () => {
    const moves = createMoves();
    const move = moves.begin(topic);
    move.shared.limitedAccount = 'work';
    move.end();
    assert.equal(moves.begin(topic).shared.limitedAccount, undefined);
  });
});
