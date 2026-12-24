/**
 * @description The agent's question of the bot's OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`) on the
 * REAL pinned binary, reached as an operator's own server: an answer of two parts reaches the agent; the same answer sent twice is
 * no failure; a question set aside with one part answered is read with its answer and the turn goes on; a message written instead of
 * an answer runs once, also when the bot's three calls are fired without waiting; a restarted bot still answers the question; a
 * restarted server leaves it lost. The other forms (a tool server's, the web search consent): `openCodeV2RequestLive.test.ts`.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { OpenCodeV2Client } from '../../openCodeV2/client';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import type { SessionKey } from '../../sessionKey';
import type { OpenCodeQuestion } from '../../types';
import { buildQuestionSetAsideText } from '../../utils/questionWaitPlan';
import { resolveOpenCodeV2Binary } from './binary';
import { startScriptedModel, type CapturedModelRequest, type ScriptedModelServer, type ScriptedTurn } from './scriptedModel';
import { getLocationQuery, startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const waitStepMs = 50;
/** Longer than every batch window of the rendering. */
const quietMs = 1_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface TopicRecord {
  outputs: string[];
  statuses: string[];
  errors: string[];
  questions: Array<{ requestId: string; questions: OpenCodeQuestion[] }>;
  lostQuestions: Array<string | null>;
}

const questionCall: ScriptedTurn = {
  kind: 'toolCall',
  name: 'question',
  input: {
    questions: [
      { question: 'Where to?', header: 'Target', options: [{ label: 'staging', description: 'Safe.' }, { label: 'prod', description: 'Live.' }] },
      { question: 'Which checks?', header: 'Checks', multiple: true, options: [{ label: 'unit', description: 'Fast.' }, { label: 'e2e', description: 'Slow.' }] },
    ],
  },
};

/** The last item the server put to the model, as text: what this call is about. */
const getLastInput = (request: CapturedModelRequest | undefined) => JSON.stringify(Object(request?.body).input?.at(-1) ?? null);

