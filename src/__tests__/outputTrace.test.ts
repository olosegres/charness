import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkIsThreadTraced,
  checkIsTracingActive,
  configureTraceWriterForTests,
  createTracePreview,
  flushTraceBufferSyncOnExit,
  getForumTopicServiceName,
  getTraceConfig,
  installCallApiTrace,
  markOutboundTextSecret,
  markOutboundTextsSecret,
  pruneTraceBuckets,
  setTraceConfig,
  traceAgentEmit,
  traceRecvUpdate,
  type CallApiHost,
  type TraceWriterDeps,
} from '../outputTrace';
import { getHourBucketPath, retentionMs } from '../utils/rotatingLogFile';
import {
  composeIndicatorName,
  createTopicStatusPrefsWith,
  defaultTopicStatusPrefs,
  topicNameMaxLength,
} from '../utils/topicIndicatorPlan';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

const threadKey = makeTelegramKey(-100123, 7);
const threadKeyStr = '-100123:7';

let tempDataDir: string;
let savedDataDir: string | undefined;
let restoreWriter: (() => void) | null = null;

/**
 * @description A fake fs+timer for the trace writer. The timer callback is
 * captured (not scheduled on the real loop) so a test can fire flushes
 * deterministically via {@link fireFlushTimer}. Appends accumulate into
 * {@link appendedSync}/`appendedAsync` so tests can assert order + payload.
 */
interface FakeWriter {
  deps: TraceWriterDeps;
  /** Concatenated bytes the writer has appended (async + sync), in order. */
  written: string;
  /** Number of async appendFile calls — proves batching (one per flush). */
  asyncAppendCount: number;
  /** Pending file size returned by getFileSize (drives rotation). */
  fileSize: number | null;
  /** The file path the writer last appended to (proves the bucket path). */
  lastAppendPath: string | null;
  /** Renames performed (rotation). */
  renames: Array<{ from: string; to: string }>;
  /** Fire the most recently armed flush timer, if any. */
  fireFlushTimer(): void;
  /** Resolve when the in-flight async flush settles. */
  settle(): Promise<void>;
}

/** Yield to the macrotask queue so all pending writer microtasks drain. */
function drainTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createFakeWriter(): FakeWriter {
  let pendingTimer: (() => void) | null = null;
  const w: FakeWriter = {
    written: '',
    asyncAppendCount: 0,
    fileSize: null,
    lastAppendPath: null,
    renames: [],
    deps: {
      appendFile: async (filePath, data) => {
        w.asyncAppendCount += 1;
        w.lastAppendPath = filePath;
        w.written += data;
      },
      appendFileSync: (_filePath, data) => {
        w.written += data;
      },
      mkdir: async () => {},
      getFileSize: async () => w.fileSize,
      rename: async (from, to) => {
        w.renames.push({ from, to });
        w.fileSize = null;
      },
      setTimer: (callback) => {
        pendingTimer = callback;
        return 1;
      },
      clearTimer: () => {
        pendingTimer = null;
      },
    },
    fireFlushTimer: () => {
      const cb = pendingTimer;
      pendingTimer = null;
      cb?.();
    },
    settle: async () => {
      // A flush has several internal awaits (mkdir → stat → appendFile) and may
      // re-arm itself; drain a few macrotask ticks so the whole chain settles.
      for (let i = 0; i < 5; i++) await drainTick();
    },
  };
  return w;
}

function parseLines(raw: string): Array<Record<string, unknown>> {
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

beforeEach(() => {
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'output-trace-test-'));
  savedDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tempDataDir;
  // Default: this thread traced, async writer mocked. Individual tests override.
  setTraceConfig({ allThreads: false, threadKeys: [threadKeyStr] });
});

