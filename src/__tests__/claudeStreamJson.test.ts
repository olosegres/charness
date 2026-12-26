/**
 * @description Unit tests for the pure `claude` stream-json parser
 * (`utils/claudeStreamJson.ts`) — the event core of the `claude-json-stream`
 * adapter. Fixtures below are REAL messages captured from a live
 * `claude -p --input-format stream-json --output-format stream-json` run
 * (v2.1.201) during the S0 spike, so the classifier is verified against the
 * actual wire format, not a hand-written guess.
 *
 * Load-bearing intent (per `.claude/rules/tests.md`): each event type maps to
 * the RIGHT action with the RIGHT payload (not just "no throw"), the line
 * reader survives a chunk truncated MID-LINE, and the reverse-engineered
 * AskUserQuestion control_request is classified with its questions intact.
 *
 * Test case: n/a (no Jira tracker for this project).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ClaudeStreamLineReader,
  parseStreamJsonLine,
  classifyClaudeStreamMessage,
  buildCanUseToolAllow,
  buildCanUseToolDeny,
  checkIsModelAnswerTurnEnd,
  type ClaudeStreamAction,
} from '../utils/claudeStreamJson';

/** Convenience: classify a raw object literal. */
function classify(obj: unknown): ClaudeStreamAction[] {
  return classifyClaudeStreamMessage(obj as Record<string, unknown>);
}

describe('ClaudeStreamLineReader — partial-line buffering', () => {
  it('gives the complete lines one by one and retains a mid-line-truncated tail', () => {
    const reader = new ClaudeStreamLineReader();
    // First chunk cuts the SECOND line mid-object.
    reader.push('{"type":"a"}\n{"type":"b","x":' );
    assert.equal(reader.takeLine(), '{"type":"a"}');
    assert.equal(reader.takeLine(), null);
    assert.equal(reader.pendingByteCount, '{"type":"b","x":'.length);
    // Next chunk completes line 2 and starts line 3.
    reader.push('42}\n{"type":"c"');
    assert.equal(reader.takeLine(), '{"type":"b","x":42}');
    assert.equal(reader.takeLine(), null);
    assert.equal(reader.pendingByteCount, '{"type":"c"'.length);
    // Final newline flushes line 3.
    reader.push('}\n');
    assert.equal(reader.takeLine(), '{"type":"c"}');
    assert.equal(reader.pendingByteCount, 0);
  });

  it('after each line it counts the bytes of the ones not taken yet', () => {
    const reader = new ClaudeStreamLineReader();
    reader.push('{"a":"д"}\n{"b":2}\n{"c"');
    reader.takeLine();
    assert.equal(reader.pendingByteCount, Buffer.byteLength('{"b":2}\n{"c"'));
    reader.takeLine();
    assert.equal(reader.pendingByteCount, Buffer.byteLength('{"c"'));
  });

  it('drops blank lines', () => {
    const reader = new ClaudeStreamLineReader();
    reader.push('\n\n{"type":"x"}\n\n');
    assert.equal(reader.takeLine(), '{"type":"x"}');
    assert.equal(reader.pendingByteCount, 1);
    assert.equal(reader.takeLine(), null);
    assert.equal(reader.pendingByteCount, 0);
  });
});

describe('parseStreamJsonLine', () => {
  it('parses a valid object line', () => {
    assert.deepEqual(parseStreamJsonLine('{"type":"result"}'), { type: 'result' });
  });
  it('returns null for blank / torn / non-object lines', () => {
    assert.equal(parseStreamJsonLine(''), null);
    assert.equal(parseStreamJsonLine('{"type":"result"'), null); // torn
    assert.equal(parseStreamJsonLine('[1,2,3]'), null); // not a record
    assert.equal(parseStreamJsonLine('"str"'), null);
  });
});

