/**
 * @description Unit coverage for the discrete-message send service behind the
 * `send_messages_to_user` MCP tool: each item is delivered as its OWN message
 * (never merged), an over-long text input is split defensively, blank strings
 * are skipped, a target-resolution failure short-circuits, cancellation stops
 * between items AND when it is raised from inside an in-flight attachment send,
 * and — the attachment extension — an item with a `path` routes
 * through the injected file-send pipeline (caption/asFile/authorizedWorkDir
 * threaded), mixed batches preserve order, an all-empty object is rejected, and
 * every item is tried and reported on its own — one of unknown outcome is never sent again and stops nothing,
 * one that failed for a reason that may pass is tried once more (TGC-58) —, the tool's own status frame is dropped, and the
 * agent's streamed text is landed BEFORE anything is posted (a landing that fails never
 * holds the messages back, a call that resolves no target lands nothing).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { splitMessage } from '../connectors/telegram/messageSplit';
import { mock, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  createSendMessagesToThread,
  type MessageChunkSendOutcome,
  type SendMessagesToThreadDeps,
  type SendMessagesToThreadResult,
} from '../utils/messageSendService';
import type {
  SendFilesToThread,
  SendFilesToThreadOptions,
  SendFilesToThreadResult,
} from '../utils/fileSendService';
import { classifyFileSendKind } from '../utils/fileSendPlan';
import { getAbortError } from '../utils';
import { startSendTimeLimit, uploadCutOffAdvice } from '../utils/sendTimeLimit';
import { streamedOutputLandingLimitMs } from '../utils/streamedOutputLanding';
import { createToolSendLine, type ToolSendLineDeps } from '../utils/toolSendLine';
import { postAtOnce } from './postAtOnce';

interface FileCall {
  threadKey: string;
  options: SendFilesToThreadOptions;
}

interface Recorder {
  /** Text chunks handed to `sendChunk`, in order. */
  sent: string[];
  /** Resolved targets each text chunk went to. */
  targets: string[];
  /** Every attachment call handed to `sendFiles`. */
  fileCalls: FileCall[];
  /** Unified interleaved event log proving text/file ordering (`text:…` / `file:…`). */
  events: string[];
  /** Targets whose tool status frame was dropped, in order. */
  toolStatusDrops: string[];
}

/** A sender over a line of its own (`toolSendLine.ts`), as the bot wires it; the steps before a post can be overridden with the rest. */
function createService(
  { landStreamedOutput, dropToolStatus, ...overrides }: Partial<SendMessagesToThreadDeps<string> & Omit<ToolSendLineDeps<string>, 'getConversation'>> = {},
): { service: ReturnType<typeof createSendMessagesToThread<string>>; recorder: Recorder } {
  const recorder: Recorder = { sent: [], targets: [], fileCalls: [], events: [], toolStatusDrops: [] };
  const defaultSendFiles: SendFilesToThread = async (threadKey, options) => {
    recorder.fileCalls.push({ threadKey, options });
    recorder.events.push(`file:${options.paths.join(',')}`);
    // What the real pipeline reports: the extension's kind, except `asFile` sends a document.
    const sentKinds = options.paths.map((filePath) => (options.asFile ? 'document' : classifyFileSendKind(filePath)));
    return { ok: true, summary: `Sent ${options.paths.length} file(s) to the topic.`, sentKinds };
  };
  const service = createSendMessagesToThread<string>({
    resolveTarget: (threadKey) => ({ ok: true, target: threadKey }),
    sendChunk: async (target, chunk) => {
      recorder.targets.push(target);
      recorder.sent.push(chunk);
      recorder.events.push(`text:${chunk}`);
      return { kind: 'sent', messageId: recorder.sent.length };
    },
    sendFiles: defaultSendFiles,
    splitMessage,
    maxMessageLength: 10,
    measureRendered: (chunk) => chunk.length,
    postInTurn: createToolSendLine<string>({
      getConversation: (target) => target,
      landStreamedOutput: landStreamedOutput ?? (async () => {}),
      dropToolStatus: dropToolStatus ?? (async (target) => { recorder.toolStatusDrops.push(target); }),
    }),
    checkIsAgentMessage: () => true,
    recordAgentMessages: async () => {},
    ...overrides,
  });
  return { service, recorder };
}

test('sends each input string as its own message, in order', async () => {
  const { service, recorder } = createService();
  const result = await service('-100:1', { messages: ['first', 'second', 'third'] });
  assert.deepEqual(recorder.sent, ['first', 'second', 'third']);
  assert.deepEqual(recorder.targets, ['-100:1', '-100:1', '-100:1']);
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.summary, 'Delivered 3 messages: 3 texts.');
  assert.equal(result.ok && result.undeliveredCount, 0);
});

test('never merges two distinct short inputs into one message', async () => {
  const { service, recorder } = createService();
  await service('-100:1', { messages: ['a', 'b'] });
  // Both are far under the cap, yet stay separate — the anti-glue guarantee.
  assert.equal(recorder.sent.length, 2);
});

test('splits a single over-long input into multiple messages', async () => {
  const { service, recorder } = createService();
  // 25 chars, cap 10 → three chunks (10 / 10 / 5), all delivered separately.
  const long = 'x'.repeat(25);
  const result = await service('-100:1', { messages: [long] });
  assert.equal(recorder.sent.length, 3);
  assert.equal(recorder.sent.join(''), long);
  assert.equal(result.ok && result.summary, 'Delivered 3 messages: 3 texts.');
});

test('skips a blank (whitespace-only) input without posting an empty bubble', async () => {
  const { service, recorder } = createService();
  const result = await service('-100:1', { messages: ['real', '   ', 'also real'] });
  assert.deepEqual(recorder.sent, ['real', 'also real']);
  assert.equal(result.ok && result.summary, 'Delivered 2 messages: 2 texts.');
});

test('singular summary for a single delivered message', async () => {
  const { service } = createService();
  const result = await service('-100:1', { messages: ['solo'] });
  assert.equal(result.ok && result.summary, 'Delivered 1 message: 1 text.');
  assert.deepEqual(result.ok && result.sentMessageIds, [1], 'the sent id comes back for the caller to pin or edit');
});

test('total send failure returns an error, not a false success', async () => {
  const { service } = createService({ sendChunk: async () => ({ kind: 'failed', isRetryable: false, reason: 'Forbidden: the topic is closed' }) });
  const result = await service('-100:1', { messages: ['a', 'b'] });
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.error : '', /Failed to deliver any message/);
});

test('partial send failure stays ok but reports the landed/attempted split', async () => {
  let calls = 0;
  const { service } = createService({
    // First message lands, second fails.
    sendChunk: async () => {
      calls += 1;
      return calls === 1 ? { kind: 'sent', messageId: calls } : { kind: 'failed', isRetryable: false, reason: 'Bad Request: message is too long' };
    },
  });
  const result = await service('-100:1', { messages: ['a', 'b'] });
  assert.equal(result.ok, true);
  assert.match(result.ok ? result.summary : '', /^Delivered 1 of 2 messages \(1 failed to send\): 1 text\.\nItem 2 \(text "b"\): not delivered/);
  assert.equal(result.ok && result.undeliveredCount, 1);
  assert.deepEqual(result.ok && result.sentMessageIds, [1], 'only the message that landed is listed');
});

test('a target-resolution failure short-circuits before any send', async () => {
  const { service, recorder } = createService({
    resolveTarget: () => ({ ok: false, error: 'invalid threadKey "bad"' }),
  });
  const result = await service('bad', { messages: ['x', 'y'] });
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error, 'invalid threadKey "bad"');
  assert.equal(recorder.sent.length, 0);
});

