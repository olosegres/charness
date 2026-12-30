/**
 * @description The `answer_request` contract (`requests/answerRequest.ts`,
 * request/answer core S3) over a REAL request ledger and a recording answer sink:
 * the close rule of each kind, late answers to closed requests, the unknown /
 * out-of-scope refusal, failed delivery, and the wait for the ledger load.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import { keyToString, type SessionKey } from '../sessionKey';
import { RequestLedger, requestHistoryMaxBytes } from '../requests/requestLedger';
import { answerRequest, getProgressAnswerPatch, type AnswerRequestArgs } from '../requests/answerRequest';
import { answerStyleInstruction } from '../requests/answerStyle';
import type { OpenRequestState, RequestOrigin } from '../requests/types';
import type { AnswerDeliveryResult, AnswerSink, AnswerSinks, RequestAnswerDelivery } from '../platform/answerSink';
import { RotatingJsonlFile } from '../utils/rotatingJsonlFile';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { makeTestKey, registerTestSessionKeyCodec } from '../connectors/test/sessionKeyCodec';

const topicKey: SessionKey = makeTelegramKey(-1001234567890, 42);
const otherTopicKey: SessionKey = makeTelegramKey(-1001234567890, 99);
const origin: RequestOrigin = { kind: 'message', attributes: {} };

interface RecordingSink extends AnswerSink {
  deliveries: Array<{ key: SessionKey; delivery: RequestAnswerDelivery }>;
  nextResult: AnswerDeliveryResult;
}

let fakeHome: string;
let originalHome: string | undefined;
let ledger: RequestLedger;
let sink: RecordingSink;
let sinks: AnswerSinks;
/** Every store a test opened: the teardown flushes them before it removes the folder. */
let openStores: StateStore[];

function createRecordingSink(): RecordingSink {
  const recording: RecordingSink = {
    deliveries: [],
    nextResult: { ok: true },
    async deliverAnswer(key, delivery) {
      recording.deliveries.push({ key, delivery });
      return recording.nextResult;
    },
    async deliverAlert() {
      return { ok: true };
    },
    async releaseAlert() {},
  };
  return recording;
}

function createArgs(requestId: string, overrides: Partial<AnswerRequestArgs> = {}): AnswerRequestArgs {
  return {
    requestId,
    kind: 'final',
    body: 'the result',
    checkIsConversationInScope: (conversationKey) => conversationKey === keyToString(topicKey),
    ...overrides,
  };
}

beforeEach(async () => {
  originalHome = process.env.HOME;
  openStores = [];
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-answers-'));
  process.env.HOME = fakeHome;
  const dataDir = path.join(fakeHome, 'data');
  const store = new StateStore(dataDir, { saveDebounceMs: 5 });
  openStores.push(store);
  await store.init();
  ledger = new RequestLedger({
    store,
    history: new RotatingJsonlFile(path.join(dataDir, 'requests.jsonl'), requestHistoryMaxBytes),
  });
  sink = createRecordingSink();
  sinks = new Map([['telegram', sink]]);
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await removeStoreFolder(fakeHome, openStores);
});

