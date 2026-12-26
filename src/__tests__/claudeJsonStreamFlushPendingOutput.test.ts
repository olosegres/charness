/**
 * @description The json-stream adapter's `flushPendingOutput`: the text the agent streamed just before it called
 * `answer_request` is either still in `stdout.jsonl` (the tail poll lags the process) or in the adapter's own 350 ms batch
 * window, so the bot — which lands its output queue before it posts the answer — asks the adapter to emit that text NOW.
 * The flush must read the tail, emit exactly the unsent tail (never the text twice, with the batch timer disarmed), leave
 * the turn running (it is not a final flush) and be a no-op without a pending tail or a session. The batch window runs on
 * mock timers; the tail is a real `stdout.jsonl` in a temp dir. A tool call flushes the batch the same way before its status
 * (TGC-69): the text written before the call lands above the call's status, and the first text after the call says that it starts a new
 * message (TGC-58) — on the real lines of a call, whether they are read in one poll or in several. What the topic shows of it is
 * `midTurnAnswerReminderE2e.test.ts` › the turns whose text goes on after a tool call.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import type { OutboundHints } from '../platform/outbound';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { getJsonStreamSessionPaths } from '../utils/jsonStreamHost';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';

const key: SessionKey = makeTelegramKey(-100999444, 42);
/** The adapter's batch window, with a margin: a tick past it fires any timer the flush left armed. */
const batchWindowWithMarginMs = 350 + 50;

/** A text delta as the CLI streams it (the stream-json line the tail poll reads). */
function buildTextDeltaLine(text: string): string {
  return JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }) + '\n';
}

function createAdapterWithSession(dir: string): { adapter: ClaudeJsonStreamAdapter; session: StreamSession; outputs: Array<{ text: string; meta?: OutboundHints }> } {
  const adapter = new ClaudeJsonStreamAdapter();
  const session = createStreamSessionFixture({ key, sessionId: 'sess-flush', paths: getJsonStreamSessionPaths(dir) });
  adapter['sessions'].set(keyToString(key), session);
  const outputs: Array<{ text: string; meta?: OutboundHints }> = [];
  adapter.on('output', (_key: SessionKey, text: string, meta?: OutboundHints) => outputs.push({ text, ...(meta === undefined ? {} : { meta }) }));
  return { adapter, session, outputs };
}

