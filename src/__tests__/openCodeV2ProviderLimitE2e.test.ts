/**
 * @description A topic of an instance moved to OpenCode 2 whose provider pushes back, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`); the OpenCode 1 runs are `openCodeProviderThrottleE2e.test.ts` and
 * `fallbackSwitchOpenCodeE2e.test.ts`. One flow, in order:
 *
 *   boot → a turn is in flight on the folder's default model
 *   → the server retries a per-minute throttle by itself: one short notice, the turn goes on and answers
 *   → the instance holds a two-model `/limits_autoswitch` list (OpenCode's own login): the provider's quota is used up, the
 *     server's retry is stopped and the SAME conversation goes on, on the next model, with the bot's "continue" — though the
 *     server lists only its built-in models just then, as while it loads the folder anew
 *   → the next model's quota is used up too, the list's next rung is a Claude account: a new Claude conversation starts with the
 *     OpenCode history as its first prompt
 *   → `/opencode` by hand asks, ✅ resumes the SAME OpenCode conversation
 *   → another topic runs Claude, which hits its subscription's limit: the list's rung is OpenCode, whose new conversation
 *     starts with the Claude history
 *   → a third topic's sign-in is refused, again and again, with the server's retry line and a sub-agent's refusal in between:
 *     one pinned notice and one sound, which only the agent's own words take back
 *   → the same refusal twice in a topic that shows answers only: one pinned notice there too
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { enDict } from '../i18n/en';
import { computeResetsAtIso, listBridgePrompts, openLimitsBoard, restartCharnessWithState } from './e2e/fallbackFlowKit';
import { OpenCodeV2Flow, type FakeTurnError } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const threadId = 193;
const folder = 'ocv2-limit';
const claudeThreadId = 197;
const claudeFolder = 'ocv2-limit-claude';
const signInThreadId = 199;
const signInFolder = 'ocv2-limit-signin';
const answersThreadId = 201;
const answersFolder = 'ocv2-limit-answers';
const firstModel = { providerID: 'openai', id: 'gpt-5.4', name: 'GPT-5.4' };
const nextModel = { providerID: 'google', id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' };
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2lim-', folders: [folder, claudeFolder, signInFolder, answersFolder], models: [firstModel, nextModel] });
const continueNudge = enDict['apiRetry.continueNudge'];
const claudeStartTimeoutMs = 60 * 1000;
const handOverHeader = '[Backend switch]';
const throttle: FakeTurnError = { type: 'provider.rate-limit', message: 'Rate limit reached for requests per minute. Please retry in 40s.', status: 429 };
const usedUpQuota: FakeTurnError = { type: 'provider.quota', message: 'You exceeded your current quota.', status: 429 };
const refusedSignIn: FakeTurnError = { type: 'provider.auth', message: 'Request failed: 400' };
const serverFault: FakeTurnError = { type: 'provider.internal', message: 'Internal server error', status: 500 };
const signInNotice = enDict['apiRetry.signInNeededOpenCode'].replace('⚠️ {account} ', '');
let topic: TopicDriver;
let sessionId = '';

describe('Provider limits on OpenCode 2 end to end: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    topic = flow.createDriver(threadId);
  });

  after(() => flow.tearDown());

  it('boots; a turn is in flight on the folder\'s default model', async () => {
    await flow.boot();
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    sessionId = await flow.beginTurn(threadId, 'LIMIT-1 write the parser');
    flow.say(sessionId, 'msg_a1', 'Reading the sources…');
    await topic.waitForMessage('the words streamed so far', (message) => message.text.includes('Reading the sources'));
  });

  it('a per-minute throttle the server retries: one short notice, and the turn goes on', async () => {
    const callsBefore = flow.fakeTelegram.calls.length;
    flow.scheduleRetry(sessionId, throttle, 40 * 1000);
    flow.scheduleRetry(sessionId, throttle, 40 * 1000);
    await topic.waitForMessage('the retry notice', (message) => message.text.startsWith('⏳ Provider error'));
    flow.say(sessionId, 'msg_a2', 'The parser is written.');
    await topic.waitForMessage('the answer', (message) => message.text.includes('The parser is written.'));
    await flow.endTurn(sessionId);
    await openLimitsBoard(flow.fakeTelegram, topic, threadId);

    const lines = flow.listSentLines(threadId, callsBefore);
    // Counted in what the topic shows: a repeated line is added to the message of the first.
    const shown = topic.listMessages().map((message) => message.text).join('\n');
    assert.equal(shown.split('⏳ Provider error').length - 1, 1, 'one notice for the same error');
    assert.ok(!lines.some((line) => line.startsWith('🚧')), 'no limit notice');
    assert.equal(flow.countInterrupts(sessionId), 0, 'the server\'s own retry is not stopped');
  });

  it('a used-up quota while the folder is loaded anew: the retry is stopped and the same conversation goes on, on the next model of the list', async () => {
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (state) => {
      state.fallbackChain = [firstModel, nextModel].map((model) => ({ backend: 'opencode', providerId: model.providerID, modelId: model.id }));
    }));
    await flow.beginTurn(threadId, 'LIMIT-2 write the lexer');
    const callsBefore = flow.fakeTelegram.calls.length;
    const countListReads = () => flow.fake.requests.filter((request) => request.path === '/api/model').length;
    const readsBefore = countListReads();
    flow.fake.setReloading([{ providerID: 'opencode', id: 'big-pickle' }]);
    flow.scheduleRetry(sessionId, usedUpQuota, 2 * 60 * 60 * 1000);
    await flow.waitFor('the server\'s retry to be stopped', () => flow.countInterrupts(sessionId) === 1);
    await flow.endTurn(sessionId, 'interrupted');
    await flow.waitFor('the bot to look for the next model', () => countListReads() > readsBefore);
    flow.fake.setReloading(null);
    await flow.waitFor('the "continue" to reach the conversation', () => flow.listPrompts().some((prompt) => prompt.text.includes(continueNudge)));

    const nudge = flow.listPrompts().find((prompt) => prompt.text.includes(continueNudge));
    assert.equal(nudge?.sessionId, sessionId);
    assert.deepEqual(flow.listSessionIds(folder), [sessionId], 'no new conversation');
    assert.deepEqual(flow.fake.sessions.find((session) => session.id === sessionId)?.model, { providerID: nextModel.providerID, id: nextModel.id });
    await topic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
    assert.equal(flow.listSentLines(threadId, callsBefore).filter((line) => line.startsWith('🔁')).length, 1);

    flow.deliver(sessionId, continueNudge);
    flow.say(sessionId, 'msg_a3', 'The lexer is written.');
    await topic.waitForMessage('the answer on the next model', (message) => message.text.includes('The lexer is written.'));
    await flow.endTurn(sessionId);
  });

  it('the list\'s next rung is a Claude account: a new Claude conversation starts with the OpenCode history', async () => {
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (state) => {
      state.fallbackChain = [{ backend: 'opencode', providerId: nextModel.providerID, modelId: nextModel.id }, { backend: 'claude', profile: 'default', model: null }];
    }));
    await flow.beginTurn(threadId, 'LIMIT-3 write the printer');
    // What the server keeps of an answer: the hand-over reads it back.
    const history = flow.fake.messages.get(sessionId) ?? [];
    flow.fake.messages.set(sessionId, [...history, { id: 'msg_a4', type: 'assistant', content: [{ type: 'text', text: 'Half of the printer is written.' }], finish: 'stop' }]);
    const interruptsBefore = flow.countInterrupts(sessionId);
    flow.scheduleRetry(sessionId, usedUpQuota, 2 * 60 * 60 * 1000);
    await flow.waitFor('the server\'s retry to be stopped', () => flow.countInterrupts(sessionId) > interruptsBefore);
    flow.announceTurnEnd(sessionId, 'interrupted');
    await flow.getCharness().waitFor('the history to reach the Claude conversation', claudeStartTimeoutMs, () => listBridgePrompts(flow.getLayout()).length === 1);

    const [handOver] = listBridgePrompts(flow.getLayout());
    assert.ok(handOver.text.includes(handOverHeader), handOver.text);
    assert.ok(handOver.text.includes('LIMIT-3 write the printer'), 'the person\'s words are handed over');
    assert.ok(handOver.text.includes('Half of the printer is written.'), 'and the agent\'s');
  });

  it('`/opencode` by hand asks, and ✅ resumes the same OpenCode conversation', async () => {
    const askedAfter = flow.fakeTelegram.pushOperatorMessage(threadId, '/opencode');
    const question = await topic.waitForMessage('the hand-over question', (message) => message.message_id > askedAfter && topic.getKeyboardData(message).flat().includes('bsw_ok'));
    await topic.tapAndAwaitAnswer(question, 'bsw_ok');
    await flow.waitFor('the history to reach the OpenCode conversation', () => flow.listPrompts().some((prompt) => prompt.text.includes(handOverHeader)));

    const handOver = flow.listPrompts().find((prompt) => prompt.text.includes(handOverHeader));
    assert.equal(handOver?.sessionId, sessionId, 'the parked conversation, not a new one');
    assert.deepEqual(flow.listSessionIds(folder), [sessionId]);
  });

  it('a Claude topic at its limit moves to OpenCode: a new conversation in its folder starts with the Claude history', async () => {
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (state) => {
      state.fallbackChain = [{ backend: 'opencode', providerId: nextModel.providerID, modelId: nextModel.id }];
      // The earlier scenarios used that model up: this one is another day.
      delete state.openCodeModelLimits;
    }));
    const claudeTopic = flow.createDriver(claudeThreadId);
    await claudeTopic.sendAndAwaitReply(`/bind ${claudeFolder}`, `Bound to \`${claudeFolder}\``);
    await claudeTopic.sendAndAwaitReply('/claude', 'ready in');
    flow.fakeTelegram.pushOperatorMessage(claudeThreadId, `CLAUDE-1 [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(2)}] please carry on`);

    await flow.getCharness().waitFor('the history to reach OpenCode', claudeStartTimeoutMs, () => flow.listPrompts().some((prompt) => prompt.text.includes('CLAUDE-1')));
    const handOver = flow.listPrompts().find((prompt) => prompt.text.includes('CLAUDE-1'));
    assert.ok(handOver?.text.includes(handOverHeader), handOver?.text);
    assert.deepEqual(flow.listSessionIds(claudeFolder), [handOver?.sessionId], 'one conversation, in the topic\'s folder');
    assert.deepEqual(flow.fake.sessions.find((session) => session.id === handOver?.sessionId)?.model, { providerID: nextModel.providerID, id: nextModel.id });
    await claudeTopic.waitForMessage('the switch notice', (message) => message.text.startsWith('🔁'));
  });

  it('a refused sign-in, repeated: one pinned notice and one sound, until the agent answers', async () => {
    const signInTopic = flow.createDriver(signInThreadId);
    await signInTopic.sendAndAwaitReply(`/bind ${signInFolder}`, `Bound to \`${signInFolder}\``);
    await signInTopic.sendAndAwaitReply('/opencode', 'ready in');
    const pinsBefore = flow.fakeTelegram.pinEvents.length;
    const callsBefore = flow.fakeTelegram.calls.length;
    const listPins = () => flow.fakeTelegram.pinEvents.slice(pinsBefore);
    const countShown = (fragment: string) => signInTopic.listMessages().map((message) => message.text).join('\n').split(fragment).length - 1;

    const signInSessionId = await flow.beginTurn(signInThreadId, 'SIGN-1 write the docs');
    await flow.endTurn(signInSessionId, 'failed', refusedSignIn);
    await flow.waitFor('the sign-in notice to be pinned', () => listPins().length === 1);
    // Two refused messages in a row.
    await flow.beginTurn(signInThreadId, 'SIGN-2 once more');
    await flow.endTurn(signInSessionId, 'failed', refusedSignIn);
    // A retry line of the server between two refusals.
    await flow.beginTurn(signInThreadId, 'SIGN-3 and again');
    flow.scheduleRetry(signInSessionId, serverFault, 40 * 1000);
    await signInTopic.waitForMessage('the retry notice', (message) => message.text.includes('⏳ Provider error'));
    await flow.endTurn(signInSessionId, 'failed', refusedSignIn);
    // A sub-agent and its parent, both refused.
    await flow.beginTurn(signInThreadId, 'SIGN-4 ask a helper');
    flow.startSubagent(signInFolder, signInSessionId, 'ses_signin_child', 'helper');
    flow.announceTurnEnd('ses_signin_child', 'failed', refusedSignIn);
    await flow.endTurn(signInSessionId, 'failed', refusedSignIn);
    await flow.waitFor('every refused turn to be told', () => countShown(refusedSignIn.message) >= 4);
    await openLimitsBoard(flow.fakeTelegram, signInTopic, signInThreadId);

    assert.equal(flow.listSentLines(signInThreadId, callsBefore).filter((line) => line.includes(signInNotice)).length, 1, 'one notice');
    assert.deepEqual(listPins().map((event) => [event.kind, event.isSilent]), [['pin', false]], 'one pin, with its sound, never taken back and put again');

    await flow.beginTurn(signInThreadId, 'SIGN-5 signed in now');
    flow.say(signInSessionId, 'msg_signed_in', 'The docs are written.');
    await flow.waitFor('the notice to be taken back', () => listPins().some((event) => event.kind === 'unpin'));
    assert.equal(listPins().at(-1)?.messageId, listPins()[0].messageId, 'the same message');
    await flow.endTurn(signInSessionId);
  });

  it('a refused sign-in, repeated, in a topic that shows answers only: one pinned notice and one sound, until the agent answers', async () => {
    const answersTopic = flow.createDriver(answersThreadId);
    await answersTopic.sendAndAwaitReply(`/bind ${answersFolder}`, `Bound to \`${answersFolder}\``);
    await answersTopic.sendAndAwaitReply('/opencode', 'ready in');
    await answersTopic.sendAndAwaitReply('/verbosity answers', 'This topic shows: Answers only');
    const pinsBefore = flow.fakeTelegram.pinEvents.length;
    const callsBefore = flow.fakeTelegram.calls.length;
    const listPins = () => flow.fakeTelegram.pinEvents.slice(pinsBefore);

    const answersSessionId = await flow.beginTurn(answersThreadId, 'ANSWERS-1 write the docs');
    await flow.endTurn(answersSessionId, 'failed', refusedSignIn);
    await flow.waitFor('the sign-in notice to be pinned', () => listPins().length === 1);
    await flow.beginTurn(answersThreadId, 'ANSWERS-2 once more');
    await flow.endTurn(answersSessionId, 'failed', refusedSignIn);
    await openLimitsBoard(flow.fakeTelegram, answersTopic, answersThreadId);

    assert.equal(flow.listSentLines(answersThreadId, callsBefore).filter((line) => line.includes(signInNotice)).length, 1, 'one notice');
    assert.deepEqual(listPins().map((event) => [event.kind, event.isSilent]), [['pin', false]], 'one pin, with its sound, never taken back and put again');

    await flow.beginTurn(answersThreadId, 'ANSWERS-3 signed in now');
    flow.say(answersSessionId, 'msg_answers_signed_in', 'The docs are written.');
    await flow.waitFor('the notice to be taken back', () => listPins().some((event) => event.kind === 'unpin'));
    assert.equal(listPins().at(-1)?.messageId, listPins()[0].messageId, 'the same message');
    await flow.endTurn(answersSessionId);
  });
});