test('an already-aborted signal delivers nothing', async () => {
  const { service, recorder } = createService();
  const controller = new AbortController();
  controller.abort();
  const result = await service('-100:1', { messages: ['x', 'y'], timeLimit: startSendTimeLimit(undefined, controller.signal) });
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error, 'cancelled after delivering 0 messages; not sent: items 1, 2.');
  assert.equal(recorder.sent.length, 0);
});

test('cancellation between messages stops further delivery', async () => {
  const controller = new AbortController();
  const recorder: Recorder = { sent: [], targets: [], fileCalls: [], events: [], toolStatusDrops: [] };
  const service = createSendMessagesToThread<string>({
    resolveTarget: (threadKey) => ({ ok: true, target: threadKey }),
    sendChunk: async (_target, chunk) => {
      recorder.sent.push(chunk);
      // Abort right after the first message lands; the loop must stop before the second.
      controller.abort();
      return { kind: 'sent', messageId: recorder.sent.length };
    },
    sendFiles: async (threadKey, options) => {
      recorder.fileCalls.push({ threadKey, options });
      return { ok: true, summary: 'sent', sentKinds: ['document'] };
    },
    splitMessage,
    maxMessageLength: 10,
    measureRendered: (chunk) => chunk.length,
    postInTurn: postAtOnce,
    checkIsAgentMessage: () => true,
    recordAgentMessages: async () => {},
  });
  const result = await service('-100:1', {
    messages: ['first', 'second'],
    timeLimit: startSendTimeLimit(undefined, controller.signal),
  });
  assert.deepEqual(recorder.sent, ['first']);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error, 'cancelled after delivering 1 message; not sent: item 2.');
});

// ─── attachment items ────────────────────────────────────────────────

test('an attachment item routes to the file-send pipeline with caption/asFile/authorizedWorkDir', async () => {
  const { service, recorder } = createService();
  const result = await service('-100:7', {
    messages: [{ path: 'chart.png', text: 'my caption', asFile: true }],
    authorizedWorkDir: '/work/dir',
  });
  assert.equal(recorder.sent.length, 0);
  assert.equal(recorder.fileCalls.length, 1);
  assert.equal(recorder.fileCalls[0].threadKey, '-100:7');
  assert.deepEqual(recorder.fileCalls[0].options.paths, ['chart.png']);
  assert.equal(recorder.fileCalls[0].options.caption, 'my caption');
  assert.equal(recorder.fileCalls[0].options.asFile, true);
  assert.equal(recorder.fileCalls[0].options.authorizedWorkDir, '/work/dir');
  assert.equal(result.ok && result.summary, 'Delivered 1 message: 1 document.');
});

test('an attachment item without text or workdir sends no caption and no authorizedWorkDir', async () => {
  const { service, recorder } = createService();
  const result = await service('-100:1', { messages: [{ path: 'a.png' }] });
  assert.equal(recorder.fileCalls.length, 1);
  assert.equal(recorder.fileCalls[0].options.caption, undefined);
  assert.equal(recorder.fileCalls[0].options.asFile, undefined);
  assert.equal(recorder.fileCalls[0].options.authorizedWorkDir, undefined);
  assert.equal(result.ok && result.summary, 'Delivered 1 message: 1 photo.');
});

test('an object item with only text is a plain text message', async () => {
  const { service, recorder } = createService();
  const result = await service('-100:1', { messages: [{ text: 'just text' }] });
  assert.deepEqual(recorder.sent, ['just text']);
  assert.equal(recorder.fileCalls.length, 0);
  assert.equal(result.ok && result.summary, 'Delivered 1 message: 1 text.');
});

test('a mixed batch waits for an attachment before sending later text', async () => {
  let markFileStarted = (): void => {};
  let releaseFile = (_result: SendFilesToThreadResult): void => {};
  const fileStarted = new Promise<void>((resolve) => { markFileStarted = resolve; });
  const fileResult = new Promise<SendFilesToThreadResult>((resolve) => { releaseFile = resolve; });
  const { service, recorder } = createService({
    sendFiles: async (_threadKey, options) => {
      recorder.events.push(`file:${options.paths.join(',')}`);
      markFileStarted();
      return fileResult;
    },
  });
  const resultPromise = service('-100:1', {
    messages: ['intro', { path: 'a.png', text: 'cap' }, 'outro'],
  });

  await fileStarted;
  assert.deepEqual(recorder.events, ['text:intro', 'file:a.png']);
  releaseFile({ ok: true, summary: 'sent', sentKinds: ['photo'] });

  const result = await resultPromise;
  assert.deepEqual(recorder.events, ['text:intro', 'file:a.png', 'text:outro']);
  assert.equal(result.ok && result.summary, 'Delivered 3 messages: 2 texts, 1 photo.');
});

// ─── the summary says what was sent, per kind ────────────────────────

test('the summary counts every kind sent, in a fixed order, singular and plural', async () => {
  const { service } = createService();
  const result = await service('-100:1', {
    messages: [{ path: 'a.png' }, 'hello', { path: 'clip.mp4' }, { path: 'b.png' }, { path: 'loop.gif' }, { path: 'notes.txt' }, { path: 'c.pdf' }],
  });
  assert.equal(result.ok && result.summary, 'Delivered 7 messages: 1 text, 2 photos, 1 video, 1 animation, 2 documents.');
});

test('the summary reports what the pipeline sent, not the kind the extension suggests', async () => {
  // An over-cap photo is sent as a document: the pipeline says so, and so does the summary.
  const { service } = createService({
    sendFiles: async () => ({ ok: true, summary: 'sent', sentKinds: ['document'] }),
  });
  const result = await service('-100:1', { messages: [{ path: 'huge.png' }] });
  assert.equal(result.ok && result.summary, 'Delivered 1 message: 1 document.');
});

test('a failed attachment is left out of the per-kind counts', async () => {
  const { service } = createService({
    sendFiles: async () => ({ ok: false, error: 'cannot read a.png: ENOENT' }),
  });
  const result = await service('-100:1', { messages: ['ok text', { path: 'a.png' }, { path: 'b.png' }] });
  assert.equal(
    result.ok && result.summary,
    'Delivered 1 of 3 messages (2 failed to send): 1 text.\nItem 2 (a.png): not delivered — cannot read a.png: ENOENT.\n'
      + 'Item 3 (b.png): not delivered — cannot read a.png: ENOENT.\nItems delivered: 1.\nA failed item or part did not reach the topic: send it again if it is still needed.',
  );
});

test('an all-empty object is rejected before anything is sent', async () => {
  const { service, recorder } = createService();
  const result = await service('-100:1', { messages: [{}] });
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.error : '', /non-empty text or path/);
  assert.equal(recorder.events.length, 0);
});

test('an object with only whitespace text and no path is rejected', async () => {
  const { service, recorder } = createService();
  const result = await service('-100:1', { messages: ['ok', { text: '   ' }] });
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.error : '', /non-empty text or path/);
  // Validation happens up front, so the preceding valid item is NOT sent either.
  assert.equal(recorder.events.length, 0);
});