describe('classifyClaudeStreamMessage — real captured events', () => {
  it('system/init → init with session id + apiKeySource (subscription proof)', () => {
    const init = {
      type: 'system', subtype: 'init',
      session_id: '6761fcd2-bb5d-4dae-a1a0-deeba28a6bc6',
      model: 'claude-haiku-4-5-20251001', apiKeySource: 'none',
      tools: ['Task', 'AskUserQuestion', 'Bash'],
    };
    assert.deepEqual(classify(init), [{
      kind: 'init', sessionId: '6761fcd2-bb5d-4dae-a1a0-deeba28a6bc6',
      model: 'claude-haiku-4-5-20251001', apiKeySource: 'none', claudeCodeVersion: null,
    }]);
  });

  it('system/init carries the CLI version (claude_code_version) — the auto-stop gate input (L-D10)', () => {
    const init = { type: 'system', subtype: 'init', session_id: 'abc', model: 'claude-haiku-4-5-20251001', claude_code_version: '2.1.287' };
    const [action] = classify(init);
    assert.equal(action.kind, 'init');
    assert.equal((action as Extract<ClaudeStreamAction, { kind: 'init' }>).claudeCodeVersion, '2.1.287');
  });

  it('content_block_delta text_delta → textDelta (answer stream)', () => {
    const msg = {
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Got it—' } },
      parent_tool_use_id: null,
    };
    assert.deepEqual(classify(msg), [{ kind: 'textDelta', text: 'Got it—', isSubagent: false }]);
  });

  it('content_block_delta thinking_delta → thinkingDelta', () => {
    const msg = {
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'The user is asking', estimated_tokens: null } },
      parent_tool_use_id: null,
    };
    assert.deepEqual(classify(msg), [{ kind: 'thinkingDelta', text: 'The user is asking', isSubagent: false }]);
  });

  it('thinking_delta under the `updates` display is the narration to the user → textDelta, an empty one → nothing', () => {
    // The frames of a turn that wrote its explanation, then asked a question (Claude Code 2.1.304): the reasoning block streams
    // nothing, the narration block streams the sentences the user must read before the question.
    const getFrame = (thinking: string, parentToolUseId: string | null = null) => ({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking, estimated_tokens: null } },
      parent_tool_use_id: parentToolUseId,
      thinking_display: 'updates',
      api_message_id: 'msg_1',
    });
    assert.deepEqual(classify(getFrame('The task has no assignee, so it is not seen.\n\n')), [{ kind: 'textDelta', text: 'The task has no assignee, so it is not seen.\n\n', isSubagent: false }]);
    assert.deepEqual(classify(getFrame('')), []);
    assert.deepEqual(classify(getFrame('child narration', 'toolu_parent')), [{ kind: 'subagentActive', toolUseId: 'toolu_parent', taskId: null, title: null }, { kind: 'textDelta', text: 'child narration', isSubagent: true }]);
  });

  it('flags sub-agent content via non-null parent_tool_use_id', () => {
    const msg = {
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'child text' } },
      parent_tool_use_id: 'toolu_parent',
    };
    assert.deepEqual(classify(msg), [{ kind: 'subagentActive', toolUseId: 'toolu_parent', taskId: null, title: null }, { kind: 'textDelta', text: 'child text', isSubagent: true }]);
  });

  it('input_json_delta (tool args) and empty deltas → no action', () => {
    assert.deepEqual(classify({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"a"' } }, parent_tool_use_id: null }), []);
    assert.deepEqual(classify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '' } }, parent_tool_use_id: null }), []);
    assert.deepEqual(classify({ type: 'stream_event', event: { type: 'message_start', message: {} } }), []);
  });

  it('assistant message → toolUse for each tool_use block (text/thinking ignored — already streamed)', () => {
    const msg = {
      type: 'assistant',
      message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'plan' },
        { type: 'text', text: 'let me run it' },
        { type: 'tool_use', name: 'Bash', id: 'toolu_bash1', input: { command: 'echo hi' } },
      ] },
      parent_tool_use_id: null,
    };
    assert.deepEqual(classify(msg), [{ kind: 'toolUse', tool: 'Bash', toolUseId: 'toolu_bash1', isSubagent: false }]);
  });

  it('user message with tool_result → toolResult (matched by tool_use_id)', () => {
    const msg = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bash1', content: 'hi' }] },
      parent_tool_use_id: null,
    };
    assert.deepEqual(classify(msg), [{ kind: 'toolResult', toolUseId: 'toolu_bash1', output: 'hi', isSubagent: false, isError: false }]);
  });

  it('a tool_result with `is_error: true` (a failed tool, an MCP tool\'s error result) → toolResult flagged isError', () => {
    const msg = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_send1', content: 'Nothing was sent.', is_error: true }] },
      parent_tool_use_id: null,
    };
    assert.deepEqual(classify(msg), [{ kind: 'toolResult', toolUseId: 'toolu_send1', output: 'Nothing was sent.', isSubagent: false, isError: true }]);
  });

  it('user message with array-block tool_result → concatenated text output', () => {
    const msg = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'line1\n' }, { type: 'text', text: 'line2' }] }] },
      // A sub-agent's own tool result (`parent_tool_use_id` set) is flagged like its tool_use is.
      parent_tool_use_id: 'toolu_task1',
    };
    assert.deepEqual(classify(msg), [
      { kind: 'subagentActive', toolUseId: 'toolu_task1', taskId: null, title: null },
      { kind: 'toolResult', toolUseId: 't1', output: 'line1\nline2', isSubagent: true, isError: false },
    ]);
  });

  it('user message with no tool_result → userEcho (replay-user-messages ack)', () => {
    const msg = { type: 'user', message: { role: 'user', content: 'Reply with ready' } };
    assert.deepEqual(classify(msg), [{ kind: 'userEcho', text: 'Reply with ready' }]);
  });

  it('the replayed echo of our message (isReplay) → userEcho, a local command\'s stdout included', () => {
    const echo = { type: 'user', isReplay: true, parent_tool_use_id: null, message: { role: 'user', content: 'the request' } };
    const localCommand = { ...echo, message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' } };
    assert.deepEqual(classify(echo), [{ kind: 'userEcho', text: 'the request' }]);
    assert.deepEqual(classify(localCommand), [{ kind: 'userEcho', text: '<local-command-stdout>Compacted </local-command-stdout>' }]);
  });

  it('messages the CLI took in together are ONE echo carrying their texts joined by a newline (measured on 2.1.329)', () => {
    const mergedEcho = { type: 'user', isReplay: true, parent_tool_use_id: null, message: { role: 'user', content: 'TEXTONLY-A\nTEXTONLY-B\nTEXTONLY-C' } };
    assert.deepEqual(classify(mergedEcho), [{ kind: 'userEcho', text: 'TEXTONLY-A\nTEXTONLY-B\nTEXTONLY-C' }]);
  });

  it('the CLI\'s own interrupt marker (a text block, no isReplay: measured on 2.1.358) is no echo of ours', () => {
    for (const text of ['[Request interrupted by user]', '[Request interrupted by user for tool use]']) {
      const marker = { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } };
      assert.deepEqual(classify(marker), [], text);
    }
  });

  it('a message of ours that quotes the interrupt marker is still an echo, and so is one in blocks the marker does not open', () => {
    const quoting = { type: 'user', isReplay: true, parent_tool_use_id: null, message: { role: 'user', content: '[Request interrupted by user] - why did it say that?' } };
    assert.deepEqual(classify(quoting), [{ kind: 'userEcho', text: '[Request interrupted by user] - why did it say that?' }]);
    const inBlocks = { type: 'user', isReplay: true, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } };
    assert.deepEqual(classify(inBlocks), [{ kind: 'userEcho', text: null }], 'the replay stamp outranks the text');
    const unstamped = { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'the request' }] } };
    assert.deepEqual(classify(unstamped), [{ kind: 'userEcho', text: null }]);
  });

  it('user lines the CLI produced itself are not echoes of our input (shapes from live stdout logs)', () => {
    const skillLoad = {
      type: 'user', isSynthetic: true, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /home/user/skills/review' }] },
    };
    const compactedSessionSummary = {
      type: 'user', isReplay: false, isSynthetic: true, parent_tool_use_id: null,
      message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' },
    };
    const subagentPrompt = {
      type: 'user', parent_tool_use_id: 'toolu_task1', subagent_type: 'general-purpose',
      message: { role: 'user', content: [{ type: 'text', text: 'You are the reviewer of this diff.' }] },
    };
    const taskNotification = {
      type: 'user', isReplay: true, parent_tool_use_id: null, origin: { kind: 'task-notification' },
      message: { role: 'user', content: '<task-notification> <task-id>b1</task-id> </task-notification>' },
    };
    for (const msg of [skillLoad, compactedSessionSummary, subagentPrompt, taskNotification]) {
      assert.deepEqual(classify(msg).filter((action) => action.kind === 'userEcho'), [], JSON.stringify(msg).slice(0, 60));
    }
  });

  it('a sub-agent\'s start and its own frames → subagentActive, named by the call\'s description; a background command\'s start → nothing', () => {
    const start = { type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 'toolu_task1', description: 'Count the files', subagent_type: 'general-purpose', task_type: 'local_agent' };
    assert.deepEqual(classify(start), [{ kind: 'subagentActive', toolUseId: 'toolu_task1', taskId: 'a1', title: 'Count the files' }]);
    const prompt = { type: 'user', parent_tool_use_id: 'toolu_task1', task_description: 'Count the files', message: { role: 'user', content: [{ type: 'text', text: 'Run ls.' }] } };
    assert.deepEqual(classify(prompt), [{ kind: 'subagentActive', toolUseId: 'toolu_task1', taskId: null, title: 'Count the files' }]);
    assert.deepEqual(classify({ ...start, task_type: 'local_bash' }), []);
  });

  it('the heartbeat of a tool that runs long (its `parent_tool_use_id` is the call itself) → nothing: no sub-agent wrote it', () => {
    // Every 30 s of a running tool (measured on 2.1.358 with a Bash of 45 s; an `Agent` call that waits long has it too).
    const heartbeat = { type: 'tool_progress', tool_use_id: 'toolu_bash1-heartbeat-0', parent_tool_use_id: 'toolu_bash1', tool_name: 'Bash', elapsed_time_seconds: 30, description: 'Sleep 45 seconds', heartbeat: true };
    assert.deepEqual(classify(heartbeat), []);
    assert.deepEqual(classify({ ...heartbeat, tool_name: 'Agent' }), []);
  });

  it('result success → turnEnd with final text, no error', () => {
    const msg = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, result: 'Got it—you prefer tabs.' };
    assert.deepEqual(classify(msg), [{ kind: 'turnEnd', isError: false, isInterrupted: null, errorText: null, resultText: 'Got it—you prefer tabs.', usage: null, totalCostUsd: null }]);
  });

  it('result usage → turnEnd.usage with input / cache read / cache write / output (L-D11; shape from the 2026-10-04 probe)', () => {
    const msg = {
      type: 'result', subtype: 'success', is_error: false, result: 'ok',
      usage: { input_tokens: 3, cache_creation_input_tokens: 1422, cache_read_input_tokens: 24128, output_tokens: 57, server_tool_use: { web_search_requests: 0 } },
    };
    const [action] = classify(msg);
    assert.equal(action.kind, 'turnEnd');
    assert.deepEqual((action as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).usage, {
      inputTokens: 3, cacheReadTokens: 24128, cacheWriteTokens: 1422, outputTokens: 57,
    });
  });

  it('a /compact result carries an all-zero usage and the summary call under modelUsage → turnEnd.usage sums modelUsage (L-D11; shape from the 2026-10-05 probe)', () => {
    const msg = {
      type: 'result', subtype: 'success', is_error: false, result: '',
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, iterations: [] },
      modelUsage: {
        'claude-haiku-4-5-20251001': { inputTokens: 1446, outputTokens: 1276, thinkingTokens: 645, cacheReadInputTokens: 23852, cacheCreationInputTokens: 23979, costUSD: 0.058 },
      },
    };
    const [action] = classify(msg);
    assert.deepEqual((action as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).usage, {
      inputTokens: 1446, cacheReadTokens: 23852, cacheWriteTokens: 23979, outputTokens: 1276,
    });
    // Two models (a sub-agent on another model): the turn's total.
    const twoModels = classify({ ...msg, modelUsage: { ...msg.modelUsage, 'claude-sonnet-4-5': { inputTokens: 4, outputTokens: 6, cacheReadInputTokens: 100, cacheCreationInputTokens: 10 } } });
    assert.deepEqual((twoModels[0] as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).usage, {
      inputTokens: 1450, cacheReadTokens: 23952, cacheWriteTokens: 23989, outputTokens: 1282,
    });
    // A non-zero usage wins: modelUsage is the fallback, not a second accounting.
    const regular = classify({ ...msg, usage: { input_tokens: 3, cache_creation_input_tokens: 1422, cache_read_input_tokens: 24128, output_tokens: 57 } });
    assert.deepEqual((regular[0] as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).usage, { inputTokens: 3, cacheReadTokens: 24128, cacheWriteTokens: 1422, outputTokens: 57 });
    // An all-zero usage without a readable modelUsage stays a (zero) usage, as before.
    const zero = classify({ ...msg, modelUsage: undefined });
    assert.deepEqual((zero[0] as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).usage, { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 });
  });

  it('result usage with an absent cache field counts it as 0; a malformed count drops the whole usage', () => {
    const noCache = classify({ type: 'result', is_error: false, result: 'ok', usage: { input_tokens: 10, output_tokens: 2 } });
    assert.deepEqual((noCache[0] as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).usage, { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2 });
    const malformed = classify({ type: 'result', is_error: false, result: 'ok', usage: { input_tokens: 'ten', output_tokens: 2 } });
    assert.equal((malformed[0] as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).usage, null, 'a half-read accounting must not produce a usage line');
  });

  it('result error → turnEnd flagged error with error text', () => {
    const msg = { type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 'Overloaded', result: 'boom' };
    const out = classify(msg);
    assert.equal(out[0].kind, 'turnEnd');
    assert.equal((out[0] as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).isError, true);
    assert.equal((out[0] as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>).errorText, 'Overloaded');
  });

  it('system/api_retry → apiRetry carrying the error text', () => {
    const msg = { type: 'system', subtype: 'api_retry', error: 'overloaded_error: retrying in 2s' };
    assert.deepEqual(classify(msg), [{ kind: 'apiRetry', text: 'overloaded_error: retrying in 2s' }]);
  });

  it('rate_limit_event → rateLimit with type + utilization (subscription window)', () => {
    const msg = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.79, isUsingOverage: false } };
    assert.deepEqual(classify(msg), [{ kind: 'rateLimit', rateLimitType: 'seven_day', utilization: 0.79, status: 'allowed_warning', resetsAtMs: null, windows: [] }]);
  });

  it('rate_limit_event lifts unifiedWindows (utilization 0..1, resetsAt in epoch seconds → ms) and the window the status is about', () => {
    // Measured shape (2026-10): `seven_day_overage_included` is the Fable weekly window.
    const msg = {
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed', resetsAt: 1791202200, rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false,
        unifiedWindows: {
          five_hour: { utilization: 0.05, resetsAt: 1791202200 },
          seven_day: { utilization: 0.28, resetsAt: 1791666000 },
          seven_day_overage_included: { utilization: 0.33 },
          broken: { utilization: 'x' },
        },
      },
    };
    assert.deepEqual(classify(msg), [{
      kind: 'rateLimit', rateLimitType: 'five_hour', utilization: null, status: 'allowed', resetsAtMs: 1791202200000,
      windows: [
        { name: 'five_hour', utilization: 0.05, resetsAtMs: 1791202200000 },
        { name: 'seven_day', utilization: 0.28, resetsAtMs: 1791666000000 },
        { name: 'seven_day_overage_included', utilization: 0.33, resetsAtMs: null },
      ],
    }]);
  });
});

