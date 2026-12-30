/**
 * @description `AgentAdapter.setQuestionAside` — what each backend does to the question the agent stands on when the
 * bot tells it to go on: the question's tool call returns the bot's text and the agent's turn GOES ON.
 *
 *  - Claude json-stream: the `can_use_tool` request is DENIED with the text as its message — through the real path (a
 *    `control_request` line read from stdout makes the question pending, and the frame the CLI would read from stdin is
 *    captured) — and NO interrupt follows. Several calls of one step may wait at once. The question's sidecar goes once the
 *    frame is WRITTEN: until then a bot that dies finds the question again and raises it at the adopt. Only `AskUserQuestion` is a
 *    question: any other request is answered as before.
 *  - OpenCode: the question is REPLIED to with the text as the custom answer of every question left open (answers already
 *    collected stay as they are) and is NEVER rejected: a reject ends OpenCode's agent loop.
 *
 * The bot's side (the record, the topic message) is `questionSetAside.test.ts`; a real agent process, `questionSetAsideE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { AgentAdapter, OpenCodePendingQuestion } from '../types';
import { getJsonStreamSessionPaths } from '../utils/jsonStreamHost';
import { buildQuestionAskedText } from '../utils/questionWaitPlan';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { createOpenCodeSessionFixture, getOpenCodeSession } from './openCodeSessionFixture';

const key: SessionKey = makeTelegramKey(-100999778, 56);

const askedQuestions = [
  { question: 'Push the fix to main now, or wait for the review?', header: 'Deploy', options: [{ label: 'Push now' }, { label: 'Wait for the review' }], multiSelect: false },
  { question: 'Which docs to update first?', header: 'Docs', options: [{ label: 'README' }, { label: 'Changelog' }], multiSelect: false },
];

/** The line the CLI writes when the agent calls AskUserQuestion: it blocks on this request until the bot answers it. */
function buildAskUserQuestionLine(requestId: string, toolUseId: string): string {
  return JSON.stringify({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: askedQuestions }, tool_use_id: toolUseId, requires_user_interaction: true },
  }) + '\n';
}