test('a failed attachment stays a partial success and names the attachment error', async () => {
  const failingSendFiles: SendFilesToThread = async () => ({
    ok: false,
    error: 'cannot read a.png: ENOENT',
  });
  const { service } = createService({ sendFiles: failingSendFiles });
  const result = await service('-100:1', { messages: ['ok text', { path: 'a.png' }] });
  assert.equal(result.ok, true);
  assert.equal(
    result.ok && result.summary,
    'Delivered 1 of 2 messages (1 failed to send): 1 text.\nItem 2 (a.png): not delivered — cannot read a.png: ENOENT.\nItems delivered: 1.\n'
      + 'A failed item or part did not reach the topic: send it again if it is still needed.',
  );
  assert.equal(result.ok && result.undeliveredCount, 1, 'the failed attachment counts as undelivered');
});

test('an attachment-only batch that fails returns an error naming the attachment cause', async () => {
  const failingSendFiles: SendFilesToThread = async () => ({ ok: false, error: 'bad path' });
  const { service } = createService({ sendFiles: failingSendFiles });
  const result = await service('-100:1', { messages: [{ path: 'a.png' }] });
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.error : '', /Failed to deliver any message/);
  assert.match(!result.ok ? result.error : '', /\nItem 1 \(a\.png\): not delivered — bad path\./);
});

test('an abort DURING an attachment send comes back as the structured cancellation', async () => {
  // `sendFiles` REJECTS on abort (it rethrows `getAbortError`) instead of
  // returning, and nothing caught it — so a batch cancelled mid-upload let the
  // raw abort escape the whole service. The agent then never learned that
  // `intro` had already landed and would re-send the whole batch, posting it
  // twice. It must read as the same graceful cancellation the between-items
  // check produces, naming the count already delivered.
  const controller = new AbortController();
  const { service, recorder } = createService({
    sendFiles: async (_threadKey, options) => {
      // Mirror the real pipeline: abort arrives while the upload is in flight.
      controller.abort();
      throw getAbortError(options.signal ?? controller.signal);
    },
  });

  const result = await service('-100:1', {
    messages: ['intro', { path: 'chart.png' }, 'outro'],
    timeLimit: startSendTimeLimit(undefined, controller.signal),
  });

  assert.deepEqual(recorder.sent, ['intro'], 'only the pre-abort text landed');
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error, 'cancelled after delivering 1 message; not sent: items 2, 3.');
});

test('an abort carrying a custom reason is still a graceful cancellation', async () => {
  // The MCP cancellation notification aborts with a STRING reason, so
  // `getAbortError` synthesises a fresh `AbortError` rather than returning the
  // reason — detection must key on the error identity, not on its message text.
  const controller = new AbortController();
  const { service } = createService({
    sendFiles: async (_threadKey, options) => {
      controller.abort('client cancelled the request');
      throw getAbortError(options.signal ?? controller.signal);
    },
  });

  const result = await service('-100:1', {
    messages: ['intro', { path: 'chart.png' }],
    timeLimit: startSendTimeLimit(undefined, controller.signal),
  });

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error, 'cancelled after delivering 1 message; not sent: item 2.');
});

test('an exception nobody expected does not lose the batch: its item is of unknown outcome, not sent again, and the rest goes on', async () => {
  let uploads = 0;
  const { service, recorder } = createService({
    sendFiles: async () => {
      uploads += 1;
      throw new Error('disk exploded');
    },
  });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: ['intro', { path: 'chart.png' }, 'outro'] });

    assert.equal(uploads, 1);
    assert.deepEqual(recorder.sent, ['intro', 'outro']);
    assert.equal('kind' in result && result.kind, 'deliveryUnknown', 'not a silent «cancelled», nor a success');
    assert.match(!result.ok ? result.error : '', /\nItem 2 \(chart\.png\): delivery unknown — disk exploded/);
    assert.match(String(warned.mock.calls[0].arguments[0]), /item 2 of 3 \(chart\.png\): delivery unknown — disk exploded/);
  } finally {
    warned.mock.restore();
  }
});

test('a cancelled call does not send a failed message again', async () => {
  const controller = new AbortController();
  let calls = 0;
  const { service } = createService({
    sendChunk: async () => {
      calls += 1;
      controller.abort();
      return { kind: 'failed', isRetryable: true, reason: 'Bad Gateway' };
    },
  });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: ['first', 'second'], timeLimit: startSendTimeLimit(undefined, controller.signal) });
    assert.equal(calls, 1);
    assert.match(!result.ok ? result.error : '', /^cancelled after delivering 0 messages; not sent: item 2\.\nItem 1 \(text "first"\): not delivered — Bad Gateway\./);
  } finally {
    warned.mock.restore();
  }
});

test('an aborted batch still reports deliveryUnknown when the file send returns it', async () => {
  // Ordering invariant of the real pipeline: `sendFiles` maps an ambiguous
  // delivery to a RETURNED `deliveryUnknown` result BEFORE it considers the
  // abort, and the new catch must not shadow that — a delivery whose outcome is
  // unknown MUST NOT be retried, so it can never be downgraded to "cancelled".
  const controller = new AbortController();
  const { service } = createService({
    sendFiles: async () => {
      controller.abort();
      return {
        ok: false,
        kind: 'deliveryUnknown',
        error: 'Telegram delivery outcome is unknown: socket hang up',
      } satisfies SendFilesToThreadResult;
    },
  });

  const result = await service('-100:1', {
    messages: ['intro', { path: 'chart.png' }],
    timeLimit: startSendTimeLimit(undefined, controller.signal),
  });

  assert.equal(result.ok, false);
  assert.equal('kind' in result && result.kind, 'deliveryUnknown');
  assert.match(!result.ok ? result.error : '', /\nItem 2 \(chart\.png\): delivery unknown — Telegram delivery outcome is unknown: socket hang up/);
});

test('cancellation stops a following attachment send', async () => {
  const controller = new AbortController();
  const { service, recorder } = createService({
    sendChunk: async () => {
      controller.abort();
      return { kind: 'sent', messageId: 1 };
    },
  });
  const result = await service('-100:1', {
    messages: ['first', { path: 'a.png' }],
    timeLimit: startSendTimeLimit(undefined, controller.signal),
  });
  assert.equal(recorder.fileCalls.length, 0);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error, 'cancelled after delivering 1 message; not sent: item 2.');
});

test('lands the text the agent streamed FIRST, so every message is posted below it', async () => {
  const landedTargets: string[] = [];
  const { service, recorder } = createService({
    // A landing that takes a round trip, as the real flush does: the messages must still wait for it.
    landStreamedOutput: async (target) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      landedTargets.push(target);
      recorder.events.push('landed');
    },
  });

  await service('-100:1', { messages: ['first', 'second'] });

  assert.deepEqual(recorder.events, ['landed', 'text:first', 'text:second']);
  assert.deepEqual(landedTargets, ['-100:1']);
});

test('lands once per call, before an attachment as before a text', async () => {
  const { service, recorder } = createService({ landStreamedOutput: async () => { recorder.events.push('landed'); } });

  await service('-100:1', { messages: [{ path: 'a.png' }, 'tail'] });

  assert.deepEqual(recorder.events, ['landed', 'file:a.png', 'text:tail']);
});

test('a landing that fails is logged and the messages are still posted', async () => {
  const logged = mock.method(console, 'error', () => {});
  try {
    const { service, recorder } = createService({
      landStreamedOutput: async () => { throw new Error('the send path is down'); },
    });

    const result = await service('-100:1', { messages: ['still here'] });

    assert.equal(result.ok && result.summary, 'Delivered 1 message: 1 text.');
    assert.deepEqual(recorder.sent, ['still here']);
    assert.equal(logged.mock.callCount(), 1, 'the failure is reported, not swallowed');
    assert.match(String(logged.mock.calls[0].arguments.join(' ')), /the send path is down/);
  } finally {
    logged.mock.restore();
  }
});

