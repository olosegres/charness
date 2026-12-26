/**
 * @description B4 — OpenCode must not duplicate the full response text.
 *
 * Bug: `handleTextDelta` accumulates `currentResponseText` and, after a 500ms
 * debounce, emitted the WHOLE accumulated text as an `output` event;
 * `flushOutput` (on `session.idle` / message-finish) re-emitted the same full
 * text. When the gap between the last delta and idle exceeded the debounce,
 * the full response reached Telegram twice.
 *
 * Fix: track `lastEmittedLength` and emit only the unsent tail in both places.
 *
 * These tests drive the REAL adapter event path: synthesized SSE JSON is fed
 * through `routeSseData` (the same entry the live `/global/event` reader uses),
 * `output` events (text + `meta`) are captured off the adapter EventEmitter,
 * and the 500ms debounce is advanced with `node:test` mock timers.
 *
 * Bot merge semantics (see `bot.ts` `queueOutput` / `appendPendingOutput`):
 * the FIRST tail of a response is a standalone `output`; every later tail
 * carries `meta.isContinuation === true` and the bot CONCATENATES it raw (no
 * separator) onto the message it is already rendering — so the tails
 * reconstruct the full response exactly once, with no inserted whitespace that
 * would corrupt a mid-word cut.
 */

import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { type OutboundHints } from '../platform/outbound';
import { openCodeBlockAgain, outsideCodeBlocks } from '../utils/codeBlocks';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { createOpenCodeSessionFixture, getOpenCodeSession } from './openCodeSessionFixture';

const sseOutputBatchMs = 500;
const ownSessionId = 'ses_own';
const key: SessionKey = makeTelegramKey(-100123, 42);
/** The injected session's bound folder — tagged on each `/global/event`
 * envelope. The events carry `ownSessionId`, so the owner resolves by direct id
 * match regardless of the directory string itself. */
const workDir = '/tmp/work';

/** Build a minimal-but-complete live session and inject it into the adapter. */
function createAdapterWithSession(): {
  adapter: OpenCodeAdapter;
  outputs: string[];
  metas: (OutboundHints | undefined)[];
} {
  const adapter = new OpenCodeAdapter();
  // `sessions` / `routeSseData` are private; bracket access.
  adapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({
    key,
    sessionId: ownSessionId,
    workDir,
    isModelInfoShown: true,
    currentModelLabel: 'anthropic/claude',
    isBusy: true,
  }));

  const outputs: string[] = [];
  const metas: (OutboundHints | undefined)[] = [];
  adapter.on('output', (_key: SessionKey, text: string, meta?: OutboundHints) => {
    outputs.push(text);
    metas.push(meta);
  });
  return { adapter, outputs, metas };
}

/** Build the `/global/event` envelope shape `routeSseData` consumes: the event
 * wrapped in `payload`, tagged with a top-level `directory`. */
function globalEnvelope(type: string, properties: Record<string, unknown>): string {
  return JSON.stringify({ directory: workDir, project: 'proj', payload: { type, properties } });
}

/** Feed one `message.part.delta` text event (of message `messageId`) through the real SSE dispatcher. */
function feedTextDelta(adapter: OpenCodeAdapter, delta: string, messageId = 'msg_1'): void {
  adapter['routeSseData'](
    globalEnvelope('message.part.delta', {
      sessionID: ownSessionId, messageID: messageId, partID: `prt_${messageId}`, field: 'text', delta,
    }),
  );
}

/** Feed the `message.updated` of an own assistant message (`info` adds e.g. `summary` or `finish`). */
function feedAssistantMessageUpdated(adapter: OpenCodeAdapter, messageId: string, info: Record<string, unknown>): void {
  adapter['routeSseData'](
    globalEnvelope('message.updated', { info: { id: messageId, sessionID: ownSessionId, role: 'assistant', ...info } }),
  );
}

