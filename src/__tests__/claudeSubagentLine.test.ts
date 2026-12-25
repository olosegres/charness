/**
 * @description The sub-agent line on Claude names the sub-agent's task (`subagentStatus` of the json-stream adapter, which Claude per turn
 * shares). The frames are those the real CLI writes for two sub-agents that run side by side (measured on 2.1.358): the call, `task_started`
 * with its description, its own frames with `task_description`, `task_notification` at its end, then the call's result. One that runs in
 * the background is on the list of background tasks before its `task_started`, its call returns at once, and it works on after the
 * turn's `result`. A tool that runs over 30 s, a sub-agent's or not, sends a `tool_progress` with the id of its own call.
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
import { busyIdleWatchdogMs } from '../utils/jsonStreamBusyWatchdog';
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

/** The re-spawn of the adapter with no process behind it: the old one is not signalled (its pid is this test's), the new one is a fixture. */
function replaceProcessByFixture(adapter: ClaudeJsonStreamAdapter): StreamSession {
  const nextSession = createStreamSessionFixture({ key, pid: process.pid, sessionId: 'sess-subagents', isBusy: true });
  adapter['terminateSessionProcess'] = async () => {};
  adapter['spawnSession'] = async () => { adapter['sessions'].set(keyToString(key), nextSession); };
  cleanups.push(() => adapter['clearTimers'](nextSession));
  return nextSession;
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
const getCallResult = ({ toolUseId }: FakeSubagent): Record<string, unknown> => ({
  type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'Async agent launched' }] }, parent_tool_use_id: null,
});
const getBackgroundList = (...running: FakeSubagent[]): Record<string, unknown> => ({
  type: 'system', subtype: 'background_tasks_changed', tasks: running.map(({ taskId, description }) => ({ task_id: taskId, task_type: 'local_agent', description })),
});
/** `running`: all the background sub-agents once this one has started. */
const getBackgroundStart = (subagent: FakeSubagent, ...running: FakeSubagent[]): Record<string, unknown>[] => {
  const [call, taskStarted] = getStart(subagent);
  return [call, getBackgroundList(...running), { ...taskStarted, is_backgrounded: true }, getCallResult(subagent)];
};
const getHeartbeat = (toolUseId: string, toolName: string): Record<string, unknown> => ({
  type: 'tool_progress', tool_use_id: `${toolUseId}-heartbeat-0`, parent_tool_use_id: toolUseId, tool_name: toolName, elapsed_time_seconds: 30, description: 'Sleep 45 seconds', heartbeat: true,
});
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

  it('an interrupt ends it at once: the CLI stops the sub-agent and may answer with no `result`', () => {
    const { adapter, events, feed } = createTurn();
    feed(...getStart(counting));
    events.length = 0;
    adapter.sendEscape(key);
    assert.deepEqual(events, [{ active: false, title: null }]);
    feed(...getEnd(counting), { type: 'result', subtype: 'error_during_execution', is_error: true });
    assert.equal(events.length, 1, 'what the CLI still says of it opens no line again');
  });

  it('a sub-agent the turn waits for goes with the process a `/model` pick replaces mid-turn, one word for the line', async () => {
    const { adapter, events, feed } = createTurn();
    replaceProcessByFixture(adapter);
    feed(...getStart(counting), ...getStart(reading));
    events.length = 0;
    await adapter.setModel(key, 'sonnet');
    assert.deepEqual(events, [{ active: false, title: null }]);
  });

  it('a background command opens no sub-agent line, and its end closes none', () => {
    const { events, feed } = createTurn();
    feed(...getStart(counting), { type: 'system', subtype: 'task_started', task_id: 'bash1', tool_use_id: 'toolu_bash', description: 'yarn build', task_type: 'local_bash' });
    events.length = 0;
    feed({ type: 'system', subtype: 'task_notification', task_id: 'bash1', tool_use_id: 'toolu_bash', status: 'completed' });
    assert.deepEqual(events, []);
  });

  it('a command that runs over 30 s opens no sub-agent line, and leaves the name to the sub-agent beside it', () => {
    const { events, feed } = createTurn();
    feed({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: {} }] }, parent_tool_use_id: null }, getHeartbeat('toolu_bash', 'Bash'));
    assert.deepEqual(events, []);
    feed(...getStart(counting), getHeartbeat('toolu_bash', 'Bash'), getHeartbeat(counting.toolUseId, 'Agent'), getHeartbeat(`${counting.toolUseId}_bash`, 'Bash'));
    assert.deepEqual(events, [{ active: true, title: counting.description }]);
    events.length = 0;
    feed(...getEnd(counting));
    assert.deepEqual(events, [{ active: false, title: null }]);
  });

  describe('sub-agents in the background', () => {
    it('keep the line after the turn has ended, the longest running one first, until the last is done', () => {
      const { events, feed } = createTurn();
      feed(...getBackgroundStart(counting, counting), ...getBackgroundStart(reading, counting, reading));
      events.length = 0;
      feed(turnResult);
      assert.equal(events.length, 0, 'the turn\'s end changes nothing on the line');
      feed(getStep(reading), getStep(counting));
      assert.deepEqual([...new Set(events.map((event) => event.title))], [counting.description]);
      events.length = 0;
      feed(getEnd(counting)[0], getBackgroundList(reading), turnResult);
      assert.deepEqual(events, [{ active: true, title: reading.description }]);
      events.length = 0;
      feed(getEnd(reading)[0], getBackgroundList());
      assert.deepEqual(events, [{ active: false, title: null }]);
    });

    it('one that the turn itself waited for goes with the turn, the one in the background stays', () => {
      const { events, feed } = createTurn();
      feed(...getStart(counting), ...getBackgroundStart(reading, reading));
      events.length = 0;
      feed(turnResult);
      assert.deepEqual(events, [{ active: true, title: reading.description }]);
    });

    it('one that was stopped, with no word of its end but its place on the list: the line goes', () => {
      const { events, feed } = createTurn();
      feed(...getBackgroundStart(counting, counting), turnResult);
      events.length = 0;
      feed(getBackgroundList());
      assert.deepEqual(events, [{ active: false, title: null }]);
    });

    it('go with the process a `/model` pick replaces, and the line of the next one starts anew', async () => {
      const { adapter, session, events, feed } = createTurn();
      const nextSession = replaceProcessByFixture(adapter);
      feed(...getBackgroundStart(counting, counting), turnResult);
      events.length = 0;
      await adapter.setModel(key, 'sonnet');
      assert.deepEqual(events, [{ active: false, title: null }]);
      assert.deepEqual(adapter.takeLostWork(key)?.backgroundTasks, [{ taskId: counting.taskId, description: counting.description }], 'its agent is still told what was lost');
      adapter['pollTailTick'](session);
      adapter['onStdout'](nextSession, getStart(reading).map((frame) => `${JSON.stringify(frame)}\n`).join(''));
      assert.deepEqual(events.slice(1), [{ active: true, title: reading.description }]);
    });

    it('stay over an interrupt, which stops the turn only', () => {
      const { adapter, events, feed } = createTurn();
      feed(...getBackgroundStart(counting, counting));
      events.length = 0;
      adapter.sendEscape(key);
      assert.deepEqual(events, []);
      feed(turnResult, getBackgroundList());
      assert.deepEqual(events, [{ active: false, title: null }]);
    });

    it('go with it also when the new process does not start', async () => {
      const { adapter, events, feed } = createTurn();
      replaceProcessByFixture(adapter);
      adapter['spawnSession'] = async () => { throw new Error('no claude'); };
      feed(...getBackgroundStart(counting, counting), turnResult);
      events.length = 0;
      await assert.rejects(adapter.setModel(key, 'sonnet'), /no claude/);
      assert.deepEqual(events, [{ active: false, title: null }]);
    });

    it('do not keep a turn whose end was never heard of looking busy', () => {
      const { adapter, session, feed } = createTurn();
      feed(...getBackgroundStart(counting, counting));
      session.lastStdoutActivityAt = Date.now() - busyIdleWatchdogMs;
      adapter['maybeClearBusyOnIdle'](session);
      assert.equal(session.isBusy, false);
    });
  });
});