describe('checkIsModelAnswerTurnEnd — a turn that ended on real model output', () => {
  const turnEnd = (msg: Record<string, unknown>): { isError: boolean; usage: Extract<ClaudeStreamAction, { kind: 'turnEnd' }>['usage'] } => {
    const [action] = classify({ type: 'result', ...msg });
    assert.equal(action.kind, 'turnEnd');
    return action as Extract<ClaudeStreamAction, { kind: 'turnEnd' }>;
  };

  it('a success whose usage holds output tokens is an answer', () => {
    assert.equal(checkIsModelAnswerTurnEnd(turnEnd({ subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 7, cache_read_input_tokens: 24601, cache_creation_input_tokens: 1301, output_tokens: 43 } })), true);
  });

  it('a /compact turn — an all-zero usage, the summary call under modelUsage — is one too: the model was called', () => {
    assert.equal(checkIsModelAnswerTurnEnd(turnEnd({
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: { 'claude-opus-4-5': { inputTokens: 5, outputTokens: 3200, cacheReadInputTokens: 100000, cacheCreationInputTokens: 0 } },
    })), true);
  });

  it('an error result is none, whatever its usage says — the refused turn itself', () => {
    assert.equal(checkIsModelAnswerTurnEnd(turnEnd({ subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', usage: { input_tokens: 0, output_tokens: 43 } })), false);
  });

  it('a turn with no model output is none: no usage at all, or none produced (a local command)', () => {
    assert.equal(checkIsModelAnswerTurnEnd(turnEnd({ subtype: 'success', is_error: false, result: 'done' })), false);
    assert.equal(checkIsModelAnswerTurnEnd(turnEnd({ subtype: 'success', is_error: false, usage: { input_tokens: 0, output_tokens: 0 } })), false);
  });
});

describe('classifyClaudeStreamMessage — background task list (L-D2; probed on 2.1.287)', () => {
  it('system/background_tasks_changed → backgroundTasks with every task_id and its description (a background Bash and a background sub-agent)', () => {
    const msg = {
      type: 'system', subtype: 'background_tasks_changed', session_id: 'abc',
      tasks: [
        { task_id: 'b1a2c3d4', task_type: 'local_bash', description: 'sleep 30', status: 'running' },
        { task_id: 'a9f8e7d6', task_type: 'local_agent', description: 'Explore', status: 'running' },
      ],
    };
    assert.deepEqual(classify(msg), [{ kind: 'backgroundTasks', tasks: [{ taskId: 'b1a2c3d4', description: 'sleep 30' }, { taskId: 'a9f8e7d6', description: 'Explore' }] }]);
  });

  it('an empty tasks list → backgroundTasks with no ids (nothing runs in the background)', () => {
    assert.deepEqual(classify({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), [{ kind: 'backgroundTasks', tasks: [] }]);
  });

  it('a task without a string task_id is skipped; a missing tasks field reads as empty', () => {
    assert.deepEqual(classify({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_type: 'local_bash' }, { task_id: 'ok1' }] }), [{ kind: 'backgroundTasks', tasks: [{ taskId: 'ok1', description: '' }] }]);
    assert.deepEqual(classify({ type: 'system', subtype: 'background_tasks_changed' }), [{ kind: 'backgroundTasks', tasks: [] }]);
  });
});

describe('classifyClaudeStreamMessage — a task\'s end and a turn\'s start (measured on 2.1.310)', () => {
  it('system/task_notification → taskNotification with the task id; without an id → nothing', () => {
    assert.deepEqual(
      classify({ type: 'system', subtype: 'task_notification', task_id: 'b4qu6cqpx', status: 'completed', output_file: '/tmp/x.output', summary: 'Background command "sleep" completed' }),
      [{ kind: 'taskNotification', taskId: 'b4qu6cqpx', toolUseId: null }],
    );
    assert.deepEqual(classify({ type: 'system', subtype: 'task_notification', status: 'completed' }), []);
  });

  it('session_state_changed running / requires_action → turnStarted; idle (it fires while a background task still runs) → nothing', () => {
    assert.deepEqual(classify({ type: 'system', subtype: 'session_state_changed', state: 'running' }), [{ kind: 'turnStarted', wakeupSource: null }]);
    assert.deepEqual(classify({ type: 'system', subtype: 'session_state_changed', state: 'requires_action' }), [{ kind: 'turnStarted', wakeupSource: null }]);
    assert.deepEqual(classify({ type: 'system', subtype: 'session_state_changed', state: 'idle' }), []);
  });

  it('a command_lifecycle start by a CronCreate job (schedule_wakeup) or the ScheduleWakeup one (loop_wakeup) → turnStarted naming the source; any other lifecycle frame → nothing', () => {
    assert.deepEqual(classify({ type: 'command_lifecycle', command_uuid: 'c1', state: 'started', wakeup_source: 'schedule_wakeup' }), [{ kind: 'turnStarted', wakeupSource: 'cron' }]);
    assert.deepEqual(classify({ type: 'command_lifecycle', command_uuid: 'c3', state: 'started', wakeup_source: 'loop_wakeup', scheduled_for: 1792839900000 }), [{ kind: 'turnStarted', wakeupSource: 'loop' }]);
    assert.deepEqual(classify({ type: 'command_lifecycle', command_uuid: 'c4', state: 'started', wakeup_source: 'something_new' }), []);
    assert.deepEqual(classify({ type: 'command_lifecycle', command_uuid: 'c1', state: 'completed' }), []);
    assert.deepEqual(classify({ type: 'command_lifecycle', command_uuid: 'c2', state: 'started' }), []);
  });
});

describe('classifyClaudeStreamMessage — AskUserQuestion control_request (reverse-engineered)', () => {
  it('can_use_tool AskUserQuestion → controlRequest with questions + tool_use_id intact', () => {
    const msg = {
      type: 'control_request',
      request_id: 'ad87cfc5-bdcb-464d-b59a-889c5fe36ec1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        display_name: 'AskUserQuestion',
        input: { questions: [{ question: 'Do you prefer tabs or spaces for indentation?', header: 'Indentation', options: [{ label: 'Tabs', description: 'Use tab characters' }, { label: 'Spaces', description: 'Use space characters' }], multiSelect: false }] },
        tool_use_id: 'toolu_01KdoAcMDPKS9v6dRvBkHP7S',
        requires_user_interaction: true,
      },
    };
    const out = classify(msg);
    assert.equal(out.length, 1);
    const cr = out[0] as Extract<ClaudeStreamAction, { kind: 'controlRequest' }>;
    assert.equal(cr.kind, 'controlRequest');
    assert.equal(cr.subtype, 'can_use_tool');
    assert.equal(cr.toolName, 'AskUserQuestion');
    assert.equal(cr.toolUseId, 'toolu_01KdoAcMDPKS9v6dRvBkHP7S');
    assert.equal(cr.requestId, 'ad87cfc5-bdcb-464d-b59a-889c5fe36ec1');
    const questions = (cr.input?.questions as Array<{ question: string }>);
    assert.equal(questions[0].question, 'Do you prefer tabs or spaces for indentation?');
  });

  it('can_use_tool for an ordinary tool → controlRequest (auto-allow path)', () => {
    const msg = { type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm x' }, tool_use_id: 'toolu_b' } };
    const cr = classify(msg)[0] as Extract<ClaudeStreamAction, { kind: 'controlRequest' }>;
    assert.equal(cr.toolName, 'Bash');
    assert.equal(cr.subtype, 'can_use_tool');
  });

  it('malformed control_request (no request_id / subtype) → no action', () => {
    assert.deepEqual(classify({ type: 'control_request', request: { subtype: 'can_use_tool' } }), []);
    assert.deepEqual(classify({ type: 'control_request', request_id: 'r' }), []);
  });
});

describe('classifyClaudeStreamMessage — control_response (the CLI answering OUR request)', () => {
  // Fixtures captured verbatim from a live `claude` process answering the MCP
  // heal's control requests: the outer `response` carries the verdict + the id
  // to match, the INNER one the returned record — present for `mcp_status`,
  // absent for a plain `mcp_reconnect` ack.
  it('success WITH an inner payload → controlResponse carrying that record', () => {
    const out = classify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'mcp_status_720b9e6d',
        response: { mcpServers: [{ name: 'charness', status: 'failed', error: 'ECONNREFUSED: Unable to connect.' }] },
      },
    });
    assert.equal(out.length, 1);
    const cr = out[0] as Extract<ClaudeStreamAction, { kind: 'controlResponse' }>;
    assert.equal(cr.kind, 'controlResponse');
    assert.equal(cr.requestId, 'mcp_status_720b9e6d');
    assert.equal(cr.isSuccess, true);
    assert.deepEqual(cr.payload, {
      mcpServers: [{ name: 'charness', status: 'failed', error: 'ECONNREFUSED: Unable to connect.' }],
    });
  });

  it('success WITHOUT an inner payload (mcp_reconnect ack) → payload null, still a success', () => {
    const out = classify({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'mcp_reconnect_59e1646e' },
    });
    assert.deepEqual(out, [{
      kind: 'controlResponse',
      requestId: 'mcp_reconnect_59e1646e',
      isSuccess: true,
      payload: null,
    }]);
  });

  it('an `error` subtype is reported as NOT successful (never mistaken for an ack)', () => {
    const out = classify({
      type: 'control_response',
      response: { subtype: 'error', request_id: 'mcp_reconnect_bad', error: 'No such server' },
    });
    const cr = out[0] as Extract<ClaudeStreamAction, { kind: 'controlResponse' }>;
    assert.equal(cr.kind, 'controlResponse');
    assert.equal(cr.isSuccess, false);
    assert.equal(cr.requestId, 'mcp_reconnect_bad');
  });

  it('no request_id (or no response envelope) → no action: it matches no awaiter', () => {
    assert.deepEqual(classify({ type: 'control_response', response: { subtype: 'success' } }), []);
    assert.deepEqual(classify({ type: 'control_response' }), []);
  });
});