/** Feed one stage (`state`) of an own call of `tool` through the real SSE dispatcher. */
function feedToolPart(adapter: OpenCodeAdapter, tool: string, state: { status: string; input: Record<string, unknown>; title?: string; error?: string }): void {
  adapter['routeSseData'](globalEnvelope('message.part.updated', {
    part: { id: `prt_${tool}`, sessionID: ownSessionId, messageID: 'msg_1', type: 'tool', tool, callID: `call_${tool}`, state },
  }));
}

/** The status lines the adapter emits from now on. */
function collectStatuses(adapter: OpenCodeAdapter): string[] {
  const statuses: string[] = [];
  adapter.on('status', (_key: SessionKey, text: string) => { statuses.push(text); });
  return statuses;
}

/** What the topic's status line goes through from now on: each line shown, and `withdrawn` where the adapter takes the last one back. */
function collectStatusEvents(adapter: OpenCodeAdapter): string[] {
  const events: string[] = [];
  adapter.on('status', (_key: SessionKey, text: string) => { events.push(text); });
  adapter.on('statusWithdrawn', () => { events.push('withdrawn'); });
  return events;
}

/** Feed a `session.idle` event (the second emit site, via flushOutput). */
function feedSessionIdle(adapter: OpenCodeAdapter): void {
  adapter['routeSseData'](globalEnvelope('session.idle', { sessionID: ownSessionId }));
}

describe('OpenCode output dedup (B4)', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it('deltas then idle within the debounce window → ONE emit with the full text', () => {
    const { adapter, outputs, metas } = createAdapterWithSession();

    feedTextDelta(adapter, 'Hello ');
    feedTextDelta(adapter, 'world');
    // idle arrives BEFORE the 500ms debounce fires → flushOutput emits, and the
    // pending debounce (cancelled by flushOutput) must not produce a 2nd emit.
    feedSessionIdle(adapter);
    mock.timers.tick(sseOutputBatchMs + 50);

    assert.deepEqual(outputs, ['Hello world']);
    assert.equal(metas[0]?.isFinal, true, 'the idle flush is the turn\'s last frame: the bot sends it without the debounce');
  });

  it('debounce fires (emit #1), MORE deltas, idle → emit #2 is ONLY the new tail with isContinuation; raw concat == full text once', () => {
    const { adapter, outputs, metas } = createAdapterWithSession();

    feedTextDelta(adapter, 'First paragraph. ');
    // Debounce fires → emit #1 carries the text so far (first tail, not a continuation).
    mock.timers.tick(sseOutputBatchMs + 1);
    assert.deepEqual(outputs, ['First paragraph. ']);
    assert.equal(metas[0]?.isContinuation, false, 'first tail of a response is NOT a continuation');
    assert.equal(metas[0]?.isFinal, false, 'a debounce emit is not the turn\'s last frame');

    feedTextDelta(adapter, 'Second paragraph.');
    feedSessionIdle(adapter);
    mock.timers.tick(sseOutputBatchMs + 1);

    // emit #2 must be ONLY the new tail, never the whole accumulated text.
    assert.equal(outputs.length, 2);
    assert.equal(outputs[0], 'First paragraph. ');
    assert.equal(outputs[1], 'Second paragraph.');

    // emit #2 is a continuation → the bot appends it RAW (no separator).
    assert.equal(metas[1]?.isContinuation, true, 'a later tail of the same response IS a continuation');
    assert.equal(metas[1]?.isFinal, true, 'the idle flush is the turn\'s last frame');

    // Raw concat (bot's append semantics) reconstructs the full response —
    // each paragraph exactly once, with no inserted separator.
    assert.equal(outputs.join(''), 'First paragraph. Second paragraph.');
    assert.equal(outputs.filter(chunk => chunk.includes('First paragraph')).length, 1);
    assert.equal(outputs.filter(chunk => chunk.includes('Second paragraph')).length, 1);
  });

  it('a piece that goes on inside of a code block says so, for the message it may have to open; one behind the block does not', () => {
    const { adapter, outputs, metas } = createAdapterWithSession();
    for (const piece of ['Run:\n```bash\nls', '\npwd\n```', '\n\nDone.']) {
      feedTextDelta(adapter, piece);
      mock.timers.tick(sseOutputBatchMs + 1);
    }
    assert.equal(outputs.length, 3);
    assert.deepEqual(metas.map((meta) => meta?.openCodeBlock?.isInBlock), [undefined, true, true]);
    assert.equal(openCodeBlockAgain(outputs[1], metas[1]?.openCodeBlock ?? outsideCodeBlocks), '```\npwd\n```');
    assert.equal(openCodeBlockAgain(outputs[2], metas[2]?.openCodeBlock ?? outsideCodeBlocks), 'Done.', 'the block has ended by its own fence');
  });

  it('debounce fires, NO more deltas, idle → NO second emit (the duplicate case)', () => {
    const { adapter, outputs } = createAdapterWithSession();

    feedTextDelta(adapter, 'Only paragraph, fully streamed before idle.');
    // Debounce fires first (the common case: step-finish bookkeeping delays
    // session.idle past the 500ms window) → emit #1 = the whole text.
    mock.timers.tick(sseOutputBatchMs + 1);
    assert.deepEqual(outputs, ['Only paragraph, fully streamed before idle.']);

    // idle arrives later with NO new deltas. On the buggy code flushOutput
    // re-emitted the same full text → a 2nd identical emit. With the fix the
    // tail is empty, so nothing is emitted.
    feedSessionIdle(adapter);

    assert.equal(outputs.length, 1, 'flushOutput must not re-emit already-sent text');
  });

  it('a fresh prompt resets the emit cursor so the next response streams from scratch', () => {
    const { adapter, outputs } = createAdapterWithSession();

    feedTextDelta(adapter, 'Answer one.');
    mock.timers.tick(sseOutputBatchMs + 1);
    feedSessionIdle(adapter);
    assert.deepEqual(outputs, ['Answer one.']);

    // Simulate the prompt-send reset (sendPromptAsync zeroes both fields).
    const session = getOpenCodeSession(adapter, keyToString(key));
    session.currentResponseText = '';
    session.lastEmittedLength = 0;

    feedTextDelta(adapter, 'Answer two.');
    mock.timers.tick(sseOutputBatchMs + 1);
    assert.deepEqual(outputs, ['Answer one.', 'Answer two.']);
  });
});

