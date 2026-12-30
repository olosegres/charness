/**
 * @description The USAGE of OpenCode providers signed in through a SUBSCRIPTION — what `/limits` and `/accounts` print
 * beside an OpenCode provider the way they print a Claude account's windows. v1 knows one provider: `openai` signed in
 * with a ChatGPT subscription (an `oauth` record in OpenCode's `auth.json`), read off
 * `GET https://chatgpt.com/backend-api/wham/usage` — the endpoint the Codex CLI and ChatGPT's own settings page use. It
 * has no published schema; the field names below (`rate_limit.primary_window` / `secondary_window`, each with
 * `used_percent`, `limit_window_seconds`, `reset_after_seconds`, `reset_at`) come from third-party documentation of it
 * (the codex-lb proxy's API reference), so the parser is tolerant and an unknown shape yields no windows — the row just
 * has no usage. API-key providers and other subscriptions have no reader: they show their auth kind only.
 *
 * Like a Claude profile's usage (`claudeUsage.ts`): the stored token is used as is and NEVER refreshed here (OpenCode
 * renews it; a bot-side refresh would race it) — a token past its expiry is not sent and marks the snapshot stale; the
 * token is never logged. Snapshots reuse the Claude shape (`ClaudeUsageSnapshot`: the primary window is `session`, the
 * secondary `weekly_all`), so `formatClaudeProfileUsageLines` renders them unchanged. Pure except
 * {@link readOpenCodeCredentials} (one file read) and the injectable fetch.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import { getCaughtErrnoCode } from './errnoCode';
import { checkIsRecord } from './checkIsRecord';
import { usageLimitDefaultMs } from '../apiErrorRetry';
import {
  fetchUsageBuckets,
  markClaudeUsageSnapshotStale,
  mergeClaudeUsageSnapshot,
  type ClaudeUsageBucket,
  type ClaudeUsageBucketKind,
  type ClaudeUsageFetchResult,
  type ClaudeUsageSnapshot,
  type UsageFetchLike,
} from './claudeUsage';

export const chatGptUsageEndpoint = 'https://chatgpt.com/backend-api/wham/usage';

/** The OpenCode provider a ChatGPT subscription signs in to. */
export const chatGptProviderId = 'openai';

/** How a provider is signed in: through a subscription (`oauth`), an API key (`api`), or any other record. */
export type OpenCodeAuthKind = 'subscription' | 'apiKey' | 'unknown';

/**
 * What `state.json` keeps per OpenCode provider (`openCodeProviderUsage`): how it is signed in, and for a subscription
 * with a reader the last usage snapshot. Written by the poller only; a provider it does not list is never touched.
 */
export interface OpenCodeProviderUsageRecord {
  authKind: OpenCodeAuthKind;
  usage?: ClaudeUsageSnapshot;
  /** The provider refused the account for its usage limit; ended by the next figures that could be read, asked for after it. */
  refusal?: OpenCodeLoginRefusal;
  /** V1 answered after a worker refusal. Only that exact worker token is bypassed. */
  rejectedWorkerTokenHash?: string;
}

/** A usage limit a login was refused for: until when it counts as used up. */
export interface OpenCodeLoginRefusal {
  /** ISO instant. */
  until: string;
  /** {@link getOpenCodeLoginKey} of the sign-in that was refused: another one signed in since is not limited by it. */
  loginKey: string;
  /** An agent said so of its worker. The bot did not see the refusal itself, so it keeps agents off the account and moves no topic. */
  isReportedByAgent?: true;
}

/** @description A stored refusal read back from `state.json`; `undefined` when it is not one. */
export function readOpenCodeLoginRefusal(value: unknown): OpenCodeLoginRefusal | undefined {
  if (!checkIsRecord(value) || typeof value.until !== 'string' || typeof value.loginKey !== 'string') return undefined;
  return { until: value.until, loginKey: value.loginKey, ...(value.isReportedByAgent === true ? { isReportedByAgent: true } : {}) };
}

