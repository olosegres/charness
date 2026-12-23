/**
 * @description What the fake Bot API puts in `reply_to_message` of a message the operator sends, as a real client does: a plain message
 * typed in a forum topic carries the topic's ROOT message («post in this topic»), General — which has no creation message — carries
 * nothing, and an explicit reply carries the message replied to. A flow's bot is tested against exactly these shapes: a bot that
 * mistakes the topic root for a genuine reply shows in every flow, and one that reads «has a reply» in General would be tested against
 * a message Telegram never sends. The same holds for what the fake answers to the BOT's `sendMessage`: a plain post in a topic answers
 * with the topic's root message, so «has a `reply_to_message`» never means «was linked».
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

interface WireMessage {
  message_id: number;
  message_thread_id?: number;
  reply_to_message?: { message_id: number; forum_topic_created?: { name: string } };
}

describe('the fake Bot API\'s reply_to_message', () => {
  let fakeTelegram: FakeTelegram;
  let apiRoot: string;

  before(async () => {
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    apiRoot = await fakeTelegram.start();
  });

  after(async () => {
    await fakeTelegram.stop();
  });

  /** The messages the bot would receive from the updates queued so far. */
  async function takeQueuedMessages(): Promise<WireMessage[]> {
    const response = await fetch(`${apiRoot}/bot${fakeBotToken}/getUpdates`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ timeout: 0 }), signal: AbortSignal.timeout(10_000) });
    const body = await response.json() as { result: Array<{ update_id: number; message?: WireMessage }> };
    return body.result.flatMap((update) => (update.message ? [update.message] : []));
  }

  it('a plain message in a topic carries the topic\'s root message — its creation service message, whose id is the topic\'s', async () => {
    const sentId = fakeTelegram.pushOperatorMessage(topicThreadId, 'a plain message');
    const message = (await takeQueuedMessages()).find((candidate) => candidate.message_id === sentId);

    assert.ok(message, 'the message was queued');
    assert.equal(message.reply_to_message?.message_id, topicThreadId);
    assert.ok(message.reply_to_message?.forum_topic_created, 'the creation service message');
  });

  it('a plain message in General carries no reply at all: General has no creation message', async () => {
    const sentId = fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'a plain message in General');
    const message = (await takeQueuedMessages()).find((candidate) => candidate.message_id === sentId);

    assert.ok(message, 'the message was queued');
    assert.equal('reply_to_message' in message, false);
  });

  it('an explicit reply carries the message replied to, in a topic and in General alike', async () => {
    const earlierInTopic = fakeTelegram.pushOperatorMessage(topicThreadId, 'earlier in the topic');
    const earlierInGeneral = fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'earlier in General');
    const topicReply = fakeTelegram.pushOperatorMessage(topicThreadId, 'a reply', { replyToMessageId: earlierInTopic });
    const generalReply = fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'a reply in General', { replyToMessageId: earlierInGeneral });
    const messages = await takeQueuedMessages();

    assert.equal(messages.find((candidate) => candidate.message_id === topicReply)?.reply_to_message?.message_id, earlierInTopic);
    assert.equal(messages.find((candidate) => candidate.message_id === generalReply)?.reply_to_message?.message_id, earlierInGeneral);
  });

  /** The bot's own `sendMessage` into `threadId` (none named for General, as the bot addresses it), with the reply parameters given. */
  async function sendAsBot(threadId: number, replyParameters?: { message_id: number; allow_sending_without_reply?: boolean }): Promise<{ ok: boolean; description?: string; result?: WireMessage }> {
    const response = await fetch(`${apiRoot}/bot${fakeBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: group.id,
        text: 'a post of the bot',
        ...(threadId === generalTopicThreadId ? {} : { message_thread_id: threadId }),
        ...(replyParameters ? { reply_parameters: replyParameters } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return await response.json() as { ok: boolean; description?: string; result?: WireMessage };
  }

  it('a plain post of the bot in a topic answers with the topic\'s root message as its reply, in General with none', async () => {
    const inTopic = await sendAsBot(topicThreadId);
    const inGeneral = await sendAsBot(generalTopicThreadId);

    assert.equal(inTopic.result?.reply_to_message?.message_id, topicThreadId);
    assert.ok(inTopic.result?.reply_to_message?.forum_topic_created, 'the creation service message');
    assert.ok(inGeneral.result);
    assert.equal('reply_to_message' in inGeneral.result, false);
  });

  it('a bot reply to a live message answers with that message, without a reply of its own nested in it, and the stored one is linked to it', async () => {
    const first = await sendAsBot(topicThreadId);
    assert.ok(first.result);
    const second = await sendAsBot(topicThreadId, { message_id: first.result.message_id });
    assert.ok(second.result);
    const third = await sendAsBot(topicThreadId, { message_id: second.result.message_id });

    assert.equal(second.result.reply_to_message?.message_id, first.result.message_id);
    assert.equal(fakeTelegram.getMessage(second.result.message_id)?.replyToMessageId, first.result.message_id);
    assert.equal(fakeTelegram.getMessage(first.result.message_id)?.replyToMessageId, undefined);
    assert.equal(third.result?.reply_to_message?.message_id, second.result.message_id);
    assert.equal(third.result?.reply_to_message && 'reply_to_message' in third.result.reply_to_message, false);
  });

  it('a bot reply to a message that is not there lands as a plain post when the send allows it, and is refused when it does not', async () => {
    const deletedTargetId = fakeTelegram.pushOperatorMessage(topicThreadId, 'to be deleted');
    await fetch(`${apiRoot}/bot${fakeBotToken}/deleteMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: group.id, message_id: deletedTargetId }), signal: AbortSignal.timeout(10_000) });
    await takeQueuedMessages();

    const allowed = await sendAsBot(topicThreadId, { message_id: deletedTargetId, allow_sending_without_reply: true });
    const allowedInGeneral = await sendAsBot(generalTopicThreadId, { message_id: 999_999_999, allow_sending_without_reply: true });
    const refused = await sendAsBot(topicThreadId, { message_id: deletedTargetId });

    assert.equal(allowed.result?.reply_to_message?.message_id, topicThreadId, 'exactly as a plain post: the topic root');
    assert.ok(allowedInGeneral.result);
    assert.equal('reply_to_message' in allowedInGeneral.result, false);
    assert.equal(refused.ok, false);
    assert.equal(refused.description, 'Bad Request: message to be replied not found');
  });
});