describe('answerRequest close rules', () => {
  it('final and question close the request; the answer reaches the sink with the request origin', async () => {
    await ledger.load();
    const finalRequest = await ledger.createRequest(topicKey, origin);

    const finalOutcome = await answerRequest({ ledger, answerSinks: sinks }, createArgs(finalRequest.id));

    assert.equal(finalOutcome.ok, true);
    assert.deepEqual(sink.deliveries, [{
      key: topicKey,
      delivery: { requestId: finalRequest.id, kind: 'final', body: 'the result', origin, isRequestOpen: true },
    }]);
    const closedFinal = ledger.getRequest(finalRequest.id);
    assert.equal(closedFinal?.isOpen === false ? closedFinal.request.closeReason : null, 'final');

    const questionRequest = await ledger.createRequest(topicKey, origin);
    await answerRequest({ ledger, answerSinks: sinks }, createArgs(questionRequest.id, { kind: 'question' }));
    const closedQuestion = ledger.getRequest(questionRequest.id);
    assert.equal(closedQuestion?.isOpen === false ? closedQuestion.request.closeReason : null, 'question');
    assert.equal(ledger.getNewestOpenRequest(topicKey), undefined);
  });

  it('a final answer whose extra note cannot be built is still reported delivered, without the note', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);
    const originalError = console.error;
    const errors: string[] = [];
    console.error = (line: string) => { errors.push(line); };
    let outcome;
    try {
      outcome = await answerRequest({ ledger, answerSinks: sinks, getFinalAnswerNote: () => { throw new Error('EACCES'); } }, createArgs(request.id));
    } finally {
      console.error = originalError;
    }
    // The outcome names the conversation the request belongs to: the bot's send tools hang the accounts note on it (`limitNotes/`).
    assert.deepEqual(outcome, { ok: true, message: `Delivered. Request ${request.id} is now closed (final).`, conversationKey: keyToString(topicKey) });
    assert.equal(errors.length, 1);
  });

  it('progress answers keep the request open and are all counted, concurrent ones included', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);
    const progressArgs = createArgs(request.id, { kind: 'progress' });

    const outcomes = await Promise.all([
      answerRequest({ ledger, answerSinks: sinks }, progressArgs),
      answerRequest({ ledger, answerSinks: sinks }, progressArgs),
      answerRequest({ ledger, answerSinks: sinks }, progressArgs),
    ]);

    assert.ok(outcomes.every((outcome) => outcome.ok));
    assert.equal(sink.deliveries.length, 3);
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.id, request.id);
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.progressAnswerCount, 3);
  });

  it('the result of a progress answer tells the agent how to finish, the shared style sentence included; a closing answer\'s result does not', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);

    const progress = await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id, { kind: 'progress' }));
    assert.equal(progress.ok && progress.message.startsWith(`Delivered. Request ${request.id} stays open — send the full result with kind "final"`), true);
    assert.equal(progress.ok && progress.message.endsWith(answerStyleInstruction), true);

    const final = await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id, { kind: 'final' }));
    assert.equal(final.ok && final.message, `Delivered. Request ${request.id} is now closed (final).`);
  });

  it('ANY answer settles a tracker balancer\'s offer (S4c), a progress note too: it closes as a question', async () => {
    await ledger.load();
    const offer = await ledger.createRequest(topicKey, { kind: 'trackerMention', attributes: { queue: 'offer' } });
    const outcome = await answerRequest({ ledger, answerSinks: sinks }, createArgs(offer.id, { kind: 'progress' }));
    assert.equal(outcome.ok && outcome.message, `Delivered. Request ${offer.id} is now closed (question).`);
    const closed = ledger.getRequest(offer.id);
    assert.equal(closed?.isOpen === false ? closed.request.closeReason : null, 'question');
  });

  it('a progress answer proves the agent read the request: a kept prompt counts as taken in (R21)', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin, { createPrompt: (requestId) => `[Request ${requestId}] do it` });
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.isPromptTakenIn, undefined);

    await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id, { kind: 'progress' }));
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.isPromptTakenIn, true);

    const withoutPrompt = await ledger.createRequest(topicKey, origin);
    await answerRequest({ ledger, answerSinks: sinks }, createArgs(withoutPrompt.id, { kind: 'progress' }));
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.isPromptTakenIn, undefined, 'nothing to re-post: no flag');
  });

  it('a progress answer makes a pending post retry moot: the agent has the request (R28)', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin, { createPrompt: (requestId) => `[Request ${requestId}] do it` });
    await ledger.updateOpenRequest(request.id, { postRetryCount: 1, nextPostRetryAt: Date.now() + 60_000 });

    await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id, { kind: 'progress' }));
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.nextPostRetryAt, undefined);
  });

  it('a progress answer answers the person\'s words: the persisted «owed» flag is cleared; a failed delivery leaves it', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);
    await ledger.updateOpenRequest(request.id, { isPersonInputUnanswered: true });

    sink.nextResult = { ok: false, error: 'the surface is down' };
    await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id, { kind: 'progress' }));
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.isPersonInputUnanswered, true, 'nothing reached the person: still owed');

    sink.nextResult = { ok: true };
    await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id, { kind: 'progress' }));
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.isPersonInputUnanswered, undefined, 'delivered: the words are answered');
  });

  it('a progress answer clears a pending silent turn too — the count and the flag together; a failed delivery leaves both', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);
    await ledger.updateOpenRequest(request.id, { isPersonInputUnanswered: true, silentTurnCount: 1, wakeCount: 1 });

    sink.nextResult = { ok: false, error: 'the surface is down' };
    await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id, { kind: 'progress' }));
    assert.equal(ledger.getNewestOpenRequest(topicKey)?.silentTurnCount, 1, 'nothing reached the person: the silent turn is still pending');

    sink.nextResult = { ok: true };
    await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id, { kind: 'progress' }));
    const answered = ledger.getNewestOpenRequest(topicKey);
    assert.equal(answered?.silentTurnCount, 0, 'a turn that sent a progress note is never a silent turn');
    assert.equal(answered?.isPersonInputUnanswered, undefined);
    assert.equal(answered?.wakeCount, 1, 'the wake count is the loop guard\'s: an answer does not reset it');
  });

  it('a late answer to a superseded request is delivered and changes no request', async () => {
    await ledger.load();
    const superseded = await ledger.createRequest(topicKey, origin);
    const current = await ledger.createRequest(topicKey, origin);

    const outcome = await answerRequest({ ledger, answerSinks: sinks }, createArgs(superseded.id));

    assert.equal(outcome.ok, true);
    assert.match(
      outcome.ok ? outcome.message : '',
      new RegExp(`already closed \\(superseded by request ${current.id} from the same requester; its prompt follows — reply only to what it adds`),
      'the result names the request that replaced it, so the agent answers that one',
    );
    assert.equal(outcome.ok ? outcome.conversationKey : null, keyToString(topicKey), 'a closed request\'s answer names its conversation too');
    assert.equal(sink.deliveries[0]?.delivery.isRequestOpen, false);
    assert.deepEqual(ledger.getNewestOpenRequest(topicKey), current, 'the newer request is untouched');
    const lookup = ledger.getRequest(superseded.id);
    assert.equal(lookup?.isOpen === false ? lookup.request.closeReason : null, 'superseded');
  });

  it('the answer to the request that replaced others names them to the sink, so it settles what they keep (a progress comment); a request that replaced none names nothing', async () => {
    await ledger.load();
    const first = await ledger.createRequest(topicKey, origin);
    const replacing = await ledger.createRequest(topicKey, origin);
    assert.deepEqual(replacing.supersededRequestIds, [first.id], 'the fixture: the newer request replaced the first');

    await answerRequest({ ledger, answerSinks: sinks }, createArgs(replacing.id));
    await answerRequest({ ledger, answerSinks: sinks }, createArgs(first.id));

    assert.deepEqual(sink.deliveries[0]?.delivery.supersededRequestIds, [first.id]);
    assert.equal(sink.deliveries[1]?.delivery.supersededRequestIds, undefined, 'the first replaced nothing');
  });
});

