/**
 * @description `/sleep`'s command module (`connectors/telegram/commands/sleep.ts`) over its ports (`commandModuleHarness.ts`: a real
 * telegraf instance against the fake Bot API, recording topic sends): when a turn starts between the reading and the sleep — a start's
 * replay, a kept job's fire — and the operator was not asked about one, nothing is cut off: the question comes instead (mini-review 3,
 * minor 1). The command asks in a new message; a tap on a question that did not mention a turn asks again in place; a question that did
 * lets the sleep interrupt it. The sleep itself, end to end: `sleepCommandE2e.test.ts`; the bot's side of the check (`putTopicToSleep`
 * reads a replay or a busy process before its window): `promptDelivery.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSleep } from '../connectors/telegram/commands/sleep';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';
import type { SleepAttempt, SleepOutcome, SleepSchedulePlan, SleepTopicReading } from '../utils/sleepPlan';
import type { ScheduleRecord } from '../scheduler/types';

const asleepTitle = '💤 Asleep. Your next message wakes the agent.';
const questionTitle = '💤 Put this topic to sleep now?';
const turnLine = 'The agent is working now: its turn will be interrupted.';
const armedAt = new Date(Date.now() - 5 * 60_000).toISOString();

const outcome: SleepOutcome = { removedJobs: [], keptJobs: [], stoppedWorkers: [], unstoppedWorkers: [], quietWorkerCount: 0, reminderCount: 0, lostWork: null, isLimitWaitCancelled: false, failure: null, isMessageWaiting: false };
const watch: ScheduleRecord = {
  id: 'watch-1', threadKey: '-1001111111111:111', name: 'watch builder', spec: { kind: 'cron', cronExpr: '*/5 * * * *' }, prompt: 'p', createdBy: 'agent',
  createdAt: armedAt, updatedAt: armedAt, nextRunAt: null, deliveryKind: 'check', checkCommand: 'kill -0 4242',
};
const noSchedules: SleepSchedulePlan = { kept: [], removed: [], workerStops: [], quietWatches: [], reminderCount: 0 };
const withWorker: SleepSchedulePlan = { ...noSchedules, workerStops: [{ watch, worker: { name: 'builder', pids: [4242], runDir: null, workDir: null, armedAtMs: Date.parse(armedAt) }, processes: [] }] };
const laterWatch: ScheduleRecord = { ...watch, id: 'watch-2', name: 'watch reviewer', checkCommand: 'kill -0 4343' };
const withLaterWorker: SleepSchedulePlan = { ...noSchedules, workerStops: [{ watch: laterWatch, worker: { name: 'reviewer', pids: [4343], runDir: null, workDir: null, armedAtMs: Date.parse(armedAt) }, processes: [] }] };

function createReading(overrides: Partial<SleepTopicReading>): SleepTopicReading {
  return { isGeneral: false, agent: 'sleepable', isProcessActive: true, hasConversation: true, isTurnRunning: false, isRetryArmed: false, isIdleWorkArmed: false, schedules: noSchedules, ...overrides };
}

let harness: CommandHarness;
/** What `readSleepTopic` answers, in order (the last one repeats). */
let readings: SleepTopicReading[] = [];
/** What `putTopicToSleep` answers, in order (the last one repeats), and how it was called. */
let attempts: SleepAttempt[] = [];
const sleepCalls: Array<{ isTurnAccepted: boolean }> = [];

function takeNext<T>(queue: T[]): T {
  const [next, ...rest] = queue;
  if (next === undefined) throw new Error('the test queued nothing for this port');
  if (rest.length > 0) queue.splice(0, 1);
  return next;
}