test('a landing that never ends is given up on after the limit: the messages are posted anyway, so a hung send cannot hold the agent\'s tool call', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const { service, recorder } = createService({ landStreamedOutput: () => new Promise<void>(() => {}) });

    const posting = service('-100:1', { messages: ['posted'] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(recorder.sent, [], 'nothing is posted while the landing may still end');

    mock.timers.tick(streamedOutputLandingLimitMs);
    const result = await posting;

    assert.equal(result.ok && result.summary, 'Delivered 1 message: 1 text.');
    assert.deepEqual(recorder.sent, ['posted']);
    const warnings = warned.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(warnings.length, 2, 'the long wait and the give-up, each once');
    assert.match(warnings[0], /a tool send has waited 5 s for the text before it to land/);
    assert.match(warnings[1], /the streamed text was still going out 60 s after it was asked for/);
  } finally {
    warned.mock.restore();
    mock.timers.reset();
  }
});

test('lands nothing for a call that posts nothing: an invalid item or an unresolvable target', async () => {
  const { service, recorder } = createService({
    landStreamedOutput: async () => { recorder.events.push('landed'); },
    resolveTarget: (threadKey) => (threadKey === '-100:1' ? { ok: true, target: threadKey } : { ok: false, error: 'no such topic' }),
  });

  assert.equal((await service('-100:1', { messages: [{}] })).ok, false);
  assert.equal((await service('-100:2', { messages: ['x'] })).ok, false);

  assert.deepEqual(recorder.events, []);
});

// ─── per item: every item is tried, and each is reported on its own (TGC-58) ───

test('the reported batch: six photos, the second of unknown outcome — the other five are still sent, and the result names item 2 alone', async () => {
  const photos = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png'];
  const { service, recorder } = createService({
    sendFiles: async (threadKey, options) => {
      recorder.fileCalls.push({ threadKey, options });
      if (options.paths[0] === 'b.png') {
        return { ok: false, kind: 'deliveryUnknown', error: 'Telegram delivery outcome is unknown: Telegram did not respond within 30000 ms after upload completed' };
      }
      return { ok: true, summary: 'Sent 1 file: 1 photo.', sentKinds: ['photo'] };
    },
  });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: photos.map((path) => ({ path, text: `shot ${path}` })) });

    assert.deepEqual(recorder.fileCalls.map((call) => call.options.paths[0]), photos, 'every photo is tried, in order');
    assert.equal(result.ok, false);
    assert.equal('kind' in result && result.kind, 'deliveryUnknown', 'the agent is still told not to resend blindly');
    const text = !result.ok ? result.error : '';
    assert.match(text, /^Delivered 5 of 6 messages \(1 of unknown outcome\): 5 photos\./);
    assert.match(text, /\nItem 2 \(b\.png\): delivery unknown — Telegram delivery outcome is unknown: Telegram did not respond within 30000 ms/);
    assert.match(text, /\nItems delivered: 1, 3, 4, 5, 6\./);
    assert.doesNotMatch(text, /Item [13456] \(/, 'only the item that is not known to have landed gets a line of its own');
    // Want 3: the cause of the unknown outcome is in the journal, with the item it belongs to.
    const lines = warned.mock.calls.map((call) => call.arguments.map(String).join(' '));
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /-100:1 .*item 2 of 6 \(b\.png\): delivery unknown — Telegram delivery outcome is unknown: Telegram did not respond within 30000 ms/);
  } finally {
    warned.mock.restore();
  }
});

test('a text message whose outcome is unknown is never sent again, and the messages after it are still sent', async () => {
  let calls = 0;
  const { service, recorder } = createService({
    sendChunk: async (_target, chunk) => {
      calls += 1;
      if (chunk === 'second') return { kind: 'unknown', reason: 'the Bot API did not answer within 60000 ms' };
      recorder.sent.push(chunk);
      return { kind: 'sent', messageId: calls };
    },
  });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: ['first', 'second', 'third'] });

    assert.deepEqual(recorder.sent, ['first', 'third'], 'the third is sent after the second\'s unknown fate');
    assert.equal(calls, 3, 'the second is not sent again');
    assert.equal('kind' in result && result.kind, 'deliveryUnknown');
    assert.deepEqual(!result.ok && 'kind' in result ? result.sentMessageIds : null, [1, 3], 'the ids of every message that did land are handed back');
    assert.match(!result.ok ? result.error : '', /\nItem 2 \(text "second"\): delivery unknown — the Bot API did not answer within 60000 ms/);
    assert.equal(warned.mock.callCount(), 1);
    assert.match(String(warned.mock.calls[0].arguments[0]), /item 2 of 3 \(text "second"\): delivery unknown — the Bot API did not answer within 60000 ms/);
  } finally {
    warned.mock.restore();
  }
});

test('a long text split into parts: the part of unknown outcome is named, and the parts after it are still sent', async () => {
  const attempts: string[] = [];
  const { service } = createService({
    sendChunk: async (_target, chunk) => {
      attempts.push(chunk);
      return attempts.length === 2 ? { kind: 'unknown', reason: 'socket hang up' } : { kind: 'sent', messageId: attempts.length };
    },
  });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: ['x'.repeat(25), 'after'] });

    assert.deepEqual(attempts, ['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5), 'after']);
    const text = !result.ok ? result.error : '';
    assert.match(text, /^Delivered 3 of 4 messages \(1 of unknown outcome\)/);
    assert.match(text, /\nItem 1 \(text "x+"\), part 2 of 3 \(starting "x+"\): delivery unknown — socket hang up/);
    assert.match(text, /\nItems delivered: 2\./, 'an item with a missing part is not listed as delivered');
  } finally {
    warned.mock.restore();
  }
});

test('a text send that failed for a reason that may pass is tried once more, in its place; it then counts as delivered', async () => {
  const attempts: string[] = [];
  const { service } = createService({
    sendChunk: async (_target, chunk) => {
      attempts.push(chunk);
      if (chunk === 'b' && attempts.filter((sent) => sent === 'b').length === 1) return { kind: 'failed', isRetryable: true, reason: 'Bad Gateway' };
      return { kind: 'sent', messageId: attempts.length };
    },
  });
  const result = await service('-100:1', { messages: ['a', 'b', 'c'] });

  assert.deepEqual(attempts, ['a', 'b', 'b', 'c'], 'the retry keeps the order of the batch');
  assert.equal(result.ok && result.summary, 'Delivered 3 messages: 3 texts.');
});

test('a text send refused for good is not tried again; one that fails twice is reported with both tries', async () => {
  const attempts: string[] = [];
  const { service } = createService({
    sendChunk: async (_target, chunk) => {
      attempts.push(chunk);
      if (chunk === 'refused') return { kind: 'failed', isRetryable: false, reason: 'Bad Request: message is too long' };
      if (chunk === 'flaky') return { kind: 'failed', isRetryable: true, reason: 'Bad Gateway' };
      return { kind: 'sent', messageId: attempts.length };
    },
  });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: ['ok', 'refused', 'flaky'] });

    assert.deepEqual(attempts, ['ok', 'refused', 'flaky', 'flaky']);
    assert.equal(result.ok, true);
    const summary = result.ok ? result.summary : '';
    assert.match(summary, /^Delivered 1 of 3 messages \(2 failed to send\): 1 text\./);
    assert.match(summary, /\nItem 2 \(text "refused"\): not delivered — Bad Request: message is too long\./);
    assert.match(summary, /\nItem 3 \(text "flaky"\): not delivered — Bad Gateway \(tried 2 times\)\./);
    assert.match(summary, /\nItems delivered: 1\./);
    assert.equal(warned.mock.callCount(), 2, 'each item that did not land is in the journal');
  } finally {
    warned.mock.restore();
  }
});