/** @description Until when `refusal` holds for the sign-in `loginKey`; `undefined`: none, over, or another sign-in's. */
export function getOpenCodeRefusedUntil(refusal: OpenCodeLoginRefusal | undefined, loginKey: string | null, nowMs: number): string | undefined {
  return refusal !== undefined && refusal.loginKey === loginKey && Date.parse(refusal.until) > nowMs ? refusal.until : undefined;
}

/** @description The latest reset ahead among the windows of `usage` that are used up; `undefined` when none is, or its reset is not known. */
export function getUsedUpWindowReset(usage: ClaudeUsageSnapshot | undefined, nowMs: number): string | undefined {
  const usedUp = listResetsAhead(usage, nowMs).filter((bucket) => bucket.percent >= usedUpPercent);
  return usedUp.at(-1)?.resetsAt;
}

/** The windows of `usage` whose reset is ahead, the soonest first. */
function listResetsAhead(usage: ClaudeUsageSnapshot | undefined, nowMs: number): (Pick<ClaudeUsageBucket, 'kind' | 'percent'> & { resetsAt: string })[] {
  return (usage?.buckets ?? [])
    .flatMap(({ kind, percent, resetsAt }) => (resetsAt !== null && Date.parse(resetsAt) > nowMs ? [{ kind, percent, resetsAt }] : []))
    .sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
}

/**
 * @description Until when a login refused at `nowMs` counts as used up: the reset the refusal named, else that of its used-up window,
 * else that of its 5-hour window, else `fallbackMs` from now. A weekly window with room says nothing of the refusal: with old figures its
 * reset would keep an account out for days that is free again within hours.
 */
export function resolveOpenCodeRefusedUntil(input: { resetAtMs: number | undefined; usage: ClaudeUsageSnapshot | undefined; nowMs: number; fallbackMs: number }): string {
  const { resetAtMs, usage, nowMs } = input;
  if (resetAtMs !== undefined && resetAtMs > nowMs) return new Date(resetAtMs).toISOString();
  const shortWindowReset = listResetsAhead(usage, nowMs).find((bucket) => bucket.kind === 'session')?.resetsAt;
  return getUsedUpWindowReset(usage, nowMs) ?? shortWindowReset ?? new Date(nowMs + input.fallbackMs).toISOString();
}

/** @description Whether the bot itself saw the sign-in `loginKey` refused, and that still holds: an agent's word does not count. */
export function checkIsRefusalSeen(record: OpenCodeProviderUsageRecord | undefined, loginKey: string, nowMs: number): boolean {
  return record?.refusal?.isReportedByAgent !== true && getOpenCodeRefusedUntil(record?.refusal, loginKey, nowMs) !== undefined;
}

/** @description `record` of a ChatGPT login with the refusal of its sign-in `loginKey` for the usage limit ({@link resolveOpenCodeRefusedUntil}). */
export function addOpenCodeRefusal(
  record: OpenCodeProviderUsageRecord | undefined,
  refusal: { loginKey: string; resetAtMs?: number; isReportedByAgent?: boolean },
  nowMs: number,
): OpenCodeProviderUsageRecord {
  const until = resolveOpenCodeRefusedUntil({ resetAtMs: refusal.resetAtMs, usage: record?.usage, nowMs, fallbackMs: usageLimitDefaultMs });
  return { ...record, authKind: 'subscription', refusal: { until, loginKey: refusal.loginKey, ...(refusal.isReportedByAgent === true ? { isReportedByAgent: true } : {}) } };
}

const usedUpPercent = 100;

/** A window up to this long counts as the short (5-hour) one, a longer window as the weekly one. */
const shortWindowMaxSeconds = 24 * 3600;

/**
 * One provider's record in `auth.json`: its kind, and for a subscription the access token, its expiry and the account
 * id. The token stays inside this object — nothing here logs or returns it other than to the reader that needs it.
 */
export interface OpenCodeProviderCredential {
  kind: OpenCodeAuthKind;
  accessToken: string | null;
  /** Epoch ms; `null` when the record carries none. */
  expiresAtMs: number | null;
  accountId: string | null;
  /** Set for a login read from an OpenCode 2 store (`null`: it names no email). Its token renews, so it never tells the login apart. */
  storedEmail?: string | null;
  /** Original subscription to try once if the worker token is refused. */
  fallback?: OpenCodeProviderCredential;
}

