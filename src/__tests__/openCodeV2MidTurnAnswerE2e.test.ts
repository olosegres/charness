/**
 * @description The mid-turn answer safety net on an instance moved to OpenCode 2, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`), in a topic whose view has no requests; the OpenCode 1 run is
 * `midTurnAnswerReminderOpenCodeE2e.test.ts`. A message posted into a running turn is delivered between steps; the flow
 * plays what the "model" does next:
 *
 *   → answers in text only: one reminder at the end of the turn, which says that the person has the text, and none after the reminder's own turn
 *   → calls the send tool: no reminder
 *   → only reasons and calls another tool: one reminder, no second after its silent turn; the «•••» line of the reasoning goes at the
 *     turn's end
 *   → runs a tool and says nothing after it: the tool's line goes at the turn's end
 *   → the step that already ran when the message was posted calls the send tool: that is no answer → one reminder
 *   → the person interrupts after the message was taken in: no reminder
 *   → the message is posted while the agent still streams: the words streamed before it reach the topic
 *   → a send fails and its retry goes to another topic, so nothing is posted here: the «❌» of the failure leaves this topic, and no
 *     other line of a send was ever shown in it
 *
 * The question cases of the OpenCode 1 flow come with the built-in questions. Every "no reminder" is read after the next
 * plain message reached the server: a reminder is posted at the turn's end, ahead of it. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { enDict } from '../i18n/en';
import { schedulerMcpServerName } from '../scheduler/injection';
import { midTurnAnswerCheckPrompt, midTurnAnswerReminderPrompt } from '../utils/midTurnAnswerWatch';
import { checkIsMidTurnReminder } from './midTurnReminder';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const threadId = 182;
const folder = 'ocv2-midturn';
const sendToolName = `${schedulerMcpServerName}_send_messages_to_user`;
const tokenIntervalMs = 20;
/** What the topic shows while the agent thinks, at the default detail level. */
const thinkingLine = enDict['thinking.live'];
const sendFailureText = 'this folder has 2 bound threads; pass threadKey';
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2mid-', folders: [folder] });
let topic: TopicDriver;
let sessionId = '';

function countReminders(): number {
  return flow.listPrompts().filter((prompt) => checkIsMidTurnReminder(prompt.text)).length;
}

/** A turn `label` that works and shows its first words, then `message` posted into it and not yet delivered. */
async function startTurnAndSendMidTurn(label: string, message: string): Promise<void> {
  await flow.beginTurn(threadId, `${label} a long task`);
  flow.say(sessionId, `msg_${label}_a`, `Working on ${label}.`);
  await topic.waitForMessage(`the ${label} turn to work`, (entry) => entry.text.includes(`Working on ${label}.`));
  await flow.sendPrompt(threadId, `${message} what about this?`);
}

/** The reminder the bot posted starts a turn of its own. */
async function deliverReminder(remindersBefore: number, reminderPrompt: string = midTurnAnswerReminderPrompt): Promise<void> {
  await flow.waitFor('the reminder to reach the conversation', () => countReminders() === remindersBefore + 1);
  flow.deliver(sessionId, reminderPrompt);
}

/** A plain message's whole turn: a reminder the turn before it owed was posted ahead of this prompt. */
async function runPlainTurn(label: string): Promise<void> {
  await flow.beginTurn(threadId, `${label} a plain message`);
  flow.say(sessionId, `msg_${label}`, `Done with ${label}.`);
  await topic.waitForMessage(`the answer to ${label}`, (message) => message.text.includes(`Done with ${label}.`));
  await flow.endTurn(sessionId);
}

