/**
 * @description Coming back to a conversation on the OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`, `history.ts`):
 * resume (and the saved id the server no longer has), the `/sessions` list, rename and the fallback name, fork, the recap of
 * what a topic missed and the watermark it is measured from. Against the fake server, reached as an operator's own; the same
 * on the real binary: `openCodeV2Harness/openCodeV2HistoryLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentBackendUnavailableError } from '../adapters/backendUnavailableError';
import { t } from '../i18n';
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
import type { OutboundHints } from '../platform/outbound';
import { formatResumeContext } from '../resumeContext';
import type { SessionKey } from '../sessionKey';
import type { SeenWatermark } from '../types';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server, type FakeOpenCodeV2Session } from './openCodeE2e/fakeOpenCodeV2Server';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-history-'));
const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-history-other-'));
const password = 'pw';
const waitStepMs = 10;
const waitLimitMs = 5_000;
const fallbackRenameGraceMs = 50;
/** Longer than the grace of the fallback name. */
const quietMs = 400;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + waitLimitMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`did not happen: ${label}`);
    await sleep(waitStepMs);
  }
}

const userMessage = (id: string, text: string) => ({ id, type: 'user', text, time: { created: 1 } });
/** `finish: null` is a step that has not ended. */
const assistantMessage = (id: string, text: string | null, finish: string | null = 'stop') => ({
  id,
  type: 'assistant',
  content: text === null ? [{ type: 'tool', id: 'call', name: 'read' }] : [{ type: 'reasoning', text: 'hm' }, { type: 'text', text }],
  model: { providerID: 'openai', id: 'gpt-5.4' },
  tokens: { input: 70, output: 5, reasoning: 0, cache: { read: 30, write: 0 } },
  ...(finish === null ? {} : { finish }),
  time: { created: 1 },
});
const idleMessage = (id: string) => ({ id, type: 'idle', outcome: 'succeeded', time: { created: 1 } });

