/**
 * @description The `thinking` event's `turnEnd` phase: both adapters say that the turn is over, so the «•••» line the bot still
 * holds for an answer text goes also after a turn that closed with a text the bot hides, or with none.
 *
 * What the topic shows at a normal turn's end is the flows' part: `midTurnAnswerReminderE2e.test.ts` and
 * `midTurnAnswerReminderOpenCodeE2e.test.ts` › the steps about the thinking line. Here are the ends no flow plays: an interrupt the
 * CLI answers with no `result`, a turn the busy watchdog clears, a turn cut off by a new process (a model, effort or account change), a sub-agent's idle, and the order of a thought and the question or the tool after it. The mode × phase matrix is `thinkingRender.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';
import type { ThinkingEvent } from '../types';
import { busyIdleWatchdogMs } from '../utils/jsonStreamBusyWatchdog';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';

const key: SessionKey = makeTelegramKey(-100999333, 81);
const ownSessionId = 'ses_parent';
const childSessionId = 'ses_child';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** The phases an adapter emitted, in order. */
function recordPhases(adapter: ClaudeJsonStreamAdapter | OpenCodeAdapter): string[] {
  const phases: string[] = [];
  adapter.on('thinking', (_key: SessionKey, payload: ThinkingEvent) => phases.push(payload.phase));
  return phases;
}

