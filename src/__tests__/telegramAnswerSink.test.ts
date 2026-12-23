/**
 * @description Telegram's answer sink (`connectors/telegram/answerSink.ts`):
 * an answer is one item through the recorded message-send path, and its result
 * is reported, not swallowed; every delivered answer is pinned (its first
 * message) and the previous answer's pin is released, with the latest pinned
 * answer remembered per conversation (S8); a wake-up alert is posted, pinned
 * with a notification and unpinned on release.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { keyToString } from '../sessionKey';
import { answerDeliveryUnknownWarning, answerPartUnknownWarning, createTelegramAnswerSink, type TelegramAnswerSinkDeps } from '../connectors/telegram/answerSink';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { releaseRequestAlert, type AnswerSinks, type RequestAnswerDelivery } from '../platform/answerSink';
import type { SendMessagesToThreadOptions, SendMessagesToThreadResult } from '../utils/messageSendService';

const topicKey = makeTelegramKey(-1001234567890, 42);
const alertMessageId = 555;

/** Sink deps whose primitives are inert unless a test overrides them: no pin lands, nothing is remembered. */
function createDeps(overrides: Partial<TelegramAnswerSinkDeps>): TelegramAnswerSinkDeps {
  return {
    sendMessages: async () => ({ ok: true, summary: 'unused', undeliveredCount: 0, sentMessageIds: [], sentItems: [] }),
    postAlert: async () => null,
    pinMessage: async () => false,
    unpinMessage: async () => {},
    getAnswerPinMessageId: () => undefined,
    setAnswerPinMessageId: async () => {},
    ...overrides,
  };
}

/**
 * A recording pin store plus pin/unpin primitives: what the sink pinned and unpinned, in order, and the
 * remembered latest answer. `isPinAccepted` false makes every pin fail, as a lost `can_pin_messages` would;
 * `isPinRoundTrip` makes a pin take a tick, as the real Bot API call does.
 */
function createPinRecorder(initialPinnedId?: number, isPinAccepted = true, isPinRoundTrip = false) {
  const events: string[] = [];
  let remembered = initialPinnedId;
  const deps: Partial<TelegramAnswerSinkDeps> = {
    pinMessage: async (_key, messageId) => {
      if (isPinRoundTrip) await new Promise<void>((resolve) => setImmediate(resolve));
      events.push(`pin ${messageId}`);
      return isPinAccepted;
    },
    unpinMessage: async (_key, messageId) => {
      events.push(`unpin ${messageId}`);
    },
    getAnswerPinMessageId: () => remembered,
    setAnswerPinMessageId: async (_key, messageId) => {
      events.push(`remember ${messageId}`);
      remembered = messageId;
    },
  };
  return { deps, events, getRemembered: () => remembered };
}
const delivery: RequestAnswerDelivery = {
  requestId: 'req_AbCd1234',
  kind: 'final',
  body: '**Done.**',
  origin: { kind: 'message', attributes: {} },
  isRequestOpen: true,
};