describe('OpenCode compaction summary output', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it('every tail of the summary message carries isCompactionSummary; the answer after it does not', () => {
    const { adapter, outputs, metas } = createAdapterWithSession();

    // The fork stores the summary message (`summary: true`) before its text streams.
    feedAssistantMessageUpdated(adapter, 'msg_summary', { summary: true });
    feedTextDelta(adapter, 'Summary, part one. ', 'msg_summary');
    mock.timers.tick(sseOutputBatchMs + 1);
    feedTextDelta(adapter, 'Part two.', 'msg_summary');
    feedAssistantMessageUpdated(adapter, 'msg_summary', { summary: true, finish: 'stop' });

    feedTextDelta(adapter, 'Back to work.', 'msg_after');
    feedSessionIdle(adapter);

    assert.deepEqual(outputs, ['Summary, part one. ', 'Part two.', 'Back to work.']);
    assert.deepEqual(metas.map((meta) => meta?.isCompactionSummary === true), [true, true, false]);
    assert.equal(metas[1]?.isContinuation, true, 'the summary still streams as one message');
    assert.equal(metas[2]?.isContinuation, false, 'the answer after the summary starts its own message');
  });

  it('every tail of the summary names the summary message, so the bot can tell one summary from the next; an answer names none', () => {
    const { adapter, metas } = createAdapterWithSession();

    feedAssistantMessageUpdated(adapter, 'msg_summary', { summary: true });
    feedTextDelta(adapter, 'Summary, part one. ', 'msg_summary');
    mock.timers.tick(sseOutputBatchMs + 1);
    feedTextDelta(adapter, 'Part two.', 'msg_summary');
    feedAssistantMessageUpdated(adapter, 'msg_summary', { summary: true, finish: 'stop' });
    feedTextDelta(adapter, 'Back to work.', 'msg_after');
    feedSessionIdle(adapter);

    assert.deepEqual(metas.map((meta) => meta?.compactionSummaryMessageId), ['msg_summary', 'msg_summary', undefined]);
  });

  it('agent text and the first summary delta inside ONE debounce leave as two tails: the agent\'s words are not tagged as the summary, and the summary starts its own message', () => {
    const { adapter, outputs, metas } = createAdapterWithSession();

    feedAssistantMessageUpdated(adapter, 'msg_summary', { summary: true });
    feedTextDelta(adapter, 'Agent words. ', 'msg_work');
    feedTextDelta(adapter, 'Summary text.', 'msg_summary');
    feedSessionIdle(adapter);

    assert.deepEqual(outputs, ['Agent words. ', 'Summary text.']);
    assert.deepEqual(metas.map((meta) => meta?.isCompactionSummary === true), [false, true]);
    assert.deepEqual(metas.map((meta) => meta?.compactionSummaryMessageId), [undefined, 'msg_summary']);
    assert.deepEqual(metas.map((meta) => meta?.isContinuation), [false, false], 'the summary is a message of its own, not a continuation of the words before it');
  });

  it('the agent\'s answer after the summary in the SAME turn (no finish between) is not tagged as the summary and starts its own message', () => {
    const { adapter, outputs, metas } = createAdapterWithSession();

    feedAssistantMessageUpdated(adapter, 'msg_summary', { summary: true });
    feedTextDelta(adapter, 'Summary text.', 'msg_summary');
    mock.timers.tick(sseOutputBatchMs + 1);
    feedTextDelta(adapter, 'Back to work. ', 'msg_after');
    mock.timers.tick(sseOutputBatchMs + 1);
    feedTextDelta(adapter, 'More of the answer.', 'msg_after');
    feedSessionIdle(adapter);

    assert.deepEqual(outputs, ['Summary text.', 'Back to work. ', 'More of the answer.']);
    assert.deepEqual(metas.map((meta) => meta?.isCompactionSummary === true), [true, false, false], 'only the summary\'s own text is the summary');
    assert.deepEqual(metas.map((meta) => meta?.compactionSummaryMessageId), ['msg_summary', undefined, undefined]);
    assert.deepEqual(metas.map((meta) => meta?.isContinuation), [false, false, true], 'the answer starts its own message and goes on in it');
  });

  it('two summaries back to back in one buffer: each tail names the summary it is part of', () => {
    const { adapter, outputs, metas } = createAdapterWithSession();

    feedAssistantMessageUpdated(adapter, 'msg_summary_1', { summary: true });
    feedTextDelta(adapter, 'First summary.', 'msg_summary_1');
    feedAssistantMessageUpdated(adapter, 'msg_summary_2', { summary: true });
    feedTextDelta(adapter, 'Second summary.', 'msg_summary_2');
    feedSessionIdle(adapter);

    assert.deepEqual(outputs, ['First summary.', 'Second summary.']);
    assert.deepEqual(metas.map((meta) => meta?.compactionSummaryMessageId), ['msg_summary_1', 'msg_summary_2']);
    assert.deepEqual(metas.map((meta) => meta?.isContinuation), [false, false]);
  });

  it('a summary the server wrote by itself (an overflow) is not marked as one the bot issued', () => {
    const { adapter, metas } = createAdapterWithSession();

    feedAssistantMessageUpdated(adapter, 'msg_summary', { summary: true });
    feedTextDelta(adapter, 'Summary.', 'msg_summary');
    feedSessionIdle(adapter);

    assert.equal(metas[0]?.isCompactionSummary, true);
    assert.notEqual(metas[0]?.isBotIssuedCompaction, true);
  });

  it('an ordinary answer is never marked as a summary', () => {
    const { adapter, metas } = createAdapterWithSession();

    feedAssistantMessageUpdated(adapter, 'msg_1', {});
    feedTextDelta(adapter, 'Just an answer.');
    feedSessionIdle(adapter);

    assert.equal(metas.length, 1);
    assert.equal(metas[0]?.isCompactionSummary, undefined);
  });
});