afterEach(() => {
  if (restoreWriter) {
    restoreWriter();
    restoreWriter = null;
  }
  setTraceConfig({ allThreads: false, threadKeys: [] });
  if (savedDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = savedDataDir;
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe('trace toggle (setTraceConfig / getTraceConfig)', () => {
  it('is OFF by default → checkIsTracingActive false, hooks write nothing', () => {
    setTraceConfig({ allThreads: false, threadKeys: [] });
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    assert.equal(checkIsTracingActive(), false);
    traceAgentEmit('output', threadKey, 'should not be written');
    fake.fireFlushTimer();
    assert.equal(fake.written, '');
  });

  it('per-thread set: only the traced thread records', () => {
    setTraceConfig({ allThreads: false, threadKeys: [threadKeyStr] });
    assert.equal(checkIsThreadTraced(threadKey), true);
    assert.equal(checkIsThreadTraced(makeTelegramKey(-100123, 8)), false);
  });

  it('all-flag traces every thread', () => {
    setTraceConfig({ allThreads: true, threadKeys: [] });
    assert.equal(checkIsTracingActive(), true);
    assert.equal(checkIsThreadTraced(makeTelegramKey(-999, 42)), true);
  });

  it('getTraceConfig reflects the seeded config', () => {
    setTraceConfig({ allThreads: true, threadKeys: [threadKeyStr] });
    assert.deepEqual(getTraceConfig(), { allThreads: true, threadKeys: [threadKeyStr] });
  });
});

describe('pruneTraceBuckets — 6h retention over DATA_DIR buckets', () => {
  it('removes an expired output-trace bucket and keeps the current one', async () => {
    const nowMs = Date.now();
    const current = getHourBucketPath(tempDataDir, 'output-trace', 'jsonl', nowMs);
    const stale = getHourBucketPath(tempDataDir, 'output-trace', 'jsonl', nowMs - retentionMs - 60_000);
    fs.writeFileSync(current, 'fresh\n');
    fs.writeFileSync(stale, 'old\n');
    const backdatedSec = (nowMs - retentionMs - 60_000) / 1000;
    fs.utimesSync(stale, backdatedSec, backdatedSec);

    await pruneTraceBuckets(nowMs);

    assert.equal(fs.existsSync(current), true, 'current bucket kept');
    assert.equal(fs.existsSync(stale), false, 'expired bucket removed');
  });
});

describe('createTracePreview — surrogate-safe truncation', () => {
  it('returns short text as-is and truncates long ASCII with an ellipsis', () => {
    assert.equal(createTracePreview('short'), 'short');
    const truncated = createTracePreview('y'.repeat(300));
    assert.equal(truncated, `${'y'.repeat(120)}…`);
  });

  it('does not split a surrogate pair at the 120-char boundary', () => {
    // 119 ASCII chars, then an emoji (a surrogate PAIR) starting at index 119
    // so its high half lands at index 119 and its low half at index 120 — a
    // naive slice(0,120) would keep only the high half (a lone surrogate).
    const text = `${'a'.repeat(119)}😀${'b'.repeat(100)}`;
    const preview = createTracePreview(text);
    // The preview must be valid: re-encoding round-trips with no replacement char.
    assert.ok(!preview.includes('�'), 'no replacement char');
    // The trailing high surrogate was dropped → preview is 119 'a' + ellipsis.
    assert.equal(preview, `${'a'.repeat(119)}…`);
    // Proof it is lone-surrogate-free: JSON round-trips and re-parses identically.
    assert.equal(JSON.parse(JSON.stringify(preview)), preview);
  });

  it('keeps a whole emoji when the pair sits fully inside the window', () => {
    const text = `${'a'.repeat(100)}😀${'b'.repeat(100)}`;
    const preview = createTracePreview(text);
    assert.ok(preview.includes('😀'), 'whole emoji preserved');
    assert.equal(JSON.parse(JSON.stringify(preview)), preview);
  });
});

describe('buffered writer — order, threshold, rotation, exit-flush', () => {
  it('preserves append order across two flushes (timer-driven)', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceAgentEmit('output', threadKey, 'first');
    traceAgentEmit('output', threadKey, 'second');
    fake.fireFlushTimer();
    await fake.settle();

    traceAgentEmit('output', threadKey, 'third');
    fake.fireFlushTimer();
    await fake.settle();

    const lines = parseLines(fake.written);
    assert.deepEqual(lines.map((l) => l.preview), ['first', 'second', 'third']);
    // Two flushes batched: 2 lines then 1 line → exactly two async appends.
    assert.equal(fake.asyncAppendCount, 2);
  });

  it('flushes early once the buffer reaches the entry threshold (no timer)', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    // 200 entries = traceFlushMaxEntries → the 200th push triggers a flush
    // WITHOUT the timer ever firing.
    for (let i = 0; i < 200; i++) traceAgentEmit('output', threadKey, `n${i}`);
    await fake.settle();

    const lines = parseLines(fake.written);
    assert.equal(lines.length, 200);
    assert.equal(lines[0].preview, 'n0');
    assert.equal(lines[199].preview, 'n199');
    assert.equal(fake.asyncAppendCount, 1, 'threshold flush is one batched append');
  });

  it('rotates the trace file to .1 when it exceeds the cap, before appending', async () => {
    const fake = createFakeWriter();
    fake.fileSize = 10 * 1024 * 1024 + 1; // one byte over the 10MB cap
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceAgentEmit('output', threadKey, 'after rotation');
    fake.fireFlushTimer();
    await fake.settle();

    assert.equal(fake.renames.length, 1, 'one rotation happened');
    assert.ok(fake.renames[0].to.endsWith('.1'), 'rotated to .1');
    const lines = parseLines(fake.written);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].preview, 'after rotation');
  });

  it('writes to an hourly DATA_DIR bucket file (output-trace-YYYYMMDDHH.jsonl)', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceAgentEmit('output', threadKey, 'bucketed');
    fake.fireFlushTimer();
    await fake.settle();

    assert.ok(fake.lastAppendPath, 'a path was used');
    const fileName = path.basename(fake.lastAppendPath as string);
    // The file must live in the temp DATA_DIR and match the hourly bucket shape.
    assert.equal(path.dirname(fake.lastAppendPath as string), tempDataDir);
    assert.match(fileName, /^output-trace-\d{10}\.jsonl$/);
  });

  it('exit hook flushes the remaining buffer synchronously', () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceAgentEmit('output', threadKey, 'unflushed');
    // No timer fired → still buffered. The exit hook must drain it.
    assert.equal(fake.written, '');
    flushTraceBufferSyncOnExit();
    const lines = parseLines(fake.written);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].preview, 'unflushed');
  });
});

