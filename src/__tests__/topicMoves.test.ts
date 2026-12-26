/**
 * @description The moves of one topic that run at the same time (`utils/topicMoves.ts`): which one carries the interrupted work on, and
 * what the others wait for. The whole of it in a running bot: `fallbackSwitchE2e.test.ts` and `fallbackSwitchOpenCodeE2e.test.ts`, the steps
 * about a pick made while the account the bot moved to is still starting.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { holdForLastPick, outrankingMoveWaitCapMs, TopicMoves } from '../utils/topicMoves';

const topic = '-1001111111111:7';
const otherTopic = '-1001111111111:8';

const createMoves = () => new TopicMoves<{ limitedAccount?: string }>(() => ({}));

/** Who begins a move: a person picks, the bot goes on by itself. */
const byPerson = { isPick: true };
const byBot = { isPick: false };

/** What `promise` has resolved to once every pending microtask ran; `waiting` while it has not. */
async function peek<T>(promise: Promise<T>): Promise<T | 'waiting'> {
  return Promise.race([promise, new Promise<'waiting'>((resolve) => { setImmediate(() => resolve('waiting')); })]);
}

describe('TopicMoves: one of several overlapping moves of a topic carries the work on', () => {
  it('a move alone leads at once', async () => {
    const move = createMoves().begin(topic, byPerson);
    assert.equal(move.checkIsAlone(), true);
    assert.equal(await peek(move.checkIsLeading()), true);
  });

  it('an older move waits for the newer one, and gives way when that one took the work over', async () => {
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    const newer = moves.begin(topic, byPerson);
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
    const older = moves.begin(topic, byPerson);
    const newer = moves.begin(topic, byPerson);
    assert.equal(older.checkIsAlone(), false);
    newer.end();
    assert.equal(older.checkIsAlone(), true);
    assert.equal(await older.checkIsLeading(), true);
  });

  it('a third move that begins during the wait is waited for too, and overtakes both', async () => {
    const moves = createMoves();
    const first = moves.begin(topic, byPerson);
    const isLeading = first.checkIsLeading();
    const second = moves.begin(topic, byPerson);
    const isLeadingAfterSecond = first.checkIsLeading();
    const third = moves.begin(topic, byPerson);
    second.end();
    assert.equal(await peek(isLeadingAfterSecond), 'waiting');
    third.takeOver();
    third.end();
    assert.equal(await isLeadingAfterSecond, false);
    assert.equal(await isLeading, true, 'asked before any newer one began');
  });

  it('a move that took over is still overtaken by a newer one that does', async () => {
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    older.takeOver();
    const newer = moves.begin(topic, byPerson);
    newer.takeOver();
    newer.end();
    assert.equal(await older.checkIsLeading(), false);
  });

  it('a newer move waits out a switch under way, a failed one too, and is told that there was one', async () => {
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    let failSwitch = (_error: Error): void => {};
    const switching = older.runSwitch(() => new Promise<void>((_resolve, reject) => { failSwitch = reject; }));
    const newer = moves.begin(topic, byPerson);
    const waited = newer.waitForSwitch();
    assert.equal(await peek(waited), 'waiting');
    failSwitch(new Error('no agent'));
    await assert.rejects(switching, /no agent/);
    assert.equal(await waited, true);
    assert.equal(await newer.waitForSwitch(), false, 'nothing under way any more');
  });

  it('a model picked during a move is known to the moves before it, not to its own or a later one', () => {
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    const pick = moves.begin(topic, byPerson);
    pick.noteModelPicked();
    const later = moves.begin(topic, byPerson);
    assert.deepEqual([older, pick, later].map((move) => move.isModelPicked), [true, false, false]);
  });

  it('a model for all topics is known to the moves of the topics it is meant for', () => {
    const moves = createMoves();
    const follower = moves.begin(topic, byPerson);
    const withOwnModel = moves.begin(otherTopic, byPerson);
    moves.noteModelPickedForAll((topicKey) => topicKey === topic);
    assert.equal(follower.isModelPicked, true);
    assert.equal(withOwnModel.isModelPicked, false);
  });

  it('what the moves tell each other lives from the first begin to the last end, per topic', () => {
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    older.shared.limitedAccount = 'work';
    const newer = moves.begin(topic, byPerson);
    assert.equal(newer.shared.limitedAccount, 'work');
    assert.equal(moves.begin(otherTopic, byPerson).shared.limitedAccount, undefined);
    older.end();
    older.end();
    assert.equal(moves.begin(topic, byPerson).shared.limitedAccount, 'work', 'the newer one is still under way');
    newer.end();
  });

  it('a move after all of them ended starts from nothing', () => {
    const moves = createMoves();
    const move = moves.begin(topic, byPerson);
    move.shared.limitedAccount = 'work';
    move.end();
    assert.equal(moves.begin(topic, byPerson).shared.limitedAccount, undefined);
  });

  it("a person's pick made while the bot still decides outranks the bot's move that began before it", async () => {
    const moves = createMoves();
    const bot = moves.begin(topic, byBot);
    const pick = moves.begin(topic, byPerson);
    const isBotLeading = bot.checkIsLeading();
    assert.equal(await peek(isBotLeading), 'waiting');
    assert.equal(await peek(pick.checkIsLeading()), true);
    pick.end();
    assert.equal(await isBotLeading, true, 'the pick changed where the topic is, the work is still the bot\'s to carry on');
  });

  it("the bot's move that begins during a person's pick waits for it all the same, and is overtaken by it", async () => {
    const moves = createMoves();
    const pick = moves.begin(topic, byPerson);
    const bot = moves.begin(topic, byBot);
    assert.equal(pick.checkIsAlone(), true, 'a pick never waits for the bot');
    assert.equal(bot.checkIsAlone(), false);
    const isBotLeading = bot.checkIsLeading();
    assert.equal(await peek(isBotLeading), 'waiting');
    pick.takeOver();
    pick.end();
    assert.equal(await isBotLeading, false);
  });

  it("the bot's move takes nothing over from a person's pick", async () => {
    const moves = createMoves();
    const pick = moves.begin(topic, byPerson);
    const bot = moves.begin(topic, byBot);
    bot.takeOver();
    assert.equal(await pick.checkIsLeading(), true);
  });

  it('a newer move of the bot outranks an older one of its own', async () => {
    const moves = createMoves();
    const older = moves.begin(topic, byBot);
    const newer = moves.begin(topic, byBot);
    assert.equal(older.checkIsAlone(), false);
    assert.equal(newer.checkIsAlone(), true);
    newer.takeOver();
    newer.end();
    assert.equal(await older.checkIsLeading(), false);
  });

  it('a move that is overtaken lets go at once of what it held, one that only waits keeps it', () => {
    const moves = createMoves();
    const bot = moves.begin(topic, byBot);
    let releases = 0;
    bot.onOvertaken(() => { releases += 1; });
    const modelPick = moves.begin(topic, byPerson);
    modelPick.noteModelPicked();
    modelPick.end();
    assert.equal(releases, 0, 'a model picked meanwhile leaves the work to the move');
    const pick = moves.begin(topic, byPerson);
    pick.takeOver();
    assert.equal(releases, 1, 'ahead of the end of the pick: its text would be refused otherwise');
    pick.takeOver();
    assert.equal(releases, 1);
    bot.onOvertaken(() => { releases += 1; });
    assert.equal(releases, 2, 'taken after it was overtaken: let go at once');
  });

  it("a pick waits out a switch of any other move, the bot's that began after it too", async () => {
    const moves = createMoves();
    const pick = moves.begin(topic, byPerson);
    const bot = moves.begin(topic, byBot);
    let endSwitch = (): void => {};
    void bot.runSwitch(() => new Promise<void>((resolve) => { endSwitch = resolve; }));
    const waited = pick.waitForSwitch();
    assert.equal(await peek(waited), 'waiting');
    endSwitch();
    assert.equal(await waited, true);
  });

  it('a place picked in the topic is known to the picks before it', () => {
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    const newer = moves.begin(topic, byPerson);
    newer.notePlacePicked();
    assert.deepEqual([older, newer].map((move) => move.isPlacePicked), [true, false]);
  });
});

