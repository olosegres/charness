/**
 * @description Turns of the bot's OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`) on the REAL pinned binary, reached as an
 * operator's own server: the topic gets the thinking, the text, the tool lines and results (a failed tool and a non-zero exit too)
 * and nothing twice; a permission the server asks is allowed and the tool runs; a provider error the server retries posts one notice
 * and a refused request one error line; an interrupt ends the turn without a line; two topics of one folder each get only
 * their own; a sub-agent's text shows under `/subagent full`; an answer under way goes on after a
 * dropped stream with no word lost or twice, also when the provider then breaks it off, and is posted whole again by a restarted
 * bot; a turn that ends while a reconnect is being read stays ended.
 *
 * Nothing sent or answered is lost: an answer written while the stream was down is posted once; messages sent during a turn and a
 * POST sent twice run once; after a crash and after a restart of the server the cut reply is told lost once and the waiting
 * message runs once; a taken message id is replaced; Esc and `/c` leave a waiting message unrun until the next one. Sub-agents:
 * one that runs on keeps the topic working and its report's turn is shown; Esc stops two with the conversation; one outlives a
 * message sent during a provider retry; one that dies with its server is lost work, once.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, afterEach, before, describe, test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { OpenCodeV2Client, type OpenCodeV2Message } from '../../openCodeV2/client';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import { OpenCodeV2PromptStore } from '../../openCodeV2/promptStore';
import { getOpenCodePromptAction } from '../../openCodeV2/promptTracking';
import { t } from '../../i18n';
import type { OutboundHints } from '../../platform/outbound';
import type { SessionKey } from '../../sessionKey';
import type { AgentApiErrorClass, DisplayVerbosityMode, ThinkingEvent, ToolResultEvent } from '../../types';
import { getDefaultDisplayPrefs } from '../../utils/displayVerbosity';
import { createOpenCodeMessageId } from '../../utils/openCodeMessageId';
import { getTestDataDir } from '../testOwnedDirectory';
import { resolveOpenCodeV2Binary } from './binary';
import { getInputTexts, startScriptedModel, type CapturedModelRequest, type ScriptedModelServer, type ScriptedTurn } from './scriptedModel';
import { startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
/** For steps that take well under a second each: hundreds of times that, and still a failure within seconds. */
const shortStepTimeoutMs = 20_000;
/** Ending the conversations of one test takes milliseconds; one that does not end fails its own test only. */
const cleanupTimeoutMs = 30_000;
const waitStepMs = 50;
/** Longer than every batch window of the rendering. */
const quietMs = 1_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface TopicRecord {
  outputs: Array<{ text: string; meta: OutboundHints }>;
  statuses: string[];
  thinking: ThinkingEvent[];
  toolResults: ToolResultEvent[];
  errors: string[];
  /** Turns the adapter reported as failed or unanswered. */
  failures: Array<AgentApiErrorClass | 'noResponse'>;
}