describe('traceRecvUpdate — thread filtering', () => {
  it('records the traced thread and computes latencyMs', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const nowSec = Math.floor(Date.now() / 1000);

    traceRecvUpdate({
      updateType: 'message',
      updateId: 42,
      fromId: 7000001,
      chatId: -100123,
      threadId: 7,
      preview: '/status',
      tgDateSec: nowSec - 5,
    });
    fake.fireFlushTimer();
    await fake.settle();

    const entry = parseLines(fake.written)[0];
    assert.equal(entry.kind, 'recv');
    assert.equal(entry.updateId, 42);
    assert.equal(entry.preview, '/status');
    const latencyMs = entry.latencyMs as number;
    assert.ok(latencyMs >= 4000 && latencyMs < 60000, `latencyMs=${latencyMs}`);
  });

  it('drops an update for an untraced thread', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceRecvUpdate({ updateType: 'message', updateId: 1, chatId: -100123, threadId: 999, preview: 'x' });
    fake.fireFlushTimer();
    await fake.settle();
    assert.equal(fake.written, '');
  });

  it('maps a thread-less message to the General topic (threadId 1) for filtering', async () => {
    setTraceConfig({ allThreads: false, threadKeys: ['-100123:1'] });
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceRecvUpdate({ updateType: 'message', updateId: 2, chatId: -100123, preview: 'general' });
    fake.fireFlushTimer();
    await fake.settle();
    assert.equal(parseLines(fake.written).length, 1);
  });

  it('omits latencyMs when the update has no own timestamp (callbacks)', async () => {
    setTraceConfig({ allThreads: true, threadKeys: [] });
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceRecvUpdate({ updateType: 'callback_query', updateId: 43, chatId: -100123, threadId: 7, preview: 'effort_high' });
    fake.fireFlushTimer();
    await fake.settle();
    const entry = parseLines(fake.written)[0];
    assert.equal('latencyMs' in entry, false);
  });
});

