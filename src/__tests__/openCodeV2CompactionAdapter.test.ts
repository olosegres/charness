/**
 * @description The OpenCode 2 backend around a compaction: the plugin call, what the bot shows and answers, the topic's state
 * while it runs, and a bot restart in the middle of one. The waiting rules themselves: `openCodeV2Compaction.test.ts`.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { t } from '../i18n';
import type { CompactionResult } from '../types';
import {
  adapter,
  createAdapter,
  deliver,
  emit,
  endTurn,
  fake,
  folder,
  getTexts,
  key,
  seen,
  start,
  startWork,
  step,
  store,
  useOpenCodeV2TurnKit,
  waitUntil,
  quietMs,
  sleep,
  promptStore,
} from './openCodeE2e/openCodeV2TurnKit';

const pluginRetry = { budgetMs: 100, delayMs: 10 };

const getCompactCalls = () => fake.plugin.calls.filter((call) => call.method === 'compact');

function compact(instruction?: string): { results: CompactionResult[] } {
  const followed = { results: [] as CompactionResult[] };
  void adapter.compactContext(key, instruction).then((result) => followed.results.push(result));
  return followed;
}

/** The id the newest `compact` call asked under. */
async function waitForCompactCall(count = 1): Promise<string> {
  await waitUntil(() => getCompactCalls().length >= count, `compact call ${count}`);
  return String(getCompactCalls()[count - 1].input.id);
}

function setCompactionMessage(sessionId: string, id: string, status: string, fields: Record<string, unknown> = {}): void {
  const others = (fake.messages.get(sessionId) ?? []).filter((message) => message.id !== id);
  fake.messages.set(sessionId, [...others, { id, type: 'compaction', status, time: { created: Date.now() }, ...fields }]);
}

/** The server takes the waiting compaction into a turn; `id: null` is its own, automatic one. */
function runCompaction(sessionId: string, id: string | null): void {
  const index = fake.inbox.findIndex((item) => item.id === id);
  if (index >= 0) fake.inbox.splice(index, 1);
  fake.activeSessionIds.add(sessionId);
  if (id !== null) {
    emit('session.execution.started', sessionId);
    emit('session.inbox.delivered', sessionId, { inboxID: id });
    setCompactionMessage(sessionId, id, 'running');
  }
  emit('session.compaction.started', sessionId, id === null ? { reason: 'auto' } : { reason: 'manual', inputID: id });
}

function completeCompaction(sessionId: string, id: string | null, text: string): void {
  if (id !== null) setCompactionMessage(sessionId, id, 'completed', { summary: text });
  emit('session.compaction.ended', sessionId, { reason: id === null ? 'auto' : 'manual', text });
  if (id !== null) endTurn(sessionId);
}

function failCompaction(sessionId: string, id: string, message: string): void {
  const error = { type: 'provider.unknown', message };
  setCompactionMessage(sessionId, id, 'failed', { error });
  emit('session.compaction.failed', sessionId, { reason: 'manual', inputID: id, error });
}

const getSummaryOutputs = () => seen.outputs.filter((output) => output.meta.isCompactionSummary);

useOpenCodeV2TurnKit();

