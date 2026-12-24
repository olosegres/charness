/**
 * @description Compactions of the bot's OpenCode 2 backend on the REAL pinned binary with the Charness plugin loaded (needs
 * `yarn build`, the plugin under test is the built one), reached as an operator's own server: `/compact` with an instruction
 * streams the summary and succeeds once; `/compact_self_review` off reaches the plugin for a new, a changed and a forked
 * session; asked while the server compacts by itself, or while another compaction is pending, it goes after that one and keeps
 * its instruction; a refused summary is tried twice more, then told once; with nothing new since the last one it says so at
 * once; Esc stops it; the next message after one that was stopped, refused or closed with its conversation is answered, and so
 * is one after a turn that failed ahead of a compaction or one sent while an overloaded provider makes it try again; a message
 * and a note Esc has set aside start nothing around a compaction and go with the next prompt, also
 * when the bot restarts in between; a restarted bot, a crashed server and one that was asked to stop still end in one reply;
 * without the plugin it fails with one line.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { OpenCodeV2Adapter, type OpenCodeV2AdapterOptions } from '../../openCodeV2/openCodeV2Adapter';
import { OpenCodeV2PromptStore } from '../../openCodeV2/promptStore';
import { t } from '../../i18n';
import { compactionGapsStartMarker } from '../../opencodePlugin/compactionGuidance';
import type { OutboundHints } from '../../platform/outbound';
import type { CompactionResult } from '../../types';
import { getTestDataDir } from '../testOwnedDirectory';
import { resolveOpenCodeV2Binary } from './binary';
import { createPluginFolder, waitForPing, type PluginFolder } from './charnessPlugin';
import { getEventSessionId } from './eventStream';
import { createAscendingId, createPluginSessions } from './pluginSessions';
import { getInputTexts, startScriptedModel, type CapturedModelRequest, type ScriptedModelServer, type ScriptedTurn } from './scriptedModel';
import { startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const waitLimitMs = 180_000;
const waitStepMs = 50;
/** Longer than every batch window of the rendering. */
const quietMs = 1_000;
/** Over the ceiling that `buffer` leaves of the scripted model's window: the next step compacts by itself. */
const overCeilingTokens = 25_000;
const compactionConfig = { background: false, buffer: 180_000, keep: { tokens: 200 } };
const refusedSummary = { kind: 'error', status: 400, body: { error: { message: 'no summary today', type: 'invalid_request_error' } } } as const;

