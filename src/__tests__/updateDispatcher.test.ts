/**
 * @description Coverage for the dispatcher that decouples Telegram long-polling
 * intake/ACK from per-handler latency.
 *
 * The whole point is: enqueue per-thread-serial, return immediately, run the
 * real chain off the polling loop. These tests pin:
 *   - `getUpdateQueueKey` maps each update shape to its coarse `chatId:threadId`
 *     (or `global`) key (1)
 *   - same-key work runs strictly FIFO even when the first task is slower (2)
 *   - different-key work overlaps / runs concurrently (3)
 *   - `dispatch` returns before its `run` even starts (4)
 *   - a throwing `run` is isolated to `onError`, not the queue or siblings (5)
 *   - `drainIdle` resolves after outstanding settle, and times out (never
 *     hangs) when a task never settles (6)
 *
 * Each assertion fails if the feature regresses (load-bearing).
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { Message, Update, User } from 'telegraf/typings/core/types/typegram';
import {
  checkIsReadOnlyLaneCommand,
  createUpdateDispatcher,
  getUpdateQueueKey as getQueueKeyForIdentity,
  readOnlyCommandNames,
} from '../connectors/telegram/updateDispatcher';

// ── Typed fixture builders (minimal-but-complete Update shapes, no casts) ──

const sender: User = { id: 555, is_bot: false, first_name: 'Tester' };
/** The bot the dispatcher serves: `/limits@SomeBot` is addressed to it, `/limits@OtherBot` is not. */
const botIdentity = { username: 'SomeBot' };
const getUpdateQueueKey = (update: Update): string => getQueueKeyForIdentity(update, botIdentity);

/** The `bot_command` entity Telegram attaches to a typed command: `/name` or `/name@bot`, up to the first space. */
function getCommandEntities(text: string): Message.TextMessage['entities'] {
  const match = /^\/\w+(?:@\w+)?/.exec(text);
  return match ? [{ type: 'bot_command', offset: 0, length: match[0].length }] : undefined;
}

function buildMessageUpdate(chatId: number, threadId?: number, text = 'hello'): Update.MessageUpdate<Message.TextMessage> {
  const entities = getCommandEntities(text);
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: chatId, type: 'supergroup', title: 'Group', is_forum: true },
      from: sender,
      text,
      ...(entities ? { entities } : {}),
      ...(threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true }),
    },
  };
}

function buildDmMessageUpdate(chatId: number): Update {
  return {
    update_id: 2,
    message: {
      message_id: 11,
      date: 1_700_000_001,
      chat: { id: chatId, type: 'private', first_name: 'Owner' },
      from: sender,
      text: 'dm',
    },
  };
}

function buildCallbackQueryUpdate(chatId: number, threadId: number, text = 'pick one'): Update {
  return {
    update_id: 3,
    callback_query: {
      id: 'cb1',
      from: sender,
      chat_instance: 'inst',
      data: 'pick:1',
      message: {
        message_id: 12,
        date: 1_700_000_002,
        chat: { id: chatId, type: 'supergroup', title: 'Group', is_forum: true },
        message_thread_id: threadId,
        is_topic_message: true,
        text,
      },
    },
  };
}

function buildMyChatMemberUpdate(chatId: number): Update {
  return {
    update_id: 4,
    my_chat_member: {
      chat: { id: chatId, type: 'supergroup', title: 'Group', is_forum: true },
      from: sender,
      date: 1_700_000_003,
      old_chat_member: { status: 'member', user: sender },
      new_chat_member: {
        status: 'administrator',
        user: sender,
        can_be_edited: false,
        is_anonymous: false,
        can_manage_chat: true,
        can_delete_messages: true,
        can_manage_video_chats: false,
        can_restrict_members: false,
        can_promote_members: false,
        can_change_info: false,
        can_invite_users: true,
      },
    },
  };
}

