/**
 * @description Server-side context compaction for the OpenCode backend
 * (`OpenCodeAdapter.compactContext`).
 *
 * This is the fix for the `/compact` no-op: the command used to be forwarded as
 * ordinary prompt text to `POST /session/:id/prompt_async`, which does NO
 * slash-command parsing server-side — so the model answered the literal
 * "/compact" and nothing was compacted. Real compaction is the separate
 * `summarize` endpoint, which REQUIRES an explicit model.
 *
 * Asserts the locked contract:
 *   - a live session → exactly ONE `POST /session/:id/summarize`, scoped to the
 *     session's owning instance (`?directory=<workDir>`), carrying a complete
 *     `{ providerID, modelID }` and NO `auto` flag (manual compaction), and
 *     resolves `{ ok: true }` with `null` token counts — `/summarize` reports
 *     none, and inventing `0` would make the bot print a bogus `0 → 0 tokens`;
 *   - NO live session → no POST at all, resolves the failing `compact.*` notice;
 *   - a model resolvable ONLY through the server default (`GET /config`) still
 *     produces complete ids — never a partial/empty ref;
 *   - no resolvable model at all → a notice and NO POST;
 *   - a POST rejection resolves to the failure notice (not a throw);
 *   - the wait lasts as long as OpenCode works on the compaction, not the general request limit, and still ends when the
 *     server died, went silent or stopped working on it; a compaction that failed or was interrupted is a failure although
 *     `/summarize` answers `true` for it;
 *   - what a failed or interrupted compaction left in OpenCode's history is removed before any prompt goes out, so the next message
 *     gets its answer;
 *   - one the bot asked for before it restarted is taken up with its conversation (TGC-116): how it ended is told once, and its
 *     summary is never posted as an answer (what the topic sees: `compactionInstructionGapsOpenCodeE2e.test.ts`).
 *
 * Harness mirrors openCodeRenameSession.test.ts: real adapter, the server's API
 * answered at the stubbed HTTP boundary, sessions injected via bracket access.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import type { CompactionResult } from '../types';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { OutboundHints } from '../platform/outbound';
import { OpenCodeApiFailure, useStubbedOpenCodeServer, type JsonValue, type OpenCodeApiRequest } from './openCodeServerStub';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';
import { loadOpenCodeCompactionMark, saveOpenCodeCompactionMark } from '../utils/openCodeCompactionMarks';

const openCodeServer = useStubbedOpenCodeServer();

const sessionId = 'ses_compact_test';
const workDir = '/tmp/work/charness';

/** The model the stubbed `GET /config` reports as the server default. */
const serverDefaultModel = { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' };

/** The per-session override, distinct from the server default so they can't be confused. */
const sessionOverrideModel = { providerID: 'openrouter', modelID: 'z-ai/glm-4.8' };

/**
 * @description Build an adapter whose API requests are recorded. `shouldPostFail`
 * makes the summarize POST throw so the failure path can be asserted;
 * `configDefaultModel` is what a `GET /config` lookup reports (`null` = a server
 * that declares no default model at all).
 */
function createCompactAdapter(options: {
  shouldPostFail?: boolean;
  configDefaultModel?: { providerID: string; modelID: string } | null;
} = {}): { adapter: OpenCodeAdapter; calls: OpenCodeApiRequest[] } {
  const adapter = new OpenCodeAdapter();
  const calls: OpenCodeApiRequest[] = [];
  const configDefaultModel = options.configDefaultModel === undefined
    ? serverDefaultModel
    : options.configDefaultModel;

  openCodeServer.answerApiWith((request) => {
    calls.push(request);
    if (request.method === 'POST' && options.shouldPostFail) {
      throw new OpenCodeApiFailure(500, 'boom');
    }
    if (request.method === 'GET' && request.urlPath.startsWith('/config')) {
      return configDefaultModel ? { defaultModel: configDefaultModel } : {};
    }
    return undefined;
  });
  adapter['connectSse'] = () => {};

  return { adapter, calls };
}

function injectSession(
  adapter: OpenCodeAdapter,
  key: SessionKey,
  modelOverride: { providerID: string; modelID: string } | null,
): void {
  adapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({
    key,
    sessionId,
    workDir,
    isModelInfoShown: true,
    modelOverride,
  }));
}

const getSummarizePosts = (calls: OpenCodeApiRequest[]): OpenCodeApiRequest[] =>
  calls.filter((c) => c.method === 'POST' && c.urlPath.startsWith(`/session/${sessionId}/summarize`));

/** The user-facing text of a failure result; fails the case when it is a success. */
function getError(result: CompactionResult): string {
  if (result.ok) {
    assert.fail(`expected a failure result, got success (pre=${result.preTokens} post=${result.postTokens})`);
  }
  return result.error;
}

