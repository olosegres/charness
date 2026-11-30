/**
 * @description The mid-turn answer watch (`utils/midTurnAnswerWatch.ts`) at adapter level, in the branches the process-level flows do
 * not reach.
 *
 * json-stream: a turn the person interrupts, a turn that ends in an error, a watched message that OPENS a turn instead of joining one, a
 * message the bot itself writes into a running turn (a reminder taken in mid-turn arms nothing: no loop), a sub-agent's send, a send
 * that FAILED (its `tool_result` is an error), a send under the bot's server name from before the rename.
 * OpenCode: the arm (a message posted while busy; not one posted while idle, nor one that replaces a provider retry), output of the step
 * that was streaming when the message was posted (never its answer), a send part that ended in `error`, a compaction summary, a turn
 * that fails, a wedged idle (its recovery replays the person's prompt — no reminder may replace it), a post that fails.
 * And which forwarded prompts are watched at all, and the agent's names of the bot's send tools.
 *
 * The answered / unanswered / reminder-turn / interrupt cases run end to end in `midTurnAnswerReminderE2e.test.ts` (json-stream) and
 * `midTurnAnswerReminderOpenCodeE2e.test.ts` (OpenCode). Frames and events are the shapes of the CLI's stream-json and of OpenCode's
 * event stream; no `claude` process and no OpenCode server is involved.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { OpenCodeAdapter, type OpenCodeSession } from '../adapters/openCodeAdapter';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { checkIsMidTurnAnswerWatched, checkIsVisibleAnswerTool, getWatchAfterMidTurnMessage } from '../utils/midTurnAnswerWatch';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';

const key: SessionKey = makeTelegramKey(-100999666, 83);
const sessionId = 'sess-mid-turn';
const sendToolName = 'mcp__charness__send_messages_to_user';

const initFrame = JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model' }) + '\n';
const echoFrame = (text: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, isReplay: true }) + '\n';
const thinkingFrame = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Thinking.' } } }) + '\n';
const toolUseFrame = (tool: string, toolUseId: string = `toolu_${tool}`, parentToolUseId: string | null = null): string =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: tool, input: {} }] }, parent_tool_use_id: parentToolUseId, session_id: sessionId }) + '\n';
const toolResultFrame = (toolUseId: string, isError: boolean): string =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: isError ? 'Nothing was sent.' : 'Delivered 1 message: 1 text.', is_error: isError }] }, parent_tool_use_id: null, session_id: sessionId }) + '\n';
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
  // An `error` event must never fire here.
  adapter.on('error', (_key: SessionKey, error: Error) => assert.fail(error.message));
  return { adapter, session, reminders };
}

/** A turn opened by `first` that has streamed reasoning and a tool call, with `second` taken into it. */
async function startTurnWithMidTurnMessage(adapter: ClaudeJsonStreamAdapter, session: StreamSession, second: { text: string; isWatched: boolean }): Promise<void> {
  await adapter.sendInputAndWait(key, 'first', { isMidTurnAnswerWatched: true });
  adapter['onStdout'](session, initFrame + echoFrame('first') + thinkingFrame + toolUseFrame('Read', 'toolu_read_1'));
  await adapter.sendInputAndWait(key, second.text, { isMidTurnAnswerWatched: second.isWatched });
  adapter['onStdout'](session, echoFrame(second.text) + thinkingFrame + toolUseFrame('Read', 'toolu_read_2'));
}

