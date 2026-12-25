/**
 * @description How the fake Bot API treats a group's General topic, as the real server does: what arrives from it carries
 * neither `message_thread_id` nor `is_topic_message`, and a send that names the topic id 1 is refused («message thread not
 * found»). A typing action is the reverse: it is shown in General only when it names the id 1. A fake that stamped and accepted the id hid a bot that sends it: the real server's
 * refusal reads to the bot as a deleted topic.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake accepts any `/bot<token>/` path. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const topicThreadId = 111;
const requestTimeoutMs = 10_000;

interface WireMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  reply_to_message?: WireMessage;
}

interface WireUpdate {
  update_id: number;
  message?: WireMessage;
  callback_query?: { message: WireMessage };
}

interface ApiAnswer {
  ok: boolean;
  description?: string;
  result?: WireMessage;
}

/** The fields General's messages never carry. */
function checkHasTopicFields(message: WireMessage): boolean {
  return 'message_thread_id' in message || 'is_topic_message' in message;
}

describe('the fake Bot API\'s General topic', () => {
  let fakeTelegram: FakeTelegram;
  let apiRoot: string;

  before(async () => {
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    apiRoot = await fakeTelegram.start();
  });

  after(async () => {
    await fakeTelegram.stop();
  });

  async function callApi(method: string, payload: Record<string, unknown>): Promise<ApiAnswer> {
    const response = await fetch(`${apiRoot}/bot${fakeBotToken}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(requestTimeoutMs) });
    return await response.json() as ApiAnswer;
  }

  /** The updates queued so far, taken off the queue (the next call confirms them). */
  async function takeQueuedUpdates(): Promise<WireUpdate[]> {
    const response = await fetch(`${apiRoot}/bot${fakeBotToken}/getUpdates`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ timeout: 1 }), signal: AbortSignal.timeout(requestTimeoutMs) });
    const body = await response.json() as { result: WireUpdate[] };
    return body.result;
  }

  it('delivers a message in General, a reply and a button tap there without topic fields', async () => {
    const earlierId = fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'earlier');
    fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'a reply', { replyToMessageId: earlierId });
    fakeTelegram.pushCallback(earlierId, 'a_button');
    const updates = await takeQueuedUpdates();
    const messages = updates.flatMap((update) => (update.message ? [update.message] : update.callback_query ? [update.callback_query.message] : []));

    assert.equal(messages.length, 3);
    assert.deepEqual(messages.filter(checkHasTopicFields), []);
    assert.equal(messages[1].reply_to_message?.message_id, earlierId);
    assert.equal(checkHasTopicFields(messages[1].reply_to_message ?? { message_id: 0, message_thread_id: 0 }), false);
  });

  it('delivers a message in a topic with its topic fields', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, 'in a topic');
    const [update] = await takeQueuedUpdates();

    assert.equal(update.message?.message_thread_id, topicThreadId);
    assert.equal(update.message?.is_topic_message, true);
  });

  it('refuses a send that names General by its id and posts nothing', async () => {
    const before = fakeTelegram.listBotMessages(generalTopicThreadId).length;
    const refused = await callApi('sendMessage', { chat_id: group.id, text: 'to General by id', message_thread_id: generalTopicThreadId });

    assert.equal(refused.ok, false);
    assert.equal(refused.description, 'Bad Request: message thread not found');
    assert.equal(fakeTelegram.listBotMessages(generalTopicThreadId).length, before);
  });

  it('shows a typing action in General only when it names the id 1, and one that names no topic in no topic', async () => {
    const unaddressed = await callApi('sendChatAction', { chat_id: group.id, action: 'typing' });
    assert.equal(unaddressed.ok, true);
    assert.deepEqual([fakeTelegram.countTypingSigns(generalTopicThreadId), fakeTelegram.countTypingSigns(topicThreadId)], [0, 0]);

    const inGeneral = await callApi('sendChatAction', { chat_id: group.id, action: 'typing', message_thread_id: generalTopicThreadId });
    assert.equal(inGeneral.ok, true);
    assert.deepEqual([fakeTelegram.countTypingSigns(generalTopicThreadId), fakeTelegram.countTypingSigns(topicThreadId)], [1, 0]);
  });

  it('puts a send without a thread id in General and answers it without topic fields', async () => {
    const sent = await callApi('sendMessage', { chat_id: group.id, text: 'to General' });

    assert.ok(sent.result);
    assert.equal(checkHasTopicFields(sent.result), false);
    assert.equal(fakeTelegram.listBotMessages(generalTopicThreadId).at(-1)?.message_id, sent.result.message_id);
  });
});
