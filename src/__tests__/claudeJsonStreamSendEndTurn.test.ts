/**
 * @description What the json-stream adapter does with a turn the bot's end-turn hook stopped right at `send_messages_to_user`
 * (TGC-69): Claude Code ends such a turn with an ordinary successful `result` — `stop_reason: tool_use`, `terminal_reason:
 * hook_stopped`, an EMPTY `result` text (measured on 2.1.346; the frame below is that run's, trimmed) — and no text after the tool.
 *
 * Load-bearing intent:
 *   - the turn counts as finished normally: `turnEnded` once, the session no longer busy (the status line, the topic's mark and the
 *     typing indicator follow those), no error and no «Claude error» line;
 *   - nothing more is posted: the empty `result` adds no text, and text the agent streamed before the send goes out once;
 *   - a mid-turn message answered by that send gets no reminder;
 *   - a message written while the send ran is still on its way at that end (`hasInputOnItsWay`), so the per-turn stop does not cut it
 *     off, and the CLI's next turn answers it as usual.
 *
 * Frames are the shapes of the CLI's stream-json; the FIFO write is the adapter's test seam, no `claude` process is involved.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { ClaudeJsonStreamAdapter, streamOutputBatchMs, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { TurnEndedEvent } from '../types';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { sendEndTurnConfirmation } from '../scheduler/sentReplyRule';

const key: SessionKey = makeTelegramKey(-100999444, 84);
const sessionId = 'sess-end-turn';
const sendToolName = 'mcp__charness__send_messages_to_user';
const batchWindowWithMarginMs = streamOutputBatchMs + 50;

const initFrame = JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model' }) + '\n';
const echoFrame = (text: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, isReplay: true }) + '\n';
const textDeltaFrame = (text: string): string => JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }) + '\n';
const toolUseFrame = (tool: string, toolUseId: string, input: Record<string, unknown>): string =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: tool, input }] }, parent_tool_use_id: null, session_id: sessionId }) + '\n';
const toolResultFrame = (toolUseId: string, text: string): string =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text }] }] }, parent_tool_use_id: null, session_id: sessionId }) + '\n';
/** The `result` of a turn a `PostToolUse` hook stopped (Claude Code 2.1.346, the analyst's T3 run, usage and ids left out). */
const hookStoppedResultFrame = JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, api_error_status: null, result: '', stop_reason: 'tool_use',
  terminal_reason: 'hook_stopped', num_turns: 3, session_id: sessionId, total_cost_usd: 0.00217504,
}) + '\n';
const finalResultFrame = (text: string): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, stop_reason: 'end_turn' }) + '\n';

const created: Array<{ adapter: ClaudeJsonStreamAdapter; session: StreamSession }> = [];

interface Recorded {
  outputs: Array<{ text: string; isFinal: boolean }>;
  turnEnds: TurnEndedEvent[];
  reminders: SessionKey[];
}

function createAdapter(): { adapter: ClaudeJsonStreamAdapter; session: StreamSession; recorded: Recorded } {
  const adapter = new ClaudeJsonStreamAdapter({ lifecycle: 'idle', writeFifo: async () => {} });
  const session = createStreamSessionFixture({ key, pid: process.pid, sessionId });
  adapter['sessions'].set(keyToString(key), session);
  created.push({ adapter, session });
  const recorded: Recorded = { outputs: [], turnEnds: [], reminders: [] };
  adapter.on('output', (_key: SessionKey, text: string, meta?: { isFinal?: boolean }) => recorded.outputs.push({ text, isFinal: meta?.isFinal === true }));
  adapter.on('turnEnded', (_key: SessionKey, event: TurnEndedEvent) => recorded.turnEnds.push(event));
  adapter.on('midTurnAnswerMissing', (reminderKey: SessionKey) => recorded.reminders.push(reminderKey));
  adapter.on('error', (_key: SessionKey, error: Error) => assert.fail(error.message));
  return { adapter, session, recorded };
}

const deliveredWithEndTurn = `Delivered 1 message: 1 text.\n${sendEndTurnConfirmation} If it goes on, your whole final text is exactly \`Answered via MCP.\``;

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] });
});

afterEach(() => {
  for (const { adapter, session } of created.splice(0)) adapter['clearTimers'](session);
  mock.timers.reset();
});