test('an attachment that failed for a reason that may pass is sent once more; one refused for good is not', async () => {
  const attempts: string[] = [];
  const { service } = createService({
    sendFiles: async (_threadKey, options) => {
      const [filePath] = options.paths;
      attempts.push(filePath);
      if (filePath === 'stall.png' && attempts.filter((sent) => sent === filePath).length === 1) {
        return { ok: false, error: 'the upload made no progress in time', isRetryable: true };
      }
      if (filePath === 'missing.png') return { ok: false, error: 'cannot read missing.png: ENOENT' };
      return { ok: true, summary: 'sent', sentKinds: ['photo'] };
    },
  });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: [{ path: 'stall.png' }, { path: 'missing.png' }, { path: 'ok.png' }] });

    assert.deepEqual(attempts, ['stall.png', 'stall.png', 'missing.png', 'ok.png']);
    assert.equal(result.ok && result.summary, 'Delivered 2 of 3 messages (1 failed to send): 2 photos.\nItem 2 (missing.png): not delivered — cannot read missing.png: ENOENT.\nItems delivered: 1, 3.\nA failed item or part did not reach the topic: send it again if it is still needed.');
  } finally {
    warned.mock.restore();
  }
});

test('the tool\'s own status frame is dropped after the streamed text landed and before the first message is posted', async () => {
  const order: string[] = [];
  const { service } = createService({
    landStreamedOutput: async () => { order.push('landed'); },
    // The frame may be on its way to Telegram: its delete goes out once its create is answered.
    dropToolStatus: async (target) => {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      order.push(`dropped:${target}`);
    },
    sendChunk: async (_target, chunk) => { order.push(`text:${chunk}`); return { kind: 'sent', messageId: 1 }; },
  });
  await service('-100:1', { messages: ['answer'] });
  assert.deepEqual(order, ['landed', 'dropped:-100:1', 'text:answer']);
});

test('a status frame whose drop never ends does not hold the call past its time limit', async () => {
  const caller = new AbortController();
  const { service, recorder } = createService({ dropToolStatus: () => new Promise<void>(() => {}) });
  const call = service('-100:1', { messages: ['answer'], timeLimit: startSendTimeLimit(undefined, caller.signal) });
  setTimeout(() => caller.abort(), 20);
  const result = await call;
  assert.equal(result.ok, false);
  assert.deepEqual(recorder.sent, []);
});

test('a call that posts nothing drops no status frame', async () => {
  const { service, recorder } = createService();
  await service('-100:1', { messages: [{}] });
  assert.deepEqual(recorder.toolStatusDrops, []);
});

// ─── the journal and the labels (TGC-58 rework) ───

test('an item\'s label never cuts an emoji in half: neither the result nor the journal gets a lone surrogate', async () => {
  const text = `${'x'.repeat(29)}😀 and more`;
  const { service } = createService({ maxMessageLength: 100, sendChunk: async () => ({ kind: 'unknown', reason: 'no answer' }) });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: [text] });
    const lines = [!result.ok ? result.error : '', String(warned.mock.calls[0].arguments[0])];
    for (const line of lines) {
      assert.ok(line.includes(`text "${'x'.repeat(29)}…"`), line);
      assert.doesNotMatch(line, /\p{Surrogate}/u, 'no half of an emoji');
    }
  } finally {
    warned.mock.restore();
  }
});

test('the journal line names what sent the message: the agent\'s batch and an answer to a request ride one sender', async () => {
  const { service } = createService({ sendChunk: async () => ({ kind: 'unknown', reason: 'no answer' }) });
  const warned = mock.method(console, 'warn', () => {});
  try {
    await service('-100:1', { messages: ['one'], origin: 'send_messages_to_user' });
    await service('-100:1', { messages: ['two'], origin: 'answer to request r7' });
    await service('-100:1', { messages: ['three'] });
    assert.deepEqual(warned.mock.calls.map((call) => String(call.arguments[0])), [
      '[send] -100:1 send_messages_to_user item 1 of 1 (text "one"): delivery unknown — no answer',
      '[send] -100:1 answer to request r7 item 1 of 1 (text "two"): delivery unknown — no answer',
      '[send] -100:1 item 1 of 1 (text "three"): delivery unknown — no answer',
    ]);
  } finally {
    warned.mock.restore();
  }
});

// ─── the client's timeout: the per-item answer comes before the client gives up (TGC-58 rework) ───

/** What a client that waits 60 s leaves: sending stops 25 s before its end, the answer is due 5 s before it. */
const clientTimeoutMs = 60_000;
const stopSendingAtMs = 35_000;
const answerDueAtMs = 55_000;

/** Let every promise that is ready run (the timers are mocked, `setImmediate` is not). */
const flushPromises = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/** Move the mocked clock on by `ms` in steps, letting the promises run at each. */
async function advance(ms: number): Promise<void> {
  const stepMs = 500;
  await flushPromises();
  for (let passedMs = 0; passedMs < ms; passedMs += stepMs) {
    mock.timers.tick(stepMs);
    await flushPromises();
  }
}

/** A send that rejects with the abort, as one still queued (or an upload whose body has not left) does. */
function rejectOnAbort<TResult>(signal: AbortSignal | undefined): Promise<TResult> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => { reject(getAbortError(signal)); }, { once: true });
  });
}

test('a batch longer than its client waits stops in time: what landed is counted, every item not sent is named, and it counts as a partial delivery', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const sent: string[] = [];
    const { service } = createService({
      // Paced as the bot is: each message waits its turn, and one whose turn has not come is taken back by the abort.
      sendChunk: (_target, chunk, signal) => Promise.race([
        rejectOnAbort<never>(signal),
        new Promise<{ kind: 'sent'; messageId: number }>((resolve) => {
          setTimeout(() => {
            if (signal?.aborted) return;
            sent.push(chunk);
            resolve({ kind: 'sent', messageId: sent.length });
          }, 10_000);
        }),
      ]),
    });
    let result: SendMessagesToThreadResult | null = null;
    void service('-100:1', { messages: ['a', 'b', 'c', 'd', 'e'], timeLimit: startSendTimeLimit(clientTimeoutMs, undefined) }).then((value) => { result = value; });
    await advance(stopSendingAtMs - 500);
    assert.equal(result, null, 'still sending');
    await advance(500);

    assert.deepEqual(sent, ['a', 'b', 'c']);
    assert.deepEqual(result, {
      ok: true,
      summary: 'Delivered 3 messages: 3 texts.\nNot sent, the time of this call ran out: items 4, 5. Send them in another call.',
      undeliveredCount: 2,
      sentMessageIds: [1, 2, 3],
      sentItems: [{ itemNumber: 1, messageId: 1 }, { itemNumber: 2, messageId: 2 }, { itemNumber: 3, messageId: 3 }],
    });
    await advance(clientTimeoutMs);
    assert.deepEqual(sent, ['a', 'b', 'c'], 'nothing goes out after the answer said it was not sent');
    assert.match(String(warned.mock.calls.at(-1)?.arguments[0]), /^\[send\] -100:1: the time of the call ran out, not sent: items 4, 5$/, 'the journal says so too');
  } finally {
    warned.mock.restore();
    mock.timers.reset();
  }
});