describe('createTelegramAnswerSink', () => {
  it('sends the body as its own message to the conversation and reports success, with the message it became', async () => {
    const calls: Array<{ threadKey: string; options: SendMessagesToThreadOptions }> = [];
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async (threadKey, options) => {
        calls.push({ threadKey, options });
        return { ok: true, summary: 'Delivered 1 message.', undeliveredCount: 0, sentMessageIds: [101], sentItems: [] };
      },
    }));

    assert.deepEqual(await sink.deliverAnswer(topicKey, delivery), { ok: true, messageIds: [101] }, 'the bot rewrites its own notice later by it (/sleep)');
    assert.deepEqual(calls.map(({ threadKey, options }) => ({ threadKey, messages: options.messages })), [{ threadKey: keyToString(topicKey), messages: ['**Done.**'] }]);
  });

  it('reports a partial delivery as a success with a warning, so the agent knows part is missing', async () => {
    const summary = 'Delivered 2 of 3 messages to the topic (1 failed to send).';
    const partial: SendMessagesToThreadResult = { ok: true, summary, undeliveredCount: 1, sentMessageIds: [101, 103], sentItems: [] };
    const sink = createTelegramAnswerSink(createDeps({ sendMessages: async () => partial }));

    assert.deepEqual(await sink.deliverAnswer(topicKey, delivery), { ok: true, warning: summary, messageIds: [101, 103] });
  });

  it('pins the FIRST message of a delivered answer and remembers it as the latest pinned answer', async () => {
    const pins = createPinRecorder();
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: true, summary: 'Delivered 2 messages.', undeliveredCount: 0, sentMessageIds: [101, 102], sentItems: [] }),
      ...pins.deps,
    }));

    assert.deepEqual(await sink.deliverAnswer(topicKey, delivery), { ok: true, messageIds: [101, 102] });
    assert.deepEqual(pins.events, ['pin 101', 'remember 101']);
  });

  it('a new answer takes the pin over: the previous answer is unpinned AFTER the new pin is up', async () => {
    const pins = createPinRecorder(77);
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: true, summary: 'Delivered 1 message.', undeliveredCount: 0, sentMessageIds: [101], sentItems: [] }),
      ...pins.deps,
    }));

    await sink.deliverAnswer(topicKey, { ...delivery, isRequestOpen: false });
    assert.deepEqual(pins.events, ['pin 101', 'unpin 77', 'remember 101'], 'a late answer to a closed request is pinned like any other');
    assert.equal(pins.getRemembered(), 101);
  });

  it('a pin that fails leaves the previous answer pinned and remembered — nothing was replaced', async () => {
    const pins = createPinRecorder(77, false);
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: true, summary: 'Delivered 1 message.', undeliveredCount: 0, sentMessageIds: [101], sentItems: [] }),
      ...pins.deps,
    }));

    assert.deepEqual(await sink.deliverAnswer(topicKey, delivery), { ok: true, messageIds: [101] }, 'the answer itself landed');
    assert.deepEqual(pins.events, ['pin 101']);
    assert.equal(pins.getRemembered(), 77);
  });

  it('two answers delivered at once hand the pin over in turn, so only the later one stays pinned', async () => {
    // Without serialization both answers read "nothing pinned yet" during the pin's round trip.
    const pins = createPinRecorder(undefined, true, true);
    let nextMessageId = 101;
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: true, summary: 'Delivered 1 message.', undeliveredCount: 0, sentMessageIds: [nextMessageId++], sentItems: [] }),
      ...pins.deps,
    }));

    await Promise.all([sink.deliverAnswer(topicKey, delivery), sink.deliverAnswer(topicKey, delivery)]);
    assert.deepEqual(pins.events, ['pin 101', 'remember 101', 'pin 102', 'unpin 101', 'remember 102']);
    assert.equal(pins.getRemembered(), 102);
  });

  it('an answer whose text sends all failed pins nothing; a failed send never touches the pins', async () => {
    const pins = createPinRecorder(77);
    const nothingLanded = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: true, summary: 'Delivered 1 message.', undeliveredCount: 0, sentMessageIds: [], sentItems: [] }),
      ...pins.deps,
    }));
    await nothingLanded.deliverAnswer(topicKey, delivery);
    const failed = createTelegramAnswerSink(createDeps({ sendMessages: async () => ({ ok: false, error: 'chat not found' }), ...pins.deps }));
    await failed.deliverAnswer(topicKey, delivery);

    assert.deepEqual(pins.events, []);
    assert.equal(pins.getRemembered(), 77);
  });

  it('an answer whose delivery outcome is unknown is reported delivered with a plain warning — not an error the agent would answer by sending it again blindly — and nothing is pinned when no part of it is known to have landed', async () => {
    const pins = createPinRecorder(77);
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: false, kind: 'deliveryUnknown', error: 'Delivered 0 messages before a message\'s delivery outcome became unknown', sentMessageIds: [], sentItems: [], certainlyMissingCount: 0 }),
      ...pins.deps,
    }));

    assert.deepEqual(await sink.deliverAnswer(topicKey, delivery), { ok: true, warning: `${answerDeliveryUnknownWarning}\nDelivered 0 messages before a message's delivery outcome became unknown`, messageIds: [] });
    assert.match(answerDeliveryUnknownWarning, /may not have reached the user/);
    assert.match(answerDeliveryUnknownWarning, /Do not send it again on your own/);
    assert.deepEqual(pins.events, [], 'no message id to pin; the previous answer keeps its pin');
  });

  it('an answer whose LATER part has an unknown outcome pins the first part, which landed: the notification still goes out', async () => {
    const pins = createPinRecorder(77);
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: false, kind: 'deliveryUnknown', error: 'Delivered 1 message before a message\'s delivery outcome became unknown', sentMessageIds: [101], sentItems: [], certainlyMissingCount: 0 }),
      ...pins.deps,
    }));

    assert.deepEqual(await sink.deliverAnswer(topicKey, delivery), { ok: true, warning: `${answerDeliveryUnknownWarning}\nDelivered 1 message before a message's delivery outcome became unknown`, messageIds: [101] });
    assert.deepEqual(pins.events, ['pin 101', 'unpin 77', 'remember 101']);
  });

  it('an answer cut by the time limit does not tell the agent two opposite things: only the unconfirmed part must not be repeated, the unsent rest must be sent', async () => {
    const detail = 'Delivered 1 of 2 messages (1 of unknown outcome): 1 text.\nItem 1 (text "Report"), part 2 of 3 (starting "b"): delivery unknown — no answer\nNot sent, the time of this call ran out: item 1 (from part 3 of 3, starting "c"). Send it in another call, only from there on.';
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: false, kind: 'deliveryUnknown', error: detail, sentMessageIds: [101], sentItems: [], certainlyMissingCount: 1 }),
    }));

    const result = await sink.deliverAnswer(topicKey, delivery);
    assert.deepEqual(result, { ok: true, warning: `${answerPartUnknownWarning}\n${detail}`, messageIds: [101] });
    assert.match(answerPartUnknownWarning, /Do not send that part again on your own/);
    assert.match(answerPartUnknownWarning, /certainly did not reach the user: send that, and only that/);
    assert.doesNotMatch(answerPartUnknownWarning, /Do not send it again/, 'not a word that forbids sending the rest');
  });

  it('an answer is sent under its own name in the journal and within the time its agent\'s client waits; the bot\'s own notice has no client', async () => {
    const calls: SendMessagesToThreadOptions[] = [];
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async (_threadKey, options) => { calls.push(options); return { ok: true, summary: 'ok', undeliveredCount: 0, sentMessageIds: [], sentItems: [] }; },
    }));
    await sink.deliverAnswer(topicKey, { ...delivery, clientTimeoutMs: 60_000 });
    await sink.deliverAnswer(topicKey, delivery);
    const sent = { messages: [delivery.body], origin: `answer to request ${delivery.requestId}` };
    assert.deepEqual(calls.map(({ timeLimit, ...rest }) => rest), [sent, sent]);
    assert.deepEqual(calls.map(({ timeLimit }) => timeLimit?.signal !== undefined), [true, false], 'only the agent\'s answer can be stopped by the clock');
  });

  it('a pin Telegram never answers does not hold a delivered answer past the time its agent\'s client waits', async () => {
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async () => ({ ok: true, summary: 'Delivered 1 message.', undeliveredCount: 0, sentMessageIds: [101], sentItems: [] }),
      pinMessage: () => new Promise(() => {}),
    }));
    const clientTimeoutMs = 900;
    const clientGaveUp = new Promise<string>((resolve) => { setTimeout(() => resolve('the client gave up'), clientTimeoutMs); });
    assert.deepEqual(await Promise.race([sink.deliverAnswer(topicKey, { ...delivery, clientTimeoutMs }), clientGaveUp]), { ok: true, messageIds: [101] });
  });

  it('reports a failed send as an error', async () => {
    const failed: SendMessagesToThreadResult = { ok: false, error: 'chat not found' };
    const sink = createTelegramAnswerSink(createDeps({ sendMessages: async () => failed }));

    assert.deepEqual(await sink.deliverAnswer(topicKey, delivery), { ok: false, error: 'chat not found' });
  });

  it('posts the alert naming the request, pins it, and hands its id back as the alert handle', async () => {
    const posted: Array<{ requestId: string; reason: string }> = [];
    const pinned: number[] = [];
    const sink = createTelegramAnswerSink(createDeps({
      postAlert: async (_key, requestId, reason) => {
        posted.push({ requestId, reason });
        return alertMessageId;
      },
      pinMessage: async (_key, messageId) => {
        pinned.push(messageId);
        return true;
      },
    }));

    const result = await sink.deliverAlert(topicKey, {
      requestId: 'req_AbCd1234', reason: 'silentTurns', origin: { kind: 'message', attributes: {} },
    });

    assert.deepEqual(result, { ok: true, alertRef: alertMessageId.toString() });
    assert.deepEqual(posted, [{ requestId: 'req_AbCd1234', reason: 'silentTurns' }]);
    assert.deepEqual(pinned, [alertMessageId]);
  });

  it('an alert that could not be pinned still stands, with nothing to release; a failed post is an error', async () => {
    const unpinnable = createTelegramAnswerSink(createDeps({ postAlert: async () => alertMessageId }));
    const alert = { requestId: 'req_AbCd1234', reason: 'wakeCap' as const, origin: { kind: 'message' as const, attributes: {} } };
    assert.deepEqual(await unpinnable.deliverAlert(topicKey, alert), { ok: true });

    const unsendable = createTelegramAnswerSink(createDeps({}));
    assert.equal((await unsendable.deliverAlert(topicKey, alert)).ok, false);
  });

  it('releasing an alert unpins exactly that message; an unserved platform rejects so it is kept', async () => {
    const unpinned: number[] = [];
    const sink = createTelegramAnswerSink(createDeps({ unpinMessage: async (_key, messageId) => { unpinned.push(messageId); } }));
    const sinks: AnswerSinks = new Map([['telegram', sink]]);

    await releaseRequestAlert(sinks, { conversationKey: keyToString(topicKey), alertRef: alertMessageId.toString() });
    assert.deepEqual(unpinned, [alertMessageId]);

    await assert.rejects(
      releaseRequestAlert(new Map(), { conversationKey: keyToString(topicKey), alertRef: alertMessageId.toString() }),
      /no answer sink serves/,
    );
  });
});

describe('createTelegramAnswerSink: reply_to', () => {
  it('asks the sender for the reply and reports how it ended, on a partial delivery too', async () => {
    const asked: Array<number | undefined> = [];
    const sink = createTelegramAnswerSink(createDeps({
      sendMessages: async (_threadKey, options) => {
        asked.push(options.replyToMessageId);
        return { ok: true, summary: 'Delivered 1 of 2 messages.', undeliveredCount: asked.length - 1, sentMessageIds: [101], sentItems: [], replyOutcome: 'lost' };
      },
    }));

    assert.deepEqual(await sink.deliverAnswer(topicKey, { ...delivery, replyToMessageId: 50 }), { ok: true, messageIds: [101], replyOutcome: 'lost' });
    assert.deepEqual(await sink.deliverAnswer(topicKey, delivery), { ok: true, warning: 'Delivered 1 of 2 messages.', messageIds: [101], replyOutcome: 'lost' });
    assert.deepEqual(asked, [50, undefined]);
  });
});
