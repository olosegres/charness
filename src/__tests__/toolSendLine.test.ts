/**
 * @description The one line of a topic's tool sends (`utils/toolSendLine.ts`): what an agent asks for in calls made together —
 * `send_file_to_user`, `send_messages_to_user`, `answer_request` — reaches the topic call by call, in the order of the calls. The
 * two real senders and the real answer sink run here over a stand-in topic: a log of what was posted, in order. TGC-58's promises
 * are held against the line too: per-item results, the time of a call, and that a stuck or an ended call never blocks the next one.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramAnswerSink } from '../connectors/telegram/answerSink';
import { createTelegramConnectorOutbound, type TelegramOutboundDeps } from '../connectors/telegram/outbound';
import { splitMessage } from '../connectors/telegram/messageSplit';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { AnswerSink } from '../platform/answerSink';
import type { ConnectorOutbound } from '../platform/outbound';
import { __setGlobalPacerForTest, enqueueSend, GlobalSendPacer, rateLimiterConstants } from '../rateLimiter';
import { keyFromString, keyToString, type SessionKey } from '../sessionKey';
import type { OutputTransport } from '../types';
import { getAbortError } from '../utils';
import type { SendFilesToThread } from '../utils/fileSendService';
import { createSendMessagesToThread, type MessageChunkSendOutcome, type SendMessagesToThread, type SendMessagesToThreadResult } from '../utils/messageSendService';
import { getSendTimeLimits, runWithinSendTimeLimit, startSendTimeLimit } from '../utils/sendTimeLimit';
import { streamedOutputLandingLimitMs } from '../utils/streamedOutputLanding';
import { createToolSendLine, toolSendLongWaitMs, toolSendTurnLimitMs } from '../utils/toolSendLine';

const key = makeTelegramKey(-1001234567890, 42);
const otherKey = makeTelegramKey(-1001234567890, 43);
const maxMessageLength = 20;

interface HeldStep {
  promise: Promise<void>;
  finish: () => void;
}

/** A step the test ends itself. */
function createHeldStep(): HeldStep {
  let finish = (): void => {};
  const promise = new Promise<void>((resolve) => { finish = resolve; });
  return { promise, finish };
}

