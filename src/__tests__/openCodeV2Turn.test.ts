/**
 * @description A turn of the OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`, `turnRenderer.ts`, `eventStream.ts`): a
 * session is started, a prompt goes in, and what the server's events show reaches the topic as the bot's events — text,
 * thinking, tool lines and results, errors — with permissions allowed, calls in order, sub-agents and a dropped stream.
 * Against the fake server, reached as an operator's own; the same on the real binary: `openCodeV2Harness/openCodeV2TurnLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { t } from '../i18n';
import { OpenCodeV2Client } from '../openCodeV2/client';
import { OpenCodeV2Adapter, type OpenCodeV2AdapterOptions } from '../openCodeV2/openCodeV2Adapter';
import type { OpenCodePromptRecord } from '../openCodeV2/promptTracking';
import { createOpenCodeV2Server, type OpenCodeV2ServerOptions } from '../openCodeV2/openCodeV2Server';
import { OpenCodeV2PromptStore } from '../openCodeV2/promptStore';
import { configureSchedulerMcpInjection, resetSchedulerMcpInjection } from '../scheduler/injection';
import { midTurnAnswerReminderPrompt } from '../utils/midTurnAnswerWatch';
import type { OutboundHints } from '../platform/outbound';
import type { SessionKey } from '../sessionKey';
import type { AgentApiErrorClass, DisplayVerbosityMode, SubagentStatusEvent, ThinkingEvent, ToolResultEvent } from '../types';
import { getDefaultDisplayPrefs } from '../utils/displayVerbosity';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';
import { getTestDataDir } from './testOwnedDirectory';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-turn-'));
const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
const otherKey = { platform: 'telegram', space: '-1001111111111', thread: '8' } as const;
const thirdKey = { platform: 'telegram', space: '-1001111111111', thread: '9' } as const;
const password = 'pw';
const waitStepMs = 10;
const waitLimitMs = 5_000;
/** Longer than every batch window of the rendering, so nothing is still held back after it. */
const quietMs = 700;
/** The bot has seen the end of its stream, and its next try (500 ms later) is still ahead. */
const dropNoticeMs = 100;
const toolServerWaitMs = 600;
const lostConfirmDelayMs = 50;
/** The first wait before what failed is tried again. */
const resyncRetryDelayMs = 30;
const botToolServerName = 'charness';
/** The bot's environment: the person's own variables beside the bot's secrets. */
const botEnvironment = {
  XDG_CONFIG_HOME: '/home/user/.config',
  TMPDIR: '/tmp/user',
  TELEGRAM_BOT_TOKEN: 'bot-token',
  OPENCODE_PASSWORD: password,
  OPENCODE_SERVER_PASSWORD: 'server-password',
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + waitLimitMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`did not happen: ${label}`);
    await sleep(waitStepMs);
  }
}

/** What the adapter told the bot, in order. */
interface Recorded {
  outputs: Array<{ thread: string; text: string; meta: OutboundHints }>;
  statuses: string[];
  thinking: ThinkingEvent[];
  toolResults: ToolResultEvent[];
  errors: string[];
  /** Outputs and statuses as one sequence. */
  posts: string[];
  /** The running sub-agents' status line, each time it was set or taken down. */
  subagentLines: SubagentStatusEvent[];
}