describe('installCallApiTrace — send-path filtering', () => {
  it('does not trace when tracing is off', async () => {
    setTraceConfig({ allThreads: false, threadKeys: [] });
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => ({ message_id: 1 }) };
    installCallApiTrace(host);

    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: 'hi' });
    fake.fireFlushTimer();
    await fake.settle();
    assert.equal(fake.written, '');
  });

  it('traces sendTry + sendOk for a traced thread and passes the result through', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => ({ message_id: 99 }) };
    installCallApiTrace(host);

    const result = await host.callApi('sendMessage', {
      chat_id: -100123,
      message_thread_id: 7,
      text: 'hello world',
    });
    assert.deepEqual(result, { message_id: 99 });
    fake.fireFlushTimer();
    await fake.settle();

    const [tryEntry, okEntry] = parseLines(fake.written);
    assert.equal(tryEntry.kind, 'sendTry');
    assert.equal(tryEntry.chatId, -100123);
    assert.equal(tryEntry.threadId, 7);
    assert.equal(tryEntry.preview, 'hello world');
    assert.equal(okEntry.kind, 'sendOk');
    assert.equal(okEntry.resultMessageId, 99);
    assert.equal(typeof okEntry.durMs, 'number');
  });

  it('drops a send for a thread that is not traced', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => true };
    installCallApiTrace(host);

    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 999, text: 'nope' });
    fake.fireFlushTimer();
    await fake.settle();
    assert.equal(fake.written, '');
  });

  it('records a no-thread-id call (editMessageText) whenever ANY tracing is active', async () => {
    // Only thread 7 is traced (set, not all-flag). An edit payload carries no
    // chat_id / thread id — over-inclusion: it is still recorded.
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => ({ message_id: 5 }) };
    installCallApiTrace(host);

    await host.callApi('editMessageText', { message_id: 5, text: 'edited' });
    fake.fireFlushTimer();
    await fake.settle();

    const lines = parseLines(fake.written);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].kind, 'sendTry');
    assert.equal(lines[0].method, 'editMessageText');
    assert.equal(lines[0].messageId, 5);
  });

  it('traces sendErr with Telegram 429 details and rethrows', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const floodError = Object.assign(new Error('429: Too Many Requests'), {
      response: {
        error_code: 429,
        description: 'Too Many Requests: retry after 31',
        parameters: { retry_after: 31 },
      },
    });
    const host: CallApiHost = {
      callApi: async () => {
        throw floodError;
      },
    };
    installCallApiTrace(host);

    await assert.rejects(
      host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: 'will fail' }),
      floodError,
    );
    fake.fireFlushTimer();
    await fake.settle();

    const errEntry = parseLines(fake.written)[1];
    assert.equal(errEntry.kind, 'sendErr');
    assert.equal(errEntry.errorCode, 429);
    assert.equal(errEntry.retryAfterSec, 31);
  });
});