/** Let every promise that can settle settle (no timer is involved). */
async function settlePromises(): Promise<void> {
  for (let round = 0; round < 5; round++) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

interface TopicStandIn {
  /** What the topics show, in order: `<topic>: <what>`. */
  log: string[];
  outbound: ConnectorOutbound;
  answerSink: AnswerSink;
  sendMessages: SendMessagesToThread;
  sendFile: (path: string, signal?: AbortSignal, target?: SessionKey) => Promise<string>;
}

interface TopicSteps {
  landStreamedOutput?: (key: SessionKey) => Promise<void>;
  dropToolStatus?: (key: SessionKey) => Promise<void>;
  /** What one text does; it is logged as posted when this resolves `sent`. */
  sendChunk?: (key: SessionKey, chunk: string, signal: AbortSignal | undefined) => Promise<MessageChunkSendOutcome>;
  /** What one file waits for before it is posted. */
  uploadFile?: (path: string, signal: AbortSignal | undefined) => Promise<void>;
}

/** The two senders and the answer sink the way the bot wires them, over a topic that is a log. */
function createTopic(steps: TopicSteps = {}): TopicStandIn {
  const log: string[] = [];
  let lastMessageId = 100;
  const note = (target: SessionKey, what: string): void => { log.push(`${target.thread}: ${what}`); };
  const landStreamedOutput = steps.landStreamedOutput ?? (async () => {});
  const dropToolStatus = steps.dropToolStatus ?? (async () => {});
  const postInTurn = createToolSendLine<SessionKey>({ getConversation: keyToString, landStreamedOutput, dropToolStatus });
  const sendFiles: SendFilesToThread = async (threadKey, request) => {
    if (request.signal?.aborted) throw getAbortError(request.signal);
    await steps.uploadFile?.(request.paths[0], request.signal);
    note(keyFromString(threadKey), request.paths[0]);
    return { ok: true, summary: 'Sent 1 file: 1 document.', sentKinds: ['document'], messageIds: [(lastMessageId += 1)] };
  };
  const sendMessages = createSendMessagesToThread<SessionKey>({
    resolveTarget: (threadKey) => ({ ok: true, target: keyFromString(threadKey) }),
    sendChunk: async (target, chunk, signal) => {
      const outcome = await (steps.sendChunk?.(target, chunk, signal) ?? { kind: 'sent' as const, messageId: (lastMessageId += 1) });
      if (outcome.kind === 'sent') note(target, chunk);
      return outcome;
    },
    sendFiles,
    checkIsAgentMessage: () => true,
    recordAgentMessages: async () => {},
    splitMessage,
    maxMessageLength,
    measureRendered: (chunk) => chunk.length,
    postInTurn,
  });
  const transport: OutputTransport = {
    deliverOutput: (target, text) => note(target, text),
    finalizeInFlight: async () => {},
    disposeThread: () => {},
    checkIsStreaming: () => false,
    getInFlightThreadKeys: () => [],
  };
  const deps: TelegramOutboundDeps = {
    getOutputTransport: () => transport,
    sendStandaloneMessage: async (target, text) => {
      note(target, text);
      return (lastMessageId += 1);
    },
    pinMessage: async () => {},
    setTypingLoader: () => {},
    sendTypingPing: () => {},
    sendFiles,
    encodeKey: keyToString,
    postInTurn,
  };
  const outbound = createTelegramConnectorOutbound(deps);
  const answerSink = createTelegramAnswerSink({
    sendMessages,
    postAlert: async () => null,
    pinMessage: async () => true,
    unpinMessage: async () => {},
    getAnswerPinMessageId: () => undefined,
    setAnswerPinMessageId: async () => {},
  });
  return {
    log,
    outbound,
    answerSink,
    sendMessages,
    sendFile: async (path, signal, target = key) => {
      const result = await outbound.deliverFile(target, { paths: [path], ...(signal === undefined ? {} : { signal }) });
      return result.ok ? result.summary : result.error;
    },
  };
}

function answer(topic: TopicStandIn, body: string) {
  return topic.answerSink.deliverAnswer(key, { requestId: 'req_1', kind: 'final', body, origin: { kind: 'message', attributes: {} }, isRequestOpen: true });
}

/** A topic with a status line up: the first drop has a line to delete and takes a round trip, later ones find none. */
function createTopicWithStatusLine(steps: TopicSteps = {}): TopicStandIn {
  let isLineUp = true;
  return createTopic({
    ...steps,
    dropToolStatus: async () => {
      if (!isLineUp) return;
      isLineUp = false;
      await settlePromises();
    },
  });
}

/** A text of the topic that waits until the test lets it land. */
function holdText(heldText: string, step: HeldStep): TopicSteps {
  let messageId = 0;
  return {
    sendChunk: async (_target, chunk) => {
      if (chunk === heldText) await step.promise;
      return { kind: 'sent', messageId: (messageId += 1) };
    },
  };
}

/** A batch under the clock of a client that waits `clientTimeoutMs`, as the tool runs it. */
function sendWithin(topic: TopicStandIn, messages: string[], clientTimeoutMs: number): Promise<SendMessagesToThreadResult> {
  return runWithinSendTimeLimit(clientTimeoutMs, undefined, (timeLimit) => topic.sendMessages(keyToString(key), { messages, timeLimit }));
}

beforeEach(() => {
  mock.method(console, 'warn', () => {});
  mock.method(console, 'log', () => {});
});
afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
});

// ─── the order of the calls ───

test('a file and a message called together keep the order of the calls, in both orders', async () => {
  const fileFirst = createTopicWithStatusLine();
  await Promise.all([fileFirst.sendFile('chart.png'), fileFirst.sendMessages(keyToString(key), { messages: ['The chart is above.'] })]);
  assert.deepEqual(fileFirst.log, ['42: chart.png', '42: The chart is above.']);

  const messageFirst = createTopicWithStatusLine();
  await Promise.all([messageFirst.sendMessages(keyToString(key), { messages: ['The chart is below.'] }), messageFirst.sendFile('chart.png')]);
  assert.deepEqual(messageFirst.log, ['42: The chart is below.', '42: chart.png']);
});