describe('An answer to a message sent mid-turn is never lost on OpenCode 2, end to end', () => {
  before(async () => {
    await flow.setUp();
    topic = flow.createDriver(threadId);
  });

  after(() => flow.tearDown());

  it('boots, binds a topic in the stream view (no requests) and starts a conversation', async () => {
    await flow.boot();
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/verbosity stream', 'This topic shows: Stream only');
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    await flow.waitFor('the conversation', () => flow.listSessionIds(folder).length === 1);
    [sessionId] = flow.listSessionIds(folder);
  });

  it('answered in text only: the topic shows it, yet ONE reminder; its own turn brings no second', async () => {
    const remindersBefore = countReminders();
    await startTurnAndSendMidTurn('OC-1', 'OC-2');
    flow.deliver(sessionId, 'OC-2');
    flow.reason(sessionId, 'msg_OC-2_a', 'The person asked something.');
    flow.say(sessionId, 'msg_OC-2_b', 'Answer to OC-2.');
    await topic.waitForMessage('the answer in text', (message) => message.text.includes('Answer to OC-2.'));
    await flow.endTurn(sessionId);
    await deliverReminder(remindersBefore, midTurnAnswerCheckPrompt);
    flow.callTool(sessionId, 'msg_reminder_oc2', sendToolName);
    await flow.endTurn(sessionId);
    await runPlainTurn('OC-3');
    assert.equal(countReminders(), remindersBefore + 1);
  });

  it('answered through the send tool: no reminder', async () => {
    const remindersBefore = countReminders();
    await startTurnAndSendMidTurn('OC-4', 'OC-5');
    flow.deliver(sessionId, 'OC-5');
    flow.callTool(sessionId, 'msg_OC-5_a', sendToolName);
    await flow.endTurn(sessionId);
    await runPlainTurn('OC-6');
    assert.equal(countReminders(), remindersBefore);
  });

  it('answered only in reasoning: ONE reminder; its own silent turn brings no second', async () => {
    const remindersBefore = countReminders();
    await startTurnAndSendMidTurn('OC-7', 'OC-8');
    flow.deliver(sessionId, 'OC-8');
    flow.reason(sessionId, 'msg_OC-8_a', 'Answering the person in my head.');
    flow.callTool(sessionId, 'msg_OC-8_a', 'read', { path: 'README.md' });
    await flow.endTurn(sessionId);
    await deliverReminder(remindersBefore);
    flow.reason(sessionId, 'msg_reminder_a', 'Still answering in my head.');
    await topic.waitForMessage('the thinking line', (message) => message.text === thinkingLine);
    await flow.endTurn(sessionId);
    await topic.waitForNoMessage('the thinking line to go', (message) => message.text === thinkingLine);
    await runPlainTurn('OC-9');
    assert.equal(countReminders(), remindersBefore + 1);
  });

  it('the line of a tool that a turn says nothing after goes at the turn\'s end', async () => {
    await flow.beginTurn(threadId, 'OC-30 run the build');
    flow.callTool(sessionId, 'msg_OC-30_a', 'read', { path: 'README.md' });
    const checkIsToolLine = (message: { text: string }): boolean => message.text.startsWith('✅') && message.text.includes('README.md');
    await topic.waitForMessage('the tool line', checkIsToolLine);
    await flow.endTurn(sessionId);
    await topic.waitForNoMessage('the tool line to go', checkIsToolLine);
  });

  it('a send by the step that already ran when the message was posted is no answer → one reminder', async () => {
    const remindersBefore = countReminders();
    await startTurnAndSendMidTurn('OC-13', 'OC-14');
    // The step `msg_OC-13_a` started before the server delivered the message.
    flow.callTool(sessionId, 'msg_OC-13_a', sendToolName);
    flow.deliver(sessionId, 'OC-14');
    flow.reason(sessionId, 'msg_OC-14_a', 'Answering the person in my head.');
    await flow.endTurn(sessionId);
    await deliverReminder(remindersBefore);
    flow.callTool(sessionId, 'msg_reminder_b', sendToolName);
    await flow.endTurn(sessionId);
    await runPlainTurn('OC-15');
    assert.equal(countReminders(), remindersBefore + 1);
  });

  it('the person interrupts after the message was taken in: no reminder', async () => {
    const remindersBefore = countReminders();
    await startTurnAndSendMidTurn('OC-10', 'OC-11');
    flow.deliver(sessionId, 'OC-11');
    flow.reason(sessionId, 'msg_OC-11_a', 'Thinking about the person\'s message.');
    const interruptsBefore = flow.countInterrupts(sessionId);
    flow.fakeTelegram.pushOperatorMessage(threadId, '/esc');
    await flow.waitFor('/esc to interrupt', () => flow.countInterrupts(sessionId) > interruptsBefore);
    await flow.endTurn(sessionId, 'interrupted');
    await runPlainTurn('OC-12');
    assert.equal(countReminders(), remindersBefore);
  });

  it('posted while the agent still streams: the words streamed before it still reach the topic', async () => {
    const remindersBefore = countReminders();
    await flow.beginTurn(threadId, 'OC-19 a long task');
    flow.say(sessionId, 'msg_OC-19_a', 'Words streamed before the message.');
    const tokenTimer = setInterval(() => flow.say(sessionId, 'msg_OC-19_a', ' More.'), tokenIntervalMs);
    try {
      // Posted at once, without waiting for the topic: the sentence is still in the bot's batch window.
      await flow.sendPrompt(threadId, 'OC-20 what about this?');
    } finally {
      clearInterval(tokenTimer);
    }
    flow.say(sessionId, 'msg_OC-19_a', ' Words after the message.');
    await topic.waitForMessage('the words streamed before the post', (message) => message.text.includes('Words streamed before the message.'));
    flow.deliver(sessionId, 'OC-20');
    flow.callTool(sessionId, 'msg_OC-20_a', sendToolName);
    await flow.endTurn(sessionId);
    await runPlainTurn('OC-21');
    assert.equal(countReminders(), remindersBefore);
  });

  it('a failed send whose retry posted nothing here: its «❌» leaves the topic, and a send that worked shows no line', async () => {
    await flow.beginTurn(threadId, 'OC-22 tell the other topic');
    flow.failTool(sessionId, 'msg_OC-22_a', sendToolName, sendFailureText);
    const failureMessage = await topic.waitForMessage('the failure line', (message) => message.text.includes(sendFailureText));
    flow.callTool(sessionId, 'msg_OC-22_b', sendToolName);
    await flow.waitFor('the failure line to go', () => !topic.listMessages().includes(failureMessage));
    await flow.endTurn(sessionId);
    await runPlainTurn('OC-23');
    const shownTexts = ['sendMessage', 'editMessageText'].flatMap((method) => flow.fakeTelegram.listCalls(method)).map((call) => String(call.payload.text));
    assert.deepEqual(shownTexts.filter((text) => text.includes(sendToolName)), [`❌ ${sendToolName}: ${sendFailureText}`]);
  });
});