describe('topic names — a complaint about a topic mark is checked by looking the name up in the trace', () => {
  // Built by the composer that writes the real names: `<base> <status> <counts>`, the base cut with «…» when the whole would pass 128.
  const askedName = composeIndicatorName('Release notes', 'working', { agents: 2, queued: 1 }, createTopicStatusPrefsWith(true));
  const longBase = 'b'.repeat(200);
  const maxLengthStatusName = composeIndicatorName(longBase, 'finished', { agents: 0, queued: 0 }, defaultTopicStatusPrefs);
  const maxLengthCountedName = composeIndicatorName(longBase, 'working', { agents: 2, queued: 1 }, createTopicStatusPrefsWith(true));
  const maxLengthNames = [maxLengthStatusName, maxLengthCountedName];

  it('the max-length fixtures are real: 128 units over the 120-character preview cut, the mark at the end', () => {
    assert.equal(askedName.endsWith(' ⏳ ⚙️2 📋1'), true);
    for (const name of maxLengthNames) assert.equal(name.length, topicNameMaxLength);
    assert.ok(topicNameMaxLength > 120);
    assert.equal(maxLengthStatusName.endsWith('… 🟢'), true);
    assert.equal(maxLengthCountedName.endsWith('… ⏳ ⚙️2 📋1'), true);
  });

  it('an editForumTopic call keeps the name it asked for, on sendTry and on sendOk', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => true };
    installCallApiTrace(host);

    await host.callApi('editForumTopic', { chat_id: -100123, message_thread_id: 7, name: askedName });
    fake.fireFlushTimer();
    await fake.settle();

    const [tryEntry, okEntry] = parseLines(fake.written);
    assert.equal(tryEntry.method, 'editForumTopic');
    assert.equal(tryEntry.topicName, askedName);
    assert.equal(okEntry.topicName, askedName);
  });

  it('an editForumTopic call that fails keeps the asked name on sendErr', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = {
      callApi: async () => {
        throw new Error('400: Bad Request: TOPIC_NOT_MODIFIED');
      },
    };
    installCallApiTrace(host);

    await assert.rejects(host.callApi('editForumTopic', { chat_id: -100123, message_thread_id: 7, name: askedName }));
    fake.fireFlushTimer();
    await fake.settle();

    const errEntry = parseLines(fake.written)[1];
    assert.equal(errEntry.kind, 'sendErr');
    assert.equal(errEntry.topicName, askedName);
  });

  it('a createForumTopic call keeps the name of the topic it creates', async () => {
    setTraceConfig({ allThreads: true, threadKeys: [] });
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => ({ message_thread_id: 12, name: 'New topic' }) };
    installCallApiTrace(host);

    await host.callApi('createForumTopic', { chat_id: -100123, name: 'New topic' });
    fake.fireFlushTimer();
    await fake.settle();

    const tryEntry = parseLines(fake.written)[0];
    assert.equal(tryEntry.method, 'createForumTopic');
    assert.equal(tryEntry.topicName, 'New topic');
  });

  it('an editForumTopic call that changes only the icon has no name to keep', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => true };
    installCallApiTrace(host);

    await host.callApi('editForumTopic', { chat_id: -100123, message_thread_id: 7, icon_custom_emoji_id: '1111111111111111111' });
    fake.fireFlushTimer();
    await fake.settle();

    assert.equal('topicName' in parseLines(fake.written)[0], false);
  });

  it('a max-length name is kept whole, its end mark included — it is not cut like a text preview', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => true };
    installCallApiTrace(host);

    for (const name of maxLengthNames) {
      await host.callApi('editForumTopic', { chat_id: -100123, message_thread_id: 7, name });
    }
    fake.fireFlushTimer();
    await fake.settle();

    // sendTry + sendOk per call, in order.
    const entries = parseLines(fake.written);
    assert.deepEqual(
      entries.map((entry) => entry.topicName),
      [maxLengthStatusName, maxLengthStatusName, maxLengthCountedName, maxLengthCountedName],
    );
  });

  it('only the two topic methods carry a topic name — another call with a `name` argument does not', async () => {
    setTraceConfig({ allThreads: true, threadKeys: [] });
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => true };
    installCallApiTrace(host);

    await host.callApi('createChatInviteLink', { chat_id: -100123, name: 'invite for a friend' });
    fake.fireFlushTimer();
    await fake.settle();

    assert.equal('topicName' in parseLines(fake.written)[0], false);
  });

  it('a recv of a topic-edited service message keeps the stored name', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceRecvUpdate({
      updateType: 'message',
      updateId: 60,
      chatId: -100123,
      threadId: 7,
      topicName: getForumTopicServiceName({ forum_topic_edited: { name: askedName } }),
    });
    fake.fireFlushTimer();
    await fake.settle();

    const entry = parseLines(fake.written)[0];
    assert.equal(entry.kind, 'recv');
    assert.equal(entry.topicName, askedName);
  });

  it('a recv of a topic-created service message keeps the new name', async () => {
    setTraceConfig({ allThreads: true, threadKeys: [] });
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceRecvUpdate({
      updateType: 'message',
      updateId: 61,
      chatId: -100123,
      threadId: 12,
      topicName: getForumTopicServiceName({ forum_topic_created: { name: 'New topic' } }),
    });
    fake.fireFlushTimer();
    await fake.settle();

    assert.equal(parseLines(fake.written)[0].topicName, 'New topic');
  });

  it('a recv max-length name is kept whole, its end mark included', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    for (const [index, name] of maxLengthNames.entries()) {
      traceRecvUpdate({
        updateType: 'message',
        updateId: 62 + index,
        chatId: -100123,
        threadId: 7,
        topicName: getForumTopicServiceName({ forum_topic_edited: { name } }),
      });
    }
    fake.fireFlushTimer();
    await fake.settle();

    assert.deepEqual(
      parseLines(fake.written).map((entry) => entry.topicName),
      [maxLengthStatusName, maxLengthCountedName],
    );
  });

  it('a recv with no topic name has no topicName field', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);

    traceRecvUpdate({ updateType: 'message', updateId: 63, chatId: -100123, threadId: 7, preview: 'hi' });
    fake.fireFlushTimer();
    await fake.settle();

    assert.equal('topicName' in parseLines(fake.written)[0], false);
  });

  it('getForumTopicServiceName reads the name of a created or edited topic and nothing else', () => {
    assert.equal(getForumTopicServiceName({ forum_topic_created: { name: 'A' } }), 'A');
    assert.equal(getForumTopicServiceName({ forum_topic_edited: { name: 'B' } }), 'B');
    // A rename that only changed the icon carries no name.
    assert.equal(getForumTopicServiceName({ forum_topic_edited: { icon_custom_emoji_id: '1' } }), undefined);
    assert.equal(getForumTopicServiceName({}), undefined);
    assert.equal(getForumTopicServiceName(undefined), undefined);
  });

  it('getForumTopicServiceName takes an incoming message as it is: a plain text message and a topic-closed one carry no name', () => {
    // Non-fresh values (not literals) like `ctx.message`: the parameter type must accept a message that shares no property with it.
    const textMessage = { message_id: 5, text: 'hello' };
    const topicClosedMessage = { message_id: 6, forum_topic_closed: {} };
    assert.equal(getForumTopicServiceName(textMessage), undefined);
    assert.equal(getForumTopicServiceName(topicClosedMessage), undefined);
    const topicEditedMessage = { message_id: 7, forum_topic_edited: { name: askedName } };
    assert.equal(getForumTopicServiceName(topicEditedMessage), askedName);
  });
});