describe('turns of the OpenCode 2 backend on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
  const otherKey = { platform: 'telegram', space: '-1001111111111', thread: '8' } as const;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  /** A test's own answers, by what each request carries; `undefined` leaves a request to the queue. */
  let respond: ((request: CapturedModelRequest) => ScriptedTurn | undefined) | null = null;
  let adapter: OpenCodeV2Adapter;
  let folder: string;
  let subagentMode: DisplayVerbosityMode;
  const adapters: OpenCodeV2Adapter[] = [];
  /** Lets go of what the test holds back ({@link createHold}). */
  const holdReleases = new Set<() => void>();
  const topics = new Map<string, TopicRecord>();

  const topic = (of: SessionKey = key): TopicRecord => {
    let record = topics.get(of.thread);
    if (!record) {
      record = { outputs: [], statuses: [], thinking: [], toolResults: [], errors: [], failures: [] };
      topics.set(of.thread, record);
    }
    return record;
  };
  const texts = (of: SessionKey = key) => topic(of).outputs.map((output) => output.text);

  async function waitUntil(check: () => boolean, label: string, timeoutMs = turnTimeoutMs): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}; outputs ${JSON.stringify(texts())}, statuses ${JSON.stringify(topic().statuses)}\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
  }

  /** The turn of the topic is over and everything of it has been posted. */
  async function waitForTurnEnd(of: SessionKey = key, timeoutMs = turnTimeoutMs): Promise<void> {
    await waitUntil(() => !adapter.checkIsBusy(of), 'the turn ends', timeoutMs);
    await sleep(quietMs);
  }

  /** Something the test holds back until `release`. The test's end lets go of it too: after a failure the clean-up would wait behind it. */
  function createHold(): { held: Promise<void>; release: () => void } {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    holdReleases.add(release);
    return { held, release };
  }

  /** The bot's adapter; one that a later one replaced (the bot restarted) records nothing more. */
  function createAdapter(): OpenCodeV2Adapter {
    const created = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { OPENCODE_PASSWORD: server.password } });
    adapters.push(created);
    const record = (of: SessionKey, note: (seen: TopicRecord) => void) => {
      if (created === adapter) note(topic(of));
    };
    created.setDisplayPrefsReader(() => ({ ...getDefaultDisplayPrefs(), subagent: subagentMode }));
    created.on('output', (of: SessionKey, text: string, meta: OutboundHints) => record(of, (seen) => seen.outputs.push({ text, meta })));
    created.on('status', (of: SessionKey, text: string) => record(of, (seen) => seen.statuses.push(text)));
    created.on('thinking', (of: SessionKey, event: ThinkingEvent) => record(of, (seen) => seen.thinking.push(event)));
    created.on('toolResult', (of: SessionKey, event: ToolResultEvent) => record(of, (seen) => seen.toolResults.push(event)));
    created.on('error', (of: SessionKey, error: Error) => record(of, (seen) => seen.errors.push(error.message)));
    created.on('apiError', (of: SessionKey, error: AgentApiErrorClass) => record(of, (seen) => seen.failures.push(error)));
    created.on('noResponse', (of: SessionKey) => record(of, (seen) => seen.failures.push('noResponse')));
    return created;
  }

  before(async () => {
    model = await startScriptedModel({ respond: (request) => respond?.(request) });
    // The binary asks for nothing by default; one rule that asks proves the answer.
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      config: { permissions: [{ action: 'external_directory', resource: '*', effect: 'ask' }] },
      model,
    });
    folder = server.projects[0];
    fs.writeFileSync(path.join(folder, 'a.txt'), 'the content of a\n');
    fs.writeFileSync(path.join(server.root, 'outside.txt'), 'the content outside\n');
    adapter = createAdapter();
  });

  afterEach(async () => {
    for (const release of holdReleases) release();
    holdReleases.clear();
    // First of all a bot for the next test: one whose conversation does not end would hold that test up as well.
    const used = adapters.splice(0);
    adapter = createAdapter();
    topics.clear();
    respond = null;
    for (const created of used) {
      await created.stopSessionAndWait(key);
      await created.stopSessionAndWait(otherKey);
      // What it still asks by itself would go on for minutes once the server is gone.
      created['server'].close();
    }
    server.model.releaseHanging();
  }, { timeout: cleanupTimeoutMs });

  after(async () => {
    await server?.stop();
    await model?.close();
  });

  async function start(of: SessionKey = key): Promise<void> {
    subagentMode = 'short';
    await adapter.startSession(of, folder);
  }

  test('thinking and text reach the topic, each once', async () => {
    await start();
    server.model.enqueue({ kind: 'text', reasoning: 'Let me think about it.', text: 'Hello there, this is the answer.', chunks: 3, delayMs: 50 });
    adapter.sendInput(key, 'say hello');
    await waitForTurnEnd();
    assert.equal(texts().join(''), 'Hello there, this is the answer.');
    assert.equal(topic().outputs.at(-1)?.meta.isFinal, true);
    assert.deepEqual(topic().thinking.filter((event) => event.phase === 'done').map((event) => event.text), ['Let me think about it.']);
    assert.equal(adapter.checkHasUnconsumedInput(key), false);
    assert.deepEqual(topic().errors, []);
  });

  test('a tool shows its line and its result; a failed one names its error', async () => {
    await start();
    // Lines that follow each other quickly replace one another, so the failure is the last call.
    server.model.enqueue(
      { kind: 'toolCall', text: 'Reading it.', name: 'read', input: { path: 'a.txt' } },
      { kind: 'toolCall', name: 'shell', input: { command: 'echo hi; false' } },
      { kind: 'toolCall', name: 'read', input: { path: 'missing.txt' } },
      { kind: 'text', text: 'All done.' },
    );
    adapter.sendInput(key, 'read the files');
    await waitForTurnEnd();
    assert.deepEqual(texts(), ['Reading it.', 'All done.']);
    assert.ok(topic().statuses.some((status) => status.startsWith('❌ read')), JSON.stringify(topic().statuses));
    const read = topic().toolResults.find((result) => result.tool === 'read');
    assert.equal(read?.title, 'a.txt');
    assert.match(read?.output ?? '', /the content of a/);
    const shell = topic().toolResults.find((result) => result.tool === 'shell');
    // The shell tool takes no description: its line names the command.
    assert.equal(shell?.title, 'echo hi; false');
    assert.match(shell?.output ?? '', /hi/);
    assert.match(shell?.output ?? '', /Exit code: 1/);
  });

  test('a permission the server asks is allowed, and the tool runs', async () => {
    await start();
    server.model.enqueue(
      { kind: 'toolCall', name: 'read', input: { path: path.join(server.root, 'outside.txt') } },
      { kind: 'text', text: 'Read outside.' },
    );
    const from = server.events.events.length;
    adapter.sendInput(key, 'read outside');
    await waitForTurnEnd();
    const seen = server.events.events.slice(from).map((event) => event.type);
    assert.ok(seen.includes('permission.asked'), 'the server asked');
    assert.match(topic().toolResults[0]?.output ?? '', /the content outside/);
    assert.deepEqual(texts(), ['Read outside.']);
  });

  test('a retried provider error posts one notice; a refused request posts one error line', async () => {
    await start();
    server.model.enqueue(
      { kind: 'error', status: 500, body: { error: { message: 'boom', type: 'server_error' } } },
      { kind: 'text', text: 'after the retry' },
    );
    adapter.sendInput(key, 'retry please');
    await waitForTurnEnd();
    assert.deepEqual(texts(), [t('apiRetry.openCodeRetryNotice', { minutes: 1, attempt: 1, detail: ': boom' }), 'after the retry']);
    server.model.enqueue({ kind: 'error', status: 400, body: { error: { message: 'bad request here', type: 'invalid_request_error' } } });
    adapter.sendInput(key, 'refused please');
    await waitForTurnEnd();
    assert.equal(texts().length, 3);
    assert.match(texts()[2], /^OpenCode error: .*bad request here/);
  });

  test('an interrupt ends the turn with no error line, and the next prompt runs', async () => {
    await start();
    server.model.enqueue({ kind: 'hang', text: 'partial words ' });
    adapter.sendInput(key, 'hang');
    await waitUntil(() => texts().join('').includes('partial words'), 'the first words');
    assert.equal(adapter.checkIsBusy(key), true);
    adapter.sendEscape(key);
    await waitForTurnEnd();
    assert.equal(texts().join('').trim(), 'partial words');
    server.model.enqueue({ kind: 'text', text: 'still here' });
    adapter.sendInput(key, 'are you there');
    await waitForTurnEnd();
    assert.equal(texts().at(-1), 'still here');
  });

  const slowAnswer = 'alpha bravo charlie delta echo foxtrot golf hotel india juliett';
  /** Each piece comes later than the bot's batch window, so the first is shown while the others are on their way. */
  const slowTurn = { kind: 'text' as const, text: slowAnswer, chunks: 6, delayMs: 600 };

  test('the bot restarts in the middle of an answer: the new one posts it whole, below the words already shown', async () => {
    await start();
    server.model.enqueue(slowTurn);
    adapter.sendInput(key, 'slowly');
    await waitUntil(() => texts().length > 0, 'the first words');
    const sessionId = adapter.getOpenCodeSessionId(key) ?? '';
    const shown = texts().join('');
    assert.ok(shown.length < slowAnswer.length && slowAnswer.startsWith(shown), shown);
    adapter = createAdapter();
    const countBefore = texts().length;
    await adapter.resumeSession(key, folder, sessionId);
    assert.equal(adapter.checkIsBusy(key), true, 'the turn goes on');
    await waitForTurnEnd();
    assert.deepEqual(texts().slice(countBefore), [slowAnswer]);
  });

  test('the stream drops in the middle of an answer: it goes on from there, no word lost or twice', async () => {
    await start();
    server.model.enqueue(slowTurn);
    adapter.sendInput(key, 'slowly again');
    await waitUntil(() => texts().length > 0, 'the first words');
    adapter['eventStream']?.['controller']?.abort();
    await waitForTurnEnd();
    assert.equal(texts().join(''), slowAnswer);
    assert.ok(texts().length > 1, 'the head was shown as it came');
  });

  // The words held after the drop come only with the text's end, so the server must send that end for a text it could not finish.
  test('the stream drops and then the provider breaks the answer off: every word it said is shown, then the error', async () => {
    await start();
    server.model.enqueue({
      ...slowTurn,
      kind: 'cut',
      lastChunk: { type: 'response.failed', response: { id: 'cut', error: { code: 'invalid_prompt', message: 'refused in the middle' } } },
    });
    adapter.sendInput(key, 'break off');
    await waitUntil(() => texts().length > 0, 'the first words');
    adapter['eventStream']?.['controller']?.abort();
    await waitForTurnEnd();
    assert.equal(texts().slice(0, -1).join(''), slowAnswer);
    assert.match(texts().at(-1) ?? '', /^OpenCode error: .*refused in the middle/);
  });

  test('a turn that ends while the bot reads what runs after a reconnect stays ended', async (context) => {
    await start();
    server.model.enqueue({ kind: 'hang', text: 'partial words ' });
    adapter.sendInput(key, 'hang');
    await waitUntil(() => texts().length > 0, 'the first words');
    const { held, release: releaseRead } = createHold();
    const { listInbox } = OpenCodeV2Client.prototype;
    const inboxReads = context.mock.method(OpenCodeV2Client.prototype, 'listInbox', async function readHeld(this: OpenCodeV2Client, sessionId: string) {
      await held;
      return listInbox.call(this, sessionId);
    });
    adapter['eventStream']?.['controller']?.abort();
    await waitUntil(() => inboxReads.mock.callCount() > 0, 'what runs is read, what waits is not');
    server.model.releaseHanging();
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    releaseRead();
    await sleep(quietMs);
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('two topics of one folder each get only their own turn', async () => {
    await start();
    await start(otherKey);
    assert.notEqual(adapter.getOpenCodeSessionId(key), adapter.getOpenCodeSessionId(otherKey));
    server.model.enqueue({ kind: 'text', text: 'answer of the first' });
    adapter.sendInput(key, 'first');
    await waitForTurnEnd();
    server.model.enqueue({ kind: 'text', text: 'answer of the second' });
    adapter.sendInput(otherKey, 'second');
    await waitForTurnEnd(otherKey);
    assert.deepEqual(texts(), ['answer of the first']);
    assert.deepEqual(texts(otherKey), ['answer of the second']);
  });

  test('a sub-agent\'s text shows under /subagent full', async () => {
    await start();
    subagentMode = 'full';
    // The sub-agent runs beside the turn that started it: the model answers by what each request carries.
    const answers = [
      { kind: 'toolCall' as const, name: 'subagent', input: { agent: 'general', description: 'child job', prompt: 'say the child words' } },
      { kind: 'text' as const, text: 'the same words for whoever asks', delayMs: 100 },
    ];
    server.model.enqueue(...answers, { kind: 'text', text: 'the same words for whoever asks' }, { kind: 'text', text: 'the same words for whoever asks' });
    adapter.sendInput(key, 'delegate it');
    await waitUntil(() => topic().outputs.some((output) => output.meta.isSubagent), 'the sub-agent\'s text');
    await waitForTurnEnd();
    assert.ok(topic().statuses.some((status) => status.includes('child job')), JSON.stringify(topic().statuses));
    assert.deepEqual(texts(), texts().map(() => 'the same words for whoever asks'));
    assert.ok(topic().outputs.some((output) => !output.meta.isSubagent), 'the parent\'s own answer');
  });

  // — Nothing is lost —

  const restartedNotice = () => t('openCodeServer.restartedSessionRestoredNotice');
  const countOf = (all: string[], text: string) => all.filter((entry) => entry === text).length;
  const primaryCalls = () => server.model.requests.filter((request) => request.kind === 'primary');
  /** How many times a text of the person stands in one model call. */
  const countInCall = (request: CapturedModelRequest | undefined, text: string) =>
    (request?.body.input ?? []).flatMap(getInputTexts).filter((entry) => entry.includes(text)).length;
  const getSavedRecords = () => new OpenCodeV2PromptStore(getTestDataDir()).load(key).records;

  async function checkIsServerRunningSomething(): Promise<boolean> {
    const active = await server.request<{ data: Record<string, unknown> }>('GET', '/api/session/active');
    return Object.keys(active.json?.data ?? {}).length > 0;
  }

  async function waitForIdleServer(): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    while (await checkIsServerRunningSomething()) {
      if (Date.now() > deadline) assert.fail('the server never went idle');
      await sleep(waitStepMs);
    }
  }

  /** Start a turn that stays on the model until released. */
  async function startHanging(text: string): Promise<string> {
    server.model.enqueue({ kind: 'hang', text: 'working on it ' });
    adapter.sendInput(key, text);
    await waitUntil(() => server.model.hangingCount() === 1 && texts().length > 0, 'the turn is on the model');
    return adapter.getOpenCodeSessionId(key) ?? '';
  }

  /** Send a message into the running turn: it waits in the server's inbox for the turn's next step. */
  async function sendWaiting(sessionId: string, text: string): Promise<void> {
    adapter.sendInput(key, text);
    const deadline = Date.now() + turnTimeoutMs;
    let isWaiting = false;
    while (!isWaiting) {
      if (Date.now() > deadline) assert.fail(`«${text}» never reached the inbox`);
      await sleep(waitStepMs);
      const inbox = await server.request<{ data: Array<{ payload?: { text?: string } }> }>('GET', `/api/session/${sessionId}/inbox`);
      isWaiting = inbox.json?.data.some((item) => item.payload?.text === text) ?? false;
    }
  }

  /** The bot's stream drops, and the bot cannot reach the server again until `held` is over. */
  function dropStream(context: TestContext, held: Promise<void>): void {
    const botServer = adapter['server'];
    const ensure = botServer.ensure.bind(botServer);
    context.mock.method(botServer, 'ensure', async () => {
      await held;
      return ensure();
    });
    adapter['eventStream']?.['controller']?.abort();
  }

  test('an answer written while the stream was down is posted when it is back, once', async (context) => {
    await start();
    server.model.enqueue({ kind: 'toolCall', name: 'read', input: { path: 'a.txt' }, thinkingMs: 2_000 }, { kind: 'text', text: 'written in the gap' });
    const callsBefore = primaryCalls().length;
    adapter.sendInput(key, 'while you are away');
    await waitUntil(() => primaryCalls().length > callsBefore, 'the model is asked');
    const { held, release } = createHold();
    dropStream(context, held);
    await waitForIdleServer();
    assert.deepEqual(texts(), []);
    release();
    await waitUntil(() => texts().includes('written in the gap'), 'the missed answer');
    await sleep(quietMs);
    assert.deepEqual(texts(), ['written in the gap']);
    assert.deepEqual(getSavedRecords(), []);
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('two messages sent during one turn are each taken in once', async () => {
    await start();
    const sessionId = await startHanging('the first');
    await sendWaiting(sessionId, 'the second');
    await sendWaiting(sessionId, 'the third');
    server.model.enqueue({ kind: 'text', text: 'all three' });
    server.model.releaseHanging();
    await waitForTurnEnd();
    const last = primaryCalls().at(-1);
    for (const text of ['the first', 'the second', 'the third']) assert.equal(countInCall(last, text), 1, text);
    assert.deepEqual(getSavedRecords(), []);
    assert.deepEqual(topic().failures, []);
  });

  for (const moment of ['as it is taken in', 'as it is handed to the model'] as const) {
    test(`the stream drops ${moment}: the message runs once and is answered once`, async (context) => {
      await start();
      const heard: string[] = [];
      const { held, release } = createHold();
      let isCut = false;
      const drop = () => {
        isCut = true;
        dropStream(context, held);
      };
      const handleEvent = adapter['handleEvent'].bind(adapter);
      adapter['handleEvent'] = (event) => {
        const { type } = Object(event);
        if (type === 'server.connected') isCut = false;
        // The cut comes right ahead of the frame that says so.
        if (moment === 'as it is handed to the model' && type === 'session.inbox.delivered') drop();
        // Frames that came in one piece with that one are handed on even now; a stream that was cut there brings none of them.
        if (isCut) return;
        heard.push(type);
        handleEvent(event);
      };
      const { prompt } = OpenCodeV2Client.prototype;
      context.mock.method(OpenCodeV2Client.prototype, 'prompt', function dropStream(this: OpenCodeV2Client, ...args: Parameters<typeof prompt>) {
        if (moment === 'as it is taken in') drop();
        return prompt.apply(this, args);
      });
      server.model.enqueue({ kind: 'hang', text: 'heard you' });
      const callsBefore = primaryCalls().length;
      adapter.sendInput(key, 'through the gap');
      await waitUntil(() => server.model.hangingCount() === 1, 'the message is on the model', shortStepTimeoutMs);
      // The bot may hear that a message is handed over only after the model was called.
      await waitUntil(() => adapter['eventStream']?.['isConnected'] === false, 'precondition: the stream is down', shortStepTimeoutMs);
      assert.deepEqual(heard.filter((type) => type === 'session.inbox.delivered'), [], 'precondition: the bot did not hear that it was handed over');
      assert.equal(heard.includes('session.inbox.enqueued'), moment === 'as it is handed to the model', 'precondition: when the stream dropped');

      release();
      await waitUntil(() => heard.includes('server.connected'), 'the stream is back', shortStepTimeoutMs);
      server.model.releaseHanging();
      await waitUntil(() => texts().includes('heard you'), 'the answer', shortStepTimeoutMs);
      await waitForTurnEnd(key, shortStepTimeoutMs);
      assert.equal(primaryCalls().length - callsBefore, 1);
      assert.equal(countInCall(primaryCalls().at(-1), 'through the gap'), 1);
      assert.deepEqual(texts(), ['heard you']);
      assert.deepEqual(getSavedRecords(), []);
      assert.deepEqual(topic().failures, []);
    });
  }

  test('a conversation put to sleep with a message waiting: nothing runs it until the next one, which takes it along', async () => {
    await start();
    const sessionId = await startHanging('cut by the sleep');
    await sendWaiting(sessionId, 'sent before the sleep');
    await adapter.stopSessionForResume(key);
    server.model.releaseHanging();
    await waitForIdleServer();
    await adapter.resumeSession(key, folder, sessionId);
    const callsBefore = primaryCalls().length;
    await sleep(quietMs);
    assert.equal(primaryCalls().length, callsBefore, 'the resume starts nothing');
    server.model.enqueue({ kind: 'text', text: 'both read' });
    adapter.sendInput(key, 'sent after the sleep');
    await waitUntil(() => texts().includes('both read'), 'the answer');
    await waitForTurnEnd();
    assert.equal(primaryCalls().length - callsBefore, 1);
    for (const text of ['sent before the sleep', 'sent after the sleep']) assert.equal(countInCall(primaryCalls().at(-1), text), 1, text);
    assert.deepEqual(getSavedRecords(), []);
  });

  test('a refused call is in the history with its model and its error, as a check after a gap reads them', async () => {
    await start();
    server.model.enqueue({ kind: 'error', status: 429, body: { error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } } });
    adapter.sendInput(key, 'over the limit');
    const [record] = getSavedRecords();
    await waitUntil(() => topic().failures.length === 1, 'the limit is reported');
    await waitForTurnEnd();
    const history = await server.request<{ data: OpenCodeV2Message[] }>('GET', `/api/session/${record.sessionId}/message?limit=50&order=desc`);
    const action = getOpenCodePromptAction(record, { inboxIds: new Set(), isSessionActive: false, historyIds: new Set([record.messageId]), messages: history.json?.data ?? [] });
    assert.ok(action.kind === 'over', JSON.stringify(history.json?.data).slice(0, 2000));
    assert.equal(action.outcome, 'failed');
    assert.equal(action.error?.type, 'provider.quota');
    assert.equal(action.model, adapter['sessions'].values().next().value?.stepModel);
    assert.ok(action.model);
  });

  test('a prompt posted twice, as after a lost answer, runs once', async (context) => {
    await start();
    const { prompt } = OpenCodeV2Client.prototype;
    context.mock.method(OpenCodeV2Client.prototype, 'prompt', async function postTwice(this: OpenCodeV2Client, ...args: Parameters<typeof prompt>) {
      await prompt.apply(this, args);
      return prompt.apply(this, args);
    });
    server.model.enqueue({ kind: 'text', text: 'once' });
    const callsBefore = primaryCalls().length;
    adapter.sendInput(key, 'say it once');
    await waitForTurnEnd();
    await sleep(quietMs);
    assert.equal(primaryCalls().length - callsBefore, 1);
    assert.equal(countInCall(primaryCalls().at(-1), 'say it once'), 1);
    assert.deepEqual(texts(), ['once']);
  });

  for (const death of ['kill', 'restart'] as const) {
    test(`the server ${death === 'kill' ? 'is killed' : 'is stopped'} in a turn with a message waiting: the reply is told lost once, the message runs once`, async () => {
      await start();
      const sessionId = await startHanging('cut off');
      await sendWaiting(sessionId, 'still to do');
      const callsBefore = primaryCalls().length;
      server.model.enqueue({ kind: 'text', text: 'done after the restart' });
      if (death === 'kill') await server.kill();
      await server.restart();
      await waitUntil(() => texts().includes('done after the restart'), 'the waiting message runs');
      await waitForTurnEnd();
      assert.equal(countOf(texts(), restartedNotice()), 1, JSON.stringify(texts()));
      assert.equal(primaryCalls().length - callsBefore, 1, 'the cut turn is not run again');
      assert.equal(countInCall(primaryCalls().at(-1), 'still to do'), 1);
      assert.deepEqual(getSavedRecords(), []);
    });
  }

  test('a bot that restarts after the turn ended does not run it again', async () => {
    await start();
    const callsBefore = primaryCalls().length;
    const sessionId = await startHanging('finish this');
    // The old bot hears nothing more; the turn ends while there is none.
    adapter['eventStream']?.close();
    server.model.releaseHanging();
    await waitForIdleServer();
    assert.equal(getSavedRecords().length, 1, 'the prompt is still on the books');
    adapter = createAdapter();
    await adapter.resumeSession(key, folder, sessionId);
    await sleep(quietMs);
    assert.equal(primaryCalls().length - callsBefore, 1);
    assert.deepEqual(getSavedRecords(), []);
  });

  test('a saved prompt whose id another conversation holds goes out once under a new one', async () => {
    await start();
    await start(otherKey);
    const sessionId = adapter.getOpenCodeSessionId(key) ?? '';
    const otherSessionId = adapter.getOpenCodeSessionId(otherKey) ?? '';
    await adapter.stopSessionAndWait(key);
    const messageId = createOpenCodeMessageId(null);
    await server.request('POST', `/api/session/${otherSessionId}/prompt`, { id: messageId, text: 'someone else\'s', resume: false });
    new OpenCodeV2PromptStore(getTestDataDir()).save(key, { records: [{ sessionId, messageId, text: 'my own words', isParked: false, isNote: false, isFromPerson: true }], runningChildren: [] });
    server.model.enqueue({ kind: 'text', text: 'heard you' });
    const callsBefore = primaryCalls().length;
    await adapter.resumeSession(key, folder, sessionId);
    await waitUntil(() => texts().includes('heard you'), 'the answer');
    await waitForTurnEnd();
    assert.equal(primaryCalls().length - callsBefore, 1);
    assert.equal(countInCall(primaryCalls().at(-1), 'my own words'), 1);
    assert.equal(countInCall(primaryCalls().at(-1), 'someone else'), 0);
  });

  for (const stop of ['Esc', '/c'] as const) {
    test(`${stop} with a message waiting: it does not run, also after a bot restart, and the next message takes it along`, async () => {
      await start();
      const sessionId = await startHanging('long work');
      await sendWaiting(sessionId, 'left waiting');
      const callsBefore = primaryCalls().length;
      if (stop === 'Esc') adapter.sendEscape(key);
      else adapter.sendSignal(key, 'SIGINT');
      await waitForTurnEnd();
      await waitForIdleServer();
      assert.equal(primaryCalls().length, callsBefore);
      assert.equal(adapter.checkIsWorking(key), false);
      adapter = createAdapter();
      await adapter.resumeSession(key, folder, sessionId);
      await sleep(quietMs);
      assert.equal(primaryCalls().length, callsBefore);
      assert.equal(adapter.checkIsBusy(key), false);
      server.model.enqueue({ kind: 'text', text: 'both now' });
      adapter.sendInput(key, 'and now');
      await waitForTurnEnd();
      assert.equal(countInCall(primaryCalls().at(-1), 'left waiting'), 1);
      assert.equal(countInCall(primaryCalls().at(-1), 'and now'), 1);
    });
  }

  // — Sub-agents —

  const delegate = (job: string): ScriptedTurn => ({ kind: 'toolCall', name: 'subagent', input: { agent: 'general', description: job, prompt: `do the ${job}` } });

  /**
   * The conversation delegates `jobs` and ends its turn; each sub-agent stays on the model until released. `parent` answers
   * the conversation's own calls after the delegating ones.
   */
  async function startDelegating(jobs: string[], parent: () => ScriptedTurn = () => ({ kind: 'text', text: 'waiting for them' })): Promise<string> {
    await start();
    const sessionId = adapter.getOpenCodeSessionId(key) ?? '';
    const pending = jobs.map(delegate);
    respond = (request) => {
      if (request.kind !== 'primary') return undefined;
      if (request.headers['x-opencode-session-id'] !== sessionId) return { kind: 'hang', text: 'child words ' };
      return pending.shift() ?? parent();
    };
    adapter.sendInput(key, 'delegate it');
    await waitUntil(() => server.model.hangingCount() === jobs.length && !adapter.checkIsBusy(key), 'the sub-agents run on alone');
    await sleep(quietMs);
    return sessionId;
  }

  test('a sub-agent that runs on keeps the topic working, and the turn its report starts is shown', async () => {
    let parentText = 'waiting for them';
    await startDelegating(['count'], () => ({ kind: 'text', text: parentText }));
    assert.equal(adapter.checkIsWorking(key), true);
    assert.deepEqual(adapter.getBackgroundWorkSignals(key), [{ kind: 'backgroundTasks', count: 1 }]);
    parentText = 'the report is in';
    server.model.releaseHanging();
    await waitUntil(() => texts().includes('the report is in'), 'the report\'s turn');
    await waitForTurnEnd();
    assert.equal(countOf(texts(), 'the report is in'), 1);
    assert.deepEqual(topic().failures, []);
    assert.deepEqual(getSavedRecords(), []);
    assert.equal(adapter.takeLostWork(key), null);
  });

  test('Esc with two sub-agents running: nothing runs afterwards, at most one call reaches the model', async () => {
    let parentTurn: ScriptedTurn = { kind: 'text', text: 'waiting for them' };
    await startDelegating(['first job', 'second job'], () => parentTurn);
    // A model takes a while: a report that comes meanwhile joins the turn the first one started.
    parentTurn = { kind: 'hang' };
    const callsBefore = primaryCalls().length;
    adapter.sendEscape(key);
    await waitUntil(() => server.model.hangingCount() === 0, 'the sub-agents and the conversation are stopped');
    await waitForIdleServer();
    await sleep(5_000);
    assert.equal(await checkIsServerRunningSomething(), false);
    assert.ok(primaryCalls().length - callsBefore <= 1, `${primaryCalls().length - callsBefore} calls`);
    assert.equal(adapter.checkIsBusy(key), false);
    assert.equal(adapter.getBackgroundWorkSignals(key).some((signal) => signal.kind === 'backgroundTasks'), false);
  });

  test('a message during a provider retry leaves the sub-agent running, and it finishes', async () => {
    let parentTurn: ScriptedTurn = { kind: 'text', text: 'waiting for it' };
    await startDelegating(['slow job'], () => parentTurn);
    parentTurn = { kind: 'error', status: 500, headers: { 'retry-after': '60' }, body: { error: { message: 'boom', type: 'server_error' } } };
    adapter.sendInput(key, 'meanwhile');
    await waitUntil(() => adapter['sessions'].values().next().value?.retry.isWaiting === true, 'the provider is being retried');
    parentTurn = { kind: 'text', text: 'here instead' };
    adapter.sendInput(key, 'never mind');
    await waitUntil(() => texts().includes('here instead'), 'the next message is answered');
    assert.equal(server.model.hangingCount(), 1, 'the sub-agent is still on the model');
    parentTurn = { kind: 'text', text: 'the report is in' };
    server.model.releaseHanging();
    await waitUntil(() => texts().includes('the report is in'), 'the report\'s turn');
  });

  for (const death of ['kill', 'restart'] as const) {
    test(`a sub-agent that dies with its server (${death}) is lost work, once`, async () => {
      await startDelegating(['doomed job']);
      let startedCount = 0;
      adapter.on('started', () => {
        startedCount += 1;
      });
      if (death === 'kill') await server.kill();
      await server.restart();
      await waitUntil(() => startedCount === 1, 'the loss is announced');
      assert.deepEqual(adapter.takeLostWork(key)?.backgroundTasks.map((task) => task.description.length > 0), [true]);
      assert.equal(adapter.takeLostWork(key), null);
      assert.equal(adapter.checkIsWorking(key), false);
    });
  }
});