describe('json-stream adapter — the mid-turn answer watch', () => {
  it('the control: a watched message taken in mid-turn, then only reasoning and a tool call, then a normal end → one reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });

  it('the person interrupts the turn (`/esc`) → no reminder, also when the CLI then writes an error result', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter.sendEscape(key);
    adapter['onStdout'](session, resultFrame(true));
    assert.deepEqual(reminders, []);
  });

  it('the turn ends in an error → no reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, resultFrame(true));
    assert.deepEqual(reminders, []);
  });

  it('a watched message that OPENS a turn (echoed before the agent streamed anything) is no mid-turn message → no reminder for a silent turn', async () => {
    const { adapter, session, reminders } = createAdapter();
    await adapter.sendInputAndWait(key, 'only', { isMidTurnAnswerWatched: true });
    adapter['onStdout'](session, initFrame + echoFrame('only') + thinkingFrame + toolUseFrame('Read') + resultFrame(false));
    assert.deepEqual(reminders, []);
  });

  it('a message the bot writes into a running turn — the reminder itself, taken in mid-turn of a turn a queued message opened — is watched by nobody → no second reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: midTurnReminderLine, isWatched: false });
    adapter['onStdout'](session, resultFrame(false));
    assert.deepEqual(reminders, []);
  });

  it('a sub-agent\'s call of a send tool answers nothing: only the agent\'s own call counts', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, toolUseFrame(sendToolName, 'toolu_sub', 'toolu_task') + toolResultFrame('toolu_sub', false) + resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });

  it('a send that FAILED (its tool_result is an error) answers nothing → one reminder; one that delivered answers → none', async () => {
    const failed = createAdapter();
    await startTurnWithMidTurnMessage(failed.adapter, failed.session, { text: 'second', isWatched: true });
    failed.adapter['onStdout'](failed.session, toolUseFrame(sendToolName, 'toolu_send') + toolResultFrame('toolu_send', true) + resultFrame(false));
    assert.deepEqual(failed.reminders, [key]);

    const delivered = createAdapter();
    await startTurnWithMidTurnMessage(delivered.adapter, delivered.session, { text: 'second', isWatched: true });
    delivered.adapter['onStdout'](delivered.session, toolUseFrame(sendToolName, 'toolu_send') + toolResultFrame('toolu_send', false) + resultFrame(false));
    assert.deepEqual(delivered.reminders, []);
  });

  it('an agent started before the rename sends under the old server name: that delivered send answers too → no reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, toolUseFrame('mcp__telegramBot__send_messages_to_user', 'toolu_old') + toolResultFrame('toolu_old', false) + resultFrame(false));
    assert.deepEqual(reminders, []);
  });
});

/** The bot's reminder line, as the adapter sees it: input like any other, not watched. */
const midTurnReminderLine = '[charness] the reminder line';

describe('checkIsVisibleAnswerTool — the bot\'s send tools as each CLI names them', () => {
  it('both send tools under Claude Code\'s and OpenCode\'s names, the current and the pre-rename server name, count; answer_request, a native question, another tool or a bare name do not', () => {
    for (const tool of ['send_messages_to_user', 'send_file_to_user']) {
      for (const name of [`mcp__charness__${tool}`, `charness_${tool}`, `mcp__telegramBot__${tool}`, `telegramBot_${tool}`]) {
        assert.equal(checkIsVisibleAnswerTool(name), true, name);
      }
      assert.equal(checkIsVisibleAnswerTool(tool), false, `bare ${tool}`);
    }
    for (const tool of ['mcp__charness__answer_request', 'charness_answer_request', 'AskUserQuestion', 'question', 'mcp__telegram__send_message', 'mcp__charness__schedule_create', 'charness_todo_update']) {
      assert.equal(checkIsVisibleAnswerTool(tool), false, tool);
    }
  });
});

describe('checkIsMidTurnAnswerWatched — which forwarded prompts have their mid-turn answer watched', () => {
  it('a person\'s message that opened no request, in a view that shows the stream, is watched; one that opened a request, one in «Answers only», and a bot-made prompt are not', () => {
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true }, true), true);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: null }, true), true);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: 'req_1' }, true), false);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: null }, false), false);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: false }, true), false);
    assert.equal(checkIsMidTurnAnswerWatched({}, true), false);
  });
});