describe('TopicMoves: a move that never ends', () => {
  beforeEach(() => { mock.timers.enable({ apis: ['setTimeout'] }); });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it('holds the moves it outranks only up to the cap, and is out of it from then on', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const moves = createMoves();
    const bot = moves.begin(topic, byBot);
    const stuckPick = moves.begin(topic, byPerson);
    let isLetGo = false;
    stuckPick.onOvertaken(() => { isLetGo = true; });
    const isBotLeading = bot.checkIsLeading();
    mock.timers.tick(outrankingMoveWaitCapMs - 1);
    assert.equal(await peek(isBotLeading), 'waiting', 'not before the cap');
    mock.timers.tick(1);
    assert.equal(await isBotLeading, true, 'the work goes on');
    assert.equal(warn.mock.callCount(), 1, 'the log says so');
    assert.match(String(warn.mock.calls[0]?.arguments[0]), new RegExp(topic));
    assert.equal(isLetGo, true, 'what the stuck pick held is let go of');
    assert.equal(bot.checkIsAlone(), true);

    // Come back to life, it sends no second prompt.
    assert.equal(await stuckPick.checkIsLeading(), false);
    stuckPick.end();
    bot.end();
    const next = moves.begin(topic, byBot);
    assert.equal(await peek(next.checkIsLeading()), true, 'nor is a later move held up');
  });

  it('a pick that began after the stuck one still outranks the bot, and is waited for in its own time', async () => {
    mock.method(console, 'warn', () => {});
    const moves = createMoves();
    const bot = moves.begin(topic, byBot);
    moves.begin(topic, byPerson);
    const isBotLeading = bot.checkIsLeading();
    mock.timers.tick(outrankingMoveWaitCapMs - 1);
    const livePick = moves.begin(topic, byPerson);
    mock.timers.tick(1);
    assert.equal(await peek(isBotLeading), 'waiting');
    livePick.takeOver();
    livePick.end();
    assert.equal(await isBotLeading, false);
  });

  it('one that ended in time leaves no timer to speak up later', async () => {
    const warn = mock.method(console, 'warn', () => {});
    const moves = createMoves();
    const bot = moves.begin(topic, byBot);
    const pick = moves.begin(topic, byPerson);
    const isBotLeading = bot.checkIsLeading();
    pick.end();
    assert.equal(await isBotLeading, true);
    mock.timers.tick(outrankingMoveWaitCapMs);
    assert.equal(warn.mock.callCount(), 0);
  });
});