test('a file and the answer to a request called together keep the order of the calls, in both orders', async () => {
  const fileFirst = createTopicWithStatusLine();
  await Promise.all([fileFirst.sendFile('chart.png'), answer(fileFirst, 'See the chart.')]);
  assert.deepEqual(fileFirst.log, ['42: chart.png', '42: See the chart.']);

  const answerFirst = createTopicWithStatusLine();
  await Promise.all([answer(answerFirst, 'The chart follows.'), answerFirst.sendFile('chart.png')]);
  assert.deepEqual(answerFirst.log, ['42: The chart follows.', '42: chart.png']);
});

test('a call is posted whole before the next one: its later messages, the parts of a long answer, a message sent again', async () => {
  const batches = createTopic();
  await Promise.all([
    batches.sendMessages(keyToString(key), { messages: ['one', 'two', 'three'] }),
    batches.sendFile('chart.png'),
    batches.sendMessages(keyToString(key), { messages: ['four', 'five'] }),
  ]);
  assert.deepEqual(batches.log, ['42: one', '42: two', '42: three', '42: chart.png', '42: four', '42: five']);

  const longAnswer = createTopic();
  await Promise.all([answer(longAnswer, 'the first half here\nthe other half here'), longAnswer.sendFile('chart.png')]);
  assert.deepEqual(longAnswer.log, ['42: the first half here', '42: the other half here', '42: chart.png']);

  let attempts = 0;
  const retried = createTopic({
    sendChunk: async () => {
      attempts += 1;
      return attempts === 1 ? { kind: 'failed', isRetryable: true, reason: '502' } : { kind: 'sent', messageId: attempts };
    },
  });
  await Promise.all([retried.sendMessages(keyToString(key), { messages: ['sent twice'] }), retried.sendFile('chart.png')]);
  assert.deepEqual(retried.log, ['42: sent twice', '42: chart.png']);
});

// ─── one line per topic ───

test('a send to another topic takes its place in that topic\'s line, not in the line of the topic it was called from', async () => {
  const step = createHeldStep();
  const topic = createTopic(holdText('slow', step));
  const slow = topic.sendMessages(keyToString(key), { messages: ['slow'] });
  await topic.sendFile('other.png', undefined, otherKey);
  assert.deepEqual(topic.log, ['43: other.png'], 'the other topic does not wait');

  const otherStep = createHeldStep();
  const busy = createTopic(holdText('slow', otherStep));
  const busySend = busy.sendMessages(keyToString(otherKey), { messages: ['slow'] });
  const crossSend = busy.sendFile('other.png', undefined, otherKey);
  await settlePromises();
  assert.deepEqual(busy.log, [], 'there it waits for that topic\'s earlier send');
  otherStep.finish();
  step.finish();
  await Promise.all([slow, busySend, crossSend]);
  assert.deepEqual(busy.log, ['43: slow', '43: other.png']);
});

test('what is no tool send does not join the line: a question and the agent\'s text go out while a send is still being posted', async () => {
  const step = createHeldStep();
  const topic = createTopic(holdText('slow', step));
  const slow = topic.sendMessages(keyToString(key), { messages: ['slow'] });
  await settlePromises();
  await topic.outbound.deliver(key, { text: 'Which one?', keepVisible: true });
  await topic.outbound.deliver(key, { text: 'plain text' });
  assert.deepEqual(topic.log, ['42: Which one?', '42: plain text']);
  step.finish();
  await slow;
});

test('a landing that posts through the topic\'s own send queue does not lock up with a send that holds its turn', async () => {
  const noPacing = new GlobalSendPacer(0);
  __setGlobalPacerForTest(noPacing);
  try {
    const log: string[] = [];
    let landings = 0;
    let messageId = 0;
    const topic = createTopic({
      // The second call's text lands while the first call is still being posted, in the same queue as its messages.
      landStreamedOutput: async (target) => {
        landings += 1;
        if (landings === 2) await enqueueSend(target, async () => { log.push('streamed text'); });
      },
      sendChunk: (target, chunk) => enqueueSend(target, async () => {
        log.push(chunk);
        return { kind: 'sent', messageId: (messageId += 1) };
      }),
      uploadFile: (path) => enqueueSend(key, async () => { log.push(path); }),
    });
    await Promise.all([topic.sendMessages(keyToString(key), { messages: ['one', 'two', 'three'] }), topic.sendFile('chart.png')]);
    assert.deepEqual([...log].sort(), ['chart.png', 'one', 'streamed text', 'three', 'two']);
    assert.deepEqual(log.filter((entry) => entry !== 'streamed text'), ['one', 'two', 'three', 'chart.png']);
    assert.ok(log.indexOf('streamed text') < log.indexOf('chart.png'), 'the text written before the file stands above it');
  } finally {
    __setGlobalPacerForTest(new GlobalSendPacer(rateLimiterConstants.globalSendIntervalMs));
  }
});

