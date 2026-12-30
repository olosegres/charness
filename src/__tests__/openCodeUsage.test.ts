/**
 * `utils/openCodeUsage.ts` — the usage of OpenCode providers signed in through a subscription: the `auth.json` reader
 * (a record's kind only, never a token in a log), the tolerant parse of the ChatGPT usage response, the request (token,
 * account id off the record or the token), and the poller: an API key or an unknown record is stored as its kind alone,
 * an expired token is never sent and marks the snapshot stale, a failure keeps the last figures and is logged once per
 * reason, a provider `auth.json` does not list is left alone, the on-demand max-age gate.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  chatGptProviderId,
  chatGptUsageEndpoint,
  createOpenCodeUsagePoller,
  fetchChatGptUsage,
  getOpenCodeLoginKey,
  openCodeUsageReaders,
  parseChatGptUsageResponse,
  parseOpenCodeCredentials,
  readChatGptTokenProfile,
  readOpenCodeCredentials,
  type OpenCodeProviderCredential,
  type OpenCodeProviderUsageRecord,
  resolveOpenCodeRefusedUntil,
} from '../utils/openCodeUsage';
import type { ClaudeUsageBucket, ClaudeUsageFetchResult, UsageFetchLike } from '../utils/claudeUsage';

const nowMs = Date.parse('2026-10-17T10:00:00Z');
const resetAtSeconds = Date.parse('2026-10-17T13:00:00Z') / 1000;
const weeklyResetAtSeconds = Date.parse('2026-10-22T10:00:00Z') / 1000;
const secretToken = 'tok-secret-access-value';

const bothWindows = {
  plan_type: 'plus',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_after_seconds: 10_800, reset_at: resetAtSeconds },
    secondary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_after_seconds: 432_000, reset_at: weeklyResetAtSeconds },
  },
};

describe('parseOpenCodeCredentials', () => {
  it('reads the kind of every record: oauth = subscription, api = API key, anything else unknown; a malformed entry is skipped', () => {
    const parsed = parseOpenCodeCredentials({
      openai: { type: 'oauth', access: secretToken, refresh: 'r', expires: 1_800_000_000_000, accountId: 'acc-1' },
      openrouter: { type: 'api', key: 'sk-xxx' },
      custom: { type: 'wellknown', key: 'k', token: 't' },
      broken: 'not a record',
    });
    assert.deepEqual(parsed, {
      openai: { kind: 'subscription', accessToken: secretToken, expiresAtMs: 1_800_000_000_000, accountId: 'acc-1' },
      openrouter: { kind: 'apiKey', accessToken: null, expiresAtMs: null, accountId: null },
      custom: { kind: 'unknown', accessToken: null, expiresAtMs: null, accountId: null },
    });
  });

  it('a document that is not an object reads as nothing', () => {
    assert.equal(parseOpenCodeCredentials(null), null);
    assert.equal(parseOpenCodeCredentials([]), null);
    assert.equal(parseOpenCodeCredentials('x'), null);
  });
});

describe('readOpenCodeCredentials', () => {
  it('reads the file, and a missing or unreadable one is null (the poller then touches nothing)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-auth-'));
    try {
      const file = path.join(dir, 'auth.json');
      assert.equal(readOpenCodeCredentials(file), null, 'missing');
      fs.writeFileSync(file, '{ not json');
      assert.equal(readOpenCodeCredentials(file), null, 'unreadable');
      fs.writeFileSync(file, JSON.stringify({ openrouter: { type: 'api', key: 'k' } }));
      assert.deepEqual(readOpenCodeCredentials(file), { openrouter: { kind: 'apiKey', accessToken: null, expiresAtMs: null, accountId: null } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseChatGptUsageResponse', () => {
  it('both windows: the primary is the 5-hour session, the secondary the weekly one, with their reset instants', () => {
    assert.deepEqual(parseChatGptUsageResponse(bothWindows, nowMs), [
      { kind: 'session', percent: 12, resetsAt: '2026-10-17T13:00:00.000Z', scopeModel: null },
      { kind: 'weekly_all', percent: 40, resetsAt: '2026-10-22T10:00:00.000Z', scopeModel: null },
    ]);
  });

  it('a window\'s reset falls back to "after N seconds" from now, and to none', () => {
    const body = { rate_limit: { primary_window: { used_percent: 5, reset_after_seconds: 600 }, secondary_window: { used_percent: 6 } } };
    assert.deepEqual(parseChatGptUsageResponse(body, nowMs), [
      { kind: 'session', percent: 5, resetsAt: '2026-10-17T10:10:00.000Z', scopeModel: null },
      { kind: 'weekly_all', percent: 6, resetsAt: null, scopeModel: null },
    ]);
  });

  it('a weekly-only account (no primary window) yields the weekly bucket alone', () => {
    const body = { rate_limit: { primary_window: null, secondary_window: { used_percent: 70.4, limit_window_seconds: 604_800, reset_at: weeklyResetAtSeconds } } };
    assert.deepEqual(parseChatGptUsageResponse(body, nowMs).map((bucket) => [bucket.kind, bucket.percent]), [['weekly_all', 70]]);
  });

  it('a single window as long as a week is read as the weekly one, whatever place it comes in', () => {
    const body = { rate_limit: { primary_window: { used_percent: 33, limit_window_seconds: 604_800, reset_at: weeklyResetAtSeconds } } };
    assert.deepEqual(parseChatGptUsageResponse(body, nowMs).map((bucket) => [bucket.kind, bucket.percent]), [['weekly_all', 33]]);
  });

  it('a refused account (`limit_reached`, or not `allowed`) never reads as free: with no window at 100 % the fullest one counts as used up', () => {
    // A Team seat whose workspace ran out answers like this: its windows look empty while every request is refused.
    const readRefused = (sessionPercent: number, weeklyPercent: number, flags: object) => parseChatGptUsageResponse({
      rate_limit: {
        ...flags,
        primary_window: { ...bothWindows.rate_limit.primary_window, used_percent: sessionPercent },
        secondary_window: { ...bothWindows.rate_limit.secondary_window, used_percent: weeklyPercent },
      },
    }, nowMs).map((bucket) => bucket.percent);
    assert.deepEqual(readRefused(0, 0, { allowed: false, limit_reached: true }), [100, 0]);
    assert.deepEqual(readRefused(3, 98, { allowed: true, limit_reached: true }), [3, 100]);
    assert.deepEqual(readRefused(20, 10, { allowed: false }), [100, 10]);
    assert.deepEqual(readRefused(40, 100, { allowed: false, limit_reached: true }), [40, 100], 'the used-up window is known: the other keeps its figure');
  });

  it('a percent past the ends is clamped; an unknown shape yields no windows', () => {
    const clamped = parseChatGptUsageResponse({ rate_limit: { primary_window: { used_percent: 140 } } }, nowMs);
    assert.equal(clamped[0].percent, 100);
    assert.deepEqual(parseChatGptUsageResponse({ rate_limit: 'x' }, nowMs), []);
    assert.deepEqual(parseChatGptUsageResponse({ usage: { five_hour: 3 } }, nowMs), []);
    assert.deepEqual(parseChatGptUsageResponse(null, nowMs), []);
    assert.deepEqual(parseChatGptUsageResponse({ rate_limit: { primary_window: { used_percent: 'many' } } }, nowMs), []);
  });
});

describe('fetchChatGptUsage', () => {
  const credential: OpenCodeProviderCredential = { kind: 'subscription', accessToken: secretToken, expiresAtMs: nowMs + 3_600_000, accountId: 'acc-1' };

  function recordingFetch(answer: { status: number; body?: unknown }): { fetchImpl: UsageFetchLike; requests: Array<{ url: string; headers: Record<string, string> }> } {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl: UsageFetchLike = async (url, init) => {
      requests.push({ url, headers: init.headers });
      return { status: answer.status, json: async () => answer.body };
    };
    return { fetchImpl, requests };
  }

  it('asks the ChatGPT endpoint with the bearer token and the account id from the record', async () => {
    const { fetchImpl, requests } = recordingFetch({ status: 200, body: bothWindows });
    const result = await fetchChatGptUsage(credential, { fetchImpl, nowMs });
    assert.equal(result.ok, true);
    assert.deepEqual(requests.map((request) => request.url), [chatGptUsageEndpoint]);
    assert.equal(requests[0].headers.Authorization, `Bearer ${secretToken}`);
    assert.equal(requests[0].headers['ChatGPT-Account-Id'], 'acc-1');
  });

  it('a record without an account id takes it from the token\'s claim; a token without one sends none', async () => {
    const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-from-jwt' } })).toString('base64url');
    const withClaim = recordingFetch({ status: 200, body: bothWindows });
    await fetchChatGptUsage({ ...credential, accessToken: `h.${claims}.s`, accountId: null }, { fetchImpl: withClaim.fetchImpl, nowMs });
    assert.equal(withClaim.requests[0].headers['ChatGPT-Account-Id'], 'acc-from-jwt');
    const without = recordingFetch({ status: 200, body: bothWindows });
    await fetchChatGptUsage({ ...credential, accountId: null }, { fetchImpl: without.fetchImpl, nowMs });
    assert.equal('ChatGPT-Account-Id' in without.requests[0].headers, false);
  });

  it('a login refused with no reset named is used up until its 5-hour window resets, or for an hour — never until the reset of a week that has room (TGC-172)', () => {
    const nowMs = Date.parse('2026-11-10T12:00:00.000Z');
    const inHours = (hours: number): string => new Date(nowMs + hours * 3_600_000).toISOString();
    const getUntil = (session: [number, number] | null, week: [number, number] | null, resetAtMs?: number): string => {
      const buckets = ([['session', session], ['weekly_all', week]] as const).flatMap(([kind, window]) => (window === null ? [] : [{ kind, percent: window[0], resetsAt: inHours(window[1]), scopeModel: null }]));
      return resolveOpenCodeRefusedUntil({ resetAtMs, usage: { fetchedAt: inHours(-8), source: 'api', isStale: true, buckets }, nowMs, fallbackMs: 3_600_000 });
    };
    assert.equal(getUntil([100, -3], [30, 144]), inHours(1), 'old figures, their 5-hour window over: not for the six days of the week');
    assert.equal(getUntil([40, 2], [30, 144]), inHours(2), 'the 5-hour window still runs');
    assert.equal(getUntil([40, 2], [100, 144]), inHours(144), 'the week is known to be used up');
    assert.equal(getUntil([100, 2], [99, 144]), inHours(2));
    assert.equal(getUntil(null, [30, 144]), inHours(1), 'an account with a weekly window alone');
    assert.equal(getUntil([100, -3], [30, 144], nowMs + 7_200_000), inHours(2), 'the reset the refusal names comes first');
  });

  it('a refused token is an auth error, another status a failure, a changed shape a failure — none carries the token', async () => {
    for (const [answer, expected] of [
      [{ status: 401 }, { error: 'http 401', isAuthError: true }],
      [{ status: 500 }, { error: 'http 500', isAuthError: false }],
      [{ status: 200, body: { something: 'else' } }, { error: 'no limits in the response', isAuthError: false }],
    ] as const) {
      const { fetchImpl } = recordingFetch(answer);
      const result = await fetchChatGptUsage(credential, { fetchImpl, nowMs });
      assert.deepEqual(result, { ok: false, ...expected });
      assert.ok(!JSON.stringify(result).includes(secretToken));
    }
  });

  it('a header construction error cannot expose the offending value', async () => {
    const result = await fetchChatGptUsage(credential, {
      fetchImpl: async () => { throw new TypeError(`Headers.append: invalid header value "${secretToken}"`); },
    });
    assert.ok(!JSON.stringify(result).includes(secretToken));
    assert.equal(result.ok, false);
  });

  it('a fetch that throws is a failure, never an exception', async () => {
    const result = await fetchChatGptUsage(credential, { fetchImpl: async () => { throw new Error('socket hang up'); }, nowMs });
    assert.deepEqual(result, { ok: false, error: 'socket hang up', isAuthError: false });
  });

  it('the shipped reader of the provider hands the caller\'s signal to the request, so a cancelled poll really stops it', async () => {
    const caller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const fetchMock = mock.method(globalThis, 'fetch', (_url: unknown, init: { signal: AbortSignal }) => {
      seenSignal = init.signal;
      return new Promise<never>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    });
    try {
      const pending = openCodeUsageReaders[chatGptProviderId](credential, caller.signal);
      caller.abort();
      const outcome = await Promise.race([pending, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 500))]);
      assert.deepEqual(outcome, { ok: false, error: 'cancelled', isAuthError: false });
      assert.equal(seenSignal?.aborted, true);
    } finally {
      fetchMock.mock.restore();
    }
  });
});

describe('createOpenCodeUsagePoller', () => {
  const buckets: ClaudeUsageBucket[] = [{ kind: 'session', percent: 12, resetsAt: '2026-10-17T13:00:00.000Z', scopeModel: null }];

  function createHarness(options: {
    credentials: Record<string, OpenCodeProviderCredential> | null;
    records?: Record<string, OpenCodeProviderUsageRecord>;
    read?: (credential: OpenCodeProviderCredential, signal?: AbortSignal) => Promise<ClaudeUsageFetchResult>;
  }) {
    const records = new Map<string, OpenCodeProviderUsageRecord>(Object.entries(options.records ?? {}));
    const saves: Array<[string, OpenCodeProviderUsageRecord]> = [];
    const logs: string[] = [];
    const reads: OpenCodeProviderCredential[] = [];
    const poller = createOpenCodeUsagePoller({
      readCredentials: () => options.credentials,
      getRecord: (providerId) => records.get(providerId),
      saveRecord: (providerId, record) => { records.set(providerId, record); saves.push([providerId, record]); },
      readers: {
        openai: async (credential, signal) => {
          reads.push(credential);
          return options.read ? options.read(credential, signal) : { ok: true, buckets };
        },
      },
      now: () => nowMs,
      log: (line) => logs.push(line),
    });
    return { poller, records, saves, logs, reads };
  }

  const subscription = (overrides: Partial<OpenCodeProviderCredential> = {}): OpenCodeProviderCredential => ({
    kind: 'subscription', accessToken: secretToken, expiresAtMs: nowMs + 3_600_000, accountId: 'acc-1', ...overrides,
  });
  const apiKey: OpenCodeProviderCredential = { kind: 'apiKey', accessToken: null, expiresAtMs: null, accountId: null };

  it('polls a subscription that has a reader and stores a fresh snapshot with its kind', async () => {
    const h = createHarness({ credentials: { openai: subscription() } });
    await h.poller.refreshAll();
    assert.equal(h.reads.length, 1);
    const record = h.records.get('openai');
    assert.equal(record?.authKind, 'subscription');
    assert.deepEqual(record?.usage?.buckets, buckets);
    assert.equal(record?.usage?.isStale, undefined);
  });

  it('a worker refusal followed by a malformed V1 token never puts bearer material into logs or state', async () => {
    for (const separator of ['\n', '\0']) {
      let requests = 0;
      const fallback = subscription({ accessToken: `synthetic-prefix${separator}synthetic-tail` });
      const h = createHarness({
        credentials: { openai: subscription({ fallback }) },
        read: credential => fetchChatGptUsage(credential, {
          fetchImpl: async (_, { headers }) => {
            requests++;
            new Headers(headers);
            return { status: 401, json: async () => ({}) };
          },
        }),
      });
      await h.poller.refreshAll();
      assert.ok(!JSON.stringify([h.logs, h.saves]).includes('synthetic-'));
      assert.equal(requests, 1);
      assert.equal(h.records.get('openai')?.usage?.error, 'invalid access token');
    }
  });

  it('only auth refusals retry; an expired original or cancellation prevents the retry, a cancelled retry saves nothing', async () => {
    for (const scenario of ['transient', 'expired', 'cancelFirst', 'cancelRetry', 'bothRefused']) {
      const controller = new AbortController();
      const fallback = subscription({ accessToken: 'original', expiresAtMs: scenario === 'expired' ? nowMs : null });
      const h = createHarness({
        credentials: { openai: subscription({ fallback }) },
        read: async credential => {
          if (scenario === 'cancelFirst' || (scenario === 'cancelRetry' && credential === fallback)) controller.abort();
          return { ok: false, error: 'unavailable', isAuthError: scenario !== 'transient' };
        },
      });
      await h.poller.refreshAll({ signal: controller.signal });
      assert.equal(h.reads.length, scenario === 'cancelRetry' || scenario === 'bothRefused' ? 2 : 1, scenario);
      assert.equal(h.saves.length, controller.signal.aborted ? 0 : 1, scenario);
      if (!controller.signal.aborted) assert.equal(h.records.get('openai')?.usage?.isStale, true);
    }
  });

  it('an account refused with no window at all is marked used up, looked at again within the hour; figures that can be read end it (TGC-172)', async () => {
    let body: unknown = { rate_limit: { allowed: false, limit_reached: true, primary_window: null, secondary_window: null } };
    const h = createHarness({
      credentials: { openai: subscription() },
      read: (login) => fetchChatGptUsage(login, { fetchImpl: async () => ({ status: 200, json: async () => body }), nowMs }),
    });
    await h.poller.refreshAll();
    const refusal = { until: new Date(nowMs + 3_600_000).toISOString(), loginKey: getOpenCodeLoginKey(subscription()) };
    assert.deepEqual(h.records.get('openai')?.refusal, refusal);
    await h.poller.refreshAll();
    assert.equal(h.saves.length, 1, 'the same answer again: nothing to save');
    body = { ...bothWindows, rate_limit: { ...bothWindows.rate_limit, allowed: true, limit_reached: false } };
    await h.poller.refreshAll();
    assert.equal(h.records.get('openai')?.refusal, undefined);
  });

  it('such an answer keeps the reset a refusal named, and takes the place of what an agent only said', async () => {
    const loginKey = getOpenCodeLoginKey(subscription());
    const named = { until: new Date(nowMs + 3 * 3_600_000).toISOString(), loginKey };
    const poll = async (refusal: OpenCodeProviderUsageRecord['refusal']): Promise<OpenCodeProviderUsageRecord['refusal']> => {
      const h = createHarness({
        credentials: { openai: subscription() },
        records: { openai: { authKind: 'subscription', refusal } },
        read: (login) => fetchChatGptUsage(login, { fetchImpl: async () => ({ status: 200, json: async () => ({ rate_limit: { limit_reached: true } }) }), nowMs }),
      });
      await h.poller.refreshAll();
      return h.records.get('openai')?.refusal;
    };
    const inOneHour = { until: new Date(nowMs + 3_600_000).toISOString(), loginKey };
    assert.deepEqual(await poll(named), named);
    assert.deepEqual(await poll({ ...named, isReportedByAgent: true }), inOneHour);
    assert.deepEqual(await poll({ ...named, loginKey: 'another sign-in' }), inOneHour);
    assert.deepEqual(await poll({ ...named, until: new Date(nowMs - 1).toISOString() }), inOneHour);
  });

  it('a refusal noted while the figures are read outlives them: they may be from before it; the next reading ends it (TGC-172)', async () => {
    const refusal = { until: new Date(nowMs + 3 * 3_600_000).toISOString(), loginKey: 'k' };
    const old = { until: new Date(nowMs + 3_600_000).toISOString(), loginKey: 'k' };
    let isRefusedMeanwhile = true;
    const h = createHarness({
      credentials: { openai: subscription() },
      records: { openai: { authKind: 'subscription', refusal: old } },
      read: async () => {
        if (isRefusedMeanwhile) h.records.set('openai', { authKind: 'subscription', refusal });
        return { ok: true, buckets };
      },
    });
    await h.poller.refreshAll();
    assert.deepEqual(h.records.get('openai')?.refusal, refusal);
    assert.deepEqual(h.records.get('openai')?.usage?.buckets, buckets);
    isRefusedMeanwhile = false;
    await h.poller.refreshAll();
    assert.equal(h.records.get('openai')?.refusal, undefined);
  });

  it('an API key is stored as its kind alone and never polled', async () => {
    const h = createHarness({ credentials: { openrouter: apiKey } });
    await h.poller.refreshAll();
    assert.equal(h.reads.length, 0);
    assert.deepEqual(h.records.get('openrouter'), { authKind: 'apiKey' });
    await h.poller.refreshAll();
    assert.equal(h.saves.length, 1, 'an unchanged record is not rewritten');
  });

  it('a subscription of a provider with no reader is stored as a subscription with no usage', async () => {
    const h = createHarness({ credentials: { anthropic: subscription() } });
    await h.poller.refreshAll();
    assert.equal(h.reads.length, 0);
    assert.deepEqual(h.records.get('anthropic'), { authKind: 'subscription' });
  });

  it('an expired token is never sent: the last figures stay, marked stale, and the log says it once', async () => {
    const previous: OpenCodeProviderUsageRecord = { authKind: 'subscription', usage: { fetchedAt: '2026-10-17T09:00:00.000Z', source: 'api', buckets } };
    const h = createHarness({ credentials: { openai: subscription({ expiresAtMs: nowMs - 1 }) }, records: { openai: previous } });
    await h.poller.refreshAll();
    await h.poller.refreshAll();
    assert.equal(h.reads.length, 0);
    const usage = h.records.get('openai')?.usage;
    assert.equal(usage?.isStale, true);
    assert.equal(usage?.error, 'token expired');
    assert.deepEqual(usage?.buckets, buckets);
    assert.equal(h.logs.length, 1, 'the second poll finds the same reason and stays quiet');
    assert.equal(h.saves.length, 1);
  });

  it('a record without an access token is "not signed in" (stale), a failed poll keeps the figures stale with its reason', async () => {
    const noToken = createHarness({ credentials: { openai: subscription({ accessToken: null }) } });
    await noToken.poller.refreshAll();
    assert.equal(noToken.records.get('openai')?.usage?.error, 'not signed in');

    const previous: OpenCodeProviderUsageRecord = { authKind: 'subscription', usage: { fetchedAt: '2026-10-17T09:00:00.000Z', source: 'api', buckets } };
    const failing = createHarness({ credentials: { openai: subscription() }, records: { openai: previous }, read: async () => ({ ok: false, error: 'http 500', isAuthError: false }) });
    await failing.poller.refreshAll();
    assert.equal(failing.records.get('openai')?.usage?.error, 'http 500');
    assert.deepEqual(failing.records.get('openai')?.usage?.buckets, buckets);
    assert.deepEqual(failing.logs, ['[usage] OpenCode openai: usage unavailable (http 500)']);
  });

  it('the caller\'s signal reaches the reader, and a read that settles AFTER the caller cancelled saves nothing — not the figures, not a stale mark', async () => {
    const previous: OpenCodeProviderUsageRecord = { authKind: 'subscription', usage: { fetchedAt: '2026-10-17T09:00:00.000Z', source: 'api', buckets } };
    const caller = new AbortController();
    let release!: (result: ClaudeUsageFetchResult) => void;
    let seenSignal: AbortSignal | undefined;
    const h = createHarness({
      credentials: { openai: subscription() },
      records: { openai: previous },
      read: (_credential, signal) => { seenSignal = signal; return new Promise<ClaudeUsageFetchResult>((resolve) => { release = resolve; }); },
    });
    const poll = h.poller.refreshAll({ signal: caller.signal });
    assert.equal(seenSignal, caller.signal);
    caller.abort();
    release({ ok: true, buckets: [{ kind: 'session', percent: 99, resetsAt: null, scopeModel: null }] });
    await poll;
    assert.deepEqual(h.saves, [], 'a cancelled poll writes nothing');
    assert.deepEqual(h.records.get('openai'), previous);

    const failed = createHarness({ credentials: { openai: subscription() }, records: { openai: previous }, read: async () => { caller.abort(); return { ok: false, error: 'cancelled', isAuthError: false }; } });
    await failed.poller.refreshAll({ signal: caller.signal });
    assert.deepEqual(failed.saves, [], 'nor does the stale mark of a poll that was cancelled');
    assert.deepEqual(failed.logs, []);
  });

  it('markAllStale marks the figures of every subscription that has a reader stale with the reason, keeping them and their age; nothing else is touched or rewritten', () => {
    const previous: OpenCodeProviderUsageRecord = { authKind: 'subscription', usage: { fetchedAt: '2026-10-17T09:00:00.000Z', source: 'api', buckets } };
    const h = createHarness({
      credentials: { openai: subscription(), anthropic: subscription(), openrouter: apiKey },
      records: { openai: previous, anthropic: { authKind: 'subscription' }, openrouter: { authKind: 'apiKey' } },
    });
    h.poller.markAllStale('usage poll did not finish');
    assert.deepEqual(h.records.get('openai'), { authKind: 'subscription', usage: { ...previous.usage, isStale: true, error: 'usage poll did not finish' } });
    assert.deepEqual(h.records.get('anthropic'), { authKind: 'subscription' }, 'a provider with no reader has no figures to mark');
    assert.deepEqual(h.records.get('openrouter'), { authKind: 'apiKey' });
    assert.equal(h.saves.length, 1);
    h.poller.markAllStale('usage poll did not finish');
    assert.equal(h.saves.length, 1, 'already marked with that reason: not rewritten');
    assert.equal(createHarness({ credentials: null }).poller.markAllStale('x'), undefined, 'an unreadable auth.json touches nothing');
  });

  it('a reader that throws is logged and does not stop the other providers', async () => {
    const h = createHarness({ credentials: { openai: subscription(), openrouter: apiKey }, read: async () => { throw new Error('boom'); } });
    await h.poller.refreshAll();
    assert.match(h.logs[0], /OpenCode openai: usage poll threw: boom/);
    assert.deepEqual(h.records.get('openrouter'), { authKind: 'apiKey' });
  });

  it('the token never reaches a log line', async () => {
    const h = createHarness({ credentials: { openai: subscription({ expiresAtMs: nowMs - 1 }) }, read: async () => ({ ok: false, error: 'http 401', isAuthError: true }) });
    await h.poller.refreshAll();
    for (const line of h.logs) assert.ok(!line.includes(secretToken), line);
  });

  it('an unreadable or missing auth.json touches nothing, and a provider it does not list keeps its record', async () => {
    const kept: OpenCodeProviderUsageRecord = { authKind: 'subscription', usage: { fetchedAt: '2026-10-17T09:59:30.000Z', source: 'api', buckets } };
    const gone = createHarness({ credentials: null, records: { openai: kept } });
    await gone.poller.refreshAll();
    assert.deepEqual(gone.saves, []);
    const other = createHarness({ credentials: { openrouter: apiKey }, records: { openai: kept } });
    await other.poller.refreshAll();
    assert.deepEqual(other.records.get('openai'), kept, 'a provider enabled by an environment variable (or seeded) is not erased');
  });

  it('the on-demand max-age gate skips a fresh snapshot and re-polls a stale or older one', async () => {
    const fresh: OpenCodeProviderUsageRecord = { authKind: 'subscription', usage: { fetchedAt: new Date(nowMs - 30_000).toISOString(), source: 'api', buckets } };
    const h = createHarness({ credentials: { openai: subscription() }, records: { openai: fresh } });
    await h.poller.refreshAll({ maxAgeMs: 60_000 });
    assert.equal(h.reads.length, 0, 'younger than a minute');
    await h.poller.refreshAll({ maxAgeMs: 10_000 });
    assert.equal(h.reads.length, 1, 'older than the asked age');
    await h.poller.refreshAll();
    assert.equal(h.reads.length, 2, 'the timer poll has no age gate');
  });
});

function createFixtureJwt(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

describe('readChatGptTokenProfile', () => {
  it('reads the email and the plan off the token\'s claims, and nothing when the token says nothing or is not a JWT', () => {
    const token = createFixtureJwt({
      'https://api.openai.com/profile': { email: 'second@example.com' },
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acc-1' },
    });
    assert.deepEqual(readChatGptTokenProfile(token), { email: 'second@example.com', plan: 'plus' });
    assert.deepEqual(readChatGptTokenProfile(createFixtureJwt({ 'https://api.openai.com/auth': { chatgpt_plan_type: ' ' } })), {});
    assert.equal(readChatGptTokenProfile(secretToken), null);
    assert.equal(readChatGptTokenProfile('a.%%%.b'), null);
  });
});

describe('getOpenCodeLoginKey', () => {
  const subscription: OpenCodeProviderCredential = { kind: 'subscription', accessToken: secretToken, expiresAtMs: null, accountId: 'acc-1' };

  it('stays the same when the token is renewed for the same account, and differs for another account or another person of the workspace', () => {
    const first = createFixtureJwt({ 'https://api.openai.com/profile': { email: 'me@example.com' }, 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' }, iat: 1 });
    const renewed = createFixtureJwt({ 'https://api.openai.com/profile': { email: 'me@example.com' }, 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' }, iat: 2 });
    const colleague = createFixtureJwt({ 'https://api.openai.com/profile': { email: 'colleague@example.com' }, 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' } });
    const key = getOpenCodeLoginKey({ ...subscription, accessToken: first, accountId: null });
    assert.equal(getOpenCodeLoginKey({ ...subscription, accessToken: renewed, accountId: null }), key);
    assert.notEqual(getOpenCodeLoginKey({ ...subscription, accessToken: colleague, accountId: null }), key);
    assert.notEqual(getOpenCodeLoginKey({ ...subscription, accessToken: first, accountId: 'acc-2' }), key);
  });

  it('a token without an account id is told apart by its hash, a record without a token by its kind; never the token itself', () => {
    const withoutAccount = getOpenCodeLoginKey({ ...subscription, accountId: null });
    assert.match(withoutAccount, /^[0-9a-f]{64}$/);
    assert.notEqual(withoutAccount, getOpenCodeLoginKey({ ...subscription, accessToken: 'another-token', accountId: null }));
    assert.equal(getOpenCodeLoginKey({ kind: 'apiKey', accessToken: null, expiresAtMs: null, accountId: null }), 'apiKey');
    assert.doesNotMatch(getOpenCodeLoginKey(subscription), new RegExp(secretToken));
  });
});