/** The frames written behind a call are settled in the next turns of the event loop. */
function waitForWrites(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('json-stream: setQuestionAside denies the question with the text and lets the turn go on', () => {
  let dir: string;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  interface BlockedAdapter {
    adapter: ClaudeJsonStreamAdapter;
    session: StreamSession;
    frames: Array<Record<string, unknown>>;
    /** What the adapter raised, by request id. */
    raised: string[];
    writes: { isFailing: boolean };
  }

  /** An adapter whose session holds a question the agent really asked, and the frames the CLI would read from stdin. */
  function createAdapterBlockedOnQuestion(): BlockedAdapter {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-set-aside-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-set-aside-work', sessionId: 'sess-set-aside', paths: getJsonStreamSessionPaths(dir) });
    adapter['sessions'].set(keyToString(key), session);
    const raised: string[] = [];
    adapter.on('question', (_key: SessionKey, question: OpenCodePendingQuestion) => raised.push(question.requestId));
    const frames: Array<Record<string, unknown>> = [];
    const writes = { isFailing: false };
    adapter['writeStdin'] = async (_session: StreamSession, frame: Record<string, unknown>) => {
      if (writes.isFailing) throw new Error('EPIPE');
      frames.push(frame);
    };
    adapter['onStdout'](session, buildAskUserQuestionLine('req_ask', 'toolu_ask'));
    return { adapter, session, frames, raised, writes };
  }

  const getWaitingRequestIds = (session: StreamSession): string[] => session.waitingQuestions.map((question) => question.requestId);

  it('answers the tool call with a DENY whose message is the text — and sends no interrupt', () => {
    const { adapter, session, frames } = createAdapterBlockedOnQuestion();
    assert.deepEqual(getWaitingRequestIds(session), ['req_ask'], 'precondition: the agent stands on the question');
    const text = buildQuestionAskedText({ messageId: null, questions: session.waitingQuestions[0].questions, answers: [null, null] });

    // Called the way the bot calls it, through the backend-neutral contract (which also carries the answers given so far).
    const backendNeutralAdapter: AgentAdapter = adapter;
    const wasSetAside = backendNeutralAdapter.setQuestionAside?.(key, 'req_ask', text, [null, null]);
    assert.equal(wasSetAside, true, 'the bot is told the agent goes on');

    // Load-bearing: the frame is a deny carrying the bot's text — the model reads it as the tool's result — and nothing
    // else is written: an interrupt (`control_request`) would abort the very turn this is meant to let go on.
    assert.deepEqual(frames, [{
      type: 'control_response',
      response: { subtype: 'success', request_id: 'req_ask', response: { behavior: 'deny', message: text, toolUseID: 'toolu_ask' } },
    }]);
  });

  it('forgets the question once the frame is written, not before: a bot that dies in between finds it again', async () => {
    const { adapter, session } = createAdapterBlockedOnQuestion();
    assert.equal(session.isBusy, true, 'precondition: asking marked the turn busy');
    const settled: boolean[] = [];

    adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null], (isSent) => settled.push(isSent));
    assert.equal(fs.existsSync(session.paths.questionFile), true, 'the write is not over');
    assert.deepEqual(settled, []);
    await waitForWrites();

    assert.deepEqual(settled, [true]);
    assert.deepEqual(session.waitingQuestions, []);
    assert.equal(fs.existsSync(session.paths.questionFile), false, 'a restart finds no question to raise');
    assert.equal(session.isBusy, true, 'the agent\'s turn goes on, it is not ended');
    assert.equal(session.isActive, true);
  });

  it('a frame that could not be written leaves the question waiting: told as not sent, it is raised again and can be told once more', async () => {
    const { adapter, session, frames, raised, writes } = createAdapterBlockedOnQuestion();
    const settled: boolean[] = [];
    writes.isFailing = true;
    adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null], (isSent) => settled.push(isSent));
    await waitForWrites();
    assert.deepEqual(settled, [false]);
    assert.equal(fs.existsSync(session.paths.questionFile), true);

    writes.isFailing = false;
    assert.equal(await adapter.surfaceOpenQuestion(key), 'emitted');
    assert.deepEqual(raised, ['req_ask', 'req_ask']);
    assert.equal(adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null]), true);
    assert.equal(frames.length, 1);
  });

  it('two questions of one step both wait: each is told its own text, the other one stays', async () => {
    const { adapter, session, frames, raised } = createAdapterBlockedOnQuestion();
    adapter['onStdout'](session, buildAskUserQuestionLine('req_ask_b', 'toolu_ask_b'));
    assert.deepEqual(raised, ['req_ask', 'req_ask_b']);
    assert.deepEqual(getWaitingRequestIds(session), ['req_ask', 'req_ask_b']);

    assert.equal(adapter.setQuestionAside(key, 'req_ask_b', 'B\'s text', [null, null]), true);
    await waitForWrites();
    assert.deepEqual(getWaitingRequestIds(session), ['req_ask']);
    assert.equal(adapter.setQuestionAside(key, 'req_ask', 'A\'s text', [null, null]), true);

    assert.deepEqual(frames.map((frame) => (frame.response as Record<string, unknown>).request_id), ['req_ask_b', 'req_ask']);
  });

  it('surfaceOpenQuestion hands over the other waiting question, and nothing when there is none', async () => {
    const { adapter, session, raised } = createAdapterBlockedOnQuestion();
    assert.equal(await adapter.surfaceOpenQuestion(key, 'req_ask'), 'none');
    adapter['onStdout'](session, buildAskUserQuestionLine('req_ask_b', 'toolu_ask_b'));
    raised.length = 0;

    assert.equal(await adapter.surfaceOpenQuestion(key, 'req_ask'), 'emitted');

    assert.deepEqual(raised, ['req_ask_b']);
    assert.equal(await new ClaudeJsonStreamAdapter().surfaceOpenQuestion(key), 'none', 'no session');
  });

  it('a question whose line is read twice (a replayed tail) waits once and is raised once', () => {
    const { adapter, session, raised } = createAdapterBlockedOnQuestion();
    adapter['onStdout'](session, buildAskUserQuestionLine('req_ask', 'toolu_ask'));
    assert.deepEqual(raised, ['req_ask']);
    assert.equal(session.waitingQuestions.length, 1);
  });

  it('what is saved reads back: one question the way every earlier version saved it, several as a list, a broken file as none', () => {
    const { adapter, session } = createAdapterBlockedOnQuestion();
    const readSaved = (): string[] => adapter['readQuestionSidecar'](session.paths).map((question) => question.requestId);
    const saved: unknown = JSON.parse(fs.readFileSync(session.paths.questionFile, 'utf8'));
    assert.equal((saved as Record<string, unknown>).requestId, 'req_ask', 'bare');
    assert.deepEqual(readSaved(), ['req_ask']);

    adapter['onStdout'](session, buildAskUserQuestionLine('req_ask_b', 'toolu_ask_b'));
    assert.deepEqual(readSaved(), ['req_ask', 'req_ask_b']);

    fs.writeFileSync(session.paths.questionFile, '{"requestId":');
    assert.deepEqual(readSaved(), []);
  });

  it('only AskUserQuestion is a question: a permission request of another tool is answered, never raised or saved (V15)', () => {
    const { adapter, session, frames, raised } = createAdapterBlockedOnQuestion();
    adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null]);
    raised.length = 0;
    frames.length = 0;

    adapter['onStdout'](session, JSON.stringify({
      type: 'control_request',
      request_id: 'req_bash',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_bash' },
    }) + '\n');

    assert.deepEqual(raised, []);
    assert.deepEqual(frames.map((frame) => ((frame.response as Record<string, unknown>).response as Record<string, unknown>).behavior), ['allow']);
    assert.ok(!getWaitingRequestIds(session).includes('req_bash'));
  });

  it('restarts the idle-watchdog clock, as an answer does', () => {
    const { adapter, session } = createAdapterBlockedOnQuestion();
    session.lastStdoutActivityAt = Date.now() - 3_600_000;

    const before = Date.now();
    adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null]);

    assert.ok(session.lastStdoutActivityAt >= before);
  });

  it('the question stays suppressed in the topic: the denied call\'s own result is not echoed', () => {
    const { adapter, session } = createAdapterBlockedOnQuestion();
    const toolResults: string[] = [];
    adapter.on('toolResult', (_key: SessionKey, result: { output: string }) => toolResults.push(result.output));
    const buildToolResultLine = (toolUseId: string, output: string): string => JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: output, is_error: true }] },
    }) + '\n';

    adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null]);
    // The CLI answers the denied call with its tool_result; it must stay out of the topic.
    adapter['onStdout'](session, buildToolResultLine('toolu_ask', 'go on'));
    assert.deepEqual(toolResults, []);

    // Negative control: the same line for an ordinary tool IS relayed — so the silence above is the question's, not the line's shape.
    adapter['onStdout'](session, buildToolResultLine('toolu_other', 'ordinary output'));
    assert.deepEqual(toolResults, ['ordinary output']);
  });

  it('settles a question once: told while its reply is being written, or after a reject, nothing more is written', async () => {
    const { adapter, frames } = createAdapterBlockedOnQuestion();
    assert.equal(adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null]), true);
    assert.equal(adapter.setQuestionAside(key, 'req_ask', 'again', [null, null]), false);
    adapter.rejectQuestion(key);
    await waitForWrites();
    assert.equal(adapter.setQuestionAside(key, 'req_ask', 'again', [null, null]), false);
    assert.equal(frames.length, 1);
    fs.rmSync(dir, { recursive: true, force: true });

    const rejected = createAdapterBlockedOnQuestion();
    rejected.adapter.rejectQuestion(key);
    assert.equal(rejected.adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null]), false);
    assert.equal(rejected.frames.length, 1);
  });

  it('a session that stops rejects every question it stands on', async () => {
    const { adapter, session, frames } = createAdapterBlockedOnQuestion();
    adapter['onStdout'](session, buildAskUserQuestionLine('req_ask_b', 'toolu_ask_b'));

    adapter.rejectQuestion(key);
    await waitForWrites();

    assert.equal(frames.length, 2);
    assert.deepEqual(session.waitingQuestions, []);
    assert.equal(fs.existsSync(session.paths.questionFile), false);
  });

  it('writes nothing to a session that is no longer active, for a question nobody asked, or with no session at all', () => {
    const { adapter, session, frames } = createAdapterBlockedOnQuestion();
    assert.equal(adapter.setQuestionAside(key, 'req_other', 'go on', [null, null]), false);
    session.isActive = false;
    assert.equal(adapter.setQuestionAside(key, 'req_ask', 'go on', [null, null]), false);

    assert.deepEqual(frames, []);
    assert.deepEqual(getWaitingRequestIds(session), ['req_ask'], 'the question is left as it was');
    assert.equal(new ClaudeJsonStreamAdapter().setQuestionAside(key, 'req_ask', 'go on', [null]), false);
  });
});