describe('OpenCode 2 compaction in the backend', () => {
  test('asks the plugin in the session\'s folder, is busy until the end, streams the summary and succeeds', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    const followed = compact('keep the plan');
    const id = await waitForCompactCall();
    assert.deepEqual(getCompactCalls().map((call) => [call.directory, call.input]), [[folder, { sessionID: sessionId, id, instruction: 'keep the plan' }]]);
    assert.equal(adapter.checkIsBusy(key), true, 'a compaction that only waits keeps the topic busy');
    assert.equal(promptStore().loadCompaction(key)?.id, id);

    runCompaction(sessionId, id);
    emit('session.compaction.delta', sessionId, { text: 'Open work: ' });
    await sleep(quietMs);
    completeCompaction(sessionId, id, 'Open work: none.');
    await waitUntil(() => followed.results.length === 1, 'the result');

    assert.deepEqual(followed.results, [{ ok: true, preTokens: null, postTokens: null }]);
    const summary = getSummaryOutputs();
    assert.deepEqual(summary.map((output) => [output.text, output.meta.isContinuation]), [['Open work: ', false], ['none.', true]]);
    assert.ok(summary.every((output) => output.meta.isBotIssuedCompaction));
    assert.equal(new Set(summary.map((output) => output.meta.compactionSummaryMessageId)).size, 1);
    await waitUntil(() => !adapter.checkIsBusy(key), 'idle again');
    assert.equal(promptStore().loadCompaction(key), null);
    assert.equal(adapter.getOwnCompactionCount(key), 0, 'one the bot asked for is not the server\'s own');
    assert.deepEqual(fake.unhandled, []);
  });

  test('counts the server\'s own compaction, and marks its summary as such', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await startWork();
    step(sessionId, 'msg_a1', 'session.step.started');
    step(sessionId, 'msg_a1', 'session.step.ended', { finish: 'tool-calls', tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } } });
    await sleep(quietMs);
    assert.ok(await adapter.getContextUsedTokens(key));

    runCompaction(sessionId, null);
    completeCompaction(sessionId, null, 'A short story so far.');
    await waitUntil(() => adapter.getOwnCompactionCount(key) === 1, 'counted');

    assert.equal(await adapter.getContextUsedTokens(key), null, 'the figure was of the context that is gone');
    assert.deepEqual(getSummaryOutputs().map((output) => [output.text, output.meta.isBotIssuedCompaction]), [['A short story so far.', false]]);
    endTurn(sessionId);
  });

  test('a compaction asked for while one is pending is refused at once', async () => {
    createAdapter({ pluginRetry });
    await start();
    compact();
    await waitForCompactCall();
    assert.deepEqual(await adapter.compactContext(key), { ok: false, error: t('compact.busy') });
    assert.equal(getCompactCalls().length, 1);
  });

  test('asks again twice after a failure, then answers one failure and no line of the turn\'s', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    const followed = compact();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const id = await waitForCompactCall(attempt);
      runCompaction(sessionId, id);
      failCompaction(sessionId, id, 'overloaded');
      endTurn(sessionId, 'failed', { error: { type: 'provider.unknown', message: 'overloaded' } });
    }
    await waitUntil(() => followed.results.length === 1, 'the result');
    await sleep(quietMs);

    assert.equal(new Set(getCompactCalls().map((call) => call.input.id)).size, 3);
    assert.deepEqual(followed.results, [{ ok: false, error: t('compact.failed', { reason: 'overloaded' }) }]);
    assert.deepEqual(getTexts().filter((text) => text.includes('overloaded')), [], 'the failed turn is the compaction\'s, told by its reply');
  });

  test('a refusal of the plugin is one failure with its words', async () => {
    createAdapter({ pluginRetry });
    await start();
    fake.plugin.compactRefusals.push({ type: 'compactionRefused', message: 'no model' });
    assert.deepEqual(await adapter.compactContext(key), { ok: false, error: t('compact.failed', { reason: 'no model' }) });
    assert.equal(getCompactCalls().length, 1);
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('waits a while for the folder\'s plugin, then says it does not answer', async () => {
    createAdapter({ pluginRetry });
    await start();
    fake.plugin.isLoaded = false;
    assert.equal(await adapter.checkHasCompactionResumeHook(key), false);
    assert.deepEqual(await adapter.compactContext(key), { ok: false, error: t('compact.failed', { reason: t('compact.pluginMissing') }) });
    assert.equal(adapter.checkIsBusy(key), false);

    fake.plugin.isLoaded = true;
    assert.equal(await adapter.checkHasCompactionResumeHook(key), true);
  });

  test('stopping the session gives the compaction up and takes it off the server', async () => {
    createAdapter({ pluginRetry });
    await start();
    const followed = compact();
    const id = await waitForCompactCall();
    await waitUntil(() => fake.inbox.some((item) => item.id === id), 'it waits on the server');
    await adapter.stopSessionAndWait(key);
    await waitUntil(() => followed.results.length === 1, 'the result');
    assert.deepEqual(followed.results, [{ ok: false, error: t('compact.stopped') }]);
    await waitUntil(() => !fake.inbox.some((item) => item.id === id), 'taken off the server');
    assert.equal(promptStore().loadCompaction(key), null);
  });

  test('a compaction with no end is «not finished»', async () => {
    createAdapter({ pluginRetry, compactionDeadlineMs: 200 });
    const sessionId = await start();
    const followed = compact();
    runCompaction(sessionId, await waitForCompactCall());
    await waitUntil(() => followed.results.length === 1, 'the result');
    assert.deepEqual(followed.results, [{ ok: false, error: t('compact.notFinished') }]);
    assert.equal(promptStore().loadCompaction(key), null);
    endTurn(sessionId);
  });

  /** An earlier run of the bot asked for a compaction of the conversation and is gone; a new one comes back to it. */
  async function resumeWithCompaction(prepare: (sessionId: string, id: string) => void) {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    await adapter.stopSessionAndWait(key);
    const id = 'msg_saved_compaction';
    promptStore().saveCompaction(key, { sessionId, id, instruction: 'keep the plan', admittedAt: Date.now(), attempt: 0 });
    prepare(sessionId, id);
    createAdapter({ pluginRetry });
    const results: CompactionResult[] = [];
    adapter.on('compactionRecovered', (_topic: unknown, outcome: Promise<CompactionResult>) => void outcome.then((result) => results.push(result)));
    await adapter.resumeSession(key, folder, sessionId);
    return { sessionId, id, results };
  }

  test('after a bot restart tells how a compaction ended that was over meanwhile', async () => {
    const { results } = await resumeWithCompaction((sessionId, id) => setCompactionMessage(sessionId, id, 'completed', { summary: 'done' }));
    await waitUntil(() => results.length === 1, 'the result');
    assert.deepEqual(results, [{ ok: true, preTokens: null, postTokens: null }]);
    assert.equal(getCompactCalls().length, 0);
  });

  test('after a bot restart starts a compaction that waits in an idle session\'s inbox', async () => {
    const { sessionId, id, results } = await resumeWithCompaction((session, compactionId) => {
      fake.inbox.push({ id: compactionId, sessionID: session, text: '', resume: true, type: 'compaction' });
    });
    assert.equal(await waitForCompactCall(), id);
    assert.equal(getCompactCalls()[0].input.instruction, 'keep the plan');
    assert.equal(adapter.checkIsBusy(key), true);
    runCompaction(sessionId, id);
    completeCompaction(sessionId, id, 'summary');
    await waitUntil(() => results.length === 1, 'the result');
    assert.equal(results[0].ok, true);
  });

  test('after a bot restart asks again under a new id for a compaction that died with its server', async () => {
    const { id } = await resumeWithCompaction((sessionId, compactionId) => setCompactionMessage(sessionId, compactionId, 'running'));
    assert.notEqual(await waitForCompactCall(), id);
    assert.equal(promptStore().loadCompaction(key)?.attempt, 1);
  });

  test('a topic that leaves for another conversation forgets the compaction of the one it left', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    await adapter.stopSessionAndWait(key);
    promptStore().saveCompaction(key, { sessionId, id: 'msg_left', admittedAt: Date.now(), attempt: 0 });
    await start();
    assert.equal(promptStore().loadCompaction(key), null);
    await waitUntil(() => fake.requests.some((request) => request.method === 'DELETE' && request.path === `/api/session/${sessionId}/inbox/msg_left`), 'taken off the server');
  });

  test('a compaction the server had when a dropped stream hid its end is looked up', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    const followed = compact();
    const id = await waitForCompactCall();
    runCompaction(sessionId, id);
    await sleep(quietMs);
    fake.dropStreams();
    setCompactionMessage(sessionId, id, 'completed', { summary: 'done' });
    fake.activeSessionIds.delete(sessionId);
    store(sessionId);
    await waitUntil(() => followed.results.length === 1, 'the result');
    assert.equal(followed.results[0].ok, true);
  });
});