describe('OpenCode flushPendingOutput (the answer\'s ordering)', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it('emits the tail still in the batch window at once and disarms the window, so the tail goes out once', () => {
    const { adapter, outputs } = createAdapterWithSession();
    feedTextDelta(adapter, 'Let me answer that. ');
    assert.deepEqual(outputs, [], 'the tail waits in the batch window');

    adapter.flushPendingOutput(key);
    assert.deepEqual(outputs, ['Let me answer that. ']);

    mock.timers.tick(sseOutputBatchMs + 50);
    assert.deepEqual(outputs, ['Let me answer that. '], 'the cleared window does not emit the tail a second time');
  });

  it('a delta after the flush goes out as a continuation of what the flush emitted, with only its own tail', () => {
    const { adapter, outputs, metas } = createAdapterWithSession();
    feedTextDelta(adapter, 'Before the answer. ');
    adapter.flushPendingOutput(key);

    feedTextDelta(adapter, 'After it.');
    mock.timers.tick(sseOutputBatchMs + 50);

    assert.deepEqual(outputs, ['Before the answer. ', 'After it.']);
    assert.equal(metas[0]?.isContinuation, false);
    assert.equal(metas[1]?.isContinuation, true);
  });

  it('drops the tool status still in its debounce: the «🔧» line of a call that posts a question never lands below the question', () => {
    const { adapter } = createAdapterWithSession();
    const statuses = collectStatuses(adapter);

    feedToolPart(adapter, 'question', { status: 'running', input: {} });
    adapter.flushPendingOutput(key);
    mock.timers.tick(1000);
    assert.deepEqual(statuses, []);

    feedToolPart(adapter, 'bash', { status: 'running', input: {} });
    mock.timers.tick(1000);
    assert.deepEqual(statuses, ['🔧 bash...'], 'the next tool shows its status as ever');
  });

  it('a running tool\'s line is its title and three dots, whatever the title ends with', () => {
    const { adapter } = createAdapterWithSession();
    const statuses: string[] = [];
    adapter.on('status', (_key: SessionKey, text: string) => { statuses.push(text); });
    for (const title of ['Run the tests', 'Run the tests and…']) {
      adapter['routeSseData'](globalEnvelope('message.part.updated', {
        part: { id: 'prt_1', sessionID: ownSessionId, messageID: 'msg_1', type: 'tool', tool: 'bash', callID: 'call_1', state: { status: 'running', title, input: {} } },
      }));
      mock.timers.tick(1000);
    }
    assert.deepEqual(statuses, ['🔧 Run the tests...', '🔧 Run the tests and…...']);
  });

  it('with no tail pending, or no session, it emits nothing', () => {
    const { adapter, outputs } = createAdapterWithSession();
    adapter.flushPendingOutput(key);
    adapter.flushPendingOutput(makeTelegramKey(-100123, 43));

    assert.deepEqual(outputs, []);
  });
});

