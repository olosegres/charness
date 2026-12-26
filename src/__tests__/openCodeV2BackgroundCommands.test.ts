/**
 * @description What becomes of a command the agent left running in the background when the person stops the turn or leaves the
 * conversation: the same as on Claude, whose process takes its commands along. That such a command counts as work:
 * `openCodeV2SubagentTurns.test.ts` › "Background commands"; on the real server: `openCodeV2Harness/openCodeV2TurnLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { FakeOpenCodeV2Job } from './openCodeE2e/fakeOpenCodeV2Server';
import {
  adapter,
  countInterruptCalls,
  countSubagents,
  createAdapter,
  fake,
  folder,
  hold,
  key,
  otherKey,
  quietMs,
  runSubagent,
  sleep,
  start,
  startWork,
  useOpenCodeV2TurnKit,
  waitUntil,
} from './openCodeE2e/openCodeV2TurnKit';

describe('background commands of a conversation the person stops or leaves', () => {
  useOpenCodeV2TurnKit({ isEndingInterrupted: true });

  const listCancelled = () => fake.requests.flatMap((request) => /^\/api\/experimental\/job\/([^/]+)\/cancel$/.exec(request.path)?.[1] ?? []);
  const addJob = (id: string, sessionID: string) => {
    const job: FakeOpenCodeV2Job = { id, sessionID, kind: 'shell', status: 'running', command: 'yarn test' };
    fake.jobs.push(job);
    fake.emit('experimental.job.updated', { info: { ...job, time: { started: Date.now() } } });
  };

  test('/esc leaves a background command running, as on Claude', async () => {
    createAdapter();
    const sessionId = await startWork();
    addJob('job_esc', sessionId);
    await waitUntil(() => countSubagents() === 1, 'the command runs');
    const before = listCancelled().length;
    adapter.sendEscape(key);
    await waitUntil(() => countInterruptCalls(sessionId) === 1, 'the turn is stopped');
    await sleep(quietMs);
    assert.deepEqual(listCancelled().slice(before), []);
    assert.equal(fake.jobs.splice(0).length, 1);
  });

  for (const [what, end] of [
    ['/quit', () => adapter.stopSessionAndWait(key)],
    ['/sleep', () => adapter.stopSessionForResume(key)],
    ['/new', () => adapter.startSession(key, folder)],
    ['/fork', () => adapter.forkSession(key)],
  ] as const) {
    test(`${what} ends the background commands, a sub-agent's too, and the turn a report starts; another topic's run on`, async () => {
      createAdapter();
      const sessionId = await startWork();
      const childId = `ses_child${what.replace('/', '_')}`;
      runSubagent(sessionId, childId);
      const otherId = await start(otherKey);
      addJob('job_own', sessionId);
      addJob('job_child', childId);
      addJob('job_other', otherId);
      const before = listCancelled().length;
      await end();
      assert.deepEqual(listCancelled().slice(before).sort(), ['job_child', 'job_own']);
      assert.deepEqual(fake.jobs.splice(0).map(({ id }) => id), ['job_other']);
      assert.equal(fake.activeSessionIds.has(sessionId), false, 'the turn its report started is over');
    });
  }

  test('a switch to Claude: the work it tells the person and the agent was stopped is the work it ends', async () => {
    createAdapter();
    const sessionId = await startWork();
    addJob('job_switch', sessionId);
    await waitUntil(() => countSubagents() === 1, 'the command runs');
    assert.deepEqual(adapter.getPendingWork(key)?.backgroundTasks, [{ taskId: 'job_switch', description: 'yarn test' }]);
    const before = listCancelled().length;
    adapter.stopSession(key);
    await waitUntil(() => fake.jobs.length === 0, 'the command ends');
    await waitUntil(() => !fake.activeSessionIds.has(sessionId), 'the turn its report started is over');
    assert.deepEqual(listCancelled().slice(before), ['job_switch']);
  });

  test('a command the turn starts while the conversation is being stopped is ended too', async () => {
    createAdapter();
    const sessionId = await startWork();
    const interruptsBefore = countInterruptCalls(sessionId);
    const release = hold(fake.holdCalls(/^POST .*\/interrupt$/));
    const stopped = adapter.stopSessionAndWait(key);
    await waitUntil(() => countInterruptCalls(sessionId) > interruptsBefore, 'the turn is being interrupted');
    addJob('job_late', sessionId);
    release();
    await stopped;
    assert.deepEqual(fake.jobs.splice(0), []);
    assert.equal(fake.activeSessionIds.has(sessionId), false);
  });
});