function buildNoChatUpdate(): Update {
  return {
    update_id: 5,
    inline_query: { id: 'iq1', from: sender, query: 'search', offset: '' },
  };
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ── (1) getUpdateQueueKey ──────────────────────────────────────────────────

test('getUpdateQueueKey: message in a forum topic → "<chatId>:<threadId>"', () => {
  assert.equal(getUpdateQueueKey(buildMessageUpdate(-100, 42)), '-100:42');
});

test('only limits, status, whoami and help are allowlisted for the read-only lane', () => {
  assert.deepEqual([...readOnlyCommandNames].sort(), ['help', 'limits', 'status', 'whoami']);
});

test('getUpdateQueueKey: bare read-only commands use the topic read-only lane', () => {
  // `/limits ` — the router reads no argument from it, so it is as bare as `/limits`.
  for (const text of ['/limits', '/limits@SomeBot', '/limits@somebot', '/status', '/whoami', '/help', '/limits ']) {
    assert.equal(getUpdateQueueKey(buildMessageUpdate(-100, 5, text)), '-100:5:readOnly', text);
  }
});

test('getUpdateQueueKey: arguments, other commands, prompts, captions and taps stay in the normal queue', () => {
  for (const text of [
    '/limits switch x', '/limits@SomeBot rebuild', '/limits\nclear', '/status now',
    '/compact', '/sleep', '/todo', '/topic_status', '/trace', '/limits_autoswitch', 'hello /limits', '/limits@',
  ]) {
    assert.equal(getUpdateQueueKey(buildMessageUpdate(-100, 5, text)), '-100:5', text);
  }

  const { update_id, message: { text: _text, ...message } } = buildMessageUpdate(-100, 5);
  assert.equal(getUpdateQueueKey({
    update_id,
    message: { ...message, photo: [{ file_id: 'photo', file_unique_id: 'unique', width: 10, height: 10 }], caption: '/limits' },
  }), '-100:5', 'photo caption');
  assert.equal(getUpdateQueueKey(buildCallbackQueryUpdate(-100, 5, '/limits')), '-100:5', 'callback query');
});

test('getUpdateQueueKey: the lane follows the bot\'s own command recognition — what it does not run as a command stays in the normal queue', () => {
  // Somebody else's `/limits`, forwarded into the topic: the text handler forwards it to the agent as a prompt, so it
  // must wait in the topic's queue behind a running `/compact` like any prompt.
  const forwarded = buildMessageUpdate(-100, 5, '/limits');
  const forwardedUpdate: Update = {
    update_id: forwarded.update_id,
    message: { ...forwarded.message, forward_origin: { type: 'user', sender_user: sender } },
  };
  assert.equal(getUpdateQueueKey(forwardedUpdate), '-100:5', 'forwarded /limits');
  // A command the bot is not addressed by is ignored (it falls through), not a read-only command of this bot.
  assert.equal(getUpdateQueueKey(buildMessageUpdate(-100, 5, '/limits@OtherBot')), '-100:5', '/limits@OtherBot');
  // Without the `bot_command` entity Telegram attaches to a typed command the text is prose.
  const { entities: _entities, ...unmarked } = buildMessageUpdate(-100, 5, '/limits').message;
  assert.equal(getUpdateQueueKey({ update_id: 1, message: unmarked }), '-100:5', '/limits without its command entity');
  // The bot's username is unknown (not resolved yet): a command addressed to it by name is not recognised.
  assert.equal(getQueueKeyForIdentity(buildMessageUpdate(-100, 5, '/limits@SomeBot'), {}), '-100:5', 'unknown bot username');
});

test('checkIsReadOnlyLaneCommand: only an argument-less command of the closed list', () => {
  for (const name of readOnlyCommandNames) {
    assert.equal(checkIsReadOnlyLaneCommand({ name, args: [], argsText: '' }), true, `/${name}`);
    assert.equal(checkIsReadOnlyLaneCommand({ name, args: ['x'], argsText: 'x' }), false, `/${name} x`);
  }
  assert.equal(checkIsReadOnlyLaneCommand({ name: 'compact', args: [], argsText: '' }), false, '/compact');
});

test('getUpdateQueueKey: DM message with no thread → "<chatId>:0"', () => {
  assert.equal(getUpdateQueueKey(buildDmMessageUpdate(777)), '777:0');
});

test('getUpdateQueueKey: callback_query keys off its inner message', () => {
  assert.equal(getUpdateQueueKey(buildCallbackQueryUpdate(-100, 7)), '-100:7');
});

test('getUpdateQueueKey: my_chat_member → "<chatId>:0" (chat, no thread)', () => {
  assert.equal(getUpdateQueueKey(buildMyChatMemberUpdate(-100)), '-100:0');
});

test('getUpdateQueueKey: update with no chat → "global"', () => {
  assert.equal(getUpdateQueueKey(buildNoChatUpdate()), 'global');
});

// ── (2) Ordering: same key runs strictly FIFO even when the first is slower ──

test('same-key dispatches run strictly FIFO even when the first task is slower', async () => {
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey });
  const events: string[] = [];
  const sameKey = buildMessageUpdate(-100, 42);

  dispatcher.dispatch(sameKey, async () => {
    events.push('1:start');
    await delay(30); // first is the SLOW one
    events.push('1:end');
  });
  dispatcher.dispatch(sameKey, async () => {
    events.push('2:start');
    events.push('2:end');
  });

  await dispatcher.drainIdle(1000);

  assert.deepEqual(events, ['1:start', '1:end', '2:start', '2:end']);
});

