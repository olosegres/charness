/**
 * @description The sub-agents of an OpenCode 2 conversation (`openCodeV2/subagents.ts` through the adapter): their status line,
 * the turn a report starts, what stops them, and those lost with their server.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { OpenCodeV2Client } from '../openCodeV2/client';
import { pendingWorkHoldDefaultMs } from '../utils/jsonStreamPendingWork';
import {
  adapter,
  countInterruptCalls,
  countSubagents,
  createAdapter,
  deliver,
  emit,
  endTurn,
  fake,
  folder,
  idle,
  key,
  otherKey,
  password,
  promptStore,
  quietMs,
  rateLimit,
  reconnect,
  retry,
  runSubagent,
  seen,
  setSubagentMode,
  sleep,
  start,
  startWork,
  step,
  useOpenCodeV2TurnKit,
  waitUntil,
  watchFailures,
} from './openCodeE2e/openCodeV2TurnKit';
import { createServerStub } from './openCodeV2ServerStub';

describe('sub-agents on OpenCode 2', () => {
  useOpenCodeV2TurnKit();

  // — Sub-agents —

  const getInterrupted = () => fake.requests.filter((request) => request.path.endsWith('/interrupt')).map((request) => request.path.split('/')[3]);
  const endSubagent = (childId: string) => endTurn(childId);

  /** What a sub-agent that goes idle puts into its parent's inbox. */
  const addReport = (parentId: string, childId: string) =>
    fake.inbox.push({ id: `msg_report_${childId}`, sessionID: parentId, text: 'report', resume: true, type: 'synthetic', payload: { metadata: { source: 'subagent', childID: childId } } });

  /** A conversation whose turn started these sub-agents and ended. */
  async function startSubagents(...childIds: string[]): Promise<string> {
    const sessionId = await startWork();
    step(sessionId, 'msg_parent', 'session.step.started');
    for (const childId of childIds) runSubagent(sessionId, childId);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key) && countSubagents() === childIds.length, 'the sub-agents run on');
    return sessionId;
  }

  test('one status line names a running sub-agent and goes when the last one ends', async () => {
    createAdapter();
    const sessionId = await start();
    runSubagent(sessionId, 'ses_line1', 'count files');
    await waitUntil(() => seen.subagentLines.length === 1, 'the line');
    runSubagent(sessionId, 'ses_line2', 'read logs');
    await waitUntil(() => seen.subagentLines.length === 2, 'the line stays');
    endSubagent('ses_line1');
    await waitUntil(() => seen.subagentLines.length === 3, 'the other one is named');
    endSubagent('ses_line2');
    await waitUntil(() => seen.subagentLines.length === 4, 'the line goes');
    assert.deepEqual(seen.subagentLines, [
      { active: true, title: 'count files' },
      { active: true, title: 'count files' },
      { active: true, title: 'read logs' },
      { active: false, title: null },
    ]);
  });

  test('under /subagent full there is no status line for a running sub-agent', async () => {
    createAdapter();
    setSubagentMode('full');
    const sessionId = await start();
    runSubagent(sessionId, 'ses_full1');
    endSubagent('ses_full1');
    await waitUntil(() => seen.subagentLines.length === 1, 'the end');
    assert.deepEqual(seen.subagentLines, [{ active: false, title: null }]);
  });

  test('the turn a sub-agent\'s report starts is on its way, then runs, as the agent\'s own', async () => {
    createAdapter();
    const sessionId = await startSubagents('ses_own1');
    const failures = watchFailures();
    assert.equal(adapter.checkIsWorking(key), true);
    assert.deepEqual(adapter.getBackgroundWorkSignals(key), [{ kind: 'backgroundTasks', count: 1 }]);
    assert.equal(adapter.checkIsCliOwnTurn(key), false, 'no turn of the conversation');
    assert.equal(adapter.checkIsTurnOnItsWay(key), false);
    endSubagent('ses_own1');
    await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
    assert.equal(adapter.checkIsTurnOnItsWay(key), true);
    assert.equal(adapter.checkIsCliOwnTurn(key), true);
    assert.deepEqual(adapter.getBackgroundWorkSignals(key), [{ kind: 'taskTurnOnItsWay' }]);
    fake.activeSessionIds.add(sessionId);
    emit('session.execution.started', sessionId);
    await waitUntil(() => adapter.checkIsBusy(key), 'the report\'s turn');
    assert.equal(adapter.checkIsTurnOnItsWay(key), false);
    assert.equal(adapter.checkIsCliOwnTurn(key), true);
    adapter.sendInput(key, 'and me');
    assert.equal(adapter.checkIsCliOwnTurn(key), false, 'the person\'s prompt is on its way into it');
    assert.deepEqual(adapter.getBackgroundWorkSignals(key), [{ kind: 'unconsumedInput', count: 1 }]);
    await waitUntil(() => fake.inbox.some((item) => item.text === 'and me'), 'the post');
    const item = fake.inbox.splice(fake.inbox.findIndex((entry) => entry.text === 'and me'), 1)[0];
    emit('session.inbox.delivered', sessionId, { inboxID: item.id });
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    assert.equal(adapter.checkIsCliOwnTurn(key), false);
    step(sessionId, 'msg_report_turn', 'session.step.started');
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(adapter.checkIsCliOwnTurn(key), false);
    assert.equal(failures.noResponses, 0);
  });

  // — Background commands —

  const job = (id: string, sessionID: string, status = 'running') => ({ id, sessionID, kind: 'shell', status, command: 'yarn test', title: 'the long suite', time: { started: Date.now() } });
  const emitJob = (id: string, sessionID: string, status?: string) => fake.emit('experimental.job.updated', { info: job(id, sessionID, status) });

  test('a background command is work until its report has started a turn, a sub-agent\'s too; a sub-agent counts once', async () => {
    createAdapter();
    const sessionId = await startSubagents('ses_job_child');
    emitJob('job_1', sessionId);
    emitJob('job_2', 'ses_job_child');
    fake.emit('experimental.job.updated', { info: { ...job('ses_job_child', sessionId), kind: 'subagent' } });
    await waitUntil(() => countSubagents() === 3, 'both commands and the sub-agent');
    assert.deepEqual(adapter.getPendingWork(key)?.backgroundTasks.map((task) => task.description), ['ses_job_child', 'the long suite', 'the long suite']);
    emitJob('job_2', 'ses_job_child', 'completed');
    endSubagent('ses_job_child');
    await waitUntil(() => countSubagents() === 1, 'the command is left');
    assert.equal(adapter.checkIsWorking(key), true);
    emit('session.execution.started', sessionId);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'a turn in between');
    emitJob('job_1', sessionId, 'completed');
    await waitUntil(() => countSubagents() === 0, 'it ends');
    assert.deepEqual([adapter.checkIsTurnOnItsWay(key), adapter.checkIsWorking(key)], [true, true], 'its report is on its way');
  });

  test('background commands are read from the server where the events were missed', async () => {
    createAdapter();
    const sessionId = await start();
    emitJob('job_over', sessionId);
    await waitUntil(() => countSubagents() === 1, 'one runs');
    fake.jobs.push({ id: 'job_missed', sessionID: sessionId, kind: 'shell', status: 'running', command: 'yarn build' });
    await reconnect(sessionId);
    await waitUntil(() => adapter.getPendingWork(key)?.backgroundTasks[0]?.taskId === 'job_missed', 'the other one');
    assert.equal(countSubagents(), 1);
    fake.jobs.length = 0;
  });

  test('background commands that died with their server, which goes on listing them, are told as lost work once and are no work any more', async () => {
    let serverStartedAt = Date.now() - 1_000;
    const ensure = async () => ({ baseUrl: fake.url, password, client: new OpenCodeV2Client({ baseUrl: fake.url, password, serverStartedAt }) });
    createAdapter({ externalUrl: undefined, createServer: () => createServerStub({ ensure }) });
    const sessionId = await start();
    fake.jobs.push({ id: 'job_died', sessionID: sessionId, kind: 'shell', status: 'running', command: 'yarn test', startedAt: Date.now() });
    emitJob('job_died', sessionId);
    emitJob('job_ended', sessionId);
    await waitUntil(() => countSubagents() === 2, 'both run');
    let startedCount = 0;
    adapter.on('started', () => {
      startedCount += 1;
    });
    // Another server on the same store.
    await sleep(quietMs);
    serverStartedAt = Date.now();
    await reconnect(sessionId);
    await waitUntil(() => startedCount === 1, 'the loss is announced');
    assert.deepEqual([countSubagents(), adapter.checkIsWorking(key), adapter.getPendingWork(key)], [0, false, null]);
    assert.deepEqual(adapter.takeLostWork(key)?.backgroundTasks, [{ taskId: 'job_died', description: 'the long suite' }]);
    await reconnect(sessionId);
    await sleep(quietMs);
    assert.deepEqual([startedCount, adapter.takeLostWork(key)], [1, null]);
    const stoppedAt = Date.now();
    await adapter.stopSessionAndWait(key);
    assert.ok(Date.now() - stoppedAt < 2_000, 'nothing is waited for that cannot end');
    fake.jobs.length = 0;
  });

  test('a command nobody heard of for hours, as a server left running, is no work any more', async (context) => {
    createAdapter();
    const sessionId = await startWork();
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    emitJob('job_forever', sessionId);
    await waitUntil(() => countSubagents() === 1, 'it runs');
    const now = Date.now();
    context.mock.method(Date, 'now', () => now + pendingWorkHoldDefaultMs + 1_000);
    assert.deepEqual([countSubagents(), adapter.checkIsWorking(key)], [0, false]);
  });

  // — Stopping —

  test('/esc stops the sub-agents, deepest first, and the conversation only once their reports are with it', async () => {
    createAdapter();
    const sessionId = await startSubagents('ses_esc1', 'ses_esc2');
    runSubagent('ses_esc1', 'ses_esc_deep');
    await waitUntil(() => countSubagents() === 3, 'a sub-agent of a sub-agent');
    const before = getInterrupted().length;
    adapter.sendEscape(key);
    await waitUntil(() => getInterrupted().length - before === 3, 'the sub-agents are stopped');
    assert.deepEqual(getInterrupted().slice(before), ['ses_esc_deep', 'ses_esc1', 'ses_esc2']);
    addReport(sessionId, 'ses_esc1');
    await sleep(quietMs);
    assert.equal(countInterruptCalls(sessionId), 0, 'one report is still to come');
    // The first report has already started the conversation again.
    fake.activeSessionIds.add(sessionId);
    addReport(sessionId, 'ses_esc2');
    await waitUntil(() => countInterruptCalls(sessionId) === 2, 'the conversation is stopped, and looked at once more');
  });

  test('/quit stops the sub-agents first and waits for a report that never comes no longer than its limit', async () => {
    createAdapter();
    const sessionId = await startSubagents('ses_quit1');
    const before = getInterrupted().length;
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(getInterrupted().slice(before), ['ses_quit1', sessionId]);
  });

  test('/c and a message during a provider retry stop the conversation\'s turn only', async () => {
    createAdapter();
    const sessionId = await startWork();
    runSubagent(sessionId, 'ses_keep1');
    await waitUntil(() => countSubagents() === 1, 'the sub-agent');
    const before = getInterrupted().length;
    adapter.sendSignal(key, 'SIGINT');
    await waitUntil(() => getInterrupted().length - before === 1, 'the interrupt');
    endTurn(sessionId, 'interrupted');
    adapter.sendInput(key, 'again');
    await deliver(sessionId, 'again');
    retry(sessionId, 2, rateLimit);
    await waitUntil(() => seen.outputs.length === 1, 'the retry notice');
    adapter.sendInput(key, 'instead');
    await waitUntil(() => getInterrupted().length - before === 2, 'the waiting turn is stopped');
    await sleep(quietMs);
    assert.deepEqual(getInterrupted().slice(before), [sessionId, sessionId]);
  });

  test('a sub-agent that died with its server is told as lost work, once; one that ended is not', async () => {
    createAdapter();
    let startedCount = 0;
    const sessionId = await startSubagents('ses_dead', 'ses_done');
    adapter.on('started', () => {
      startedCount += 1;
    });
    assert.equal(adapter.takeLostWork(key), null);
    assert.deepEqual(adapter.getPendingWork(key)?.backgroundTasks.map((task) => task.taskId), ['ses_dead', 'ses_done']);
    // The server is another one: nothing runs, and one of the two had ended its turn.
    fake.activeSessionIds.clear();
    fake.messages.set('ses_dead', [{ id: 'msg_cut', type: 'assistant', content: [] }]);
    fake.messages.set('ses_done', [{ id: 'msg_over', type: 'assistant', content: [] }, idle('msg_idle', 'succeeded')]);
    await reconnect(sessionId);
    await waitUntil(() => startedCount === 1, 'the loss is announced');
    assert.deepEqual(adapter.takeLostWork(key), {
      backgroundTasks: [{ taskId: 'ses_dead', description: 'ses_dead' }],
      scheduledJobCount: 0,
      hasUnreadTaskResult: false,
      wasTurnInFlight: false,
    });
    assert.equal(adapter.takeLostWork(key), null);
    assert.equal(countSubagents(), 0);
    assert.equal(adapter.getPendingWork(key), null);
    assert.deepEqual(seen.subagentLines.at(-1), { active: false, title: null });
    assert.deepEqual(promptStore().load(key).runningChildren, []);
  });

  /** A conversation an earlier run of the bot left with the sub-agent `childId` running. */
  async function resumeWithSubagent(childId: string, isStillRunning: boolean): Promise<string> {
    createAdapter();
    const sessionId = await start();
    await adapter.stopSessionAndWait(key);
    await adapter.stopSessionAndWait(otherKey);
    fake.sessions.push({ id: childId, directory: folder, parentID: sessionId, created: Date.now(), title: 'count files' });
    if (isStillRunning) fake.activeSessionIds.add(childId);
    promptStore().save(key, { records: [], runningChildren: [{ sessionId: childId, parentSessionId: sessionId }] });
    createAdapter();
    await adapter.resumeSession(key, folder, sessionId);
    return sessionId;
  }

  test('a restarted bot knows the sub-agents that still run', async () => {
    await resumeWithSubagent('ses_across', true);
    assert.equal(adapter.checkIsWorking(key), true);
    assert.equal(adapter.takeLostWork(key), null);
    assert.deepEqual(seen.subagentLines.at(-1), { active: true, title: 'count files' });
    endSubagent('ses_across');
    await waitUntil(() => countSubagents() === 0, 'it ends');
    assert.deepEqual(promptStore().load(key).runningChildren, []);
  });

  test('a restarted bot tells the sub-agents lost meanwhile', async () => {
    await resumeWithSubagent('ses_gone', false);
    assert.equal(countSubagents(), 0);
    assert.deepEqual(adapter.takeLostWork(key)?.backgroundTasks, [{ taskId: 'ses_gone', description: 'count files' }]);
  });
});
