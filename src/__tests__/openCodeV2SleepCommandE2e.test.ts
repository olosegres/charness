/**
 * @description `/sleep` on a topic of an instance moved to OpenCode 2, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`); the OpenCode 1 run is `sleepCommandOpenCodeE2e.test.ts`. One flow, in order:
 *
 *   boot → a conversation that answered one turn
 *   → `/sleep`: it sleeps at once — the server is asked to interrupt it, `/status` says it sleeps
 *   → the next message resumes the SAME conversation and its prompt carries the sleep's note
 *   → asleep again, `/opencode <text>` resumes it too and the text reaches it once
 *   → while that turn runs, `/opencode <text>` sends its text into the same conversation
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const threadId = 183;
const folder = 'ocv2-sleep';
const asleepTitle = '💤 Asleep. Your next message wakes the agent.';
const sleepNoteStart = '[charness] The operator put this topic to sleep with /sleep at ';
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2sleep-', folders: [folder] });
let topic: TopicDriver;
let sessionId = '';

function getPromptText(label: string): string {
  const prompt = flow.listPrompts().find((candidate) => candidate.text.includes(label));
  assert.ok(prompt, `the prompt ${label}`);
  return prompt.text;
}

async function answer(messageId: string, text: string): Promise<void> {
  flow.say(sessionId, messageId, text);
  await topic.waitForMessage('the answer', (message) => message.text.includes(text));
  await flow.endTurn(sessionId);
}

describe('/sleep on OpenCode 2 end to end: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    topic = flow.createDriver(threadId);
  });

  after(() => flow.tearDown());

  it('boots and starts a conversation that answers one turn', async () => {
    await flow.boot();
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    sessionId = await flow.beginTurn(threadId, 'TASK-1 write the parser');
    await answer('msg_a1', 'The parser is written.');
  });

  it('/sleep: it sleeps at once, the server is asked to stop it, and /status says it sleeps', async () => {
    const interruptsBefore = flow.countInterrupts(sessionId);
    const result = await topic.sendAndAwaitReply('/sleep', asleepTitle);
    assert.equal(result.text, asleepTitle);
    assert.equal(result.reply_markup, undefined, 'no question: nothing ran');
    assert.equal(flow.countInterrupts(sessionId), interruptsBefore + 1);
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.match(report.text, /^💤 .+ · sleeping, resumes on the next message$/m);
  });

  it('the next message resumes the SAME conversation, and its prompt carries the sleep\'s note', async () => {
    assert.equal(await flow.beginTurn(threadId, 'TASK-2 now the lexer'), sessionId);
    assert.deepEqual(flow.listSessionIds(folder), [sessionId], 'no new conversation');
    assert.ok(getPromptText('TASK-2').includes(sleepNoteStart));
    await answer('msg_a2', 'The lexer is written.');
  });

  it('asleep again: `/opencode <text>` resumes it, and the text reaches it once; a second one joins the running turn', async () => {
    await topic.sendAndAwaitReply('/sleep', asleepTitle);
    const startText = 'TASK-3 add the tests';
    assert.equal(await flow.sendPrompt(threadId, `/opencode ${startText}`, startText), sessionId);
    assert.ok(!getPromptText(startText).includes('/opencode'), 'the agent reads the text, not the command');
    flow.deliver(sessionId, startText);

    const sentAfter = topic.listMessages().length;
    const awakeText = 'TASK-4 and the docs';
    assert.equal(await flow.sendPrompt(threadId, `/opencode ${awakeText}`, awakeText), sessionId);
    assert.deepEqual(flow.listSessionIds(folder), [sessionId]);
    assert.equal(flow.listPrompts().filter((prompt) => prompt.text.includes(startText)).length, 1);
    // `/version` waits in the topic's queue (unlike `/status`), so the second command is over once it is answered.
    await topic.sendAndAwaitReply('/version', 'Charness');
    assert.equal(flow.listPrompts().filter((prompt) => prompt.text.includes(awakeText)).length, 1);
    assert.ok(!topic.listMessages().slice(sentAfter).some((message) => message.text.includes('is already running here')));
  });
});
