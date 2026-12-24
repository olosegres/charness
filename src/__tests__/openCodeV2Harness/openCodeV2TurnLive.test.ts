/**
 * @description Turns of the bot's OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`) on the REAL pinned binary, reached as an
 * operator's own server: the topic gets the thinking, the text, the tool lines and results (a failed tool and a non-zero exit too)
 * and nothing twice; a permission the server asks is allowed and the tool runs; a provider error the server retries posts nothing
 * and a refused request posts one error line; an interrupt ends the turn without a line; two topics of one folder each get only
 * their own; a sub-agent keeps the topic busy and its text shows under `/subagent full`; an answer under way goes on after a
 * dropped stream with no word lost or twice, also when the provider then breaks it off, and is posted whole again by a restarted
 * bot; a turn that ends while a reconnect is being read stays ended.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { OpenCodeV2Client } from '../../openCodeV2/client';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import type { OutboundHints } from '../../platform/outbound';
import type { SessionKey } from '../../sessionKey';
import type { DisplayVerbosityMode, ThinkingEvent, ToolResultEvent } from '../../types';
import { getDefaultDisplayPrefs } from '../../utils/displayVerbosity';
import { resolveOpenCodeV2Binary } from './binary';
import { startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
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
}

describe('turns of the OpenCode 2 backend on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
  const otherKey = { platform: 'telegram', space: '-1001111111111', thread: '8' } as const;
  let server: OpenCodeV2Server;
  let adapter: OpenCodeV2Adapter;
  let folder: string;
  let subagentMode: DisplayVerbosityMode;
  const adapters: OpenCodeV2Adapter[] = [];
  const topics = new Map<string, TopicRecord>();

  const topic = (of: SessionKey = key): TopicRecord => {
    let record = topics.get(of.thread);
    if (!record) {
      record = { outputs: [], statuses: [], thinking: [], toolResults: [], errors: [] };
      topics.set(of.thread, record);
    }
    return record;
  };
  const texts = (of: SessionKey = key) => topic(of).outputs.map((output) => output.text);

  async function waitUntil(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}; outputs ${JSON.stringify(texts())}, statuses ${JSON.stringify(topic().statuses)}\n${server.log().slice(-2000)}`);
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
    created.setDisplayPrefsReader(() => ({ ...getDefaultDisplayPrefs(), subagent: subagentMode }));
    created.on('output', (of: SessionKey, text: string, meta: OutboundHints) => record(of, (seen) => seen.outputs.push({ text, meta })));
    created.on('status', (of: SessionKey, text: string) => record(of, (seen) => seen.statuses.push(text)));
    created.on('thinking', (of: SessionKey, event: ThinkingEvent) => record(of, (seen) => seen.thinking.push(event)));
    created.on('toolResult', (of: SessionKey, event: ToolResultEvent) => record(of, (seen) => seen.toolResults.push(event)));
    created.on('error', (of: SessionKey, error: Error) => record(of, (seen) => seen.errors.push(error.message)));
    return created;
  }

  before(async () => {
    // The binary asks for nothing by default; one rule that asks proves the answer.
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      config: { permissions: [{ action: 'external_directory', resource: '*', effect: 'ask' }] },
    });
    folder = server.projects[0];
    fs.writeFileSync(path.join(folder, 'a.txt'), 'the content of a\n');
    fs.writeFileSync(path.join(server.root, 'outside.txt'), 'the content outside\n');
    adapter = createAdapter();
  });

  afterEach(async () => {
    for (const created of adapters) {
      await created.stopSessionAndWait(key);
      await created.stopSessionAndWait(otherKey);
    }
    adapters.splice(0, adapters.length, adapter);
    topics.clear();
  });

  after(async () => {
    await server?.stop();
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

  test('a retried provider error posts nothing; a refused request posts one error line', async () => {
    await start();
    server.model.enqueue(
      { kind: 'error', status: 500, body: { error: { message: 'boom', type: 'server_error' } } },
      { kind: 'text', text: 'after the retry' },
    );
    adapter.sendInput(key, 'retry please');
    await waitForTurnEnd();
    assert.deepEqual(texts(), ['after the retry']);
    server.model.enqueue({ kind: 'error', status: 400, body: { error: { message: 'bad request here', type: 'invalid_request_error' } } });
    adapter.sendInput(key, 'refused please');
    await waitForTurnEnd();
    assert.equal(texts().length, 2);
    assert.match(texts()[1], /^OpenCode error: .*bad request here/);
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
    let releaseRead = () => {};
    const held = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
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

  test('a sub-agent keeps the topic busy, and its text shows under /subagent full', async () => {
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
});
