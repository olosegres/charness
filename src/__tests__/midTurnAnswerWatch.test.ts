/**
 * @description The json-stream adapter's mid-turn answer watch (`utils/midTurnAnswerWatch.ts`), in the branches the process-level flows
 * do not reach: a turn the person interrupts, a turn that ends in an error, a person's message that OPENS a turn instead of joining
 * one, a message the bot itself writes into a running turn (a reminder, a nudge), the agent's names of the bot's send tools, and which
 * forwarded prompts are watched at all (a message that opened a request is not); on OpenCode, a compaction summary that streams into
 * the topic and a turn that fails.
 * The answered / unanswered / reminder-turn cases run end to end in `midTurnAnswerReminderE2e.test.ts` (json-stream) and
 * `midTurnAnswerReminderOpenCodeE2e.test.ts` (OpenCode, the interrupt included).
 *
 * Frames are the shapes of the CLI's stream-json; the FIFO write is the adapter's test seam, no `claude` process is involved.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { checkIsMidTurnAnswerWatched, checkIsVisibleAnswerTool } from '../utils/midTurnAnswerWatch';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { getWatchAfterMidTurnMessage } from '../utils/midTurnAnswerWatch';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';

const key: SessionKey = makeTelegramKey(-100999666, 83);
const sessionId = 'sess-mid-turn';

const initFrame = JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model' }) + '\n';
const echoFrame = (text: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, isReplay: true }) + '\n';
const thinkingFrame = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Thinking.' } } }) + '\n';
const toolUseFrame = (tool: string): string =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${tool}`, name: tool, input: {} }] }, parent_tool_use_id: null, session_id: sessionId }) + '\n';
const resultFrame = (isError: boolean): string => JSON.stringify({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: isError ? 'API Error: 500' : '' }) + '\n';

const created: Array<{ adapter: ClaudeJsonStreamAdapter; session: StreamSession }> = [];

afterEach(() => {
  for (const { adapter, session } of created.splice(0)) adapter['clearTimers'](session);
});

function createAdapter(): { adapter: ClaudeJsonStreamAdapter; session: StreamSession; reminders: SessionKey[] } {
  const adapter = new ClaudeJsonStreamAdapter({ lifecycle: 'idle', writeFifo: async () => {} });
  const session = createStreamSessionFixture({ key, pid: process.pid, sessionId });
  adapter['sessions'].set(keyToString(key), session);
  created.push({ adapter, session });
  const reminders: SessionKey[] = [];
  adapter.on('midTurnAnswerMissing', (reminderKey: SessionKey) => reminders.push(reminderKey));
  // An `apiError` / `output` with no listener would be fine; an `error` event must never fire here.
  adapter.on('error', (_key: SessionKey, error: Error) => assert.fail(error.message));
  return { adapter, session, reminders };
}

/** A turn opened by `first` that has streamed reasoning and a tool call, with the person's `second` taken into it. */
async function startTurnWithMidTurnMessage(adapter: ClaudeJsonStreamAdapter, session: StreamSession, second: { text: string; isPersonInput: boolean }): Promise<void> {
  await adapter.sendInputAndWait(key, 'first', { isPersonInput: true });
  adapter['onStdout'](session, initFrame + echoFrame('first') + thinkingFrame + toolUseFrame('Read'));
  await adapter.sendInputAndWait(key, second.text, { isPersonInput: second.isPersonInput });
  adapter['onStdout'](session, echoFrame(second.text) + thinkingFrame + toolUseFrame('Read'));
}

describe('json-stream adapter — the mid-turn answer watch', () => {
  it('the control: a person\'s message taken in mid-turn, then only reasoning and a tool call, then a normal end → one reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isPersonInput: true });
    adapter['onStdout'](session, resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });

  it('the person interrupts the turn (`/esc`) → no reminder, also when the CLI then writes an error result', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isPersonInput: true });
    adapter.sendEscape(key);
    adapter['onStdout'](session, resultFrame(true));
    assert.deepEqual(reminders, []);
  });

  it('the turn ends in an error → no reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isPersonInput: true });
    adapter['onStdout'](session, resultFrame(true));
    assert.deepEqual(reminders, []);
  });

  it('a person\'s message that OPENS a turn (echoed before the agent streamed anything) is no mid-turn message → no reminder for a silent turn', async () => {
    const { adapter, session, reminders } = createAdapter();
    await adapter.sendInputAndWait(key, 'only', { isPersonInput: true });
    adapter['onStdout'](session, initFrame + echoFrame('only') + thinkingFrame + toolUseFrame('Read') + resultFrame(false));
    assert.deepEqual(reminders, []);
  });

  it('a message the bot itself writes into a running turn (a reminder, a nudge) is watched by nobody → no reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'bot line', isPersonInput: false });
    adapter['onStdout'](session, resultFrame(false));
    assert.deepEqual(reminders, []);
  });

  it('a sub-agent\'s call of a send tool answers nothing: only the agent\'s own call counts', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isPersonInput: true });
    const subagentSend = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_sub', name: 'mcp__charness__send_messages_to_user', input: {} }] }, parent_tool_use_id: 'toolu_task', session_id: sessionId }) + '\n';
    adapter['onStdout'](session, subagentSend + resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });
});