test('an item Telegram never answers does not hold the answer past the client\'s patience: it is «unknown», the rest is named as not sent', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const { service } = createService({
      sendFiles: () => new Promise(() => {}),
    });
    let result: SendMessagesToThreadResult | null = null;
    void service('-100:1', { messages: ['intro', { path: 'b.png' }, { path: 'c.png' }, 'outro'], timeLimit: startSendTimeLimit(clientTimeoutMs, undefined) }).then((value) => { result = value; });
    await advance(answerDueAtMs - 500);
    assert.equal(result, null, 'the item in flight gets time to settle');
    await advance(500);

    const settled: SendMessagesToThreadResult | null = result;
    assert.ok(settled, 'answered before the client gives up');
    const outcome = settled as SendMessagesToThreadResult;
    assert.equal('kind' in outcome && outcome.kind, 'deliveryUnknown');
    const text = !outcome.ok ? outcome.error : '';
    assert.match(text, /^Delivered 1 of 2 messages \(1 of unknown outcome\): 1 text\./);
    assert.match(text, /\nItem 2 \(b\.png\): delivery unknown — /);
    assert.match(text, /\nNot sent, the time of this call ran out: items 3, 4\. Send them in another call\./);
    assert.match(warned.mock.calls.map((call) => String(call.arguments[0])).join('\n'), /item 2 of 4 \(b\.png\): delivery unknown/);
  } finally {
    warned.mock.restore();
    mock.timers.reset();
  }
});

test('an item in flight when the sending stops still counts as delivered when Telegram confirms it before the answer is due', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const { service } = createService({
      sendChunk: () => new Promise((resolve) => { setTimeout(() => { resolve({ kind: 'sent', messageId: 1 }); }, stopSendingAtMs + 5_000); }),
    });
    let result: SendMessagesToThreadResult | null = null;
    void service('-100:1', { messages: ['a', 'b'], timeLimit: startSendTimeLimit(clientTimeoutMs, undefined) }).then((value) => { result = value; });
    await advance(stopSendingAtMs + 5_000);
    assert.deepEqual(result, {
      ok: true,
      summary: 'Delivered 1 message: 1 text.\nNot sent, the time of this call ran out: item 2. Send it in another call.',
      undeliveredCount: 1,
      sentMessageIds: [1],
      sentItems: [{ itemNumber: 1, messageId: 1 }],
    });
  } finally {
    warned.mock.restore();
    mock.timers.reset();
  }
});

test('streamed text that takes the whole time leaves nothing sent, and the agent is told so as a failure', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const { service, recorder } = createService({ landStreamedOutput: () => new Promise(() => {}) });
    let result: SendMessagesToThreadResult | null = null;
    void service('-100:1', { messages: ['a', 'b'], timeLimit: startSendTimeLimit(clientTimeoutMs, undefined) }).then((value) => { result = value; });
    await advance(stopSendingAtMs);
    assert.deepEqual(result, { ok: false, error: 'Delivered 0 messages.\nNot sent, the time of this call ran out: items 1, 2. Send them in another call.' });
    await advance(clientTimeoutMs);
    assert.deepEqual(recorder.sent, []);
  } finally {
    warned.mock.restore();
    mock.timers.reset();
  }
});

test('a long text cut off between its parts quotes where its unsent rest starts: the agent never saw the split, and must not send the first part twice', async () => {
  const run = async (stop: 'time' | 'cancel', itemCount: number): Promise<string> => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const warned = mock.method(console, 'warn', () => {});
    const controller = new AbortController();
    try {
      let calls = 0;
      const { service } = createService({
        sendChunk: (_target, _chunk, signal) => {
          calls += 1;
          return calls === 1 ? Promise.resolve({ kind: 'sent', messageId: 1 }) : rejectOnAbort(signal);
        },
      });
      let result: SendMessagesToThreadResult | null = null;
      void service('-100:1', { messages: ['first line\nsecond li\nthird line', 'after'].slice(0, itemCount), timeLimit: startSendTimeLimit(clientTimeoutMs, controller.signal) }).then((value) => { result = value; });
      await flushPromises();
      if (stop === 'cancel') controller.abort();
      await advance(stop === 'cancel' ? 500 : stopSendingAtMs);
      const outcome = result as SendMessagesToThreadResult | null;
      assert.ok(outcome);
      return outcome.ok ? outcome.summary : outcome.error;
    } finally {
      warned.mock.restore();
      mock.timers.reset();
    }
  };
  assert.equal(await run('time', 2), 'Delivered 1 message: 1 text.\nNot sent, the time of this call ran out: items 1 (from part 2 of 3, starting "second li"), 2. Send them in another call, item 1 only from there on.');
  assert.equal(await run('time', 1), 'Delivered 1 message: 1 text.\nNot sent, the time of this call ran out: item 1 (from part 2 of 3, starting "second li"). Send it in another call, only from there on.');
  assert.equal(await run('cancel', 2), 'cancelled after delivering 1 message; not sent: items 1 (from part 2 of 3, starting "second li"), 2.');
});

test('a call with no client behind it (a notice of the bot\'s own) has no time limit', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { service } = createService({
      sendChunk: () => new Promise((resolve) => { setTimeout(() => { resolve({ kind: 'sent', messageId: 1 }); }, 400_000); }),
    });
    let result: SendMessagesToThreadResult | null = null;
    void service('-100:1', { messages: ['a'] }).then((value) => { result = value; });
    await flushPromises();
    mock.timers.tick(400_000);
    await flushPromises();
    assert.equal((result as SendMessagesToThreadResult | null)?.ok, true);
  } finally {
    mock.timers.reset();
  }
});

test('the start of a part is quoted so that it can be found in the text: a fence the splitter reopened is left out, a long start is cut without breaking an emoji', async () => {
  const warned = mock.method(console, 'warn', () => {});
  try {
    const parts = ['intro', '```\nconst answer = 42;\n```', `${'y'.repeat(59)}😀 tail`];
    const { service } = createService({
      splitMessage: () => parts,
      sendChunk: async (_target, chunk) => (chunk === 'intro' ? { kind: 'sent', messageId: 1 } : { kind: 'failed', isRetryable: false, reason: 'refused' }),
    });
    const result = await service('-100:1', { messages: ['whole text'] });
    const text = result.ok ? result.summary : result.error;
    assert.match(text, /part 2 of 3 \(starting "const answer = 42; ```"\): not delivered — refused\./);
    assert.match(text, /part 3 of 3 \(starting "y{59}…"\): not delivered — refused\./);
    assert.doesNotMatch(text, /\p{Surrogate}/u);
  } finally {
    warned.mock.restore();
  }
});