describe('buildCanUseToolAllow / buildCanUseToolDeny — control_response bodies', () => {
  // Regression: the CLI rejects an allow WITHOUT `updatedInput`
  // ("Tool permission request failed: ZodError"), silently blocking the tool.
  // The generic auto-allow once sent `{behavior:'allow',toolUseID}` with no
  // `updatedInput` → EVERY non-edit tool failed. `updatedInput` must ALWAYS be a
  // record on an allow.
  it('allow ALWAYS carries updatedInput (echoes the tool input unchanged)', () => {
    const res = buildCanUseToolAllow({ command: 'echo hi' }, 'toolu_x');
    assert.equal(res.behavior, 'allow');
    assert.deepEqual((res as { updatedInput: unknown }).updatedInput, { command: 'echo hi' });
    assert.equal((res as { toolUseID?: string }).toolUseID, 'toolu_x');
  });

  it('allow with NO input still emits updatedInput as an empty record, not undefined', () => {
    const res = buildCanUseToolAllow(undefined, 'toolu_y');
    assert.equal(res.behavior, 'allow');
    assert.ok('updatedInput' in res, 'updatedInput key must be present');
    assert.deepEqual((res as { updatedInput: unknown }).updatedInput, {});
  });

  it('allow omits toolUseID when the request carried none (no key with undefined value)', () => {
    const res = buildCanUseToolAllow({ a: 1 }, undefined);
    assert.equal(res.behavior, 'allow');
    assert.ok(!('toolUseID' in res), 'toolUseID must be absent, not undefined');
  });

  it('deny carries the schema-required message', () => {
    const res = buildCanUseToolDeny('User declined to answer the question.', 'toolu_z');
    assert.equal(res.behavior, 'deny');
    assert.equal((res as { message: string }).message, 'User declined to answer the question.');
    assert.equal((res as { toolUseID?: string }).toolUseID, 'toolu_z');
  });
});