describe('holdForLastPick: two picks of one topic made within a moment, the older one about to end the conversation', () => {
  /** The holds taken on the conversation, in order; `true` while one holds. */
  function createHolds() {
    const holds: boolean[] = [];
    const hold = () => {
      const index = holds.push(true) - 1;
      return { index, release: () => { holds[index] = false; } };
    };
    return { holds, hold };
  }

  it('with no newer pick the switch is made at once, under the hold the pick took', async () => {
    const { holds, hold } = createHolds();
    const older = createMoves().begin(topic, byPerson);
    assert.equal((await holdForLastPick(older, hold(), hold))?.index, 0);
    assert.deepEqual(holds, [true]);
  });

  it('a newer pick that took the work over: the older switch is off, and nothing holds the conversation while the newer one runs', async () => {
    const { holds, hold } = createHolds();
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    const newer = moves.begin(topic, byPerson);
    const look = holdForLastPick(older, hold(), hold);
    assert.equal(await peek(look), 'waiting');
    assert.deepEqual(holds, [false]);
    newer.takeOver();
    newer.end();
    assert.equal(await look, null);
    assert.deepEqual(holds, [false]);
  });

  it('a newer pick of another account in the same conversation carries no work on, but the older switch is off all the same', async () => {
    const { holds, hold } = createHolds();
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    const newer = moves.begin(topic, byPerson);
    const look = holdForLastPick(older, hold(), hold);
    newer.notePlacePicked();
    newer.end();
    assert.equal(await look, null);
    assert.deepEqual(holds, [false, false], 'the hold taken again is let go too');
  });

  it('one over before the look counts as well', async () => {
    const { holds, hold } = createHolds();
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    const newer = moves.begin(topic, byPerson);
    newer.notePlacePicked();
    newer.end();
    assert.equal(await holdForLastPick(older, hold(), hold), null);
    assert.deepEqual(holds, [false]);
  });

  it('a newer pick that was refused leaves the switch to the older one, under a hold taken again', async () => {
    const { holds, hold } = createHolds();
    const moves = createMoves();
    const older = moves.begin(topic, byPerson);
    const newer = moves.begin(topic, byPerson);
    const look = holdForLastPick(older, hold(), hold);
    newer.end();
    assert.equal((await look)?.index, 1);
    assert.deepEqual(holds, [false, true]);
  });
});
