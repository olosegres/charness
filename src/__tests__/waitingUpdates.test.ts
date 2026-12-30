/**
 * @description What a COLD start reads before the launch drops every waiting update (`connectors/telegram/waitingUpdates.ts`): the read
 * never holds a poll open, goes on by `offset` until nothing waits — which confirms all it read —, stops at the page cap, and — when a call
 * fails — hands back what it has and reports the failure instead of throwing; only a read that got to the end lets the launch keep the rest. Of what it read the bot keeps the topic renames that carry a new name and the answers to
 * the agent's questions (a reply or a tap); of the rest, whose topic a person wrote or tapped in.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Update } from 'telegraf/typings/core/types/typegram';
import type { UpdateType } from 'telegraf/typings/telegram-types';
import { getTelegramThreadId, makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { SessionKey } from '../sessionKey';
import {
  getWaitingTopicRename,
  readWaitingUpdates,
  sortWaitingUpdates,
  waitingUpdatesMaxPages,
  waitingUpdatesPageSize,
  type WaitingUpdatesRequest,
} from '../connectors/telegram/waitingUpdates';

const chat = { id: -1001111111111, type: 'supergroup' as const, title: 'ExampleGroup', is_forum: true as const };
/** The bot's own subscription (`botAllowedUpdates`): Telegram remembers the list a call names, so the read must hand the whole of it back. */
const allowedUpdates: UpdateType[] = ['message', 'edited_message', 'callback_query', 'my_chat_member', 'chat_member'];
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };

function renameUpdate(updateId: number, threadId: number, name: string | undefined): Update {
  return { update_id: updateId, message: { message_id: updateId, date: 1, chat, from: operator, message_thread_id: threadId, is_topic_message: true, forum_topic_edited: name === undefined ? { icon_custom_emoji_id: '5' } : { name } } };
}

function textUpdate(updateId: number): Update {
  return { update_id: updateId, message: { message_id: updateId, date: 1, chat, from: operator, text: 'hello' } };
}

function callbackUpdate(updateId: number): Update {
  return { update_id: updateId, callback_query: { id: 'c', from: operator, chat_instance: 'i', data: 'x' } };
}

describe('getWaitingTopicRename', () => {
  it('is the service message of a rename that carries a name, and nothing else', () => {
    assert.equal(getWaitingTopicRename(renameUpdate(1, 11, 'Deploy 2'))?.forum_topic_edited.name, 'Deploy 2');
    assert.equal(getWaitingTopicRename(renameUpdate(2, 11, undefined)), null, 'an icon-only edit has no name');
    assert.equal(getWaitingTopicRename(renameUpdate(3, 11, '')), null);
    assert.equal(getWaitingTopicRename(textUpdate(4)), null);
    assert.equal(getWaitingTopicRename(callbackUpdate(5)), null);
  });
});

describe('readWaitingUpdates', () => {
  it('asks with the bot\'s whole list of update types — never a partial one Telegram would remember — and never holds the poll open', async () => {
    const requests: WaitingUpdatesRequest[] = [];
    await readWaitingUpdates(async (request) => { requests.push(request); return []; }, () => undefined, allowedUpdates);
    assert.deepEqual(requests, [{ limit: waitingUpdatesPageSize, timeout: 0, allowed_updates: allowedUpdates }]);
  });

  it('reads the next page past the last update until nothing waits: the last call confirms the page before it', async () => {
    const fullPage = Array.from({ length: waitingUpdatesPageSize }, (_, index) => textUpdate(index + 1));
    const requests: WaitingUpdatesRequest[] = [];
    const pages: Update[][] = [fullPage, [...fullPage.map((update) => ({ ...update, update_id: update.update_id + waitingUpdatesPageSize })).slice(0, 5), renameUpdate(9_999, 11, 'Late')]];
    const { updates, isComplete } = await readWaitingUpdates(async (request) => { requests.push(request); return pages[requests.length - 1] ?? []; }, () => undefined, allowedUpdates);
    assert.deepEqual(requests.map((request) => request.offset), [undefined, waitingUpdatesPageSize + 1, 10_000], 'each call starts after the last update of the one before');
    assert.equal(isComplete, true);
    assert.deepEqual(updates.map((update) => update.update_id), pages.flat().map((update) => update.update_id));
  });

  it('stops at the page cap even when every page is full', async () => {
    let calls = 0;
    const { isComplete } = await readWaitingUpdates(async () => {
      calls += 1;
      return Array.from({ length: waitingUpdatesPageSize }, (_, index) => textUpdate(calls * 1000 + index));
    }, () => undefined, allowedUpdates);
    assert.equal(calls, waitingUpdatesMaxPages);
    assert.equal(isComplete, false);
  });

  it('hands back what it read and reports the failure when a call fails', async () => {
    const errors: unknown[] = [];
    let calls = 0;
    const { updates, isComplete } = await readWaitingUpdates(async () => {
      calls += 1;
      if (calls === 2) throw new Error('Conflict: terminated by other getUpdates request');
      return Array.from({ length: waitingUpdatesPageSize - 1 }, (_, index) => textUpdate(index + 1)).concat([renameUpdate(500, 11, 'Before the failure')]);
    }, (error) => errors.push(error), allowedUpdates);
    assert.deepEqual([updates.length, updates.at(-1)?.update_id], [waitingUpdatesPageSize, 500]);
    assert.equal(isComplete, false);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /Conflict/);
  });
});