describe('compaction frames — /compact outcome (F3)', () => {
  // Fixtures captured from a live `/compact` over stream-json (v2.1.214).
  it('classifies a successful compact_status frame', () => {
    const actions = classify({
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'success',
      session_id: 's',
      uuid: 'u',
    });
    assert.deepEqual(actions, [{ kind: 'compactStatus', result: 'success', error: null }]);
  });

  it('classifies a failing compact_status frame (not enough messages)', () => {
    const actions = classify({
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'error',
      compact_error: 'Not enough messages to compact.',
      session_id: 's',
      uuid: 'u',
    });
    assert.deepEqual(actions, [
      { kind: 'compactStatus', result: 'error', error: 'Not enough messages to compact.' },
    ]);
  });

  it('classifies the compact_boundary with pre/post token counts', () => {
    const actions = classify({
      type: 'system',
      subtype: 'compact_boundary',
      session_id: 's',
      uuid: 'u',
      compact_metadata: { trigger: 'manual', pre_tokens: 33210, post_tokens: 5625 },
    });
    assert.deepEqual(actions, [
      { kind: 'compactBoundary', trigger: 'manual', preTokens: 33210, postTokens: 5625 },
    ]);
  });

  it('a plain status frame (no compact fields) is ignored', () => {
    assert.deepEqual(classify({ type: 'system', subtype: 'status', status: 'compacting' }), []);
  });
});