describe('markOutboundTextSecret — a credential in a sent text never reaches the trace', () => {
  const secretText = 'Pair a runner\n\nsh -c \'umask 077; echo cr1.SECRET-CODE-VALUE\'';

  it('keeps the length and drops the text from sendTry and sendOk while the send is in flight, and from sendErr when it fails', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    let isFailing = false;
    const host: CallApiHost = {
      callApi: async () => {
        if (isFailing) throw new Error('boom');
        return { message_id: 7 };
      },
    };
    installCallApiTrace(host);

    const release = markOutboundTextSecret(secretText);
    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretText });
    isFailing = true;
    await assert.rejects(host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretText }), /boom/);
    release();
    fake.fireFlushTimer();
    await fake.settle();

    assert.ok(!fake.written.includes('SECRET-CODE-VALUE'), 'the code is nowhere in the trace');
    assert.ok(!fake.written.includes('Pair a runner'), 'not even the start of the text');
    const entries = parseLines(fake.written);
    assert.deepEqual(entries.map((entry) => entry.kind), ['sendTry', 'sendOk', 'sendTry', 'sendErr']);
    for (const entry of entries) {
      assert.equal(entry.len, secretText.length, 'the length is still recorded');
      assert.equal(entry.preview, '[secret — text not recorded]');
    }
  });

  it('only the marked text is withheld, and the mark ends with its release (a second send of the same text is traced again)', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => ({ message_id: 8 }) };
    installCallApiTrace(host);

    const release = markOutboundTextSecret(secretText);
    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: 'an ordinary message' });
    release();
    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretText });
    fake.fireFlushTimer();
    await fake.settle();

    const previews = parseLines(fake.written).filter((entry) => entry.kind === 'sendTry').map((entry) => entry.preview);
    assert.equal(previews[0], 'an ordinary message');
    assert.ok(typeof previews[1] === 'string' && previews[1].startsWith('Pair a runner'), 'after the release the text is an ordinary one again');
  });

  it('two sends of the same secret text overlap: it stays withheld until BOTH are released', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => ({ message_id: 9 }) };
    installCallApiTrace(host);

    const releaseFirst = markOutboundTextSecret(secretText);
    const releaseSecond = markOutboundTextSecret(secretText);
    releaseFirst();
    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretText });
    releaseSecond();
    fake.fireFlushTimer();
    await fake.settle();

    assert.ok(!fake.written.includes('SECRET-CODE-VALUE'));
  });

  it('a release called twice ends its own mark once: the text stays withheld for the send still in flight', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => ({ message_id: 10 }) };
    installCallApiTrace(host);

    const releaseFirst = markOutboundTextSecret(secretText);
    const releaseSecond = markOutboundTextSecret(secretText);
    releaseFirst();
    releaseFirst();
    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretText });
    releaseSecond();
    fake.fireFlushTimer();
    await fake.settle();

    assert.ok(!fake.written.includes('SECRET-CODE-VALUE'), 'the second send\'s mark outlived the first one\'s repeated release');
  });
});

