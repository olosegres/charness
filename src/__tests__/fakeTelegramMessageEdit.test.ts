/**
 * @description How the fake Bot API reads a message after the bot edited it: the new text goes by the edit's own `parse_mode`, as in
 * Telegram, whatever the send had. A walkthrough draws a message by that mode, so a picker sent as Markdown and edited into plain text
 * would otherwise lose the marks a person sees, or keep the ones they never see.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeTelegram } from './telegramE2e/fakeTelegram';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake accepts any `/bot<token>/` path. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const topicThreadId = 111;
/** Over the Bot API's limit of 4096 characters. */
const tooLongText = 'x'.repeat(5000);

describe('the parse mode of a message of the bot', () => {
  let fakeTelegram: FakeTelegram;
  let apiRoot: string;

  before(async () => {
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    apiRoot = await fakeTelegram.start();
  });

  after(async () => {
    await fakeTelegram.stop();
  });

  async function callAsBot(method: string, payload: Record<string, unknown>): Promise<{ ok: boolean; result?: { message_id: number } }> {
    const response = await fetch(`${apiRoot}/bot${fakeBotToken}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: group.id, ...payload }),
      signal: AbortSignal.timeout(10_000),
    });
    return await response.json() as { ok: boolean; result?: { message_id: number } };
  }

  async function send(parseMode?: string): Promise<number> {
    const answer = await callAsBot('sendMessage', { message_thread_id: topicThreadId, text: 'Pick a `folder`', parse_mode: parseMode });
    assert.ok(answer.result);
    return answer.result.message_id;
  }

  const getParseMode = (messageId: number): string | undefined => fakeTelegram.getMessage(messageId)?.parseMode;

  it('is the send\'s until the text is edited, then the edit\'s own: none, another one, or one the send lacked', async () => {
    const editedToPlain = await send('Markdown');
    const editedToHtml = await send('Markdown');
    const editedToMarkdown = await send();
    assert.deepEqual([editedToPlain, editedToHtml, editedToMarkdown].map(getParseMode), ['Markdown', 'Markdown', undefined]);

    await callAsBot('editMessageText', { message_id: editedToPlain, text: 'Bound' });
    await callAsBot('editMessageText', { message_id: editedToHtml, text: '<b>Bound</b>', parse_mode: 'HTML' });
    await callAsBot('editMessageText', { message_id: editedToMarkdown, text: '*Bound*', parse_mode: 'Markdown' });
    assert.deepEqual([editedToPlain, editedToHtml, editedToMarkdown].map(getParseMode), [undefined, 'HTML', 'Markdown']);
  });

  it('stays when the text does: an edit of the buttons alone, and an edit that is refused', async () => {
    const messageId = await send('Markdown');
    await callAsBot('editMessageReplyMarkup', { message_id: messageId, reply_markup: { inline_keyboard: [] } });
    const refused = await callAsBot('editMessageText', { message_id: messageId, text: tooLongText });
    assert.equal(refused.ok, false);
    assert.equal(getParseMode(messageId), 'Markdown');
  });
});