test('a part of unknown outcome with the rest unsent: only that part must not be repeated, the rest is asked for, and the caller can tell', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warned = mock.method(console, 'warn', () => {});
  try {
    let calls = 0;
    const { service } = createService({
      sendChunk: () => {
        calls += 1;
        return calls === 1 ? Promise.resolve({ kind: 'sent', messageId: 1 }) : new Promise(() => {});
      },
    });
    let result: SendMessagesToThreadResult | null = null;
    void service('-100:1', { messages: ['first line\nsecond li\nthird line'], timeLimit: startSendTimeLimit(clientTimeoutMs, undefined) }).then((value) => { result = value; });
    await advance(answerDueAtMs);
    assert.deepEqual(result, {
      ok: false,
      kind: 'deliveryUnknown',
      error: 'Delivered 1 of 2 messages (1 of unknown outcome): 1 text.\n'
        + 'Item 1 (text "first line second li third lin…"), part 2 of 3 (starting "second li"): delivery unknown — it was still being sent when the time of this call ran out\n'
        + 'Not sent, the time of this call ran out: item 1 (from part 3 of 3, starting "third line"). Send it in another call, only from there on.\n'
        + 'An item or part of unknown outcome may already be in the topic: do not send it again unless the user says it is missing.',
      sentMessageIds: [1],
      sentItems: [{ itemNumber: 1, messageId: 1 }],
      certainlyMissingCount: 1,
    });
  } finally {
    warned.mock.restore();
    mock.timers.reset();
  }
});

test('a file whose upload was cut off by the time says so: a slow link would cut it off again; a file that never started does not', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const { service } = createService({ sendFiles: (_threadKey, options) => rejectOnAbort(options.signal) });
    let result: SendMessagesToThreadResult | null = null;
    void service('-100:1', { messages: ['intro', { path: 'big.mp4' }, { path: 'c.png' }], timeLimit: startSendTimeLimit(clientTimeoutMs, undefined) }).then((value) => { result = value; });
    await advance(stopSendingAtMs);
    const outcome = result as SendMessagesToThreadResult | null;
    assert.equal(outcome?.ok && outcome.summary, 'Delivered 1 message: 1 text.\n'
      + 'Not sent, the time of this call ran out: items 2, 3. Send them in another call.\n'
      + `Item 2 (big.mp4): its upload did not finish in that time. ${uploadCutOffAdvice}`);
    assert.match(uploadCutOffAdvice, /slow.*smaller file/);
    assert.match(String(warned.mock.calls.at(-1)?.arguments[0]), /not sent: items 2, 3 \(the upload of item 2 did not finish\)$/);

    // The time went to the streamed text before it: the file's turn never came, and its size is not to blame.
    const { service: heldService } = createService({ landStreamedOutput: () => new Promise(() => {}) });
    let heldResult: SendMessagesToThreadResult | null = null;
    void heldService('-100:1', { messages: [{ path: 'big.mp4' }], timeLimit: startSendTimeLimit(clientTimeoutMs, undefined) }).then((value) => { heldResult = value; });
    await advance(stopSendingAtMs);
    assert.deepEqual(heldResult, { ok: false, error: 'Delivered 0 messages.\nNot sent, the time of this call ran out: item 1. Send it in another call.' });
  } finally {
    warned.mock.restore();
    mock.timers.reset();
  }
});

// ─── the ids of what landed ───────────────────────────────────────────

/** A file pipeline that sends every attachment as one message of id `messageId`, what the real one reports. */
function getSendFilesWithId(messageId: number): SendFilesToThread {
  return async (_threadKey, options) => ({ ok: true, summary: 'sent', sentKinds: options.paths.map(classifyFileSendKind), messageIds: [messageId] });
}

test('every item that landed is listed with its id, attachments too; the ids the caller pins stay the texts', async () => {
  const { service } = createService({ sendFiles: getSendFilesWithId(700) });
  const result = await service('-100:1', { messages: ['one', { path: 'a.png', text: 'cap' }, '   ', 'two'] });

  assert.ok(result.ok);
  assert.deepEqual(result.sentItems, [{ itemNumber: 1, messageId: 1 }, { itemNumber: 2, messageId: 700 }, { itemNumber: 4, messageId: 2 }]);
  assert.deepEqual(result.sentMessageIds, [1, 2]);
});

test('a split text is listed once, with the first of its messages that landed', async () => {
  let calls = 0;
  const { service } = createService({
    sendChunk: async () => {
      calls += 1;
      return calls === 1 ? { kind: 'failed', isRetryable: false, reason: 'refused' } : { kind: 'sent', messageId: 100 + calls };
    },
  });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const result = await service('-100:1', { messages: ['x'.repeat(25)] });

    assert.ok(result.ok);
    assert.deepEqual(result.sentItems, [{ itemNumber: 1, messageId: 102 }]);
    assert.deepEqual(result.sentMessageIds, [102, 103]);
  } finally {
    warned.mock.restore();
  }
});

test('a partial, an unknown and a cancelled delivery list what landed; a delivery of nothing lists nothing', async () => {
  const warned = mock.method(console, 'warn', () => {});
  try {
    const failing = createService({ sendChunk: async (_target, chunk) => (chunk === 'b' ? { kind: 'failed', isRetryable: false, reason: 'refused' } : { kind: 'sent', messageId: chunk === 'a' ? 1 : 3 }) });
    const partial = await failing.service('-100:1', { messages: ['a', 'b', 'c'] });
    assert.ok(partial.ok);
    assert.deepEqual(partial.sentItems, [{ itemNumber: 1, messageId: 1 }, { itemNumber: 3, messageId: 3 }]);

    const unsure = createService({ sendChunk: async (_target, chunk) => (chunk === 'b' ? { kind: 'unknown', reason: 'no answer' } : { kind: 'sent', messageId: 1 }) });
    const unknown = await unsure.service('-100:1', { messages: ['a', 'b'] });
    assert.ok(!unknown.ok && 'kind' in unknown);
    assert.deepEqual(unknown.sentItems, [{ itemNumber: 1, messageId: 1 }]);

    const controller = new AbortController();
    const stopped = createService({ sendChunk: async () => { controller.abort(); return { kind: 'sent', messageId: 9 }; } });
    const cancelled = await stopped.service('-100:1', { messages: ['a', 'b'], timeLimit: startSendTimeLimit(undefined, controller.signal) });
    assert.ok(!cancelled.ok);
    assert.deepEqual(cancelled.sentItems, [{ itemNumber: 1, messageId: 9 }]);

    const refused = createService({ sendChunk: async () => ({ kind: 'failed', isRetryable: false, reason: 'refused' }) });
    const nothing = await refused.service('-100:1', { messages: ['a'] });
    assert.ok(!nothing.ok);
    assert.equal(nothing.sentItems, undefined);
  } finally {
    warned.mock.restore();
  }
});

// ─── the reply to an earlier message ──────────────────────────────────

/** A sender that notes what each send replied to; `getOutcome` decides how the send of a chunk ends (default: it lands, linked). */
function getReplyRecordingChunkSender(getOutcome: (chunk: string, sendNumber: number) => MessageChunkSendOutcome | undefined = () => undefined) {
  const sends: Array<[string, number | undefined]> = [];
  const sendChunk: SendMessagesToThreadDeps<string>['sendChunk'] = async (_target, chunk, _signal, replyToMessageId) => {
    sends.push([chunk, replyToMessageId]);
    return getOutcome(chunk, sends.length) ?? { kind: 'sent', messageId: sends.length };
  };
  return { sends, sendChunk };
}

test('only the first text that lands is a reply; everything after it goes out as before', async () => {
  const { sends, sendChunk } = getReplyRecordingChunkSender();
  const { service } = createService({ sendChunk });
  await service('-100:1', { messages: ['one', 'two'], replyToMessageId: 50 });
  assert.deepEqual(sends, [['one', 50], ['two', undefined]]);
});

test('a split reply is its first part only', async () => {
  const { sends, sendChunk } = getReplyRecordingChunkSender();
  const { service } = createService({ sendChunk });
  await service('-100:1', { messages: ['x'.repeat(25)], replyToMessageId: 50 });
  assert.deepEqual(sends.map(([, replyTo]) => replyTo), [50, undefined, undefined]);
});