describe('checkIsVisibleAnswerTool — the bot\'s send tools as each CLI names them', () => {
  it('Claude Code\'s and OpenCode\'s names of the three send tools count; a native question, another server\'s tool or a bare name does not', () => {
    for (const tool of ['send_messages_to_user', 'send_file_to_user', 'answer_request']) {
      assert.equal(checkIsVisibleAnswerTool(`mcp__charness__${tool}`), true, tool);
      assert.equal(checkIsVisibleAnswerTool(`charness_${tool}`), true, tool);
      assert.equal(checkIsVisibleAnswerTool(tool), false, `bare ${tool}`);
    }
    for (const tool of ['AskUserQuestion', 'question', 'mcp__telegram__send_message', 'mcp__charness__schedule_create', 'charness_todo_update']) {
      assert.equal(checkIsVisibleAnswerTool(tool), false, tool);
    }
  });
});

describe('checkIsMidTurnAnswerWatched — which forwarded prompts have their mid-turn answer watched', () => {
  it('a person\'s message that opened no request is watched; one that opened a request (the wake-ups remind its silent turn) and a bot-made prompt are not', () => {
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true }), true);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: null }), true);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: 'req_1' }), false);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: false }), false);
    assert.equal(checkIsMidTurnAnswerWatched({}), false);
  });
});

describe('OpenCode adapter — what answers a message taken in mid-turn, and a failed turn', () => {
  const openCodeKey = makeTelegramKey(-100999666, 84);
  const openCodeSessionId = 'ses_mid_turn';

  function createOpenCodeAdapter(): { adapter: OpenCodeAdapter; reminders: SessionKey[] } {
    const adapter = new OpenCodeAdapter();
    adapter['sessions'].set(keyToString(openCodeKey), createOpenCodeSessionFixture({
      key: openCodeKey, sessionId: openCodeSessionId, workDir: '/tmp/work', isBusy: true, midTurnAnswerWatch: getWatchAfterMidTurnMessage(),
    }));
    const reminders: SessionKey[] = [];
    adapter.on('midTurnAnswerMissing', (reminderKey: SessionKey) => reminders.push(reminderKey));
    adapter.on('output', () => {});
    return { adapter, reminders };
  }

  function getSession(adapter: OpenCodeAdapter) {
    const session = adapter['sessions'].get(keyToString(openCodeKey));
    assert.ok(session);
    return session;
  }

  it('a compaction summary streamed into the topic is the server\'s text, no answer → the reminder at the idle; the agent\'s own text is one → none', () => {
    const summary = createOpenCodeAdapter();
    const summarySession = getSession(summary.adapter);
    summarySession.isResponseCompactionSummary = true;
    summarySession.responseMessageId = 'msg_summary';
    summarySession.currentResponseText = 'The conversation so far.';
    summary.adapter['emitResponseTail'](openCodeKey, summarySession);
    summary.adapter['handleSessionIdle'](openCodeKey, { sessionID: openCodeSessionId });
    assert.deepEqual(summary.reminders, [openCodeKey]);

    const answered = createOpenCodeAdapter();
    const answeredSession = getSession(answered.adapter);
    answeredSession.currentResponseText = 'Here is the answer.';
    answered.adapter['emitResponseTail'](openCodeKey, answeredSession);
    answered.adapter['handleSessionIdle'](openCodeKey, { sessionID: openCodeSessionId });
    assert.deepEqual(answered.reminders, []);
  });

  it('a turn that fails (a provider error on the own session) → no reminder at its idle', () => {
    const { adapter, reminders } = createOpenCodeAdapter();
    adapter['handleOwnTurnFailure'](openCodeKey, { name: 'APIError', data: { message: 'Internal server error', statusCode: 500 } }, 'session.error');
    adapter['handleSessionIdle'](openCodeKey, { sessionID: openCodeSessionId });
    assert.deepEqual(reminders, []);
  });
});