function readAuthKind(type: unknown): OpenCodeAuthKind {
  if (type === 'oauth') return 'subscription';
  if (type === 'api') return 'apiKey';
  return 'unknown';
}

/**
 * @description The providers of a parsed `auth.json` with their credential kind; a malformed entry is skipped, never
 * thrown on. `null` when the document is not an object.
 */
export function parseOpenCodeCredentials(authJson: unknown): Record<string, OpenCodeProviderCredential> | null {
  if (!checkIsRecord(authJson)) return null;
  const credentials: Record<string, OpenCodeProviderCredential> = {};
  for (const [providerId, entry] of Object.entries(authJson)) {
    if (!checkIsRecord(entry)) continue;
    credentials[providerId] = {
      kind: readAuthKind(entry.type),
      accessToken: typeof entry.access === 'string' && entry.access !== '' ? entry.access : null,
      expiresAtMs: typeof entry.expires === 'number' ? entry.expires : null,
      accountId: typeof entry.accountId === 'string' && entry.accountId !== '' ? entry.accountId : null,
    };
  }
  return credentials;
}

/** @description {@link parseOpenCodeCredentials} of the file at `authFilePath`; `null` when it is missing or unreadable. */
export function readOpenCodeCredentials(authFilePath: string): Record<string, OpenCodeProviderCredential> | null {
  return readOpenCodeCredentialsFile(authFilePath).credentials;
}

/**
 * @description {@link readOpenCodeCredentials} that also says whether the answer is the file's whole truth: `isComplete` is `true`
 * for a parsed file and for a missing one (no sign-in at all), `false` for a file that could not be read or parsed (a half-written
 * one included) — a caller that would drop something «not listed» must not act on such a read.
 */
export function readOpenCodeCredentialsFile(authFilePath: string): { credentials: Record<string, OpenCodeProviderCredential> | null; isComplete: boolean } {
  try {
    return { credentials: parseOpenCodeCredentials(JSON.parse(fs.readFileSync(authFilePath, 'utf8'))), isComplete: true };
  } catch (error) {
    return { credentials: null, isComplete: getCaughtErrnoCode(error) === 'ENOENT' };
  }
}

// ── the ChatGPT reader ──

/** The claims of a JWT (its middle part); `null` when the token is not one. Never logs the token. */
function readJwtClaims(token: string): Record<string, unknown> | null {
  const payload = token.split('.')[1];
  if (payload === undefined) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return checkIsRecord(claims) ? claims : null;
  } catch {
    return null;
  }
}

/** The ChatGPT auth claims of an access token (`https://api.openai.com/auth`): the account id and the plan. */
function readChatGptAuthClaims(accessToken: string): Record<string, unknown> | null {
  const auth = readJwtClaims(accessToken)?.['https://api.openai.com/auth'];
  return checkIsRecord(auth) ? auth : null;
}

/** The account id inside a ChatGPT access token (a JWT): the claim `chatgpt_account_id` under `https://api.openai.com/auth`. */
function readAccountIdFromJwt(accessToken: string): string | null {
  const accountId = readChatGptAuthClaims(accessToken)?.chatgpt_account_id;
  return typeof accountId === 'string' ? accountId : null;
}