describe('coming back to a conversation on OpenCode 2', () => {
  let fake: FakeOpenCodeV2Server;
  let adapter: OpenCodeV2Adapter;
  let outputs: Array<{ thread: string; text: string; meta: OutboundHints }>;
  let events: string[];
  let watermarks: SeenWatermark[];
  let topicCount = 0;
  let sessionCount = 0;
  let key: SessionKey;
  let otherKey: SessionKey;

  before(async () => {
    fake = await startFakeOpenCodeV2Server({
      password,
      models: [
        { providerID: 'openai', id: 'gpt-5.4', variants: ['low', 'high'] },
        { providerID: 'openai', id: 'gpt-5.4-mini', variants: ['low', 'high'] },
      ],
    });
  });

  after(async () => {
    await fake?.close();
    for (const directory of [folder, otherFolder]) fs.rmSync(directory, { recursive: true, force: true });
  });

  afterEach(async () => {
    await adapter.stopSessionAndWait(key);
    await adapter.stopSessionAndWait(otherKey);
    fake.inbox.length = 0;
    fake.activeSessionIds.clear();
    fake.sessions.length = 0;
    fake.messages.clear();
  });

  function createTopic(): void {
    topicCount += 2;
    key = { platform: 'telegram', space: '-1001111111111', thread: `history-${topicCount}` };
    otherKey = { platform: 'telegram', space: '-1001111111111', thread: `history-${topicCount + 1}` };
    adapter = new OpenCodeV2Adapter({ externalUrl: fake.url, env: { OPENCODE_PASSWORD: password }, fallbackRenameGraceMs });
    outputs = [];
    events = [];
    watermarks = [];
    adapter.on('output', (topic: SessionKey, text: string, meta: OutboundHints) => outputs.push({ thread: topic.thread, text, meta }));
    for (const event of ['started', 'stopped', 'closed']) adapter.on(event, (topic: SessionKey) => events.push(`${event} ${topic.thread}`));
    adapter.setSeenWatermarkWriter((_topic, watermark) => watermarks.push(watermark));
  }

  /** A conversation the server already holds, from before this adapter. */
  function addSession(fields: Partial<FakeOpenCodeV2Session> = {}): FakeOpenCodeV2Session {
    sessionCount += 1;
    const session: FakeOpenCodeV2Session = { id: `ses_saved${sessionCount}`, directory: folder, created: 1_000 * sessionCount, ...fields };
    fake.sessions.push(session);
    return session;
  }

  const emit = (type: string, sessionID: string, data: Record<string, unknown> = {}) => fake.emit(type, { sessionID, ...data });
  const getPrompts = (sessionId: string) => fake.requests.filter((request) => request.method === 'POST' && request.path === `/api/session/${sessionId}/prompt`);
  const getRenames = () => fake.requests.filter((request) => request.method === 'PATCH').map((request) => request.body);

  test('a saved conversation is resumed, not made anew: the next message goes into it, with the person\'s environment', async () => {
    createTopic();
    const saved = addSession({ model: { providerID: 'openai', id: 'gpt-5.4', variant: 'high' } });
    fake.messages.set(saved.id, [userMessage('msg_1', 'hi'), assistantMessage('msg_2', 'hello')]);
    await adapter.resumeSession(key, folder, saved.id);
    assert.equal(adapter.getOpenCodeSessionId(key), saved.id);
    assert.equal(fake.sessions.length, 1);
    assert.deepEqual(events, [`started ${key.thread}`]);
    assert.ok(fake.environments.has(saved.id));
    await waitUntil(() => watermarks.length === 0, 'nothing is marked seen by a resume');
    adapter.sendInput(key, 'go on');
    await waitUntil(() => getPrompts(saved.id).length === 1, 'the prompt');
    assert.deepEqual(outputs, [], 'a silent resume posts nothing');
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4');
  });

  test('`/status` after a resume reads the model and the context of the last answer', async () => {
    createTopic();
    const saved = addSession();
    fake.messages.set(saved.id, [userMessage('msg_1', 'hi'), assistantMessage('msg_2', 'hello'), idleMessage('msg_3')]);
    await adapter.resumeSession(key, folder, saved.id);
    assert.equal(await adapter.getContextUsedTokens(key), 105);
    assert.equal((await adapter.getRuntimeInfo(key)).model, 'openai/gpt-5.4');
    // A compaction no call has followed: the old answer's size is no longer the context's.
    fake.messages.get(saved.id)?.push({ id: 'msg_4', type: 'compaction', status: 'completed', summary: 's', time: { created: 1 } });
    await adapter.resumeSession(key, folder, saved.id);
    assert.equal(await adapter.getContextUsedTokens(key), null);
  });

  test('a model that left the folder\'s list is said so when the resumed conversation goes on with the default, once', async () => {
    createTopic();
    const saved = addSession({ model: { providerID: 'openai', id: 'gone' } });
    await adapter.resumeSession(key, folder, saved.id);
    assert.equal(outputs.length, 0, 'coming back alone says nothing: a bot restart is not a message');
    adapter.sendInput(key, 'one');
    adapter.sendInput(key, 'two');
    await waitUntil(() => fake.inbox.filter((item) => item.sessionID === saved.id && item.resume).length === 2, 'the prompts');
    assert.deepEqual(outputs.map((output) => output.text), ['Model "openai/gone" not found. Use /model to see available models.']);
    assert.equal(saved.model?.id, 'gpt-5.4');
    // The next bot finds the conversation on the default.
    await adapter.resumeSession(key, folder, saved.id);
    adapter.sendInput(key, 'three');
    await waitUntil(() => getPrompts(saved.id).some((request) => JSON.stringify(request.body).includes('"three"')), 'the prompt');
    assert.equal(outputs.length, 1);
    // No turn took the first two in: they went out again, each under its own id.
    assert.equal(fake.inbox.filter((item) => item.sessionID === saved.id).length, 3);
  });

  test('a new `/model` pick made before the next message leaves nothing to say about the old model', async () => {
    createTopic();
    const saved = addSession({ model: { providerID: 'openai', id: 'gone' } });
    await adapter.resumeSession(key, folder, saved.id);
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4-mini'), null);
    adapter.sendInput(key, 'one');
    await waitUntil(() => getPrompts(saved.id).length === 1, 'the prompt');
    assert.deepEqual(outputs, []);
  });

  test('a resume keeps the model the conversation ran; the topic\'s own `/model` pick wins over it', async () => {
    createTopic();
    const ran = (id: string) => ({ model: { providerID: 'openai', id, variant: 'low' } });
    await adapter.resumeSession(key, folder, addSession(ran('gpt-5.4-mini')).id);
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4-mini');
    await adapter.resumeSession(key, folder, addSession(ran('gone')).id);
    assert.equal(adapter.getCurrentModel(key), 'openai/gone', 'missing from one list is no proof: the next message decides');
    assert.equal(await adapter.setModel(key, 'openai/gpt-5.4'), null);
    const saved = addSession(ran('gpt-5.4-mini'));
    await adapter.resumeSession(key, folder, saved.id);
    assert.equal(adapter.getCurrentModel(key), 'openai/gpt-5.4');
    adapter.sendInput(key, 'go on');
    await waitUntil(() => getPrompts(saved.id).length === 1, 'the prompt');
    const sent = fake.requests.filter((request) => request.method === 'POST' && request.path.startsWith(`/api/session/${saved.id}/`)).map((request) => request.path.split('/').at(-1));
    assert.deepEqual(sent, ['model', 'prompt'], 'the pick is set on the conversation before its prompt');
  });

  test('the `/sessions` pick shows where the conversation left off', async () => {
    createTopic();
    const saved = addSession();
    fake.messages.set(saved.id, [
      userMessage('msg_1', 'first'),
      assistantMessage('msg_2', 'one'),
      userMessage('msg_3', 'second'),
      assistantMessage('msg_4', null),
      { id: 'msg_5', type: 'synthetic', text: '<background-result>', time: { created: 1 } },
      assistantMessage('msg_6', 'two'),
      idleMessage('msg_7'),
    ]);
    const turns = [{ role: 'assistant' as const, text: 'one' }, { role: 'user' as const, text: 'second' }, { role: 'assistant' as const, text: 'two' }];
    assert.deepEqual(await adapter.getRecentTurns(key, folder, saved.id, 3), turns);
    await adapter.resumeSession(key, folder, saved.id, { isWithRecentContext: true });
    assert.deepEqual(outputs.map((output) => [output.text, output.meta.isComplete, output.meta.isBackendNotice]), [[formatResumeContext(turns), true, true]]);
  });

  test('read for the agent that goes on without it: the turns, the summary, the model; one that cannot be read is an error', async () => {
    createTopic();
    const saved = addSession();
    fake.messages.set(saved.id, [
      userMessage('msg_1', 'first'),
      assistantMessage('msg_2', 'one'),
      { id: 'msg_3', type: 'compaction', status: 'completed', reason: 'auto', summary: 'what was done', time: { created: 1 } },
      userMessage('msg_4', 'second'),
    ]);
    assert.deepEqual(await adapter.readConversationForHandover(key, folder, saved.id, 3), {
      turns: [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'one' }, { role: 'user', text: 'second' }],
      compactionSummary: 'what was done',
      model: 'openai/gpt-5.4',
    });
    assert.equal(await adapter.getSessionCompactionSummary(key, folder, saved.id), 'what was done');
    const endFailure = fake.failCalls(/^GET \/api\/session\/ses_[^/]+\/message/, 500);
    await assert.rejects(adapter.readConversationForHandover(key, folder, saved.id, 3));
    endFailure();
  });

  test('a saved id the server no longer has is refused; a server that cannot answer leaves the conversation', async () => {
    createTopic();
    await assert.rejects(adapter.resumeSession(key, folder, 'ses_gone'), (error: unknown) => error instanceof Error && !(error instanceof AgentBackendUnavailableError));
    assert.equal(adapter.checkIsActive(key), false);
    const saved = addSession();
    const endFailure = fake.failCalls(/^GET \/api\/session\/ses_[^/]+$/, 500);
    await assert.rejects(adapter.resumeSession(key, folder, saved.id), AgentBackendUnavailableError);
    endFailure();
    assert.equal(adapter.checkIsActive(key), false);
    assert.deepEqual(events, []);
    await waitUntil(() => fake.countStreams() === 0, 'the stream is closed again');
  });

  test('a conversation resumed mid-turn is busy until its turn ends', async () => {
    createTopic();
    const saved = addSession();
    fake.activeSessionIds.add(saved.id);
    await adapter.resumeSession(key, folder, saved.id);
    assert.equal(adapter.checkIsBusy(key), true);
    fake.activeSessionIds.delete(saved.id);
    emit('session.execution.succeeded', saved.id);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
  });

  test('a conversation is one topic\'s: a second one takes it over without stopping its turn', async () => {
    createTopic();
    const saved = addSession();
    fake.activeSessionIds.add(saved.id);
    await adapter.resumeSession(key, folder, saved.id);
    const interruptsBefore = fake.requests.filter((request) => request.path.endsWith('/interrupt')).length;
    await adapter.resumeSession(otherKey, folder, saved.id);
    assert.equal(adapter.checkIsActive(key), false);
    assert.equal(adapter.getOpenCodeSessionId(otherKey), saved.id);
    assert.deepEqual(events, [`started ${key.thread}`, `stopped ${key.thread}`, `started ${otherKey.thread}`]);
    assert.equal(fake.requests.filter((request) => request.path.endsWith('/interrupt')).length, interruptsBefore);
    emit('session.text.started', saved.id, { assistantMessageID: 'msg_a1', ordinal: 0 });
    emit('session.text.delta', saved.id, { assistantMessageID: 'msg_a1', ordinal: 0, delta: 'still here' });
    await waitUntil(() => outputs.length === 1, 'the text');
    assert.equal(outputs[0].thread, otherKey.thread);
  });

  test('`/sessions` lists the folder\'s conversations, newest first, without sub-agents', async () => {
    createTopic();
    const older = addSession({ title: 'Older' });
    const newer = addSession();
    addSession({ parentID: older.id });
    addSession({ directory: otherFolder });
    const listed = await adapter.getSessions(key, folder);
    assert.deepEqual(listed.map((session) => [session.id, session.title]), [[newer.id, newer.id], [older.id, 'Older']]);
    assert.equal(listed[1].createdAt.getTime(), older.created);
  });

  test('a rename names the conversation, and says why it could not', async () => {
    createTopic();
    assert.equal(await adapter.renameSession(key, 'x'), t('rename_session.start_agent_first'));
    await adapter.startSession(key, folder);
    assert.equal(await adapter.renameSession(key, 'The parser'), null);
    assert.equal(fake.sessions.at(-1)?.title, 'The parser');
    fake.sessions.length = 0;
    assert.match(await adapter.renameSession(key, 'again') ?? '', /Session not found/);
  });

  test('a conversation the server left unnamed gets its first real prompt as its name, once', async () => {
    createTopic();
    await adapter.startSession(key, folder);
    const before = getRenames().length;
    adapter.sendInput(key, 'ok');
    await sleep(quietMs);
    assert.equal(getRenames().length, before);
    adapter.sendInput(key, 'refactor the parser\nof the config');
    await waitUntil(() => getRenames().length === before + 1, 'the name');
    assert.deepEqual(getRenames().at(-1), { title: 'refactor the parser of the config' });
    // A title taken away again is not the bot's to give a second time.
    const session = fake.sessions.at(-1);
    assert.ok(session);
    session.title = undefined;
    adapter.sendInput(key, 'and add the tests for it');
    await sleep(quietMs);
    assert.equal(getRenames().length, before + 1);
  });

  test('a name the server or the person gave is left alone', async () => {
    createTopic();
    await adapter.startSession(key, folder);
    const session = fake.sessions.at(-1);
    assert.ok(session);
    session.title = 'Named by the server';
    const before = getRenames().length;
    adapter.sendInput(key, 'refactor the parser of the config');
    await sleep(quietMs);
    assert.equal(getRenames().length, before);
    await adapter.resumeSession(key, folder, addSession({ busy: 1_000, idle: 2_000 }).id);
    adapter.sendInput(key, 'refactor the parser of the config');
    await sleep(quietMs);
    assert.equal(getRenames().length, before, 'a resumed one has its history');
  });

  test('one taken up again before its first message (another account picked, a bot restart) is named after that message', async () => {
    createTopic();
    const { id } = addSession();
    await adapter.resumeSession(key, folder, id);
    adapter.sendInput(key, 'refactor the lexer');
    await waitUntil(() => fake.sessions.find((session) => session.id === id)?.title === 'refactor the lexer', 'the name');
  });

  test('a fork carries the conversation and the topic goes on in it', async () => {
    createTopic();
    assert.equal(await adapter.forkSession(key), null);
    const saved = addSession({ title: 'Stuck' });
    fake.messages.set(saved.id, [userMessage('msg_1', 'hi')]);
    await adapter.resumeSession(key, folder, saved.id);
    const forkId = await adapter.forkSession(key);
    assert.ok(forkId);
    assert.notEqual(forkId, saved.id);
    assert.equal(adapter.getOpenCodeSessionId(key), forkId);
    assert.equal(fake.sessions.at(-1)?.title, 'Stuck (fork #1)');
    adapter.sendInput(key, 'again');
    await waitUntil(() => getPrompts(forkId).length === 1, 'the prompt in the fork');
    assert.equal(getPrompts(saved.id).length, 0);
  });

  test('the recap counts the answers since the last one the topic saw', async () => {
    createTopic();
    const saved = addSession();
    fake.messages.set(saved.id, [userMessage('msg_1', 'q'), assistantMessage('msg_2', 'one'), assistantMessage('msg_3', null), assistantMessage('msg_4', 'two'), idleMessage('msg_5')]);
    const recap = await adapter.getReattachRecap(key, folder, saved.id, { sessionId: saved.id, opencodeMessageId: 'msg_2' });
    assert.deepEqual([recap.missedCount, recap.isWatermarkKnown, recap.isActive, recap.headWatermark], [1, true, false, { sessionId: saved.id, opencodeMessageId: 'msg_4' }]);
    assert.deepEqual(recap.turns.map((turn) => turn.text), ['q', 'one', 'two']);
    const foreign = await adapter.getReattachRecap(key, folder, saved.id, { sessionId: 'ses_other', opencodeMessageId: 'msg_2' });
    assert.deepEqual([foreign.missedCount, foreign.isWatermarkKnown], [0, false]);
    fake.messages.set(saved.id, [userMessage('msg_1', 'q'), assistantMessage('msg_2', 'working', null)]);
    assert.equal((await adapter.getReattachRecap(key, folder, saved.id, null)).isActive, true);
  });

  test('what the topic was shown is marked seen: the session\'s own steps, not a sub-agent\'s', async () => {
    createTopic();
    await adapter.startSession(key, folder);
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    emit('session.step.ended', sessionId, { assistantMessageID: 'msg_a1', finish: 'tool-calls' });
    fake.emit('session.created', { sessionID: 'ses_child', parentID: sessionId, location: { directory: folder } });
    emit('session.step.ended', 'ses_child', { assistantMessageID: 'msg_c1', finish: 'stop' });
    emit('session.step.ended', sessionId, { assistantMessageID: 'msg_a2', finish: 'stop' });
    await waitUntil(() => watermarks.length === 2, 'the marks');
    assert.deepEqual(watermarks, [{ sessionId, opencodeMessageId: 'msg_a1' }, { sessionId, opencodeMessageId: 'msg_a2' }]);
  });

  test('the summary of the newest finished compaction can be read back', async () => {
    createTopic();
    await adapter.startSession(key, folder);
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    assert.equal(await adapter.getLatestCompactionSummary(key), null);
    const compaction = (id: string, status: string, summary: string) => ({ id, type: 'compaction', status, reason: 'auto', summary, time: { created: 1 } });
    fake.messages.set(sessionId, [compaction('msg_1', 'completed', 'old'), compaction('msg_2', 'completed', 'new'), compaction('msg_3', 'failed', '')]);
    assert.equal(await adapter.getLatestCompactionSummary(key), 'new');
  });
});