describe('json-stream adapter — an ended turn ends its thinking line', () => {
  /** One line of the CLI's stdout, read the way the live tail reads it. */
  function feedFrame(adapter: ClaudeJsonStreamAdapter, session: StreamSession, frame: Record<string, unknown>): void {
    adapter['onStdout'](session, `${JSON.stringify(frame)}\n`);
  }

  function feedThinking(adapter: ClaudeJsonStreamAdapter, session: StreamSession, text: string): void {
    feedFrame(adapter, session, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: text } } });
  }

  /** A Claude turn that is reasoning right now. */
  function createReasoningTurn(): { adapter: ClaudeJsonStreamAdapter; session: StreamSession; phases: string[] } {
    const adapter = new ClaudeJsonStreamAdapter({ lifecycle: 'idle', writeFifo: async () => {} });
    const session = createStreamSessionFixture({ key, pid: process.pid, sessionId: 'sess-thinking', isBusy: true });
    adapter['sessions'].set(keyToString(key), session);
    cleanups.push(() => adapter['clearTimers'](session));
    const phases = recordPhases(adapter);
    feedThinking(adapter, session, 'Let me see.');
    return { adapter, session, phases };
  }

  it('a `result`', () => {
    const { adapter, session, phases } = createReasoningTurn();
    feedFrame(adapter, session, { type: 'result', subtype: 'success', is_error: false, result: '' });
    assert.deepEqual(phases, ['done', 'turnEnd']);
  });

  it('an interrupt, before any `result` of the CLI', () => {
    const { adapter, phases } = createReasoningTurn();
    adapter.sendEscape(key);
    assert.deepEqual(phases, ['done', 'turnEnd']);
  });

  it('the reasoning the CLI still had on its way when it was interrupted opens no second one, and the next turn\'s does', () => {
    const { adapter, session, phases } = createReasoningTurn();
    adapter.sendEscape(key);
    feedThinking(adapter, session, 'And then');
    feedFrame(adapter, session, { type: 'result', subtype: 'error_during_execution', is_error: true });
    assert.deepEqual(phases, ['done', 'turnEnd', 'turnEnd'], 'one «thought for» line, for one reasoning');
    feedFrame(adapter, session, { type: 'system', subtype: 'init', session_id: 'sess-thinking', tools: [] });
    feedThinking(adapter, session, 'A new question.');
    feedFrame(adapter, session, { type: 'result', subtype: 'success', is_error: false, result: '' });
    assert.deepEqual(phases.slice(3), ['done', 'turnEnd']);
  });

  it('the same when the CLI answers the interrupt with no `result`: the next turn\'s `init` ends the span', () => {
    const { adapter, session, phases } = createReasoningTurn();
    adapter.sendEscape(key);
    feedThinking(adapter, session, 'And then');
    feedFrame(adapter, session, { type: 'system', subtype: 'init', session_id: 'sess-thinking', tools: [] });
    feedThinking(adapter, session, 'A new question.');
    assert.equal(session.reasoningText, 'A new question.', 'the late words are no part of the new reasoning');
    feedFrame(adapter, session, { type: 'result', subtype: 'success', is_error: false, result: '' });
    assert.deepEqual(phases, ['done', 'turnEnd', 'done', 'turnEnd']);
  });

  it('a question ends the thought before it, so no late frame of it lands under the question', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { adapter, session, phases } = createReasoningTurn();
    adapter['writeQuestionSidecar'] = () => {};
    adapter.on('question', () => phases.push('question'));
    feedFrame(adapter, session, {
      type: 'control_request', request_id: 'req-ask',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'toolu_ask', input: { questions: [{ question: 'Which one?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] } },
    });
    t.mock.timers.tick(10_000);
    assert.deepEqual(phases, ['done', 'question']);
  });

  it('a tool call ends the thought before it, so the seconds of the thought are not those of the tool', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const { adapter, session, phases } = createReasoningTurn();
    const durations: Array<number | undefined> = [];
    adapter.on('thinking', (_key: SessionKey, payload: ThinkingEvent) => { if (payload.phase === 'done') durations.push(payload.durationMs); });
    adapter.on('status', () => phases.push('status'));
    t.mock.timers.tick(2_000);
    feedFrame(adapter, session, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: {} }] }, parent_tool_use_id: null });
    t.mock.timers.tick(600_000);
    feedFrame(adapter, session, { type: 'result', subtype: 'success', is_error: false, result: '' });
    assert.deepEqual(phases, ['live', 'done', 'status', 'turnEnd']);
    assert.deepEqual(durations, [2_000]);
  });

  it('a sub-agent\'s tool call does not end the agent\'s own thought', () => {
    const { adapter, session, phases } = createReasoningTurn();
    feedFrame(adapter, session, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: {} }] }, parent_tool_use_id: 'toolu_agent' });
    assert.deepEqual(phases, []);
  });

  it('a turn the busy watchdog clears', () => {
    const { adapter, session, phases } = createReasoningTurn();
    session.lastStdoutActivityAt = Date.now() - busyIdleWatchdogMs;
    adapter['maybeClearBusyOnIdle'](session);
    assert.deepEqual(phases, ['done', 'turnEnd']);
  });

  /** A model, effort or account change starts a new process; the bot hears nothing of the old one's end. */
  function replaceProcess(adapter: ClaudeJsonStreamAdapter, spawn: () => Promise<void>): void {
    adapter['terminateSessionProcess'] = async () => {};
    adapter['spawnSession'] = spawn;
  }

  it('a turn cut off in a thought by a model change', async () => {
    const { adapter, phases } = createReasoningTurn();
    replaceProcess(adapter, async () => {});
    await adapter.setModel(key, 'sonnet');
    assert.deepEqual(phases, ['done', 'turnEnd']);
  });

  it('a turn cut off in a tool by a model change: the tool\'s line goes too', async () => {
    const { adapter, session, phases } = createReasoningTurn();
    replaceProcess(adapter, async () => {});
    feedFrame(adapter, session, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: {} }] }, parent_tool_use_id: null });
    phases.length = 0;
    await adapter.setModel(key, 'sonnet');
    assert.deepEqual(phases, ['turnEnd']);
  });

  it('the same when the new process does not start', async () => {
    const { adapter, phases } = createReasoningTurn();
    replaceProcess(adapter, async () => { throw new Error('no claude'); });
    await assert.rejects(adapter.setModel(key, 'sonnet'), /no claude/);
    assert.deepEqual(phases, ['done', 'turnEnd']);
  });
});

describe('OpenCode adapter — an ended turn ends its thinking line', () => {
  function createOpenCodeTurn(): { adapter: OpenCodeAdapter; phases: string[] } {
    const adapter = new OpenCodeAdapter();
    adapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({ key, sessionId: ownSessionId, isBusy: true }));
    adapter['sessionLineage'].set(childSessionId, ownSessionId);
    cleanups.push(() => adapter['sessions'].clear());
    return { adapter, phases: recordPhases(adapter) };
  }

  it('the session\'s own idle ends it; a sub-agent\'s does not, for the turn goes on', () => {
    const { adapter, phases } = createOpenCodeTurn();
    adapter['handleSessionIdle'](key, { sessionID: childSessionId });
    assert.deepEqual(phases, []);
    adapter['handleSessionIdle'](key, { sessionID: ownSessionId });
    assert.deepEqual(phases, ['turnEnd']);
  });
});