describe('/sleep never cuts off a turn the operator was not asked about', () => {
  before(async () => {
    harness = await createCommandHarness();
    const sleep = createSleep({
      ...harness.core,
      readSleepTopic: async () => takeNext(readings),
      putTopicToSleep: async (_key, options) => {
        sleepCalls.push(options);
        return takeNext(attempts);
      },
    });
    sleep.registerSleepCommand();
    sleep.registerSleepCallbacks();
  });

  after(async () => {
    await harness.stop();
  });

  beforeEach(() => {
    harness.replies.length = 0;
    harness.edits.length = 0;
    sleepCalls.length = 0;
  });

  it('nothing ran at the reading: it sleeps at once, telling the sleep no turn was asked about', async () => {
    readings = [createReading({})];
    attempts = [{ kind: 'slept', outcome }];
    await harness.runCommand('sleep');
    assert.deepEqual(sleepCalls, [{ isTurnAccepted: false }]);
    assert.equal(harness.replies.at(-1)?.text, asleepTitle);
  });

  it('a turn started between the reading and the sleep: nothing is done, the question comes instead — naming the turn', async () => {
    readings = [createReading({}), createReading({ isTurnRunning: true })];
    attempts = [{ kind: 'turnStarted' }];
    await harness.runCommand('sleep');
    assert.equal(harness.replies.length, 1, 'one message: the question, no result');
    const question = harness.replies[0];
    assert.equal(question.text, [questionTitle, turnLine, 'Everything else that would wake the agent is removed too. Your next message wakes it.'].join('\n'));
    assert.equal(harness.getKeyboardLabels(question)[0]?.length, 2, 'Sleep / Cancel');
  });

  it('a tap on a question that named the turn lets the sleep interrupt it', async () => {
    readings = [createReading({ isTurnRunning: true })];
    attempts = [{ kind: 'slept', outcome }];
    await harness.runCommand('sleep');
    const question = harness.replies.at(-1);
    assert.ok(question?.messageId);
    await harness.tapButton(question.messageId, harness.getKeyboardData(question)[0][0]);
    assert.deepEqual(sleepCalls, [{ isTurnAccepted: true }]);
    assert.equal(harness.edits.at(-1)?.text, asleepTitle);
  });

  it('a tap on a question about workers only, while a turn runs now: asked again in place, naming the turn — the sleep is not called', async () => {
    readings = [createReading({ schedules: withWorker }), createReading({ schedules: withWorker, isTurnRunning: true })];
    attempts = [{ kind: 'slept', outcome }];
    await harness.runCommand('sleep');
    const question = harness.replies.at(-1);
    assert.ok(question?.messageId);
    assert.ok(!question.text.includes(turnLine), 'precondition: the first question names no turn');
    await harness.tapButton(question.messageId, harness.getKeyboardData(question)[0][0]);
    assert.deepEqual(sleepCalls, [], 'nothing slept');
    const asked = harness.edits.at(-1);
    assert.equal(asked?.messageId, question.messageId, 'the same message, asked again');
    assert.ok(asked?.text.includes(turnLine), asked?.text);
    assert.equal(harness.getKeyboardLabels(asked)[0]?.length, 2);
  });

  it('a tap on a question about workers only, when a turn starts during the sleep\'s own reading: asked again in place', async () => {
    readings = [createReading({ schedules: withWorker }), createReading({ schedules: withWorker }), createReading({ schedules: withWorker, isTurnRunning: true })];
    attempts = [{ kind: 'turnStarted' }];
    await harness.runCommand('sleep');
    const question = harness.replies.at(-1);
    assert.ok(question?.messageId);
    await harness.tapButton(question.messageId, harness.getKeyboardData(question)[0][0]);
    assert.deepEqual(sleepCalls, [{ isTurnAccepted: false }]);
    const asked = harness.edits.at(-1);
    assert.equal(asked?.messageId, question.messageId);
    assert.ok(asked?.text.includes(turnLine), asked?.text);
  });

  it('the command: a turn started and already ended by the second reading — the sleep runs once more, no empty question (mini-review 4, minor 1)', async () => {
    readings = [createReading({}), createReading({})];
    attempts = [{ kind: 'turnStarted' }, { kind: 'slept', outcome }];
    await harness.runCommand('sleep');
    assert.deepEqual(sleepCalls, [{ isTurnAccepted: false }, { isTurnAccepted: false }]);
    assert.deepEqual(harness.replies.map((reply) => reply.text), [asleepTitle], 'the result alone: no question naming nothing');
  });

  it('the command: the second reading finds the topic already asleep — it says so, no question', async () => {
    readings = [createReading({}), createReading({ isProcessActive: false })];
    attempts = [{ kind: 'turnStarted' }];
    await harness.runCommand('sleep');
    assert.deepEqual(harness.replies.map((reply) => reply.text), ['💤 Already asleep — only a message wakes it.']);
  });

  it('the command: a turn starts again on the sleep\'s second try — then it is asked about', async () => {
    readings = [createReading({}), createReading({}), createReading({ isTurnRunning: true })];
    attempts = [{ kind: 'turnStarted' }];
    await harness.runCommand('sleep');
    assert.equal(sleepCalls.length, 2);
    assert.equal(harness.replies.length, 1);
    assert.ok(harness.replies[0].text.startsWith(questionTitle) && harness.replies[0].text.includes(turnLine), harness.replies[0].text);
  });

  it('a tap on a question that named only the turn, while a worker the question never listed would now be stopped: asked again in place, listing it (mini-review 4, minor 2)', async () => {
    readings = [createReading({ isTurnRunning: true }), createReading({ isTurnRunning: true, schedules: withLaterWorker })];
    attempts = [{ kind: 'slept', outcome }];
    await harness.runCommand('sleep');
    const question = harness.replies.at(-1);
    assert.ok(question?.messageId);
    assert.ok(!question.text.includes('reviewer'), 'precondition: the first question lists no worker');
    await harness.tapButton(question.messageId, harness.getKeyboardData(question)[0][0]);
    assert.deepEqual(sleepCalls, [], 'nothing stopped on a question about something else');
    const asked = harness.edits.at(-1);
    assert.equal(asked?.messageId, question.messageId);
    assert.ok(asked?.text.includes('· reviewer —'), asked?.text);
    assert.equal(harness.getKeyboardLabels(asked)[0]?.length, 2);
  });

  it('a tap on a question that listed a worker which has ended since: nothing new to name — it sleeps', async () => {
    readings = [createReading({ schedules: withWorker }), createReading({})];
    attempts = [{ kind: 'slept', outcome }];
    await harness.runCommand('sleep');
    const question = harness.replies.at(-1);
    assert.ok(question?.messageId);
    await harness.tapButton(question.messageId, harness.getKeyboardData(question)[0][0]);
    assert.deepEqual(sleepCalls, [{ isTurnAccepted: false }]);
    assert.equal(harness.edits.at(-1)?.text, asleepTitle);
  });

  it('a tap whose sleep met a turn that is already over by the re-read: the question still covers the worker it listed — it sleeps, the tap is not asked again (mini-review 5, nit 2)', async () => {
    readings = [createReading({ schedules: withWorker }), createReading({ schedules: withWorker }), createReading({ schedules: withWorker })];
    attempts = [{ kind: 'turnStarted' }, { kind: 'slept', outcome }];
    await harness.runCommand('sleep');
    const question = harness.replies.at(-1);
    assert.ok(question?.messageId);
    const editsBefore = harness.edits.length;
    await harness.tapButton(question.messageId, harness.getKeyboardData(question)[0][0]);
    assert.deepEqual(sleepCalls, [{ isTurnAccepted: false }, { isTurnAccepted: false }]);
    assert.deepEqual(harness.edits.slice(editsBefore).map((edit) => edit.text), [asleepTitle], 'the confirmed tap sleeps: no second tap needed');
  });
});
