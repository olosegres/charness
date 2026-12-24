/**
 * @description Telegram REFUSING the markup of an HTML message the bot EDITS, on a topic of an instance moved to
 * OpenCode 2, at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`); the OpenCode 1 run is
 * `openCodeHtmlFallbackE2e.test.ts`. Every text holds `<&>`, so its HTML and its source differ: the retry is right only if
 * it carries the SOURCE text. One flow, in order:
 *
 *   boot → a conversation
 *   → a streamed answer continued in place: the edit refused, the message ends as the source text
 *   → a tool's status line edited in place: same
 *   → `/thinking full`: the thinking frame's first send refused, then its edit
 *
 * The sub-agent status message of the OpenCode 1 flow comes with that message itself. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { FakeTelegramCall, FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';

const threadId = 186;
const folder = 'ocv2-html';
const cannotParseDescription = 'Bad Request: can\'t parse entities: Unsupported start tag';
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2html-', folders: [folder] });
let topic: TopicDriver;

/** The calls of `method` that touched message `messageId`, in order (an edit carries no thread id). */
function listCallsOnMessage(method: string, messageId: number): FakeTelegramCall[] {
  return flow.fakeTelegram.listCalls(method).filter((call) => call.payload.message_id === messageId);
}

function refuseNextHtmlEditOf(messageId: number): void {
  flow.fakeTelegram.failNextCall('editMessageText', cannotParseDescription, (payload) => payload.parse_mode === 'HTML' && payload.message_id === messageId);
}

const describeCalls = (calls: FakeTelegramCall[]): Array<[unknown, unknown]> => calls.map((call) => [call.payload.text, call.payload.parse_mode]);

function waitForMessageText(description: string, text: string): Promise<FakeTelegramMessage> {
  return topic.waitForMessage(description, (message) => message.text === text);
}

describe('Telegram refusing the markup of an EDIT on OpenCode 2: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    topic = flow.createDriver(threadId);
  });

  after(() => flow.tearDown());

  it('boots, binds the topic and starts a conversation', async () => {
    await flow.boot();
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
  });

  it('a streamed answer, edited in place: the message ends as the source text without a parse mode', async () => {
    const sessionId = await flow.beginTurn(threadId, 'HTML-1 read the parser');
    flow.say(sessionId, 'msg_h1', 'Reading <&> in the parser');
    const first = await waitForMessageText('the first words', 'Reading &lt;&amp;&gt; in the parser');
    refuseNextHtmlEditOf(first.message_id);
    flow.say(sessionId, 'msg_h1', ' and then more');

    const plainText = 'Reading <&> in the parser and then more';
    await waitForMessageText('the answer continued in place', plainText);
    assert.deepEqual(describeCalls(listCallsOnMessage('editMessageText', first.message_id)), [['Reading &lt;&amp;&gt; in the parser and then more', 'HTML'], [plainText, undefined]]);
    await flow.endTurn(sessionId);
  });

  it('a tool\'s status line, edited in place: the line ends as the source text', async () => {
    const sessionId = await flow.beginTurn(threadId, 'HTML-2 run it');
    const callId = flow.startTool(sessionId, 'msg_h2', 'shell', { command: 'Run <&> script' });
    const status = await waitForMessageText('the «🔧» status line', '🔧 Run &lt;&amp;&gt; script...');
    refuseNextHtmlEditOf(status.message_id);
    flow.finishTool(sessionId, 'msg_h2', callId);

    await waitForMessageText('the «✅» status line', '✅ Run <&> script');
    assert.deepEqual(describeCalls(listCallsOnMessage('editMessageText', status.message_id)), [['✅ Run &lt;&amp;&gt; script', 'HTML'], ['✅ Run <&> script', undefined]]);
    await flow.endTurn(sessionId);
  });

  it('the thinking frame: its first send refused falls back to the source text, then so does its edit', async () => {
    await topic.sendAndAwaitReply('/thinking full', '✅ Thinking mode: full');
    const sessionId = await flow.beginTurn(threadId, 'HTML-3 think');
    flow.fakeTelegram.failNextCall('sendMessage', cannotParseDescription, (payload) => payload.parse_mode === 'HTML' && String(payload.text).includes('Pondering &lt;&amp;&gt; first'));
    flow.reason(sessionId, 'msg_h3', 'Pondering <&> first');

    const createdPlain = '•••\n\nPondering <&> first';
    const frame = await waitForMessageText('the thinking frame as plain text', createdPlain);
    const frameSends = flow.fakeTelegram.listCalls('sendMessage').filter((call) => String(call.payload.text).includes('Pondering'));
    assert.deepEqual(describeCalls(frameSends), [['•••\n\nPondering &lt;&amp;&gt; first', 'HTML'], [createdPlain, undefined]]);

    refuseNextHtmlEditOf(frame.message_id);
    flow.reason(sessionId, 'msg_h3', ' and second');
    const editedPlain = '•••\n\nPondering <&> first and second';
    await waitForMessageText('the thinking frame edited as plain text', editedPlain);
    assert.deepEqual(describeCalls(listCallsOnMessage('editMessageText', frame.message_id)), [['•••\n\nPondering &lt;&amp;&gt; first and second', 'HTML'], [editedPlain, undefined]]);
    await flow.endTurn(sessionId);
  });
});
