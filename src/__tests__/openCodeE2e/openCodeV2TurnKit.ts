/**
 * @description The shared ground of the OpenCode 2 turn tests (`openCodeV2Turn`, `openCodeV2SavedPrompts`, `openCodeV2TurnFailures`,
 * `openCodeV2SubagentTurns`): an adapter against the fake server, reached as an operator's own, what it told the bot, and the
 * steps a server takes a turn through. Four files, because the runner gives each one two minutes.
 */

import { after, afterEach, before } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { t } from '../../i18n';
import { OpenCodeV2Adapter, type OpenCodeV2AdapterOptions } from '../../openCodeV2/openCodeV2Adapter';
import { createOpenCodeV2Server, type OpenCodeV2ServerOptions } from '../../openCodeV2/openCodeV2Server';
import { OpenCodeV2PromptStore } from '../../openCodeV2/promptStore';
import { resetSchedulerMcpInjection } from '../../scheduler/injection';
import type { OutboundHints } from '../../platform/outbound';
import type { SessionKey } from '../../sessionKey';
import type { AgentApiErrorClass, DisplayVerbosityMode, SubagentStatusEvent, ThinkingEvent, ToolResultEvent } from '../../types';
import { getDefaultDisplayPrefs } from '../../utils/displayVerbosity';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Options, type FakeOpenCodeV2Server } from './fakeOpenCodeV2Server';
import { getTestDataDir } from '../testOwnedDirectory';