describe('OpenCode 2: what the plugin is told and asked', () => {
  const getFlagCalls = () => fake.plugin.calls.filter((call) => call.method === 'setSessionFlags').map((call) => call.input);
  const getNoteCalls = () => fake.plugin.calls.filter((call) => call.method === 'takeSkillsGivenTwiceNote');

  /** An adapter whose topic has `/compact_self_review` at `setting.isOn`. */
  function createWithSelfReview(isOn: boolean): { isOn: boolean } {
    const setting = { isOn };
    createAdapter({ pluginRetry }).setCompactSelfReviewReader(() => setting.isOn);
    return setting;
  }

  test('the plugin is told `/compact_self_review` for a new, a changed and a forked session, once each', async () => {
    const setting = createWithSelfReview(false);
    const sessionId = await start();
    await waitUntil(() => getFlagCalls().length === 1, 'told at the start');
    assert.deepEqual(getFlagCalls(), [{ sessionID: sessionId, selfReviewOff: true }]);

    // A prompt asks again only what changed.
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    assert.equal(getFlagCalls().length, 1);
    endTurn(sessionId);

    setting.isOn = true;
    adapter.syncCompactSelfReview();
    await waitUntil(() => getFlagCalls().length === 2, 'told of the change');
    assert.deepEqual(getFlagCalls()[1], { sessionID: sessionId, selfReviewOff: false });

    const forkId = await adapter.forkSession(key);
    await waitUntil(() => getFlagCalls().length === 3, 'told of the fork');
    assert.deepEqual(getFlagCalls()[2], { sessionID: forkId, selfReviewOff: false });
  });

  test('a setting the plugin did not take is sent again ahead of the next prompt', async () => {
    createWithSelfReview(false);
    fake.plugin.isLoaded = false;
    const sessionId = await start();
    await sleep(quietMs);
    assert.deepEqual(getFlagCalls(), []);
    fake.plugin.isLoaded = true;
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    assert.deepEqual(getFlagCalls(), [{ sessionID: sessionId, selfReviewOff: true }]);
    endTurn(sessionId);
  });

  test('asks for the skills note at the end of every turn and tells it to the bot once', async () => {
    createAdapter({ pluginRetry });
    const told: unknown[] = [];
    adapter.on('skillsGivenTwice', (_topic: unknown, skills: unknown) => told.push(skills));
    const sessionId = await startWork();
    assert.equal(getNoteCalls().length, 0);
    fake.plugin.skillsNotes.set(sessionId, { summaryId: 'msg_c1', skills: [{ name: 'code', chars: 1200 }] });
    endTurn(sessionId);
    await waitUntil(() => told.length === 1, 'the note');
    assert.deepEqual(told, [[{ name: 'code', chars: 1200 }]]);

    adapter.sendInput(key, 'more');
    await deliver(sessionId, 'more');
    endTurn(sessionId);
    await waitUntil(() => getNoteCalls().length === 2, 'asked again');
    await sleep(quietMs);
    assert.equal(told.length, 1);
  });

  test('a skills note the plugin did not give at the turn\'s end is asked for before the next prompt', async () => {
    createAdapter({ pluginRetry });
    const told: unknown[] = [];
    adapter.on('skillsGivenTwice', (_topic: unknown, skills: unknown) => told.push(skills));
    const sessionId = await startWork();
    fake.plugin.isLoaded = false;
    fake.plugin.skillsNotes.set(sessionId, { summaryId: 'msg_c1', skills: [{ name: 'code', chars: 1200 }] });
    endTurn(sessionId);
    await sleep(quietMs);
    assert.equal(told.length, 0);
    fake.plugin.isLoaded = true;
    adapter.sendInput(key, 'more');
    await waitUntil(() => told.length === 1, 'the note');
  });
});