/** Who a ChatGPT sign-in is: the account's email and its plan (`plus`, `pro`, …), each absent when the token does not say. */
export interface ChatGptTokenProfile {
  email?: string;
  plan?: string;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * @description The email (`https://api.openai.com/profile` → `email`) and the plan (`https://api.openai.com/auth` →
 * `chatgpt_plan_type`) a ChatGPT access token carries — read locally off its claims, no request; `null` when the token is
 * not a JWT. The way a Claude account shows its email and plan. Never logs the token.
 */
export function readChatGptTokenProfile(accessToken: string): ChatGptTokenProfile | null {
  const claims = readJwtClaims(accessToken);
  if (claims === null) return null;
  const profile = claims['https://api.openai.com/profile'];
  const email = checkIsRecord(profile) ? readNonEmptyString(profile.email) : undefined;
  const plan = readNonEmptyString(readChatGptAuthClaims(accessToken)?.chatgpt_plan_type);
  return { ...(email === undefined ? {} : { email }), ...(plan === undefined ? {} : { plan }) };
}

/**
 * @description A key that tells one sign-in of a provider from another and stays the same while OpenCode renews its token:
 * the account id (on the record, else off a ChatGPT token) with the token's email — two people of one ChatGPT workspace
 * share its account id —, else a hash of the token, else the credential's kind. An OpenCode 2 login goes by the email its
 * store keeps instead of the token. A hash only: the token and the ids never leave the credential.
 */
export function getOpenCodeLoginKey(credential: OpenCodeProviderCredential): string {
  const token = credential.accessToken;
  const accountId = credential.accountId ?? (token === null ? null : readAccountIdFromJwt(token));
  const email = (token === null ? null : readChatGptTokenProfile(token)?.email) ?? credential.storedEmail ?? null;
  const isStoreLogin = credential.storedEmail !== undefined;
  const namedBy = isStoreLogin ? email : token;
  if (accountId === null && namedBy === null) return credential.kind;
  return createHash('sha256').update(JSON.stringify(accountId === null ? [namedBy] : [accountId, email])).digest('hex');
}

/** Unlike a login key, this changes as soon as the worker renews its token. */
export function getWorkerTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** A window's reset as an ISO instant: its own `reset_at` (Unix seconds), else `reset_after_seconds` from now. */
function readResetsAt(window: Record<string, unknown>, nowMs: number): string | null {
  if (typeof window.reset_at === 'number') return new Date(window.reset_at * 1000).toISOString();
  if (typeof window.reset_after_seconds === 'number') return new Date(nowMs + window.reset_after_seconds * 1000).toISOString();
  return null;
}

/**
 * @description The windows of a ChatGPT usage response as Claude-shaped buckets. A window is the 5-hour `session` when
 * its length (`limit_window_seconds`) is a day or less, else the weekly one; a window that names no length is read by
 * its place (primary = 5-hour, secondary = weekly). An account with one window only (a weekly-only plan) yields that
 * bucket. A body of another shape yields none. When the body says the account is refused now (`limit_reached`, or not `allowed`)
 * and no window stands at 100 %, the fullest one counts as used up: a workspace out of credits is refused with empty windows.
 */
export function parseChatGptUsageResponse(body: unknown, nowMs: number): ClaudeUsageBucket[] {
  const rateLimit = checkIsRecord(body) ? body.rate_limit : null;
  if (!checkIsRecord(rateLimit)) return [];
  const buckets: ClaudeUsageBucket[] = [];
  for (const [field, placeKind] of [['primary_window', 'session'], ['secondary_window', 'weekly_all']] as const) {
    const window = rateLimit[field];
    if (!checkIsRecord(window) || typeof window.used_percent !== 'number') continue;
    const length = window.limit_window_seconds;
    const kind: ClaudeUsageBucketKind = typeof length === 'number' ? (length <= shortWindowMaxSeconds ? 'session' : 'weekly_all') : placeKind;
    if (buckets.some((bucket) => bucket.kind === kind)) continue;
    buckets.push({ kind, percent: clampPercent(window.used_percent), resetsAt: readResetsAt(window, nowMs), scopeModel: null });
  }
  const fullestPercent = Math.max(...buckets.map((bucket) => bucket.percent));
  const fullest = buckets.find((bucket) => bucket.percent === fullestPercent);
  if (checkIsChatGptLimitReached(body) && fullest !== undefined) fullest.percent = usedUpPercent;
  return buckets;
}

/** @description Whether a ChatGPT usage response says that the account is refused for its usage limit now; it may name no window then. */
export function checkIsChatGptLimitReached(body: unknown): boolean {
  const rateLimit = checkIsRecord(body) ? body.rate_limit : null;
  return checkIsRecord(rateLimit) && (rateLimit.limit_reached === true || rateLimit.allowed === false);
}

/** Reject malformed credentials before a header error can quote their contents. */
export function checkIsValidChatGptToken(token: unknown): token is string {
  return typeof token === 'string' && /^[!-~]+$/.test(token);
}

/**
 * @description One GET of the ChatGPT usage endpoint with the subscription's token and account id (the id off the record,
 * else off the token). Never throws; the token never appears in the result.
 */
export function fetchChatGptUsage(
  credential: OpenCodeProviderCredential,
  options: { fetchImpl?: UsageFetchLike; timeoutMs?: number; nowMs?: number; signal?: AbortSignal } = {},
): Promise<ClaudeUsageFetchResult> {
  const accessToken = credential.accessToken;
  if (!checkIsValidChatGptToken(accessToken)) return Promise.resolve({ ok: false, error: 'invalid access token', isAuthError: true });
  const accountId = credential.accountId ?? readAccountIdFromJwt(accessToken);
  const nowMs = options.nowMs ?? Date.now();
  return fetchUsageBuckets({
    url: chatGptUsageEndpoint,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...(accountId === null ? {} : { 'ChatGPT-Account-Id': accountId }),
    },
    parse: (body) => ({ buckets: parseChatGptUsageResponse(body, nowMs), isLimitReached: checkIsChatGptLimitReached(body) }),
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
}

/** A provider's subscription usage reader: one poll with the stored credential; `signal` cancels it. */
export type OpenCodeUsageReader = (credential: OpenCodeProviderCredential, signal?: AbortSignal) => Promise<ClaudeUsageFetchResult>;

/** The subscription usage readers by provider id; a provider not here shows only its auth kind. */
export const openCodeUsageReaders: Readonly<Record<string, OpenCodeUsageReader>> = {
  [chatGptProviderId]: (credential, signal) => fetchChatGptUsage(credential, { signal }),
};

// ── the poller ──

export interface OpenCodeUsagePollerDeps {
  /** `auth.json` as parsed; `null` when it is missing or unreadable (nothing is touched then). */
  readCredentials: () => Record<string, OpenCodeProviderCredential> | null;
  getRecord: (providerId: string) => OpenCodeProviderUsageRecord | undefined;
  saveRecord: (providerId: string, record: OpenCodeProviderUsageRecord, fallbackLoginKey?: string) => void;
  /** The reader of a provider's subscription usage; absent ⇒ none exists. Injectable so a test never reaches a network. */
  readers?: Readonly<Record<string, OpenCodeUsageReader>>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface OpenCodeUsagePoller {
  /**
   * Poll every provider `auth.json` lists; with `maxAgeMs`, only the subscriptions whose snapshot is older (or stale, or followed by a refusal). A poll
   * whose `signal` was aborted saves nothing: its caller has given up on it, and its late answer must not overwrite a newer one.
   */
  refreshAll: (options?: { maxAgeMs?: number; signal?: AbortSignal }) => Promise<void>;
  /** Mark the stored figures of every subscription that has a reader stale with `reason` (the caller gave up on a poll); the figures and their age stay. */
  markAllStale: (reason: string) => void;
}

/**
 * @description The poller of OpenCode providers' usage. For each provider in `auth.json`: an API key or an unknown record
 * is stored as its kind alone (no usage); a subscription with a reader is polled — an expired token is not sent and marks
 * the snapshot stale, a failed poll keeps the last figures marked stale, and an answer that says only that the account is refused for its
 * usage limit is noted as such a refusal. A provider `auth.json` does not list (one
 * enabled by an environment variable) is left as it is. A failure is logged once per change of its reason — a poll every
 * ten minutes must not fill the log — and never reported to error tracking (nothing for us to fix).
 */
export function createOpenCodeUsagePoller(deps: OpenCodeUsagePollerDeps): OpenCodeUsagePoller {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((line: string) => console.log(line));
  const readers = deps.readers ?? openCodeUsageReaders;

  function saveIfChanged(providerId: string, previous: OpenCodeProviderUsageRecord | undefined, next: OpenCodeProviderUsageRecord): void {
    if (JSON.stringify(previous) !== JSON.stringify(next)) deps.saveRecord(providerId, next);
  }

  function logFailureOnce(providerId: string, previous: OpenCodeProviderUsageRecord | undefined, reason: string): void {
    if (previous?.usage?.isStale && previous.usage.error === reason) return;
    log(`[usage] OpenCode ${providerId}: usage unavailable (${reason})`);
  }

  async function pollSubscription(
    providerId: string,
    credential: OpenCodeProviderCredential,
    previous: OpenCodeProviderUsageRecord | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const reader = readers[providerId];
    if (reader === undefined) {
      saveIfChanged(providerId, previous, { authKind: 'subscription' });
      return;
    }
    const markStale = (reason: string, isLimitReached = false): void => {
      logFailureOnce(providerId, previous, reason);
      // Read again: a refusal noted while the endpoint was asked must not be written over.
      const current = deps.getRecord(providerId);
      const next: OpenCodeProviderUsageRecord = { ...current, authKind: 'subscription', usage: markClaudeUsageSnapshotStale(current?.usage, reason, now()) };
      const loginKey = getOpenCodeLoginKey(credential);
      saveIfChanged(providerId, current, isLimitReached && !checkIsRefusalSeen(current, loginKey, now()) ? addOpenCodeRefusal(next, { loginKey }, now()) : next);
    };
    if (credential.accessToken === null) { markStale('not signed in'); return; }
    if (credential.expiresAtMs !== null && credential.expiresAtMs <= now()) { markStale('token expired'); return; }
    let result = await reader(credential, signal);
    if (signal?.aborted) return;
    const fallback = credential.fallback;
    let fallbackLoginKey: string | undefined;
    let rejectedWorkerTokenHash = fallback ? undefined : previous?.rejectedWorkerTokenHash;
    if (!result.ok && result.isAuthError && fallback?.accessToken && fallback.accessToken !== credential.accessToken
      && (fallback.expiresAtMs === null || fallback.expiresAtMs > now())) {
      result = await reader(fallback, signal);
      if (signal?.aborted) return;
      fallbackLoginKey = getOpenCodeLoginKey(fallback);
      rejectedWorkerTokenHash = getWorkerTokenHash(credential.accessToken);
    }
    if (!result.ok) { markStale(result.error, result.isLimitReached); return; }
    // A refusal noted since the poll began may be newer than these figures: the next poll, which it makes due at once, tells.
    const refusal = deps.getRecord(providerId)?.refusal;
    const isRefusedMeanwhile = refusal !== undefined && JSON.stringify(refusal) !== JSON.stringify(previous?.refusal);
    deps.saveRecord(providerId, {
      authKind: 'subscription', usage: mergeClaudeUsageSnapshot(previous?.usage, result.buckets, 'api', now()),
      ...(isRefusedMeanwhile ? { refusal } : {}),
      ...(rejectedWorkerTokenHash ? { rejectedWorkerTokenHash } : {}),
    }, fallbackLoginKey);
  }

  function checkNeedsPoll(previous: OpenCodeProviderUsageRecord | undefined, maxAgeMs: number | undefined): boolean {
    if (maxAgeMs === undefined || !previous?.usage || previous.usage.isStale || previous.refusal) return true;
    return now() - Date.parse(previous.usage.fetchedAt) >= maxAgeMs;
  }

  async function refreshAll(options: { maxAgeMs?: number; signal?: AbortSignal } = {}): Promise<void> {
    const credentials = deps.readCredentials();
    if (credentials === null) return;
    await Promise.all(Object.entries(credentials).map(async ([providerId, credential]) => {
      const previous = deps.getRecord(providerId);
      try {
        if (credential.kind !== 'subscription') {
          saveIfChanged(providerId, previous, { authKind: credential.kind });
        } else if (checkNeedsPoll(previous, options.maxAgeMs)) {
          await pollSubscription(providerId, credential, previous, options.signal);
        }
      } catch (e) {
        log(`[usage] OpenCode ${providerId}: usage poll threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    }));
  }

  function markAllStale(reason: string): void {
    const credentials = deps.readCredentials();
    if (credentials === null) return;
    for (const [providerId, credential] of Object.entries(credentials)) {
      if (credential.kind !== 'subscription' || readers[providerId] === undefined) continue;
      const previous = deps.getRecord(providerId);
      saveIfChanged(providerId, previous, { ...previous, authKind: 'subscription', usage: markClaudeUsageSnapshotStale(previous?.usage, reason, now()) });
    }
  }

  return { refreshAll, markAllStale };
}