export const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-turn-'));
export const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
export const otherKey = { platform: 'telegram', space: '-1001111111111', thread: '8' } as const;
export const thirdKey = { platform: 'telegram', space: '-1001111111111', thread: '9' } as const;
export const password = 'pw';
export const waitStepMs = 10;
export const waitLimitMs = 5_000;
/** Longer than every batch window of the rendering, so nothing is still held back after it. */
export const quietMs = 700;
/** The bot has seen the end of its stream, and its next try (500 ms later) is still ahead. */
export const dropNoticeMs = 100;
export const toolServerWaitMs = 600;
export const lostConfirmDelayMs = 50;
/** The first wait before what failed is tried again. */
export const resyncRetryDelayMs = 30;
export const botToolServerName = 'charness';
/** The bot's environment: the person's own variables beside the bot's secrets. */
export const botEnvironment = {
  XDG_CONFIG_HOME: '/home/user/.config',
  TMPDIR: '/tmp/user',
  TELEGRAM_BOT_TOKEN: 'bot-token',
  OPENCODE_PASSWORD: password,
  OPENCODE_SERVER_PASSWORD: 'server-password',
};

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil(check: () => boolean, label: string): Promise<void> {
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

export let fake: FakeOpenCodeV2Server;
/** The bot's adapter of the running test: the one made last. */
export let adapter: OpenCodeV2Adapter;
/** What {@link adapter} told the bot. */
export let seen: Recorded;
let subagentMode: DisplayVerbosityMode;

export function setSubagentMode(mode: DisplayVerbosityMode): void {
  subagentMode = mode;
}

/** What still holds answers of the fake back; let go after a test, so a failed one holds up nothing. */
const heldReleases: Array<() => void> = [];

export function hold(release: () => void): () => void {
  heldReleases.push(release);
  return release;
}

export async function start(topic: SessionKey = key, args?: string): Promise<string> {
  await adapter.startSession(topic, folder, args);
  const sessionId = adapter.getOpenCodeSessionId(topic);
  assert.ok(sessionId);
  return sessionId;
}

export function createAdapter(options: OpenCodeV2AdapterOptions = {}): OpenCodeV2Adapter {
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
  adapter = created;
  return created;
}

/** An adapter whose server dies when `crash` is called; the start that follows lasts until the function it returns fails it. */
export function createCrashingAdapter(options: OpenCodeV2AdapterOptions = {}): { crash: () => () => void } {
  let serverOptions: OpenCodeV2ServerOptions | undefined;
  let pendingStart: Promise<never> | null = null;
  createAdapter({
    ...options,
    createServer: (given) => {
      serverOptions = given;
      const server = createOpenCodeV2Server(given);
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
  return { crash };
}

export const emit = (type: string, sessionID: string, data: Record<string, unknown> = {}) => fake.emit(type, { sessionID, ...data });

export const step = (sessionID: string, assistantMessageID: string, type: string, data: Record<string, unknown> = {}) => emit(type, sessionID, { assistantMessageID, ...data });

/** The parts already announced, as the server announces each before its first words. */
const announcedParts = new Set<string>();

export function addWords(sessionID: string, message: string, kind: 'text' | 'reasoning', delta: string): void {
  const part = `${sessionID} ${message} ${kind}`;
  if (!announcedParts.has(part)) step(sessionID, message, `session.${kind}.started`, { ordinal: 0 });
  announcedParts.add(part);
  step(sessionID, message, `session.${kind}.delta`, { ordinal: 0, delta });
}

export const say = (sessionID: string, message: string, text: string) => addWords(sessionID, message, 'text', text);

export const prompts = () => fake.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/prompt'));

/** The server takes the waiting prompt into a turn. */
export async function deliver(sessionId: string, text: string): Promise<void> {
  await waitUntil(() => fake.inbox.some((item) => item.text === text), `the prompt «${text}» reaches the server`);
  const item = fake.inbox.splice(fake.inbox.findIndex((entry) => entry.text === text), 1)[0];
  fake.activeSessionIds.add(sessionId);
  emit('session.execution.started', sessionId);
  emit('session.inbox.delivered', sessionId, { inboxID: item.id });
}

export const endTurn = (sessionId: string, how: 'succeeded' | 'failed' | 'interrupted' = 'succeeded', data: Record<string, unknown> = {}) => {
  fake.activeSessionIds.delete(sessionId);
  emit(`session.execution.${how}`, sessionId, data);
};

/** The stream drops and is open again, the bot having read what runs. */
export async function reconnect(sessionId: string): Promise<void> {
  const reads = () => fake.requests.filter((request) => request.path === `/api/session/${sessionId}/permission`).length;
  const before = reads();
  fake.dropStreams();
  await waitUntil(() => reads() > before && fake.countStreams() === 1, 'the reconnect');
}

export const countSubagents = () => adapter.getBackgroundWorkSignals(key).reduce((count, signal) => (signal.kind === 'backgroundTasks' ? count + signal.count : count), 0);

/** Esc, answered by the server. */
export async function interrupt(sessionId: string): Promise<void> {
  const countInterrupts = () => fake.requests.filter((request) => request.path === `/api/session/${sessionId}/interrupt`).length;
  const before = countInterrupts();
  adapter.sendEscape(key);
  await waitUntil(() => countInterrupts() > before, 'the interrupt');
  await sleep(waitStepMs * 5);
}

/** A turn under way that takes a watched message in; returns once the server delivered it. */
export async function takeWatchedMessageIn(sessionId: string): Promise<void> {
  adapter.sendInput(key, 'work');
  await deliver(sessionId, 'work');
  step(sessionId, 'msg_a1', 'session.step.started');
  adapter.sendInput(key, 'and this?', { isMidTurnAnswerWatched: true });
  await waitUntil(() => fake.inbox.some((item) => item.text === 'and this?'), 'the message is posted');
}

export async function countReminders(sessionId: string, how: 'succeeded' | 'failed' | 'interrupted' = 'succeeded'): Promise<number> {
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

export const promptStore = () => new OpenCodeV2PromptStore(getTestDataDir());

export const getSaved = () => promptStore().load(key).records;

export const getPosts = (sessionId: string) => prompts()
  .filter((request) => request.path === `/api/session/${sessionId}/prompt`)
  .map((request) => ({ id: String(Reflect.get(Object(request.body), 'id')), resume: Reflect.get(Object(request.body), 'resume') }));

export const countNotices = () => seen.outputs.filter((output) => output.text === t('openCodeServer.restartedSessionRestoredNotice')).length;

export const idle = (id: string, outcome: string, error?: Record<string, unknown>) => ({ id, type: 'idle', outcome, ...(error ? { error } : {}), time: { created: Date.now() } });

export const assistant = (id: string, content: unknown[], finish: string | null = 'stop') => ({
  id,
  type: 'assistant',
  content,
  ...(finish === null ? {} : { finish }),
  time: { created: Date.now() },
});

export const userMessage = (id: string, text: string) => ({ id, type: 'user', text, time: { created: Date.now() } });

export const textPart = (text: string) => ({ type: 'text', text });

export const store = (sessionId: string, ...messages: Array<Record<string, unknown>>) => fake.messages.set(sessionId, [...(fake.messages.get(sessionId) ?? []), ...messages]);

export const getTexts = () => seen.outputs.map((output) => output.text);

export async function reconnectAndSettle(sessionId: string): Promise<void> {
  await reconnect(sessionId);
  await sleep(quietMs);
}

export const retryAfterMs = 40_000;

export const rateLimit = { type: 'provider.rate-limit', message: 'Rate limit reached', status: 429 };

export const quota = { type: 'provider.quota', message: 'You exceeded your current quota', status: 429 };

export function watchFailures() {
  const failures = { apiErrors: [] as AgentApiErrorClass[], noResponses: 0 };
  adapter.on('apiError', (_topic: SessionKey, error: AgentApiErrorClass) => failures.apiErrors.push(error));
  adapter.on('noResponse', () => {
    failures.noResponses += 1;
  });
  return failures;
}

export const countInterruptCalls = (sessionId: string) => fake.requests.filter((request) => request.path === `/api/session/${sessionId}/interrupt`).length;

export const retry = (sessionId: string, attempt: number, error: Record<string, unknown>, at = Date.now() + retryAfterMs) =>
  emit('session.retry.scheduled', sessionId, { assistantMessageID: 'msg_retry', attempt, at, error });

export async function startWork(): Promise<string> {
  const sessionId = await start();
  adapter.sendInput(key, 'work');
  await deliver(sessionId, 'work');
  await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
  return sessionId;
}

/** `work` runs and `and this` waits for its next step. */
export async function startWorkWithWaiting(): Promise<string> {
  const sessionId = await startWork();
  adapter.sendInput(key, 'and this');
  await waitUntil(() => fake.inbox.some((item) => item.text === 'and this'), 'the second message');
  return sessionId;
}

export const countPromptCalls = (sessionId: string) => fake.requests.filter((request) => request.method === 'POST' && request.path === `/api/session/${sessionId}/prompt`).length;

/** A sub-agent of `parentId` as the server lists and announces it, running. */
export function runSubagent(parentId: string, childId: string, title = childId): void {
  fake.sessions.push({ id: childId, directory: folder, parentID: parentId, created: Date.now(), title });
  emit('session.created', childId, { parentID: parentId, title, location: { directory: folder } });
  fake.activeSessionIds.add(childId);
  emit('session.execution.started', childId);
}

/** @description The hooks of a test file on this kit: one fake server for the file, every topic stopped after each test. */
export function useOpenCodeV2TurnKit(fakeOptions: Omit<FakeOpenCodeV2Options, 'password'> = {}): void {
  before(async () => {
    fake = await startFakeOpenCodeV2Server({ password, ...fakeOptions });
  });

  after(async () => {
    resetSchedulerMcpInjection();
    await fake?.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  afterEach(async () => {
    for (const release of heldReleases.splice(0)) release();
    for (const topic of [key, otherKey, thirdKey]) await adapter.stopSessionAndWait(topic);
    fake.activeSessionIds.clear();
    fake.permissions.clear();
    fake.dropForms();
    fake.inbox.length = 0;
    fake.toolServers.clear();
    fake.plugin.isLoaded = true;
    fake.plugin.calls.length = 0;
    fake.plugin.compactRefusals.length = 0;
    fake.plugin.skillsNotes.clear();
    announcedParts.clear();
    fake.setToolServerStatus('connected');
    resetSchedulerMcpInjection();
  });
}