describe('getProgressAnswerPatch — a word of the agent\'s to its requester, a question it asked them included', () => {
  const owed: OpenRequestState = {
    id: 'req_1',
    origin: { kind: 'message', attributes: {} },
    createdAt: 1,
    prompt: 'deploy it',
    progressAnswerCount: 2,
    silentTurnCount: 3,
    wakeCount: 0,
    isWakeStopped: false,
    isPersonInputUnanswered: true,
    nextPostRetryAt: 5,
  };

  it('the request was read and answered: nothing is owed, no silent turn counts, no post is tried again', () => {
    assert.deepEqual(getProgressAnswerPatch(owed), { progressAnswerCount: 3, isPromptTakenIn: true, nextPostRetryAt: undefined, isPersonInputUnanswered: undefined, silentTurnCount: 0 });
  });

  it('a request that owed nothing only counts the word', () => {
    const { nextPostRetryAt: _retry, isPersonInputUnanswered: _owed, ...quiet } = owed;
    assert.deepEqual(getProgressAnswerPatch({ ...quiet, isPromptTakenIn: true, silentTurnCount: 0 }), { progressAnswerCount: 3 });
  });
});

describe('answerRequest refusals', () => {
  it('an unknown id and an id outside the scope are refused alike, and nothing is sent', async () => {
    await ledger.load();
    const elsewhere = await ledger.createRequest(otherTopicKey, origin);

    const unknown = await answerRequest({ ledger, answerSinks: sinks }, createArgs('req_unknown0'));
    const outOfScope = await answerRequest({ ledger, answerSinks: sinks }, createArgs(elsewhere.id));

    assert.equal(unknown.ok, false);
    assert.equal(outOfScope.ok, false);
    assert.equal(
      outOfScope.ok ? '' : outOfScope.error.replace(elsewhere.id, 'ID'),
      unknown.ok ? '' : unknown.error.replace('req_unknown0', 'ID'),
    );
    assert.deepEqual(sink.deliveries, []);
    assert.equal(ledger.getNewestOpenRequest(otherTopicKey)?.id, elsewhere.id);
  });

  it('a failed delivery is reported and leaves the request open for a retry', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);
    sink.nextResult = { ok: false, error: 'the surface is down' };

    const outcome = await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id));

    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? '' : outcome.error, `The answer was NOT delivered: the surface is down. Request ${request.id} is unchanged; you may retry.`);
    assert.deepEqual(ledger.getNewestOpenRequest(topicKey), request);

    sink.nextResult = { ok: false, error: 'Not sent. Send it in another call.' };
    const sentence = await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id));
    assert.match(sentence.ok ? '' : sentence.error, /in another call\. Request /, 'an error that is a sentence of its own gets no second full stop');
  });

  it('a platform without an answer sink is refused, nothing changes', async () => {
    registerTestSessionKeyCodec();
    const trackerKey = makeTestKey('PROJ', 'PROJ-123');
    await ledger.load();
    const request = await ledger.createRequest(trackerKey, origin);

    const outcome = await answerRequest(
      { ledger, answerSinks: sinks },
      createArgs(request.id, { checkIsConversationInScope: () => true }),
    );

    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? '' : outcome.error, /platform "test"/);
    assert.equal(ledger.getNewestOpenRequest(trackerKey)?.id, request.id);
  });

  it('a delivery warning is passed on with the success', async () => {
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);
    sink.nextResult = { ok: true, warning: 'posted, but not handed back' };

    const outcome = await answerRequest({ ledger, answerSinks: sinks }, createArgs(request.id));

    assert.match(outcome.ok ? outcome.message : '', /Note: posted, but not handed back/);
  });
});