// ── (3) Parallelism: different keys overlap ─────────────────────────────────

test('different-key dispatches run concurrently (second starts before first ends)', async () => {
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey });
  let releaseFirst: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let firstDone = false;
  let secondRan = false;

  dispatcher.dispatch(buildMessageUpdate(-100, 1), async () => {
    await firstGate; // key A blocks until released
    firstDone = true;
  });
  dispatcher.dispatch(buildMessageUpdate(-100, 2), async () => {
    secondRan = true; // key B must not be gated behind key A
  });

  // Let microtasks flush; key B (different key) should have run while A is gated.
  await delay(10);
  assert.equal(secondRan, true, 'second key must run while the first is still blocked');
  assert.equal(firstDone, false, 'first key is still gated, proving they overlap');

  releaseFirst();
  await dispatcher.drainIdle(1000);
  assert.equal(firstDone, true);
});

test('read-only commands run in FIFO order while the normal queue of the same topic is blocked', async () => {
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey });
  const events: string[] = [];
  let releaseLimits = () => {};
  const limitsGate = new Promise<void>((resolve) => { releaseLimits = resolve; });
  const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

  dispatcher.dispatch(buildMessageUpdate(-100, 5, '/compact'), () => {
    events.push('compact:start');
    return new Promise<void>(() => {});
  });
  dispatcher.dispatch(buildMessageUpdate(-100, 5, '/limits'), async () => {
    events.push('limits:start');
    await limitsGate;
    events.push('limits:end');
  });
  dispatcher.dispatch(buildMessageUpdate(-100, 5, '/help'), async () => {
    events.push('help');
  });
  dispatcher.dispatch(buildMessageUpdate(-100, 5), async () => {
    events.push('prompt');
  });

  await nextTick();
  assert.deepEqual(events, ['compact:start', 'limits:start']);
  releaseLimits();
  await nextTick();
  assert.deepEqual(events, ['compact:start', 'limits:start', 'limits:end', 'help']);
});

// ── (4) dispatch returns immediately, does not await run ────────────────────

test('dispatch returns synchronously and does not await run', async () => {
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey });
  let started = false;

  const returnValue = dispatcher.dispatch(buildMessageUpdate(-100, 1), async () => {
    started = true;
    await delay(50);
  });

  // dispatch returns void, and run has not even begun on the same tick.
  assert.equal(returnValue, undefined);
  assert.equal(started, false, 'run must not start synchronously inside dispatch');
  assert.equal(dispatcher.size(), 1, 'task is outstanding immediately');

  await dispatcher.drainIdle(1000);
  assert.equal(started, true);
});

// ── (5) A throwing run is isolated to onError; queue + siblings keep running ─

test('a throwing run routes to onError without breaking its queue or siblings', async () => {
  const errors: unknown[] = [];
  const dispatcher = createUpdateDispatcher({
    getKey: getUpdateQueueKey,
    onError: (error) => { errors.push(error); },
  });
  const keyA = buildMessageUpdate(-100, 1);
  const keyB = buildMessageUpdate(-200, 1);
  let sameQueueAfterThrowRan = false;
  let siblingRan = false;

  dispatcher.dispatch(keyA, async () => {
    throw new Error('boom');
  });
  dispatcher.dispatch(keyA, async () => {
    sameQueueAfterThrowRan = true; // same key, AFTER the throw → must still run
  });
  dispatcher.dispatch(keyB, async () => {
    siblingRan = true; // different key → unaffected
  });

  await dispatcher.drainIdle(1000);

  assert.equal(errors.length, 1, 'the thrown error must reach onError');
  assert.ok(errors[0] instanceof Error && errors[0].message === 'boom');
  assert.equal(sameQueueAfterThrowRan, true, 'a throw must not wedge its own queue');
  assert.equal(siblingRan, true, 'a throw must not affect a sibling key');
  assert.equal(dispatcher.size(), 0, 'all tasks settled (even the thrown one)');
});

// ── (6) drainIdle resolves after settle; times out without hanging ──────────