/** Long enough to ask for a compaction while the turn that will fail still runs. */
const turnBeforeFailureMs = 2_000;
/** How often the overloaded provider refuses a summary before it gives one. */
const overloadedAnswers = 2;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('compactions of the OpenCode 2 backend on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  let plugin: PluginFolder;
  let folder: string;
  let adapter: OpenCodeV2Adapter;
  const adapters: OpenCodeV2Adapter[] = [];
  const promptStore = new OpenCodeV2PromptStore(getTestDataDir());
  let outputs: Array<{ text: string; meta: OutboundHints }> = [];
  let isSelfReviewOn = true;
  /** A test's own answers; `undefined` leaves a request to the queue. */
  let respond: ((request: CapturedModelRequest) => ScriptedTurn | undefined) | null = null;
  const { compactByRpc } = createPluginSessions(() => server);

  async function waitUntil(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + waitLimitMs;
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}; outputs ${JSON.stringify(outputs.map((output) => output.text))}\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
  }

  /** The bot's adapter; one that a later one replaced (the bot restarted) records nothing more. */
  function createAdapter(target: OpenCodeV2Server = server, options: OpenCodeV2AdapterOptions = {}): OpenCodeV2Adapter {
    const created = new OpenCodeV2Adapter({ externalUrl: target.baseUrl, env: { OPENCODE_PASSWORD: target.password }, ...options });
    adapters.push(created);
    created.setCompactSelfReviewReader(() => isSelfReviewOn);
    created.on('output', (_of: unknown, text: string, meta: OutboundHints = {}) => {
      if (created === adapter) outputs.push({ text, meta });
    });
    return created;
  }

  const getCompactionRequests = () => model.requests.filter((request) => request.kind === 'compaction');
  const getPrompt = (request: CapturedModelRequest | undefined) => getInputTexts(request?.body.input?.at(-1)).join('\n');
  const getSummaryText = () => outputs.filter((output) => output.meta.isCompactionSummary).map((output) => output.text).join('');
  const countCompactionStarts = (from: number, sessionId: string) => server.events.events.slice(from)
    .filter((event) => event.type === 'session.compaction.started' && getEventSessionId(event) === sessionId).length;

  async function waitForIdle(): Promise<void> {
    await waitUntil(() => !adapter.checkIsBusy(key), 'the topic is idle');
    await sleep(quietMs);
  }

  async function runTurn(text: string, inputTokens?: number): Promise<void> {
    model.enqueue({ kind: 'text', text: `answer to ${text}`, ...(inputTokens === undefined ? {} : { usage: { inputTokens, outputTokens: 10 } }) });
    adapter.sendInput(key, text);
    await waitForIdle();
  }

  /** A new conversation with one turn in it. */
  async function startWithHistory(): Promise<string> {
    await adapter.startSession(key, folder);
    await runTurn('a long story about the plan');
    return adapter.getOpenCodeSessionId(key) ?? '';
  }

  function compact(instruction?: string): { results: CompactionResult[] } {
    const followed = { results: [] as CompactionResult[] };
    void adapter.compactContext(key, instruction).then((result) => followed.results.push(result));
    return followed;
  }

  /** A turn runs, `text` waits for its next step, and Esc sets it aside. */
  async function setAsideByEsc(sessionId: string, text: string, addMore?: () => Promise<unknown>): Promise<void> {
    model.enqueue({ kind: 'hang', text: 'working' });
    adapter.sendInput(key, 'work on it');
    await waitUntil(() => model.hangingCount() === 1, 'the turn runs');
    adapter.sendInput(key, text);
    await addMore?.();
    const deadline = Date.now() + waitLimitMs;
    let inbox = '';
    while (!inbox.includes(text)) {
      if (Date.now() > deadline) assert.fail(`«${text}» never reached the inbox`);
      await sleep(waitStepMs);
      inbox = (await server.request('GET', `/api/session/${sessionId}/inbox`)).text;
    }
    adapter.sendEscape(key);
    await waitForIdle();
  }

  const getTurnRequestsWith = (text: string) => model.requests.filter((request) => request.kind === 'primary' && JSON.stringify(request.body.input).includes(text));

  /** How often the conversation's history holds a message with exactly this text. */
  async function countInHistory(sessionId: string, text: string): Promise<number> {
    const history = await server.request<{ data: Array<{ type: string; text?: string }> }>('GET', `/api/session/${sessionId}/message?limit=100`);
    return history.json?.data.filter((message) => message.type === 'user' && message.text === text).length ?? -1;
  }

  async function readNewestSummary(sessionId: string): Promise<string | undefined> {
    const history = await server.request<{ data: Array<{ type: string; summary?: string }> }>('GET', `/api/session/${sessionId}/message?limit=100`);
    const summaries = history.json?.data.filter((message) => message.type === 'compaction' && message.summary) ?? [];
    assert.equal(summaries.length, 1);
    return summaries[0].summary?.trim();
  }

  async function waitForResult(followed: { results: CompactionResult[] }): Promise<CompactionResult> {
    await waitUntil(() => followed.results.length > 0, 'the compaction result');
    await sleep(quietMs);
    assert.equal(followed.results.length, 1);
    return followed.results[0];
  }

  before(async () => {
    model = await startScriptedModel({ respond: (request) => respond?.(request) });
    plugin = createPluginFolder();
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      plugins: [plugin.directory],
      config: { compaction: compactionConfig },
    });
    folder = server.projects[0];
    await waitForPing(server, folder, () => true);
    adapter = createAdapter();
  });

  afterEach(async () => {
    model.releaseHanging();
    for (const created of adapters) await created.stopSessionAndWait(key);
    adapters.length = 0;
    outputs = [];
    isSelfReviewOn = true;
    respond = null;
    adapter = createAdapter();
  });

  after(async () => {
    await server?.stop();
    await model?.close();
    plugin?.remove();
  });

  test('`/compact` with an instruction streams the summary and succeeds; the plugin takes every call', async (context) => {
    const warnings = context.mock.method(console, 'warn');
    await startWithHistory();
    assert.equal(await adapter.checkHasCompactionResumeHook(key), true);
    const count = getCompactionRequests().length;
    model.enqueueCompaction({ kind: 'text', text: '## Objective\n- keep the plan of the story', chunks: 4, delayMs: 30 });
    const result = await waitForResult(compact('INSTRUCTION-LIVE'));

    assert.deepEqual(result, { ok: true, preTokens: null, postTokens: null });
    assert.equal(getSummaryText(), '## Objective\n- keep the plan of the story');
    const [request] = getCompactionRequests().slice(count);
    assert.ok(getPrompt(request).endsWith('INSTRUCTION-LIVE'), getPrompt(request).slice(-300));
    assert.ok(getPrompt(request).includes(compactionGapsStartMarker), 'the self-review is asked for while it is on');
    assert.equal(adapter.getOwnCompactionCount(key), 0);
    await waitForIdle();
    await runTurn('and after it');
    assert.deepEqual(warnings.mock.calls.map((call) => String(call.arguments[0])).filter((text) => text.includes('Charness plugin')), []);
  });

  test('`/compact_self_review` off reaches the plugin for a new, a changed and a forked session', async () => {
    const getAskedFor = async (): Promise<boolean> => {
      const count = getCompactionRequests().length;
      await runTurn('more of the story');
      assert.equal((await waitForResult(compact())).ok, true);
      await waitForIdle();
      return getPrompt(getCompactionRequests()[count]).includes(compactionGapsStartMarker);
    };

    isSelfReviewOn = false;
    await startWithHistory();
    assert.equal(await getAskedFor(), false, 'a new session');
    isSelfReviewOn = true;
    adapter.syncCompactSelfReview();
    assert.equal(await getAskedFor(), true, 'switched on');
    isSelfReviewOn = false;
    adapter.syncCompactSelfReview();
    assert.equal(await getAskedFor(), false, 'switched off');
    const source = adapter.getOpenCodeSessionId(key);
    await adapter.forkSession(key);
    assert.notEqual(adapter.getOpenCodeSessionId(key), source);
    assert.equal(await getAskedFor(), false, 'the fork');
  });

  test('asked while the server compacts by itself, it goes after that one with its instruction', async () => {
    await adapter.startSession(key, folder);
    await runTurn('a long story about the plan', overCeilingTokens);
    const sessionId = adapter.getOpenCodeSessionId(key) ?? '';
    const count = getCompactionRequests().length;
    model.enqueueCompaction({ kind: 'hang', text: '## Objective\n- the automatic one' });
    model.enqueue({ kind: 'text', text: 'after the compaction' });
    const from = server.events.events.length;
    adapter.sendInput(key, 'go on');
    await waitUntil(() => model.hangingCount() === 1, 'the automatic compaction runs');
    const followed = compact('INSTRUCTION-AFTER-AUTO');
    await sleep(quietMs);
    assert.deepEqual(followed.results, []);
    model.releaseHanging();

    assert.equal((await waitForResult(followed)).ok, true);
    assert.equal(countCompactionStarts(from, sessionId), 2);
    const prompts = getCompactionRequests().slice(count).map(getPrompt);
    assert.equal(prompts.filter((prompt) => prompt.includes('INSTRUCTION-AFTER-AUTO')).length, 1);
    assert.ok(prompts.at(-1)?.endsWith('INSTRUCTION-AFTER-AUTO'), 'the last one is ours');
    assert.equal(adapter.getOwnCompactionCount(key), 1, 'the server\'s own is counted, ours is not');
  });

  test('asked while another compaction is pending, it waits for that one and then asks for its own', async () => {
    const sessionId = await startWithHistory();
    model.enqueue({ kind: 'hang', text: 'working' });
    adapter.sendInput(key, 'work on it');
    await waitUntil(() => model.hangingCount() === 1, 'the turn runs');
    const from = server.events.events.length;
    const count = getCompactionRequests().length;
    const otherId = createAscendingId();
    assert.equal((await compactByRpc(sessionId, otherId, 'INSTRUCTION-OTHER')).output?.id, otherId);
    const followed = compact('INSTRUCTION-OURS');
    await sleep(quietMs);
    // What is said meanwhile is new for ours to compact after the other one.
    model.enqueue({ kind: 'text', text: 'and the answer to one more thing' });
    adapter.sendInput(key, 'one more thing');
    await sleep(quietMs);
    model.releaseHanging();

    assert.equal((await waitForResult(followed)).ok, true);
    assert.equal(countCompactionStarts(from, sessionId), 2);
    const prompts = getCompactionRequests().slice(count).map(getPrompt);
    assert.deepEqual([prompts[0]?.endsWith('INSTRUCTION-OTHER'), prompts.at(-1)?.endsWith('INSTRUCTION-OURS')], [true, true]);
  });

  test('a refused summary is tried twice more, then told once', async () => {
    const sessionId = await startWithHistory();
    const from = server.events.events.length;
    // The server or the plugin may ask more than once for one attempt: every summary request is refused.
    respond = (request) => (request.kind === 'compaction' ? refusedSummary : undefined);
    const result = await waitForResult(compact());

    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.error, /no summary today/);
    assert.equal(countCompactionStarts(from, sessionId), 3);
    assert.equal(outputs.filter((output) => output.text.includes('no summary today')).length, 0, 'the turn\'s failure is not told beside the reply');
  });

  test('with nothing new since the last compaction it says so at once', async () => {
    const sessionId = await startWithHistory();
    assert.equal((await waitForResult(compact())).ok, true);
    await waitForIdle();
    const from = server.events.events.length;
    const failed = () => server.events.events.slice(from).filter((event) => event.type === 'session.compaction.failed' && getEventSessionId(event) === sessionId);

    const result = await waitForResult(compact());
    assert.deepEqual(result, { ok: false, error: t('compact.failed', { reason: 'Nothing to compact yet' }) });
    assert.equal(failed().length, 1);
  });

  test('Esc stops it: the reply says stopped and nothing is asked again', async () => {
    const sessionId = await startWithHistory();
    const from = server.events.events.length;
    model.enqueueCompaction({ kind: 'hang' });
    const followed = compact();
    await waitUntil(() => model.hangingCount() === 1, 'it runs');
    adapter.sendEscape(key);

    const result = await waitForResult(followed);
    assert.deepEqual(result, { ok: false, error: t('compact.stopped') });
    await sleep(quietMs);
    assert.equal(countCompactionStarts(from, sessionId), 1);
  });

  /** `text` starts a turn of its own that ends in its own answer, and no compaction beside it. */
  async function assertAnswered(sessionId: string, text: string, compactionCount: number): Promise<void> {
    await waitUntil(() => outputs.some((output) => !output.meta.isCompactionSummary && output.text.includes(`answer to ${text}`)), `«${text}» is answered`);
    await waitForIdle();
    assert.equal(getCompactionRequests().length, compactionCount, 'the compaction that did not succeed is not run again');
    assert.equal(getTurnRequestsWith(text).length, 1);
    assert.equal(await countInHistory(sessionId, text), 1);
  }

  test('the message after a compaction Esc stopped is answered, written after the notice or at once', async () => {
    const sessionId = await startWithHistory();
    for (const [text, isWrittenAtOnce] of [['AFTER-THE-NOTICE', false], ['RIGHT-AFTER-ESC', true]] as const) {
      model.enqueueCompaction({ kind: 'hang' });
      const followed = compact();
      await waitUntil(() => model.hangingCount() === 1, 'it runs');
      const compactionCount = getCompactionRequests().length;
      model.enqueue({ kind: 'text', text: `answer to ${text}` });
      adapter.sendEscape(key);
      if (isWrittenAtOnce) adapter.sendInput(key, text);
      assert.deepEqual(await waitForResult(followed), { ok: false, error: t('compact.stopped') });
      if (!isWrittenAtOnce) adapter.sendInput(key, text);
      await assertAnswered(sessionId, text, compactionCount);
    }
  });

  test('the message after a refused compaction is answered', async () => {
    const sessionId = await startWithHistory();
    respond = (request) => (request.kind === 'compaction' ? refusedSummary : undefined);
    assert.equal((await waitForResult(compact())).ok, false);
    await waitForIdle();
    const compactionCount = getCompactionRequests().length;
    model.enqueue({ kind: 'text', text: 'answer to AFTER-THE-REFUSAL' });
    adapter.sendInput(key, 'AFTER-THE-REFUSAL');
    await assertAnswered(sessionId, 'AFTER-THE-REFUSAL', compactionCount);
  });

  test('asked during a turn that then fails, the compaction still runs, and the next message is answered', async () => {
    const sessionId = await startWithHistory();
    let isTurnFailing = false;
    respond = (request) => {
      if (request.kind !== 'primary' || !JSON.stringify(request.body.input).includes('WILL-FAIL') || isTurnFailing) return undefined;
      isTurnFailing = true;
      return { kind: 'error', status: 400, delayMs: turnBeforeFailureMs, body: { error: { message: 'no answer today', type: 'invalid_request_error' } } };
    };
    adapter.sendInput(key, 'WILL-FAIL');
    await waitUntil(() => isTurnFailing, 'the turn runs');
    const from = server.events.events.length;
    const followed = compact();
    assert.equal((await waitForResult(followed)).ok, true);
    assert.equal(countCompactionStarts(from, sessionId), 1, 'it is told as done because it was');
    await waitForIdle();
    const compactionCount = getCompactionRequests().length;
    model.enqueue({ kind: 'text', text: 'answer to AFTER-THE-FAILED-TURN' });
    adapter.sendInput(key, 'AFTER-THE-FAILED-TURN');
    await assertAnswered(sessionId, 'AFTER-THE-FAILED-TURN', compactionCount);
  });

  test('a message sent while the provider is overloaded and the compaction is tried again is answered', async () => {
    const sessionId = await startWithHistory();
    let refusals = 0;
    respond = (request) => {
      if (request.kind !== 'compaction' || refusals === overloadedAnswers) return undefined;
      refusals += 1;
      return { kind: 'error', status: 503, body: { error: { message: 'overloaded', type: 'server_error' } } };
    };
    const followed = compact();
    await waitUntil(() => refusals === 1, 'the provider refused once');
    model.enqueue({ kind: 'text', text: 'answer to WHILE-OVERLOADED' });
    adapter.sendInput(key, 'WHILE-OVERLOADED');
    const result = await waitForResult(followed);
    await waitUntil(() => outputs.some((output) => output.text.includes('answer to WHILE-OVERLOADED')), 'the message is answered');
    await waitForIdle();
    assert.deepEqual([result.ok, refusals], [true, overloadedAnswers]);
    assert.equal(await countInHistory(sessionId, 'WHILE-OVERLOADED'), 1);
  });

  test('a conversation closed during its compaction answers when it is resumed', async () => {
    const sessionId = await startWithHistory();
    model.enqueueCompaction({ kind: 'hang' });
    const followed = compact();
    await waitUntil(() => model.hangingCount() === 1, 'it runs');
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(await waitForResult(followed), { ok: false, error: t('compact.stopped') });

    await adapter.resumeSession(key, folder, sessionId);
    const compactionCount = getCompactionRequests().length;
    model.enqueue({ kind: 'text', text: 'answer to AFTER-THE-RESUME' });
    adapter.sendInput(key, 'AFTER-THE-RESUME');
    await assertAnswered(sessionId, 'AFTER-THE-RESUME', compactionCount);
  });

  test('a message and a note Esc set aside: the compaction starts neither, the next prompt brings both, once', async () => {
    const sessionId = await startWithHistory();
    await setAsideByEsc(sessionId, 'SET-ASIDE-MESSAGE', () => adapter.queueNoteIntoRunningTurn(key, 'SET-ASIDE-NOTE'));
    assert.equal((await waitForResult(compact())).ok, true);
    await waitForIdle();
    assert.equal(getTurnRequestsWith('SET-ASIDE').length, 0, 'nothing started by itself');

    await runTurn('NEXT-PROMPT');
    const [request, ...others] = getTurnRequestsWith('SET-ASIDE-MESSAGE');
    assert.deepEqual(others, []);
    const input = JSON.stringify(request?.body.input);
    assert.ok(input.indexOf('SET-ASIDE-MESSAGE') < input.indexOf('NEXT-PROMPT') && input.includes('SET-ASIDE-NOTE'), 'one request reads all three, the older first');
    assert.deepEqual([await countInHistory(sessionId, 'SET-ASIDE-MESSAGE'), await countInHistory(sessionId, 'SET-ASIDE-NOTE')], [1, 1]);
  });

  test('a message Esc set aside survives a bot that dies during the compaction, and still starts nothing', async () => {
    const sessionId = await startWithHistory();
    await setAsideByEsc(sessionId, 'KEPT-OVER-RESTART');
    model.enqueueCompaction({ kind: 'hang', text: '## Objective\n- held' });
    compact();
    await waitUntil(() => model.hangingCount() === 1, 'it runs');

    adapter = createAdapter();
    const recovered: CompactionResult[] = [];
    adapter.on('compactionRecovered', (_of: unknown, result: Promise<CompactionResult>) => void result.then((end) => recovered.push(end)));
    await adapter.resumeSession(key, folder, sessionId);
    model.releaseHanging();
    assert.equal((await waitForResult({ results: recovered })).ok, true);
    await waitForIdle();
    assert.equal(getTurnRequestsWith('KEPT-OVER-RESTART').length, 0);

    await runTurn('go on now');
    assert.equal(await countInHistory(sessionId, 'KEPT-OVER-RESTART'), 1);
    assert.ok(getTurnRequestsWith('KEPT-OVER-RESTART').length > 0);
  });

  test('Esc with a compaction and a message waiting: the compaction runs, the message stays aside', async () => {
    const sessionId = await startWithHistory();
    let followed: { results: CompactionResult[] } | null = null;
    await setAsideByEsc(sessionId, 'ASIDE-BESIDE-IT', async () => {
      followed = compact();
      await sleep(quietMs);
    });
    assert.ok(followed);
    assert.equal((await waitForResult(followed)).ok, true);
    await waitForIdle();
    assert.equal(getTurnRequestsWith('ASIDE-BESIDE-IT').length, 0);
    await runTurn('and further');
    assert.equal(await countInHistory(sessionId, 'ASIDE-BESIDE-IT'), 1);
  });

  test('a bot restarted while it runs tells its end once, and shows the whole summary', async () => {
    const sessionId = await startWithHistory();
    model.enqueueCompaction({ kind: 'hang', text: '## Objective\n- held' });
    compact('INSTRUCTION-RESTART');
    await waitUntil(() => model.hangingCount() === 1, 'it runs');

    adapter = createAdapter();
    const recovered: CompactionResult[] = [];
    adapter.on('compactionRecovered', (_of: unknown, result: Promise<CompactionResult>) => void result.then((end) => recovered.push(end)));
    await adapter.resumeSession(key, folder, sessionId);
    assert.equal(adapter.checkIsBusy(key), true);
    model.releaseHanging();

    assert.equal((await waitForResult({ results: recovered })).ok, true);
    await waitForIdle();
    assert.equal(getSummaryText().trim(), await readNewestSummary(sessionId), 'once: from the end the new bot heard');
  });

  test('a compaction that ended while the bot was down: told once, its summary from the history', async () => {
    const sessionId = await startWithHistory();
    model.enqueueCompaction({ kind: 'hang', text: '## Objective\n- held' });
    const followed = compact();
    await waitUntil(() => model.hangingCount() === 1, 'it runs');
    const saved = promptStore.loadCompaction(key);
    model.releaseHanging();
    await waitForResult(followed);
    const heard = getSummaryText();
    outputs = [];

    // The bot that died had not come to forget it.
    promptStore.saveCompaction(key, saved);
    adapter = createAdapter();
    const recovered: CompactionResult[] = [];
    adapter.on('compactionRecovered', (_of: unknown, result: Promise<CompactionResult>) => void result.then((end) => recovered.push(end)));
    await adapter.resumeSession(key, folder, sessionId);
    assert.equal((await waitForResult({ results: recovered })).ok, true);
    assert.ok(heard.trim().length > 0);
    assert.equal(getSummaryText(), heard, 'the history holds the words the events brought');
  });

  test('a server that crashes while it runs: asked again, one reply', async () => {
    await startWithHistory();
    model.enqueueCompaction({ kind: 'hang' });
    const followed = compact('INSTRUCTION-CRASH');
    await waitUntil(() => model.hangingCount() === 1, 'it runs');
    const count = getCompactionRequests().length;
    await server.kill();
    await server.restart();

    assert.equal((await waitForResult(followed)).ok, true);
    assert.ok(getPrompt(getCompactionRequests().at(-1)).endsWith('INSTRUCTION-CRASH'));
    assert.ok(getCompactionRequests().length > count, 'a summary was asked of the model again');
    await waitForIdle();
  });

  test('a server asked to stop while it runs: nobody stopped the compaction, it is asked again, one reply', async () => {
    const sessionId = await startWithHistory();
    model.enqueueCompaction({ kind: 'hang' });
    const followed = compact('INSTRUCTION-SIGTERM');
    await waitUntil(() => model.hangingCount() === 1, 'it runs');
    const stopped = String(promptStore.loadCompaction(key)?.id);
    await server.restart();

    assert.deepEqual(await waitForResult(followed), { ok: true, preTokens: null, postTokens: null });
    assert.ok(getPrompt(getCompactionRequests().at(-1)).endsWith('INSTRUCTION-SIGTERM'));
    const first = await server.request<{ data: { status?: string; error?: { type?: string } } }>('GET', `/api/session/${sessionId}/message/${stopped}`);
    assert.deepEqual([first.json?.data.status, first.json?.data.error?.type], ['failed', 'aborted'], 'precondition: the server wrote the end an Esc writes');
    await waitForIdle();
  });

  test('without the plugin `/compact` fails with one line that says so', async () => {
    const bare = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', model });
    try {
      const own = createAdapter(bare, { pluginRetry: { budgetMs: 1_000, delayMs: 100 } });
      adapter = own;
      await own.startSession(key, bare.projects[0]);
      assert.equal(await own.checkHasCompactionResumeHook(key), false);
      const result = await waitForResult(compact());
      assert.deepEqual(result, { ok: false, error: t('compact.failed', { reason: t('compact.pluginMissing') }) });
      await own.stopSessionAndWait(key);
    } finally {
      await bare.stop();
    }
  });
});
