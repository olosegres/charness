/**
 * @description A turn of the OpenCode 2 backend that goes wrong (`openCodeV2/openCodeV2Adapter.ts`): one with no answer, a
 * provider's retries, a used-up limit or a lost sign-in and what waits behind it, a failed turn, a server that dies.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { t } from '../i18n';
import { OpenCodeV2Client } from '../openCodeV2/client';
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
import { createOpenCodeV2Server, type OpenCodeV2ServerOptions } from '../openCodeV2/openCodeV2Server';
import {
  adapter,
  assistant,
  countInterruptCalls,
  countNotices,
  countPromptCalls,
  createAdapter,
  deliver,
  emit,
  endTurn,
  fake,
  folder,
  getPosts,
  getSaved,
  getTexts,
  idle,
  key,
  prompts,
  quietMs,
  quota,
  rateLimit,
  reconnectAndSettle,
  retry,
  retryAfterMs,
  seen,
  sleep,
  start,
  startWork,
  startWorkWithWaiting,
  step,
  store,
  textPart,
  useOpenCodeV2TurnKit,
  waitStepMs,
  waitUntil,
  watchFailures,
} from './openCodeE2e/openCodeV2TurnKit';

describe('a turn on OpenCode 2 that fails', () => {
  useOpenCodeV2TurnKit();

  // — Wedge, provider retry and limits —

  test('a turn that ends while the server is read after a drop leaves nothing saved', async (context) => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await waitUntil(() => fake.inbox.length === 1, 'the message');
    fake.dropStreams();
    // Delivered in the gap: only the server's history says so.
    const [item] = fake.inbox;
    fake.activeSessionIds.add(sessionId);
    emit('session.inbox.delivered', sessionId, { inboxID: item.id });
    store(sessionId, assistant('msg_a1', [textPart('half')], null));
    const { listPermissions } = OpenCodeV2Client.prototype;
    context.mock.method(OpenCodeV2Client.prototype, 'listPermissions', async function endMeanwhile(this: OpenCodeV2Client, ...args: Parameters<typeof listPermissions>) {
      // The server was seen running; now the end is heard, before the saved messages are decided.
      if (fake.activeSessionIds.has(sessionId)) {
        endTurn(sessionId);
        await waitUntil(() => !adapter['sessions'].values().next().value?.isExecutionRunning, 'the end is heard');
      }
      return listPermissions.apply(this, args);
    });
    await waitUntil(() => fake.countStreams() === 1, 'the stream is back');
    await waitUntil(() => !fake.activeSessionIds.has(sessionId), 'the turn ended meanwhile');
    await sleep(quietMs);
    assert.deepEqual(adapter['sessions'].values().next().value?.inputs.list(), []);
  });

  test('a turn that takes a prompt in and ends with no step of the model is reported as no response', async () => {
    createAdapter();
    const sessionId = await startWork();
    const failures = watchFailures();
    endTurn(sessionId);
    await waitUntil(() => failures.noResponses === 1, 'the report');
    adapter.sendInput(key, 'again');
    await deliver(sessionId, 'again');
    step(sessionId, 'msg_a1', 'session.step.started');
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(failures.noResponses, 1);
  });

  test('a turn that ends with no step while another message waits is not recovered: that message\'s turn reads both', async () => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    const failures = watchFailures();
    endTurn(sessionId);
    await waitUntil(() => countPromptCalls(sessionId) === 3, 'the waiting message starts its turn');
    await deliver(sessionId, 'and this');
    await sleep(quietMs);
    assert.equal(failures.noResponses, 0);
    // Its own turn, with no step either, is what is stuck.
    endTurn(sessionId);
    await waitUntil(() => failures.noResponses === 1, 'the report');
  });

  test('a fork of a stuck conversation takes along what the model had not read when it was copied, to wait for the next prompt', async (context) => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'the board changed'), true);
    const { forkSession } = OpenCodeV2Client.prototype;
    context.mock.method(OpenCodeV2Client.prototype, 'forkSession', async function forkThenRead(this: OpenCodeV2Client, id: string) {
      const fork = await forkSession.call(this, id);
      // Read in the old conversation only: the copy was made without it.
      await deliver(sessionId, 'and this');
      await waitUntil(() => adapter['sessions'].values().next().value?.inputs.listUndelivered().every((input) => input.text !== 'and this') === true, 'it is read');
      return fork;
    });
    const forking = adapter.forkSession(key);
    adapter.sendInput(key, 'sent meanwhile');
    const forkId = await forking;
    assert.ok(forkId);
    await waitUntil(() => fake.inbox.length === 2, 'they wait in the fork');
    assert.deepEqual(fake.inbox.map((item) => item.text), ['and this', 'sent meanwhile'], 'the note was for the turn that is gone');
    assert.ok(prompts().filter((request) => request.path === `/api/session/${forkId}/prompt`).every((request) => Reflect.get(Object(request.body), 'resume') === false), 'they start nothing');
    assert.deepEqual(getSaved().map((entry) => [entry.sessionId, entry.text]), [[forkId, 'and this'], [forkId, 'sent meanwhile']]);

    adapter.sendInput(key, 'work');
    for (const text of ['and this', 'sent meanwhile', 'work']) await deliver(forkId, text);
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'all are read');
    endTurn(forkId);
    await waitUntil(() => getSaved().length === 0, 'the records go with the turn');
    assert.deepEqual(fake.inbox, []);
  });

  test('a turn with no step that ended while the stream was down is reported too, one whose step was missed is not', async () => {
    createAdapter();
    const sessionId = await startWork();
    const failures = watchFailures();
    store(sessionId, idle('msg_end1', 'succeeded'));
    fake.activeSessionIds.delete(sessionId);
    await reconnectAndSettle(sessionId);
    assert.equal(failures.noResponses, 1);

    adapter.sendInput(key, 'again');
    await deliver(sessionId, 'again');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    store(sessionId, assistant('msg_unseen', [textPart('working')], null));
    await reconnectAndSettle(sessionId);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(failures.noResponses, 1);
  });

  test('a turn that read two prompts and ended with no step, all of it missed, is reported once', async () => {
    createAdapter();
    const sessionId = await start();
    const failures = watchFailures();
    /** The server reads what waits and the turn ends with no answer to the last of it: no event says so. */
    const missTurn = (endId: string, ...answersFirst: Array<Record<string, unknown>>) => {
      const [first, ...others] = fake.inbox.splice(0).map((item) => ({ id: item.id, type: 'user', text: item.text, time: { created: Date.now() } }));
      store(sessionId, first, ...answersFirst, ...others, idle(endId, 'succeeded'));
    };
    for (const text of ['work', 'and this']) adapter.sendInput(key, text);
    await waitUntil(() => fake.inbox.length === 2, 'both messages');
    missTurn('msg_end1');
    await reconnectAndSettle(sessionId);
    assert.equal(failures.noResponses, 1);
    assert.deepEqual(getSaved(), []);

    for (const text of ['more work', 'and that']) adapter.sendInput(key, text);
    await waitUntil(() => fake.inbox.length === 2, 'both messages');
    missTurn('msg_end2', assistant('msg_a1', [textPart('working')]));
    await reconnectAndSettle(sessionId);
    assert.equal(failures.noResponses, 2, 'the second one has no answer, as when its turn is heard to end');
  });

  test('of two missed turns only the last can report a missing answer: a newer turn read what the older left', async () => {
    createAdapter();
    const sessionId = await start();
    const failures = watchFailures();
    /** Each waiting message in a turn of its own; `answers`: whether that turn answered. */
    const missTurns = (label: string, answers: boolean[]) => {
      fake.inbox.splice(0).forEach((item, index) => store(
        sessionId,
        { id: item.id, type: 'user', text: item.text, time: { created: Date.now() } },
        ...(answers[index] ? [assistant(`msg_${label}_a${index}`, [textPart('done')])] : []),
        idle(`msg_${label}_end${index}`, 'succeeded'),
      ));
    };
    const missTwo = async (label: string, answers: boolean[]) => {
      for (const text of ['work', 'and this']) adapter.sendInput(key, `${label} ${text}`);
      await waitUntil(() => fake.inbox.length === 2, 'both messages');
      missTurns(label, answers);
      await reconnectAndSettle(sessionId);
      assert.deepEqual(getSaved(), []);
    };
    await missTwo('first', [false, true]);
    assert.equal(failures.noResponses, 0, 'the newest message has its answer: sent again, it would run twice');
    await missTwo('second', [false, false]);
    assert.equal(failures.noResponses, 1);
    await missTwo('third', [true, false]);
    assert.equal(failures.noResponses, 2);
  });

  test('a provider hiccup the server retries is told once, and the turn goes on', async () => {
    createAdapter();
    const sessionId = await startWork();
    const failures = watchFailures();
    const notice = t('apiRetry.openCodeRetryNotice', { minutes: 1, attempt: 1, detail: ': Rate limit reached' });
    step(sessionId, 'msg_retry', 'session.step.started');
    retry(sessionId, 2, rateLimit);
    step(sessionId, 'msg_retry', 'session.step.started');
    retry(sessionId, 3, rateLimit);
    await sleep(quietMs);
    assert.deepEqual(seen.outputs.map((output) => output.text), [notice]);
    assert.equal(countInterruptCalls(sessionId), 0);
    assert.deepEqual(failures.apiErrors, []);
    // A step that got through ends that hiccup: the next one is told again.
    step(sessionId, 'msg_retry', 'session.step.ended', { finish: 'tool-calls' });
    retry(sessionId, 2, rateLimit);
    await waitUntil(() => seen.outputs.length === 2, 'the next hiccup');
    assert.equal(seen.outputs[1].text, notice);
  });

  test('a used-up limit or a lost sign-in the server would retry stops the turn and is reported once', async () => {
    createAdapter();
    const sessionId = await startWork();
    const failures = watchFailures();
    const at = Date.now() + 3 * 24 * 60 * 60_000;
    retry(sessionId, 2, quota, at);
    retry(sessionId, 3, quota, at);
    await waitUntil(() => countInterruptCalls(sessionId) === 1, 'the turn is stopped');
    await sleep(quietMs);
    assert.equal(countInterruptCalls(sessionId), 1);
    assert.deepEqual(failures.apiErrors, [{ kind: 'usageLimit', resetAt: at }]);
    assert.deepEqual(seen.outputs, []);
    endTurn(sessionId, 'interrupted');

    adapter.sendInput(key, 'again');
    await deliver(sessionId, 'again');
    retry(sessionId, 2, { type: 'provider.auth', message: 'invalid x-api-key', status: 401 });
    await waitUntil(() => failures.apiErrors.length === 2, 'the sign-in');
    assert.deepEqual(failures.apiErrors[1], { kind: 'auth' });
  });

  for (const [how, hitLimit] of [
    ['a retry the server scheduled', async (sessionId: string) => {
      retry(sessionId, 2, quota);
      await waitUntil(() => countInterruptCalls(sessionId) === 1, 'the turn is stopped');
      endTurn(sessionId, 'interrupted');
    }],
    ['a failed turn', async (sessionId: string) => endTurn(sessionId, 'failed', { error: quota })],
    ['a failed turn the stream missed', async (sessionId: string) => {
      store(sessionId, { ...idle('msg_end1', 'failed'), error: quota });
      fake.activeSessionIds.delete(sessionId);
      await reconnectAndSettle(sessionId);
    }],
  ] as const) {
    test(`a message waiting at a used-up limit (${how}) starts nothing until the bot's next prompt, which takes it along`, async () => {
      createAdapter();
      const sessionId = await startWorkWithWaiting();
      const failures = watchFailures();
      const callsBefore = countPromptCalls(sessionId);
      await hitLimit(sessionId);
      await waitUntil(() => failures.apiErrors.length === 1 && !adapter.checkIsBusy(key), 'the limit is reported and the topic is idle');
      await sleep(quietMs);
      assert.equal(countPromptCalls(sessionId), callsBefore);
      assert.equal(adapter.checkHasUnconsumedInput(key), false);

      adapter.sendInput(key, 'continue');
      await deliver(sessionId, 'and this');
      await deliver(sessionId, 'continue');
      step(sessionId, 'msg_a2', 'session.step.started');
      endTurn(sessionId);
      await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
      assert.equal(countPromptCalls(sessionId), callsBefore + 1);
      assert.deepEqual(fake.inbox, []);
    });
  }

  test('a limit the server ends the turn with after its retry was stopped is not reported again', async () => {
    createAdapter();
    const sessionId = await startWork();
    const failures = watchFailures();
    retry(sessionId, 2, quota);
    await waitUntil(() => countInterruptCalls(sessionId) === 1, 'the turn is stopped');
    endTurn(sessionId, 'failed', { error: quota });
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(failures.apiErrors.length, 1);
    assert.deepEqual(seen.outputs, []);
  });

  test('a limit of the model the topic has left is no limit of its new one: what waits goes on there, else a retry does', async () => {
    const left = { providerID: 'openai', id: 'gpt-5.4' };
    fake.setModels([left, { providerID: 'google', id: 'gemini-2.5-pro' }]);
    createAdapter();
    const sessionId = await startWork();
    const failures = watchFailures();
    step(sessionId, 'msg_retry', 'session.step.started', { model: left });
    await waitUntil(() => adapter['sessions'].values().next().value?.stepModel === 'openai/gpt-5.4', 'the call on the first model');
    assert.equal(await adapter.setModel(key, 'google/gemini-2.5-pro'), null);
    adapter.sendInput(key, 'continue');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'continue'), 'the prompt');
    const callsBefore = countPromptCalls(sessionId);
    retry(sessionId, 2, quota);
    await waitUntil(() => countInterruptCalls(sessionId) === 1, 'the turn is stopped');
    endTurn(sessionId, 'interrupted');
    await waitUntil(() => countPromptCalls(sessionId) === callsBefore + 1, 'the waiting prompt starts');
    assert.deepEqual(failures.apiErrors, []);

    await deliver(sessionId, 'continue');
    step(sessionId, 'msg_retry2', 'session.step.started', { model: left });
    retry(sessionId, 2, quota);
    await waitUntil(() => failures.apiErrors.length === 1, 'the report');
    assert.deepEqual(failures.apiErrors, [{ kind: 'transient' }]);
  });

  for (const { title, refused, expected } of [
    { title: 'the model the topic is on is its limit, whatever the call before ran on', refused: 'gemini-2.5-pro', expected: 'usageLimit' },
    { title: 'the model the topic has left brings a retry on the new one', refused: 'gpt-5.4', expected: 'transient' },
  ] as const) {
    test(`a limit found in the history: that of ${title}`, async () => {
      const models = [{ providerID: 'openai', id: 'gpt-5.4' }, { providerID: 'google', id: 'gemini-2.5-pro' }];
      fake.setModels(models);
      createAdapter();
      const sessionId = await startWork();
      const failures = watchFailures();
      // The last call heard of ran on the other one of the two.
      step(sessionId, 'msg_heard', 'session.step.started', { model: models.find((model) => model.id !== refused) });
      await waitUntil(() => typeof adapter['sessions'].values().next().value?.stepModel === 'string', 'a call is heard');
      assert.equal(await adapter.setModel(key, 'google/gemini-2.5-pro'), null);
      store(sessionId, { ...assistant('msg_refused', [], null), model: models.find((model) => model.id === refused) }, { ...idle('msg_end1', 'failed'), error: quota });
      fake.activeSessionIds.delete(sessionId);
      await reconnectAndSettle(sessionId);
      assert.deepEqual(failures.apiErrors.map((error) => error.kind), [expected]);
    });
  }

  test('a hand-over to another agent carries what the model has not read, a note apart, and the server does not keep it', async () => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'the board changed'), true);
    assert.deepEqual(await adapter.getRecentTurns(key, folder, sessionId, 6), [{ role: 'user', text: 'work' }, { role: 'user', text: 'and this' }]);
    assert.deepEqual(await adapter.getRecentTurns(key, folder, sessionId, 1), [{ role: 'user', text: 'and this' }]);
    assert.equal(adapter.checkIsInputKept(key, 'and th'), true);
    assert.equal(adapter.checkIsInputKept(key, 'something else'), false);
    // Coming back to the same conversation keeps it.
    await adapter.resumeSession(key, folder, sessionId);
    assert.ok(fake.inbox.some((item) => item.text === 'and this'));
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(fake.inbox, []);
  });

  test('a failed turn says its error once and reports its class; a short Retry-After is not a window\'s reset', async () => {
    createAdapter();
    const sessionId = await startWork();
    const failures = watchFailures();
    step(sessionId, 'msg_a1', 'session.step.started');
    step(sessionId, 'msg_a1', 'session.step.failed', { error: { ...quota, retryAfterMs } });
    endTurn(sessionId, 'failed', { error: { ...quota, retryAfterMs } });
    await waitUntil(() => failures.apiErrors.length === 1, 'the report');
    assert.deepEqual(failures.apiErrors, [{ kind: 'usageLimit', resetAt: undefined }]);
    assert.deepEqual(seen.outputs.map((output) => output.text), [`OpenCode error: ${quota.message}`]);
  });

  test('a message during a provider retry stops the waiting turn first, and no note joins it', async () => {
    createAdapter();
    const sessionId = await startWork();
    retry(sessionId, 2, rateLimit);
    await waitUntil(() => seen.outputs.length === 1, 'the notice');
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'the board changed'), false);
    const before = fake.requests.length;
    adapter.sendInput(key, 'never mind, do this');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'never mind, do this'), 'the prompt');
    const changes = fake.requests.slice(before).filter((request) => request.method === 'POST').map((request) => request.path.split('/').at(-1));
    assert.deepEqual(changes, ['interrupt', 'prompt']);
    assert.equal(fake.inbox.at(-1)?.resume, true);
  });

  // — A server that dies —

  test('a turn no prompt of the bot started, cut with the server, is said lost once', async () => {
    createAdapter();
    const sessionId = await start();
    fake.activeSessionIds.add(sessionId);
    emit('session.execution.started', sessionId);
    step(sessionId, 'msg_a1', 'session.step.started');
    await waitUntil(() => adapter.checkIsBusy(key), 'the turn runs');
    store(sessionId, assistant('msg_a1', [textPart('half a re')], null));
    fake.activeSessionIds.delete(sessionId);
    await reconnectAndSettle(sessionId);
    await reconnectAndSettle(sessionId);
    assert.equal(countNotices(), 1);
    assert.equal(adapter.checkIsBusy(key), false);
  });

  /** An adapter whose server dies when `crash` is called; the start that follows lasts until the function it returns fails it. */
  function createCrashingAdapter(): { created: OpenCodeV2Adapter; crash: () => () => void } {
    let serverOptions: OpenCodeV2ServerOptions | undefined;
    let pendingStart: Promise<never> | null = null;
    const created = createAdapter({
      createServer: (options) => {
        serverOptions = options;
        const server = createOpenCodeV2Server(options);
        return { ...server, ensure: () => pendingStart ?? server.ensure() };
      },
    });
    const crash = () => {
      let failStart = () => {};
      pendingStart = new Promise((_resolve, reject) => {
        failStart = () => {
          reject(new Error('down'));
          pendingStart = null;
        };
      });
      serverOptions?.onCrash?.();
      return failStart;
    };
    return { created, crash };
  }

  test('a crashed server that cannot be started again ends the conversation with one line, and what was sent goes out on the next resume', async () => {
    const { crash } = createCrashingAdapter();
    let stoppedCount = 0;
    adapter.on('stopped', () => {
      stoppedCount += 1;
    });
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await waitUntil(() => getPosts(sessionId).length === 1, 'the post');
    const failStart = crash();
    adapter.sendInput(key, 'sent while it starts');
    await sleep(waitStepMs * 5);
    failStart();
    await waitUntil(() => stoppedCount === 1, 'the conversation ends');
    await sleep(waitStepMs * 5);
    assert.deepEqual(getTexts(), [t('agent.serverUnavailableNotice', { label: 'OpenCode' })]);
    assert.deepEqual(seen.errors, []);
    assert.equal(adapter.checkIsActive(key), false);
    assert.deepEqual(getSaved().map((entry) => entry.text), ['work', 'sent while it starts']);
    assert.equal(getPosts(sessionId).length, 1);

    await adapter.resumeSession(key, folder, sessionId);
    await sleep(quietMs);
    assert.deepEqual(fake.inbox.map((item) => item.text), ['work', 'sent while it starts']);
  });
});