// ─── a stuck or an ended call never blocks the next one ───

test('a call the agent gave up on lets the next one go at once, and one that ends while it waits keeps the order of the others', async () => {
  const stuckCaller = new AbortController();
  const stuck = createTopic({ uploadFile: (path) => (path === 'stuck.png' ? new Promise(() => {}) : Promise.resolve()) });
  void stuck.sendFile('stuck.png', stuckCaller.signal);
  const next = stuck.sendMessages(keyToString(key), { messages: ['next'] });
  await settlePromises();
  assert.deepEqual(stuck.log, []);
  stuckCaller.abort();
  await next;
  assert.deepEqual(stuck.log, ['42: next']);

  const step = createHeldStep();
  const waitingCaller = new AbortController();
  const topic = createTopic(holdText('first', step));
  const first = topic.sendMessages(keyToString(key), { messages: ['first'] });
  const ended = topic.sendMessages(keyToString(key), { messages: ['ended', 'too'], timeLimit: startSendTimeLimit(undefined, waitingCaller.signal) });
  const last = topic.sendFile('last.png');
  await settlePromises();
  waitingCaller.abort();
  assert.deepEqual(await ended, { ok: false, error: 'cancelled after delivering 0 messages; not sent: items 1, 2.' });
  await settlePromises();
  assert.deepEqual(topic.log, [], 'the last call still waits for the first');
  step.finish();
  await Promise.all([first, last]);
  assert.deepEqual(topic.log, ['42: first', '42: last.png']);
});

test('a call that failed gives its turn up', async () => {
  const topic = createTopic({ uploadFile: async (path) => { if (path === 'broken.png') throw new Error('the upload broke'); } });
  const broken = assert.rejects(topic.sendFile('broken.png'), /the upload broke/);
  await topic.sendMessages(keyToString(key), { messages: ['next'] });
  await broken;
  assert.deepEqual(topic.log, ['42: next']);
});

test('a send that gets nothing done for the limit lets the next one go; one whose messages keep settling does not lose its turn', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stuck = createTopic({ uploadFile: (path) => (path === 'stuck.png' ? new Promise(() => {}) : Promise.resolve()) });
    void stuck.sendFile('stuck.png');
    const next = stuck.sendFile('next.png');
    await settlePromises();
    mock.timers.tick(toolSendTurnLimitMs - 1);
    await settlePromises();
    assert.deepEqual(stuck.log, []);
    mock.timers.tick(1);
    await next;
    assert.deepEqual(stuck.log, ['42: next.png']);

    // Each message takes most of the limit, the batch far more than it.
    let messageId = 0;
    const slow = createTopic({
      sendChunk: () => new Promise((resolve) => { setTimeout(() => resolve({ kind: 'sent', messageId: (messageId += 1) }), toolSendTurnLimitMs - 1); }),
    });
    const sends = Promise.all([slow.sendMessages(keyToString(key), { messages: ['one', 'two', 'three'] }), slow.sendFile('chart.png')]);
    for (let index = 0; index < 3; index++) {
      await settlePromises();
      mock.timers.tick(toolSendTurnLimitMs - 1);
    }
    await sends;
    assert.deepEqual(slow.log, ['42: one', '42: two', '42: three', '42: chart.png']);
  } finally {
    mock.timers.reset();
  }
});