describe('answerRequest tells who follows the answers', () => {
  it('a delivered answer is heard after its close, a late one too; a refused or failed one never', async () => {
    await ledger.load();
    const heard: Array<{ requestId: string; kind: string; isOpen: boolean | undefined }> = [];
    const deps = {
      ledger,
      answerSinks: sinks,
      onAnswerDelivered: (key: SessionKey, requestId: string, kind: string) => {
        assert.equal(keyToString(key), keyToString(topicKey));
        heard.push({ requestId, kind, isOpen: ledger.getRequest(requestId)?.isOpen });
      },
    };
    const request = await ledger.createRequest(topicKey, origin);

    await answerRequest(deps, createArgs(request.id, { kind: 'progress' }));
    await answerRequest(deps, createArgs(request.id));
    await answerRequest(deps, createArgs(request.id, { body: 'one more thing' }));
    await answerRequest(deps, createArgs('req_unknown'));
    sink.nextResult = { ok: false, error: 'the surface is down' };
    await answerRequest(deps, createArgs(request.id));

    assert.deepEqual(heard, [
      { requestId: request.id, kind: 'progress', isOpen: true },
      { requestId: request.id, kind: 'final', isOpen: false },
      { requestId: request.id, kind: 'final', isOpen: false },
    ]);
  });
});

