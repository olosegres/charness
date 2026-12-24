/**
 * @description Platform-seam S3 — the Telegram connector's outbound side.
 *
 * The load-bearing property is the ROUTING decision: ordinary turn content must
 * keep flowing through the chat-mode `OutputTransport` (edit-in-place / draft
 * cursor), while content the core marked prominent or interactive must get its
 * own message — finalize first, send, then pin. Getting that backwards would
 * either chop a streaming answer or bury a question inside the output cursor,
 * and neither shows up in a typecheck.
 *
 * The capability gating is exercised here too: Telegram declares everything
 * `true`, so these tests pin the RICH path, and the S5 test double covers the
 * degraded one.
 */

import { mock, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { InlineKeyboardMarkup } from 'telegraf/typings/core/types/typegram';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import type { OutputTransport } from '../types';
import type { OutboundHints } from '../platform/outbound';
import type { SendFilesToThreadOptions, SendFilesToThreadResult } from '../utils/fileSendService';
import { MAX_MESSAGE_LEN } from '../connectors/telegram/messageSplit';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { streamedOutputLandingLimitMs } from '../utils/streamedOutputLanding';
import { createToolSendLine, type ToolSendLineDeps } from '../utils/toolSendLine';
import {
  buildOptionsKeyboard,
  createTelegramConnectorOutbound,
  telegramCapabilities,
  type TelegramOutboundDeps,
} from '../connectors/telegram/outbound';

const key = makeTelegramKey(-1001234567890, 42);

interface Recorder {
  delivered: { key: SessionKey; text: string; hints?: OutboundHints }[];
  finalized: SessionKey[];
  disposed: SessionKey[];
  standalone: { text: string; replyMarkup?: InlineKeyboardMarkup }[];
  pinned: number[];
  typing: boolean[];
  typingPings: SessionKey[];
  files: { threadKeyString: string; request: SendFilesToThreadOptions }[];
}

/** What a file call does before it posts, overridden with the other primitives: the line of tool sends is the real one. */
type TurnSteps = Partial<Omit<ToolSendLineDeps<SessionKey>, 'getConversation'>>;

function makeOutbound(
  { landStreamedOutput = async () => {}, dropToolStatus = async () => {}, ...overrides }: Partial<TelegramOutboundDeps> & TurnSteps = {},
  transportOverrides: Partial<OutputTransport> = {},
) {
  const recorder: Recorder = {
    delivered: [],
    finalized: [],
    disposed: [],
    standalone: [],
    pinned: [],
    typing: [],
    typingPings: [],
    files: [],
  };
  let nextMessageId = 500;

  const transport: OutputTransport = {
    deliverOutput: (deliveredKey, text, hints) => {
      recorder.delivered.push({ key: deliveredKey, text, hints });
    },
    finalizeInFlight: async (finalizedKey) => {
      recorder.finalized.push(finalizedKey);
    },
    disposeThread: (disposedKey) => {
      recorder.disposed.push(disposedKey);
    },
    checkIsStreaming: () => false,
    getInFlightThreadKeys: () => [],
    ...transportOverrides,
  };

  const outbound = createTelegramConnectorOutbound({
    getOutputTransport: () => transport,
    sendStandaloneMessage: async (_key, text, replyMarkup) => {
      recorder.standalone.push({ text, replyMarkup });
      return (nextMessageId += 1);
    },
    pinMessage: async (_key, messageId) => {
      recorder.pinned.push(messageId);
    },
    setTypingLoader: (_key, isActive) => {
      recorder.typing.push(isActive);
    },
    sendTypingPing: (pingedKey) => {
      recorder.typingPings.push(pingedKey);
    },
    sendFiles: async (threadKeyString, request) => {
      recorder.files.push({ threadKeyString, request });
      return { ok: true, summary: 'sent 1 file', sentKinds: ['document'] } satisfies SendFilesToThreadResult;
    },
    encodeKey: keyToString,
    postInTurn: createToolSendLine<SessionKey>({ getConversation: keyToString, landStreamedOutput, dropToolStatus }),
    ...overrides,
  });

  return { outbound, recorder };
}

// ─── capabilities ───────────────────────────────────────────────────────

test('Telegram declares every capability, with the splitter cap as its limit', () => {
  assert.deepEqual(telegramCapabilities, {
    editMessages: true,
    pinMessages: true,
    tappableOptions: true,
    attachments: true,
    threadedReplies: true,
    activityIndicator: true,
    maxMessageChars: MAX_MESSAGE_LEN,
    markupDialect: 'telegramHtml',
  });
});

// ─── deliver — the routing decision ─────────────────────────────────────

test('ordinary content streams through the chat-mode transport, hints intact', async () => {
  const { outbound, recorder } = makeOutbound();
  const hints: OutboundHints = { isContinuation: true, startsNewParagraph: true };

  await outbound.deliver(key, { text: 'a streaming tail' }, hints);

  assert.deepEqual(recorder.delivered, [{ key, text: 'a streaming tail', hints }]);
  // No finalize: interrupting the cursor is exactly what a continuation must not do.
  assert.deepEqual(recorder.finalized, []);
  assert.deepEqual(recorder.standalone, []);
});

test('prominent content finalizes in-flight output FIRST, then sends, then pins', async () => {
  const { outbound, recorder } = makeOutbound();

  await outbound.deliver(key, { text: 'pick one', keepVisible: true });

  // Ordering is the point: the pinned question must land BELOW whatever the
  // agent had already written, not on top of a half-flushed answer.
  assert.deepEqual(recorder.finalized, [key]);
  assert.equal(recorder.standalone.length, 1);
  assert.equal(recorder.standalone[0].text, 'pick one');
  assert.deepEqual(recorder.delivered, []);
  assert.deepEqual(recorder.pinned, [501]);
});

test('a landing of in-flight output that never ends is given up on after the limit: the question is posted and pinned anyway', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const warned = mock.method(console, 'warn', () => {});
  try {
    const { outbound, recorder } = makeOutbound({}, { finalizeInFlight: () => new Promise<void>(() => {}) });

    const delivering = outbound.deliver(key, { text: 'pick one', keepVisible: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(recorder.standalone, [], 'the question waits while the text may still land above it');

    mock.timers.tick(streamedOutputLandingLimitMs);
    await delivering;

    assert.equal(recorder.standalone.length, 1);
    assert.deepEqual(recorder.pinned, [501]);
    assert.equal(warned.mock.callCount(), 1, 'the give-up is reported');
  } finally {
    warned.mock.restore();
    mock.timers.reset();
  }
});

test('content with options is standalone too, and carries the keyboard', async () => {
  const { outbound, recorder } = makeOutbound();

  await outbound.deliver(key, {
    text: 'Proceed?\n1. Yes\n2. No',
    options: [
      { id: 'qa_0_0', label: 'Yes' },
      { id: 'qa_0_1', label: 'No' },
    ],
  });

  assert.deepEqual(recorder.delivered, []);
  assert.deepEqual(recorder.standalone[0].replyMarkup, {
    inline_keyboard: [
      [{ text: 'Yes', callback_data: 'qa_0_0' }],
      [{ text: 'No', callback_data: 'qa_0_1' }],
    ],
  });
  // Not asked to stay visible → not pinned.
  assert.deepEqual(recorder.pinned, []);
});

test('an empty options array is still ordinary streaming content', async () => {
  const { outbound, recorder } = makeOutbound();
  await outbound.deliver(key, { text: 'no choices here', options: [] });
  assert.equal(recorder.delivered.length, 1);
  assert.deepEqual(recorder.standalone, []);
});

test('a send that failed outright is not pinned', async () => {
  // Pinning a message id we never got would throw inside a detached promise.
  const { outbound, recorder } = makeOutbound({
    sendStandaloneMessage: async () => null,
  });

  await outbound.deliver(key, { text: 'unsendable', keepVisible: true });
  assert.deepEqual(recorder.pinned, []);
});

// ─── the options keyboard ───────────────────────────────────────────────

test('buildOptionsKeyboard: one button per row, id as the callback payload', () => {
  assert.deepEqual(buildOptionsKeyboard([{ id: 'a', label: 'Alpha' }]), {
    inline_keyboard: [[{ text: 'Alpha', callback_data: 'a' }]],
  });
});

test('buildOptionsKeyboard: an over-wide label is elided, never dropped', () => {
  const label = 'x'.repeat(60);
  const keyboard = buildOptionsKeyboard([{ id: 'a', label }]);
  const text = keyboard?.inline_keyboard[0][0].text ?? '';
  assert.equal(text.length, 40);
  assert.equal(text.endsWith('...'), true);
});

test('buildOptionsKeyboard: no options means no keyboard at all', () => {
  assert.equal(buildOptionsKeyboard([]), undefined);
});

// ─── activity, lifecycle and files ──────────────────────────────────────

test('setActivity maps the two states onto the typing loop', () => {
  const { outbound, recorder } = makeOutbound();
  outbound.setActivity(key, 'working');
  outbound.setActivity(key, 'idle');
  assert.deepEqual(recorder.typing, [true, false]);
});

test('a session starting is ONE typing ping — no loop is started that something would have to stop', () => {
  const { outbound, recorder } = makeOutbound();
  outbound.setActivity(key, 'starting');
  assert.deepEqual(recorder.typingPings, [key]);
  assert.deepEqual(recorder.typing, [], 'the sustained loader is untouched');

  outbound.setActivity(key, 'working');
  outbound.setActivity(key, 'idle');
  assert.deepEqual(recorder.typingPings, [key], 'working and idle never ping');
});

test('finalize and dispose delegate to the chat-mode transport', async () => {
  const { outbound, recorder } = makeOutbound();
  await outbound.finalize(key);
  outbound.dispose(key);
  assert.deepEqual(recorder.finalized, [key]);
  assert.deepEqual(recorder.disposed, [key]);
});

test('checkIsDelivering and listUnfinalizedKeys report the transport state', () => {
  const { outbound } = makeOutbound(
    {},
    { checkIsStreaming: () => true, getInFlightThreadKeys: () => [key] },
  );
  assert.equal(outbound.checkIsDelivering(key), true);
  assert.deepEqual(outbound.listUnfinalizedKeys(), [key]);
});

test('deliverFile serializes the key for the string-keyed file service', async () => {
  const { outbound, recorder } = makeOutbound();
  const request: SendFilesToThreadOptions = { paths: ['chart.png'], caption: 'here' };

  const result = await outbound.deliverFile(key, request);

  assert.deepEqual(result, { ok: true, summary: 'sent 1 file', sentKinds: ['document'] });
  assert.deepEqual(recorder.files, [
    { threadKeyString: '-1001234567890:42', request },
  ]);
});

// ─── deliverFile — the place of a file under the text written before it ───

/** A step the test ends itself. */
interface HeldStep {
  promise: Promise<void>;
  finish: () => void;
}

function createHeldStep(): HeldStep {
  let finish = (): void => {};
  const promise = new Promise<void>((resolve) => { finish = resolve; });
  return { promise, finish };
}

/** Let every promise that can settle settle (no timer is involved). */
function settlePromises(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** An outbound whose file sends, landings and dropped status lines go into one log, in order. */
function makeFileOutbound(overrides: Partial<TelegramOutboundDeps> & TurnSteps = {}) {
  const events: string[] = [];
  const { outbound } = makeOutbound({
    landStreamedOutput: async () => { events.push('text landed'); },
    dropToolStatus: async () => { events.push('status dropped'); },
    sendFiles: async (_threadKeyString, request) => {
      if (request.signal?.aborted) throw new Error('the call ended');
      events.push(`file ${request.paths[0]}`);
      return { ok: true, summary: 'sent 1 file', sentKinds: ['document'] };
    },
    ...overrides,
  });
  return { outbound, events };
}

test('a file waits for the text written before it, then for the status line to go', async () => {
  const landing = createHeldStep();
  const events: string[] = [];
  const { outbound } = makeFileOutbound({
    landStreamedOutput: async (landedKey) => {
      assert.deepEqual(landedKey, key);
      await landing.promise;
      events.push('text landed');
    },
    dropToolStatus: async (droppedKey) => {
      assert.deepEqual(droppedKey, key);
      await settlePromises();
      events.push('status dropped');
    },
    sendFiles: async () => {
      events.push('file sent');
      return { ok: true, summary: 'sent 1 file', sentKinds: ['document'] };
    },
  });

  const sending = outbound.deliverFile(key, { paths: ['chart.png'] });
  await settlePromises();
  assert.deepEqual(events, [], 'the file does not overtake a text still on its way');
  landing.finish();
  await sending;
  assert.deepEqual(events, ['text landed', 'status dropped', 'file sent']);
});

test('files of parallel calls keep their order although only the first has a status line to delete', async () => {
  const deletion = createHeldStep();
  let dropCount = 0;
  const { outbound, events } = makeFileOutbound({
    landStreamedOutput: async () => {},
    dropToolStatus: async () => {
      dropCount += 1;
      if (dropCount === 1) await deletion.promise;
    },
  });

  const sends = ['1.png', '2.png', '3.png'].map((name) => outbound.deliverFile(key, { paths: [name] }));
  await settlePromises();
  assert.deepEqual(events, []);
  deletion.finish();
  await Promise.all(sends);
  assert.deepEqual(events, ['file 1.png', 'file 2.png', 'file 3.png']);
});

test('a file of one topic does not wait for another topic\'s text', async () => {
  const otherKey = makeTelegramKey(-1001234567890, 43);
  const { outbound, events } = makeFileOutbound({
    landStreamedOutput: (landedKey) => (landedKey === key ? new Promise<void>(() => {}) : Promise.resolve()),
    dropToolStatus: async () => {},
  });

  void outbound.deliverFile(key, { paths: ['stuck.png'] });
  await outbound.deliverFile(otherKey, { paths: ['free.png'] });
  assert.deepEqual(events, ['file free.png']);
});

test('a call that ends while the text is still on its way reaches the file service at once, which refuses it', async () => {
  const controller = new AbortController();
  const { outbound, events } = makeFileOutbound({ landStreamedOutput: () => new Promise<void>(() => {}) });

  const sending = outbound.deliverFile(key, { paths: ['late.png'], signal: controller.signal });
  await settlePromises();
  controller.abort();
  await assert.rejects(sending, /the call ended/);
  assert.deepEqual(events, []);
});

test('a landing that never ends holds the files for its limit, not for one limit per file', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { outbound, events } = makeFileOutbound({ landStreamedOutput: () => new Promise<void>(() => {}), dropToolStatus: async () => {} });
    const sends = ['1.png', '2.png'].map((name) => outbound.deliverFile(key, { paths: [name] }));
    mock.timers.tick(streamedOutputLandingLimitMs);
    await Promise.all(sends);
    assert.deepEqual(events, ['file 1.png', 'file 2.png']);
  } finally {
    mock.timers.reset();
  }
});

test('a status line that cannot be deleted does not cost the file', async () => {
  const { outbound, events } = makeFileOutbound({ dropToolStatus: async () => { throw new Error('too old to delete'); } });
  await outbound.deliverFile(key, { paths: ['chart.png'] });
  assert.deepEqual(events, ['text landed', 'file chart.png']);
});