describe('the agent\'s question of the OpenCode 2 backend on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  /** A test's own answers, by what each request carries; `undefined` leaves a request to the queue. */
  let respond: ((request: CapturedModelRequest) => ScriptedTurn | undefined) | null = null;
  let adapter: OpenCodeV2Adapter;
  let folder: string;
  const adapters: OpenCodeV2Adapter[] = [];
  const topics = new Map<string, TopicRecord>();

  const topic = (of: SessionKey = key): TopicRecord => {
    let record = topics.get(of.thread);
    if (!record) {
      record = { outputs: [], statuses: [], errors: [], questions: [], lostQuestions: [] };
      topics.set(of.thread, record);
    }
    return record;
  };
  const texts = (of: SessionKey = key) => topic(of).outputs;

  async function waitUntil(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    while (!(await check())) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}; topics ${JSON.stringify([...topics])}\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
  }

  /** The turn of the topic is over and everything of it has been posted. */
  async function waitForTurnEnd(of: SessionKey = key): Promise<void> {
    await waitUntil(() => !adapter.checkIsBusy(of), 'the turn ends');
    await sleep(quietMs);
  }

  /** The bot's adapter; one that a later one replaced (the bot restarted) records nothing more. */
  function createAdapter(): OpenCodeV2Adapter {
    const created = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { OPENCODE_PASSWORD: server.password } });
    adapters.push(created);
    const record = (of: SessionKey, note: (seen: TopicRecord) => void) => {
      if (created === adapter) note(topic(of));
    };
    created.on('output', (of: SessionKey, text: string) => record(of, (seen) => seen.outputs.push(text)));
    created.on('status', (of: SessionKey, text: string) => record(of, (seen) => seen.statuses.push(text)));
    created.on('error', (of: SessionKey, error: Error) => record(of, (seen) => seen.errors.push(error.message)));
    created.on('question', (of: SessionKey, data: TopicRecord['questions'][number]) => record(of, (seen) => seen.questions.push(data)));
    created.on('questionLost', (of: SessionKey, requestId: string | null) => record(of, (seen) => seen.lostQuestions.push(requestId)));
    return created;
  }

  before(async () => {
    model = await startScriptedModel({ respond: (request) => respond?.(request) });
    server = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', projects: ['questions'], model });
    [folder] = server.projects;
    adapter = createAdapter();
  });

  afterEach(async () => {
    for (const created of adapters) {
      await created.stopSessionAndWait(key);
    }
    adapters.splice(0, adapters.length, adapter);
    topics.clear();
    respond = null;
    server.model.releaseHanging();
  });

  after(async () => {
    await server?.stop();
    await model?.close();
  });

  /** A turn that stops at the agent's question; resolves with it. */
  async function askQuestion(): Promise<TopicRecord['questions'][number]> {
    await adapter.startSession(key, folder);
    server.model.enqueue(questionCall);
    adapter.sendInput(key, 'ship it');
    await waitUntil(() => topic().questions.length > 0, 'the question');
    return topic().questions[0];
  }

  const listPrimaryInputs = (from: number) => server.model.requests.slice(from).filter((request) => request.kind === 'primary').map(getLastInput);

  test('the answers of a question of two parts reach the agent, and the turn goes on', async () => {
    const question = await askQuestion();
    assert.deepEqual(question.questions.map((entry) => entry.question), ['Where to?', 'Which checks?']);
    const from = server.model.requests.length;
    server.model.enqueue({ kind: 'text', text: 'Shipping to prod.' });
    adapter.answerQuestion(key, [['prod'], ['e2e']]);
    await waitForTurnEnd();
    const [read] = listPrimaryInputs(from);
    assert.match(read, /prod/);
    assert.match(read, /e2e/);
    assert.deepEqual(texts(), ['Shipping to prod.']);
    assert.deepEqual(topic().errors, []);
    assert.deepEqual(topic().lostQuestions, []);
  });

  test('the same answer sent twice is no failure; another answer to an answered question is refused', async () => {
    const { requestId } = await askQuestion();
    const sessionId = adapter.getOpenCodeSessionId(key) ?? '';
    const client = new OpenCodeV2Client({ baseUrl: server.baseUrl, password: server.password });
    const listed = await server.request<{ data: Array<{ id: string; fields: Array<{ key: string }> }> }>('GET', `/api/form?${getLocationQuery(folder)}`);
    const [target, checks] = listed.json?.data.find((form) => form.id === requestId)?.fields.map((field) => field.key) ?? [];
    server.model.enqueue({ kind: 'text', text: 'Shipping to prod.' });
    await client.replyForm(sessionId, requestId, { [target]: 'prod', [checks]: ['e2e'] });
    await client.replyForm(sessionId, requestId, { [target]: 'prod', [checks]: ['e2e'] });
    await assert.rejects(client.replyForm(sessionId, requestId, { [target]: 'staging', [checks]: ['e2e'] }), /409 FormAlreadySettledError/);
    await waitForTurnEnd();
    assert.deepEqual(texts(), ['Shipping to prod.']);
  });

  test('a question set aside with one part answered: the agent reads the answer and the text, and goes on', async () => {
    const question = await askQuestion();
    const answers = [['prod'], null];
    const text = buildQuestionSetAsideText({ questions: question.questions, answers, askedAtMs: Date.now(), nowMs: Date.now(), messageId: null });
    const from = server.model.requests.length;
    server.model.enqueue({ kind: 'text', text: 'Going on without the checks.' });
    const settled: boolean[] = [];
    assert.equal(adapter.setQuestionAside(key, question.requestId, text, answers, (isSent) => settled.push(isSent)), true);
    await waitForTurnEnd();
    assert.deepEqual(settled, [true]);
    const [read] = listPrimaryInputs(from);
    assert.ok(read.includes('This is NOT an answer.'), read);
    assert.ok(read.includes('prod'), 'the answer given already');
    assert.deepEqual(texts(), ['Going on without the checks.']);
    assert.equal(await adapter.resyncOpenQuestion(key, question.requestId), 'none');
  });

  for (const isAwaited of [true, false]) {
    test(`a message instead of an answer runs once, ${isAwaited ? 'sent behind the closed question' : 'the three calls fired without waiting'}`, async () => {
      await askQuestion();
      const from = server.model.requests.length;
      respond = (request) => (request.kind === 'primary' && getLastInput(request).includes('mow the lawn') ? { kind: 'text', text: 'The lawn is mown.' } : undefined);
      // A cut-off turn may make one more call before it stops.
      adapter.rejectQuestion(key);
      if (isAwaited) await sleep(quietMs);
      adapter.sendSignal(key, 'SIGINT');
      adapter.sendInput(key, 'mow the lawn');
      await waitUntil(() => texts().includes('The lawn is mown.'), 'the message runs');
      await waitForTurnEnd();
      await sleep(quietMs);
      assert.equal(listPrimaryInputs(from).filter((input) => input.includes('mow the lawn')).length, 1);
      assert.deepEqual(texts(), ['The lawn is mown.']);
      assert.equal(adapter.checkHasUnconsumedInput(key), false);
      assert.deepEqual(topic().errors, []);
    });
  }

  test('the bot restarts with a question open: the new one still answers it', async () => {
    const question = await askQuestion();
    const sessionId = adapter.getOpenCodeSessionId(key) ?? '';
    topics.clear();
    adapter = createAdapter();
    await adapter.resumeSession(key, folder, sessionId);
    await waitUntil(() => topic().questions.length > 0, 'the question again');
    assert.equal(topic().questions[0].requestId, question.requestId);
    const from = server.model.requests.length;
    server.model.enqueue({ kind: 'text', text: 'Staging it is.' });
    adapter.answerQuestion(key, [['staging'], ['unit']]);
    await waitForTurnEnd();
    assert.match(listPrimaryInputs(from)[0] ?? '', /staging/);
    assert.ok(texts().includes('Staging it is.'), JSON.stringify(texts()));
  });

  test('the server restarts with a question open: the question is lost', async () => {
    const question = await askQuestion();
    await server.restart();
    await waitUntil(() => topic().lostQuestions.length > 0, 'the question is told lost');
    assert.deepEqual(topic().lostQuestions, [question.requestId]);
    assert.equal(await adapter.surfaceOpenQuestion(key), 'none');
  });
});