describe('OpenCode: setQuestionAside replies with the text as the custom answer and never rejects', () => {
  const requestId = 'que_set_aside';
  const owningDirectory = '/home/user/src/someProject';

  const twoQuestions: OpenCodePendingQuestion['questions'] = [
    { question: 'Push the fix to main now, or wait for the review?', header: 'Deploy', options: [{ label: 'Push now' }, { label: 'Wait for the review' }] },
    { question: 'Which docs to update first?', header: 'Docs', options: [{ label: 'README' }, { label: 'Changelog' }] },
  ];

  function createAdapterBlockedOnQuestion(): {
    adapter: OpenCodeAdapter;
    apiCalls: Array<{ method: string; urlPath: string; body: unknown }>;
    errors: Error[];
  } {
    const adapter = new OpenCodeAdapter();
    adapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({ key, sessionId: 'ses_set_aside', workDir: '/tmp/work-set-aside', isModelInfoShown: true }));
    const apiCalls: Array<{ method: string; urlPath: string; body: unknown }> = [];
    adapter['apiRequest'] = (async (method: string, urlPath: string, body?: unknown) => {
      apiCalls.push({ method, urlPath, body });
      return undefined;
    }) as OpenCodeAdapter['apiRequest'];
    const errors: Error[] = [];
    adapter.on('error', (_key: SessionKey, error: Error) => errors.push(error));
    adapter['handleQuestionAsked'](key, { id: requestId, sessionID: 'ses_set_aside', questions: twoQuestions }, owningDirectory);
    return { adapter, apiCalls, errors };
  }

  it('says whose question it is: a sub-agent\'s carries the mark, the conversation\'s own does not', () => {
    const { adapter } = createAdapterBlockedOnQuestion();
    const raised: OpenCodePendingQuestion[] = [];
    adapter.on('question', (_key: SessionKey, question: OpenCodePendingQuestion) => raised.push(question));

    adapter['handleQuestionAsked'](key, { id: 'que_own', sessionID: 'ses_set_aside', questions: twoQuestions }, owningDirectory);
    adapter['handleQuestionAsked'](key, { id: 'que_child', sessionID: 'ses_child', questions: twoQuestions }, owningDirectory);

    assert.deepEqual(raised.map((question) => [question.requestId, question.isSubagent]), [['que_own', undefined], ['que_child', true]]);
  });

  it('replies to the question\'s own instance with the text as the answer of every question left open', () => {
    const { adapter, apiCalls } = createAdapterBlockedOnQuestion();
    const text = buildQuestionAskedText({ messageId: null, questions: twoQuestions, answers: [null, null] });

    assert.equal(adapter.setQuestionAside(key, requestId, text, [null, null]), true, 'the bot is told the question was set aside');

    // Load-bearing: one reply, no reject — a reject would end the agent's loop.
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0].method, 'POST');
    assert.equal(apiCalls[0].urlPath, `/question/${requestId}/reply?directory=${encodeURIComponent(owningDirectory)}`);
    assert.deepEqual(apiCalls[0].body, { answers: [[text], [text]] });
    assert.ok(apiCalls.every((call) => !call.urlPath.includes('/reject')), 'a set-aside is never a reject');
  });

  it('keeps an answer already collected as the label it is, and the text only where nothing was answered', () => {
    const { adapter, apiCalls } = createAdapterBlockedOnQuestion();

    adapter.setQuestionAside(key, requestId, 'set aside', [['Push now'], null]);
    assert.deepEqual(apiCalls[0].body, { answers: [['Push now'], ['set aside']] });
  });

  it('keeps a multi-select answer\'s labels together', () => {
    const { adapter, apiCalls } = createAdapterBlockedOnQuestion();

    adapter.setQuestionAside(key, requestId, 'set aside', [null, ['README', 'Changelog']]);
    assert.deepEqual(apiCalls[0].body, { answers: [['set aside'], ['README', 'Changelog']] });
  });

  it('clears the pending question, so it is not replied to or rejected a second time', () => {
    const { adapter, apiCalls } = createAdapterBlockedOnQuestion();

    assert.equal(adapter.setQuestionAside(key, requestId, 'set aside', [null, null]), true);
    assert.equal(getOpenCodeSession(adapter, keyToString(key)).pendingQuestion, null);

    assert.equal(adapter.setQuestionAside(key, requestId, 'again', [null, null]), false);
    adapter.rejectQuestion(key);
    assert.equal(apiCalls.length, 1, 'only the first resolution reaches the server');
  });

  it('is a no-op when no question is pending, or the session is not active', () => {
    const { adapter, apiCalls } = createAdapterBlockedOnQuestion();
    getOpenCodeSession(adapter, keyToString(key)).isActive = false;
    assert.equal(adapter.setQuestionAside(key, requestId, 'set aside', [null, null]), false);
    assert.deepEqual(apiCalls, []);

    const idle = new OpenCodeAdapter();
    assert.equal(idle.setQuestionAside(key, requestId, 'set aside', [null]), false);
  });

  it('is a no-op for a question that is not the one pending now: a late call cannot set the NEXT question aside', () => {
    const { adapter, apiCalls } = createAdapterBlockedOnQuestion();
    // Question A was set aside, the agent asked B; a second call for A comes late with A's answers and text.
    adapter.setQuestionAside(key, requestId, 'A\'s first text', [null, null]);
    adapter['handleQuestionAsked'](key, { id: 'que_next', sessionID: 'ses_set_aside', questions: [twoQuestions[1]] }, owningDirectory);
    apiCalls.length = 0;

    const wasSetAside = adapter.setQuestionAside(key, requestId, 'A\'s text', [['Push now'], null]);

    // Load-bearing: B is untouched — no reply reached the server, B is still pending.
    assert.equal(wasSetAside, false);
    assert.equal(apiCalls.length, 0);
    assert.equal(getOpenCodeSession(adapter, keyToString(key)).pendingQuestion?.requestId, 'que_next');
    assert.equal(adapter.setQuestionAside(key, 'que_next', 'B\'s text', [null]), true);
    assert.deepEqual(apiCalls.map((call) => call.urlPath), [`/question/que_next/reply?directory=${encodeURIComponent(owningDirectory)}`]);
    assert.deepEqual(apiCalls[0].body, { answers: [['B\'s text']] });
  });

  it('a failed reply does NOT surface through the error event: the caller is told through onSettled, and the question stays open on the server', async () => {
    const { adapter, errors } = createAdapterBlockedOnQuestion();
    adapter['apiRequest'] = (async () => { throw new Error('server gone'); }) as OpenCodeAdapter['apiRequest'];
    const settled: boolean[] = [];
    const originalError = console.error;
    console.error = () => {};
    try {
      assert.equal(adapter.setQuestionAside(key, requestId, 'set aside', [null, null], (isSent) => settled.push(isSent)), true, 'started');
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      console.error = originalError;
    }
    assert.deepEqual(settled, [false], 'the failure is told to the caller, once');
    assert.deepEqual(errors, [], 'and is not posted to the topic as an error: the caller decides what to do');
  });

  it('a reply the server took is told to the caller as sent, once', async () => {
    const { adapter } = createAdapterBlockedOnQuestion();
    const settled: boolean[] = [];

    adapter.setQuestionAside(key, requestId, 'set aside', [null, null], (isSent) => settled.push(isSent));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(settled, [true]);
  });

  describe('resyncOpenQuestion — what the server holds, when the adapter\'s own copy is only a cache', () => {
    function createAdapterThatLostTheQuestion(response: unknown): { adapter: OpenCodeAdapter; apiCalls: Array<{ method: string; urlPath: string }> } {
      const adapter = new OpenCodeAdapter();
      adapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({ key, sessionId: 'ses_set_aside', workDir: '/tmp/work-set-aside', isModelInfoShown: true }));
      const apiCalls: Array<{ method: string; urlPath: string }> = [];
      adapter['apiRequest'] = (async (method: string, urlPath: string) => {
        apiCalls.push({ method, urlPath });
        if (response instanceof Error) throw response;
        return response;
      }) as OpenCodeAdapter['apiRequest'];
      return { adapter, apiCalls };
    }

    const serverEntry = [{ id: requestId, sessionID: 'ses_set_aside', questions: twoQuestions }];

    it('held: the question the server has open is read into the adapter — and then it CAN be set aside', async () => {
      const { adapter, apiCalls } = createAdapterThatLostTheQuestion(serverEntry);
      assert.equal(adapter.setQuestionAside(key, requestId, 'set aside', [null, null]), false, 'precondition: the adapter does not know the question');

      assert.equal(await adapter.resyncOpenQuestion(key, requestId), 'held');

      assert.deepEqual(apiCalls, [{ method: 'GET', urlPath: `/question?directory=${encodeURIComponent('/tmp/work-set-aside')}` }], 'the server is asked for this session\'s instance');
      assert.equal(getOpenCodeSession(adapter, keyToString(key)).pendingQuestion?.requestId, requestId);
      assert.equal(adapter.setQuestionAside(key, requestId, 'set aside', [null, null]), true);
      assert.equal(apiCalls.at(-1)?.urlPath, `/question/${requestId}/reply?directory=${encodeURIComponent('/tmp/work-set-aside')}`);
    });

    it('held emits nothing: the bot that asks already holds the question', async () => {
      const { adapter } = createAdapterThatLostTheQuestion(serverEntry);
      const emitted: string[] = [];
      adapter.on('question', () => emitted.push('question'));

      await adapter.resyncOpenQuestion(key, requestId);

      assert.deepEqual(emitted, []);
    });

    it('none: the server has no question of this session (another session\'s question is not this one\'s)', async () => {
      assert.equal(await createAdapterThatLostTheQuestion([]).adapter.resyncOpenQuestion(key, requestId), 'none');
      assert.equal(await createAdapterThatLostTheQuestion([{ id: 'que_other', sessionID: 'ses_other', questions: twoQuestions }]).adapter.resyncOpenQuestion(key, requestId), 'none');
    });

    it('none for ANOTHER question: the server holds a different one than the bot asked about — the bot\'s copy is stale, and the adapter\'s cache is not filled with the other one', async () => {
      const { adapter } = createAdapterThatLostTheQuestion([{ id: 'que_changed', sessionID: 'ses_set_aside', questions: twoQuestions }]);

      assert.equal(await adapter.resyncOpenQuestion(key, requestId), 'none');

      assert.equal(getOpenCodeSession(adapter, keyToString(key)).pendingQuestion, null, 'a tap on the stale buttons can not answer a question the owner never saw');
      assert.equal(adapter.setQuestionAside(key, requestId, 'set aside', [null, null]), false);
    });

    it('held when the session has several open questions and the bot\'s is NOT the first: it is found among all of them, and the cache holds that one', async () => {
      const { adapter } = createAdapterThatLostTheQuestion([
        { id: 'que_ahead', sessionID: 'ses_set_aside', questions: twoQuestions },
        { id: requestId, sessionID: 'ses_set_aside', questions: twoQuestions },
      ]);

      assert.equal(await adapter.resyncOpenQuestion(key, requestId), 'held');

      assert.equal(getOpenCodeSession(adapter, keyToString(key)).pendingQuestion?.requestId, requestId, 'not the entry that stands ahead of it');
      assert.equal(adapter.setQuestionAside(key, requestId, 'set aside', [null, null]), true);
    });

    it('surfaceOpenQuestion hands the question the server holds to the bot as a `question` event — and reads it into the cache the way a reattach does', async () => {
      const { adapter } = createAdapterThatLostTheQuestion([{ id: 'que_changed', sessionID: 'ses_set_aside', questions: twoQuestions }]);
      const emitted: string[] = [];
      adapter.on('question', (_key: SessionKey, question: { requestId: string }) => emitted.push(question.requestId));

      assert.equal(await adapter.surfaceOpenQuestion(key), 'emitted');

      assert.deepEqual(emitted, ['que_changed']);
      assert.equal(getOpenCodeSession(adapter, keyToString(key)).pendingQuestion?.requestId, 'que_changed');
    });

    it('surfaceOpenQuestion with a question left out hands the bot the session\'s OTHER open question — the sibling of a parallel step — and not the one just set aside', async () => {
      const { adapter } = createAdapterThatLostTheQuestion([
        { id: requestId, sessionID: 'ses_set_aside', questions: twoQuestions },
        { id: 'que_sibling', sessionID: 'ses_set_aside', questions: twoQuestions },
      ]);
      const emitted: string[] = [];
      adapter.on('question', (_key: SessionKey, question: { requestId: string }) => emitted.push(question.requestId));

      assert.equal(await adapter.surfaceOpenQuestion(key, requestId), 'emitted');

      assert.deepEqual(emitted, ['que_sibling']);
    });

    it('surfaceOpenQuestion with a question left out emits nothing when that is the only one the server holds', async () => {
      const { adapter } = createAdapterThatLostTheQuestion(serverEntry);
      const emitted: string[] = [];
      adapter.on('question', () => emitted.push('question'));

      assert.equal(await adapter.surfaceOpenQuestion(key, requestId), 'none');

      assert.deepEqual(emitted, []);
    });

    it('surfaceOpenQuestion emits nothing when the server holds none of this session\'s, or the session is not active', async () => {
      const none = createAdapterThatLostTheQuestion([{ id: 'que_other', sessionID: 'ses_other', questions: twoQuestions }]);
      const emitted: string[] = [];
      none.adapter.on('question', () => emitted.push('question'));
      assert.equal(await none.adapter.surfaceOpenQuestion(key), 'none');

      const inactive = createAdapterThatLostTheQuestion(serverEntry);
      inactive.adapter.on('question', () => emitted.push('question'));
      getOpenCodeSession(inactive.adapter, keyToString(key)).isActive = false;
      assert.equal(await inactive.adapter.surfaceOpenQuestion(key), 'none');

      assert.deepEqual(emitted, []);
      assert.deepEqual(inactive.apiCalls, [], 'an inactive session is not even asked about');
    });

    it('surfaceOpenQuestion says `readFailed` — not «none» — when the server cannot be read or does not answer with a list, and emits nothing', async () => {
      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        for (const response of [new Error('server busy'), { not: 'a list' }]) {
          const { adapter } = createAdapterThatLostTheQuestion(response);
          const emitted: string[] = [];
          adapter.on('question', () => emitted.push('question'));
          assert.equal(await adapter.surfaceOpenQuestion(key), 'readFailed');
          assert.deepEqual(emitted, []);
        }
      } finally {
        console.warn = originalWarn;
      }
    });

    it('unknown: the read failed, the answer is not a list, or the session is not active (a replacement may be under way) — never «none»', async () => {
      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        assert.equal(await createAdapterThatLostTheQuestion(new Error('server busy')).adapter.resyncOpenQuestion(key, requestId), 'unknown');
      } finally {
        console.warn = originalWarn;
      }
      assert.equal(await createAdapterThatLostTheQuestion({ not: 'a list' }).adapter.resyncOpenQuestion(key, requestId), 'unknown');

      const inactive = createAdapterThatLostTheQuestion(serverEntry);
      getOpenCodeSession(inactive.adapter, keyToString(key)).isActive = false;
      assert.equal(await inactive.adapter.resyncOpenQuestion(key, requestId), 'unknown');
      assert.deepEqual(inactive.apiCalls, [], 'and the server was not even asked');
      assert.equal(await new OpenCodeAdapter().resyncOpenQuestion(key, requestId), 'unknown', 'no session at all');
    });
  });
});