describe('hook frames — the skills restore never reaches the topic (measured on 2.1.322)', () => {
  // What `-p --output-format stream-json --verbose --include-partial-messages --replay-user-messages` printed after a
  // compaction: one `hook_started` and one `hook_response` per `SessionStart` hook, the response carrying the hook's whole
  // stdout — the restored skills' text. The bot must drop both, or that text would be posted to the topic.
  const restoreText = '[Charness: skills restored after compaction]\n## Skill: test-guru\nBase directory for this skill: /home/user/x';
  const hookOutput = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: restoreText } });

  it('a hook_response frame carrying the restore classifies to nothing', () => {
    assert.deepEqual(classify({
      type: 'system', subtype: 'hook_response', hook_id: 'h-1', hook_name: 'SessionStart:compact', hook_event: 'SessionStart',
      output: hookOutput, stdout: hookOutput, stderr: '', exit_code: 0, outcome: 'success', uuid: 'u-1', session_id: 's-1',
    }), []);
  });

  it('a hook_started frame classifies to nothing', () => {
    assert.deepEqual(classify({ type: 'system', subtype: 'hook_started', hook_id: 'h-1', hook_name: 'SessionStart:compact', hook_event: 'SessionStart', uuid: 'u-2', session_id: 's-1' }), []);
  });
});
