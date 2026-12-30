/**
 * @description The OpenCode 2 backend around a compaction: the plugin call, what the bot shows and answers, the topic's state
 * while it runs, and a bot restart in the middle of one. The waiting rules themselves: `openCodeV2Compaction.test.ts`.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { t } from '../i18n';
import { openCodeV2CompactionDeadlineMs } from '../openCodeV2/compaction';
import { createOpenCodeV2Server } from '../openCodeV2/openCodeV2Server';
import type { CompactionResult } from '../types';
import { openCodePeekLimitMs } from '../utils/openCodeProviderCatalog';
import {
  adapter,
  createAdapter,
  createCrashingAdapter,
  deliver,
  emit,
  endTurn,
  fake,
  folder,
  getPosts,
  getSaved,
  getTexts,
  hold,
  interrupt,
  key,
  otherKey,
  seen,
  start,
  startWork,
  startWorkWithWaiting,
  step,
  store,
  useOpenCodeV2TurnKit,
  waitStepMs,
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

function failCompaction(sessionId: string, id: string, message: string, type = 'provider.unknown'): void {
  const error = { type, message };
  setCompactionMessage(sessionId, id, 'failed', { error });
  emit('session.compaction.failed', sessionId, { reason: 'manual', inputID: id, error });
}

/** The running turn takes a waiting message in. */
function deliverIntoTurn(sessionId: string, text: string): void {
  const index = fake.inbox.findIndex((item) => item.text === text);
  const [item] = fake.inbox.splice(index, 1);
  emit('session.inbox.delivered', sessionId, { inboxID: item.id });
}