describe('OpenCode adapter — the status line of a tool call', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  const botToolNames = ['charness_send_messages_to_user', 'charness_send_file_to_user', 'charness_answer_request'];

  for (const tool of botToolNames) {
    it(`${tool} shows none at any stage of a call that delivers: what it posted is what the topic sees`, () => {
      const { adapter } = createAdapterWithSession();
      const statuses = collectStatuses(adapter);
      for (const status of ['pending', 'running', 'completed'] as const) {
        feedToolPart(adapter, tool, { status, input: {}, title: '' });
        mock.timers.tick(1000);
      }
      assert.deepEqual(statuses, []);
    });
  }

  it('a failed send still says so', () => {
    const { adapter } = createAdapterWithSession();
    const statuses = collectStatuses(adapter);
    feedToolPart(adapter, 'charness_send_messages_to_user', { status: 'error', input: {}, error: 'no such topic' });
    mock.timers.tick(1000);
    assert.deepEqual(statuses, ['❌ charness_send_messages_to_user: no such topic']);
  });

  it('a send leaves the line of the tool that ran beside it alone', () => {
    const { adapter } = createAdapterWithSession();
    const statuses = collectStatuses(adapter);
    feedToolPart(adapter, 'bash', { status: 'completed', input: {}, title: 'Run the tests' });
    feedToolPart(adapter, 'charness_send_messages_to_user', { status: 'completed', input: {}, title: '' });
    mock.timers.tick(1000);
    assert.deepEqual(statuses, ['✅ Run the tests']);
  });

  // The bot drops a topic's status line before a message it posts THERE: a send to another topic leaves the caller's line to the adapter.
  for (const tool of botToolNames) {
    it(`${tool} failed and its retry delivered: the «❌» is taken back, once`, () => {
      const { adapter } = createAdapterWithSession();
      const events = collectStatusEvents(adapter);
      feedToolPart(adapter, tool, { status: 'error', input: {}, error: 'pass threadKey' });
      mock.timers.tick(1000);
      feedToolPart(adapter, tool, { status: 'running', input: {} });
      assert.deepEqual(events, [`❌ ${tool}: pass threadKey`], 'the failure stays until a send delivered');
      feedToolPart(adapter, tool, { status: 'completed', input: {}, title: '' });
      feedToolPart(adapter, tool, { status: 'completed', input: {}, title: '' });
      mock.timers.tick(1000);
      assert.deepEqual(events, [`❌ ${tool}: pass threadKey`, 'withdrawn']);
    });
  }

  it('a retry that delivers within the debounce of the «❌»: the line is never shown', () => {
    const { adapter } = createAdapterWithSession();
    const events = collectStatusEvents(adapter);
    feedToolPart(adapter, 'charness_send_file_to_user', { status: 'error', input: {}, error: 'no such file' });
    feedToolPart(adapter, 'charness_send_file_to_user', { status: 'completed', input: {}, title: '' });
    mock.timers.tick(1000);
    assert.deepEqual(events.filter((event) => event.startsWith('❌')), []);
  });

  it('a second failure still in the debounce does not keep the first one on the screen', () => {
    const { adapter } = createAdapterWithSession();
    const events = collectStatusEvents(adapter);
    feedToolPart(adapter, 'charness_send_file_to_user', { status: 'error', input: {}, error: 'no such file' });
    mock.timers.tick(1000);
    feedToolPart(adapter, 'charness_send_file_to_user', { status: 'error', input: {}, error: 'too big' });
    feedToolPart(adapter, 'charness_send_file_to_user', { status: 'completed', input: {}, title: '' });
    mock.timers.tick(1000);
    assert.deepEqual(events, ['❌ charness_send_file_to_user: no such file', 'withdrawn']);
  });

  it('another tool showed its line after the failed send: that line stays', () => {
    const { adapter } = createAdapterWithSession();
    const events = collectStatusEvents(adapter);
    feedToolPart(adapter, 'charness_send_messages_to_user', { status: 'error', input: {}, error: 'pass threadKey' });
    mock.timers.tick(1000);
    feedToolPart(adapter, 'bash', { status: 'completed', input: {}, title: 'Run the tests' });
    feedToolPart(adapter, 'charness_send_messages_to_user', { status: 'completed', input: {}, title: '' });
    mock.timers.tick(1000);
    assert.deepEqual(events, ['❌ charness_send_messages_to_user: pass threadKey', '✅ Run the tests']);
  });

  it('a failure of another tool is not a send\'s to take back', () => {
    const { adapter } = createAdapterWithSession();
    const events = collectStatusEvents(adapter);
    feedToolPart(adapter, 'bash', { status: 'error', input: {}, error: 'exit 1' });
    mock.timers.tick(1000);
    feedToolPart(adapter, 'charness_send_messages_to_user', { status: 'completed', input: {}, title: '' });
    mock.timers.tick(1000);
    assert.deepEqual(events, ['❌ bash: exit 1']);
  });
});
