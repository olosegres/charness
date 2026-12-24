/**
 * @description `/interrupt` (and `/esc`) on a topic of an instance moved to OpenCode 2, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`); the OpenCode 1 run is `openCodeInterruptE2e.test.ts`. One flow, in order:
 *
 *   boot → a turn is in flight and has streamed some words
 *   → `/interrupt`: the server is asked to interrupt that conversation, the turn ends, the topic gets nothing more
 *   → the next message reaches the SAME conversation, its answer in a NEW message
 *   → `/esc` does the same
 *   → an interrupt before the turn produced anything: nothing is sent again, no new conversation
 *
 * The question case of the OpenCode 1 flow comes with the built-in questions. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { enDict } from '../i18n/en';
import { openLimitsBoard } from './e2e/fallbackFlowKit';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const threadId = 181;
const folder = 'ocv2-interrupt';
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2int-', folders: [folder] });
let topic: TopicDriver;
let sessionId = '';

/** The messages the bot SENT to the topic since `fromCall`, the `/limits` boards (the barrier's own replies) left out. */
function listSentLines(fromCall: number): string[] {
  return flow.fakeTelegram.calls.slice(fromCall)
    .filter((call) => call.method === 'sendMessage' && call.payload.message_thread_id === threadId && !JSON.stringify(call.payload.reply_markup ?? null).includes('lim_'))
    .map((call) => (typeof call.payload.text === 'string' ? call.payload.text : ''));
}

/** The `STEER-n` label of each prompt the conversation got, in order (a replay would repeat one). */
function listPromptLabels(): string[] {
  return flow.listPrompts().filter((prompt) => prompt.sessionId === sessionId).flatMap((prompt) => prompt.text.match(/STEER-\d/) ?? []);
}

/** The operator types `command`; resolves once the server was asked to interrupt and the bot handled the interrupted turn. */
async function interruptWith(command: string): Promise<void> {
  const interruptsBefore = flow.countInterrupts(sessionId);
  flow.fakeTelegram.pushOperatorMessage(threadId, command);
  await flow.waitFor(`${command} to interrupt`, () => flow.countInterrupts(sessionId) > interruptsBefore);
  await flow.endTurn(sessionId, 'interrupted');
  assert.equal(flow.countInterrupts(sessionId), interruptsBefore + 1, `${command} interrupts once`);
  assert.ok(!flow.listPrompts().some((prompt) => prompt.text.includes(command)), `${command} was not forwarded to the agent`);
}

describe('/interrupt on OpenCode 2 end to end: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    topic = flow.createDriver(threadId);
  });

  after(() => flow.tearDown());

  it('boots and starts a conversation; a turn is in flight and has streamed some words', async () => {
    await flow.boot();
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    sessionId = await flow.beginTurn(threadId, 'STEER-1 write the parser');
    flow.say(sessionId, 'msg_a1', 'Reading the parser sources…');
    await topic.waitForMessage('the words streamed so far', (message) => message.text.includes('Reading the parser sources'));
  });

  it('/interrupt ends the turn and the topic is told nothing more', async () => {
    const callsBefore = flow.fakeTelegram.calls.length;
    await interruptWith('/interrupt');
    await openLimitsBoard(flow.fakeTelegram, topic, threadId);
    assert.deepEqual(listSentLines(callsBefore), []);
  });

  it('the next message reaches the same conversation; the answer is a new message beside the interrupted one', async () => {
    assert.equal(await flow.beginTurn(threadId, 'STEER-2 do the lexer instead'), sessionId);
    assert.deepEqual(flow.listSessionIds(folder), [sessionId]);
    assert.deepEqual(listPromptLabels(), ['STEER-1', 'STEER-2']);
    flow.say(sessionId, 'msg_a2', 'Switching to the lexer.');
    const answer = await topic.waitForMessage('the answer', (message) => message.text.includes('Switching to the lexer.'));
    await flow.endTurn(sessionId);
    const interrupted = topic.listMessages().find((message) => message.text.includes('Reading the parser sources'));
    assert.ok(interrupted, 'the interrupted turn\'s words are still on screen');
    assert.notEqual(answer.message_id, interrupted.message_id);
    assert.ok(!interrupted.text.includes('Switching to the lexer.'));
  });

  it('the older /esc interrupts the same way', async () => {
    await flow.beginTurn(threadId, 'STEER-3 compile it');
    flow.say(sessionId, 'msg_a3', 'Compiling the module…');
    await topic.waitForMessage('the words streamed so far', (message) => message.text.includes('Compiling the module'));
    const callsBefore = flow.fakeTelegram.calls.length;
    await interruptWith('/esc');
    await openLimitsBoard(flow.fakeTelegram, topic, threadId);
    assert.deepEqual(listSentLines(callsBefore), []);
  });

  it('an interrupt before the turn produced anything sends nothing again and starts no new conversation', async () => {
    await flow.beginTurn(threadId, 'STEER-4 start over');
    const labelsBefore = listPromptLabels();
    const callsBefore = flow.fakeTelegram.calls.length;
    await interruptWith('/interrupt');
    await openLimitsBoard(flow.fakeTelegram, topic, threadId);
    assert.deepEqual(listSentLines(callsBefore), []);
    assert.ok(!topic.listMessages().some((message) => message.text === enDict['agent.session_recovering']));
    assert.deepEqual(listPromptLabels(), labelsBefore);
    assert.deepEqual(flow.listSessionIds(folder), [sessionId]);
  });
});
