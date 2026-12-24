/**
 * @description What the topic sent into an OpenCode 2 conversation reaches the agent once, whatever comes between
 * (`openCodeV2/openCodeV2Adapter.ts`, `promptStore.ts`, `sessionInputs.ts`): Esc, a bot restart, a dropped stream, a call that
 * fails, a stop the conversation goes on after — and it is gone after one that ends it. What was missed meanwhile is posted once.
 * The decision table alone: `openCodeV2PromptTracking.test.ts`; on the real binary: `openCodeV2Harness/openCodeV2TurnLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { OpenCodePromptRecord } from '../openCodeV2/promptTracking';
import type { SessionKey } from '../sessionKey';
import type { FakeCallFailure } from './openCodeE2e/fakeOpenCodeV2Server';
import {
  adapter,
  assistant,
  botToolServerName,
  countInterruptCalls,
  countNotices,
  countPromptCalls,
  countReminders,
  countSubagents,
  createAdapter,
  deliver,
  dropNoticeMs,
  emit,
  endTurn,
  fake,
  folder,
  getPosts,
  getSaved,
  getTexts,
  hold,
  idle,
  interrupt,
  key,
  lostConfirmDelayMs,
  otherKey,
  password,
  promptStore,
  quietMs,
  quota,
  reconnect,
  reconnectAndSettle,
  resyncRetryDelayMs,
  runSubagent,
  say,
  seen,
  sleep,
  start,
  startWork,
  startWorkWithWaiting,
  step,
  store,
  takeWatchedMessageIn,
  textPart,
  useOpenCodeV2TurnKit,
  waitStepMs,
  waitUntil,
} from './openCodeE2e/openCodeV2TurnKit';

describe('what was sent into OpenCode 2 is not lost', () => {
  useOpenCodeV2TurnKit();

  // — The saved prompts (`promptTracking.ts`) —

  const userMessage = (id: string, text: string) => ({ id, type: 'user', text, time: { created: Date.now() } });

  const record = (sessionId: string, fields: Partial<OpenCodePromptRecord> = {}): OpenCodePromptRecord => ({
    sessionId,
    messageId: 'msg_saved',
    text: 'saved work',
    isParked: false,
    isNote: false,
    isFromPerson: true,
    ...fields,
  });

  /** A conversation an earlier run of the bot left with `records` saved, come back to by a new one. */
  async function resumeWith(records: (sessionId: string) => OpenCodePromptRecord[], prepare: (sessionId: string) => void | Promise<void> = () => {}): Promise<string> {
    createAdapter();
    const sessionId = await start();
    await adapter.stopSessionAndWait(key);
    await prepare(sessionId);
    // This adapter is done with: a session left in it would keep its stream open.
    await adapter.stopSessionAndWait(otherKey);
    promptStore().save(key, { records: records(sessionId), runningChildren: [] });
    createAdapter();
    await adapter.resumeSession(key, folder, sessionId);
    return sessionId;
  }

  test('a prompt is saved before it is posted and dropped when its turn ends', async () => {
    createAdapter();
    const sessionId = await start();
    const releasePrompts = hold(fake.holdPrompts());
    adapter.sendInput(key, 'work');
    await waitUntil(() => getPosts(sessionId).length === 1, 'the post');
    assert.deepEqual(getSaved().map((entry) => [entry.sessionId, entry.messageId, entry.text]), [[sessionId, getPosts(sessionId)[0].id, 'work']]);
    releasePrompts();
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    assert.equal(getSaved().length, 1, 'kept while its turn runs');
    endTurn(sessionId);
    await waitUntil(() => getSaved().length === 0, 'dropped with the turn');
  });

  /** The first message of a conversation, held up in the calls ahead of its post while the person stops it. */
  async function stopAheadOfPost(sessionId: string, stop: () => void): Promise<void> {
    const environmentRoute = /^PUT .*\/environment$/;
    const release = hold(fake.holdCalls(environmentRoute));
    adapter.sendInput(key, 'work');
    await waitUntil(() => fake.requests.some((request) => environmentRoute.test(`${request.method} ${request.path}`)), 'the call ahead of the post');
    stop();
    assert.deepEqual(getPosts(sessionId), []);
    release();
  }

  test('a prompt stopped by `/esc` before it was posted starts no turn, and the next message takes it along', async () => {
    createAdapter();
    const sessionId = await start();
    await stopAheadOfPost(sessionId, () => adapter.sendEscape(key));
    await waitUntil(() => getPosts(sessionId).length === 1, 'it waits in the inbox');
    await waitUntil(() => !adapter.checkIsBusy(key), 'the topic is idle');
    assert.deepEqual(getPosts(sessionId).map((post) => post.resume), [false], 'nothing starts it');
    adapter.sendInput(key, 'next');
    await waitUntil(() => getPosts(sessionId).length === 2, 'the next message');
    assert.notEqual(getPosts(sessionId)[1].resume, false);
    assert.deepEqual(fake.inbox.map((item) => item.text), ['work', 'next']);
  });

  test('a prompt whose conversation ends before it was posted is never posted', async () => {
    createAdapter();
    const sessionId = await start();
    let stopped = Promise.resolve();
    await stopAheadOfPost(sessionId, () => { stopped = adapter.stopSessionAndWait(key); });
    await stopped;
    assert.deepEqual(getPosts(sessionId), []);
    assert.deepEqual(getSaved(), []);
  });

  test('a prompt waiting when `/esc` comes is kept parked: nothing starts it, also after a bot restart, until the next message', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    adapter.sendInput(key, 'and this');
    await waitUntil(() => fake.inbox.length === 1, 'the second prompt waits');
    await interrupt(sessionId);
    endTurn(sessionId, 'interrupted');
    await waitUntil(() => !adapter.checkIsBusy(key), 'the topic is idle');
    const parked = getSaved();
    assert.deepEqual(parked.map((entry) => [entry.text, entry.isParked]), [['and this', true]]);
    await sleep(waitStepMs * 5);
    assert.equal(getPosts(sessionId).length, 2, 'nothing posted it again');

    // The bot restarts: the same record, a server that still holds the prompt.
    fake.dropStreams();
    await waitUntil(() => fake.countStreams() === 1, 'the stream is back');
    await sleep(waitStepMs * 10);
    assert.equal(getPosts(sessionId).length, 2);
    assert.equal(adapter.checkHasUnconsumedInput(key), false);
    assert.equal(adapter.checkIsBusy(key), false);

    adapter.sendInput(key, 'now both');
    assert.deepEqual(getSaved().map((entry) => [entry.text, entry.isParked]), [['and this', false], ['now both', false]]);
  });

  test('after a bot restart a parked prompt the server does not have stays with the bot, and goes in ahead of the next one', async () => {
    const sessionId = await resumeWith((id) => [record(id, { messageId: 'msg_parked', isParked: true })]);
    await sleep(quietMs);
    assert.deepEqual(getPosts(sessionId), []);
    assert.equal(adapter.checkIsBusy(key), false);
    assert.equal(adapter.checkHasUnconsumedInput(key), false);
    adapter.sendInput(key, 'now both');
    await waitUntil(() => getPosts(sessionId).length === 2, 'both are posted');
    assert.deepEqual(getPosts(sessionId)[0], { id: 'msg_parked', resume: false });
    assert.equal(getPosts(sessionId)[1].resume, undefined);
  });

  test('a saved prompt the server does not have is posted again under its id', async () => {
    const sessionId = await resumeWith((id) => [record(id, { messageId: 'msg_nowhere' })]);
    await waitUntil(() => fake.inbox.length === 1, 'the prompt is back');
    assert.deepEqual(getPosts(sessionId), [{ id: 'msg_nowhere', resume: undefined }]);
    assert.equal(adapter.checkIsBusy(key), true);
  });

  test('a saved id that belongs to another conversation is replaced, once', async () => {
    const sessionId = await resumeWith((id) => [record(id, { messageId: 'msg_taken' })], async () => {
      const other = await start(otherKey);
      adapter.sendInput(otherKey, 'taken');
      await deliver(other, 'taken');
      // The other conversation holds the id the record was saved with.
      const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
      const body = JSON.stringify({ id: 'msg_taken', text: 'someone else\'s' });
      await fetch(`${fake.url}/api/session/${other}/prompt`, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body });
    });
    await waitUntil(() => getPosts(sessionId).length === 2, 'the second try');
    const [first, second] = getPosts(sessionId);
    assert.equal(first.id, 'msg_taken');
    assert.notEqual(second.id, 'msg_taken');
    await waitUntil(() => getSaved()[0]?.messageId === second.id, 'the record follows');
    assert.deepEqual(seen.errors, []);
  });

  test('a turn the server died in is said lost once, and its prompt is not run again', async () => {
    const sessionId = await resumeWith((id) => [record(id, { messageId: 'msg_lost1' }), record(id, { messageId: 'msg_lost2', text: 'more' })], (id) => {
      fake.messages.set(id, [userMessage('msg_lost1', 'saved work'), userMessage('msg_lost2', 'more')]);
    });
    await waitUntil(() => countNotices() === 1, 'the notice');
    await sleep(lostConfirmDelayMs * 3);
    assert.equal(countNotices(), 1);
    assert.deepEqual(getPosts(sessionId), []);
    assert.deepEqual(getSaved(), []);
  });

  test('a prompt whose turn ended while the bot was away is dropped, a failed one with its error', async () => {
    const sessionId = await resumeWith((id) => [record(id, { messageId: 'msg_failed' })], (id) => {
      fake.messages.set(id, [userMessage('msg_failed', 'saved work'), idle('msg_end', 'failed', { type: 'provider.error', message: 'the model said no' })]);
    });
    await waitUntil(() => getSaved().length === 0, 'the record goes');
    assert.equal(seen.outputs.filter((output) => output.text.includes('the model said no')).length, 1);
    assert.equal(countNotices(), 0);
    assert.deepEqual(getPosts(sessionId), []);
  });

  test('a turn that ended while the stream was down ends its prompt, with nothing said', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    fake.messages.get(sessionId)?.push(idle('msg_end', 'succeeded'));
    fake.activeSessionIds.delete(sessionId);
    fake.dropStreams();
    await waitUntil(() => getSaved().length === 0, 'the record goes');
    assert.equal(adapter.checkIsBusy(key), false);
    assert.equal(countNotices(), 0);
  });

  test('a turn still running after a reconnect keeps its prompt', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    fake.dropStreams();
    await waitUntil(() => fake.countStreams() === 1, 'the stream is back');
    await sleep(waitStepMs * 10);
    assert.equal(getSaved().length, 1);
    assert.equal(adapter.checkIsBusy(key), true);
    assert.equal(countNotices(), 0);
    assert.equal(getPosts(sessionId).length, 1);
  });

  test('a prompt that waits in the inbox after its turn ended is started', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    adapter.sendInput(key, 'and this');
    await waitUntil(() => fake.inbox.length === 1, 'the second prompt waits');
    endTurn(sessionId);
    await waitUntil(() => getPosts(sessionId).length === 3, 'posted again');
    assert.equal(getPosts(sessionId)[2].id, getPosts(sessionId)[1].id);
    assert.equal(fake.inbox.length, 1);
  });

  test('a prompt sent while the stream is down goes out after the reconnect\'s read', async () => {
    createAdapter();
    const sessionId = await start();
    fake.dropStreams();
    await sleep(dropNoticeMs);
    const before = fake.requests.length;
    adapter.sendInput(key, 'during');
    // The reconnect's own read may post it once more, under the same id: the fake starts no turn for it.
    await waitUntil(() => getPosts(sessionId).length > 0, 'the post');
    const paths = fake.requests.slice(before).map((request) => `${request.method} ${request.path.split('/').at(-1)}`);
    assert.ok(paths.indexOf('GET inbox') >= 0 && paths.indexOf('GET inbox') < paths.indexOf('POST prompt'), paths.join(', '));
  });

  // — Output missed while the stream was down —

  /** One whole turn the topic saw: its step, its words, and the same words in the history. */
  async function runSeenTurn(sessionId: string): Promise<void> {
    adapter.sendInput(key, 'before');
    await deliver(sessionId, 'before');
    step(sessionId, 'msg_seen', 'session.step.started');
    say(sessionId, 'msg_seen', 'old words');
    step(sessionId, 'msg_seen', 'session.text.ended', { ordinal: 0, text: 'old words' });
    store(sessionId, assistant('msg_seen', [textPart('old words')]));
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
  }

  test('a turn that ran whole while the stream was down is posted once, text by text', async () => {
    createAdapter();
    const sessionId = await start();
    await runSeenTurn(sessionId);
    store(sessionId, assistant('msg_missed1', [textPart('the report came'), { type: 'tool', id: 'call_1', name: 'read', state: { status: 'completed' } }], 'tool-calls'), assistant('msg_missed2', [textPart('all done')]), idle('msg_end', 'succeeded'));
    await reconnectAndSettle(sessionId);
    assert.deepEqual(getTexts(), ['old words', 'the report came', 'all done']);
    assert.equal(seen.outputs.at(-1)?.meta.isFinal, true);
    await reconnectAndSettle(sessionId);
    assert.equal(getTexts().length, 3, 'a second read posts nothing');
  });

  test('a text cut by the gap gets its rest, and one the turn still writes waits for its end', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    step(sessionId, 'msg_a1', 'session.step.started');
    say(sessionId, 'msg_a1', 'the first ');
    await waitUntil(() => seen.outputs.length === 1, 'the first words');
    store(sessionId, assistant('msg_a1', [textPart('the first half and the rest')], 'tool-calls'), assistant('msg_a2', [textPart('between'), { type: 'tool', id: 'call_2', name: 'read', state: { status: 'running' } }], null), assistant('msg_a3', [textPart('still wri')], null));
    await reconnectAndSettle(sessionId);
    assert.deepEqual(getTexts(), ['the first ', 'half and the rest', 'between']);
    assert.equal(seen.outputs[1].meta.isContinuation, true);
    // Events of what the history already gave.
    step(sessionId, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'the first half and the rest' });
    step(sessionId, 'msg_a2', 'session.text.ended', { ordinal: 0, text: 'between' });
    step(sessionId, 'msg_a3', 'session.text.ended', { ordinal: 0, text: 'still writing' });
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(getTexts(), ['the first ', 'half and the rest', 'between', 'still writing']);
  });

  test('a send the watched message got while the stream was down brings no reminder', async () => {
    createAdapter();
    const sessionId = await start();
    await takeWatchedMessageIn(sessionId);
    const watched = fake.inbox.splice(0, 1)[0];
    store(sessionId, userMessage(watched.id, watched.text), assistant('msg_answer', [{ type: 'tool', id: 'call_gap', name: `${botToolServerName}_send_messages_to_user`, state: { status: 'completed' } }], 'tool-calls'));
    await reconnectAndSettle(sessionId);
    assert.equal(await countReminders(sessionId), 0);
  });

  test('coming back to a conversation posts none of its history, also after the next dropped stream', async () => {
    const sessionId = await resumeWith(() => [], (id) => {
      store(id, userMessage('msg_old_question', 'q'), assistant('msg_old_answer', [textPart('an old answer')]), idle('msg_old_end', 'succeeded'));
    });
    await sleep(quietMs);
    assert.deepEqual(getTexts(), []);
    store(sessionId, assistant('msg_new_answer', [textPart('a new answer')]), idle('msg_new_end', 'succeeded'));
    await reconnectAndSettle(sessionId);
    assert.deepEqual(getTexts(), ['a new answer']);
  });

  // — A call that fails —

  const promptRoute = /^POST .*\/prompt$/;
  const permissionRoute = /^GET .*\/permission$/;
  const messageRoute = /^GET .*\/message\/[^/]+$/;
  const inboxRoute = /^GET .*\/inbox$/;
  const failCalls = (route: RegExp, failure: FakeCallFailure, options?: { body?: RegExp }) => hold(fake.failCalls(route, failure, options));

  /** Long enough for the first few tries again. */
  const fewRetriesMs = resyncRetryDelayMs * 8;

  for (const { title, failure } of [{ title: 'is lost on the way', failure: 'noAnswer' }, { title: 'is an error of the server', failure: 500 }] as const) {
    test(`a prompt whose answer ${title} is kept, and settled later without the topic hearing of it`, async () => {
      createAdapter();
      const sessionId = await start();
      const endFailure = failCalls(promptRoute, failure);
      adapter.sendInput(key, 'work');
      await waitUntil(() => getPosts(sessionId).length > 0, 'the post');
      await sleep(fewRetriesMs);
      assert.deepEqual(getSaved().map((entry) => entry.text), ['work']);
      assert.equal(adapter.checkHasUnconsumedInput(key), true);
      endFailure();
      await deliver(sessionId, 'work');
      await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
      endTurn(sessionId);
      await waitUntil(() => getSaved().length === 0, 'the record goes with its turn');
      await sleep(fewRetriesMs);
      assert.equal(new Set(getPosts(sessionId).map((post) => post.id)).size, 1, 'always under its one id');
      assert.deepEqual(fake.inbox, [], 'it ran once');
      assert.deepEqual(seen.errors, []);
    });
  }

  const promptDelayNoticeMs = 150;

  test('a prompt that does not go through for long is told once, also one sent later, and each still goes out', async () => {
    createAdapter({ promptDelayNoticeMs });
    const sessionId = await start();
    const endFailure = failCalls(promptRoute, 500);
    adapter.sendInput(key, 'work');
    await waitUntil(() => seen.errors.length === 1, 'the topic is told');
    // Many tries on: what comes now waits as long, and nothing else says so.
    await sleep(promptDelayNoticeMs * 3);
    assert.equal(seen.errors.length, 1);
    adapter.sendInput(key, 'and this');
    await waitUntil(() => seen.errors.length === 2, 'the topic is told of the later one');
    endFailure();
    await waitUntil(() => fake.inbox.length === 2, 'both go out');
    assert.deepEqual(fake.inbox.map((item) => item.text), ['work', 'and this']);
    await deliver(sessionId, 'work');
    await sleep(promptDelayNoticeMs * 2);
    assert.equal(seen.errors.length, 2);
  });

  test('a message the server has is not said to be held up, however long the turn it waits behind', async () => {
    createAdapter({ promptDelayNoticeMs });
    const sessionId = await startWork();
    adapter.sendInput(key, 'next');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'next'), 'the server has it');
    failCalls(permissionRoute, 500);
    await reconnect(sessionId);
    await sleep(promptDelayNoticeMs * 3);
    assert.deepEqual(seen.errors, []);
  });

  test('a message the server has and does not start is said to be held up', async () => {
    createAdapter({ promptDelayNoticeMs });
    const sessionId = await startWork();
    adapter.sendInput(key, 'next');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'next'), 'the server has it');
    failCalls(inboxRoute, 500);
    endTurn(sessionId);
    await waitUntil(() => seen.errors.length === 1, 'the topic is told');
    await sleep(promptDelayNoticeMs * 2);
    assert.equal(seen.errors.length, 1);
  });

  test('a saved prompt the server refuses is dropped and told, and those after it go out', async () => {
    const sessionId = await resumeWith((id) => [record(id, { messageId: 'msg_bad', text: 'bad' }), record(id, { messageId: 'msg_good', text: 'good' })], () => {
      failCalls(promptRoute, 400, { body: /"bad"/ });
    });
    await waitUntil(() => fake.inbox.length === 1, 'the one after it');
    assert.equal(fake.inbox[0].text, 'good');
    assert.equal(seen.errors.length, 1);
    assert.deepEqual(getSaved().map((entry) => entry.messageId), ['msg_good']);
    await sleep(fewRetriesMs);
    assert.equal(getPosts(sessionId).filter((post) => post.id === 'msg_bad').length, 1, 'not tried again');
  });

  test('a failure heard while the checks after a reconnect still fail is not told again from the history; an earlier one is', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    adapter.sendInput(key, 'next');
    await waitUntil(() => fake.inbox.length === 2, 'the messages');
    const [first, second] = getSaved();
    const endFailure = failCalls(permissionRoute, 500);
    await reconnect(sessionId);
    // In the gap: the first turn failed, and the next message was taken into another.
    fake.activeSessionIds.add(sessionId);
    fake.inbox.length = 0;
    store(sessionId, userMessage(first.messageId, 'work'), idle('msg_end1', 'failed', { type: 'provider.error', message: 'the first failure' }), userMessage(second.messageId, 'next'));
    const heard = { type: 'provider.error', message: 'the second failure' };
    endTurn(sessionId, 'failed', { error: heard });
    store(sessionId, idle('msg_end2', 'failed', heard));
    const countLines = (words: string) => getTexts().filter((text) => text.includes(words)).length;
    await waitUntil(() => countLines('the second failure') === 1, 'the failure is told as it is heard');
    endFailure();
    await waitUntil(() => getSaved().length === 0, 'the check goes through');
    await sleep(quietMs);
    assert.equal(countLines('the second failure'), 1);
    assert.equal(countLines('the first failure'), 1);
  });

  test('a check that fails after a server died is made again: what was lost is told once, and the next prompt waits for it', async () => {
    createAdapter();
    const sessionId = await startWork();
    runSubagent(sessionId, 'ses_cut1');
    await waitUntil(() => countSubagents() === 1, 'the sub-agent');
    let startedCount = 0;
    adapter.on('started', () => {
      startedCount += 1;
    });
    // Another server: nothing runs, and neither turn was ended.
    fake.activeSessionIds.clear();
    store(sessionId, assistant('msg_cut', [textPart('half')], null));
    fake.messages.set('ses_cut1', [assistant('msg_child_cut', [], null)]);
    const endFailure = failCalls(permissionRoute, 500);
    await reconnect(sessionId);
    adapter.sendInput(key, 'next');
    await sleep(fewRetriesMs);
    assert.equal(getPosts(sessionId).length, 1, 'the next prompt waits for the check');
    endFailure();
    await waitUntil(() => fake.inbox.length === 1, 'the next prompt goes out');
    assert.equal(fake.inbox[0].text, 'next');
    assert.equal(countNotices(), 1);
    await waitUntil(() => startedCount === 1, 'the loss is announced');
    assert.equal(adapter.takeLostWork(key)?.backgroundTasks.length, 1);
    assert.deepEqual(getSaved().map((entry) => entry.text), ['next']);
    assert.deepEqual(seen.errors, []);
  });

  test('a turn of the agent\'s own cut with the server is said lost once, also when the check fails after it was seen', async () => {
    createAdapter();
    const sessionId = await start();
    fake.activeSessionIds.add(sessionId);
    emit('session.execution.started', sessionId);
    await waitUntil(() => adapter.checkIsBusy(key), 'the turn runs');
    store(sessionId, assistant('msg_cut_own', [textPart('half')], null));
    fake.activeSessionIds.delete(sessionId);
    const endFailure = failCalls(permissionRoute, 500);
    await reconnect(sessionId);
    endFailure();
    await waitUntil(() => countNotices() === 1, 'the line');
    await sleep(fewRetriesMs);
    assert.equal(countNotices(), 1);
  });

  test('a prompt whose place in the history could not be read is looked at again, with no other drop of the stream', async () => {
    createAdapter();
    const sessionId = await startWork();
    store(sessionId, idle('msg_end', 'succeeded'));
    fake.activeSessionIds.delete(sessionId);
    const endFailure = failCalls(messageRoute, 500);
    await reconnect(sessionId);
    await sleep(fewRetriesMs);
    assert.equal(getSaved().length, 1, 'not decided yet');
    endFailure();
    await waitUntil(() => getSaved().length === 0, 'decided');
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('a saved prompt that cannot be posted yet leaves those after it decided', async () => {
    let endFailure = () => {};
    const sessionId = await resumeWith((id) => [record(id, { messageId: 'msg_stuck' }), record(id, { messageId: 'msg_failed', text: 'more' })], (id) => {
      store(id, userMessage('msg_failed', 'more'), idle('msg_end', 'failed', { type: 'provider.error', message: 'the model said no' }));
      endFailure = failCalls(promptRoute, 500);
    });
    await sleep(fewRetriesMs);
    assert.deepEqual(getSaved().map((entry) => entry.messageId), ['msg_stuck']);
    assert.equal(seen.outputs.filter((output) => output.text.includes('the model said no')).length, 1);
    endFailure();
    await waitUntil(() => fake.inbox.length === 1, 'the prompt goes out');
    assert.equal(getPosts(sessionId).at(-1)?.id, 'msg_stuck');
  });

  test('a prompt left waiting by a turn\'s end is started though the first look at the inbox failed', async () => {
    createAdapter();
    const sessionId = await startWork();
    adapter.sendInput(key, 'and this');
    await waitUntil(() => fake.inbox.length === 1, 'the second prompt waits');
    const endFailure = failCalls(inboxRoute, 500);
    endTurn(sessionId);
    await sleep(fewRetriesMs);
    assert.equal(getPosts(sessionId).length, 2);
    endFailure();
    await waitUntil(() => getPosts(sessionId).length === 3, 'posted again');
    assert.equal(getPosts(sessionId)[2].id, getPosts(sessionId)[1].id);
  });

  test('a note whose answer is lost is kept and still only waits; one the server refuses is handed back', async () => {
    createAdapter();
    const sessionId = await startWork();
    const endRefusal = failCalls(promptRoute, 400);
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'refused note'), false);
    endRefusal();
    assert.deepEqual(getSaved().map((entry) => entry.text), ['work']);
    const endFailure = failCalls(promptRoute, 500);
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'kept note'), true);
    endFailure();
    await waitUntil(() => fake.inbox.length === 1, 'the note is posted');
    assert.deepEqual([fake.inbox[0].text, fake.inbox[0].resume], ['kept note', false]);
    assert.equal(getPosts(sessionId).length, 4);
    assert.deepEqual(seen.errors, []);
  });

  // — A stop that keeps the conversation, and one that ends it —

  const interruptRoute = /^POST .*\/interrupt$/;
  const inboxDeleteRoute = /^DELETE .*\/inbox\/[^/]+$/;
  const listInboxTexts = () => fake.inbox.map((item) => item.text);

  /** What `/sleep` does to a conversation. */
  async function stopForResume(topic: SessionKey = key): Promise<void> {
    await adapter.stopSessionForResume(topic);
    assert.equal(adapter.checkIsActive(topic), false);
    // The stopped turn ended on the server.
    fake.activeSessionIds.clear();
  }

  test('a stop the conversation goes on after keeps a waiting message: the next prompt after the resume takes it along, each once and in order', async () => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    await stopForResume();
    assert.equal(countInterruptCalls(sessionId), 1, 'the running turn is stopped');
    assert.deepEqual(listInboxTexts(), ['and this'], 'the server keeps what waits');
    assert.deepEqual(getSaved().map((entry) => [entry.text, entry.isParked]), [['and this', true]], 'and the bot; what the stopped turn had read is done with');
    const callsBefore = countPromptCalls(sessionId);

    await adapter.resumeSession(key, folder, sessionId);
    await sleep(quietMs);
    assert.equal(countPromptCalls(sessionId), callsBefore, 'the resume starts nothing');
    assert.equal(adapter.checkIsBusy(key), false);

    adapter.sendInput(key, 'wake up');
    await waitUntil(() => fake.inbox.length === 2, 'the next prompt');
    assert.deepEqual(listInboxTexts(), ['and this', 'wake up']);
    await deliver(sessionId, 'and this');
    await deliver(sessionId, 'wake up');
    step(sessionId, 'msg_a2', 'session.step.started');
    endTurn(sessionId);
    await waitUntil(() => getSaved().length === 0, 'both are done with');
    assert.equal(countPromptCalls(sessionId), callsBefore + 1);
    assert.deepEqual(fake.inbox, []);
    assert.deepEqual(seen.errors, []);
  });

  test('a stop that ends the conversation takes a waiting message off the server though its interrupt fails', async () => {
    createAdapter();
    await startWorkWithWaiting();
    failCalls(interruptRoute, 500);
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(fake.inbox, []);
    assert.deepEqual(getSaved(), []);
  });

  test('one waiting message the server does not take back leaves the others to be taken back', async () => {
    createAdapter();
    await startWorkWithWaiting();
    adapter.sendInput(key, 'and that');
    await waitUntil(() => fake.inbox.length === 2, 'the third message');
    failCalls(new RegExp(`^DELETE .*/inbox/${fake.inbox[0].id}$`), 500);
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(listInboxTexts(), ['and this']);
  });

  test('a waiting message that could not be taken off a silent server is, ahead of the next prompt there, also after a bot restart', async () => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    const endSilence = failCalls(inboxDeleteRoute, 'unreachable');
    await adapter.stopSessionAndWait(key);
    fake.activeSessionIds.clear();
    assert.deepEqual(listInboxTexts(), ['and this'], 'the server still holds it');

    createAdapter();
    await adapter.resumeSession(otherKey, folder, sessionId);
    const callsBefore = countPromptCalls(sessionId);
    adapter.sendInput(otherKey, 'wake up');
    await sleep(fewRetriesMs);
    assert.equal(countPromptCalls(sessionId), callsBefore, 'nothing starts a turn that would read it');
    endSilence();
    await waitUntil(() => listInboxTexts().includes('wake up'), 'the prompt goes out');
    assert.deepEqual(listInboxTexts(), ['wake up']);
    assert.deepEqual(promptStore().loadLeftBehind(sessionId), []);
  });

  for (const [silentCall, silentRoute] of [['the stop of its turn', interruptRoute], ['its deletion', inboxDeleteRoute]] as const) {
    test(`a waiting message is noted as given up before a silent server leaves ${silentCall} unanswered: a bot restart there runs it no more`, async () => {
      createAdapter();
      const sessionId = await startWorkWithWaiting();
      const waitingId = fake.inbox[0].id;
      const release = hold(fake.holdCalls(silentRoute));
      const calls = () => fake.requests.filter((request) => silentRoute.test(`${request.method} ${request.path}`)).length;
      const callsBefore = calls();
      const stopped = adapter.stopSessionAndWait(key);
      await waitUntil(() => calls() > callsBefore, 'the call the server leaves unanswered');
      assert.deepEqual(getSaved(), []);
      assert.ok(promptStore().loadLeftBehind(sessionId).includes(waitingId));
      release();
      await stopped;
      assert.deepEqual(fake.inbox, []);
      assert.deepEqual(promptStore().loadLeftBehind(sessionId), [], 'settled: nothing is left to be deleted');
    });
  }

  test('a message the server refuses to take off for good is not tried again', async () => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    failCalls(inboxDeleteRoute, 404);
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(promptStore().loadLeftBehind(sessionId), []);
  });

  test('a server that answers a deletion with an error of its own does not hold the next prompt up', async () => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    const waitingId = fake.inbox[0].id;
    const endFailure = failCalls(inboxDeleteRoute, 500);
    await adapter.stopSessionAndWait(key);
    fake.activeSessionIds.clear();
    await adapter.resumeSession(key, folder, sessionId);
    adapter.sendInput(key, 'wake up');
    await waitUntil(() => listInboxTexts().includes('wake up'), 'the prompt goes out');
    assert.ok(promptStore().loadLeftBehind(sessionId).includes(waitingId), 'tried again ahead of the next one');
    endFailure();
    adapter.sendInput(key, 'and on');
    await waitUntil(() => listInboxTexts().includes('and on'), 'the next prompt');
    assert.deepEqual(listInboxTexts(), ['wake up', 'and on']);
    assert.deepEqual(promptStore().loadLeftBehind(sessionId), []);
  });

  // — A conversation that leaves its topic with a message in it —

  /** What the bot is told went with a conversation, topic by topic. */
  function watchLostMessages(): Array<[string, string[]]> {
    const lost: Array<[string, string[]]> = [];
    adapter.on('messagesLost', (topic: SessionKey, texts: string[]) => lost.push([topic.thread, texts]));
    return lost;
  }

  /** A turn of the topic runs; a person's message and a prompt of the bot's own wait behind it. */
  async function startWithMessageAndRunWaiting(): Promise<string> {
    const sessionId = await startWork();
    adapter.sendInput(key, 'and this', { isPersonInput: true });
    adapter.sendInput(key, 'a scheduled run');
    await waitUntil(() => fake.inbox.length === 2, 'both wait');
    return sessionId;
  }

  for (const isAsleep of [false, true]) {
    test(`a topic whose ${isAsleep ? 'sleeping' : 'live'} conversation is picked in another one is told of its waiting message, which runs nowhere`, async () => {
      createAdapter();
      const lost = watchLostMessages();
      const sessionId = await startWithMessageAndRunWaiting();
      if (isAsleep) await stopForResume();
      const callsBefore = countPromptCalls(sessionId);
      await adapter.resumeSession(otherKey, folder, sessionId, { isWithRecentContext: true });
      assert.deepEqual(lost, [[key.thread, ['and this']]], 'the bot\'s own prompt is no person\'s message');
      assert.deepEqual(listInboxTexts(), []);
      assert.deepEqual(getSaved(), []);
      assert.equal(countPromptCalls(sessionId), callsBefore, 'nothing was posted again');
    });
  }

  test('at a bot start a conversation two topics name costs the one that waits its turn nothing', async () => {
    createAdapter();
    const sessionId = await startWithMessageAndRunWaiting();
    await stopForResume();
    createAdapter();
    const lost = watchLostMessages();
    await adapter.resumeSession(otherKey, folder, sessionId);
    assert.deepEqual(lost, []);
    assert.deepEqual(getSaved().map((entry) => entry.text), ['and this', 'a scheduled run']);
  });

  test('a conversation the server no longer has is reported with the person\'s message that waited in it', async () => {
    createAdapter();
    const lost = watchLostMessages();
    const sessionId = await startWithMessageAndRunWaiting();
    fake.sessions.splice(fake.sessions.findIndex((session) => session.id === sessionId), 1);
    fake.dropStreams();
    await waitUntil(() => !adapter.checkIsActive(key), 'the conversation is dropped');
    assert.deepEqual(lost, [[key.thread, ['and this']]], 'what the turn had read is not among it');
    assert.deepEqual(getSaved(), []);
  });

  test('a conversation that is given up for a blank one gives back also what its turn has just read', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'request one: work', { isPersonInput: true });
    await deliver(sessionId, 'request one: work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    assert.equal(adapter.dropUnreadInputs(key, 'request one'), false);
    assert.equal(adapter.dropKeptInputs(key, 'request two'), false);
    assert.equal(adapter.dropKeptInputs(key, 'request one'), true);
    assert.deepEqual(getSaved(), []);
  });

  test('a conversation that ends in its sleep takes what waited with it: nothing of it runs in a later resume', async () => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    await stopForResume();
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(fake.inbox, []);
    assert.deepEqual(getSaved(), []);
    await adapter.resumeSession(key, folder, sessionId);
    await sleep(quietMs);
    assert.deepEqual(fake.inbox, []);
  });

  for (const [how, replace] of [
    ['a new conversation', () => adapter.startSession(key, folder)],
    ['another one', async () => {
      const other = { id: 'ses_picked', directory: folder, created: Date.now() };
      if (!fake.sessions.some((session) => session.id === other.id)) fake.sessions.push(other);
      await adapter.resumeSession(key, folder, other.id);
    }],
  ] as const) {
    test(`${how} in the place of a sleeping one takes what waited in it off the server`, async () => {
      createAdapter();
      await startWorkWithWaiting();
      await stopForResume();
      await replace();
      assert.deepEqual(fake.inbox, []);
      assert.deepEqual(getSaved(), []);
    });
  }

  test('a conversation that could not be come back to loses nothing of the one it was to replace', async () => {
    createAdapter();
    await startWorkWithWaiting();
    await assert.rejects(adapter.resumeSession(key, folder, 'ses_gone'));
    assert.deepEqual(listInboxTexts(), ['and this']);
    assert.ok(getSaved().some((entry) => entry.text === 'and this'));
  });

  for (const isAsleep of [false, true]) {
    const state = isAsleep ? 'sleeping' : 'live';

    /** `work` runs; a person's message and a prompt of the bot's own wait behind it. */
    async function startWithTwoWaiting(): Promise<string> {
      const sessionId = await startWork();
      adapter.sendInput(key, 'request one: and this', { isPersonInput: true });
      adapter.sendInput(key, 'a scheduled run');
      await waitUntil(() => fake.inbox.length === 2, 'both wait');
      if (isAsleep) await stopForResume();
      return sessionId;
    }

    test(`a ${state} conversation tells whether a person's message waits unread, and gives up the one asked for`, async () => {
      createAdapter();
      const sessionId = await startWithTwoWaiting();
      assert.equal(adapter.checkHasUnreadMessage(key), true);
      assert.equal(adapter.checkIsInputKept(key, 'request one'), true);
      assert.equal(adapter.dropUnreadInputs(key, 'request two'), false, 'nothing of that request waits');
      assert.equal(adapter.dropUnreadInputs(key, 'request one'), true);
      assert.equal(adapter.checkIsInputKept(key, 'request one'), false);
      assert.equal(adapter.checkHasUnreadMessage(key), false, 'the bot\'s own prompt is no person\'s message');
      await waitUntil(() => fake.inbox.length === 1, 'it is taken off the server');
      assert.deepEqual(listInboxTexts(), ['a scheduled run']);
      assert.ok(!getSaved().some((entry) => entry.text.includes('request one')));
      assert.equal(adapter.dropUnreadInputs(key), false, 'the rest goes too, and is no person\'s');
      await waitUntil(() => fake.inbox.length === 0, 'the rest is taken off the server');
      assert.deepEqual(getSaved().map((entry) => entry.text), isAsleep ? [] : ['work'], 'what the running turn has read stays');
      assert.equal(countPromptCalls(sessionId), 3, 'nothing was posted again');
    });

    test(`a hand-over from a ${state} conversation carries what waits`, async () => {
      createAdapter();
      const sessionId = await startWithTwoWaiting();
      const turns = await adapter.getRecentTurns(key, folder, sessionId, 6);
      assert.deepEqual(turns.map((turn) => turn.text), ['work', 'request one: and this', 'a scheduled run']);
    });
  }

  test('a hand-over leaves out none of the messages still to be read, however few turns it was asked for', async () => {
    createAdapter();
    const sessionId = await startWorkWithWaiting();
    adapter.sendInput(key, 'and that');
    await waitUntil(() => fake.inbox.length === 2, 'both wait');
    assert.deepEqual((await adapter.getRecentTurns(key, folder, sessionId, 1)).map((turn) => turn.text), ['and this', 'and that']);
  });

  test('a message parked by a limit or by `/esc` is unread still, one the turn has read is not', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work', { isPersonInput: true });
    assert.equal(adapter.checkHasUnreadMessage(key), true);
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnreadMessage(key), 'the prompt is taken in');
    adapter.sendInput(key, 'and this', { isPersonInput: true });
    await waitUntil(() => fake.inbox.length === 1, 'the second message');
    endTurn(sessionId, 'failed', { error: quota });
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(adapter.checkHasUnconsumedInput(key), false, 'it holds nothing busy');
    assert.equal(adapter.checkHasUnreadMessage(key), true);
  });

  test('a message given up before it was posted is never posted', async () => {
    createAdapter();
    const sessionId = await start();
    const releasePrompts = hold(fake.holdPrompts());
    adapter.sendInput(key, 'first', { isPersonInput: true });
    adapter.sendInput(key, 'second', { isPersonInput: true });
    await waitUntil(() => getPosts(sessionId).length === 1, 'the first post');
    assert.equal(adapter.dropUnreadInputs(key, 'second'), true);
    releasePrompts();
    await waitUntil(() => fake.inbox.length === 1, 'the first message');
    await sleep(fewRetriesMs);
    assert.deepEqual(listInboxTexts(), ['first']);
    assert.equal(countPromptCalls(sessionId), 1);
  });

  test('a topic whose conversation another one took over saves nothing of it any more', async () => {
    createAdapter();
    const sessionId = await start();
    const releasePrompts = hold(fake.holdPrompts());
    adapter.sendInput(key, 'first');
    adapter.sendInput(key, 'second');
    await waitUntil(() => getPosts(sessionId).length === 1, 'the first post');
    const resumed = adapter.resumeSession(otherKey, folder, sessionId);
    await waitUntil(() => !adapter.checkIsActive(key), 'the other topic takes it');
    failCalls(promptRoute, 400);
    releasePrompts();
    await resumed;
    assert.deepEqual(getSaved(), []);
  });

  test('what came after a resume whose first read failed is shown, and nothing older', async () => {
    let endFailure = () => {};
    const sessionId = await resumeWith(() => [], (id) => {
      store(id, assistant('msg_before', [textPart('an old answer')]), idle('msg_before_end', 'succeeded'));
      endFailure = failCalls(inboxRoute, 500);
    });
    store(sessionId, assistant('msg_after', [textPart('a new answer')]), idle('msg_after_end', 'succeeded'));
    endFailure();
    await waitUntil(() => seen.outputs.length > 0, 'the missed answer');
    await reconnectAndSettle(sessionId);
    assert.deepEqual(getTexts(), ['a new answer']);
  });

  test('the same words said twice in one message are shown twice, also when the second time was missed', async () => {
    createAdapter();
    const sessionId = await startWork();
    step(sessionId, 'msg_twice', 'session.step.started');
    say(sessionId, 'msg_twice', 'Checking.');
    step(sessionId, 'msg_twice', 'session.text.ended', { ordinal: 0, text: 'Checking.' });
    await waitUntil(() => seen.outputs.length === 1, 'the first time');
    const call = { type: 'tool', id: 'call_1', name: 'read', state: { status: 'completed' } };
    store(sessionId, assistant('msg_twice', [textPart('Checking.'), call, textPart('Checking.')], 'tool-calls'));
    await reconnectAndSettle(sessionId);
    assert.deepEqual(getTexts(), ['Checking.', 'Checking.']);
    // The event of the one the history gave.
    step(sessionId, 'msg_twice', 'session.text.ended', { ordinal: 1, text: 'Checking.' });
    await reconnectAndSettle(sessionId);
    assert.deepEqual(getTexts(), ['Checking.', 'Checking.']);
  });
});
