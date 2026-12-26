/**
 * @description `/sleep` on a topic of an instance moved to OpenCode 2, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`); the OpenCode 1 run is `sleepCommandOpenCodeE2e.test.ts`. One flow, in order:
 *
 *   boot → a conversation that answered one turn
 *   → `/sleep` while a command the agent started runs on: it sleeps at once — the command is ended and named, the server is asked to
 *     interrupt the conversation, `/status` says it sleeps
 *   → the next message resumes the SAME conversation and its prompt carries the sleep's note
 *   → asleep again, `/opencode <text>` resumes it too and the text reaches it once
 *   → while that turn runs, `/opencode <text>` sends its text into the same conversation, where it waits unread
 *   → `/sleep`, confirmed over that turn: the waiting message starts nothing and goes with the next message, once
 *   → the same in a topic whose messages are requests (`/verbosity answers`): their requests close, so the waiting message is told
 *     as not read, and never runs
 *   → `/quit` while it sleeps with a waiting message: told too, and OpenCode no longer holds it
 *   → the server loses a sleeping conversation with a waiting message: the next message says that it could not be resumed, tells
 *     the lost message and goes to a new conversation
 *   → another topic of the folder picks the conversation in `/sessions` while a message waits in it: the topic that loses it is
 *     told, the message's request closes, and it does not run in the other topic
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { enDict } from '../i18n/en';
import { assertOnceSaved, readPersistedState } from './e2e/fallbackFlowKit';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const threadId = 183;
const pickingThreadId = 184;
const folder = 'ocv2-sleep';
const asleepTitle = '💤 Asleep. Your next message wakes the agent.';
const sleepNoteStart = '[charness] The operator put this topic to sleep with /sleep at ';
const notReadLine = enDict['agent.queued_prompt_dropped_by_command'];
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

function listInboxTexts(): string[] {
  return flow.fake.inbox.map((item) => item.text);
}

function countPrompts(label: string): number {
  return flow.listPrompts().filter((prompt) => prompt.text.includes(label)).length;
}

function countNotReadLines(): number {
  return topic.listMessages().filter((message) => message.text === notReadLine).length;
}

/** `/sleep` over a running turn: the person confirms, the server ends the turn it was asked to stop, the topic sleeps. */
async function sleepOverRunningTurn(): Promise<void> {
  const question = await topic.sendAndAwaitReply('/sleep', enDict['sleep.confirmTurnText']);
  const interruptsBefore = flow.countInterrupts(sessionId);
  const isAsleep = topic.waitForMessageText('the topic to sleep', question, (text) => text.startsWith(asleepTitle));
  await topic.tapAndAwaitAnswer(question, topic.getButtonData(question, enDict['sleep.sleepButtonLabel']));
  await flow.waitFor('the interrupt', () => flow.countInterrupts(sessionId) > interruptsBefore);
  await flow.endTurn(sessionId, 'interrupted');
  await isAsleep;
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

  it('/sleep while a command runs on: it sleeps at once and names the command it ended, the server is asked to stop it, and /status says it sleeps', async () => {
    const job = { id: 'job_dev', sessionID: sessionId, kind: 'shell', status: 'running', command: 'npm run dev' } as const;
    flow.fake.jobs.push({ ...job });
    flow.fake.emit('experimental.job.updated', { info: { ...job, time: { started: Date.now() } } });
    const interruptsBefore = flow.countInterrupts(sessionId);
    const asleep = topic.sendAndAwaitReply('/sleep', asleepTitle);
    // The report of the ended command starts a turn, which the server is asked to stop.
    await flow.waitFor('the interrupt', () => flow.fake.jobs.length === 0 && flow.countInterrupts(sessionId) > interruptsBefore);
    flow.fake.activeSessionIds.delete(sessionId);
    const result = await asleep;
    assert.equal(result.text, `${asleepTitle}\nStopped inside the agent: background tasks: «npm run dev».`);
    assert.deepEqual(flow.fake.jobs.filter((entry) => entry.status === 'running'), []);
    assert.equal(result.reply_markup, undefined, 'no question: no turn ran');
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

  it('/sleep over a running turn with a message behind it: the message starts nothing and goes with the next one, once', async () => {
    assert.equal(listInboxTexts().length, 1, 'TASK-4 waits behind TASK-3\'s turn');
    await sleepOverRunningTurn();
    assert.equal(listInboxTexts().filter((text) => text.includes('TASK-4')).length, 1, 'the server keeps it');

    assert.equal(await flow.sendPrompt(threadId, 'TASK-5 go on'), sessionId);
    assert.deepEqual(listInboxTexts().map((text) => /TASK-\d/.exec(text)?.[0]), ['TASK-4', 'TASK-5'], 'the next message takes it along, in order');
    assert.equal(countPrompts('TASK-4'), 1, 'it was sent once');
    flow.deliver(sessionId, 'TASK-4');
    flow.deliver(sessionId, 'TASK-5');
    await answer('msg_a5', 'The docs are written.');
    assert.deepEqual(listInboxTexts(), []);
    assert.equal(countNotReadLines(), 0, 'nothing is lost, so nothing is told');
  });

  it('the same when messages are requests: the waiting one is told as not read, once, and never runs', async () => {
    await topic.sendAndAwaitReply('/verbosity answers', 'This topic shows:');
    await flow.beginTurn(threadId, 'TASK-6 write the changelog');
    await flow.sendPrompt(threadId, 'TASK-7 and the release notes');
    await sleepOverRunningTurn();
    await topic.waitForMessage('the line about the message', (message) => message.text === notReadLine);
    assert.deepEqual(listInboxTexts(), [], 'the server no longer holds it');

    await topic.sendAndAwaitReply('/verbosity stream', 'This topic shows:');
    assert.equal(await flow.beginTurn(threadId, 'TASK-8 what is left?'), sessionId);
    await answer('msg_a8', 'Nothing is left.');
    assert.equal(countPrompts('TASK-7'), 1, 'it did not come back');
    assert.equal(countNotReadLines(), 1);
  });

  it('/quit while it sleeps with a message waiting: the person is told, and OpenCode no longer holds the message', async () => {
    await flow.beginTurn(threadId, 'TASK-9 one more thing');
    await flow.sendPrompt(threadId, 'TASK-10 and another');
    await sleepOverRunningTurn();
    assert.equal(countNotReadLines(), 1, 'the sleep keeps it');

    await topic.sendAndAwaitReply('/quit', enDict['agent.sleeping_released']);
    await flow.waitFor('the second line about a message', () => countNotReadLines() === 2);
    await flow.waitFor('the message to leave OpenCode\'s inbox', () => listInboxTexts().length === 0);
  });

  it('a sleeping conversation the server lost with a message waiting: the next message says both and goes to a new one', async () => {
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    sessionId = await flow.beginTurn(threadId, 'TASK-11 the last chapter');
    await flow.sendPrompt(threadId, 'TASK-12 and the index');
    await sleepOverRunningTurn();
    const lostId = sessionId;
    flow.fake.sessions.splice(flow.fake.sessions.findIndex((session) => session.id === lostId), 1);
    flow.fake.inbox.length = 0;

    sessionId = await flow.beginTurn(threadId, 'TASK-13 are you there');
    assert.notEqual(sessionId, lostId);
    await topic.waitForMessage('the «could not resume» line', (message) => message.text.startsWith(enDict['agent.resume_failed_fresh'].split('{')[0]));
    await flow.waitFor('the line about the lost message', () => countNotReadLines() === 3);
    await answer('msg_a13', 'I am here.');
    assert.equal(countPrompts('TASK-12'), 1, 'it is not in the new conversation');
    assert.equal(countNotReadLines(), 3);
  });

  it('another topic picks the conversation while a message waits in it: the losing topic is told, once, and it runs nowhere', async () => {
    await topic.sendAndAwaitReply('/verbosity answers', 'This topic shows:');
    await flow.beginTurn(threadId, 'TASK-14 translate it');
    await flow.sendPrompt(threadId, 'TASK-15 and proofread');
    const picking = flow.createDriver(pickingThreadId);
    await picking.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await picking.sendAndAwaitReply('/opencode', 'ready in');
    flow.fakeTelegram.pushOperatorMessage(pickingThreadId, '/sessions');
    const list = await picking.waitForMessage('the session list', (message) => picking.getKeyboardData(message).flat().includes('resume_0'));
    // The list is the server's, the newest first.
    const row = flow.listSessionIds(folder).reverse().indexOf(sessionId);
    await picking.tapAndAwaitAnswer(list, `resume_${row}`);
    await picking.waitForMessage('the pick to be over', (message) => message.text === enDict['session.resumed']);

    await flow.waitFor('the line about the lost message', () => countNotReadLines() === 4);
    assert.deepEqual(listInboxTexts(), [], 'nothing is left to run in the other topic');
    await assertOnceSaved(() => assert.deepEqual(
      Object.values(readPersistedState(flow.getLayout()).openRequests ?? {}).filter((request) => request.prompt?.includes('TASK-15')),
      [],
      'no request waits for an answer to it',
    ));
    assert.equal(await flow.sendPrompt(pickingThreadId, 'TASK-16 go on here'), sessionId, 'the conversation is the other topic\'s');
    assert.equal(countPrompts('TASK-15'), 1);
    assert.equal(countNotReadLines(), 4);
    assert.ok(!picking.listMessages().some((message) => message.text === notReadLine), 'the topic that took it lost nothing');
  });
});