/** Each piece of a summary shown: its words, whether it goes on the message before it, and whether the bot had asked for it. */
const getShownSummaries = () => getSummaryOutputs().map((output) => [output.text, output.meta.isContinuation, output.meta.isBotIssuedCompaction]);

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
    assert.deepEqual(await adapter.compactContext(key), { ok: false, error: t('compact.still_running') });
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

  test('a message taken in after a failed compaction and failed ahead of its first step is told', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    compact();
    const id = await waitForCompactCall();
    adapter.sendInput(key, 'and this');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'and this'), 'the message waits');
    runCompaction(sessionId, id);
    failCompaction(sessionId, id, 'overloaded');
    // The same turn goes on with the message.
    deliverIntoTurn(sessionId, 'and this');
    endTurn(sessionId, 'failed', { error: { type: 'provider.unknown', message: 'no such model' } });
    await waitUntil(() => getTexts().some((text) => text.includes('no such model')), 'the message\'s failure');
    await sleep(quietMs);
    assert.equal(getTexts().filter((text) => text.includes('no such model')).length, 1);
  });

  test('a refusal of the plugin is one failure with its words', async () => {
    createAdapter({ pluginRetry });
    await start();
    fake.plugin.compactRefusals.push({ type: 'compactionRefused', message: 'no model' });
    assert.deepEqual(await adapter.compactContext(key), { ok: false, error: t('compact.failed', { reason: 'no model' }) });
    assert.equal(getCompactCalls().length, 1);
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('a model the server refuses ahead of the call is told at once, and the topic is idle', async () => {
    createAdapter({ pluginRetry });
    // A topic of its own: the pick is kept for it.
    await start(otherKey);
    fake.setModels([{ providerID: 'openai', id: 'gpt-5.4', variants: ['low'] }, { providerID: 'local', id: 'gone' }], folder);
    assert.equal(await adapter.setModel(otherKey, 'local/gone'), null);
    const isModelCall = (request: { method: string; path: string }) => request.method === 'POST' && request.path.endsWith('/model');
    fake.requests.length = 0;
    hold(fake.failCalls(/^POST .*\/model$/, 400));
    const results: CompactionResult[] = [];
    void adapter.compactContext(otherKey).then((result) => results.push(result));
    await waitUntil(() => results.length === 1, 'the result');
    assert.equal(results[0].ok, false);
    assert.equal(fake.requests.filter(isModelCall).length, 1);
    assert.equal(getCompactCalls().length, 0);
    assert.equal(adapter.checkIsBusy(otherKey), false);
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

  test('`/doctor` is told whether the plugin works, in the folder the agent works in', async () => {
    createAdapter({ pluginRetry });
    await start();
    fake.plugin.isLoaded = false;
    assert.equal(await adapter.getPluginState(), 'notLoaded');
    fake.plugin.isLoaded = true;
    assert.equal(await adapter.getPluginState(), 'loaded');
  });

  test('`/doctor` starts no server to find out: one that is not running, one that runs and does not answer', async () => {
    const createWith = (isRunning: boolean) => createAdapter({
      createServer: (given) => ({
        ...createOpenCodeV2Server(given),
        checkIsRunning: () => isRunning,
        ensure: () => Promise.reject(new Error(isRunning ? 'silent' : 'nothing may start it')),
      }),
    });
    assert.equal(await createWith(false).getPluginState(), 'serverDown');
    assert.equal(await createWith(true).getPluginState(), 'serverSilent');
  });

  test('a server that runs and never answers holds up neither `/doctor` nor a screen that lists the accounts', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    createAdapter({
      createServer: (given) => ({ ...createOpenCodeV2Server(given), checkIsRunning: () => true, ensure: () => new Promise<never>(() => {}) }),
    });
    const pluginState = adapter.getPluginState();
    const catalog = assert.rejects(adapter.peekProviderCatalog(), /no answer within/);
    context.mock.timers.tick(openCodePeekLimitMs);
    assert.equal(await pluginState, 'serverSilent');
    await catalog;
  });

  test('`/doctor` with no folder to ask in says nothing of the plugin', async () => {
    createAdapter({ pluginRetry });
    assert.equal(await adapter.getPluginState(), 'unknown');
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

  const getInboxDeletes = () => fake.requests.filter((request) => request.method === 'DELETE' && request.path.includes('/inbox/')).map((request) => request.path.split('/').at(-1));

  /** `work` is stopped with «and this» still waiting, and a note too when `isWithNote`. */
  async function setAsideByEsc(isWithNote = false): Promise<{ sessionId: string; messageId: string; noteId: string | undefined }> {
    const sessionId = await startWorkWithWaiting();
    if (isWithNote) assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'a note'), true);
    const getId = (text: string) => fake.inbox.find((item) => item.text === text)?.id;
    const messageId = getId('and this') ?? '';
    const noteId = getId('a note');
    await interrupt(sessionId);
    endTurn(sessionId, 'interrupted');
    await waitUntil(() => !adapter.checkIsBusy(key), 'stopped');
    fake.requests.length = 0;
    return { sessionId, messageId, noteId };
  }

  test('what Esc has set aside is taken off the server ahead of the call, kept saved, and goes in with the next prompt', async () => {
    createAdapter({ pluginRetry });
    const { sessionId, messageId, noteId } = await setAsideByEsc(true);
    const followed = compact();
    const id = await waitForCompactCall();
    const calls = fake.requests.map((request) => `${request.method} ${request.path.split('/').slice(-2).join('/')}`);
    assert.ok(calls.indexOf(`DELETE inbox/${messageId}`) >= 0 && calls.indexOf(`DELETE inbox/${noteId}`) >= 0, 'both are taken off');
    assert.ok(Math.max(calls.indexOf(`DELETE inbox/${messageId}`), calls.indexOf(`DELETE inbox/${noteId}`)) < calls.indexOf('POST charness/compact'), 'before the compaction is asked for');
    assert.deepEqual(getSaved().map((record) => record.messageId), [messageId, noteId], 'a bot that dies now still has them');
    runCompaction(sessionId, id);
    completeCompaction(sessionId, id, 'summary');
    await waitUntil(() => followed.results.length === 1, 'the result');
    await sleep(quietMs);
    assert.deepEqual(getPosts(sessionId), [], 'nothing goes back by itself');
    assert.equal(adapter.checkIsInputKept(key, 'and this'), true);

    adapter.sendInput(key, 'go on');
    await waitUntil(() => getPosts(sessionId).length === 3, 'all three are posted');
    assert.deepEqual(getPosts(sessionId).map((post) => [post.id, post.resume]).slice(0, 2), [[messageId, false], [noteId, false]]);
    assert.notEqual(getPosts(sessionId)[2].resume, false, 'the new prompt starts the turn that reads them all');
    for (const text of ['and this', 'a note', 'go on']) await deliver(sessionId, text);
    step(sessionId, 'msg_a2', 'session.step.started');
    endTurn(sessionId);
    await waitUntil(() => getSaved().length === 0, 'done with');
  });

  test('a compaction taken up after a bot restart takes what is set aside off the server first', async () => {
    createAdapter({ pluginRetry });
    const { sessionId, messageId } = await setAsideByEsc();
    await adapter.stopSessionForResume(key);
    promptStore().saveCompaction(key, { sessionId, id: 'msg_waits', attempt: 0 });
    fake.inbox.push({ id: 'msg_waits', sessionID: sessionId, text: '', resume: true, type: 'compaction' });
    createAdapter({ pluginRetry });
    await adapter.resumeSession(key, folder, sessionId);
    assert.equal(await waitForCompactCall(), 'msg_waits');
    assert.deepEqual(getInboxDeletes(), [messageId]);
    assert.deepEqual(getSaved().map((record) => [record.messageId, record.isParked]), [[messageId, true]]);
  });

  test('taken off the server when the bot died: it stays with the bot, and the next prompt brings it once', async () => {
    createAdapter({ pluginRetry });
    const { sessionId, messageId } = await setAsideByEsc();
    await adapter.stopSessionForResume(key);
    fake.inbox.length = 0;
    createAdapter({ pluginRetry });
    await adapter.resumeSession(key, folder, sessionId);
    await sleep(quietMs);
    assert.deepEqual(getPosts(sessionId), []);
    assert.deepEqual(getSaved().map((record) => record.messageId), [messageId]);
    adapter.sendInput(key, 'go on');
    await waitUntil(() => getPosts(sessionId).length === 2, 'both are posted');
    await sleep(quietMs);
    assert.deepEqual(getPosts(sessionId).map((post) => post.id)[0], messageId);
    assert.equal(getPosts(sessionId).length, 2);
  });

  test('no compaction is asked for while what is set aside could not be taken off the server', async () => {
    createAdapter({ pluginRetry });
    const { messageId } = await setAsideByEsc();
    const recover = hold(fake.failCalls(/^DELETE .*\/inbox\//, 'unreachable'));
    compact();
    await waitUntil(() => getInboxDeletes().length > 1, 'tried again');
    assert.equal(getCompactCalls().length, 0);
    recover();
    await waitForCompactCall();
    assert.equal(fake.inbox.some((item) => item.id === messageId), false);
  });

  test('several set aside: a cut between their deletions leaves them in the order they were written', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await startWorkWithWaiting();
    adapter.sendInput(key, 'and that');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'and that'), 'the third message');
    await interrupt(sessionId);
    endTurn(sessionId, 'interrupted');
    await waitUntil(() => !adapter.checkIsBusy(key), 'stopped');
    fake.requests.length = 0;
    // The first deletion goes through, the second does not, nor any after it: the server died between them.
    hold(fake.failCalls(/^DELETE .*\/inbox\//, 'unreachable', { after: 1 }));
    compact();
    await waitUntil(() => getInboxDeletes().length > 1, 'the cut');
    adapter.sendInput(key, 'go on');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'go on'), 'the new prompt reaches the server');
    assert.deepEqual(fake.inbox.filter((item) => item.sessionID === sessionId && item.text !== '').map((item) => item.text), ['and this', 'and that', 'go on']);
  });

  test('a next prompt that is refused leaves no set-aside message waiting for ever', async () => {
    createAdapter({ pluginRetry });
    const { sessionId, messageId } = await setAsideByEsc();
    const followed = compact();
    const id = await waitForCompactCall();
    runCompaction(sessionId, id);
    completeCompaction(sessionId, id, 'summary');
    await waitUntil(() => followed.results.length === 1, 'the result');
    hold(fake.failCalls(/\/prompt$/, 422, { body: /refused words/ }));
    adapter.sendInput(key, 'refused words');
    await waitUntil(() => getPosts(sessionId).some((post) => post.id === messageId && post.resume !== false), 'the older one is started');
  });

  test('no note goes into the turn of a compaction: nothing would read it before a turn of its own', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    compact();
    const id = await waitForCompactCall();
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'a note'), false);
    runCompaction(sessionId, id);
    await sleep(waitStepMs * 5);
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'a note'), false);
    assert.deepEqual(getPosts(sessionId), []);
    completeCompaction(sessionId, id, 'summary');
  });

  test('Esc with a compaction and a message waiting: the compaction is started, the message is not', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await startWorkWithWaiting();
    const followed = compact();
    const id = await waitForCompactCall();
    await interrupt(sessionId);
    endTurn(sessionId, 'interrupted');
    assert.equal(await waitForCompactCall(2), id, 'asked for again, which starts it');
    assert.equal(fake.inbox.some((item) => item.text === 'and this'), false);
    runCompaction(sessionId, id);
    completeCompaction(sessionId, id, 'summary');
    await waitUntil(() => followed.results.length === 1 && !adapter.checkIsBusy(key), 'over, and the topic is idle');
    assert.equal(adapter.checkIsInputKept(key, 'and this'), true);
  });

  const abortCompaction = (sessionId: string, id: string) => {
    failCompaction(sessionId, id, 'Compaction cancelled', 'aborted');
    endTurn(sessionId, 'interrupted');
  };

  test('Esc on a running compaction stops it: one «stopped», and nothing is asked again', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    const followed = compact();
    const id = await waitForCompactCall();
    runCompaction(sessionId, id);
    await sleep(waitStepMs * 5);
    await interrupt(sessionId);
    abortCompaction(sessionId, id);
    await waitUntil(() => followed.results.length === 1, 'the result');
    assert.deepEqual(followed.results, [{ ok: false, error: t('compact.stopped') }]);
    await sleep(quietMs);
    assert.equal(getCompactCalls().length, 1);
  });

  test('a compaction its server aborted with nobody stopping it is asked again, and gets one reply', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    const followed = compact('keep the plan');
    const first = await waitForCompactCall();
    runCompaction(sessionId, first);
    abortCompaction(sessionId, first);
    const second = await waitForCompactCall(2);
    assert.notEqual(second, first);
    assert.equal(getCompactCalls()[1].input.instruction, 'keep the plan');
    runCompaction(sessionId, second);
    completeCompaction(sessionId, second, 'summary');
    await waitUntil(() => followed.results.length === 1, 'the result');
    assert.equal(followed.results[0].ok, true);
  });

  test('a compaction with no end is «not finished»', async () => {
    createAdapter({ pluginRetry, compactionDeadlineMs: 200 });
    const sessionId = await start();
    const followed = compact();
    runCompaction(sessionId, await waitForCompactCall());
    await waitUntil(() => followed.results.length === 1, 'the result');
    assert.deepEqual(followed.results, [{ ok: false, error: t('compact.notFinished', { minutes: openCodeV2CompactionDeadlineMs / 60_000 }) }]);
    assert.equal(promptStore().loadCompaction(key), null);
    endTurn(sessionId);
  });

  /** An earlier run of the bot asked for a compaction of the conversation and is gone; a new one comes back to it. */
  async function resumeWithCompaction(prepare: (sessionId: string, id: string) => void) {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    await adapter.stopSessionAndWait(key);
    const id = 'msg_saved_compaction';
    promptStore().saveCompaction(key, { sessionId, id, instruction: 'keep the plan', attempt: 0 });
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
    assert.deepEqual(getShownSummaries(), [['done', false, true]], 'the summary nobody saw is shown, whole and once');
  });

  test('after a bot restart shows the whole summary of a compaction that ends then', async () => {
    const { sessionId, id, results } = await resumeWithCompaction((session, compactionId) => {
      fake.activeSessionIds.add(session);
      setCompactionMessage(session, compactionId, 'running');
    });
    await sleep(quietMs);
    emit('session.compaction.delta', sessionId, { text: 'none.' });
    completeCompaction(sessionId, id, 'Open work: none.');
    await waitUntil(() => results.length === 1, 'the result');
    await sleep(quietMs);
    assert.equal(results[0].ok, true);
    assert.deepEqual(getShownSummaries(), [['Open work: none.', false, true]]);
    assert.equal(adapter.getOwnCompactionCount(key), 0);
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

  test('a server that stays down puts the compaction off: the one «unavailable» line, no «stopped», and one reply after the next resume', async () => {
    const { crash } = createCrashingAdapter({ pluginRetry });
    const recovered: CompactionResult[] = [];
    adapter.on('compactionRecovered', (_topic: unknown, outcome: Promise<CompactionResult>) => void outcome.then((result) => recovered.push(result)));
    const sessionId = await start();
    const followed = compact('keep the plan');
    const id = await waitForCompactCall();
    runCompaction(sessionId, id);
    await sleep(waitStepMs * 5);
    crash()();
    await waitUntil(() => followed.results.length === 1, 'the caller is let go');
    assert.deepEqual(followed.results.map((result) => !result.ok && result.isPostponed), [true]);
    assert.deepEqual(getTexts(), [t('agent.serverUnavailableNotice', { label: 'OpenCode' })]);
    assert.equal(promptStore().loadCompaction(key)?.id, id);

    // The server it ran on is gone: its message says «running» for good.
    fake.activeSessionIds.delete(sessionId);
    await adapter.resumeSession(key, folder, sessionId);
    const second = await waitForCompactCall(2);
    assert.notEqual(second, id);
    assert.equal(getCompactCalls()[1].input.instruction, 'keep the plan');
    runCompaction(sessionId, second);
    completeCompaction(sessionId, second, 'summary');
    await waitUntil(() => recovered.length === 1, 'the one reply');
    assert.equal(recovered[0].ok, true);
    assert.equal(followed.results.length, 1);
  });

  test('a topic that leaves for another conversation forgets the compaction of the one it left', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    await adapter.stopSessionAndWait(key);
    promptStore().saveCompaction(key, { sessionId, id: 'msg_left', attempt: 0 });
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
    emit('session.compaction.delta', sessionId, { text: 'Open work: ' });
    await sleep(quietMs);
    fake.dropStreams();
    setCompactionMessage(sessionId, id, 'completed', { summary: 'Open work: none.' });
    fake.activeSessionIds.delete(sessionId);
    store(sessionId);
    await waitUntil(() => followed.results.length === 1, 'the result');
    assert.equal(followed.results[0].ok, true);
    await sleep(quietMs);
    assert.deepEqual(getShownSummaries(), [['Open work: ', false, true], ['none.', true, true]], 'the rest of it goes on in the same message');
    assert.equal(new Set(getSummaryOutputs().map((output) => output.meta.compactionSummaryMessageId)).size, 1);
  });

  test('a compaction whose start alone was missed shows its whole summary, once', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await start();
    const followed = compact();
    const id = await waitForCompactCall();
    const [item] = fake.inbox.splice(0);
    assert.equal(item.id, id);
    fake.activeSessionIds.add(sessionId);
    setCompactionMessage(sessionId, id, 'running');
    completeCompaction(sessionId, id, 'Open work: none.');
    await waitUntil(() => followed.results.length === 1, 'the result');
    await sleep(quietMs);
    assert.deepEqual(getShownSummaries(), [['Open work: none.', false, true]]);
  });

  test('the server\'s own compaction whose start was missed shows its summary as its own', async () => {
    createAdapter({ pluginRetry });
    const sessionId = await startWork();
    emit('session.compaction.ended', sessionId, { reason: 'auto', text: 'A short story so far.' });
    await waitUntil(() => adapter.getOwnCompactionCount(key) === 1, 'counted');
    await sleep(quietMs);
    assert.deepEqual(getShownSummaries(), [['A short story so far.', false, false]]);
    endTurn(sessionId);
  });
});

describe('OpenCode 2: what the plugin is told and asked', () => {
  /** The effort that goes with it: openCodeV2Model.test.ts. */
  const getFlagCalls = () => fake.plugin.calls.filter((call) => call.method === 'setSessionFlags').map(({ input: { sessionID, selfReviewOff } }) => ({ sessionID, selfReviewOff }));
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