describe('OpenCode context compaction', () => {
  it('POSTs summarize scoped to the session instance with the session model and reports success with no counts', async () => {
    const { adapter, calls } = createCompactAdapter();
    const key: SessionKey = makeTelegramKey(-100, 1);
    injectSession(adapter, key, sessionOverrideModel);

    const result = await adapter.compactContext(key);

    // OpenCode's `/summarize` reports no token counts, so a success must degrade
    // them to `null` — the bot then posts its completion sentence WITHOUT numbers
    // rather than printing a fabricated `0 → 0`.
    assert.deepEqual(result, { ok: true, preTokens: null, postTokens: null }, 'success, counts unknown');
    const posts = getSummarizePosts(calls);
    assert.equal(posts.length, 1, 'compacts exactly once');
    assert.deepEqual(posts[0].body, {
      providerID: sessionOverrideModel.providerID,
      modelID: sessionOverrideModel.modelID,
    });
    assert.ok(
      posts[0].urlPath.includes(`?directory=${encodeURIComponent(workDir)}`),
      `POST must be instance-scoped: "${posts[0].urlPath}"`,
    );
    // A manual compaction must not claim to be the automatic (overflow) one.
    assert.ok(
      !Object.prototype.hasOwnProperty.call(posts[0].body as object, 'auto'),
      'a manual compaction must not send `auto`',
    );
    // The prompt transport is exactly what this fix stops using for /compact.
    assert.equal(
      calls.filter((c) => c.urlPath.includes('prompt_async')).length,
      0,
      '/compact must never be sent as a prompt',
    );
  });

  it('falls back to the server default model when the session carries no override', async () => {
    const { adapter, calls } = createCompactAdapter();
    const key: SessionKey = makeTelegramKey(-100, 2);
    injectSession(adapter, key, null);

    const result = await adapter.compactContext(key);

    assert.deepEqual(result, { ok: true, preTokens: null, postTokens: null }, 'success, counts unknown');
    const posts = getSummarizePosts(calls);
    assert.equal(posts.length, 1, 'compacts exactly once');
    assert.deepEqual(posts[0].body, serverDefaultModel, 'ids come from the server default');
    const { providerID, modelID } = posts[0].body as { providerID: string; modelID: string };
    assert.ok(providerID.length > 0 && modelID.length > 0, 'never a partial model ref');
  });

  it('with NO resolvable model resolves to a notice and issues no POST', async () => {
    const { adapter, calls } = createCompactAdapter({ configDefaultModel: null });
    const key: SessionKey = makeTelegramKey(-100, 3);
    injectSession(adapter, key, null);

    const result = await adapter.compactContext(key);

    assert.equal(result.ok, false, 'an unresolvable model is a FAILURE result');
    const error = getError(result);
    assert.ok(error.length > 0, 'returns a user-facing notice');
    assert.ok(!error.includes('{'), `notice must be fully substituted: "${error}"`);
    assert.equal(getSummarizePosts(calls).length, 0, 'no POST without a complete model ref');
  });

  it('with NO active session resolves to a notice and issues no request at all', async () => {
    const { adapter, calls } = createCompactAdapter();
    const key: SessionKey = makeTelegramKey(-100, 4); // no session injected

    const result = await adapter.compactContext(key);

    assert.equal(result.ok, false, 'no live session is a FAILURE result');
    const error = getError(result);
    assert.ok(error.length > 0, 'returns a user-facing notice');
    assert.ok(!error.includes('{'), `notice must be fully substituted: "${error}"`);
    assert.equal(calls.length, 0, 'no HTTP call without a live session');
  });

  it('a POST failure resolves to a notice (no throw) and names the reason', async () => {
    const { adapter, calls } = createCompactAdapter({ shouldPostFail: true });
    const key: SessionKey = makeTelegramKey(-100, 5);
    injectSession(adapter, key, sessionOverrideModel);

    const result = await adapter.compactContext(key);

    assert.equal(result.ok, false, 'a failed POST is a FAILURE result, not a throw');
    const error = getError(result);
    assert.ok(!error.includes('{'), `notice must be fully substituted: "${error}"`);
    assert.ok(error.includes('500 boom'), `the failure reason must reach the user: "${error}"`);
    assert.equal(getSummarizePosts(calls).length, 1, 'the POST was attempted');
  });

  describe('the wait for a compaction lasts as long as OpenCode works on it', () => {
    const summaryMessageId = 'msg_slow_summary';
    /** The adapter's request limits run this many times faster here: its 30 s are 30 ms, so a "minute" of a slow model is 60 ms. */
    const clockSpeedup = 1000;
    const slowModelMs = 120;
    const pollMs = 10;
    const readLimit = 3;
    /** Comfortably more than any wait below takes, for a wait that must end by itself. */
    const endlessWaitMs = 5_000;
    const statusPath = '/session/status';
    const messagesPath = `/session/${sessionId}/message`;

    /** How the server treats the `/summarize` call and what it says of the session meanwhile. */
    interface SlowServer {
      summarize: (adapter: OpenCodeAdapter) => Promise<JsonValue>;
      status: () => JsonValue | Promise<JsonValue>;
      /** The conversation's stored messages; none when left out. */
      messages?: () => JsonValue | Promise<JsonValue>;
      /** The answer to a request that removes a part of a message; done when left out. */
      deletePart?: () => JsonValue;
    }

    const busyStatus: JsonValue = { [sessionId]: { type: 'busy' } };
    const neverAnswered = new Promise<never>(() => {});

    beforeEach(() => {
      const createRealTimeoutSignal = AbortSignal.timeout.bind(AbortSignal);
      mock.method(AbortSignal, 'timeout', (ms: number) => createRealTimeoutSignal(Math.ceil(ms / clockSpeedup)));
    });

    afterEach(() => {
      mock.restoreAll();
    });

    function wait(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function feedEvent(adapter: OpenCodeAdapter, type: string, properties: Record<string, unknown>): void {
      adapter['routeSseData'](JSON.stringify({ directory: workDir, project: 'proj', payload: { type, properties } }));
    }

    function feedCompacted(adapter: OpenCodeAdapter): void {
      feedEvent(adapter, 'session.compacted', { sessionID: sessionId });
    }

    /** The summary message, announced and then ended with `error`, the way OpenCode reports a compaction that failed. */
    function feedFailedSummary(adapter: OpenCodeAdapter, error: Record<string, unknown>): void {
      const info = { id: summaryMessageId, sessionID: sessionId, role: 'assistant', summary: true };
      feedEvent(adapter, 'message.updated', { info });
      feedEvent(adapter, 'message.updated', { info: { ...info, finish: 'error', error } });
    }

    function createSlowServerAdapter(server: SlowServer): { adapter: OpenCodeAdapter; key: SessionKey; calls: OpenCodeApiRequest[] } {
      const adapter = new OpenCodeAdapter();
      const calls: OpenCodeApiRequest[] = [];
      openCodeServer.answerApiWith(async (request) => {
        calls.push(request);
        if (request.urlPath.startsWith(statusPath)) return server.status();
        if (request.urlPath.startsWith(`/session/${sessionId}/summarize`)) return server.summarize(adapter);
        if (request.method === 'DELETE') return server.deletePart === undefined ? true : server.deletePart();
        if (request.urlPath.startsWith(messagesPath)) return server.messages?.();
        if (request.urlPath === `/session/${sessionId}`) return { id: sessionId };
        return undefined;
      });
      adapter['connectSse'] = () => {};
      adapter['compactionWaitPolicy'] = { pollMs, unansweredReadLimit: readLimit, idleReadLimit: readLimit, outcomeEventGraceMs: pollMs };
      const key: SessionKey = makeTelegramKey(-100, 21);
      injectSession(adapter, key, sessionOverrideModel);
      return { adapter, key, calls };
    }

    /** The compaction's result; a wait that does not end by itself fails the case instead of hanging the file. */
    async function getResultInTime(compaction: Promise<CompactionResult>): Promise<CompactionResult> {
      const timer = new AbortController();
      const overdue = new Promise<never>((_resolve, reject) => {
        const handle = setTimeout(() => reject(new Error('the wait for the compaction did not end by itself')), endlessWaitMs);
        timer.signal.addEventListener('abort', () => clearTimeout(handle), { once: true });
      });
      try {
        return await Promise.race([compaction, overdue]);
      } finally {
        timer.abort();
      }
    }

    it('a model that needs longer than the general request limit is waited for, and nothing is called failed', async () => {
      const { adapter, key, calls } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async (compactingAdapter) => {
          await wait(slowModelMs);
          feedCompacted(compactingAdapter);
          return true;
        },
      });
      const result = await getResultInTime(adapter.compactContext(key));
      assert.deepEqual(result, { ok: true, preTokens: null, postTokens: null });
      assert.equal(getSummarizePosts(calls).length, 1, 'one call, never repeated');
      assert.ok(
        calls.some((call) => call.urlPath === `${statusPath}?directory=${encodeURIComponent(workDir)}`),
        'the server was asked meanwhile whether it still works, in the session\'s own folder',
      );
    });

    it('a call that Node\'s own five-minute limit broke is waited for all the same, until the server says it compacted', async () => {
      const { adapter, key } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async (compactingAdapter) => {
          setTimeout(() => feedCompacted(compactingAdapter), slowModelMs);
          throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) });
        },
      });
      assert.equal((await getResultInTime(adapter.compactContext(key))).ok, true);
    });

    it('a server that compacted and went straight on with a waiting prompt ends the wait, although the call stays open', async () => {
      const { adapter, key } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: (compactingAdapter) => {
          feedCompacted(compactingAdapter);
          return neverAnswered;
        },
      });
      assert.equal((await getResultInTime(adapter.compactContext(key))).ok, true);
    });

    it('a server that died ends the wait at once', async () => {
      const { adapter, key, calls } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
        },
      });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /connection failed/);
      assert.equal(calls.filter((call) => call.urlPath.startsWith(statusPath)).length, 0, 'nothing left to ask');
    });

    it('a server that hangs — it answers nothing any more — ends the wait', async () => {
      const { adapter, key } = createSlowServerAdapter({ status: () => neverAnswered, summarize: () => neverAnswered });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /stopped answering/);
    });

    it('one unanswered look is not a hang: the wait goes on', async () => {
      let looks = 0;
      const { adapter, key } = createSlowServerAdapter({
        status: () => {
          looks += 1;
          return looks % readLimit === 0 ? busyStatus : neverAnswered;
        },
        summarize: async (compactingAdapter) => {
          await wait(slowModelMs * 3);
          feedCompacted(compactingAdapter);
          return true;
        },
      });
      assert.equal((await getResultInTime(adapter.compactContext(key))).ok, true);
      assert.ok(looks > readLimit, `the server was asked again and again (${looks})`);
    });

    it('a server that no longer works on the session, with the call still open, ends the wait', async () => {
      const { adapter, key } = createSlowServerAdapter({
        status: () => ({ ses_of_another_topic: { type: 'busy' } }),
        summarize: () => neverAnswered,
      });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /stopped working on it/);
    });

    it('a conversation closed meanwhile ends the wait', async () => {
      const { adapter, key } = createSlowServerAdapter({ status: () => busyStatus, summarize: () => neverAnswered });
      const compaction = adapter.compactContext(key);
      await wait(pollMs);
      adapter['sessions'].delete(keyToString(key));
      assert.match(getError(await getResultInTime(compaction)), /conversation was closed/);
    });

    it('a conversation closed meanwhile is no success, although OpenCode answers the call with `true` once the stop aborts it', async () => {
      const { adapter, key, calls } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async (compactingAdapter) => {
          compactingAdapter.stopSession(key);
          return true;
        },
      });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /conversation was closed/);
      assert.ok(calls.some((call) => call.method === 'POST' && call.urlPath === `/session/${sessionId}/abort`), 'the stop aborted the compaction on the server');
    });

    it('a conversation another one took the place of meanwhile is no success either', async () => {
      const { adapter, key } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async (compactingAdapter) => {
          compactingAdapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({ key, sessionId: 'ses_after_new', workDir }));
          return true;
        },
      });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /conversation was closed/);
    });

    it('a conversation taken up again on a restarted server is the same one: its compaction is not called closed', async () => {
      const { adapter, key } = createSlowServerAdapter({
        status: () => ({}),
        summarize: (compactingAdapter) => {
          injectSession(compactingAdapter, key, sessionOverrideModel);
          return neverAnswered;
        },
      });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /stopped working on it/);
    });

    it('a compaction the provider refused is a failure with its reason, although the call answers `true`', async () => {
      const { adapter, key } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async (compactingAdapter) => {
          feedFailedSummary(compactingAdapter, { name: 'APIError', data: { message: 'the model is not available' } });
          return true;
        },
      });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /the model is not available/);
    });

    it('a failure the event stream reports a moment after the call answered is still a failure', async () => {
      const { adapter, key } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async (compactingAdapter) => {
          setTimeout(() => feedFailedSummary(compactingAdapter, { name: 'MessageAbortedError', data: { message: 'Aborted' } }), 1);
          return true;
        },
      });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /Aborted/);
    });

    /** A stored summary message as OpenCode keeps it, created `ageMs` ago. */
    function createStoredSummary(id: string, ageMs: number, error?: JsonValue): JsonValue {
      return {
        info: { id, sessionID: sessionId, role: 'assistant', summary: true, time: { created: Date.now() - ageMs }, ...(error === undefined ? {} : { error }) },
        parts: [],
      };
    }

    const longAgoMs = 60_000;
    const refusedError: JsonValue = { name: 'APIError', data: { message: 'the model is not available' } };

    it('a failure whose event was lost is read from the stored summary', async () => {
      const { adapter, key, calls } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async () => true,
        messages: () => [createStoredSummary('msg_earlier', longAgoMs), createStoredSummary(summaryMessageId, 0, refusedError)],
      });
      assert.match(getError(await getResultInTime(adapter.compactContext(key))), /the model is not available/);
      const reads = calls.filter((call) => call.method === 'GET' && call.urlPath.startsWith(messagesPath));
      assert.equal(reads[0]?.urlPath, `${messagesPath}?directory=${encodeURIComponent(workDir)}`);
    });

    it('a compaction whose event was lost is a success when its summary is stored without an error, or when the history does not tell', async () => {
      const histories: Array<[string, () => JsonValue]> = [
        ['stored without an error, after an earlier one that failed', () => [createStoredSummary('msg_earlier', longAgoMs, refusedError), createStoredSummary(summaryMessageId, 0)]],
        ['only an earlier compaction\'s failure', () => [createStoredSummary('msg_earlier', longAgoMs, refusedError)]],
        ['no history', () => null],
        ['a history that cannot be read', () => { throw new Error('refused'); }],
      ];
      for (const [name, messages] of histories) {
        const { adapter, key } = createSlowServerAdapter({ status: () => busyStatus, summarize: async () => true, messages });
        const result = await getResultInTime(adapter.compactContext(key));
        assert.equal(result.ok, true, name);
      }
    });

    it('a compaction the event stream spoke of needs no look at the history', async () => {
      const { adapter, key, calls } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async (compactingAdapter) => { feedCompacted(compactingAdapter); return true; },
      });
      assert.equal((await getResultInTime(adapter.compactContext(key))).ok, true);
      assert.deepEqual(calls.filter((call) => call.urlPath.startsWith(messagesPath)), []);
    });

    describe('one that did not succeed is taken off the history: OpenCode would run it again on the next prompt, whose message then gets a summary and no answer', () => {
      const requestMessageId = 'msg_compaction_request';
      const requestPartId = 'prt_compaction_request';
      const removal = `remove ${requestMessageId}/${requestPartId}`;
      const abortedError: JsonValue = { name: 'MessageAbortedError', data: { message: 'Aborted' } };

      function createStoredRequest(id: string, partId: string): JsonValue {
        return { info: { id, sessionID: sessionId, role: 'user' }, parts: [{ id: partId, type: 'compaction' }] };
      }

      interface UnfinishedCompaction {
        adapter: OpenCodeAdapter;
        key: SessionKey;
        /** What the server was asked to change since, in order: the parts removed and the prompts posted. */
        listChanges: () => string[];
        /** The compaction ends with `error`, as OpenCode reports it: the summary's error, then `true` for the call. */
        fail: (error: JsonValue) => void;
      }

      /** A server that works on a compaction until it is failed; an earlier one that succeeded stands in the history too. */
      function createCompactingServer(options: { failedDeletes?: number; isWorkingAfterwards?: boolean } = {}): UnfinishedCompaction {
        let failedDeletesLeft = options.failedDeletes ?? 0;
        let isWorking = true;
        let answerCall: () => void = () => {};
        const callAnswered = new Promise<void>((resolve) => { answerCall = resolve; });
        const { adapter, key, calls } = createSlowServerAdapter({
          status: () => (isWorking ? busyStatus : {}),
          summarize: async () => { await callAnswered; return true; },
          messages: () => [
            createStoredRequest('msg_done_request', 'prt_done_request'),
            { info: { id: 'msg_done', sessionID: sessionId, role: 'assistant', summary: true, finish: 'stop' }, parts: [] },
            createStoredRequest(requestMessageId, requestPartId),
            createStoredSummary(summaryMessageId, 0, abortedError),
          ],
          deletePart: () => {
            if (failedDeletesLeft > 0) {
              failedDeletesLeft -= 1;
              throw new OpenCodeApiFailure(500, 'boom');
            }
            return true;
          },
        });
        const listChanges = (): string[] => calls.flatMap((call) => {
          const removed = /\/message\/([^/]+)\/part\/([^/?]+)\?directory=/.exec(call.urlPath);
          if (call.method === 'DELETE') return [removed ? `remove ${removed[1]}/${removed[2]}` : `DELETE ${call.urlPath}`];
          if (!call.urlPath.includes('/prompt_async')) return [];
          return [`prompt ${/"text":"([^"]*)"/.exec(JSON.stringify(call.body))?.[1]}`];
        });
        const fail = (error: JsonValue): void => {
          feedFailedSummary(adapter, { ...(error as Record<string, unknown>) });
          isWorking = options.isWorkingAfterwards === true;
          answerCall();
        };
        return { adapter, key, listChanges, fail };
      }

      for (const { name, error } of [{ name: 'stopped', error: abortedError }, { name: 'refused by the provider', error: refusedError }]) {
        it(`${name}: its request alone goes, before the failure is reported`, async () => {
          const { adapter, key, listChanges, fail } = createCompactingServer();
          const compaction = adapter.compactContext(key);
          await wait(pollMs);
          fail(error);
          getError(await getResultInTime(compaction));
          assert.deepEqual(listChanges(), [removal]);
        });
      }

      for (const { name, isInterrupted } of [{ name: 'interrupted', isInterrupted: true }, { name: 'failed by itself', isInterrupted: false }]) {
        it(`one that waited behind a turn which was ${name} never ran: a failure, although no event and no summary speaks of it, and its request goes`, async () => {
          let endTurn: () => void = () => {};
          const turnEnded = new Promise<void>((resolve) => { endTurn = resolve; });
          let isWorking = true;
          const { adapter, key, calls } = createSlowServerAdapter({
            status: () => (isWorking ? busyStatus : {}),
            summarize: async () => { await turnEnded; return true; },
            messages: () => [
              { info: { id: 'msg_turn', sessionID: sessionId, role: 'assistant', error: abortedError }, parts: [] },
              createStoredRequest(requestMessageId, requestPartId),
            ],
          });
          const compaction = adapter.compactContext(key);
          await wait(1);
          if (isInterrupted) adapter.sendEscape(key);
          isWorking = false;
          endTurn();
          getError(await getResultInTime(compaction));
          assert.deepEqual(calls.filter((call) => call.method === 'DELETE').map((call) => call.urlPath.split('?')[0]), [`${messagesPath}/${requestMessageId}/part/${requestPartId}`]);
        });
      }

      for (const { name, isInterrupted } of [{ name: 'interrupted', isInterrupted: true }, { name: 'behind a turn that failed by itself', isInterrupted: false }]) {
        it(`${name}, and the history could not be read to tell how it ended: the next prompt looks again`, async () => {
          let isHistoryReadable = false;
          const { adapter, key, calls } = createSlowServerAdapter({
            status: () => ({}),
            summarize: async () => true,
            messages: () => {
              if (!isHistoryReadable) throw new OpenCodeApiFailure(500, 'boom');
              return [createStoredRequest(requestMessageId, requestPartId)];
            },
          });
          const compaction = adapter.compactContext(key);
          if (isInterrupted) adapter.sendEscape(key);
          await getResultInTime(compaction);
          isHistoryReadable = true;
          adapter.sendInput(key, 'next');
          await wait(pollMs);
          assert.equal(calls.filter((call) => call.method === 'DELETE').length, 1);
        });
      }

      it('ended with its conversation (`/quit`): it goes too, the conversation can be resumed', async () => {
        const { adapter, key, listChanges, fail } = createCompactingServer();
        const compaction = adapter.compactContext(key);
        await wait(pollMs);
        adapter['sessions'].delete(keyToString(key));
        fail(abortedError);
        getError(await getResultInTime(compaction));
        assert.deepEqual(listChanges(), [removal]);
      });

      it('one OpenCode still works on, its conversation taken over by another topic, is left alone', async () => {
        const { adapter, key, listChanges } = createCompactingServer();
        const compaction = adapter.compactContext(key);
        await wait(1);
        adapter['sessions'].delete(keyToString(key));
        getError(await getResultInTime(compaction));
        assert.deepEqual(listChanges(), []);
      });

      it('prompts written right after the interrupt wait for the removal and keep their order; one written before it went at once', async () => {
        const { adapter, key, listChanges, fail } = createCompactingServer();
        const compaction = adapter.compactContext(key);
        await wait(1);
        adapter.sendInput(key, 'before');
        await wait(1);
        assert.deepEqual(listChanges(), ['prompt before'], 'the server queues it behind the compaction itself');
        adapter.sendEscape(key);
        adapter.sendInput(key, 'first');
        adapter.sendInput(key, 'second');
        await wait(1);
        assert.deepEqual(listChanges(), ['prompt before']);
        fail(abortedError);
        getError(await getResultInTime(compaction));
        await wait(pollMs);
        assert.deepEqual(listChanges(), ['prompt before', removal, 'prompt first', 'prompt second']);
      });

      it('a prompt sent the moment it failed by itself waits too', async () => {
        const { adapter, key, listChanges, fail } = createCompactingServer();
        const compaction = adapter.compactContext(key);
        await wait(1);
        fail(refusedError);
        adapter.sendInput(key, 'next');
        getError(await getResultInTime(compaction));
        await wait(pollMs);
        assert.deepEqual(listChanges(), [removal, 'prompt next']);
      });

      it('a prompt that interrupts one waiting for its overloaded provider removes the request itself, however late the compaction\'s own call ends', async () => {
        let isRequestStored = true;
        let isWorking = true;
        let answerCall: () => void = () => {};
        const callAnswered = new Promise<void>((resolve) => { answerCall = resolve; });
        const { adapter, key, calls } = createSlowServerAdapter({
          status: () => (isWorking ? { [sessionId]: { type: 'retry' } } : {}),
          summarize: async () => { await callAnswered; return true; },
          messages: () => (isRequestStored ? [createStoredRequest(requestMessageId, requestPartId)] : []),
          deletePart: () => { isRequestStored = false; return true; },
        });
        adapter.on('error', () => {});
        const listPosts = (): string[] => calls.flatMap((call) => {
          if (call.method === 'GET') return [];
          return [call.method === 'DELETE' ? 'remove' : call.urlPath.replace(/^.*\/([a-z_]+)(\?.*)?$/, '$1')];
        });
        const compaction = adapter.compactContext(key);
        await wait(1);
        feedEvent(adapter, 'session.status', { sessionID: sessionId, status: { type: 'retry', attempt: 1, message: 'Overloaded', next: Date.now() + longAgoMs } });
        adapter.sendInput(key, 'next');
        isWorking = false;
        await wait(pollMs);
        assert.deepEqual(listPosts(), ['summarize', 'abort', 'remove', 'prompt_async']);
        answerCall();
        getError(await getResultInTime(compaction));
      });

      describe('one the bot does not wait for', () => {
        interface UnwatchedCompaction { adapter: OpenCodeAdapter; key: SessionKey; listChanges: () => string[] }

        /** An idle server whose history holds the request of a compaction nobody finished. */
        function createServerWithLeftRequest(): UnwatchedCompaction {
          let isRequestStored = true;
          const { adapter, key, calls } = createSlowServerAdapter({
            status: () => ({}),
            summarize: async () => true,
            messages: () => (isRequestStored ? [createStoredRequest(requestMessageId, requestPartId)] : []),
            deletePart: () => { isRequestStored = false; return true; },
          });
          const listChanges = (): string[] => calls.flatMap((call) => {
            if (call.method === 'DELETE') return ['remove'];
            return call.urlPath.includes('/prompt_async') ? ['prompt'] : [];
          });
          return { adapter, key, listChanges };
        }

        it('the bot restarted while it ran: the first prompt of the resumed conversation removes what is left of it, the next one does not look again', async () => {
          const { adapter, key, listChanges } = createServerWithLeftRequest();
          adapter['sessions'].clear();
          adapter['ensureServerForSession'] = async () => {};
          await adapter.resumeSession(key, workDir, sessionId);
          assert.deepEqual(listChanges(), []);
          adapter.sendInput(key, 'first');
          await wait(pollMs);
          adapter.sendInput(key, 'second');
          await wait(pollMs);
          assert.deepEqual(listChanges(), ['remove', 'prompt', 'prompt']);
          assert.equal(adapter['sessionIdsWithPendingCompaction'].size, 0);
        });

        it('its summary failed after the bot had stopped waiting: the next prompt removes what is left of it', async () => {
          const { adapter, key, listChanges } = createServerWithLeftRequest();
          feedFailedSummary(adapter, { name: 'MessageAbortedError', data: { message: 'Aborted' } });
          adapter.sendInput(key, 'next');
          await wait(pollMs);
          assert.deepEqual(listChanges(), ['remove', 'prompt']);
        });
      });

      it('interrupted, and interrupted again: a prompt written in between, which still waits for the removal, is stopped too', async () => {
        const { adapter, key, listChanges, fail } = createCompactingServer();
        const compaction = adapter.compactContext(key);
        await wait(1);
        adapter.sendEscape(key);
        adapter.sendInput(key, 'stopped');
        adapter.sendEscape(key);
        adapter.sendInput(key, 'after it');
        fail(abortedError);
        getError(await getResultInTime(compaction));
        await wait(pollMs);
        assert.deepEqual(listChanges(), [removal, 'prompt after it']);
      });

      describe('a stop while the first prompt of a resumed conversation still looks at the history', () => {
        interface LookingPrompt {
          adapter: OpenCodeAdapter;
          key: SessionKey;
          listPrompts: () => string[];
          /** The person's messages reported as not received by the agent (`messagesLost`). */
          lostMessages: readonly string[];
          /** The held history read answers, and what follows from it is done. */
          endLook: () => Promise<void>;
        }

        /** A resumed conversation whose first prompt was taken and waits for the server to answer the history read. */
        async function createLookingPrompt(readHistory: () => JsonValue = () => []): Promise<LookingPrompt> {
          let answerRead: () => void = () => {};
          const readAnswered = new Promise<void>((resolve) => { answerRead = resolve; });
          const { adapter, key, calls } = createSlowServerAdapter({
            status: () => ({}),
            summarize: async () => true,
            messages: async () => { await readAnswered; return readHistory(); },
          });
          adapter['sessions'].clear();
          adapter['ensureServerForSession'] = async () => {};
          await adapter.resumeSession(key, workDir, sessionId);
          const readsBefore = calls.filter((call) => call.urlPath.startsWith(messagesPath)).length;
          const lostMessages: string[] = [];
          adapter.on('messagesLost', (_key: SessionKey, texts: string[]) => lostMessages.push(...texts));
          adapter.sendInput(key, 'first', { isPersonInput: true });
          await wait(1);
          assert.equal(calls.filter((call) => call.urlPath.startsWith(messagesPath)).length, readsBefore + 1, 'the prompt looks at the history');
          const listPrompts = (): string[] => calls.flatMap((call) => (
            call.urlPath.includes('/prompt_async') ? [/"text":"([^"]*)"/.exec(JSON.stringify(call.body))?.[1] ?? ''] : []
          ));
          const endLook = async (): Promise<void> => {
            answerRead();
            await wait(pollMs);
          };
          return { adapter, key, listPrompts, lostMessages, endLook };
        }

        it('control: without a stop it is posted once the look ends, and an `/esc` after that calls nothing lost', async () => {
          const { adapter, key, listPrompts, lostMessages, endLook } = await createLookingPrompt();
          assert.deepEqual(listPrompts(), []);
          await endLook();
          assert.deepEqual(listPrompts(), ['first']);
          adapter.sendEscape(key);
          assert.deepEqual(lostMessages, []);
        });

        it('`/quit`: it is not posted into the conversation the topic has left, and the command tells of it, not the adapter', async () => {
          const { adapter, key, listPrompts, lostMessages, endLook } = await createLookingPrompt();
          adapter.stopSession(key);
          await endLook();
          assert.deepEqual(listPrompts(), []);
          assert.deepEqual(lostMessages, []);
        });

        it('`/quit`, and the same conversation taken up again at once: it is not posted either', async () => {
          const { adapter, key, listPrompts, endLook } = await createLookingPrompt();
          await adapter.stopSessionAndWait(key);
          await adapter.resumeSession(key, workDir, sessionId);
          await endLook();
          assert.deepEqual(listPrompts(), []);
        });

        it('a new conversation took its place without a stop: it is posted into neither', async () => {
          const { adapter, key, listPrompts, endLook } = await createLookingPrompt();
          injectSession(adapter, key, sessionOverrideModel);
          const newSession = adapter['sessions'].get(keyToString(key));
          assert.ok(newSession);
          newSession.sessionId = 'ses_new_conversation';
          await endLook();
          assert.deepEqual(listPrompts(), []);
        });

        it('`/esc`: it is not posted, and the conversation is idle, with no message on its way', async () => {
          const { adapter, key, listPrompts, endLook } = await createLookingPrompt();
          adapter.sendEscape(key);
          await endLook();
          assert.deepEqual(listPrompts(), []);
          assert.equal(adapter.checkIsBusy(key), false);
          assert.equal(adapter.checkHasUnconsumedInput(key), false);
          assert.equal(adapter['sessions'].get(keyToString(key))?.awaitingTurnResponse, false);
        });

        it('`/esc` reports a person\'s message it kept from the agent once, and never a prompt of the bot\'s own (TGC-115)', async () => {
          const { adapter, key, lostMessages, endLook } = await createLookingPrompt();
          adapter.sendInput(key, 'a reminder of the bot');
          adapter.sendInput(key, 'second', { isPersonInput: true });
          adapter.sendEscape(key);
          adapter.sendEscape(key);
          await endLook();
          assert.deepEqual(lostMessages, ['first', 'second']);
        });

        it('`/esc` stops every prompt taken before it and none taken after it, whose turn stays marked as running', async () => {
          const { adapter, key, listPrompts, endLook } = await createLookingPrompt();
          adapter.sendInput(key, 'second');
          adapter.sendEscape(key);
          adapter.sendInput(key, 'after it');
          await endLook();
          assert.deepEqual(listPrompts(), ['after it']);
          assert.equal(adapter.checkIsBusy(key), true);
          assert.equal(adapter['sessions'].get(keyToString(key))?.unconsumedInputCount, 1);
          assert.equal(adapter['sessions'].get(keyToString(key))?.awaitingTurnResponse, true);
        });

        it('a hand-over to another agent carries what is not posted yet as the last thing said, whether the history can be read or not', async () => {
          const answer: JsonValue = { info: { id: 'msg_1', sessionID: sessionId, role: 'assistant' }, parts: [{ type: 'text', text: 'Done.' }] };
          const { adapter, key, endLook } = await createLookingPrompt(() => [answer]);
          adapter.sendInput(key, 'second', { isPersonInput: true });
          const waiting = [{ role: 'user', text: 'first' }, { role: 'user', text: 'second' }];
          const otherTurns = adapter.getRecentTurns(key, workDir, 'ses_other', 5);
          const turns = adapter.getRecentTurns(key, workDir, sessionId, 5);
          const lastTurn = adapter.getRecentTurns(key, workDir, sessionId, 1);
          await endLook();
          assert.deepEqual(await turns, [{ role: 'assistant', text: 'Done.' }, ...waiting]);
          assert.deepEqual(await lastTurn, waiting, 'every message still to be read goes along');
          assert.deepEqual(await otherTurns, [], 'not a message of another conversation');
        });

        it('a hand-over whose history cannot be read still carries it', async () => {
          const { adapter, key, endLook } = await createLookingPrompt(() => { throw new OpenCodeApiFailure(500, 'boom'); });
          const turns = adapter.getRecentTurns(key, workDir, sessionId, 5);
          await endLook();
          assert.deepEqual(await turns, [{ role: 'user', text: 'first' }]);
        });

        it('one that is posted while the history is read is in the hand-over once', async () => {
          const posted: JsonValue[] = [];
          const { adapter, key, endLook } = await createLookingPrompt(() => posted);
          const post = adapter['apiRequest'].bind(adapter);
          adapter['apiRequest'] = (async (method: string, urlPath: string, body?: { messageID?: string }) => {
            if (urlPath.includes('/prompt_async')) posted.push({ info: { id: body?.messageID ?? '', sessionID: sessionId, role: 'user' }, parts: [{ type: 'text', text: 'first' }] });
            else if (method === 'GET' && urlPath.startsWith(messagesPath) && posted.length === 0) await wait(pollMs / 2);
            return post(method, urlPath, body);
          }) as OpenCodeAdapter['apiRequest'];
          const turns = adapter.getRecentTurns(key, workDir, sessionId, 5);
          await endLook();
          assert.equal(posted.length, 1);
          assert.deepEqual(await turns, [{ role: 'user', text: 'first' }]);
        });

        it('a server restart that takes the conversation up again is no stop: it is posted', async () => {
          const { adapter, key, listPrompts, endLook } = await createLookingPrompt();
          injectSession(adapter, key, sessionOverrideModel);
          await endLook();
          assert.deepEqual(listPrompts(), ['first']);
        });

        it('nor is the moment of a server restart in which the conversation is out of the topic\'s hands: it is not dropped unsaid', async () => {
          const { adapter, key, listPrompts, endLook } = await createLookingPrompt();
          adapter['serverRestart'] = new Promise<boolean>(() => {});
          adapter['sessions'].delete(keyToString(key));
          await endLook();
          assert.deepEqual(listPrompts(), ['first']);
        });
      });

      it('a prompt that waited goes nowhere when its conversation gave way to a new one meanwhile', async () => {
        const { adapter, key, listChanges, fail } = createCompactingServer();
        const compaction = adapter.compactContext(key);
        await wait(1);
        adapter.sendEscape(key);
        adapter.sendInput(key, 'for the old one', { isPersonInput: true });
        injectSession(adapter, key, sessionOverrideModel);
        const newSession = adapter['sessions'].get(keyToString(key));
        assert.ok(newSession);
        newSession.sessionId = 'ses_new_conversation';
        fail(abortedError);
        getError(await getResultInTime(compaction));
        await wait(pollMs);
        assert.deepEqual(listChanges(), [removal]);
        const lostMessages: string[] = [];
        adapter.on('messagesLost', (_key: SessionKey, texts: string[]) => lostMessages.push(...texts));
        adapter.sendEscape(key);
        assert.deepEqual(lostMessages, [], 'a later stop does not bring it up');
      });

      it('a server that said nothing of its end is not asked again before the failure is reported, only before the next prompt', async () => {
        const { adapter, key, calls } = createSlowServerAdapter({
          status: () => ({}),
          summarize: async () => { throw new OpenCodeApiFailure(500, 'boom'); },
          messages: () => [createStoredRequest(requestMessageId, requestPartId)],
        });
        getError(await getResultInTime(adapter.compactContext(key)));
        assert.equal(calls.length, getSummarizePosts(calls).length);
        adapter.sendInput(key, 'next');
        await wait(pollMs);
        assert.deepEqual(calls.slice(1).map((call) => `${call.method} ${call.urlPath.split('?')[0]}`), [
          `GET ${statusPath}`,
          `GET ${messagesPath}`,
          `DELETE ${messagesPath}/${requestMessageId}/part/${requestPartId}`,
          `POST /session/${sessionId}/prompt_async`,
        ]);
      });

      it('a removal the server did not take is made up for before the next prompt, once', async () => {
        const { adapter, key, listChanges, fail } = createCompactingServer({ failedDeletes: 1 });
        const compaction = adapter.compactContext(key);
        await wait(1);
        fail(abortedError);
        getError(await getResultInTime(compaction));
        assert.deepEqual(listChanges(), [removal]);
        adapter.sendInput(key, 'next');
        await wait(pollMs);
        adapter.sendInput(key, 'later');
        await wait(pollMs);
        assert.deepEqual(listChanges(), [removal, removal, 'prompt next', 'prompt later']);
      });
    });

    describe('one the bot asked for before it restarted', () => {
      const answerMessageId = 'msg_answer_under_way';
      const requestRecord: JsonValue = { info: { id: 'msg_request', sessionID: sessionId, role: 'user' }, parts: [{ id: 'prt_request', type: 'compaction' }] };

      interface TakenUp {
        adapter: OpenCodeAdapter;
        key: SessionKey;
        calls: OpenCodeApiRequest[];
        /** The compactions the adapter reported as taken up. */
        recovered: Array<Promise<CompactionResult>>;
        outputs: string[];
      }

      function createStoredSummaryRecord(info: Record<string, JsonValue>, text = ''): JsonValue {
        return { info: { id: summaryMessageId, sessionID: sessionId, role: 'assistant', summary: true, time: { created: Date.now() }, ...info }, parts: [{ id: 'prt_text', type: 'text', text }] };
      }

      /** A bot that comes back to the conversation and, unless `markedSessionId` is `null`, finds the mark of a compaction it had asked for. */
      async function takeUp(server: SlowServer, markedSessionId: string | null = sessionId): Promise<TakenUp> {
        const { adapter, key, calls } = createSlowServerAdapter(server);
        const recovered: TakenUp['recovered'] = [];
        const outputs: string[] = [];
        adapter.on('compactionRecovered', (_key: SessionKey, outcome: Promise<CompactionResult>) => { recovered.push(outcome); });
        adapter.on('output', (_key: SessionKey, text: string) => { outputs.push(text); });
        adapter['sessions'].clear();
        adapter['ensureServerForSession'] = async () => {};
        saveOpenCodeCompactionMark(key, markedSessionId === null ? null : { sessionId: markedSessionId, startedAtMs: Date.now() - 1_000 });
        await adapter.resumeSession(key, workDir, sessionId);
        return { adapter, key, calls, recovered, outputs };
      }

      const summarize = async (): Promise<JsonValue> => true;

      it('is marked while it runs, and no longer once it ended', async () => {
        const { adapter, key } = createSlowServerAdapter({ status: () => busyStatus, summarize: () => neverAnswered });
        const compaction = adapter.compactContext(key);
        await wait(1);
        assert.equal(loadOpenCodeCompactionMark(key)?.sessionId, sessionId);
        feedCompacted(adapter);
        assert.equal((await getResultInTime(compaction)).ok, true);
        assert.equal(loadOpenCodeCompactionMark(key), null);
      });

      it('is over with its summary stored: a success, the summary handed on whole as the bot\'s own, and the mark goes', async () => {
        const { adapter, key, recovered, outputs } = await takeUp({ status: () => ({}), summarize, messages: () => [requestRecord, createStoredSummaryRecord({ finish: 'stop' }, 'The whole summary.')] });
        assert.equal(recovered.length, 1);
        assert.equal((await getResultInTime(recovered[0])).ok, true);
        assert.deepEqual(outputs.filter((text) => text.includes('summary')), ['The whole summary.']);
        assert.equal(adapter['sessions'].get(keyToString(key))?.botCompactionSummaryMessageId, summaryMessageId);
        assert.equal(loadOpenCodeCompactionMark(key), null);
      });

      it('failed meanwhile: a failure with its reason', async () => {
        const { recovered } = await takeUp({ status: () => ({}), summarize, messages: () => [requestRecord, createStoredSummaryRecord({ finish: 'error', error: { name: 'APIError', data: { message: 'the model is not available' } } })] });
        assert.match(getError(await getResultInTime(recovered[0])), /the model is not available/);
      });

      it('was dropped by the server: a failure at once, and a message sent right after the restart waits until its request is gone', async () => {
        const { adapter, key, calls, recovered } = await takeUp({ status: () => ({}), summarize, messages: () => [requestRecord] });
        adapter.sendInput(key, 'next');
        assert.match(getError(await getResultInTime(recovered[0])), /stopped before it was done/);
        await wait(pollMs);
        assert.deepEqual(calls.flatMap((call) => (call.method === 'DELETE' ? ['remove'] : call.urlPath.includes('/prompt_async') ? ['prompt'] : [])), ['remove', 'prompt']);
      });

      it('a server that does not show its history for now is no failure: the event stream tells the end', async () => {
        const { adapter, recovered } = await takeUp({ status: () => busyStatus, summarize, messages: () => { throw new OpenCodeApiFailure(500, 'boom'); } });
        await wait(pollMs);
        // No announcement came since: what is written now can only be the summary.
        feedEvent(adapter, 'message.part.delta', { sessionID: sessionId, messageID: summaryMessageId, partID: 'prt_text', field: 'text', delta: 'half a summary' });
        await wait(pollMs);
        feedCompacted(adapter);
        assert.equal((await getResultInTime(recovered[0])).ok, true);
        assert.equal(adapter['sessions'].values().next().value?.currentResponseText, '');
      });

      it('a server that does not show its history, and what is written now turns out to be an ordinary answer: it reaches the topic, without the reasoning', async () => {
        const { adapter, outputs } = await takeUp({ status: () => busyStatus, summarize, messages: () => { throw new OpenCodeApiFailure(500, 'boom'); } });
        await wait(pollMs);
        const feedDelta = (partID: string, delta: string): void => feedEvent(adapter, 'message.part.delta', { sessionID: sessionId, messageID: answerMessageId, partID, field: 'text', delta });
        const hints: Array<{ isCompactionSummary?: boolean } | undefined> = [];
        adapter.on('output', (_key: SessionKey, _text: string, hint?: { isCompactionSummary?: boolean }) => { hints.push(hint); });
        feedDelta('prt_reasoning', 'I should look. ');
        await wait(pollMs);
        feedEvent(adapter, 'message.part.updated', { part: { id: 'prt_reasoning', sessionID: sessionId, messageID: answerMessageId, type: 'reasoning', text: 'I should look. ' } });
        feedDelta('prt_answer', 'It is ');
        feedDelta('prt_answer', '39.');
        const outputsBefore = outputs.length;
        feedEvent(adapter, 'message.updated', { info: { id: answerMessageId, sessionID: sessionId, role: 'assistant', finish: 'stop' } });
        await wait(pollMs);
        assert.deepEqual(outputs.slice(outputsBefore), ['It is 39.']);
        assert.deepEqual(hints.map((hint) => hint?.isCompactionSummary === true), [false]);
      });

      it('a summary under way at the restart that ended in an error is not posted by a later compaction\'s end', async () => {
        const { adapter, outputs } = await takeUp({ status: () => busyStatus, summarize, messages: () => [requestRecord, createStoredSummaryRecord({ time: { created: 1 } }, 'Half a summary')] }, null);
        feedEvent(adapter, 'message.part.delta', { sessionID: sessionId, messageID: summaryMessageId, partID: 'prt_text', field: 'text', delta: 'Half' });
        await wait(pollMs);
        feedEvent(adapter, 'message.updated', { info: { id: summaryMessageId, sessionID: sessionId, role: 'assistant', summary: true, finish: 'error', error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } } });
        feedCompacted(adapter);
        await wait(pollMs);
        assert.deepEqual(outputs.filter((text) => text.includes('Half')), []);
      });

      it('belonged to another conversation of the topic: nothing is told, and the mark goes', async () => {
        const { key, recovered } = await takeUp({ status: () => ({}), summarize }, 'ses_other');
        assert.equal(recovered.length, 0);
        assert.equal(loadOpenCodeCompactionMark(key), null);
      });

      it('none was asked for: nothing is told', async () => {
        const { recovered } = await takeUp({ status: () => busyStatus, summarize }, null);
        assert.equal(recovered.length, 0);
      });

      it('a restart of the server alone, with the bot still waiting for it: it is not taken up a second time', async () => {
        const { adapter, key } = createSlowServerAdapter({ status: () => busyStatus, summarize: () => neverAnswered });
        let recoveredCount = 0;
        adapter.on('compactionRecovered', () => { recoveredCount += 1; });
        adapter['ensureServerForSession'] = async () => {};
        const session = adapter['sessions'].get(keyToString(key));
        const compaction = adapter.compactContext(key);
        await wait(1);
        await adapter.resumeSession(key, workDir, sessionId);
        assert.equal(recoveredCount, 0);
        assert.ok(session);
        session.botCompactionOutcome = { isCompleted: true };
        await getResultInTime(compaction);
      });

      it('its summary is not told as an answer the topic missed, although an answer after it is', async () => {
        const answer: JsonValue = { info: { id: 'msg_later', sessionID: sessionId, role: 'assistant', finish: 'stop' }, parts: [{ type: 'text', text: 'It is 39.' }] };
        const { adapter, key } = await takeUp({ status: () => ({}), summarize, messages: () => [requestRecord, createStoredSummaryRecord({ finish: 'stop' }, 'The whole summary.'), answer] });
        const recap = await adapter.getReattachRecap(key, workDir, sessionId, { sessionId, opencodeMessageId: 'msg_request' });
        assert.deepEqual([recap.missedCount, recap.turns], [1, [{ role: 'assistant', text: 'It is 39.' }]]);
      });

      it('an ordinary answer under way at the restart: the model\'s reasoning is no part of it, the text that follows is', async () => {
        const record: JsonValue = { info: { id: answerMessageId, sessionID: sessionId, role: 'assistant' }, parts: [{ id: 'prt_reasoning', type: 'reasoning', text: '' }] };
        const { adapter } = await takeUp({ status: () => busyStatus, summarize, messages: () => [record] }, null);
        const feedDelta = (partID: string, delta: string): void => feedEvent(adapter, 'message.part.delta', { sessionID: sessionId, messageID: answerMessageId, partID, field: 'text', delta });
        feedDelta('prt_reasoning', 'I should look. ');
        feedDelta('prt_answer', 'It is ');
        await wait(pollMs);
        feedDelta('prt_answer', '39.');
        assert.equal(adapter['sessions'].values().next().value?.currentResponseText, 'It is 39.');
      });
    });

    it('a second compaction of the same conversation is refused while one runs', async () => {
      const { adapter, key, calls } = createSlowServerAdapter({
        status: () => busyStatus,
        summarize: async (compactingAdapter) => {
          await wait(slowModelMs);
          feedCompacted(compactingAdapter);
          return true;
        },
      });
      const first = adapter.compactContext(key);
      assert.match(getError(await adapter.compactContext(key)), /already running/);
      assert.equal((await getResultInTime(first)).ok, true, 'the running one is left alone');
      assert.equal(getSummarizePosts(calls).length, 1);
      assert.equal((await getResultInTime(adapter.compactContext(key))).ok, true, 'and the next one runs again');
    });
  });

  describe('the summary the bot\'s compaction writes is marked as the bot\'s', () => {
    const summaryMessageId = 'msg_bot_summary';
    const serverSummaryMessageId = 'msg_server_summary';
    const sseOutputBatchMs = 500;

    /** Feed an event through the same dispatcher the live `/global/event` reader uses. */
    function feedEvent(adapter: OpenCodeAdapter, type: string, properties: Record<string, unknown>): void {
      adapter['routeSseData'](JSON.stringify({ directory: workDir, project: 'proj', payload: { type, properties } }));
    }

    function feedSummaryAnnounced(adapter: OpenCodeAdapter, messageId: string): void {
      feedEvent(adapter, 'message.updated', { info: { id: messageId, sessionID: sessionId, role: 'assistant', summary: true } });
    }

    function feedSummaryText(adapter: OpenCodeAdapter, messageId: string, delta: string): void {
      feedEvent(adapter, 'message.part.delta', { sessionID: sessionId, messageID: messageId, partID: `prt_${messageId}`, field: 'text', delta });
    }

    it('its tails say so — those streamed while the call is open and the one that comes after it returned — and a later server compaction\'s do not', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const adapter = new OpenCodeAdapter();
        const metas: Array<OutboundHints | undefined> = [];
        adapter.on('output', (_key: SessionKey, _text: string, meta?: OutboundHints) => { metas.push(meta); });
        openCodeServer.answerApiWith((request) => {
          if (request.method === 'GET' && request.urlPath.startsWith('/config')) return { defaultModel: serverDefaultModel };
          if (request.method === 'POST' && request.urlPath.startsWith(`/session/${sessionId}/summarize`)) {
            // The server announces the summary message and streams its text while the call is open.
            feedSummaryAnnounced(adapter, summaryMessageId);
            feedSummaryText(adapter, summaryMessageId, 'Summary, part one. ');
            mock.timers.tick(sseOutputBatchMs + 1);
            feedEvent(adapter, 'session.compacted', { sessionID: sessionId });
          }
          return undefined;
        });
        adapter['connectSse'] = () => {};
        const key: SessionKey = makeTelegramKey(-100, 11);
        injectSession(adapter, key, sessionOverrideModel);

        const result = await adapter.compactContext(key);
        assert.equal(result.ok, true);

        // The rest of the summary reaches the bot AFTER the HTTP call returned (its own debounce): still the bot's.
        feedSummaryText(adapter, summaryMessageId, 'Part two.');
        mock.timers.tick(sseOutputBatchMs + 1);
        feedEvent(adapter, 'message.updated', { info: { id: summaryMessageId, sessionID: sessionId, role: 'assistant', summary: true, finish: 'stop' } });
        // Later the server compacts by itself: a new summary message, announced with no call of the bot's open.
        feedSummaryAnnounced(adapter, serverSummaryMessageId);
        feedSummaryText(adapter, serverSummaryMessageId, 'Overflow summary.');
        mock.timers.tick(sseOutputBatchMs + 1);

        assert.deepEqual(
          metas.map((meta) => [meta?.compactionSummaryMessageId, meta?.isBotIssuedCompaction === true]),
          [[summaryMessageId, true], [summaryMessageId, true], [serverSummaryMessageId, false]],
        );
      } finally {
        mock.timers.reset();
      }
    });
  });
});