test('a status line that cannot be dropped in time costs the next call one limit, a stuck landing one landing limit for all', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let drops = 0;
    const stuckDrop = createTopic({ dropToolStatus: () => ((drops += 1) === 1 ? new Promise(() => {}) : Promise.resolve()) });
    void stuckDrop.sendFile('stuck.png');
    const next = stuckDrop.sendMessages(keyToString(key), { messages: ['next'] });
    await settlePromises();
    mock.timers.tick(toolSendTurnLimitMs);
    await next;
    assert.deepEqual(stuckDrop.log, ['42: next']);

    mock.method(console, 'error', () => {});
    const stuckLanding = createTopic({ landStreamedOutput: () => new Promise(() => {}) });
    const sends = Promise.all([stuckLanding.sendFile('chart.png'), stuckLanding.sendMessages(keyToString(key), { messages: ['one'] }), answer(stuckLanding, 'two')]);
    await settlePromises();
    mock.timers.tick(streamedOutputLandingLimitMs);
    await sends;
    assert.deepEqual(stuckLanding.log, ['42: chart.png', '42: one', '42: two']);
  } finally {
    mock.timers.reset();
  }
});

test('the time of a call runs while it waits: it answers before its client gives up, names what it did not send and posts nothing later', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const clientTimeoutMs = 60_000;
    const { stopSendingAtMs } = getSendTimeLimits(clientTimeoutMs);
    const step = createHeldStep();
    const topic = createTopic(holdText('slow', step));
    // The bot's own notice: no client waits for it, so only the line's limit would end its turn.
    const slow = topic.sendMessages(keyToString(key), { messages: ['slow'] });
    const waiting = sendWithin(topic, ['one', 'two'], clientTimeoutMs);
    await settlePromises();
    mock.timers.tick(stopSendingAtMs);
    assert.deepEqual(await waiting, { ok: false, error: 'Delivered 0 messages.\nNot sent, the time of this call ran out: items 1, 2. Send them in another call.' });
    step.finish();
    await slow;
    await topic.sendFile('after.png');
    assert.deepEqual(topic.log, ['42: slow', '42: after.png']);
  } finally {
    mock.timers.reset();
  }
});

// ─── what a stalled send leaves in the log ───

/** The log lines of `method`, as the bot's console log would hold them. */
function captureConsole(method: 'log' | 'warn'): string[] {
  const lines: string[] = [];
  mock.method(console, method, (line: string) => { lines.push(line); });
  return lines;
}

test('every call logs that it came, and one that waits over 5 s says for what: the text before it, an earlier call, the status line', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const arrivals = captureConsole('log');
  const warnings = captureConsole('warn');
  const landing = createHeldStep();
  const statusRemoval = createHeldStep();
  const topic = createTopic({ landStreamedOutput: () => landing.promise, dropToolStatus: () => statusRemoval.promise });
  const conversation = keyToString(key);

  const first = topic.sendMessages(conversation, { messages: ['one'] });
  const second = topic.sendFile('chart.png');
  await settlePromises();
  assert.deepEqual(arrivals, [`[send] ${conversation}: a tool send came`, `[send] ${conversation}: a tool send came`], 'a call that never came leaves none');

  mock.timers.tick(toolSendLongWaitMs - 1);
  assert.deepEqual(warnings, [], 'a short wait is no news');
  mock.timers.tick(1);
  const getLongWaitLine = (what: string): string => `[send] ${conversation}: a tool send has waited ${toolSendLongWaitMs / 1000} s for ${what}`;
  const textLine = getLongWaitLine('the text before it to land');
  assert.deepEqual(warnings, [textLine, textLine, getLongWaitLine('an earlier send to end')]);

  warnings.length = 0;
  landing.finish();
  await settlePromises();
  mock.timers.tick(toolSendLongWaitMs);
  assert.deepEqual(warnings, [getLongWaitLine('the status line to go')], 'the first call; the second still waits for it and has said so');

  statusRemoval.finish();
  await Promise.all([first, second]);
  warnings.length = 0;
  mock.timers.tick(toolSendLongWaitMs);
  assert.deepEqual(warnings, [], 'a wait that is over leaves no timer behind');
});

test('a call that ends while it waits says nothing later', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warnings = captureConsole('warn');
  const topic = createTopic({ landStreamedOutput: () => createHeldStep().promise });
  const call = new AbortController();
  const ended = topic.sendFile('chart.png', call.signal);
  await settlePromises();
  call.abort();
  await ended.catch(() => {});
  mock.timers.tick(toolSendLongWaitMs);
  assert.deepEqual(warnings, []);
});
