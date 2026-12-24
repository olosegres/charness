/**
 * @description The sub-agents of a conversation on OpenCode 2, which run on by themselves after their parent's turn ends, at
 * PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`). One flow, in order:
 *
 *   boot → a turn starts two sub-agents and ends: one status line in the topic
 *   → one ends and reports: the parent's own turn on the report is shown; the last one ends: the status line goes
 *   → the provider makes the conversation's turn retry while a sub-agent runs, and a message comes: the turn is stopped for
 *     it, the sub-agent is not
 *   → `/esc` while a sub-agent runs after its parent's turn: the sub-agent is stopped, then the parent
 *   → the server restarts while a sub-agent runs: the topic is told what was lost, and the conversation is told too
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const threadId = 194;
const folder = 'ocv2-subagents';
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2sub-', folders: [folder] });
const statusLineStart = '🤖 sub-agent:';
let topic: TopicDriver;
let sessionId = '';

const listStatusLines = () => topic.listMessages().filter((message) => message.text.startsWith(statusLineStart)).map((message) => message.text);

/** A turn that starts these sub-agents (`id` → title) and ends, leaving them running. */
async function startWithSubagents(prompt: string, subagents: Record<string, string>): Promise<void> {
  await flow.beginTurn(threadId, prompt);
  // A turn with no step of the model's is one the bot takes for a stuck session.
  flow.callTool(sessionId, `msg_${Object.keys(subagents)[0]}`, 'subagent');
  for (const [childId, title] of Object.entries(subagents)) flow.startSubagent(folder, sessionId, childId, title);
  await flow.endTurn(sessionId);
}

describe('Sub-agents on OpenCode 2 end to end: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    topic = flow.createDriver(threadId);
  });

  after(() => flow.tearDown());

  it('a turn starts two sub-agents and ends: the topic keeps one status line', async () => {
    await flow.boot();
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    sessionId = await flow.sendPrompt(threadId, 'SUB-0 hello');
    flow.deliver(sessionId, 'SUB-0');
    flow.say(sessionId, 'msg_hello', 'Hello.');
    await flow.endTurn(sessionId);

    await startWithSubagents('SUB-1 count the files and read the logs', { ses_count: 'count files', ses_logs: 'read logs' });
    await topic.waitForMessage('the status line', (message) => message.text.startsWith(statusLineStart));
    assert.equal(listStatusLines().length, 1);
  });

  it('a sub-agent\'s report starts the parent\'s own turn, shown; the line goes with the last sub-agent', async () => {
    flow.endSubagent('ses_count');
    flow.addSubagentReport(sessionId, 'ses_count', 'REPORT-count');
    flow.deliver(sessionId, 'REPORT-count');
    flow.say(sessionId, 'msg_report', 'The count is 42.');
    await topic.waitForMessage('the answer on the report', (message) => message.text.includes('The count is 42.'));
    await flow.endTurn(sessionId);
    assert.equal(listStatusLines().length, 1, 'the other sub-agent still runs');

    flow.endSubagent('ses_logs');
    await flow.waitFor('the status line to go', () => listStatusLines().length === 0);
  });

  it('a message during a provider retry stops the waiting turn and leaves the sub-agent running', async () => {
    await flow.beginTurn(threadId, 'SUB-RETRY lint the module');
    flow.callTool(sessionId, 'msg_lint', 'subagent');
    flow.startSubagent(folder, sessionId, 'ses_lint', 'lint module');
    flow.scheduleRetry(sessionId, { type: 'provider.rate-limit', message: 'Rate limit reached for requests per minute.' }, 40 * 1000);
    await topic.waitForMessage('the retry notice', (message) => message.text.includes('⏳ Provider error'));
    flow.fakeTelegram.pushOperatorMessage(threadId, 'SUB-WAKE and the tests');
    await flow.waitFor('the waiting turn to be stopped', () => flow.countInterrupts(sessionId) === 1);
    await flow.endTurn(sessionId, 'interrupted');
    await flow.waitFor('the message to reach the conversation', () => flow.listPrompts().some((prompt) => prompt.text.includes('SUB-WAKE')));
    assert.equal(flow.countInterrupts('ses_lint'), 0, 'the sub-agent is left to finish');
    flow.deliver(sessionId, 'SUB-WAKE');
    flow.say(sessionId, 'msg_wake', 'Running the tests too.');
    await topic.waitForMessage('the answer', (message) => message.text.includes('Running the tests too.'));
    await flow.endTurn(sessionId);
    flow.endSubagent('ses_lint');
    await flow.waitFor('the status line to go', () => listStatusLines().length === 0);
  });

  it('`/esc` while a sub-agent runs after its parent\'s turn stops the sub-agent, then the parent', async () => {
    await startWithSubagents('SUB-2 watch the build', { ses_build: 'watch build' });
    await topic.waitForMessage('the status line', (message) => message.text.startsWith(statusLineStart));
    const requestsBefore = flow.fake.requests.length;
    const interruptsBefore = flow.countInterrupts(sessionId);
    flow.fakeTelegram.pushOperatorMessage(threadId, '/esc');
    await flow.waitFor('the parent to be stopped', () => flow.countInterrupts(sessionId) === interruptsBefore + 1);

    const interrupted = flow.fake.requests.slice(requestsBefore).filter((request) => request.path.endsWith('/interrupt')).map((request) => request.path);
    assert.deepEqual(interrupted, ['/api/session/ses_build/interrupt', `/api/session/${sessionId}/interrupt`]);
    flow.endSubagent('ses_build', 'interrupted');
    await flow.waitFor('the status line to go', () => listStatusLines().length === 0);
  });

  it('the server restarts while a sub-agent runs: the topic is told what was lost, and the same conversation too', async () => {
    await startWithSubagents('SUB-3 index the sources', { ses_index: 'index sources' });
    await topic.waitForMessage('the status line', (message) => message.text.startsWith(statusLineStart));
    const promptsBefore = flow.listPrompts().length;
    // A restarted server runs nothing, and the stream to the old one ends.
    flow.fake.activeSessionIds.clear();
    flow.fake.dropStreams();

    await topic.waitForMessage('the lost-work line', (message) => message.text.includes('its own work was pending') && message.text.includes('index sources'));
    await flow.waitFor('the conversation to be told', () => flow.listPrompts().length > promptsBefore);
    const [note] = flow.listPrompts().slice(promptsBefore);
    assert.equal(note.sessionId, sessionId);
    assert.ok(note.text.includes('index sources'), note.text);
    await flow.waitFor('the status line to go', () => listStatusLines().length === 0);
  });
});