describe('answerRequest during boot', () => {
  it('waits for the ledger load instead of refusing a valid id', async () => {
    // A request from a previous run, persisted before this "boot".
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);
    const storeAfterRestart = new StateStore(path.join(fakeHome, 'data'), { saveDebounceMs: 5 });
    openStores.push(storeAfterRestart);
    await storeAfterRestart.init();
    const ledgerAfterRestart = new RequestLedger({
      store: storeAfterRestart,
      history: new RotatingJsonlFile(path.join(fakeHome, 'data', 'requests.jsonl'), requestHistoryMaxBytes),
    });

    const pending = answerRequest({ ledger: ledgerAfterRestart, answerSinks: sinks }, createArgs(request.id));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sink.deliveries, [], 'nothing happens before the load');
    await ledgerAfterRestart.load();

    const outcome = await pending;
    assert.equal(outcome.ok, true);
    assert.equal(sink.deliveries.length, 1);
  });
});

describe('answer_request: the message ids and reply_to', () => {
  const answerWith = async (delivery: AnswerDeliveryResult, args: Partial<AnswerRequestArgs> = {}) => {
    const deliveries: RequestAnswerDelivery[] = [];
    const sink: AnswerSink = {
      deliverAnswer: async (_key, answer) => {
        deliveries.push(answer);
        return delivery;
      },
      deliverAlert: async () => ({ ok: true }),
      releaseAlert: async () => {},
    };
    await ledger.load();
    const request = await ledger.createRequest(topicKey, origin);
    const outcome = await answerRequest({ ledger, answerSinks: new Map([['telegram', sink]]) }, createArgs(request.id, args));
    assert.ok(outcome.ok);
    return { message: outcome.message, deliveries, requestId: request.id };
  };

  it('names the first message the answer became; an answer without message ids (a tracker) gets no line', async () => {
    const posted = await answerWith({ ok: true, messageIds: [101, 102] });
    assert.equal(posted.message, `Delivered. Request ${posted.requestId} is now closed (final). Message id: 101. Reminding the user of it later → reply_to: 101.`);
    const commented = await answerWith({ ok: true });
    assert.equal(commented.message, `Delivered. Request ${commented.requestId} is now closed (final).`);
  });

  it('hands reply_to to the sink and says under the result when no reply was linked', async () => {
    const linked = await answerWith({ ok: true, messageIds: [101], replyOutcome: 'linked' }, { replyToMessageId: 50 });
    assert.equal(linked.deliveries[0].replyToMessageId, 50);
    assert.equal(linked.message, `Delivered. Request ${linked.requestId} is now closed (final). Message id: 101.`);

    const lost = await answerWith({ ok: true, messageIds: [101], replyOutcome: 'notInTopic' }, { replyToMessageId: 50 });
    assert.equal(lost.message, `Delivered. Request ${lost.requestId} is now closed (final). Message id: 101. Reminding the user of it later → reply_to: 101.\nreply_to 50: not one of your recent messages in this topic; sent without a reply.`);

    const plain = await answerWith({ ok: true, messageIds: [101] });
    assert.equal('replyToMessageId' in plain.deliveries[0], false);
  });
});