test('a text sent again keeps the reply; after one that failed for good or is of unknown outcome the next text carries it', async () => {
  const warned = mock.method(console, 'warn', () => {});
  try {
    const retried = getReplyRecordingChunkSender((_chunk, sendNumber) => (sendNumber === 1 ? { kind: 'failed', isRetryable: true, reason: 'Bad Gateway' } : undefined));
    await createService({ sendChunk: retried.sendChunk }).service('-100:1', { messages: ['a', 'b'], replyToMessageId: 50 });
    assert.deepEqual(retried.sends, [['a', 50], ['a', 50], ['b', undefined]]);

    const failed = getReplyRecordingChunkSender((chunk) => (chunk === 'a' ? { kind: 'failed', isRetryable: false, reason: 'refused' } : undefined));
    await createService({ sendChunk: failed.sendChunk }).service('-100:1', { messages: ['a', 'b', 'c'], replyToMessageId: 50 });
    assert.deepEqual(failed.sends, [['a', 50], ['b', 50], ['c', undefined]]);

    const unknown = getReplyRecordingChunkSender((chunk) => (chunk === 'a' ? { kind: 'unknown', reason: 'no answer' } : undefined));
    await createService({ sendChunk: unknown.sendChunk }).service('-100:1', { messages: ['a', 'b'], replyToMessageId: 50 });
    assert.deepEqual(unknown.sends, [['a', 50], ['b', 50]]);
  } finally {
    warned.mock.restore();
  }
});

test('an attachment goes out plain and the first text after it is the reply', async () => {
  const { sends, sendChunk } = getReplyRecordingChunkSender();
  const { service, recorder } = createService({ sendChunk });
  await service('-100:1', { messages: [{ path: 'a.png' }, 'hello'], replyToMessageId: 50 });
  assert.equal(recorder.fileCalls.length, 1);
  assert.deepEqual(sends, [['hello', 50]]);
});

test('the result says whether the reply was linked, by what the send reports of the first text that landed', async () => {
  const linked = await createService().service('-100:1', { messages: ['a'], replyToMessageId: 50 });
  assert.ok(linked.ok);
  assert.equal(linked.replyOutcome, 'linked');

  const { sendChunk } = getReplyRecordingChunkSender(() => ({ kind: 'sent', messageId: 9, isReplyLost: true }));
  const lost = await createService({ sendChunk }).service('-100:1', { messages: ['a', 'b'], replyToMessageId: 50 });
  assert.ok(lost.ok);
  assert.equal(lost.replyOutcome, 'lost');

  const plain = await createService().service('-100:1', { messages: ['a'] });
  assert.ok(plain.ok);
  assert.equal(plain.replyOutcome, undefined);
});

/** A record of the agent's messages kept in memory per topic, as the bot keeps it; `knownIds` holds what each topic has at the start. */
function getAgentMessageRecord(knownIds: Readonly<Record<string, readonly number[]>> = {}) {
  const idsByTarget = new Map(Object.entries(knownIds).map(([target, messageIds]) => [target, [...messageIds]]));
  const getIds = (target: string): readonly number[] => idsByTarget.get(target) ?? [];
  const deps: Pick<SendMessagesToThreadDeps<string>, 'checkIsAgentMessage' | 'recordAgentMessages'> = {
    checkIsAgentMessage: (target, messageId) => getIds(target).includes(messageId),
    recordAgentMessages: async (target, messageIds) => {
      idsByTarget.set(target, [...getIds(target), ...messageIds]);
    },
  };
  return { getIds, deps };
}

test('a reply_to the agent never posted in this topic is not passed on; the message still goes out and the result says so', async () => {
  const { sends, sendChunk } = getReplyRecordingChunkSender();
  const { service } = createService({ sendChunk, ...getAgentMessageRecord({ '-100:1': [50] }).deps });
  const result = await service('-100:1', { messages: ['a'], replyToMessageId: 51 });
  assert.deepEqual(sends, [['a', undefined]]);
  assert.ok(result.ok);
  assert.equal(result.replyOutcome, 'notInTopic');
});

test('an id of another topic is refused in the topic the call goes to, whichever way round, and still links in its own', async () => {
  const { sends, sendChunk } = getReplyRecordingChunkSender();
  const { service } = createService({ sendChunk, ...getAgentMessageRecord({ '-100:2': [90] }).deps });
  const asked = await service('-100:1', { messages: ['question'] });
  assert.ok(asked.ok);
  const [questionId] = asked.sentMessageIds;

  const elsewhere = await service('-100:2', { messages: ['a'], replyToMessageId: questionId });
  assert.equal(elsewhere.ok && elsewhere.replyOutcome, 'notInTopic');
  const foreign = await service('-100:1', { messages: ['b'], replyToMessageId: 90 });
  assert.equal(foreign.ok && foreign.replyOutcome, 'notInTopic');
  const own = await service('-100:1', { messages: ['c'], replyToMessageId: questionId });
  assert.equal(own.ok && own.replyOutcome, 'linked');
  assert.deepEqual(sends, [['question', undefined], ['a', undefined], ['b', undefined], ['c', questionId]]);
});

test('every message that lands is recorded, parts and attachments too, so a later call can reply to it', async () => {
  const { getIds, deps } = getAgentMessageRecord();
  const sendFiles: SendFilesToThread = async () => ({ ok: true, summary: 'sent', sentKinds: ['photo'], messageIds: [70, 71] });
  const { service } = createService({ sendFiles, ...deps });
  await service('-100:1', { messages: ['x'.repeat(25), { path: 'a.png' }] });
  assert.deepEqual(getIds('-100:1'), [1, 2, 3, 70, 71]);
  const reminder = await service('-100:1', { messages: ['again'], replyToMessageId: 2 });
  assert.ok(reminder.ok);
  assert.equal(reminder.replyOutcome, 'linked');
});

test('attachments alone cannot carry the reply, and the result says so', async () => {
  const result = await createService().service('-100:1', { messages: [{ path: 'a.png' }], replyToMessageId: 50 });
  assert.ok(result.ok);
  assert.equal(result.replyOutcome, 'noText');
});

test('no text known to have landed, or nothing landed at all: the result says nothing of the reply', async () => {
  const warned = mock.method(console, 'warn', () => {});
  try {
    const sendChunk: SendMessagesToThreadDeps<string>['sendChunk'] = async () => ({ kind: 'failed', isRetryable: false, reason: 'refused' });
    const withAttachment = await createService({ sendChunk }).service('-100:1', { messages: [{ path: 'a.png' }, 'a'], replyToMessageId: 50 });
    assert.ok(withAttachment.ok);
    assert.equal(withAttachment.replyOutcome, undefined);
    const nothing = await createService({ sendChunk, ...getAgentMessageRecord().deps }).service('-100:1', { messages: ['a'], replyToMessageId: 50 });
    assert.equal(nothing.ok, false);
    assert.equal('replyOutcome' in nothing, false);
  } finally {
    warned.mock.restore();
  }
});

test('a record that cannot be written is logged and never fails the send', async () => {
  const warned = mock.method(console, 'warn', () => {});
  try {
    const { service } = createService({ recordAgentMessages: async () => { throw new Error('disk is full'); } });
    const result = await service('-100:1', { messages: ['a'] });
    assert.equal(result.ok && result.summary, 'Delivered 1 message: 1 text.');
    assert.equal(warned.mock.callCount(), 1);
  } finally {
    warned.mock.restore();
  }
});