describe('claude-json-stream flushPendingOutput', () => {
  let dir: string;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-flush-'));
  });
  afterEach(() => {
    mock.timers.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('emits the text still in the batch window at once — as a non-final output — and disarms the window, so the text goes out once', () => {
    const { adapter, session, outputs } = createAdapterWithSession(dir);
    adapter['appendAnswerDelta'](session, 'Let me answer that. ');
    assert.equal(outputs.length, 0, 'the text waits in the batch window');

    adapter.flushPendingOutput(key);

    assert.deepEqual(outputs, [{ text: 'Let me answer that. ', meta: {} }]);
    assert.equal(session.outputTimer, null, 'the window is disarmed');
    mock.timers.tick(batchWindowWithMarginMs);
    assert.equal(outputs.length, 1, 'the cleared window does not emit the text a second time');
  });

  it('a delta after the flush emits only its own tail when the window ends', () => {
    const { adapter, session, outputs } = createAdapterWithSession(dir);
    adapter['appendAnswerDelta'](session, 'Before the answer. ');
    adapter.flushPendingOutput(key);

    adapter['appendAnswerDelta'](session, 'After it.');
    mock.timers.tick(batchWindowWithMarginMs);

    assert.deepEqual(outputs.map((output) => output.text), ['Before the answer. ', 'After it.']);
  });

  it('reads the text the process wrote since the last poll, then emits it: a tool call right behind the text does not overtake it', () => {
    const { adapter, session, outputs } = createAdapterWithSession(dir);
    fs.writeFileSync(session.paths.stdoutFile, buildTextDeltaLine('Written, not polled yet.'));
    assert.equal(outputs.length, 0, 'the poll has not read the line');

    adapter.flushPendingOutput(key);

    assert.deepEqual(outputs.map((output) => output.text), ['Written, not polled yet.']);
    mock.timers.tick(batchWindowWithMarginMs);
    assert.equal(outputs.length, 1, 'the text goes out once');
  });

  it('called from inside the adapter\'s own handling of a chunk it emits the batch but does not read the tail again: the lines behind the chunk must not be handled ahead of its own', () => {
    // The question event is handled while the tail's chunk is applied; the bot lands the text before the question from there.
    const { adapter, session, outputs } = createAdapterWithSession(dir);
    adapter['appendAnswerDelta'](session, 'Text before the question. ');
    fs.writeFileSync(session.paths.stdoutFile, buildTextDeltaLine('A line behind the chunk being applied.'));
    session.applyingChunk = { isPersistDeferred: false };

    adapter.flushPendingOutput(key);

    assert.deepEqual(outputs.map((output) => output.text), ['Text before the question. '], 'the batch is emitted, the file is not read');
    assert.equal(session.tail.consumedBytes, 0, 'nothing was consumed from the log');
  });

  it('an adopted session the boot still holds is not read: its downtime replay waits for the boot\'s release, and the flush logs nothing', () => {
    // The boot reads an adopted tail only once it restored what the replay is read against (`releaseAdoptedTails`); an agent
    // that answers during the boot gets its answer posted without its held text landed first, and that is no fault to warn of.
    const { adapter, session, outputs } = createAdapterWithSession(dir);
    fs.writeFileSync(session.paths.stdoutFile, buildTextDeltaLine('Written while the bot was down.'));
    session.isTailHeld = true;
    const warnings = mock.method(console, 'warn', () => {});
    try {
      adapter.flushPendingOutput(key);
      assert.equal(warnings.mock.callCount(), 0, 'no warning: the flush decides nothing on the held state');
    } finally {
      warnings.mock.restore();
    }
    assert.equal(session.tail.consumedBytes, 0, 'nothing was read from the held tail');
    assert.deepEqual(outputs, []);
  });

  it('a tool call read right behind the text (one poll): the text is emitted BEFORE the tool\'s status, once — the status is the boundary after it (TGC-69)', () => {
    const { adapter, session, outputs } = createAdapterWithSession(dir);
    const events: string[] = [];
    adapter.on('output', (_key: SessionKey, text: string) => events.push(`output:${text}`));
    adapter.on('status', (_key: SessionKey, status: string) => events.push(`status:${status}`));
    adapter['appendAnswerDelta'](session, 'Sending it.');

    adapter['handleToolUse'](session, { kind: 'toolUse', tool: 'mcp__charness__send_messages_to_user', toolUseId: 'toolu_1', isSubagent: false });

    assert.deepEqual(events, ['output:Sending it.', 'status:🔧 mcp__charness__send_messages_to_user']);
    mock.timers.tick(batchWindowWithMarginMs);
    assert.deepEqual(outputs.map((output) => output.text), ['Sending it.'], 'the text goes out once');
  });

  describe('the text after a tool call says that it starts a new message', () => {
    const toolUseLine = (tool: string, toolUseId: string, parentToolUseId: string | null = null): string => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: tool, input: {} }] }, parent_tool_use_id: parentToolUseId }) + '\n';
    const toolResultLine = (toolUseId: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done' }] }, parent_tool_use_id: null }) + '\n';

    /** Write the lines the process wrote since the last poll and emit what they hold, as the bot's own flush does. */
    function streamLines(adapter: ClaudeJsonStreamAdapter, session: StreamSession, ...lines: string[]): void {
      fs.appendFileSync(session.paths.stdoutFile, lines.join(''));
      adapter.flushPendingOutput(key);
    }

    for (const tool of ['mcp__charness__send_messages_to_user', 'Read']) {
      it(`${tool}: the first text after it carries the mark, the rest of that text does not`, () => {
        const { adapter, session, outputs } = createAdapterWithSession(dir);
        streamLines(adapter, session, buildTextDeltaLine('Before.'), toolUseLine(tool, 'toolu_1'));
        streamLines(adapter, session, toolResultLine('toolu_1'));
        streamLines(adapter, session, buildTextDeltaLine('After'));
        streamLines(adapter, session, buildTextDeltaLine(' it.'));

        assert.deepEqual(outputs, [{ text: 'Before.', meta: {} }, { text: 'After', meta: { startsNewMessage: true } }, { text: ' it.', meta: {} }]);
      });
    }

    it('the call, its result and the text after it in one poll: the same', () => {
      const { adapter, session, outputs } = createAdapterWithSession(dir);
      streamLines(adapter, session, buildTextDeltaLine('Before.'), toolUseLine('Read', 'toolu_1'), toolResultLine('toolu_1'), buildTextDeltaLine('After.'));

      assert.deepEqual(outputs, [{ text: 'Before.', meta: {} }, { text: 'After.', meta: { startsNewMessage: true } }]);
    });

    it('a blank text after the call is no output of its own and does not use the mark up: it waits for the words after it, which carry it', () => {
      const { adapter, session, outputs } = createAdapterWithSession(dir);
      streamLines(adapter, session, toolUseLine('Read', 'toolu_1'), toolResultLine('toolu_1'), buildTextDeltaLine('\n\n'));
      assert.deepEqual(outputs, []);
      streamLines(adapter, session, buildTextDeltaLine('After.'));

      assert.deepEqual(outputs, [{ text: '\n\nAfter.', meta: { startsNewMessage: true } }]);
    });

    it('a text in two parts with no call in between, and a text around a sub-agent\'s own call: no mark', () => {
      const { adapter, session, outputs } = createAdapterWithSession(dir);
      streamLines(adapter, session, buildTextDeltaLine('One'));
      streamLines(adapter, session, buildTextDeltaLine(' text'));
      streamLines(adapter, session, toolUseLine('Read', 'toolu_child', 'toolu_parent'), buildTextDeltaLine(', whole.'));

      assert.deepEqual(outputs, [{ text: 'One', meta: {} }, { text: ' text', meta: {} }, { text: ', whole.', meta: {} }]);
    });

    it('a «Claude error» line starts a message whether a tool was called before it or not: it never continues the agent\'s text', () => {
      const errorResultLine = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'something broke' }) + '\n';
      const errorOutput = { text: 'Claude error: something broke', meta: { isFinal: true, startsNewMessage: true } };

      const afterCall = createAdapterWithSession(dir);
      streamLines(afterCall.adapter, afterCall.session, buildTextDeltaLine('Before.'), toolUseLine('Read', 'toolu_1'), toolResultLine('toolu_1'), errorResultLine);
      assert.deepEqual(afterCall.outputs, [{ text: 'Before.', meta: {} }, errorOutput]);

      fs.rmSync(afterCall.session.paths.stdoutFile);
      const afterText = createAdapterWithSession(dir);
      streamLines(afterText.adapter, afterText.session, buildTextDeltaLine('Half a sent'), errorResultLine);
      assert.deepEqual(afterText.outputs, [{ text: 'Half a sent', meta: { isFinal: true } }, errorOutput]);
    });
  });

  it('with no text pending, or no session, it emits nothing', () => {
    const { adapter, session, outputs } = createAdapterWithSession(dir);
    adapter.flushPendingOutput(key);
    adapter['appendAnswerDelta'](session, 'Sent already.');
    adapter.flushPendingOutput(key);
    adapter.flushPendingOutput(key);
    adapter.flushPendingOutput(makeTelegramKey(-100999444, 43));

    assert.deepEqual(outputs.map((output) => output.text), ['Sent already.']);
  });
});
