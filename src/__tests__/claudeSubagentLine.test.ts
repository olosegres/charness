/**
 * @description The sub-agent line on Claude names the sub-agent's task (`subagentStatus` of the json-stream adapter, which Claude per turn
 * shares). The frames are those the real CLI writes for two sub-agents that run side by side (measured on 2.1.358): the call, `task_started`
 * with its description, its own frames with `task_description`, `task_notification` at its end, then the call's result.
 *
 * What the bot makes of the event (one line, edited in place, deleted on the last end) is `subagentStatusRender.test.ts` and the
 * OpenCode flows. Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';
import type { SubagentStatusEvent } from '../types';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';

const key: SessionKey = makeTelegramKey(-100999333, 82);
const counting = { toolUseId: 'toolu_count', taskId: 'task_count', description: 'Count the files' };
const reading = { toolUseId: 'toolu_read', taskId: 'task_read', description: 'Read the date' };
type FakeSubagent = typeof counting;

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function createTurn(): { adapter: ClaudeJsonStreamAdapter; session: StreamSession; events: SubagentStatusEvent[]; feed: (...frames: Record<string, unknown>[]) => void } {
  const adapter = new ClaudeJsonStreamAdapter({ lifecycle: 'idle', writeFifo: async () => {} });
  const session = createStreamSessionFixture({ key, pid: process.pid, sessionId: 'sess-subagents', isBusy: true });
  adapter['sessions'].set(keyToString(key), session);
  cleanups.push(() => adapter['clearTimers'](session));
  const events: SubagentStatusEvent[] = [];
  adapter.on('subagentStatus', (_key: SessionKey, event: SubagentStatusEvent) => events.push(event));
  const feed = (...frames: Record<string, unknown>[]): void => adapter['onStdout'](session, frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''));
  return { adapter, session, events, feed };
}

const getStart = ({ toolUseId, taskId, description }: FakeSubagent): Record<string, unknown>[] => [
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { description } }] }, parent_tool_use_id: null },
  { type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: toolUseId, description, subagent_type: 'general-purpose', task_type: 'local_agent' },
];
const getStep = ({ toolUseId, description }: FakeSubagent): Record<string, unknown> => ({
  type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `${toolUseId}_bash`, name: 'Bash', input: {} }] },
  parent_tool_use_id: toolUseId, subagent_type: 'general-purpose', task_description: description,
});
const getEnd = ({ toolUseId, taskId }: FakeSubagent): Record<string, unknown>[] => [
  { type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: toolUseId, status: 'completed' },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'the report' }] }, parent_tool_use_id: null },
];
const turnResult = { type: 'result', subtype: 'success', is_error: false, result: '' };

describe('json-stream adapter — the sub-agent line names the task', () => {
  it('from the start of the sub-agent, before its first step', () => {
    const { events, feed } = createTurn();
    feed(...getStart(counting));
    assert.deepEqual(events, [{ active: true, title: counting.description }]);
  });

  it('from the sub-agent\'s own frames where its start was missed (the bot restarted meanwhile)', () => {
    const { events, feed } = createTurn();
    feed(getStep(counting));
    assert.deepEqual(events, [{ active: true, title: counting.description }]);
  });

  it('two side by side: the one that runs longest; once it is over, the other; the line goes with the last', () => {
    const { events, feed } = createTurn();
    feed(...getStart(counting), ...getStart(reading), getStep(reading), getStep(counting));
    assert.deepEqual([...new Set(events.map((event) => event.title))], [counting.description]);
    events.length = 0;
    feed(...getEnd(counting));
    assert.deepEqual(events, [{ active: true, title: reading.description }]);
    events.length = 0;
    feed(...getEnd(reading));
    assert.deepEqual(events, [{ active: false, title: null }]);
    feed(turnResult);
    assert.equal(events.length, 1, 'nothing is left for the turn\'s end to close');
  });

  it('a sub-agent whose end was never heard of: the turn\'s end closes the line', () => {
    const { events, feed } = createTurn();
    feed(...getStart(counting));
    events.length = 0;
    feed(turnResult);
    assert.deepEqual(events, [{ active: false, title: null }]);
  });

  it('a background command opens no sub-agent line, and its end closes none', () => {
    const { events, feed } = createTurn();
    feed(...getStart(counting), { type: 'system', subtype: 'task_started', task_id: 'bash1', tool_use_id: 'toolu_bash', description: 'yarn build', task_type: 'local_bash' });
    events.length = 0;
    feed({ type: 'system', subtype: 'task_notification', task_id: 'bash1', tool_use_id: 'toolu_bash', status: 'completed' });
    assert.deepEqual(events, []);
  });
});