test('drainIdle resolves once all outstanding work settles', async () => {
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey });
  let done = 0;

  dispatcher.dispatch(buildMessageUpdate(-100, 1), async () => { await delay(20); done += 1; });
  dispatcher.dispatch(buildMessageUpdate(-200, 1), async () => { await delay(20); done += 1; });
  assert.equal(dispatcher.size(), 2);

  await dispatcher.drainIdle(1000);

  assert.equal(done, 2, 'both tasks completed before drainIdle resolved');
  assert.equal(dispatcher.size(), 0);
});

test('drainIdle times out (does not hang) when a task never settles', async () => {
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey });
  let release: () => void = () => {};
  const stuck = new Promise<void>((resolve) => { release = resolve; });

  dispatcher.dispatch(buildMessageUpdate(-100, 1), () => stuck);

  const timeoutMs = 30;
  const start = Date.now();
  await dispatcher.drainIdle(timeoutMs);
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 300, `drainIdle should return near the timeout, got ${elapsed}ms`);
  assert.equal(dispatcher.size(), 1, 'the stuck task is still outstanding — drain timed out, did not wait it out');

  // Clean up the orphan so node:test doesn't flag a pending promise.
  release();
  await dispatcher.drainIdle(1000);
});

// ── (7) The stop: what has not begun never begins, and is handed back ───────

test('close hands back the updates that have not begun, in the order they came, and none of them begins any more', async () => {
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey });
  const begun: string[] = [];
  let endSlow: () => void = () => {};
  const slow = new Promise<void>((resolve) => { endSlow = resolve; });
  const run = (name: string, work: Promise<void> = Promise.resolve()) => (): Promise<void> => {
    begun.push(name);
    if (name === 'slow') assert.equal(dispatcher.claim(texts[0]), true);
    return work;
  };
  const texts = ['a slow file', 'behind it', 'another topic', 'behind them'].map((text, index) => ({ ...buildMessageUpdate(-100, index === 2 ? 2 : 1, text), update_id: index }));
  dispatcher.dispatch(texts[0], run('slow', slow));
  dispatcher.dispatch(texts[1], run('second'));
  dispatcher.dispatch(texts[2], run('other topic'));
  dispatcher.dispatch(texts[3], run('last'));
  await delay(5);

  assert.deepEqual(dispatcher.close(), [texts[1], texts[3]], 'the one its handler took over and the finished one are not among them');
  assert.deepEqual(dispatcher.close(), [], 'once');
  dispatcher.dispatch(texts[1], run('after the stop'));
  endSlow();
  await dispatcher.drainIdle(1000);
  assert.deepEqual(begun, ['slow', 'other topic']);
  assert.equal(dispatcher.size(), 0);
});

test('an update whose handling has begun is handed back too, as long as its handler did not take it over', async () => {
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey });
  let answerWhoSentIt: () => void = () => {};
  const senderKnown = new Promise<void>((resolve) => { answerWhoSentIt = resolve; });
  const [asked, taken] = [1, 2].map((threadId) => ({ ...buildMessageUpdate(-100, threadId, 'go on'), update_id: threadId }));
  const claims: boolean[] = [];
  dispatcher.dispatch(asked, async () => {
    await senderKnown;
    claims.push(dispatcher.claim(asked));
  });
  dispatcher.dispatch(taken, async () => {
    claims.push(dispatcher.claim(taken));
    await senderKnown;
    claims.push(dispatcher.claim(taken));
  });
  await delay(5);

  assert.deepEqual(dispatcher.close(), [asked], 'the bot was still finding out who sent it');
  answerWhoSentIt();
  await dispatcher.drainIdle(1000);
  assert.deepEqual(claims, [true, false, true], 'handed back, it is not handled any more; taken over, it stays so');
});

test('every update is told of when it comes, ahead of its turn', async () => {
  const arrived: Update[] = [];
  const dispatcher = createUpdateDispatcher({ getKey: getUpdateQueueKey, onArrival: (update) => { arrived.push(update); } });
  let endSlow: () => void = () => {};
  const slow = new Promise<void>((resolve) => { endSlow = resolve; });
  const updates = [buildMessageUpdate(-100, 1, 'a slow file'), buildMessageUpdate(-100, 1, 'behind it')];
  dispatcher.dispatch(updates[0], () => slow);
  dispatcher.dispatch(updates[1], async () => {});
  assert.deepEqual(arrived, updates);
  endSlow();
  await dispatcher.drainIdle(1000);
});