describe('a turn on OpenCode 2', () => {
  let fake: FakeOpenCodeV2Server;
  let adapter: OpenCodeV2Adapter;
  let seen: Recorded;
  let subagentMode: DisplayVerbosityMode;

  let toolServerPort = 4001;

  before(async () => {
    fake = await startFakeOpenCodeV2Server({ password });
  });

  after(async () => {
    resetSchedulerMcpInjection();
    await fake?.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  /** What still holds answers of the fake back; let go after a test, so a failed one holds up nothing. */
  const heldReleases: Array<() => void> = [];
  function hold(release: () => void): () => void {
    heldReleases.push(release);
    return release;
  }

  afterEach(async () => {
    for (const release of heldReleases.splice(0)) release();
    for (const topic of [key, otherKey, thirdKey]) await adapter.stopSessionAndWait(topic);
    fake.activeSessionIds.clear();
    fake.permissions.clear();
    fake.inbox.length = 0;
    fake.toolServers.clear();
    announcedParts.clear();
    fake.setToolServerStatus('connected');
    resetSchedulerMcpInjection();
  });

  async function start(topic: SessionKey = key, args?: string): Promise<string> {
    await adapter.startSession(topic, folder, args);
    const sessionId = adapter.getOpenCodeSessionId(topic);
    assert.ok(sessionId);
    return sessionId;
  }

  function createAdapter(options: OpenCodeV2AdapterOptions = {}): OpenCodeV2Adapter {
    const created = new OpenCodeV2Adapter({ externalUrl: fake.url, env: botEnvironment, toolServerWaitMs, lostConfirmDelayMs, resyncRetryDelayMs, ...options });
    seen = { outputs: [], statuses: [], thinking: [], toolResults: [], errors: [], posts: [], subagentLines: [] };
    subagentMode = 'short';
    created.setDisplayPrefsReader(() => ({ ...getDefaultDisplayPrefs(), subagent: subagentMode }));
    created.on('output', (topic: SessionKey, text: string, meta: OutboundHints) => {
      seen.outputs.push({ thread: topic.thread, text, meta });
      seen.posts.push(text);
    });
    created.on('status', (_topic: SessionKey, text: string) => {
      seen.statuses.push(text);
      seen.posts.push(text);
    });
    created.on('thinking', (_topic: SessionKey, event: ThinkingEvent) => seen.thinking.push(event));
    created.on('toolResult', (_topic: SessionKey, event: ToolResultEvent) => seen.toolResults.push(event));
    created.on('error', (_topic: SessionKey, error: Error) => seen.errors.push(error.message));
    created.on('subagentStatus', (_topic: SessionKey, event: SubagentStatusEvent) => seen.subagentLines.push(event));
    return created;
  }

  const emit = (type: string, sessionID: string, data: Record<string, unknown> = {}) => fake.emit(type, { sessionID, ...data });
  const step = (sessionID: string, assistantMessageID: string, type: string, data: Record<string, unknown> = {}) => emit(type, sessionID, { assistantMessageID, ...data });
  /** The parts already announced, as the server announces each before its first words. */
  const announcedParts = new Set<string>();
  function addWords(sessionID: string, message: string, kind: 'text' | 'reasoning', delta: string): void {
    const part = `${sessionID} ${message} ${kind}`;
    if (!announcedParts.has(part)) step(sessionID, message, `session.${kind}.started`, { ordinal: 0 });
    announcedParts.add(part);
    step(sessionID, message, `session.${kind}.delta`, { ordinal: 0, delta });
  }
  const say = (sessionID: string, message: string, text: string) => addWords(sessionID, message, 'text', text);
  const think = (sessionID: string, message: string, text: string) => addWords(sessionID, message, 'reasoning', text);
  const prompts = () => fake.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/prompt'));

  /** The server takes the waiting prompt into a turn. */
  async function deliver(sessionId: string, text: string): Promise<void> {
    await waitUntil(() => fake.inbox.some((item) => item.text === text), `the prompt «${text}» reaches the server`);
    const item = fake.inbox.splice(fake.inbox.findIndex((entry) => entry.text === text), 1)[0];
    fake.activeSessionIds.add(sessionId);
    emit('session.execution.started', sessionId);
    emit('session.inbox.delivered', sessionId, { inboxID: item.id });
  }

  const endTurn = (sessionId: string, how: 'succeeded' | 'failed' | 'interrupted' = 'succeeded', data: Record<string, unknown> = {}) => {
    fake.activeSessionIds.delete(sessionId);
    emit(`session.execution.${how}`, sessionId, data);
  };

  test('a start creates a session of the folder without a title, reports it, and sends the text typed with the command', async () => {
    adapter = createAdapter();
    let startedCount = 0;
    adapter.on('started', () => {
      startedCount += 1;
    });
    const sessionId = await start(key, 'fix the build');
    assert.equal(startedCount, 1);
    assert.equal(adapter.isStartTextTakenOnFreshStart, true);
    assert.equal(adapter.checkIsActive(key), true);
    assert.deepEqual(fake.sessions.at(-1), { id: sessionId, directory: folder, created: fake.sessions.at(-1)?.created, model: { providerID: 'openai', id: 'gpt-5.4', variant: 'low' } });
    await waitUntil(() => prompts().some((request) => request.path === `/api/session/${sessionId}/prompt`), 'the first prompt');
    assert.equal(fake.inbox[0].text, 'fix the build');
  });

  test('text and thinking reach the topic, the last tail marked final, and the turn is busy until it ends', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'hi');
    assert.equal(adapter.checkIsBusy(key), true);
    assert.equal(adapter.checkHasUnconsumedInput(key), true);
    await deliver(sessionId, 'hi');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    assert.equal(adapter.checkIsBusy(key), true);
    think(sessionId, 'msg_a1', 'Let me ');
    step(sessionId, 'msg_a1', 'session.reasoning.ended', { ordinal: 0, text: 'Let me think.' });
    say(sessionId, 'msg_a1', 'Hello ');
    await waitUntil(() => seen.outputs.length === 1, 'the first tail');
    say(sessionId, 'msg_a1', 'there');
    // The delta of « you» is lost: the end of the part brings the whole text.
    step(sessionId, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'Hello there, you' });
    step(sessionId, 'msg_a1', 'session.step.ended', { finish: 'stop' });
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.outputs.map((output) => [output.text, output.meta.isContinuation, output.meta.isFinal]), [
      ['Hello ', false, false],
      ['there, you', true, true],
    ]);
    assert.deepEqual(seen.thinking.map((event) => [event.phase, event.text]), [['done', 'Let me think.']]);
  });

  /** What the topic reads of the turn's text. */
  const getShownText = () => seen.outputs.map((output) => output.text).join('');
  const getShownThoughts = () => seen.thinking.filter((event) => event.phase === 'done').map((event) => event.text);

  /** The stream drops and is open again, the bot having read what runs. */
  async function reconnect(sessionId: string): Promise<void> {
    const reads = () => fake.requests.filter((request) => request.path === `/api/session/${sessionId}/permission`).length;
    const before = reads();
    fake.dropStreams();
    await waitUntil(() => reads() > before && fake.countStreams() === 1, 'the reconnect');
  }

  test('a bot restarted in the middle of a text or a thought posts each whole when it ends, with its first words again', async () => {
    adapter = createAdapter();
    const session = { id: 'ses_midpart', directory: folder, created: Date.now() };
    fake.sessions.push(session);
    fake.activeSessionIds.add(session.id);
    await adapter.resumeSession(key, folder, session.id);
    step(session.id, 'msg_a1', 'session.reasoning.delta', { ordinal: 0, delta: 'about it.' });
    await sleep(quietMs);
    assert.deepEqual(seen.thinking, [], 'a thought without its head is held');
    step(session.id, 'msg_a1', 'session.reasoning.ended', { ordinal: 0, text: 'Let me think about it.' });
    step(session.id, 'msg_a1', 'session.text.delta', { ordinal: 0, delta: 'ef' });
    await sleep(quietMs);
    assert.equal(getShownText(), '', 'a text without its head is held');
    step(session.id, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'abcdef' });
    say(session.id, 'msg_a2', 'Next.');
    endTurn(session.id);
    await waitUntil(() => seen.outputs.length === 2, 'both texts');
    assert.deepEqual(seen.outputs.map((output) => output.text), ['abcdef', 'Next.']);
    assert.deepEqual(getShownThoughts(), ['Let me think about it.']);
  });

  test('a stream that drops in the middle of a text goes on from the drop when the text ends', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'long');
    await deliver(sessionId, 'long');
    say(sessionId, 'msg_a1', 'ab');
    await waitUntil(() => getShownText() === 'ab', 'the head');
    await reconnect(sessionId);
    say(sessionId, 'msg_a1', 'ef');
    await sleep(quietMs);
    assert.equal(getShownText(), 'ab', 'words after the gap are held');
    step(sessionId, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'abcdef' });
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.outputs.map((output) => [output.text, output.meta.isContinuation]), [['ab', false], ['cdef', true]]);
  });

  test('a stream that drops in the middle of a thought shows the thought whole', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'think');
    await deliver(sessionId, 'think');
    think(sessionId, 'msg_a1', 'one ');
    await waitUntil(() => seen.thinking.length === 1, 'the head');
    await reconnect(sessionId);
    think(sessionId, 'msg_a1', 'three');
    step(sessionId, 'msg_a1', 'session.reasoning.ended', { ordinal: 0, text: 'one two three' });
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.thinking.map((event) => [event.phase, event.text]), [['live', 'one '], ['done', 'one two three']]);
  });

  test('a thought is over at a tool call, though its own end was missed', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'look');
    await deliver(sessionId, 'look');
    think(sessionId, 'msg_a1', 'Reading first.');
    step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'read' });
    await waitUntil(() => seen.statuses.length === 1, 'the tool line');
    assert.deepEqual(getShownThoughts(), ['Reading first.']);
  });

  const countSubagents = () => adapter.getBackgroundWorkSignals(key).reduce((count, signal) => (signal.kind === 'backgroundTasks' ? count + signal.count : count), 0);

  test('a sub-agent still at work when the turn that started it ends keeps its text and its tool\'s name', async () => {
    adapter = createAdapter();
    subagentMode = 'full';
    const sessionId = await start();
    adapter.sendInput(key, 'delegate');
    await deliver(sessionId, 'delegate');
    emit('session.created', 'ses_child4', { parentID: sessionId, location: { directory: folder } });
    emit('session.execution.started', 'ses_child4');
    say('ses_child4', 'msg_c1', 'seven ');
    step('ses_child4', 'msg_c1', 'session.tool.input.started', { id: 'call_c1', name: 'grep' });
    await waitUntil(() => seen.outputs.length === 1 && seen.statuses.length === 1, 'the head');
    endTurn(sessionId);
    step('ses_child4', 'msg_c1', 'session.tool.success', { id: 'call_c1', content: [] });
    step('ses_child4', 'msg_c1', 'session.text.ended', { ordinal: 0, text: 'seven files' });
    emit('session.execution.succeeded', 'ses_child4');
    await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
    await waitUntil(() => seen.statuses.length === 2, 'the tool line');
    assert.deepEqual(seen.outputs.map((output) => output.text), ['seven ', 'files']);
    assert.equal(seen.statuses[1], '✅ grep');
  });

  test('/subagent full chosen in the middle of a sub-agent\'s text shows that text whole, once', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    emit('session.created', 'ses_child5', { parentID: sessionId, location: { directory: folder } });
    emit('session.execution.started', 'ses_child5');
    say('ses_child5', 'msg_c1', 'seven ');
    await sleep(quietMs);
    subagentMode = 'full';
    say('ses_child5', 'msg_c1', 'files');
    step('ses_child5', 'msg_c1', 'session.text.ended', { ordinal: 0, text: 'seven files' });
    emit('session.execution.succeeded', 'ses_child5');
    await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
    assert.deepEqual(seen.outputs.map((output) => output.text), ['seven files']);
  });

  test('a tool without a description is named by what it was given: the command\'s first line, the address, the query', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'run it');
    await deliver(sessionId, 'run it');
    const calls: Array<[string, Record<string, string>]> = [
      ['shell', { command: 'export API_TOKEN=abc123secret\nyarn test' }],
      ['shell', { command: `yarn test ${'--verbose '.repeat(20)}` }],
      ['webfetch', { url: 'https://user:pass@example.com/page' }],
      ['websearch', { query: 'node test runner' }],
      ['skill', { id: 'deploy' }],
    ];
    for (const [index, [name, input]] of calls.entries()) {
      step(sessionId, 'msg_a1', 'session.tool.input.started', { id: `call_${index}`, name });
      step(sessionId, 'msg_a1', 'session.tool.called', { id: `call_${index}`, input });
      await waitUntil(() => seen.statuses.length === index + 1, `the line of call ${index}`);
    }
    assert.deepEqual(seen.statuses, [
      '🔧 export API_TOKEN=[redacted]...',
      `🔧 yarn test ${'--verbose '.repeat(6).trim()}…`,
      '🔧 https://[redacted]@example.com/page...',
      '🔧 node test runner...',
      '🔧 deploy...',
    ]);
    endTurn(sessionId);
  });

  test('the text before a tool lands above its line; its result is told once, a failure names its error', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'read it');
    await deliver(sessionId, 'read it');
    say(sessionId, 'msg_a1', 'Reading.');
    step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'read' });
    step(sessionId, 'msg_a1', 'session.tool.called', { id: 'call_1', input: { path: path.join(folder, 'src', 'a.txt') } });
    await waitUntil(() => seen.statuses.length === 1, 'the tool line');
    assert.deepEqual(seen.posts, ['Reading.', '🔧 src/a.txt...']);
    step(sessionId, 'msg_a1', 'session.tool.success', { id: 'call_1', content: [{ type: 'text', text: '1: a' }] });
    await waitUntil(() => seen.statuses.length === 2, 'the done line');
    step(sessionId, 'msg_a1', 'session.step.ended', { finish: 'tool-calls' });
    step(sessionId, 'msg_a2', 'session.tool.input.started', { id: 'call_2', name: 'shell' });
    step(sessionId, 'msg_a2', 'session.tool.failed', { id: 'call_2', error: { message: 'denied, token=abc123secret' } });
    await waitUntil(() => seen.statuses.length === 3, 'the failure line');
    say(sessionId, 'msg_a3', 'Done.');
    endTurn(sessionId);
    await waitUntil(() => seen.outputs.length === 2, 'the answer');
    assert.deepEqual(seen.statuses, ['🔧 src/a.txt...', '✅ src/a.txt', '❌ shell: denied, token=[redacted]']);
    assert.deepEqual(seen.toolResults, [{ tool: 'read', output: '1: a', title: 'src/a.txt' }]);
    assert.equal(seen.outputs[1].meta.isContinuation, false, 'a later message starts its own');
  });

  test('an `execute` call shows the tool calls it made', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'run it');
    await deliver(sessionId, 'run it');
    step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'execute' });
    step(sessionId, 'msg_a1', 'session.tool.success', {
      id: 'call_1',
      content: [{ type: 'text', text: 'ok' }],
      metadata: { toolCalls: [{ tool: 'charness.send_messages_to_user', status: 'completed' }, { tool: 'github.list', status: 'completed' }] },
    });
    await waitUntil(() => seen.toolResults.length === 1, 'the result');
    assert.equal(seen.toolResults[0].output, 'charness.send_messages_to_user\ngithub.list\nok');
  });

  test('a failed turn posts one redacted error line; an interrupted one posts none', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'fail');
    await deliver(sessionId, 'fail');
    endTurn(sessionId, 'failed', { error: { type: 'provider.invalid-request', message: 'refused: api_key=sk-ant-abc123' } });
    await waitUntil(() => seen.outputs.length === 1, 'the error line');
    assert.equal(seen.outputs[0].text, 'OpenCode error: refused: api_key=[redacted]');
    adapter.sendInput(key, 'stop me');
    await deliver(sessionId, 'stop me');
    say(sessionId, 'msg_a1', 'partial');
    endTurn(sessionId, 'interrupted', { reason: 'user' });
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    await sleep(quietMs);
    assert.deepEqual(seen.outputs.map((output) => output.text), ['OpenCode error: refused: api_key=[redacted]', 'partial']);
  });

  test('a turn that fails without a readable error still posts one line, and the log names what came', async (context) => {
    adapter = createAdapter();
    const sessionId = await start();
    const errors = context.mock.method(console, 'error', () => {});
    adapter.sendInput(key, 'fail');
    await deliver(sessionId, 'fail');
    endTurn(sessionId, 'failed', { error: { name: 'Oops', apiKey: 'sk-ant-abc123' } });
    await waitUntil(() => seen.outputs.length === 1, 'the error line');
    assert.equal(seen.outputs[0].text, 'OpenCode error: OpenCode request failed');
    const logged = errors.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(logged, /name, apiKey/);
    assert.doesNotMatch(logged, /sk-ant/);
  });

  test('the status line still held back is dropped when the bot is about to post', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'send');
    await deliver(sessionId, 'send');
    say(sessionId, 'msg_a1', 'Here it is.');
    step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'charness_send_messages_to_user' });
    await waitUntil(() => seen.outputs.length === 1, 'the text ahead of the call');
    adapter.flushPendingOutput(key);
    await sleep(quietMs);
    // Nor does the turn's end bring it back.
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.statuses, []);
  });

  test('a permission is allowed once, on the session that asks — a sub-agent\'s too', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    const child = { id: 'ses_child1', directory: folder, parentID: sessionId, created: Date.now() };
    fake.sessions.push(child);
    emit('session.created', child.id, { parentID: sessionId, location: { directory: folder } });
    emit('permission.asked', child.id, { id: 'per_1', action: 'external_directory', resources: ['/etc/*'] });
    await waitUntil(() => fake.requests.some((request) => request.path === `/api/session/${child.id}/permission/per_1/reply`), 'the reply');
    assert.deepEqual(fake.requests.find((request) => request.path.endsWith('/permission/per_1/reply'))?.body, { decision: 'once' });
  });

  for (const mode of ['short', 'full'] as const) {
    test(`a sub-agent keeps the topic working after the turn that started it; its text shows under /subagent full (${mode})`, async () => {
      adapter = createAdapter();
      subagentMode = mode;
      const sessionId = await start();
      adapter.sendInput(key, 'delegate');
      await deliver(sessionId, 'delegate');
      step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'subagent' });
      step(sessionId, 'msg_a1', 'session.tool.called', { id: 'call_1', input: { agent: 'general', description: 'count files', prompt: 'count' } });
      await waitUntil(() => seen.statuses.length === 1, 'the delegating line');
      assert.match(seen.statuses[0], /count files/);
      emit('session.created', 'ses_child2', { parentID: sessionId, location: { directory: folder } });
      emit('session.execution.started', 'ses_child2');
      endTurn(sessionId);
      say('ses_child2', 'msg_c1', 'seven files');
      think('ses_child2', 'msg_c1', 'hidden');
      await sleep(quietMs);
      assert.equal(adapter.checkIsWorking(key), true, 'the sub-agent still runs');
      assert.equal(adapter.checkIsBusy(key), false, 'the conversation\'s own turn is over');
      emit('session.execution.succeeded', 'ses_child2');
      await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
      const childOutputs = seen.outputs.filter((output) => output.meta.isSubagent);
      assert.deepEqual(childOutputs.map((output) => output.text), mode === 'full' ? ['seven files'] : []);
      assert.deepEqual(seen.thinking, [], 'a sub-agent\'s reasoning is never shown');
    });
  }

  test('each topic gets its own session\'s events, over one stream', async () => {
    adapter = createAdapter();
    const first = await start();
    const second = await start(otherKey);
    assert.equal(fake.countStreams(), 1);
    say(second, 'msg_b1', 'for the second');
    say(first, 'msg_a1', 'for the first');
    say('ses_stranger', 'msg_x1', 'for nobody');
    await waitUntil(() => seen.outputs.length === 2, 'both');
    await sleep(quietMs);
    assert.deepEqual(seen.outputs.map((output) => [output.thread, output.text]).sort(), [['7', 'for the first'], ['8', 'for the second']]);
    await adapter.stopSessionAndWait(key);
    assert.equal(fake.countStreams(), 1, 'the other topic still listens');
    await adapter.stopSessionAndWait(otherKey);
    await waitUntil(() => fake.countStreams() === 0, 'the stream is closed with the last session');
  });

  test('calls that change a session go out in the order the bot asked for them', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    const release = hold(fake.holdPrompts());
    const before = fake.requests.length;
    adapter.sendInput(key, 'first');
    adapter.sendEscape(key);
    adapter.sendInput(key, 'second');
    await waitUntil(() => prompts().some((request) => fake.requests.indexOf(request) >= before), 'the first call');
    await sleep(quietMs);
    const calls = () => fake.requests.slice(before).filter((request) => request.method === 'POST').map((request) => request.path.split('/').at(-1));
    assert.deepEqual(calls(), ['prompt'], 'nothing overtakes a call that is not answered yet');
    release();
    await waitUntil(() => calls().length === 3, 'the other two');
    assert.deepEqual(calls(), ['prompt', 'interrupt', 'prompt']);
    assert.equal(fake.requests.slice(before).find((request) => request.path === `/api/session/${sessionId}/interrupt`)?.query.resume, 'false');
  });

  test('a note goes into a running turn without starting one, and is not owed after it', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'idle note'), false);
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'the board changed'), true);
    assert.equal(fake.inbox.find((item) => item.text === 'the board changed')?.resume, false);
    // A note may never be read: a topic that waited for it would read as busy for good.
    assert.equal(adapter.checkHasUnconsumedInput(key), false);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(adapter.checkHasUnconsumedInput(key), false);
  });

  test('a prompt the server refuses is reported and owes no turn', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    fake.sessions.splice(fake.sessions.findIndex((session) => session.id === sessionId), 1);
    adapter.sendInput(key, 'lost');
    await waitUntil(() => seen.errors.length === 1, 'the error');
    assert.match(seen.errors[0], /SessionNotFoundError/);
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('a turn that ended while the stream was down is ended after the reconnect, and a waiting permission is allowed', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'long');
    await deliver(sessionId, 'long');
    say(sessionId, 'msg_a1', 'half');
    await waitUntil(() => seen.outputs.length === 1, 'the tail');
    fake.dropStreams();
    fake.activeSessionIds.delete(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn is seen over');
    assert.equal(fake.countStreams(), 1);
    fake.permissions.set(sessionId, [{ id: 'per_2', action: 'shell' }]);
    fake.dropStreams();
    await waitUntil(() => fake.requests.some((request) => request.path.endsWith('/permission/per_2/reply')), 'the permission is allowed');
  });

  /** Esc, answered by the server. */
  async function interrupt(sessionId: string): Promise<void> {
    const countInterrupts = () => fake.requests.filter((request) => request.path === `/api/session/${sessionId}/interrupt`).length;
    const before = countInterrupts();
    adapter.sendEscape(key);
    await waitUntil(() => countInterrupts() > before, 'the interrupt');
    await sleep(waitStepMs * 5);
  }

  /** A reconnect stopped in the middle of its read: what runs is answered, the inbox is not. Returns what lets it go on. */
  async function holdReconnect(sessionId: string): Promise<() => Promise<void>> {
    const release = hold(fake.holdInboxReads());
    const countReads = (name: string) => fake.requests.filter((request) => request.method === 'GET' && request.path === `/api/session/${sessionId}/${name}`).length;
    const inboxReads = countReads('inbox');
    const permissionReads = countReads('permission');
    fake.dropStreams();
    await waitUntil(() => countReads('inbox') > inboxReads && fake.countStreams() === 1, 'the read is under way');
    return async () => {
      release();
      await waitUntil(() => countReads('permission') > permissionReads, 'the read is over');
    };
  }

  test('a turn that ends while a reconnect reads what runs stays ended', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    const finishRead = await holdReconnect(sessionId);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    await finishRead();
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('a sub-agent that ends while a reconnect reads what runs stays ended', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    fake.sessions.push({ id: 'ses_child6', directory: folder, parentID: sessionId, created: Date.now() });
    fake.activeSessionIds.add('ses_child6');
    const finishRead = await holdReconnect(sessionId);
    endTurn('ses_child6');
    await sleep(waitStepMs * 5);
    await finishRead();
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('a turn that starts while a reconnect reads what runs goes on, its text one message', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'first');
    await deliver(sessionId, 'first');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    fake.activeSessionIds.delete(sessionId);
    const finishRead = await holdReconnect(sessionId);
    fake.activeSessionIds.add(sessionId);
    emit('session.execution.started', sessionId);
    say(sessionId, 'msg_a1', 'one ');
    await waitUntil(() => seen.outputs.length === 1, 'the first words');
    await finishRead();
    assert.equal(adapter.checkIsBusy(key), true, 'the new turn runs');
    say(sessionId, 'msg_a1', 'two');
    endTurn(sessionId);
    await waitUntil(() => seen.outputs.length === 2, 'the rest');
    assert.equal(seen.outputs[1].meta.isContinuation, true);
  });

  test('a prompt sent while a reconnect reads what waits is still on its way after it', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    const finishRead = await holdReconnect(sessionId);
    const releasePrompts = hold(fake.holdPrompts());
    adapter.sendInput(key, 'next');
    await finishRead();
    assert.equal(adapter.checkIsBusy(key), true);
    assert.equal(adapter.checkHasUnconsumedInput(key), true);
    releasePrompts();
    await deliver(sessionId, 'next');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
  });

  test('a prompt sent after an interrupt is on its way when the interrupted turn ends; one posted before it is not', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    adapter.sendInput(key, 'and this');
    await waitUntil(() => fake.inbox.length === 1, 'the second prompt waits');
    await interrupt(sessionId);
    endTurn(sessionId, 'interrupted', { reason: 'user' });
    await waitUntil(() => !adapter.checkIsBusy(key), 'no turn starts by itself');
    assert.equal(adapter.checkHasUnconsumedInput(key), false);

    adapter.sendInput(key, 'work again');
    await waitUntil(() => fake.inbox.length === 2, 'the next prompt is posted');
    await deliver(sessionId, 'work again');
    deliverWaiting(sessionId);
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    const releasePrompts = hold(fake.holdPrompts());
    adapter.sendEscape(key);
    adapter.sendInput(key, 'instead');
    say(sessionId, 'msg_a1', 'cut short');
    endTurn(sessionId, 'interrupted', { reason: 'user' });
    await waitUntil(() => seen.outputs.at(-1)?.meta.isFinal === true, 'the interrupted turn ends');
    assert.equal(adapter.checkIsBusy(key), true, 'the new prompt starts a turn');
    assert.equal(adapter.checkHasUnconsumedInput(key), true);
    releasePrompts();
    await deliver(sessionId, 'instead');
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'its turn ends');
  });

  test('a session the server lost is said so and closed', async () => {
    adapter = createAdapter();
    let closedCount = 0;
    adapter.on('closed', () => {
      closedCount += 1;
    });
    const sessionId = await start();
    fake.sessions.splice(fake.sessions.findIndex((session) => session.id === sessionId), 1);
    fake.dropStreams();
    await waitUntil(() => closedCount === 1, 'the session is closed');
    assert.equal(adapter.checkIsActive(key), false);
    assert.deepEqual(seen.outputs.map((output) => output.text), [t('openCodeServer.restartedSessionLostNotice')]);
    await waitUntil(() => fake.countStreams() === 0, 'the stream is closed');
  });

  test('a stop interrupts the session, says stopped, and shows nothing more of it', async () => {
    adapter = createAdapter();
    let stoppedCount = 0;
    adapter.on('stopped', () => {
      stoppedCount += 1;
    });
    const sessionId = await start();
    say(sessionId, 'msg_a1', 'held back');
    await sleep(waitStepMs * 5);
    await adapter.stopSessionAndWait(key);
    say(sessionId, 'msg_a1', 'late');
    await sleep(quietMs);
    assert.equal(stoppedCount, 1);
    assert.equal(adapter.checkIsActive(key), false);
    assert.ok(fake.requests.some((request) => request.path === `/api/session/${sessionId}/interrupt`));
    assert.deepEqual(seen.outputs, []);
  });

  /** The bot's own tool server is up on `port`, as after the bot's boot. */
  function serveBotTools(port = toolServerPort): void {
    toolServerPort = port;
    configureSchedulerMcpInjection({ getSecret: async () => 'secret', port });
  }

  const toolServerPuts = () => fake.requests.filter((request) => request.method === 'PUT' && request.path === `/api/experimental/mcp/${botToolServerName}`);

  /** One prompt that reaches the server and whose turn ends. */
  async function runTurn(sessionId: string, text: string): Promise<void> {
    adapter.sendInput(key, text);
    await deliver(sessionId, text);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
  }

  test('the bot\'s tool server is in the folder before a prompt goes out, its tools not hidden behind `execute`', async () => {
    serveBotTools();
    adapter = createAdapter();
    const sessionId = await start();
    const before = fake.requests.length;
    const putsBefore = toolServerPuts().length;
    await runTurn(sessionId, 'first');
    const changes = fake.requests.slice(before).filter((request) => request.method !== 'GET').map((request) => request.path.split('/').at(-1));
    assert.deepEqual(changes.filter((name) => name === botToolServerName || name === 'prompt'), [botToolServerName, 'prompt']);
    const put = toolServerPuts()[putsBefore];
    assert.equal(put.query['location[directory]'], folder);
    const { config } = put.body as { config: { type: string; url: string; codemode: boolean; oauth: boolean; headers: Record<string, string> } };
    assert.deepEqual([config.type, config.url, config.codemode, config.oauth], ['remote', `http://127.0.0.1:${toolServerPort}/mcp`, false, false]);
    assert.match(config.headers.Authorization, /^Bearer /);
    await runTurn(sessionId, 'second');
    assert.equal(toolServerPuts().length, putsBefore + 1, 'a connected one stays');
  });

  test('it is put again when the server lost it, when it is not connected, and when the bot moved to another port', async () => {
    serveBotTools();
    adapter = createAdapter();
    const sessionId = await start();
    await runTurn(sessionId, 'one');
    const putsAfterFirst = toolServerPuts().length;
    fake.toolServers.clear();
    await runTurn(sessionId, 'two');
    assert.equal(toolServerPuts().length, putsAfterFirst + 1, 'lost');
    fake.toolServers.get(folder)!.get(botToolServerName)!.status = 'failed';
    await runTurn(sessionId, 'three');
    assert.equal(toolServerPuts().length, putsAfterFirst + 2, 'failed');
    serveBotTools(toolServerPort + 1);
    await runTurn(sessionId, 'four');
    assert.equal(toolServerPuts().length, putsAfterFirst + 3, 'another port');
  });

  test('a tool server that does not connect holds the prompt back only for the wait, with one log line', async (context) => {
    serveBotTools();
    adapter = createAdapter();
    const sessionId = await start();
    fake.setToolServerStatus('pending');
    const warnings = context.mock.method(console, 'warn', () => {});
    const sentAt = Date.now();
    await runTurn(sessionId, 'go on');
    assert.ok(Date.now() - sentAt >= toolServerWaitMs, 'waited');
    assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]).includes('tool server')).length, 1);
  });

  test('topics of one folder wait for its tool server together, not one after another', async () => {
    serveBotTools();
    adapter = createAdapter();
    const topics = [key, otherKey, thirdKey];
    for (const topic of topics) await start(topic);
    fake.setToolServerStatus('pending');
    const putsBefore = toolServerPuts().length;
    for (const topic of topics) adapter.sendInput(topic, `from ${topic.thread}`);
    await waitUntil(() => fake.inbox.length === topics.length, 'the three prompts');
    assert.equal(toolServerPuts().length, putsBefore + 1, 'one attempt for the three');
  });

  test('a session\'s shell gets the person\'s environment without the bot\'s secrets, before its first prompt; a sub-agent\'s too', async () => {
    adapter = createAdapter();
    const before = fake.requests.length;
    const sessionId = await start(key, 'first words');
    await deliver(sessionId, 'first words');
    const changes = fake.requests.slice(before).filter((request) => request.method !== 'GET').map((request) => request.path.split('/').at(-1));
    assert.deepEqual(changes, ['session', 'environment', 'prompt']);
    const expected = { XDG_CONFIG_HOME: botEnvironment.XDG_CONFIG_HOME, TMPDIR: botEnvironment.TMPDIR };
    assert.deepEqual(fake.environments.get(sessionId), expected);
    fake.sessions.push({ id: 'ses_child3', directory: folder, parentID: sessionId, created: Date.now() });
    emit('session.created', 'ses_child3', { parentID: sessionId, location: { directory: folder } });
    await waitUntil(() => fake.environments.has('ses_child3'), 'the sub-agent\'s environment');
    assert.deepEqual(fake.environments.get('ses_child3'), expected);
  });

  test('a restarted server gets the environment again, after the reconnect', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    await runTurn(sessionId, 'before');
    fake.environments.clear();
    fake.dropStreams();
    await waitUntil(() => fake.environments.has(sessionId), 'the environment again');
  });

  // An operator's server comes back behind the same address and password: nothing but the drop says it is a new one.
  test('a prompt sent before the reconnect waits for the shell environment too', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    await runTurn(sessionId, 'before');
    fake.environments.clear();
    const before = fake.requests.length;
    fake.dropStreams();
    await sleep(dropNoticeMs);
    assert.equal(fake.countStreams(), 0, 'not reconnected yet');
    adapter.sendInput(key, 'after');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'after'), 'the prompt');
    const changes = fake.requests.slice(before).filter((request) => request.method !== 'GET').map((request) => request.path.split('/').at(-1));
    assert.deepEqual(changes.slice(0, 2), ['environment', 'prompt']);
  });

  // The server is replaced once more within the same pause: the next try opens at once, and the read that follows may fail.
  test('a prompt after a reconnect whose read failed brings the shell environment', async () => {
    adapter = createAdapter({ resyncRetryDelayMs: waitLimitMs });
    const sessionId = await start();
    await runTurn(sessionId, 'before');
    fake.environments.clear();
    const countSessionReads = () => fake.requests.filter((request) => request.method === 'GET' && request.path === `/api/session/${sessionId}`).length;
    const readsBefore = countSessionReads();
    const endFailure = hold(fake.failCalls(/^GET \/api\/session\/ses_[^/]+$/, 500));
    fake.dropStreams();
    await waitUntil(() => countSessionReads() > readsBefore && fake.countStreams() === 1, 'the reconnect\'s read fails');
    await sleep(waitStepMs * 5);
    endFailure();
    assert.equal(fake.environments.has(sessionId), false, 'the failed read sent none');
    const before = fake.requests.length;
    adapter.sendInput(key, 'after');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'after'), 'the prompt after the reconnect');
    const changes = fake.requests.slice(before).filter((request) => request.method !== 'GET').map((request) => request.path.split('/').at(-1));
    assert.deepEqual(changes, ['environment', 'prompt']);
  });

  /** A turn under way that takes a watched message in; returns once the server delivered it. */
  async function takeWatchedMessageIn(sessionId: string): Promise<void> {
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    step(sessionId, 'msg_a1', 'session.step.started');
    adapter.sendInput(key, 'and this?', { isMidTurnAnswerWatched: true });
    await waitUntil(() => fake.inbox.some((item) => item.text === 'and this?'), 'the message is posted');
  }

  function deliverWaiting(sessionId: string): void {
    const [item] = fake.inbox.splice(0, 1);
    emit('session.inbox.delivered', sessionId, { inboxID: item.id });
  }

  function callSendTool(sessionId: string, message: string, how: 'success' | 'failed' = 'success'): void {
    step(sessionId, message, 'session.tool.input.started', { id: `call_${message}`, name: `${botToolServerName}_send_messages_to_user` });
    step(sessionId, message, `session.tool.${how}`, how === 'success' ? { id: `call_${message}`, content: [] } : { id: `call_${message}`, error: { message: 'no' } });
  }

  async function countReminders(sessionId: string, how: 'succeeded' | 'failed' | 'interrupted' = 'succeeded'): Promise<number> {
    let count = 0;
    adapter.on('midTurnAnswerMissing', () => {
      count += 1;
    });
    endTurn(sessionId, how, how === 'failed' ? { error: { type: 'provider.error', message: 'no' } } : {});
    // A message the turn did not get to starts the next one.
    await waitUntil(() => !adapter.checkIsBusy(key) || adapter.checkHasUnconsumedInput(key), 'the turn ends');
    await sleep(quietMs);
    return count;
  }

  const watchCases: Array<{ title: string; reminders: number; how?: 'failed' | 'interrupted'; act: (sessionId: string) => void | Promise<void> }> = [
    {
      title: 'a send by a step that read the message answers it',
      reminders: 0,
      act: (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        callSendTool(sessionId, 'msg_a2');
      },
    },
    {
      title: 'plain text, a send that failed and another tool do not',
      reminders: 1,
      act: (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        say(sessionId, 'msg_a2', 'yes');
        callSendTool(sessionId, 'msg_a2', 'failed');
        step(sessionId, 'msg_a2', 'session.tool.input.started', { id: 'call_read', name: 'read' });
        step(sessionId, 'msg_a2', 'session.tool.success', { id: 'call_read', content: [] });
      },
    },
    {
      title: 'a send by the step that was under way when it arrived does not',
      reminders: 1,
      act: (sessionId) => {
        deliverWaiting(sessionId);
        callSendTool(sessionId, 'msg_a1');
      },
    },
    {
      title: 'a second one the turn did not get to leaves the first one owed',
      reminders: 1,
      act: async (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        adapter.sendInput(key, 'and that?', { isMidTurnAnswerWatched: true });
        await waitUntil(() => fake.inbox.length === 1, 'the second message is posted');
      },
    },
    {
      title: 'one send answers every message its step had read',
      reminders: 0,
      act: async (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        adapter.sendInput(key, 'and that?', { isMidTurnAnswerWatched: true });
        await waitUntil(() => fake.inbox.length === 1, 'the second message is posted');
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a3', 'session.step.started');
        callSendTool(sessionId, 'msg_a3');
      },
    },
    {
      title: 'a second one taken in after the first was answered is owed its own answer',
      reminders: 1,
      act: async (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        callSendTool(sessionId, 'msg_a2');
        adapter.sendInput(key, 'and that?', { isMidTurnAnswerWatched: true });
        await waitUntil(() => fake.inbox.length === 1, 'the second message is posted');
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a3', 'session.step.started');
      },
    },
    {
      title: 'a message the turn never read, taken by the next one, owes nothing',
      reminders: 0,
      act: (sessionId) => {
        endTurn(sessionId);
        emit('session.execution.started', sessionId);
        deliverWaiting(sessionId);
      },
    },
    { title: 'a failed turn owes nothing', reminders: 0, how: 'failed', act: (sessionId) => deliverWaiting(sessionId) },
    { title: 'an interrupted turn owes nothing', reminders: 0, how: 'interrupted', act: (sessionId) => deliverWaiting(sessionId) },
  ];

  for (const { title, reminders, how, act } of watchCases) {
    test(`a message into a running turn: ${title}`, async () => {
      adapter = createAdapter();
      const sessionId = await start();
      await takeWatchedMessageIn(sessionId);
      await act(sessionId);
      assert.equal(await countReminders(sessionId, how), reminders);
    });
  }

  test('an interrupt that met no turn ends nothing: a message into the next turn is watched', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    // The server answers that nothing ran.
    fake.activeSessionIds.delete(sessionId);
    await interrupt(sessionId);
    step(sessionId, 'msg_a1', 'session.step.started');
    adapter.sendInput(key, 'and this?', { isMidTurnAnswerWatched: true });
    await waitUntil(() => fake.inbox.length === 1, 'the message is posted');
    deliverWaiting(sessionId);
    assert.equal(await countReminders(sessionId), 1);
  });

  test('a message that starts a turn is not watched, nor is the reminder itself', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'hello', { isMidTurnAnswerWatched: true });
    await deliver(sessionId, 'hello');
    adapter.sendInput(key, midTurnAnswerReminderPrompt);
    await waitUntil(() => fake.inbox.length === 1, 'the reminder is posted');
    deliverWaiting(sessionId);
    assert.equal(await countReminders(sessionId), 0);
  });

  // — The saved prompts (`promptTracking.ts`) —

  const promptStore = () => new OpenCodeV2PromptStore(getTestDataDir());
  const getSaved = () => promptStore().load(key).records;
  const getPosts = (sessionId: string) => prompts()
    .filter((request) => request.path === `/api/session/${sessionId}/prompt`)
    .map((request) => ({ id: String(Reflect.get(Object(request.body), 'id')), resume: Reflect.get(Object(request.body), 'resume') }));
  const countNotices = () => seen.outputs.filter((output) => output.text === t('openCodeServer.restartedSessionRestoredNotice')).length;
  const idle = (id: string, outcome: string, error?: Record<string, unknown>) => ({ id, type: 'idle', outcome, ...(error ? { error } : {}), time: { created: Date.now() } });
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
    adapter = createAdapter();
    const sessionId = await start();
    await adapter.stopSessionAndWait(key);
    await prepare(sessionId);
    // This adapter is done with: a session left in it would keep its stream open.
    await adapter.stopSessionAndWait(otherKey);
    promptStore().save(key, { records: records(sessionId), runningChildren: [] });
    adapter = createAdapter();
    await adapter.resumeSession(key, folder, sessionId);
    return sessionId;
  }

  test('a prompt is saved before it is posted and dropped when its turn ends', async () => {
    adapter = createAdapter();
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

  test('a prompt waiting when `/esc` comes is kept parked: nothing starts it, also after a bot restart, until the next message', async () => {
    adapter = createAdapter();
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

  test('after a bot restart a parked prompt the server does not have is put back without starting it', async () => {
    const sessionId = await resumeWith((id) => [record(id, { messageId: 'msg_parked', isParked: true })]);
    await waitUntil(() => fake.inbox.length === 1, 'the prompt is back');
    assert.deepEqual(getPosts(sessionId), [{ id: 'msg_parked', resume: false }]);
    assert.equal(adapter.checkIsBusy(key), false);
    assert.equal(adapter.checkHasUnconsumedInput(key), false);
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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

  const assistant = (id: string, content: unknown[], finish: string | null = 'stop') => ({
    id,
    type: 'assistant',
    content,
    ...(finish === null ? {} : { finish }),
    time: { created: Date.now() },
  });
  const textPart = (text: string) => ({ type: 'text', text });
  const store = (sessionId: string, ...messages: Array<Record<string, unknown>>) => fake.messages.set(sessionId, [...(fake.messages.get(sessionId) ?? []), ...messages]);
  const getTexts = () => seen.outputs.map((output) => output.text);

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

  async function reconnectAndSettle(sessionId: string): Promise<void> {
    await reconnect(sessionId);
    await sleep(quietMs);
  }

  test('a turn that ran whole while the stream was down is posted once, text by text', async () => {
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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

  // — Wedge, provider retry and limits —

  const retryAfterMs = 40_000;
  const rateLimit = { type: 'provider.rate-limit', message: 'Rate limit reached', status: 429 };
  const quota = { type: 'provider.quota', message: 'You exceeded your current quota', status: 429 };

  function watchFailures() {
    const failures = { apiErrors: [] as AgentApiErrorClass[], noResponses: 0 };
    adapter.on('apiError', (_topic: SessionKey, error: AgentApiErrorClass) => failures.apiErrors.push(error));
    adapter.on('noResponse', () => {
      failures.noResponses += 1;
    });
    return failures;
  }

  const countInterruptCalls = (sessionId: string) => fake.requests.filter((request) => request.path === `/api/session/${sessionId}/interrupt`).length;
  const retry = (sessionId: string, attempt: number, error: Record<string, unknown>, at = Date.now() + retryAfterMs) =>
    emit('session.retry.scheduled', sessionId, { assistantMessageID: 'msg_retry', attempt, at, error });

  async function startWork(): Promise<string> {
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    return sessionId;
  }

  test('a turn that ends while the server is read after a drop leaves nothing saved', async (context) => {
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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

  test('a provider hiccup the server retries is told once, and the turn goes on', async () => {
    adapter = createAdapter();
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
    adapter = createAdapter();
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

  /** `work` runs and `and this` waits for its next step. */
  async function startWorkWithWaiting(): Promise<string> {
    const sessionId = await startWork();
    adapter.sendInput(key, 'and this');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'and this'), 'the second message');
    return sessionId;
  }

  const countPromptCalls = (sessionId: string) => fake.requests.filter((request) => request.method === 'POST' && request.path === `/api/session/${sessionId}/prompt`).length;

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
      adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
      adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    const { created, crash } = createCrashingAdapter();
    adapter = created;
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

  // — A call that fails —

  const promptRoute = /^POST .*\/prompt$/;
  const permissionRoute = /^GET .*\/permission$/;
  const messageRoute = /^GET .*\/message\/[^/]+$/;
  const inboxRoute = /^GET .*\/inbox$/;
  const failCalls = (route: RegExp, failure: number | 'noAnswer', body?: RegExp) => hold(fake.failCalls(route, failure, body));
  /** Long enough for the first few tries again. */
  const fewRetriesMs = resyncRetryDelayMs * 8;

  for (const { title, failure } of [{ title: 'is lost on the way', failure: 'noAnswer' }, { title: 'is an error of the server', failure: 500 }] as const) {
    test(`a prompt whose answer ${title} is kept, and settled later without the topic hearing of it`, async () => {
      adapter = createAdapter();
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
    adapter = createAdapter({ promptDelayNoticeMs });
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
    adapter = createAdapter({ promptDelayNoticeMs });
    const sessionId = await startWork();
    adapter.sendInput(key, 'next');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'next'), 'the server has it');
    failCalls(permissionRoute, 500);
    await reconnect(sessionId);
    await sleep(promptDelayNoticeMs * 3);
    assert.deepEqual(seen.errors, []);
  });

  test('a message the server has and does not start is said to be held up', async () => {
    adapter = createAdapter({ promptDelayNoticeMs });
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
      failCalls(promptRoute, 400, /"bad"/);
    });
    await waitUntil(() => fake.inbox.length === 1, 'the one after it');
    assert.equal(fake.inbox[0].text, 'good');
    assert.equal(seen.errors.length, 1);
    assert.deepEqual(getSaved().map((entry) => entry.messageId), ['msg_good']);
    await sleep(fewRetriesMs);
    assert.equal(getPosts(sessionId).filter((post) => post.id === 'msg_bad').length, 1, 'not tried again');
  });

  test('a failure heard while the checks after a reconnect still fail is not told again from the history; an earlier one is', async () => {
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
  const listInboxTexts = () => fake.inbox.map((item) => item.text);

  /** What `/sleep` does to a conversation. */
  async function stopForResume(topic: SessionKey = key): Promise<void> {
    await adapter.stopSessionForResume(topic);
    assert.equal(adapter.checkIsActive(topic), false);
    // The stopped turn ended on the server.
    fake.activeSessionIds.clear();
  }

  test('a stop the conversation goes on after keeps a waiting message: the next prompt after the resume takes it along, each once and in order', async () => {
    adapter = createAdapter();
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
    adapter = createAdapter();
    await startWorkWithWaiting();
    failCalls(interruptRoute, 500);
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(fake.inbox, []);
    assert.deepEqual(getSaved(), []);
  });

  test('one waiting message the server does not take back leaves the others to be taken back', async () => {
    adapter = createAdapter();
    await startWorkWithWaiting();
    adapter.sendInput(key, 'and that');
    await waitUntil(() => fake.inbox.length === 2, 'the third message');
    failCalls(new RegExp(`^DELETE .*/inbox/${fake.inbox[0].id}$`), 500);
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(listInboxTexts(), ['and this']);
  });

  test('a conversation that ends in its sleep takes what waited with it: nothing of it runs in a later resume', async () => {
    adapter = createAdapter();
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
      adapter = createAdapter();
      await startWorkWithWaiting();
      await stopForResume();
      await replace();
      assert.deepEqual(fake.inbox, []);
      assert.deepEqual(getSaved(), []);
    });
  }

  test('a conversation that could not be come back to loses nothing of the one it was to replace', async () => {
    adapter = createAdapter();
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
      adapter = createAdapter();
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
      adapter = createAdapter();
      const sessionId = await startWithTwoWaiting();
      const turns = await adapter.getRecentTurns(key, folder, sessionId, 6);
      assert.deepEqual(turns.map((turn) => turn.text), ['work', 'request one: and this', 'a scheduled run']);
    });
  }

  test('a hand-over leaves out none of the messages still to be read, however few turns it was asked for', async () => {
    adapter = createAdapter();
    const sessionId = await startWorkWithWaiting();
    adapter.sendInput(key, 'and that');
    await waitUntil(() => fake.inbox.length === 2, 'both wait');
    assert.deepEqual((await adapter.getRecentTurns(key, folder, sessionId, 1)).map((turn) => turn.text), ['and this', 'and that']);
  });

  test('a message parked by a limit or by `/esc` is unread still, one the turn has read is not', async () => {
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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
    adapter = createAdapter();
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

  // — Sub-agents —

  const getInterrupted = () => fake.requests.filter((request) => request.path.endsWith('/interrupt')).map((request) => request.path.split('/')[3]);

  /** A sub-agent of `parentId` as the server lists and announces it, running. */
  function runSubagent(parentId: string, childId: string, title = childId): void {
    fake.sessions.push({ id: childId, directory: folder, parentID: parentId, created: Date.now(), title });
    emit('session.created', childId, { parentID: parentId, title, location: { directory: folder } });
    fake.activeSessionIds.add(childId);
    emit('session.execution.started', childId);
  }

  const endSubagent = (childId: string) => endTurn(childId);
  /** What a sub-agent that goes idle puts into its parent's inbox. */
  const addReport = (parentId: string, childId: string) =>
    fake.inbox.push({ id: `msg_report_${childId}`, sessionID: parentId, text: 'report', resume: true, type: 'synthetic', payload: { metadata: { source: 'subagent', childID: childId } } });

  /** A conversation whose turn started these sub-agents and ended. */
  async function startSubagents(...childIds: string[]): Promise<string> {
    const sessionId = await startWork();
    step(sessionId, 'msg_parent', 'session.step.started');
    for (const childId of childIds) runSubagent(sessionId, childId);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key) && countSubagents() === childIds.length, 'the sub-agents run on');
    return sessionId;
  }

  test('one status line names a running sub-agent and goes when the last one ends', async () => {
    adapter = createAdapter();
    const sessionId = await start();
    runSubagent(sessionId, 'ses_line1', 'count files');
    await waitUntil(() => seen.subagentLines.length === 1, 'the line');
    runSubagent(sessionId, 'ses_line2', 'read logs');
    await waitUntil(() => seen.subagentLines.length === 2, 'the line stays');
    endSubagent('ses_line1');
    await waitUntil(() => seen.subagentLines.length === 3, 'the other one is named');
    endSubagent('ses_line2');
    await waitUntil(() => seen.subagentLines.length === 4, 'the line goes');
    assert.deepEqual(seen.subagentLines, [
      { active: true, title: 'count files' },
      { active: true, title: 'count files' },
      { active: true, title: 'read logs' },
      { active: false, title: null },
    ]);
  });

  test('under /subagent full there is no status line for a running sub-agent', async () => {
    adapter = createAdapter();
    subagentMode = 'full';
    const sessionId = await start();
    runSubagent(sessionId, 'ses_full1');
    endSubagent('ses_full1');
    await waitUntil(() => seen.subagentLines.length === 1, 'the end');
    assert.deepEqual(seen.subagentLines, [{ active: false, title: null }]);
  });

  test('the turn a sub-agent\'s report starts is on its way, then runs, as the agent\'s own', async () => {
    adapter = createAdapter();
    const sessionId = await startSubagents('ses_own1');
    const failures = watchFailures();
    assert.equal(adapter.checkIsWorking(key), true);
    assert.deepEqual(adapter.getBackgroundWorkSignals(key), [{ kind: 'backgroundTasks', count: 1 }]);
    assert.equal(adapter.checkIsCliOwnTurn(key), false, 'no turn of the conversation');
    assert.equal(adapter.checkIsTurnOnItsWay(key), false);
    endSubagent('ses_own1');
    await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
    assert.equal(adapter.checkIsTurnOnItsWay(key), true);
    assert.equal(adapter.checkIsCliOwnTurn(key), true);
    assert.deepEqual(adapter.getBackgroundWorkSignals(key), [{ kind: 'taskTurnOnItsWay' }]);
    fake.activeSessionIds.add(sessionId);
    emit('session.execution.started', sessionId);
    await waitUntil(() => adapter.checkIsBusy(key), 'the report\'s turn');
    assert.equal(adapter.checkIsTurnOnItsWay(key), false);
    assert.equal(adapter.checkIsCliOwnTurn(key), true);
    adapter.sendInput(key, 'and me');
    assert.equal(adapter.checkIsCliOwnTurn(key), false, 'the person\'s prompt is on its way into it');
    assert.deepEqual(adapter.getBackgroundWorkSignals(key), [{ kind: 'unconsumedInput', count: 1 }]);
    await waitUntil(() => fake.inbox.some((item) => item.text === 'and me'), 'the post');
    const item = fake.inbox.splice(fake.inbox.findIndex((entry) => entry.text === 'and me'), 1)[0];
    emit('session.inbox.delivered', sessionId, { inboxID: item.id });
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    assert.equal(adapter.checkIsCliOwnTurn(key), false);
    step(sessionId, 'msg_report_turn', 'session.step.started');
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(adapter.checkIsCliOwnTurn(key), false);
    assert.equal(failures.noResponses, 0);
  });

  test('/esc stops the sub-agents, deepest first, and the conversation only once their reports are with it', async () => {
    adapter = createAdapter();
    const sessionId = await startSubagents('ses_esc1', 'ses_esc2');
    runSubagent('ses_esc1', 'ses_esc_deep');
    await waitUntil(() => countSubagents() === 3, 'a sub-agent of a sub-agent');
    const before = getInterrupted().length;
    adapter.sendEscape(key);
    await waitUntil(() => getInterrupted().length - before === 3, 'the sub-agents are stopped');
    assert.deepEqual(getInterrupted().slice(before), ['ses_esc_deep', 'ses_esc1', 'ses_esc2']);
    addReport(sessionId, 'ses_esc1');
    await sleep(quietMs);
    assert.equal(countInterruptCalls(sessionId), 0, 'one report is still to come');
    // The first report has already started the conversation again.
    fake.activeSessionIds.add(sessionId);
    addReport(sessionId, 'ses_esc2');
    await waitUntil(() => countInterruptCalls(sessionId) === 2, 'the conversation is stopped, and looked at once more');
  });

  test('/quit stops the sub-agents first and waits for a report that never comes no longer than its limit', async () => {
    adapter = createAdapter();
    const sessionId = await startSubagents('ses_quit1');
    const before = getInterrupted().length;
    await adapter.stopSessionAndWait(key);
    assert.deepEqual(getInterrupted().slice(before), ['ses_quit1', sessionId]);
  });

  test('/c and a message during a provider retry stop the conversation\'s turn only', async () => {
    adapter = createAdapter();
    const sessionId = await startWork();
    runSubagent(sessionId, 'ses_keep1');
    await waitUntil(() => countSubagents() === 1, 'the sub-agent');
    const before = getInterrupted().length;
    adapter.sendSignal(key, 'SIGINT');
    await waitUntil(() => getInterrupted().length - before === 1, 'the interrupt');
    endTurn(sessionId, 'interrupted');
    adapter.sendInput(key, 'again');
    await deliver(sessionId, 'again');
    retry(sessionId, 2, rateLimit);
    await waitUntil(() => seen.outputs.length === 1, 'the retry notice');
    adapter.sendInput(key, 'instead');
    await waitUntil(() => getInterrupted().length - before === 2, 'the waiting turn is stopped');
    await sleep(quietMs);
    assert.deepEqual(getInterrupted().slice(before), [sessionId, sessionId]);
  });

  test('a sub-agent that died with its server is told as lost work, once; one that ended is not', async () => {
    adapter = createAdapter();
    let startedCount = 0;
    const sessionId = await startSubagents('ses_dead', 'ses_done');
    adapter.on('started', () => {
      startedCount += 1;
    });
    assert.equal(adapter.takeLostWork(key), null);
    assert.deepEqual(adapter.getPendingWork(key)?.backgroundTasks.map((task) => task.taskId), ['ses_dead', 'ses_done']);
    // The server is another one: nothing runs, and one of the two had ended its turn.
    fake.activeSessionIds.clear();
    fake.messages.set('ses_dead', [{ id: 'msg_cut', type: 'assistant', content: [] }]);
    fake.messages.set('ses_done', [{ id: 'msg_over', type: 'assistant', content: [] }, idle('msg_idle', 'succeeded')]);
    await reconnect(sessionId);
    await waitUntil(() => startedCount === 1, 'the loss is announced');
    assert.deepEqual(adapter.takeLostWork(key), {
      backgroundTasks: [{ taskId: 'ses_dead', description: 'ses_dead' }],
      scheduledJobCount: 0,
      hasUnreadTaskResult: false,
      wasTurnInFlight: false,
    });
    assert.equal(adapter.takeLostWork(key), null);
    assert.equal(countSubagents(), 0);
    assert.equal(adapter.getPendingWork(key), null);
    assert.deepEqual(seen.subagentLines.at(-1), { active: false, title: null });
    assert.deepEqual(promptStore().load(key).runningChildren, []);
  });

  /** A conversation an earlier run of the bot left with the sub-agent `childId` running. */
  async function resumeWithSubagent(childId: string, isStillRunning: boolean): Promise<string> {
    adapter = createAdapter();
    const sessionId = await start();
    await adapter.stopSessionAndWait(key);
    await adapter.stopSessionAndWait(otherKey);
    fake.sessions.push({ id: childId, directory: folder, parentID: sessionId, created: Date.now(), title: 'count files' });
    if (isStillRunning) fake.activeSessionIds.add(childId);
    promptStore().save(key, { records: [], runningChildren: [{ sessionId: childId, parentSessionId: sessionId }] });
    adapter = createAdapter();
    await adapter.resumeSession(key, folder, sessionId);
    return sessionId;
  }

  test('a restarted bot knows the sub-agents that still run', async () => {
    await resumeWithSubagent('ses_across', true);
    assert.equal(adapter.checkIsWorking(key), true);
    assert.equal(adapter.takeLostWork(key), null);
    assert.deepEqual(seen.subagentLines.at(-1), { active: true, title: 'count files' });
    endSubagent('ses_across');
    await waitUntil(() => countSubagents() === 0, 'it ends');
    assert.deepEqual(promptStore().load(key).runningChildren, []);
  });

  test('a restarted bot tells the sub-agents lost meanwhile', async () => {
    await resumeWithSubagent('ses_gone', false);
    assert.equal(countSubagents(), 0);
    assert.deepEqual(adapter.takeLostWork(key)?.backgroundTasks, [{ taskId: 'ses_gone', description: 'count files' }]);
  });
});