describe('OpenCode adapter — the arm, what answers a message posted mid-turn, and the turns that owe nothing', () => {
  const openCodeKey = makeTelegramKey(-100999666, 84);
  const openCodeSessionId = 'ses_mid_turn';

  interface OpenCodeHarness {
    adapter: OpenCodeAdapter;
    session: OpenCodeSession;
    reminders: SessionKey[];
    noResponses: SessionKey[];
  }

  function createOpenCodeAdapter(overrides: Partial<OpenCodeSession> = {}, postOutcome: 'accepted' | 'refused' = 'accepted'): OpenCodeHarness {
    const adapter = new OpenCodeAdapter();
    const session = createOpenCodeSessionFixture({ key: openCodeKey, sessionId: openCodeSessionId, workDir: '/tmp/work', isBusy: true, ...overrides });
    adapter['sessions'].set(keyToString(openCodeKey), session);
    adapter['apiRequest'] = (async () => {
      if (postOutcome === 'refused') throw new Error('fetch failed');
      return {};
    }) as OpenCodeAdapter['apiRequest'];
    const reminders: SessionKey[] = [];
    const noResponses: SessionKey[] = [];
    adapter.on('midTurnAnswerMissing', (reminderKey: SessionKey) => reminders.push(reminderKey));
    adapter.on('noResponse', (noResponseKey: SessionKey) => noResponses.push(noResponseKey));
    adapter.on('output', () => {});
    adapter.on('status', () => {});
    adapter.on('error', () => {});
    return { adapter, session, reminders, noResponses };
  }

  function announceAssistantMessage(harness: OpenCodeHarness, messageId: string): void {
    harness.adapter['handleMessageUpdate'](openCodeKey, { info: { role: 'assistant', id: messageId, sessionID: openCodeSessionId } });
  }

  function streamText(harness: OpenCodeHarness, messageId: string, text: string): void {
    harness.adapter['handlePartUpdate'](openCodeKey, { sessionID: openCodeSessionId, messageID: messageId, partID: `${messageId}_text`, field: 'text', delta: text }, false);
  }

  function emitToolPart(harness: OpenCodeHarness, messageId: string, tool: string, status: 'completed' | 'error'): void {
    harness.adapter['handlePartUpdate'](openCodeKey, { part: { id: `${messageId}_${tool}`, messageID: messageId, sessionID: openCodeSessionId, type: 'tool', tool, state: { status } } }, false);
  }

  function idle(harness: OpenCodeHarness): void {
    harness.adapter['handleSessionIdle'](openCodeKey, { sessionID: openCodeSessionId });
  }

  /** A turn streaming the text of its step `msg_a`, then a watched message posted into it. */
  function postIntoStreamingStep(harness: OpenCodeHarness): void {
    announceAssistantMessage(harness, 'msg_a');
    streamText(harness, 'msg_a', 'Now let me check ');
    harness.adapter.sendInput(openCodeKey, 'what about this?', { isMidTurnAnswerWatched: true });
  }

  it('output of the step that was streaming when the message was posted is no answer — its sentence goes on, then the next step only reasons → one reminder; text of the NEXT step answers → none', () => {
    const unanswered = createOpenCodeAdapter();
    postIntoStreamingStep(unanswered);
    streamText(unanswered, 'msg_a', 'the parser.');
    emitToolPart(unanswered, 'msg_a', 'charness_send_messages_to_user', 'completed');
    unanswered.adapter['flushOutput'](openCodeKey);
    announceAssistantMessage(unanswered, 'msg_b');
    idle(unanswered);
    assert.deepEqual(unanswered.reminders, [openCodeKey]);

    const answered = createOpenCodeAdapter();
    postIntoStreamingStep(answered);
    announceAssistantMessage(answered, 'msg_b');
    streamText(answered, 'msg_b', 'Here is the answer.');
    idle(answered);
    assert.deepEqual(answered.reminders, []);
  });

  it('a send part of the next step that ended in `error` answers nothing → one reminder; a `completed` one answers → none', () => {
    const failed = createOpenCodeAdapter();
    postIntoStreamingStep(failed);
    announceAssistantMessage(failed, 'msg_b');
    emitToolPart(failed, 'msg_b', 'charness_send_messages_to_user', 'error');
    idle(failed);
    assert.deepEqual(failed.reminders, [openCodeKey]);

    const delivered = createOpenCodeAdapter();
    postIntoStreamingStep(delivered);
    announceAssistantMessage(delivered, 'msg_b');
    emitToolPart(delivered, 'msg_b', 'charness_send_messages_to_user', 'completed');
    idle(delivered);
    assert.deepEqual(delivered.reminders, []);
  });

  it('the arm: a watched message posted while busy arms; one posted while idle, one that replaces a provider retry, and a bot prompt do not', () => {
    const busy = createOpenCodeAdapter();
    busy.adapter.sendInput(openCodeKey, 'mid-turn', { isMidTurnAnswerWatched: true });
    assert.equal(busy.session.midTurnAnswerWatch.isArmed, true);

    const idleSession = createOpenCodeAdapter({ isBusy: false });
    idleSession.adapter.sendInput(openCodeKey, 'opens a turn', { isMidTurnAnswerWatched: true });
    assert.equal(idleSession.session.midTurnAnswerWatch.isArmed, false);
    // Its turn then only reasons: no reminder at its idle.
    announceAssistantMessage(idleSession, 'msg_only');
    idle(idleSession);
    assert.deepEqual(idleSession.reminders, []);

    const retry = createOpenCodeAdapter({ providerRetrySignature: 'retry-1' });
    retry.adapter.sendInput(openCodeKey, 'replaces the retry', { isMidTurnAnswerWatched: true });
    assert.equal(retry.session.midTurnAnswerWatch.isArmed, false);

    const botPrompt = createOpenCodeAdapter();
    botPrompt.adapter.sendInput(openCodeKey, 'a bot prompt');
    assert.equal(botPrompt.session.midTurnAnswerWatch.isArmed, false);
  });

  it('a compaction summary streamed into the topic is the server\'s text, no answer → the reminder at the idle; the agent\'s own text is one → none', () => {
    const summary = createOpenCodeAdapter({ midTurnAnswerWatch: getWatchAfterMidTurnMessage() });
    summary.session.isResponseCompactionSummary = true;
    summary.session.responseMessageId = 'msg_summary';
    summary.session.currentResponseText = 'The conversation so far.';
    summary.adapter['emitResponseTail'](openCodeKey, summary.session);
    idle(summary);
    assert.deepEqual(summary.reminders, [openCodeKey]);

    const answered = createOpenCodeAdapter({ midTurnAnswerWatch: getWatchAfterMidTurnMessage() });
    answered.session.currentResponseText = 'Here is the answer.';
    answered.adapter['emitResponseTail'](openCodeKey, answered.session);
    idle(answered);
    assert.deepEqual(answered.reminders, []);
  });

  it('a turn that fails (a provider error on the own session) → no reminder at its idle', () => {
    const harness = createOpenCodeAdapter({ midTurnAnswerWatch: getWatchAfterMidTurnMessage() });
    harness.adapter['handleOwnTurnFailure'](openCodeKey, { name: 'APIError', data: { message: 'Internal server error', statusCode: 500 } }, 'session.error');
    idle(harness);
    assert.deepEqual(harness.reminders, []);
  });

  it('a wedged idle — the message was posted and the session idled with nothing after it — goes to the wedge recovery (which replays the person\'s prompt), never to a reminder', () => {
    const harness = createOpenCodeAdapter();
    postIntoStreamingStep(harness);
    idle(harness);
    assert.deepEqual(harness.noResponses, [openCodeKey], 'the wedge is reported');
    assert.deepEqual(harness.reminders, [], 'no reminder replaces the prompt its recovery replays');
  });

  it('a post that fails: the agent never got the message, so the watch is put back and the running turn\'s idle owes no reminder', async () => {
    const harness = createOpenCodeAdapter({}, 'refused');
    postIntoStreamingStep(harness);
    assert.equal(harness.session.midTurnAnswerWatch.isArmed, true, 'armed while the post is on its way');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(harness.session.midTurnAnswerWatch.isArmed, false, 'put back once the post failed');
    harness.session.isBusy = true;
    announceAssistantMessage(harness, 'msg_b');
    idle(harness);
    assert.deepEqual(harness.reminders, []);
  });
});