describe('json-stream adapter — a turn the end-turn hook stopped at the send (TGC-69)', () => {
  it('an interrupt excludes its own result, but a missing abort result cannot veto the next tool-only reply', async () => {
    const { adapter, session, recorded } = createAdapter();
    const send = toolUseFrame(sendToolName, 'send', { messages: ['Done'], end_turn: true }) + toolResultFrame('send', deliveredWithEndTurn);
    await adapter.sendInputAndWait(key, 'first');
    adapter['onStdout'](session, initFrame + echoFrame('first'));
    adapter.sendEscape(key);
    adapter['onStdout'](session, '{"type":"system","subtype":"session_state_changed","state":"running"}\n' + send + hookStoppedResultFrame);
    assert.equal(recorded.turnEnds[0].isCompletedAgentTurn, false, 'running alone does not clear the interrupt');

    await adapter.sendInputAndWait(key, 'second');
    adapter['onStdout'](session, initFrame + echoFrame('second'));
    adapter.sendEscape(key);
    await adapter.sendInputAndWait(key, 'third');
    adapter['onStdout'](session, initFrame + echoFrame('third') + send + hookStoppedResultFrame);
    assert.equal(recorded.turnEnds[1].isCompletedAgentTurn, true, 'the new init retires the previous interrupt');
  });

  it('ends like any finished turn: one turnEnded, not busy, nothing posted after the send, the text streamed before it once', async () => {
    const { adapter, session, recorded } = createAdapter();
    await adapter.sendInputAndWait(key, 'what is the status?');
    adapter['onStdout'](session, initFrame + echoFrame('what is the status?') + textDeltaFrame('Checking. '));
    mock.timers.tick(batchWindowWithMarginMs);
    adapter['onStdout'](session, toolUseFrame(sendToolName, 'toolu_send', { messages: ['All green.'], end_turn: true }) + toolResultFrame('toolu_send', deliveredWithEndTurn));
    assert.equal(session.isBusy, true, 'precondition: the turn runs until its result');
    adapter['onStdout'](session, hookStoppedResultFrame);
    mock.timers.tick(batchWindowWithMarginMs);

    assert.deepEqual(recorded.outputs.map((output) => output.text), ['Checking. '], 'the empty result adds nothing; no repeat, no error line');
    assert.equal(recorded.turnEnds.length, 1);
    assert.equal(recorded.turnEnds[0].hasInputOnItsWay, false);
    assert.equal(session.isBusy, false, 'the turn is over: the typing and the working mark stop');
    assert.deepEqual(recorded.reminders, []);
  });

  it('a mid-turn message answered by the send that ended the turn → no reminder', async () => {
    const { adapter, session, recorded } = createAdapter();
    await adapter.sendInputAndWait(key, 'run the suite', { isMidTurnAnswerWatched: true });
    adapter['onStdout'](session, initFrame + echoFrame('run the suite') + toolUseFrame('Bash', 'toolu_bash', { command: 'yarn test' }));
    await adapter.sendInputAndWait(key, 'how long will it take?', { isMidTurnAnswerWatched: true });
    adapter['onStdout'](session, echoFrame('how long will it take?') + toolResultFrame('toolu_bash', 'ok')
      + toolUseFrame(sendToolName, 'toolu_send', { messages: ['Done: 297 tests green, it took 7 s.'], end_turn: true })
      + toolResultFrame('toolu_send', deliveredWithEndTurn) + hookStoppedResultFrame);
    mock.timers.tick(batchWindowWithMarginMs);

    assert.deepEqual(recorded.reminders, []);
    assert.equal(recorded.turnEnds.length, 1);
    assert.deepEqual(recorded.outputs, []);
  });

  it('a message written while the ending send ran is still on its way at the end, and the next turn answers it', async () => {
    const { adapter, session, recorded } = createAdapter();
    await adapter.sendInputAndWait(key, 'deploy it');
    adapter['onStdout'](session, initFrame + echoFrame('deploy it') + toolUseFrame(sendToolName, 'toolu_send', { messages: ['Deployed.'], end_turn: true }));
    await adapter.sendInputAndWait(key, 'and 2+2?');
    adapter['onStdout'](session, toolResultFrame('toolu_send', deliveredWithEndTurn) + hookStoppedResultFrame);

    assert.equal(recorded.turnEnds.length, 1);
    assert.equal(recorded.turnEnds[0].hasInputOnItsWay, true, 'the per-turn stop must not cut off the queued message');
    assert.deepEqual(session.unconsumedInputs.map((input) => input.text), ['and 2+2?']);

    adapter['onStdout'](session, initFrame + echoFrame('and 2+2?') + textDeltaFrame('4') + finalResultFrame('4'));
    mock.timers.tick(batchWindowWithMarginMs);
    assert.deepEqual(recorded.outputs, [{ text: '4', isFinal: true }]);
    assert.equal(recorded.turnEnds.length, 2);
    assert.deepEqual(session.unconsumedInputs, []);
  });
});