describe('sortWaitingUpdates', () => {
  const questionMessageId = 900;
  const topicOfUpdate = (update: Update): SessionKey | null => {
    const message = 'message' in update ? update.message : 'callback_query' in update ? update.callback_query.message : undefined;
    // As the bot's own route: an old message Telegram no longer hands over names no topic.
    return message && 'message_thread_id' in message ? makeTelegramKey(chat.id, message.message_thread_id ?? 1) : null;
  };
  const sort = (updates: Update[]) => sortWaitingUpdates(updates, {
    getKey: topicOfUpdate,
    checkIsQuestionMessage: (key, messageId) => getTelegramThreadId(key) === 11 && messageId === questionMessageId,
    checkIsQuestionButton: (key, data) => getTelegramThreadId(key) === 11 && data === 'qs_unconfirmed_0',
  });
  const inTopic = { chat, from: operator, date: 7, message_thread_id: 11, is_topic_message: true as const };
  const question = { ...inTopic, message_id: questionMessageId, text: 'Which database?' };
  const replyUpdate = (updateId: number, fields: object, replied: object = question): Update =>
    ({ update_id: updateId, message: { ...inTopic, message_id: updateId, reply_to_message: replied, ...fields } }) as Update;
  const tapUpdate = (updateId: number, messageId: number, data = 'qs_1_0'): Update =>
    ({ update_id: updateId, callback_query: { id: 'c', from: operator, chat_instance: 'i', data, message: { ...inTopic, message_id: messageId, text: 'x' } } }) as Update;
  const ids = (updates: readonly Update[]): number[] => updates.map((update) => update.update_id);

  it('the renames of every topic, in order', () => {
    const { renames } = sort([textUpdate(1), renameUpdate(2, 11, 'Deploy 2'), callbackUpdate(3), renameUpdate(4, 22, 'Research'), renameUpdate(5, 11, 'Deploy 3'), renameUpdate(6, 33, undefined)]);
    assert.deepEqual(renames.map((rename) => [rename.message_thread_id, rename.forum_topic_edited.name]), [[11, 'Deploy 2'], [22, 'Research'], [11, 'Deploy 3']]);
  });

  it('an answer: a text or a voice note that replies to a question\'s message, a tap on one', () => {
    const voice = { voice: { file_id: 'f', file_unique_id: 'u', duration: 1 } };
    assert.deepEqual(ids(sort([replyUpdate(1, { text: '2' }), replyUpdate(2, voice), tapUpdate(3, questionMessageId)]).answers), [1, 2, 3]);
  });

  it('an answer: a tap on a question\'s button, whatever message it is on — the bot never learnt it when the post was not confirmed', () => {
    assert.deepEqual(ids(sort([tapUpdate(1, 950, 'qs_unconfirmed_0')]).answers), [1]);
  });

  it('no answer: a command, a picture, a forward, a reply to another message, a tap on one, the same id in another topic, a plain text', () => {
    const others = [
      replyUpdate(1, { text: '/status' }),
      replyUpdate(2, { photo: [], caption: '2' }),
      replyUpdate(3, { text: '2', forward_origin: { type: 'hidden_user', sender_user_name: 'x', date: 1 }, forward_date: 1 }),
      replyUpdate(4, { text: '2' }, { ...question, message_id: 901 }),
      tapUpdate(5, 901),
      replyUpdate(6, { text: '2', message_thread_id: 22 }),
      replyUpdate(7, { text: '2', reply_to_message: undefined }),
    ];
    const sorted = sort(others);
    assert.deepEqual(ids(sorted.answers), []);
    assert.deepEqual(sorted.missed.map(({ key, senderId }) => [getTelegramThreadId(key), senderId]), [11, 11, 11, 11, 11, 22, 11].map((threadId) => [threadId, operator.id]));
  });

  it('missed is what a person wrote or tapped: no rename, no service message, nothing of a bot, nothing without a topic', () => {
    const joined = { update_id: 1, message: { ...inTopic, message_id: 1, new_chat_members: [operator] } } as Update;
    const ofBot = replyUpdate(2, { text: 'hi', from: { id: 5, is_bot: true, first_name: 'Bot' } });
    assert.deepEqual(sort([joined, ofBot, renameUpdate(3, 11, 'Deploy'), callbackUpdate(4)]).missed, []);
  });
});