describe('markOutboundTextsSecret — a secret withheld from the trace under every form it can be sent in', () => {
  const secretHtml = 'Pair a runner\n\n<pre>sh -c \'umask 077; echo cr1.SECRET-CODE-VALUE\'</pre>';
  const secretPlain = 'Pair a runner\n\nsh -c \'umask 077; echo cr1.SECRET-CODE-VALUE\'';

  it('the plain twin a refused markup is resent as is withheld too — the first send fails, the retry carries the twin', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    let isRefusing = true;
    const host: CallApiHost = {
      callApi: async () => {
        if (isRefusing) throw Object.assign(new Error('Bad Request: can\'t parse entities'), { response: { error_code: 400, description: 'Bad Request: can\'t parse entities' } });
        return { message_id: 11 };
      },
    };
    installCallApiTrace(host);

    const release = markOutboundTextsSecret([secretHtml, secretPlain]);
    await assert.rejects(host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretHtml, parse_mode: 'HTML' }));
    isRefusing = false;
    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretPlain });
    release();
    fake.fireFlushTimer();
    await fake.settle();

    assert.ok(!fake.written.includes('SECRET-CODE-VALUE'), 'the code is in neither form');
    const entries = parseLines(fake.written);
    assert.deepEqual(entries.map((entry) => entry.kind), ['sendTry', 'sendErr', 'sendTry', 'sendOk']);
    assert.deepEqual(entries.map((entry) => entry.len), [secretHtml.length, secretHtml.length, secretPlain.length, secretPlain.length]);
    for (const entry of entries) assert.equal(entry.preview, '[secret — text not recorded]');
  });

  it('an absent twin and a twin equal to the text are skipped; the release ends every mark', async () => {
    const fake = createFakeWriter();
    restoreWriter = configureTraceWriterForTests(fake.deps);
    const host: CallApiHost = { callApi: async () => ({ message_id: 13 }) };
    installCallApiTrace(host);

    const releaseAlone = markOutboundTextsSecret([secretPlain, undefined]);
    const releaseEqual = markOutboundTextsSecret([secretPlain, secretPlain]);
    releaseAlone();
    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretPlain });
    releaseEqual();
    await host.callApi('sendMessage', { chat_id: -100123, message_thread_id: 7, text: secretPlain });
    fake.fireFlushTimer();
    await fake.settle();

    const previews = parseLines(fake.written).filter((entry) => entry.kind === 'sendTry').map((entry) => entry.preview);
    assert.equal(previews[0], '[secret — text not recorded]', 'still withheld while the other mark is up');
    assert.ok(typeof previews[1] === 'string' && previews[1].startsWith('Pair a runner'), 'after every release it is an ordinary text again');
  });
});
