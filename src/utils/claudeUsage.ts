/**
 * @description Per-profile Claude USAGE — how much of each subscription window an account profile
 * (`utils/claudeProfiles.ts`) has used, and which profile a process should run on: only the accounts the operator's
 * `/limits` list holds (when it holds any Claude account); a NEW agent goes to an API-credit account of the list first, then
 * to the subscription whose weekly window resets soonest (spend first what burns soonest), a WARM session stays on the
 * account it worked on ({@link getClaudeLaunchPick}).
 *
 * Two sources feed one snapshot per profile (`ClaudeProfileRecord.usage`):
 *   - the OAuth usage endpoint (`GET https://api.anthropic.com/api/oauth/usage`, the profile's own access
 *     token off its `.credentials.json`), polled by the bot (`claudeUsageRefresher.ts`) and on demand — its
 *     `limits[]` carry the three windows: `session` (five hours), `weekly_all` (seven days, every model) and
 *     `weekly_scoped` (seven days, ONE model — Fable; `scope.model.display_name`), measured on 2026-10-12;
 *   - the `rate_limit_event` frames of a json-stream session, one per API request, whose `unifiedWindows`
 *     carry the same windows under their CLI names (`five_hour`, `seven_day`, `seven_day_overage_included`
 *     — the last one IS the Fable window: same utilization and reset instant as the endpoint's scoped limit).
 *
 * Token refresh is the CLI's job: a token past its `expiresAt` is never used (nor refreshed here) — the
 * snapshot is marked stale and the next CLI run renews it (every poll re-reads the token file, so the poll after that run
 * recovers by itself). An account no CLI runs on keeps that stale snapshot for as long as it sits idle, so every reader reads
 * the used percent of a bucket AGAINST THE CLOCK ({@link getClaudeUsagePercentAsOf}): a window whose reset has passed is over,
 * whatever was read. What the account has used since — through a login on another machine or another host user — is invisible
 * here (nothing can be polled without a live token), and a screen shows no reset for the next period: nothing says when it ends.
 * The token itself is never logged or returned.
 *
 * Pure except {@link readClaudeOAuthToken} (one file read) and {@link fetchClaudeUsage} (one GET through an
 * injectable `fetch`), so the rest is unit-tested without the network.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ClaudeProfileRecord } from '../state';
import { getClaudeAccountKind, resolveHomeClaudeDir, type ClaudeAccountKind, type ClaudeProfileBilling } from './claudeProfiles';
import type { ClaudeAccountSettings } from './claudeAccountSettings';
import type { ClaudeApiSpend } from './claudeApiSpend';
import type { ClaudeAuthRefusal } from './claudeAuthRefusal';
import type { ClaudeApiCreditAnchor, ClaudeApiCreditSpend } from './claudeApiCredit';
import { checkIsRecord } from './checkIsRecord';
import { idleCompactMs } from './compactOnIdle';
import type { WorkerRoleReport } from './workerRoles';
import type { OpenCodeWorkerAccount } from './openCodeProfiles';

export const claudeUsageEndpoint = 'https://api.anthropic.com/api/oauth/usage';

/** The OAuth beta header the CLI sends with its subscription token. */
const claudeOAuthBetaHeader = 'oauth-2025-04-20';

export const claudeUsageFetchTimeoutMs = 15_000;

/** What a poll cancelled by its caller (not timed out) answers. */
const cancelledReason = 'cancelled';

/** The one usage window kind set, named by what it bounds rather than by the API's spelling. */
export type ClaudeUsageBucketKind = 'session' | 'weekly_all' | 'weekly_scoped';

export const claudeUsageBucketKinds: readonly ClaudeUsageBucketKind[] = ['session', 'weekly_all', 'weekly_scoped'];

export interface ClaudeUsageBucket {
  kind: ClaudeUsageBucketKind;
  /** 0..100, the endpoint's `percent` (the CLI's `utilization` × 100), rounded. */
  percent: number;
  /** ISO instant the window resets; `null` when the source carried none. */
  resetsAt: string | null;
  /** The model a `weekly_scoped` bucket is for (`"Fable"`); `null` for the shared windows. */
  scopeModel: string | null;
}

/** The cached usage of one profile — what `ClaudeProfileRecord.usage` holds. */
export interface ClaudeUsageSnapshot {
  /** ISO instant of the last write (either source). */
  fetchedAt: string;
  source: 'api' | 'stream';
  buckets: ClaudeUsageBucket[];
  /**
   * The profile's token had expired when the poll ran (the CLI renews it at its next run) or the fetch
   * failed: the buckets are the LAST known ones, not fresh.
   */
  isStale?: boolean;
  /** Why the last poll did not refresh (short, never the token). */
  error?: string;
}

// ── the token ──

export interface ClaudeOAuthToken {
  accessToken: string;
  /** Epoch ms; `null` when the file carries none. */
  expiresAtMs: number | null;
}

/**
 * @description The subscription access token of a profile, off `<configDir>/.credentials.json`
 * (`~/.claude/.credentials.json` for the default profile). `null` when the file or the OAuth entry is absent —
 * a logged-out directory. The caller never logs the result.
 */
export function readClaudeOAuthToken(configDir: string | null, homeClaudeDir: string = resolveHomeClaudeDir()): ClaudeOAuthToken | null {
  const file = path.join(configDir ?? homeClaudeDir, '.credentials.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const oauth = checkIsRecord(parsed) && checkIsRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : null;
  if (!oauth || typeof oauth.accessToken !== 'string' || oauth.accessToken === '') return null;
  return { accessToken: oauth.accessToken, expiresAtMs: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null };
}

/** Whether the token is past its expiry at `nowMs` (a token without expiry counts as live). */
export function checkIsClaudeTokenExpired(token: ClaudeOAuthToken, nowMs: number): boolean {
  return token.expiresAtMs !== null && token.expiresAtMs <= nowMs;
}

// ── the endpoint ──

export type ClaudeUsageFetchResult =
  | { ok: true; buckets: ClaudeUsageBucket[] }
  /** `isLimitReached`: the answer has no figures, only that the account is refused for its usage limit. */
  | { ok: false; error: string; isAuthError: boolean; isLimitReached?: true };

/** What the body of a usage endpoint says: its windows, and whether the account is refused for its usage limit now. */
export interface UsageReading {
  buckets: ClaudeUsageBucket[];
  isLimitReached?: boolean;
}

export type UsageFetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

/** What one GET of a usage endpoint needs: where, with which headers, and how its body becomes buckets. */
export interface UsageEndpointRequest {
  url: string;
  headers: Record<string, string>;
  parse: (body: unknown) => UsageReading;
  fetchImpl?: UsageFetchLike;
  timeoutMs?: number;
  /** The caller's own cancel: aborting it ends the request at once, answered as `cancelled`. */
  signal?: AbortSignal;
}

/**
 * @description One GET of a usage endpoint, the shared mechanics of every subscription usage reader (Claude's own, the
 * ChatGPT one of `openCodeUsage.ts`): a 401/403 is an auth error (the token is no longer accepted — the CLI's next run
 * renews it), anything else non-200 a plain failure, an empty parse a failure too. Never throws; the headers (the token)
 * never appear in the result.
 */
export async function fetchUsageBuckets(request: UsageEndpointRequest): Promise<ClaudeUsageFetchResult> {
  const fetchImpl: UsageFetchLike = request.fetchImpl ?? (globalThis.fetch as unknown as UsageFetchLike);
  if (request.signal?.aborted) return { ok: false, error: cancelledReason, isAuthError: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? claudeUsageFetchTimeoutMs);
  const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
  try {
    const response = await fetchImpl(request.url, { headers: request.headers, signal });
    if (response.status === 401 || response.status === 403) return { ok: false, error: `http ${response.status}`, isAuthError: true };
    if (response.status !== 200) return { ok: false, error: `http ${response.status}`, isAuthError: false };
    const { buckets, isLimitReached } = request.parse(await response.json());
    if (buckets.length === 0) return { ok: false, error: 'no limits in the response', isAuthError: false, ...(isLimitReached === true ? { isLimitReached } : {}) };
    return { ok: true, buckets };
  } catch (e) {
    if (request.signal?.aborted) return { ok: false, error: cancelledReason, isAuthError: false };
    // Fetch's TypeErrors can quote the entire offending header, including a bearer token.
    if (e instanceof TypeError) return { ok: false, error: 'usage request failed', isAuthError: false };
    const reason = e instanceof Error ? (e.name === 'AbortError' ? 'timeout' : e.message) : String(e);
    return { ok: false, error: reason.slice(0, 120), isAuthError: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @description One GET of the Claude usage endpoint with the profile's token (see {@link fetchUsageBuckets}).
 */
export async function fetchClaudeUsage(
  token: string,
  options: { fetchImpl?: UsageFetchLike; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ClaudeUsageFetchResult> {
  return fetchUsageBuckets({
    url: claudeUsageEndpoint,
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': claudeOAuthBetaHeader, Accept: 'application/json' },
    parse: (body) => ({ buckets: parseClaudeUsageResponse(body) }),
    ...options,
  });
}

/**
 * @description The buckets of a usage response. Reads `limits[]` (`kind` session / weekly_all /
 * weekly_scoped, `percent`, `resets_at`, `scope.model.display_name`); a response without it (an older
 * shape) falls back to the top-level `five_hour` / `seven_day` objects (`utilization` already 0..100).
 * Unknown kinds are dropped, so a window the API adds later never breaks a reader.
 */
export function parseClaudeUsageResponse(body: unknown): ClaudeUsageBucket[] {
  if (!checkIsRecord(body)) return [];
  if (Array.isArray(body.limits)) {
    const buckets: ClaudeUsageBucket[] = [];
    for (const limit of body.limits) {
      if (!checkIsRecord(limit)) continue;
      const kind = readBucketKind(limit.kind);
      if (!kind || typeof limit.percent !== 'number') continue;
      const scope = checkIsRecord(limit.scope) && checkIsRecord(limit.scope.model) ? limit.scope.model : null;
      buckets.push({
        kind,
        percent: clampPercent(limit.percent),
        resetsAt: readIso(limit.resets_at),
        scopeModel: scope && typeof scope.display_name === 'string' ? scope.display_name : null,
      });
    }
    if (buckets.length > 0) return buckets;
  }
  const buckets: ClaudeUsageBucket[] = [];
  for (const [field, kind] of [['five_hour', 'session'], ['seven_day', 'weekly_all']] as const) {
    const window = body[field];
    if (!checkIsRecord(window) || typeof window.utilization !== 'number') continue;
    buckets.push({ kind, percent: clampPercent(window.utilization), resetsAt: readIso(window.resets_at), scopeModel: null });
  }
  return buckets;
}

function readBucketKind(value: unknown): ClaudeUsageBucketKind | null {
  return value === 'session' || value === 'weekly_all' || value === 'weekly_scoped' ? value : null;
}

/**
 * @description A usage snapshot as `state.json` keeps it, read field by field for a reader that has no `StateStore` (the
 * `charness claude-profiles` CLI); `undefined` for anything that is not one. A bucket that is not one is dropped.
 */
export function readStoredClaudeUsageSnapshot(value: unknown): ClaudeUsageSnapshot | undefined {
  if (!checkIsRecord(value) || typeof value.fetchedAt !== 'string' || (value.source !== 'api' && value.source !== 'stream') || !Array.isArray(value.buckets)) return undefined;
  const buckets = value.buckets.flatMap((bucket): ClaudeUsageBucket[] => {
    const kind = checkIsRecord(bucket) ? readBucketKind(bucket.kind) : null;
    if (!checkIsRecord(bucket) || kind === null || typeof bucket.percent !== 'number') return [];
    return [{ kind, percent: bucket.percent, resetsAt: typeof bucket.resetsAt === 'string' ? bucket.resetsAt : null, scopeModel: typeof bucket.scopeModel === 'string' ? bucket.scopeModel : null }];
  });
  return {
    fetchedAt: value.fetchedAt,
    source: value.source,
    buckets,
    ...(value.isStale === true ? { isStale: true } : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
  };
}

// ── the stream frames ──

/** One `unifiedWindows` entry of a `rate_limit_event` frame, as `claudeStreamJson.ts` lifts it. */
export interface ClaudeRateLimitWindow {
  /** `five_hour` / `seven_day` / `seven_day_overage_included` (the CLI's names). */
  name: string;
  /** 0..1 */
  utilization: number;
  /** Epoch ms; `null` when absent. */
  resetsAtMs: number | null;
}

/** The CLI's window names → bucket kinds; `seven_day_overage_included` is the Fable window (see the module doc). */
const rateLimitWindowKinds: Record<string, { kind: ClaudeUsageBucketKind; scopeModel: string | null }> = {
  five_hour: { kind: 'session', scopeModel: null },
  seven_day: { kind: 'weekly_all', scopeModel: null },
  seven_day_overage_included: { kind: 'weekly_scoped', scopeModel: 'Fable' },
};

/** The buckets a frame's windows carry (unknown window names are dropped). */
export function buildBucketsFromRateLimitWindows(windows: readonly ClaudeRateLimitWindow[]): ClaudeUsageBucket[] {
  const buckets: ClaudeUsageBucket[] = [];
  for (const window of windows) {
    const mapping = rateLimitWindowKinds[window.name];
    if (!mapping) continue;
    buckets.push({
      kind: mapping.kind,
      percent: clampPercent(window.utilization * 100),
      resetsAt: window.resetsAtMs === null ? null : new Date(window.resetsAtMs).toISOString(),
      scopeModel: mapping.scopeModel,
    });
  }
  return buckets;
}

// ── the snapshot ──

/**
 * @description Fold fresh buckets into a profile's snapshot. The endpoint answers with EVERY window, so an
 * `api` read replaces the set; a frame carries only the windows the request touched, so a `stream` read
 * upserts those and keeps the rest. Either way the snapshot is fresh (not stale) afterwards.
 */
export function mergeClaudeUsageSnapshot(
  previous: ClaudeUsageSnapshot | undefined,
  incoming: readonly ClaudeUsageBucket[],
  source: ClaudeUsageSnapshot['source'],
  nowMs: number,
): ClaudeUsageSnapshot {
  let buckets: ClaudeUsageBucket[];
  if (source === 'api' || !previous) {
    buckets = [...incoming];
  } else {
    buckets = previous.buckets.filter((bucket) => !incoming.some((fresh) => fresh.kind === bucket.kind));
    buckets.push(...incoming);
  }
  buckets.sort((a, b) => claudeUsageBucketKinds.indexOf(a.kind) - claudeUsageBucketKinds.indexOf(b.kind));
  return { fetchedAt: new Date(nowMs).toISOString(), source, buckets };
}

/** The snapshot kept as it was, marked stale with the reason (a failed or impossible poll). */
export function markClaudeUsageSnapshotStale(previous: ClaudeUsageSnapshot | undefined, error: string, nowMs: number): ClaudeUsageSnapshot {
  return { fetchedAt: previous?.fetchedAt ?? new Date(nowMs).toISOString(), source: previous?.source ?? 'api', buckets: previous?.buckets ?? [], isStale: true, error };
}

/** Whether `next` says anything `previous` did not — a stream frame per API request must not rewrite state.json each time. */
export function checkClaudeUsageBucketsChanged(previous: ClaudeUsageSnapshot | undefined, next: readonly ClaudeUsageBucket[]): boolean {
  if (!previous || previous.isStale) return true;
  return next.some((bucket) => {
    const old = previous.buckets.find((candidate) => candidate.kind === bucket.kind);
    return !old || old.percent !== bucket.percent || old.resetsAt !== bucket.resetsAt;
  });
}

export function getClaudeUsageBucket(snapshot: ClaudeUsageSnapshot | undefined, kind: ClaudeUsageBucketKind): ClaudeUsageBucket | null {
  return snapshot?.buckets.find((bucket) => bucket.kind === kind) ?? null;
}

// ── which profile for a model ──

/** Whether a model name (`fable`, `claude-fable-5-1`, …) also drains Fable's own weekly window. */
export function checkIsScopedWeeklyModel(model: string | null): boolean {
  return model !== null && /fable/i.test(model);
}

/**
 * The windows that bound a launch of `model`. The session window and the weekly «all models» window are shared by EVERY model,
 * Fable included; Fable additionally drains its own weekly window (`weekly_scoped`). So an exhausted shared window stops Fable
 * too, while an exhausted Fable window stops Fable alone.
 */
export function getRelevantClaudeUsageKinds(model: string | null): ClaudeUsageBucketKind[] {
  return checkIsScopedWeeklyModel(model) ? ['session', 'weekly_all', 'weekly_scoped'] : ['session', 'weekly_all'];
}

/**
 * @description Whether every window a launch of `model` drains is KNOWN and below 100 % at `nowMs` — the model is clear of an
 * exhausted window: a Fable-only weekly limit does not stop `sonnet`, while an exhausted session or shared weekly window stops
 * every model, Fable included. Unknown figures (no snapshot, a window the snapshot lacks) are `false`: a limit nobody can tell
 * the scope of is taken to cover the model. A stale snapshot still counts — its last figures are the best there are — read
 * against the clock ({@link getClaudeUsagePercentAsOf}): a window whose reset has passed counts as empty.
 */
export function checkHasHeadroomForClaudeModel(usage: ClaudeUsageSnapshot | undefined, model: string | null, nowMs: number): boolean {
  return getRelevantClaudeUsageKinds(model).every((kind) => {
    const bucket = getClaudeUsageBucket(usage, kind);
    return bucket !== null && getClaudeUsagePercentAsOf(bucket, nowMs) < 100;
  });
}

/**
 * @description Whether the usage reading SHOWS a window `model` drains at 100 % NOW (`nowMs`) — the proof an
 * unconfirmed usage-limit wording lacks. Unknown figures prove nothing (`false`), unlike
 * {@link checkHasHeadroomForClaudeModel}, which takes an unknown window as covering the model; neither does an
 * out-of-date reading — a snapshot marked stale, a 100 % window whose reset has passed since it was read, or (with
 * `readNotBeforeMs`) one read BEFORE that instant: the boot recovery of a parked error passes the error's own time, since a
 * reading older than the error says nothing about it, and the boot's usage poll — which would mark an unreadable one stale —
 * may not have run yet.
 */
export function checkIsClaudeUsageExhausted(
  usage: ClaudeUsageSnapshot | undefined,
  model: string | null,
  nowMs: number,
  options: { readNotBeforeMs?: number } = {},
): boolean {
  if (!usage || usage.isStale === true) return false;
  if (options.readNotBeforeMs !== undefined) {
    const fetchedAtMs = Date.parse(usage.fetchedAt);
    if (!Number.isFinite(fetchedAtMs) || fetchedAtMs < options.readNotBeforeMs) return false;
  }
  return getRelevantClaudeUsageKinds(model).some((kind) => {
    const bucket = getClaudeUsageBucket(usage, kind);
    return bucket !== null && getClaudeUsagePercentAsOf(bucket, nowMs) >= 100;
  });
}

/**
 * @description Whether every window a launch of `model` drains that the snapshot carries has passed its reset instant by
 * `nowMs` — the clock proves the windows that were read are OVER, whether or not the snapshot could be re-read (an account no
 * CLI runs on keeps an expired token and a stale snapshot for good). It does NOT say what was used since: a login of the same
 * account elsewhere (another machine, another host user) leaves no trace here. `false` for no figures, and for any window
 * that is still running or names no reset.
 */
export function checkHaveClaudeUsageWindowsReset(usage: ClaudeUsageSnapshot | undefined, model: string | null, nowMs: number): boolean {
  const buckets = getRelevantClaudeUsageBuckets(usage, model);
  return buckets.length > 0 && buckets.every((bucket) => checkIsClaudeBucketResetPassed(bucket, nowMs));
}

/**
 * @description Whether a pick of `pickedModel`, on the account a usage limit stopped while it ran `limitedModel`, is clear of that
 * limit. The window that stopped the limited model is one of the windows IT drains, so a picked model that drains all of them
 * (the same model, a model on the same windows, or Fable after any other model — Fable drains the shared windows too) is covered
 * by the limit however far the figures lag behind it. Only a model draining FEWER windows — a non-Fable model after Fable, which
 * may have stopped on its own weekly window alone — is judged by {@link checkHasHeadroomForClaudeModel} at `nowMs`. An unknown
 * `limitedModel` leaves it to the figures.
 */
export function checkIsClaudeModelClearOfLimit(usage: ClaudeUsageSnapshot | undefined, limitedModel: string | null, pickedModel: string, nowMs: number): boolean {
  if (limitedModel !== null) {
    const pickedKinds = getRelevantClaudeUsageKinds(pickedModel);
    if (getRelevantClaudeUsageKinds(limitedModel).every((kind) => pickedKinds.includes(kind))) return false;
  }
  return checkHasHeadroomForClaudeModel(usage, pickedModel, nowMs);
}

/** What the ranking needs to know about one profile (the bot reads it off state, the CLI off state.json). */
export interface ClaudeProfileUsageView {
  name: string;
  /** What the account is called (`utils/claudeProfileLabels.ts`): its display name, `default`'s «Main», else the id. Absent = the id. */
  label?: string;
  configDir: string | null;
  loggedIn: boolean | undefined;
  email: string | null;
  subscriptionType: string | null;
  usage: ClaudeUsageSnapshot | undefined;
  limitedUntil: string | null;
  /** The CLI refused the account on a turn (`utils/claudeAuthRefusal.ts`); `loggedIn` is `false` while it stands. Absent = none. */
  authRefusal?: ClaudeAuthRefusal;
  /** Its sign-in is one the asking agent's workers would not get (`getClaudeViewsForAsker`); `loggedIn` is `false` then. */
  isSignInOutOfReach?: true;
  /** How the account pays; `null` when never recorded (a subscription account added before billing was). */
  billing: ClaudeProfileBilling | null;
  /** Until when agents are not pointed at it (a worker's stop report not proven by the API, `claudeApiAgentStop.ts`); absent = no hold. Read by the agent pick ONLY — topics read `limitedUntil`. */
  agentHoldUntil?: string | null;
  /** When its prepaid API credits were found used up; `null` while they are not (or the operator acted since). */
  creditExhaustedAt: string | null;
  /** What an account billed to API credits spent through the bot; absent before its first counted turn. */
  apiSpend?: ClaudeApiSpend;
  /** The figure the operator read on the Console's Billing page (`utils/claudeApiCredit.ts`); absent = none given. */
  creditAnchor?: ClaudeApiCreditAnchor;
  /** What the account spent through the bot since its credit period began (that figure, or the last renewal); absent before its first counted turn after it. */
  creditSpend?: ClaudeApiCreditSpend;
  /** When the bot detected that the account's used-up credit was back; absent = never. */
  creditRenewedAt?: string;
  /** The refusal the operator acted on (picked the account again): not excluded any more, the renewal still awaited; absent = none. */
  creditUnconfirmedSince?: string;
}

/** One profile in the report the MCP tool and the CLI hand to an agent. */
export interface ClaudeProfileReportEntry {
  /** The account's fixed id: what an agent records and passes back (`currentProfile`). */
  name: string;
  /** What the operator calls the account (its display name in `/accounts`; `default` shows «Main» until renamed, others their id) — the word to use with the user. */
  label: string;
  /** The `CLAUDE_CONFIG_DIR` to launch under; `null` for the default profile (set nothing). */
  configDir: string | null;
  email: string | null;
  kind: ClaudeAccountKind;
  subscriptionType: string | null;
  /**
   * `api`: billed per request to a Claude Console organization's API credits — no windows, so no headroom figure. It is
   * recommended to a NEW agent only when the operator's `/limits` list holds it as an enabled rung (then FIRST, while its
   * credit lasts); with no such rung only a warm session already on it stays. `null`: a subscription not recorded as such.
   */
  billing: ClaudeProfileBilling | null;
  /** `null` when never probed; `false` also while the CLI's refusal of it stands (`authRefusal`). */
  loggedIn: boolean | null;
  /** The CLI refused the account on a turn and it was not signed in again since (`utils/claudeAuthRefusal.ts`); `null` = no refusal. */
  authRefusal: ClaudeAuthRefusal | null;
  /** It signs in only through the machine's environment, which the asking agent's workers do not get; `loggedIn` is `false` then. */
  isSignInOutOfReach?: true;
  /** The windows as read, their used percent against the clock ({@link getClaudeUsagePercentAsOf}): one whose reset has passed since it was read is 0 % — its `resetsAt` stays the instant that passed, no next reset is estimated. */
  buckets: ClaudeUsageBucket[];
  usageFetchedAt: string | null;
  /** The figures were not re-read at the last poll (an expired token, a failed fetch); `buckets` are the last known ones (a passed window shows 0 %). */
  isUsageStale: boolean;
  limitedUntil: string | null;
  /** When its prepaid API credits were found used up (`null`: not marked). */
  creditExhaustedAt: string | null;
  // The five fields below are what the bot can tell of an account billed to API credits (`utils/claudeApiCredit.ts`); `null` /
  // `false` for any other account and when nothing is known. All of it is the bot's own estimate: spend by another key or
  // machine is invisible to it.
  /** What the account spent through the bot in its current credit period (the operator's last figure, the last renewal, else since its first counted turn). */
  spentUsd: number | null;
  /** The operator's figure (or, after a renewal, the last grant they gave) minus the spend; `null` when no figure was ever given. */
  remainingEstimateUsd: number | null;
  /** The last day (`YYYY-MM-DD`, UTC) the operator said the credit is usable; `null` when none was given or after a renewal (unknown: the Console's Billing page shows it). */
  expiresOn: string | null;
  /** A refusal for a used-up balance came after the period began and nothing has answered since: the bot cannot be sure. */
  probablyUsedUp: boolean;
  /** When the bot detected the credit was back (the current period starts there); `null` = never or superseded by a newer figure. */
  renewedAt: string | null;
  /** Signed in, not limited, its API credits not used up, not at 100 % on a window the model drains — by the figures AS OF NOW (a window whose reset has passed counts as empty) — and not kept off agents by the `/limits` list (`chainExclusion`). */
  isEligible: boolean;
  /** Why the operator's `/limits` list keeps agents off this account ({@link ClaudeChainExclusion}); `null` = no objection (it has an enabled rung there, or the list names no Claude account at all). */
  chainExclusion: ClaudeChainExclusion | null;
  /** `100 − max(relevant percent)` as of now; `null` when the usage is unknown. Informational: the pick ranks by reset, not by headroom. */
  headroomPercent: number | null;
  /** The profile {@link getClaudeLaunchPick} chose (the figures read as of now). */
  isRecommended: boolean;
  /** The places in use on the account now (running turns, worker processes, reservations: `accountLoad/`); absent while no per-account cap is set. */
  placesInUse?: number;
}

export interface ClaudeProfilesReport {
  model: string | null;
  /** The windows the pick looked at for `model`. */
  relevantBuckets: ClaudeUsageBucketKind[];
  /** The profile a process of `model` should run on (see {@link getClaudeLaunchPick}); `null` when none is usable. */
  recommended: string | null;
  /** Why `recommended` is what it is. */
  pickReason: ClaudeLaunchPickReason;
  /** With nothing usable: the account and instant that frees up first, so a resume can be scheduled for it. */
  nextAvailable: ClaudeNextAvailable | null;
  /**
   * The accounts a launch of `model` may go to, best first — what `recommended` is the head of for a new agent (a resumed session's
   * own account is left out of it, see {@link getClaudeLaunchOrder}). An API-billed account is in it only when a launch would
   * really use it: the `/limits` list holds it, it is signed in, not limited, not held off agents, its credit not used up.
   */
  launchOrder: string[];
  /**
   * What to do with the worker whose session is being resumed (only when the caller passed `currentProfile`): resume it where it
   * ran, or hand its work to a NEW worker on another account ({@link getClaudeResumeAdvice}). `null`: nothing is usable, so there is
   * nothing to advise — `nextAvailable` says when to try again.
   */
  resume?: ClaudeResumeAdvice | null;
  /** Only for a query by worker role: the role's default CLI, model and effort, and whether it can run here (`utils/workerRoles.ts`). */
  worker?: WorkerRoleReport;
  /** MCP only: standalone OpenCode logins; not part of the Claude launch pick or resume advice. */
  openCodeAccounts?: OpenCodeWorkerAccount[];
  /** MCP only: what a worker launched off this answer carries besides its account (`CHARNESS_CONVERSATION_ID`, `accountLoad/conversationMark.ts`); absent when the bot cannot tell the asker. */
  workerEnvironment?: Record<string, string>;
  /**
   * The `--settings` a worker on the recommended account is started with, or this machine's own Claude settings would sign it in, or send
   * that sign-in elsewhere (`utils/claudeAccountSettings.ts`); absent when none is recommended, and for the default account unless the
   * asking agent runs on another one.
   */
  claudeAccountSettings?: ClaudeAccountSettings;
  /** The variables that worker is started without: a metered key that must not pay for it, the asking agent's own `CLAUDE_CONFIG_DIR` for the default account; absent when there is none. */
  claudeUnsetEnv?: readonly string[];
  /** An OpenCode ask by `model` (`<provider>/<model>`): no Claude account is picked for it; its account comes from `openCodeAccounts`. */
  openCodeModel?: string;
  /** The bot runs OpenCode 2, on whose accounts no detached worker can be started yet. */
  isWithoutOpenCodeWorkers?: true;
  /** The per-account cap the pick ranked with (`accountLoad.maxPerAccount`); absent while none is set. Each entry's `placesInUse` is its count. */
  maxPerAccount?: number;
  /** The asker's own detached workers now, with the per-conversation cap (`accountLoad.maxWorkersPerConversation`); absent while none is set or the asker is unknown. */
  workersInUse?: number;
  maxWorkersPerConversation?: number;
  profiles: ClaudeProfileReportEntry[];
}

// ── the launch pick ──

/** A new agent never starts on an account whose five-hour window is already this full: it would hit the limit within minutes. */
export const claudeLaunchSessionCeilingPercent = 90;

/** Two weekly resets closer than this count as the same moment (the endpoint's instants carry sub-second jitter); the five-hour percent then decides. */
export const claudeLaunchResetTieMs = 60_000;

export const claudeWeeklyWindowMs = 7 * 24 * 3_600_000;
export const claudeSessionWindowMs = 5 * 3_600_000;

/**
 * `warm`: the session stays on its account; `movedFromLimited`: it was stopped by a limit and goes elsewhere;
 * `movedFromUnavailable`: its account can no longer run (signed out, marked limited, out of credits, a window full, or
 * taken out of the `/limits` list) and it goes elsewhere; `movedFromFull`: its account has no free place (every place in use,
 * `accountLoad/`) and it goes elsewhere; `soonestWeeklyReset`: a new agent on the subscription whose weekly
 * window resets soonest; `apiCreditFirst`: a new agent on an account billed to API credits the `/limits` list holds (it goes
 * before every subscription while its credit lasts); `accountsBusy`: an account could take it, but every one that could has
 * every place in use (no `nextAvailable`: places free in minutes, not at a reset); `workersBusy`: the asking conversation runs as
 * many workers as it may (`accountLoad.maxWorkersPerConversation`) — nothing is picked, of either CLI; `none`: nothing is usable.
 */
export type ClaudeLaunchPickReason = 'warm' | 'movedFromLimited' | 'movedFromUnavailable' | 'movedFromFull' | 'soonestWeeklyReset' | 'apiCreditFirst' | 'accountsBusy' | 'workersBusy' | 'none';

/**
 * @name ClaudeLaunchPlaces
 * @description The places in use per account (`accountLoad/occupancy.ts`) and the cap, for a pick that ranks with them; `ownProfile` is
 * the tie-break among accounts with as many places in use (a resume's own account, a conversation's own). Absent: today's order exactly.
 */
export interface ClaudeLaunchPlaces {
  inUse: ReadonlyMap<string, number>;
  maxPerAccount: number;
  ownProfile?: string | null;
}

/**
 * The plan's ONE «warm wait»: how long something warm waits for a free place on its own account (its cache is there) before it is ranked
 * like a cold one — a WARM worker resume, counted from its last run's end (the agent asks again, then it is handed over to a NEW worker),
 * and a WARM bot wake of a sleeping conversation, counted from the moment it joined the wake queue (`accountLoad/wakeAdmission.ts`).
 */
export const claudeWarmPlaceWaitMs = 10 * 60_000;

/** The account that frees up first and the ISO instant it does. */
export interface ClaudeNextAvailable {
  profile: string;
  at: string;
}

export interface ClaudeLaunchPick {
  pick: string | null;
  reason: ClaudeLaunchPickReason;
  nextAvailable: ClaudeNextAvailable | null;
}

/** What the pick needs besides the profiles, the model and the clock. */
export interface ClaudeLaunchPickOptions {
  /** The account a WARM session last ran on; absent for a new agent (an unknown name counts as absent). */
  currentProfile?: string | null;
  /** The session broke off on a usage limit of `currentProfile`: it is left out of this answer whatever the figures say. */
  isStoppedByLimit?: boolean;
  /** What the operator's `/limits` list says about the accounts agents may use; absent / `null` = the list names no Claude account (every signed-in subscription account is open). */
  chainScope?: ClaudeLaunchChainScope | null;
  /** API accounts whose credit has run out by the operator's own expiry day: not sent a NEW agent first (the credit module is out of this file's reach, the caller works it out). */
  expiredApiNames?: ReadonlySet<string>;
  /** The places per account to rank with (S3); absent / `null` = today's order exactly. */
  places?: ClaudeLaunchPlaces | null;
}

/**
 * What a report needs besides the pick's own options: when the resumed worker's last run ended (`null` / absent = unknown, so cold), and
 * the asker's workers with their cap (`accountLoad.maxWorkersPerConversation`; absent / `max` 0 = no cap): at the cap the report picks
 * nothing (`workersBusy`).
 */
export interface ClaudeProfilesReportOptions extends ClaudeLaunchPickOptions {
  lastRunEndedAtMs?: number | null;
  workers?: { inUse: number; max: number } | null;
}

/** @description Whether an account with `inUse` places in use has no free place under the per-account cap `maxPerAccount` (absent / 0 = no cap). */
export function checkIsPlaceCountFull(inUse: number, maxPerAccount: number | null | undefined): boolean {
  return maxPerAccount !== null && maxPerAccount !== undefined && maxPerAccount > 0 && inUse >= maxPerAccount;
}

/** @description Whether `name` has no free place under `places` (a cap is set and every place is in use). */
export function checkIsClaudeAccountFull(places: ClaudeLaunchPlaces | null | undefined, name: string): boolean {
  return places !== null && places !== undefined && checkIsPlaceCountFull(places.inUse.get(name) ?? 0, places.maxPerAccount);
}

/**
 * @description `order` as places rank it — THE one rank by places: a worker's pick ({@link getClaudeLaunchOrder}) and the accounts a bot
 * wake or a person's start may go to (`accountLoad/wakeAdmission.ts` `getWakeCandidateAccounts`) both use it. The accounts with no free
 * place dropped, then the fewest places in use first, the own account first among equals, then `order`'s own (the soonest weekly reset,
 * then five-hour room). No cap: `order` as it is.
 */
export function rankClaudeAccountsByPlaces<T extends { name: string }>(order: readonly T[], places: ClaudeLaunchPlaces | null | undefined): T[] {
  if (places === null || places === undefined || places.maxPerAccount <= 0) return [...order];
  const inUse = (name: string): number => places.inUse.get(name) ?? 0;
  const own = places.ownProfile ?? null;
  return order
    .map((profile, index) => ({ profile, index }))
    .filter(({ profile }) => !checkIsClaudeAccountFull(places, profile.name))
    .sort((a, b) => inUse(a.profile.name) - inUse(b.profile.name) || Number(b.profile.name === own) - Number(a.profile.name === own) || a.index - b.index)
    .map(({ profile }) => profile);
}

/**
 * What the operator's `/limits` auto-switch list (the fallback chain) says about the Claude accounts an AGENT may be pointed
 * at: once the list names any Claude account, only the accounts with an ENABLED rung are recommended — to a new agent and
 * to a resumed one alike. `fallbackChain.ts` builds it (`getClaudeLaunchChainScope`); `null` stands for a list with no Claude rung.
 */
export interface ClaudeLaunchChainScope {
  /** Accounts with at least one enabled Claude rung, in the list's order (several API accounts go first-listed-first). */
  enabledNames: ReadonlySet<string>;
  /** Accounts the list names only with switched-off rungs (🚫). */
  disabledNames: ReadonlySet<string>;
}

/** Why the `/limits` list keeps agents off an account: `switchedOff` = every rung of it is switched off, `notListed` = the list names the account nowhere. */
export type ClaudeChainExclusion = 'switchedOff' | 'notListed';

/** Every exclusion, in the order an answer names them. */
export const claudeChainExclusions: readonly ClaudeChainExclusion[] = ['notListed', 'switchedOff'];

/** The words of an exclusion for the first line of an answer and the command line. */
export const claudeChainExclusionWords: Readonly<Record<ClaudeChainExclusion, string>> = {
  notListed: 'not in the /limits list',
  switchedOff: 'switched off in the /limits list',
};

/** Why `scope` keeps agents off the account `name`; `null` when it does not (no Claude account listed, or an enabled rung of it). */
export function getClaudeChainExclusion(name: string, scope: ClaudeLaunchChainScope | null | undefined): ClaudeChainExclusion | null {
  if (!scope || scope.enabledNames.has(name)) return null;
  return scope.disabledNames.has(name) ? 'switchedOff' : 'notListed';
}

/**
 * The account itself can run: signed in, not marked limited, its API credits not used up, and none of the windows
 * the model drains (`relevantBuckets`, read by the caller) at 100 %. The one hard-eligibility rule of the report's
 * `isEligible` and of the launch pick, both on the figures as of now.
 */
function checkIsClaudeProfileEligible(profile: ClaudeProfileUsageView, relevantBuckets: readonly ClaudeUsageBucket[], nowMs: number): boolean {
  const isLimited = profile.limitedUntil !== null && Date.parse(profile.limitedUntil) > nowMs;
  return profile.loggedIn !== false && !isLimited && profile.creditExhaustedAt === null && relevantBuckets.every((bucket) => bucket.percent < 100);
}

/** The reset instant in epoch ms; `NaN` when the bucket names none. */
function getBucketResetMs(bucket: ClaudeUsageBucket): number {
  return bucket.resetsAt === null ? Number.NaN : Date.parse(bucket.resetsAt);
}

function getRelevantClaudeUsageBuckets(usage: ClaudeUsageSnapshot | undefined, model: string | null): ClaudeUsageBucket[] {
  return getRelevantClaudeUsageKinds(model)
    .map((kind) => getClaudeUsageBucket(usage, kind))
    .filter((bucket): bucket is ClaudeUsageBucket => bucket !== null);
}

/** Whether the bucket names a reset instant that is no later than `nowMs`. */
function checkIsClaudeBucketResetPassed(bucket: ClaudeUsageBucket, nowMs: number): boolean {
  const resetMs = getBucketResetMs(bucket);
  return Number.isFinite(resetMs) && resetMs <= nowMs;
}

/**
 * @description The used percent of a bucket against the clock — THE one rule every screen and every pick reads a figure by:
 * a window whose reset instant has passed since the figure was read is over, so 0 %; a window with a reset ahead, with none or
 * with an unreadable one keeps the figure as read. It says the OLD window ended, nothing about use since (another login of the
 * account, on another machine or host user, is invisible here).
 */
export function getClaudeUsagePercentAsOf(bucket: ClaudeUsageBucket, nowMs: number): number {
  return checkIsClaudeBucketResetPassed(bucket, nowMs) ? 0 : bucket.percent;
}

/**
 * @description A bucket as the RANKING of accounts reads it at `nowMs` ({@link sortClaudeProfilesByLaunchRank}, the soonest-reset
 * pick, `nextAvailable`): a window that has reset is empty ({@link getClaudeUsagePercentAsOf}) and its reset moves one window
 * length per elapsed period ahead. That instant is an ESTIMATE made only so such an account has a place in an order — nothing
 * shows that the next window started then (a five-hour window starts at the account's first use), so no screen, report or
 * message may show it as a reset; they keep the instant that passed.
 */
export function getClaudeUsageBucketAsOf(bucket: ClaudeUsageBucket, nowMs: number): ClaudeUsageBucket {
  if (!checkIsClaudeBucketResetPassed(bucket, nowMs)) return bucket;
  const resetMs = getBucketResetMs(bucket);
  const windowMs = bucket.kind === 'session' ? claudeSessionWindowMs : claudeWeeklyWindowMs;
  const rolledMs = resetMs + (Math.floor((nowMs - resetMs) / windowMs) + 1) * windowMs;
  return { ...bucket, percent: getClaudeUsagePercentAsOf(bucket, nowMs), resetsAt: new Date(rolledMs).toISOString() };
}

function getRelevantClaudeBucketsAsOf(profile: ClaudeProfileUsageView, model: string | null, nowMs: number): ClaudeUsageBucket[] {
  return getRelevantClaudeUsageBuckets(profile.usage, model).map((bucket) => getClaudeUsageBucketAsOf(bucket, nowMs));
}

/**
 * @description Whether a NEW agent of `model` may start on the profile now: a subscription account that is eligible by the
 * figures as of `nowMs` and whose five-hour window is below {@link claudeLaunchSessionCeilingPercent}. Switching it off
 * in the `/limits` list is the caller's filter.
 */
export function checkIsClaudeProfileLaunchable(profile: ClaudeProfileUsageView, model: string | null, nowMs: number): boolean {
  if (profile.billing === 'api') return false;
  const buckets = getRelevantClaudeBucketsAsOf(profile, model, nowMs);
  return checkIsClaudeProfileEligible(profile, buckets, nowMs) && !checkIsClaudeSessionPastLaunchCeiling(buckets, nowMs);
}

interface ClaudeLaunchRankKey<T extends ClaudeProfileUsageView> {
  profile: T;
  index: number;
  /** The soonest reset among the weekly windows the model drains (the shared one; for Fable the earlier of it and Fable's own); `null` when none is known. */
  weeklyResetMs: number | null;
  /** `null` when the five-hour window is unknown. */
  sessionPercent: number | null;
  hasUsage: boolean;
}

/** 0: a known weekly reset; 1: a snapshot without one; 2: no snapshot at all. */
function getRankTier(key: ClaudeLaunchRankKey<ClaudeProfileUsageView>): number {
  if (key.weeklyResetMs !== null) return 0;
  return key.hasUsage ? 1 : 2;
}

function compareRankKeysBySession(a: ClaudeLaunchRankKey<ClaudeProfileUsageView>, b: ClaudeLaunchRankKey<ClaudeProfileUsageView>): number {
  const aSession = a.sessionPercent ?? Number.POSITIVE_INFINITY;
  const bSession = b.sessionPercent ?? Number.POSITIVE_INFINITY;
  if (aSession !== bSession) return aSession < bSession ? -1 : 1;
  return a.index - b.index;
}

/**
 * @description The profiles in the order a launch of `model` prefers them: the soonest weekly reset first (the figures as of
 * `nowMs`: a passed reset rolled forward), an unknown reset after every known one, no snapshot last. Resets within
 * {@link claudeLaunchResetTieMs} of the group's first count as one moment, ordered by the lower five-hour percent, then by
 * input order. Pure ordering: the caller filters who may be picked at all. Shared by the report's pick and the bot's
 * own topic switch (`claudeLimitSwitch.ts`) — ONE ranking.
 */
export function sortClaudeProfilesByLaunchRank<T extends ClaudeProfileUsageView>(profiles: readonly T[], model: string | null, nowMs: number): T[] {
  const keys = profiles.map((profile, index): ClaudeLaunchRankKey<T> => {
    const buckets = getRelevantClaudeBucketsAsOf(profile, model, nowMs);
    const resets = buckets
      .filter((bucket) => bucket.kind !== 'session')
      .map(getBucketResetMs)
      .filter((resetMs) => Number.isFinite(resetMs));
    return {
      profile,
      index,
      weeklyResetMs: resets.length === 0 ? null : Math.min(...resets),
      sessionPercent: buckets.find((bucket) => bucket.kind === 'session')?.percent ?? null,
      hasUsage: (profile.usage?.buckets.length ?? 0) > 0,
    };
  });
  keys.sort((a, b) => getRankTier(a) - getRankTier(b) || (a.weeklyResetMs ?? 0) - (b.weeklyResetMs ?? 0) || a.index - b.index);
  // A tie group is anchored at its first member, so the rule is a partition, not a comparator that could contradict itself.
  const ordered: T[] = [];
  let group: ClaudeLaunchRankKey<T>[] = [];
  const flushGroup = (): void => {
    ordered.push(...group.sort(compareRankKeysBySession).map((key) => key.profile));
    group = [];
  };
  for (const key of keys) {
    const anchor = group[0];
    const isTied = anchor !== undefined
      && getRankTier(anchor) === getRankTier(key)
      && (key.weeklyResetMs === null || anchor.weeklyResetMs === null || key.weeklyResetMs - anchor.weeklyResetMs <= claudeLaunchResetTieMs);
    if (anchor !== undefined && !isTied) flushGroup();
    group.push(key);
  }
  flushGroup();
  return ordered;
}

/**
 * The instant the profile becomes usable for a new agent once every blocker clears: its limited mark, a weekly window the
 * model drains at 100 %, a five-hour window at the launch ceiling (each at its reset, figures as of now). `nowMs` when
 * nothing blocks it; `null` when a blocker names no reset (nobody can tell when it frees up).
 */
function getClaudeProfileFreeAtMs(profile: ClaudeProfileUsageView, model: string | null, nowMs: number): number | null {
  let freeAtMs = nowMs;
  const limitedUntilMs = profile.limitedUntil === null ? Number.NaN : Date.parse(profile.limitedUntil);
  if (Number.isFinite(limitedUntilMs) && limitedUntilMs > nowMs) freeAtMs = limitedUntilMs;
  for (const bucket of getRelevantClaudeBucketsAsOf(profile, model, nowMs)) {
    const ceilingPercent = bucket.kind === 'session' ? claudeLaunchSessionCeilingPercent : 100;
    if (bucket.percent < ceilingPercent) continue;
    const resetMs = getBucketResetMs(bucket);
    if (!Number.isFinite(resetMs)) return null;
    freeAtMs = Math.max(freeAtMs, resetMs);
  }
  return freeAtMs;
}

/** When the profile's five-hour window resets (as of `nowMs`); `null` when the snapshot has none or names no reset. */
function getSessionResetMs(profile: ClaudeProfileUsageView, nowMs: number): number | null {
  const session = getClaudeUsageBucket(profile.usage, 'session');
  const resetMs = session === null ? Number.NaN : getBucketResetMs(getClaudeUsageBucketAsOf(session, nowMs));
  return Number.isFinite(resetMs) ? resetMs : null;
}

/**
 * The instant the API-billed account `profile` the list holds becomes usable for a new agent: the later of its limited mark and
 * its agents-only hold (`agentHoldUntil`). `nowMs` when nothing blocks it; `null` for an account that never comes back at a
 * known time — not held by the list, past its expiry day, or with no hold or mark ahead to name.
 */
function getClaudeApiProfileFreeAtMs(
  profile: ClaudeProfileUsageView,
  chainScope: ClaudeLaunchChainScope | null,
  expiredApiNames: ReadonlySet<string>,
  nowMs: number,
): number | null {
  if (chainScope === null || !chainScope.enabledNames.has(profile.name) || expiredApiNames.has(profile.name)) return null;
  const aheadMs = [profile.limitedUntil, profile.agentHoldUntil]
    .map((instant) => (instant ? Date.parse(instant) : Number.NaN))
    .filter((instantMs) => Number.isFinite(instantMs) && instantMs > nowMs);
  return aheadMs.length === 0 ? nowMs : Math.max(...aheadMs);
}

/**
 * The account that frees up first, when nothing is usable now; `null` when no account names a time. The account a limit just
 * stopped (`stoppedName`) may show no blocker at all — its figures lag the limit — and is then taken to free up when its
 * five-hour window resets, so a single account is never left without a time to come back. An API-billed account the list holds
 * is named only at the end of a hold or limited mark it carries.
 */
function getClaudeNextAvailable(input: {
  profiles: readonly ClaudeProfileUsageView[];
  model: string | null;
  nowMs: number;
  chainScope: ClaudeLaunchChainScope | null;
  expiredApiNames: ReadonlySet<string>;
  stoppedName: string | null;
}): ClaudeNextAvailable | null {
  const { model, nowMs, chainScope, expiredApiNames, stoppedName } = input;
  let next: { profile: string; atMs: number } | null = null;
  for (const profile of input.profiles) {
    // These never come back at a known time: kept off agents by the /limits list, signed out, out of credits.
    if (getClaudeChainExclusion(profile.name, chainScope) !== null || profile.loggedIn === false || profile.creditExhaustedAt !== null) continue;
    let freeAtMs = profile.billing === 'api' ? getClaudeApiProfileFreeAtMs(profile, chainScope, expiredApiNames, nowMs) : getClaudeProfileFreeAtMs(profile, model, nowMs);
    // The limit stopped this account, yet its figures show no blocker, so nothing says WHICH limit it was (a weekly window
    // the usage endpoint has not caught up with, or the five-hour one). The five-hour reset is a guess — the earliest it
    // could be free. A wrong guess just hits the limit again on the resume and asks again: at most about one try per five hours.
    if (profile.name === stoppedName && freeAtMs !== null && freeAtMs <= nowMs) freeAtMs = getSessionResetMs(profile, nowMs);
    if (freeAtMs === null || freeAtMs <= nowMs) continue;
    if (next === null || freeAtMs < next.atMs) next = { profile: profile.name, atMs: freeAtMs };
  }
  return next === null ? null : { profile: next.profile, at: new Date(next.atMs).toISOString() };
}

/** Whether `profile` is held off agents at `nowMs` (`agentHoldUntil` ahead). Never read by the topics' fallback. */
function checkIsClaudeProfileHeldFromAgents(profile: ClaudeProfileUsageView, nowMs: number): boolean {
  const heldUntilMs = profile.agentHoldUntil ? Date.parse(profile.agentHoldUntil) : Number.NaN;
  return Number.isFinite(heldUntilMs) && heldUntilMs > nowMs;
}

/**
 * Whether a NEW agent may start on the account billed to API credits `profile` now: the operator's `/limits` list holds it as an
 * enabled rung (without such a list an API account is never picked: it would look inexhaustible and spend money unasked), it is
 * signed in, not marked limited, not held off agents (`agentHoldUntil`), its credits not marked used up and not past the expiry
 * day the operator gave. No window to read: the balance is its only limit.
 */
function checkIsClaudeApiProfileLaunchable(
  profile: ClaudeProfileUsageView,
  chainScope: ClaudeLaunchChainScope | null,
  expiredApiNames: ReadonlySet<string>,
  nowMs: number,
): boolean {
  return chainScope !== null && chainScope.enabledNames.has(profile.name) && !expiredApiNames.has(profile.name)
    && !checkIsClaudeProfileHeldFromAgents(profile, nowMs) && checkIsClaudeProfileEligible(profile, [], nowMs);
}

/**
 * @description The accounts a launch of `model` may go to, best first — THE one order of the launch rule, which
 * {@link getClaudeLaunchPick} takes its head from and the report hands to its readers as `launchOrder`: first the accounts billed
 * to API credits the operator's `/limits` list holds that can launch ({@link checkIsClaudeApiProfileLaunchable}; the list's own
 * order among them), then the usable subscription accounts in {@link sortClaudeProfilesByLaunchRank} order. An account the list
 * keeps off agents is never in it; `excludedName` is the account a resumed session leaves. With `places` (S3) an account with no free
 * place is left out too, and the rest go fewest places in use first ({@link rankClaudeAccountsByPlaces}).
 */
export function getClaudeLaunchOrder(input: Pick<ClaudeLaunchPickOptions, 'chainScope' | 'expiredApiNames' | 'places'> & {
  profiles: readonly ClaudeProfileUsageView[];
  model: string | null;
  nowMs: number;
  excludedName?: string | null;
}): ClaudeProfileUsageView[] {
  const chainScope = input.chainScope ?? null;
  const expiredApiNames = input.expiredApiNames ?? new Set<string>();
  const allowed = input.profiles.filter((profile) => profile.name !== (input.excludedName ?? null) && getClaudeChainExclusion(profile.name, chainScope) === null);
  const launchable = allowed.filter((profile) => (profile.billing === 'api'
    ? checkIsClaudeApiProfileLaunchable(profile, chainScope, expiredApiNames, input.nowMs)
    : checkIsClaudeProfileLaunchable(profile, input.model, input.nowMs)));
  return rankClaudeAccountsByPlaces(sortClaudeProfilesByLaunchOrder(launchable, chainScope, input.model, input.nowMs), input.places);
}

/**
 * @description The launch rule's order of `profiles`, with no test of who may launch (the caller filters): the accounts billed to API
 * credits first, in the `/limits` list's own order, then the subscriptions in {@link sortClaudeProfilesByLaunchRank} order (the soonest
 * weekly reset, then the most five-hour room). {@link getClaudeLaunchOrder} orders the launchable accounts by it; the wake queue and a
 * person's start order the accounts a conversation may move to by it once places rank (`accountLoad/wakeAdmission.ts`), so a
 * conversation and its workers are steered by ONE rule.
 */
export function sortClaudeProfilesByLaunchOrder<T extends ClaudeProfileUsageView>(
  profiles: readonly T[],
  chainScope: ClaudeLaunchChainScope | null,
  model: string | null,
  nowMs: number,
): T[] {
  const chainOrder = chainScope === null ? [] : [...chainScope.enabledNames];
  const apiFirst = profiles.filter((profile) => profile.billing === 'api').sort((a, b) => chainOrder.indexOf(a.name) - chainOrder.indexOf(b.name));
  return [...apiFirst, ...sortClaudeProfilesByLaunchRank(profiles.filter((profile) => profile.billing !== 'api'), model, nowMs)];
}

/**
 * @description The account a process of `model` should run on.
 *
 * The operator's `/limits` list rules who may be named at all (`chainScope`): once it names any Claude account, only an account
 * with an ENABLED rung there is recommended — one the list leaves out or switches off never is, for a new agent or a resumed one.
 * A list with no Claude rung restricts nothing.
 *
 * NEW agent (no `currentProfile`): first an account billed to API credits the list holds (the operator's choice: spend the
 * bonus credit before any subscription), as long as it is signed in, not marked limited, not held off agents (`agentHoldUntil`),
 * its credits are not marked used up and the expiry day the operator gave (`expiredApiNames`) has not passed;
 * then, of the USABLE subscription accounts — signed in, not marked limited, not out of API credits, every weekly window the
 * model drains below 100 % and the five-hour window below {@link claudeLaunchSessionCeilingPercent} — the one whose weekly
 * window resets soonest ({@link sortClaudeProfilesByLaunchRank}): spend first what burns first, and move to a farther reset only
 * when the five-hour window is exhausted. Fable's own window at 100 % takes only Fable out. The list's ORDER ranks nothing but
 * several API accounts among themselves: it was written for a topic's fallback, the agents' order is "API credit, then what
 * burns soonest".
 *
 * WARM session (`currentProfile` known): it stays on that account unless the account is signed out, marked limited, held off
 * agents (`agentHoldUntil`), out of API credits, at 100 % on a window the model drains, or no longer allowed by the list — the
 * ceiling does not apply, and an
 * API-billed account the session already works on is kept (the spend was approved) while the list does not take it out.
 * `isStoppedByLimit` takes `currentProfile` out of the answer whatever the figures say (they may lag the limit); the rest
 * follows the new-agent rule, and the reason says the session moved (`movedFromLimited`, or `movedFromUnavailable` when the
 * account could no longer run by its own figures or the list).
 *
 * Whoever is not warm gets the head of {@link getClaudeLaunchOrder}; nothing usable → `pick: null` and {@link ClaudeLaunchPick.nextAvailable}.
 *
 * With `places` (S3): a warm account with no free place moves the session (`movedFromFull`) to the head of the order with places; an
 * order that only places empty — some account could run it, every such one is full — answers `accountsBusy`, `nextAvailable` null.
 */
export function getClaudeLaunchPick(input: ClaudeLaunchPickOptions & {
  profiles: readonly ClaudeProfileUsageView[];
  model: string | null;
  nowMs: number;
}): ClaudeLaunchPick {
  const chainScope = input.chainScope ?? null;
  const expiredApiNames = input.expiredApiNames ?? new Set<string>();
  const current = input.currentProfile ? input.profiles.find((profile) => profile.name === input.currentProfile) : undefined;
  const isStopped = current !== undefined && input.isStoppedByLimit === true;
  const movedFrom = current?.name ?? null;
  const isCurrentRunnable = current !== undefined && !isStopped
    && getClaudeChainExclusion(current.name, chainScope) === null
    && !checkIsClaudeProfileHeldFromAgents(current, input.nowMs)
    && checkIsClaudeProfileEligible(current, getRelevantClaudeBucketsAsOf(current, input.model, input.nowMs), input.nowMs);
  const isCurrentFull = current !== undefined && checkIsClaudeAccountFull(input.places, current.name);
  if (current && isCurrentRunnable && !isCurrentFull) return { pick: current.name, reason: 'warm', nextAvailable: null };
  const [first] = getClaudeLaunchOrder({ ...input, excludedName: movedFrom });
  if (first) {
    const movedReason = isStopped ? 'movedFromLimited' : isCurrentRunnable ? 'movedFromFull' : 'movedFromUnavailable';
    const reason = movedFrom !== null ? movedReason : first.billing === 'api' ? 'apiCreditFirst' : 'soonestWeeklyReset';
    return { pick: first.name, reason, nextAvailable: null };
  }
  // Someone could run it, but every one that could has no free place: places free in minutes, not at a reset.
  const isBusy = (isCurrentRunnable && isCurrentFull) || getClaudeLaunchOrder({ ...input, places: null, excludedName: movedFrom }).length > 0;
  if (input.places && isBusy) return { pick: null, reason: 'accountsBusy', nextAvailable: null };
  return {
    pick: null,
    reason: 'none',
    nextAvailable: getClaudeNextAvailable({ profiles: input.profiles, model: input.model, nowMs: input.nowMs, chainScope, expiredApiNames, stoppedName: isStopped ? movedFrom : null }),
  };
}

/** Who reads a launch outcome: an agent with the bot's tools (`claude_profiles`), or the CLI's caller — a worker or a shell, no scheduler. */
export type ClaudeLaunchAudience = 'agent' | 'cli';

/** The one retry an agent arms when nothing may launch now and nothing of its own will wake it. */
const oneOffRetryWords = 'a one-off retry about 5 minutes ahead';

/** `accountsBusy` for an agent: the one wording every text repeats. */
export const accountsBusyAgentWords = `all accounts busy (every place in use) → launch nothing; \`schedule_create\` ${oneOffRetryWords}, then end your turn; no question to the user`;

/** `accountsBusy` for the CLI's caller, which has no scheduler. */
export const accountsBusyCliWords = 'all accounts busy (every place in use) → launch nothing; do this part yourself in this process';

/**
 * @description The pick in words, for the first line of the `claude_profiles` answer and the CLI: why the account was chosen
 * (`stays on the warm account`, or with a cold worker the resume advice keeps in place `stays on its own account — cold, but nothing better is
 * open`, `moved: <name> stopped on a limit` / `can no longer run` / `is full`, `soonest weekly reset`, `API credit first`), that nothing is
 * usable and which account frees up when, or a busy reason (`accountsBusy`, `workersBusy`) with what to do instead — worded for `audience`.
 * `currentProfile` is the account the caller passed for a resumed session.
 */
export function describeClaudeLaunchOutcome(
  report: Pick<ClaudeProfilesReport, 'pickReason' | 'nextAvailable' | 'resume' | 'workersInUse' | 'maxWorkersPerConversation'>,
  currentProfile: string | null,
  audience: ClaudeLaunchAudience = 'agent',
): string {
  switch (report.pickReason) {
    case 'warm':
      // `warm` is the launch rule's word for «keeps its own account»; with a resume advice the cache's own state is known.
      return report.resume?.reason === 'coldStays' ? 'stays on its own account — cold, but nothing better is open' : 'stays on the warm account';
    case 'movedFromLimited':
      return `moved: ${currentProfile ?? 'the warm account'} stopped on a limit`;
    case 'movedFromUnavailable':
      return `moved: ${currentProfile ?? 'the warm account'} can no longer run`;
    case 'movedFromFull':
      return `moved: ${currentProfile ?? 'the warm account'} is full (every place in use)`;
    case 'accountsBusy':
      return audience === 'cli' ? accountsBusyCliWords : accountsBusyAgentWords;
    case 'workersBusy': {
      const count = `${report.workersInUse ?? '?'} of ${report.maxWorkersPerConversation ?? '?'} running`;
      return audience === 'cli'
        ? `this conversation's workers are busy (${count}) → do this part yourself in this process; launch nothing`
        : `your workers are busy (${count}) → launch nothing, of either CLI; end your turn with a watch armed on one of your running workers and ask again when it wakes you (none of yours running: ${oneOffRetryWords})`;
    }
    case 'soonestWeeklyReset':
      return 'soonest weekly reset';
    case 'apiCreditFirst':
      return 'API credit first, as the /limits list allows';
    case 'none':
      return report.nextAvailable === null
        ? 'none usable — no account names a time it frees up'
        : `none usable — next: ${report.nextAvailable.profile} at ${report.nextAvailable.at}`;
  }
}

/**
 * A worker whose last run ended less than this ago still has a warm prompt cache: the idle mark, which sits just inside the cache's
 * hour (`idleCompactMs`). Past it a resume re-reads everything anyway, so it gains nothing by staying on its account.
 */
export const claudeResumeWarmWindowMs = idleCompactMs;

const msPerMinute = 60_000;

/** `resume`: the worker's session goes on under `profile`; `handOver`: its work goes to a NEW worker on `profile`. */
export type ClaudeResumeVerdict = 'resume' | 'handOver';

/**
 * Why: `warm` — it can run where it ran and its cache is warm; `coldStays` — cold, but nothing better is open than its own account;
 * `stoppedByLimit` — it broke off MID-RUN on a usage limit, so its same session goes on at once under the next account (a fresh worker
 * would redo the unfinished run); `cannotRun` — its account can no longer run it (signed out, limited, out of the `/limits` list,
 * full); `cold` — its cache is cold and the launch rule now names another account.
 */
export type ClaudeResumeReason = 'warm' | 'coldStays' | 'stoppedByLimit' | 'cannotRun' | 'cold';

/** What to do with a worker being resumed, and under which account. */
export interface ClaudeResumeAdvice {
  verdict: ClaudeResumeVerdict;
  /** `resume`: the account to resume the session under; `handOver`: the account of the NEW worker. */
  profile: string;
  reason: ClaudeResumeReason;
  /**
   * Why the launch rule named `profile`. A worker's own account reads `warm` — that only means «the launch rule keeps the worker on its
   * own account» (it can run there), NOT that its prompt cache is warm: `reason` says that (`warm` against `coldStays`).
   */
  pickReason: ClaudeLaunchPickReason;
}

/**
 * @description Resume the worker where it ran, or give its work to a NEW worker on another account — the owner's rule: an old worker is
 * never dragged onto another account, except one cut off mid-run by a usage limit (its same session resumes at once on the next
 * account). `warmPick` is {@link getClaudeLaunchPick} with the worker's `currentProfile` (and the limit stop), `freshPick` the same
 * without them — what a NEW worker would get. In order:
 *  - nothing usable (`warmPick.pick` null) → `null`;
 *  - stopped mid-run by a limit → `resume` on `warmPick.pick`;
 *  - its account can no longer run (`warmPick` names another) → `handOver` to `warmPick.pick`;
 *  - its last run ended less than {@link claudeResumeWarmWindowMs} ago → `resume` where it ran (the cache is warm, the cheapest step);
 *  - cold (also when `lastRunEndedAtMs` is unknown) and `freshPick` names another account → `handOver` to it; else `resume` where it ran.
 */
export function getClaudeResumeAdvice(input: {
  warmPick: ClaudeLaunchPick;
  freshPick: ClaudeLaunchPick;
  currentProfile: string;
  lastRunEndedAtMs: number | null;
  isStoppedByLimit: boolean;
  nowMs: number;
}): ClaudeResumeAdvice | null {
  const { warmPick, freshPick, currentProfile } = input;
  if (warmPick.pick === null) return null;
  if (input.isStoppedByLimit) return { verdict: 'resume', profile: warmPick.pick, reason: 'stoppedByLimit', pickReason: warmPick.reason };
  if (warmPick.pick !== currentProfile) return { verdict: 'handOver', profile: warmPick.pick, reason: 'cannotRun', pickReason: warmPick.reason };
  const isWarm = input.lastRunEndedAtMs !== null && input.nowMs - input.lastRunEndedAtMs < claudeResumeWarmWindowMs;
  if (!isWarm && freshPick.pick !== null && freshPick.pick !== currentProfile) {
    return { verdict: 'handOver', profile: freshPick.pick, reason: 'cold', pickReason: freshPick.reason };
  }
  return { verdict: 'resume', profile: currentProfile, reason: isWarm ? 'warm' : 'coldStays', pickReason: warmPick.reason };
}

/** @description The `env` that takes the asking agent's own account out of the worker's environment; `null` when there is nothing to take out. */
export function formatClaudeUnsetEnv({ claudeUnsetEnv }: Pick<ClaudeProfilesReport, 'claudeUnsetEnv'>): string | null {
  return claudeUnsetEnv === undefined ? null : `env ${claudeUnsetEnv.map((name) => `-u ${name}`).join(' ')}`;
}

/** The words for an account the asking agent's workers could not sign in on ({@link ClaudeProfileReportEntry.isSignInOutOfReach}). */
export const claudeSignInOutOfReachWords = 'signs in only through the machine\'s environment, which your workers do not get';

/**
 * @description The hand-over in words, for the first line of the `claude_profiles` answer and the CLI: why the old worker is not resumed
 * on another account, that the NEW worker is asked for again (its own ask names its account and reserves its place: this answer reserved
 * nothing), and who may take over the old worker's findings. No `CLAUDE_CONFIG_DIR` to launch on. `null` for any other verdict (and
 * without `resume`).
 */
export function describeClaudeResumeHandOver(report: Pick<ClaudeProfilesReport, 'resume' | 'profiles'>, currentProfile: string | null): string | null {
  const advice = report.resume;
  if (advice?.verdict !== 'handOver') return null;
  const old = currentProfile ?? 'its account';
  // A full account is only busy: the line must not read as an account that broke.
  const why = advice.reason === 'cold'
    ? `${old} is cold (its last run ended ${Math.round(claudeResumeWarmWindowMs / msPerMinute)} min ago or more, or at an unknown time) and ${advice.profile} is the pick now (${describeClaudeLaunchOutcome({ pickReason: advice.pickReason, nextAvailable: null }, currentProfile)})`
    : advice.pickReason === 'movedFromFull'
      ? `${old} is full (every place in use) since the worker's last run, ${Math.round(claudeWarmPlaceWaitMs / msPerMinute)} min or more (${advice.profile} is the pick now)`
      : `${old} can no longer run this worker (${advice.profile} is the pick now)`;
  return `hand over: ${why} → do not resume it; call claude_profiles again for the NEW worker (by \`role\` or \`model\`, no \`currentProfile\` / \`resumeSessionId\`) and launch from that answer; a reviewer already on the account that answer names may apply its own findings, then a fresh reviewer checks.`;
}

/**
 * @description The accounts the `/limits` list keeps agents off, one clause per reason (`not offered — not in the /limits list:
 * a, b; switched off in the /limits list: c`), or `null` when there are none. The first lines of the `claude_profiles` answer
 * and the CLI add it, so an agent that sees a signed-in account missing from `recommended` is told why.
 */
export function describeClaudeChainExclusions(report: Pick<ClaudeProfilesReport, 'profiles'>): string | null {
  const clauses = claudeChainExclusions
    .map((exclusion) => ({ exclusion, names: report.profiles.filter((entry) => entry.chainExclusion === exclusion).map((entry) => entry.name) }))
    .filter(({ names }) => names.length > 0)
    .map(({ exclusion, names }) => `${claudeChainExclusionWords[exclusion]}: ${names.join(', ')}`);
  return clauses.length === 0 ? null : `not offered — ${clauses.join('; ')}`;
}

/**
 * The credit fields of a report entry before the bot's estimate is added (`utils/claudeProfileUsageViews.ts` fills them for an
 * API account): this module is loaded by the connector guards, before any env file is read, and must not reach the credit
 * module (its file store, zod).
 */
const emptyClaudeProfileReportCredit: Pick<ClaudeProfileReportEntry, 'spentUsd' | 'remainingEstimateUsd' | 'expiresOn' | 'probablyUsedUp' | 'renewedAt'> = {
  spentUsd: null,
  remainingEstimateUsd: null,
  expiresOn: null,
  probablyUsedUp: false,
  renewedAt: null,
};

/**
 * @description The report of every profile for a launch of `model`, with the pick of {@link getClaudeLaunchPick}
 * (`options`: the warm account, the limit stop, the `/limits` list). The figures of an entry are read as of `nowMs`
 * ({@link getClaudeUsagePercentAsOf}: a window whose reset has passed since it was read counts as empty), its `isUsageStale` says
 * they were not re-read; the pick itself ranks by the estimated next reset of {@link getClaudeUsageBucketAsOf}. `isEligible` is the strict reading — signed in, not marked limited, its API credits not used up, not
 * at 100 % on a relevant window, no five-hour ceiling, not kept off agents by the list (`chainExclusion`) — which the
 * explicit fallback chain's availability reads (it passes no list); `recommended` is the pick. The entries keep the input order.
 *
 * The credit fields of the entries (`spentUsd`, `remainingEstimateUsd`, `expiresOn`, `probablyUsedUp`, `renewedAt`) are left
 * EMPTY here: this module is loaded by the connector guards, which may not reach the credit module. Anything that is shown to
 * an agent or an operator — the `claude_profiles` tool, `charness claude-profiles` — uses `buildClaudeProfilesCreditReport`
 * (`utils/claudeProfileUsageViews.ts`) instead; this builder is for the ranking (`fallbackChain.ts` reads `isEligible`).
 *
 * S3 (`accountLoad/`): `places` ranks with the places in use (each entry shows its `placesInUse`); a WARM resume whose own account is full
 * gets `accountsBusy` for {@link claudeWarmPlaceWaitMs} after its last run ended, then the hand-over; `workers` at their cap → nothing
 * is picked (`workersBusy`, no resume advice), whatever else the answer would be.
 */
export function buildClaudeProfilesReport(profiles: readonly ClaudeProfileUsageView[], model: string | null, nowMs: number, reportOptions: ClaudeProfilesReportOptions = {}): ClaudeProfilesReport {
  const relevantBuckets = getRelevantClaudeUsageKinds(model);
  // A resume's own account is the places' tie-break unless the caller named another.
  const places = reportOptions.places && reportOptions.places.maxPerAccount > 0
    ? { ...reportOptions.places, ownProfile: reportOptions.places.ownProfile ?? reportOptions.currentProfile ?? null }
    : null;
  const options: ClaudeProfilesReportOptions = { ...reportOptions, places };
  const entries = profiles.map((profile): ClaudeProfileReportEntry => {
    const relevant = getRelevantClaudeBucketsAsOf(profile, model, nowMs);
    const maxPercent = relevant.length === 0 ? null : Math.max(...relevant.map((bucket) => bucket.percent));
    const chainExclusion = getClaudeChainExclusion(profile.name, options.chainScope);
    return {
      name: profile.name,
      label: profile.label ?? profile.name,
      configDir: profile.configDir,
      email: profile.email,
      kind: getClaudeAccountKind(profile.subscriptionType),
      subscriptionType: profile.subscriptionType,
      billing: profile.billing,
      loggedIn: profile.loggedIn ?? null,
      authRefusal: profile.authRefusal ?? null,
      ...(profile.isSignInOutOfReach ? { isSignInOutOfReach: true } : {}),
      buckets: (profile.usage?.buckets ?? []).map((bucket) => ({ ...bucket, percent: getClaudeUsagePercentAsOf(bucket, nowMs) })),
      usageFetchedAt: profile.usage?.fetchedAt ?? null,
      isUsageStale: profile.usage?.isStale === true,
      limitedUntil: profile.limitedUntil,
      creditExhaustedAt: profile.creditExhaustedAt,
      ...emptyClaudeProfileReportCredit,
      isEligible: chainExclusion === null && checkIsClaudeProfileEligible(profile, relevant, nowMs),
      chainExclusion,
      headroomPercent: maxPercent === null ? null : 100 - maxPercent,
      isRecommended: false,
      ...(places === null ? {} : { placesInUse: places.inUse.get(profile.name) ?? 0 }),
    };
  });
  const workers = options.workers && options.workers.max > 0 ? options.workers : null;
  const loadFields = {
    ...(places === null ? {} : { maxPerAccount: places.maxPerAccount }),
    ...(workers === null ? {} : { workersInUse: workers.inUse, maxWorkersPerConversation: workers.max }),
  };
  // The asker runs as many workers as it may: nothing is picked, a hand-over included (it would launch one too).
  if (workers !== null && workers.inUse >= workers.max) {
    const launchOrder = getClaudeLaunchOrder({ ...options, profiles, model, nowMs, excludedName: options.currentProfile ?? null }).map((profile) => profile.name);
    return { model, relevantBuckets, recommended: null, pickReason: 'workersBusy', nextAvailable: null, launchOrder, ...(options.currentProfile ? { resume: null } : {}), ...loadFields, profiles: entries };
  }
  const pick = getClaudeLaunchPick({ ...options, profiles, model, nowMs });
  // A WARM worker whose own account is full waits for a place there a while (the agent asks again) before it is handed over.
  const isWarmPlaceWait = options.currentProfile && options.isStoppedByLimit !== true && pick.reason === 'movedFromFull'
    && options.lastRunEndedAtMs !== null && options.lastRunEndedAtMs !== undefined && nowMs - options.lastRunEndedAtMs < claudeWarmPlaceWaitMs;
  const launch: ClaudeLaunchPick = isWarmPlaceWait ? { pick: null, reason: 'accountsBusy', nextAvailable: null } : pick;
  const launchOrder = getClaudeLaunchOrder({ ...options, profiles, model, nowMs, excludedName: options.currentProfile ?? null }).map((profile) => profile.name);
  const recommended = entries.find((entry) => entry.name === launch.pick);
  if (recommended) recommended.isRecommended = true;
  const report: ClaudeProfilesReport = { model, relevantBuckets, recommended: launch.pick, pickReason: launch.reason, nextAvailable: launch.nextAvailable, launchOrder, ...loadFields, profiles: entries };
  if (options.currentProfile) {
    // What a NEW worker would get: the same pick without the warm account and the limit stop.
    const freshPick = getClaudeLaunchPick({ ...options, currentProfile: null, isStoppedByLimit: false, profiles, model, nowMs });
    report.resume = getClaudeResumeAdvice({
      warmPick: launch,
      freshPick,
      currentProfile: options.currentProfile,
      lastRunEndedAtMs: options.lastRunEndedAtMs ?? null,
      isStoppedByLimit: options.isStoppedByLimit === true,
      nowMs,
    });
  }
  return report;
}

/** The profile registry out of a `state.json` already read (`stateFile.ts`): entries without a creation time are dropped. */
export function getClaudeProfileRecordsFromState(stateFile: Readonly<Record<string, unknown>>): Readonly<Record<string, ClaudeProfileRecord>> {
  const registry = stateFile.claudeProfiles;
  const records = checkIsRecord(registry) ? registry : {};
  const result: Record<string, ClaudeProfileRecord> = {};
  for (const [name, record] of Object.entries(records)) {
    if (checkIsRecord(record) && typeof record.createdAt === 'string') result[name] = record as unknown as ClaudeProfileRecord;
  }
  return result;
}

// ── rendering ──

/** How far from now an instant still reads as a weekday (`Sat 00:00`) rather than a date. */
const weekdayReachMs = 6 * 24 * 3_600_000;

/**
 * An instant on the minute for a human, in `timezone`: `16:00` on today's date there, `Sat 00:00` when `isWithinWeek`,
 * `17.10 00:00` otherwise. The weekday is English on purpose (a three-letter token every locale reads; the surrounding line
 * is localised).
 */
function formatInstantNearToday(at: number, timezone: string, nowMs: number, isWithinWeek: boolean): string {
  const read = (options: Intl.DateTimeFormatOptions, instant: number): string =>
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hourCycle: 'h23', ...options }).format(instant);
  const time = read({ hour: '2-digit', minute: '2-digit' }, at);
  const dayOf = (instant: number) => read({ year: 'numeric', month: '2-digit', day: '2-digit' }, instant);
  if (dayOf(at) === dayOf(nowMs)) return time;
  if (isWithinWeek) return `${read({ weekday: 'short' }, at)} ${time}`;
  return `${read({ day: '2-digit' }, at)}.${read({ month: '2-digit' }, at)} ${time}`;
}

/**
 * @description A reset instant for a human, in the instance zone: `16:00` when it is today there, `Sat 00:00`
 * within the week, `17.10 00:00` beyond. The weekday is English on purpose (a three-letter token every locale
 * reads; the surrounding line is localised). For an instant AHEAD — a past one is {@link formatPastInstantAt}'s.
 */
export function formatClaudeUsageResetAt(resetsAt: string | null, timezone: string, nowMs: number): string {
  if (resetsAt === null) return '?';
  const exact = Date.parse(resetsAt);
  if (Number.isNaN(exact)) return '?';
  // Windows reset on a minute boundary; the endpoint's instant carries jitter below a second (`13:00:00.40`,
  // once `12:59:59.9`), which must not read as a minute earlier.
  const at = Math.round(exact / 60_000) * 60_000;
  return formatInstantNearToday(at, timezone, nowMs, at - nowMs < weekdayReachMs);
}

/**
 * @description A PAST instant (when something started) in the reset times' style, read backwards: `19:57` today in
 * `timezone`, `Sat 14:27` less than six days back, `05.12 14:27` older. `null` for an unparseable instant.
 */
export function formatPastInstantAt(instant: string, timezone: string, nowMs: number): string | null {
  const exact = Date.parse(instant);
  if (Number.isNaN(exact)) return null;
  const at = Math.floor(exact / 60_000) * 60_000;
  return formatInstantNearToday(at, timezone, nowMs, nowMs - at < weekdayReachMs);
}

/** The words a relative reset is spelled with: `pattern` carries `{time}`, the units are appended to their numbers. */
export interface ClaudeRelativeResetWords {
  pattern: string;
  day: string;
  hour: string;
  minute: string;
}

/** English words, the CLI's (the bot passes its localised ones). */
export const englishRelativeResetWords: ClaudeRelativeResetWords = { pattern: '🔄 in {time}', day: 'd', hour: 'h', minute: 'm' };

/**
 * @description A reset instant as a time from now: `🔄 in 2d 1h`, `🔄 in 2h`, `🔄 in 30m`. The two largest
 * units at most, minutes only under an hour: from a day up it is days + hours (hours dropped when zero), from
 * an hour up whole hours (rounded), below that minutes (at least one: the last seconds before a reset read `in 1m`).
 * Pass an instant AHEAD — a past one is not a countdown ({@link formatClaudeUsageBucket} shows a window whose reset
 * has passed as a bare percent, so it never passes one). `?` for a missing or unparseable instant.
 */
export function formatClaudeUsageRelativeReset(resetsAt: string | null, nowMs: number, words: ClaudeRelativeResetWords = englishRelativeResetWords): string {
  if (resetsAt === null) return '?';
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return '?';
  const totalMinutes = Math.max(1, Math.round((at - nowMs) / 60_000));
  let time: string;
  if (totalMinutes < 60) {
    time = `${totalMinutes}${words.minute}`;
  } else if (totalMinutes < 24 * 60) {
    // 23h40m rounds to 24h: that is a day.
    time = totalMinutes / 60 >= 23.5 ? `1${words.day}` : `${Math.round(totalMinutes / 60)}${words.hour}`;
  } else {
    let days = Math.floor(totalMinutes / 1440);
    let hours = Math.round((totalMinutes % 1440) / 60);
    if (hours === 24) { days += 1; hours = 0; }
    time = hours === 0 ? `${days}${words.day}` : `${days}${words.day} ${hours}${words.hour}`;
  }
  return words.pattern.replace('{time}', time);
}

/**
 * @description `81% 🔄 in 2h` for a bucket, `—` for a missing one. A bucket whose reset has passed since it was read shows a
 * bare `0%` ({@link getClaudeUsagePercentAsOf}) — never the old figure with a reset «in 1m», and no countdown either: nothing
 * says when its next period ends. A snapshot nobody could re-read (an expired token) must not claim a used-up window for ever;
 * its stale mark is the caller's. A bucket whose reset is unknown shows the reset of `fallbackBucket` instead (the session
 * window's reset is often missing while the weekly one is known) while that one is still ahead; with neither it is the bare
 * percent — a «?» after a number would read as a doubt about the number. With `isUnknownOnceReset` a bucket whose reset has passed
 * is a bare `?`: nobody could read what the account used since.
 */
export function formatClaudeUsageBucket(
  bucket: ClaudeUsageBucket | null,
  nowMs: number,
  options: { fallbackBucket?: ClaudeUsageBucket | null; words?: ClaudeRelativeResetWords; isUnknownOnceReset?: boolean } = {},
): string {
  if (bucket === null) return '—';
  if (options.isUnknownOnceReset === true && checkIsClaudeBucketResetPassed(bucket, nowMs)) return claudeUsageUnknownStep;
  const percent = getClaudeUsagePercentAsOf(bucket, nowMs);
  if (checkIsClaudeBucketResetPassed(bucket, nowMs)) return `${percent}%`;
  const isOwnResetKnown = bucket.resetsAt !== null && !Number.isNaN(Date.parse(bucket.resetsAt));
  const fallbackBucket = options.fallbackBucket && !checkIsClaudeBucketResetPassed(options.fallbackBucket, nowMs) ? options.fallbackBucket : null;
  const resetsAt = isOwnResetKnown ? bucket.resetsAt : fallbackBucket?.resetsAt ?? null;
  if (resetsAt === null || Number.isNaN(Date.parse(resetsAt))) return `${percent}%`;
  return `${percent}% ${formatClaudeUsageRelativeReset(resetsAt, nowMs, options.words)}`;
}

/** A used percent moves a limits fingerprint (the accounts note, the repeat of `claude_profiles`) in steps this wide: a point or two is not worth a message. */
export const claudeUsageFingerprintStepPercent = 10;

/** A fingerprint's step of a window whose figure is unknown (stale, or never read). */
export const claudeUsageUnknownStep = '?';

/** A fingerprint's step of an account with no window at all (billed to API credits, or no figure recorded). */
export const claudeUsageNoWindowStep = '-';

/**
 * @description `percent` in {@link claudeUsageFingerprintStepPercent}-point steps (`0`…`10`), for a fingerprint that ignores small
 * moves; `null` (unknown) is {@link claudeUsageUnknownStep}.
 */
export function getClaudeUsagePercentStep(percent: number | null): string {
  return percent === null ? claudeUsageUnknownStep : Math.floor(percent / claudeUsageFingerprintStepPercent).toString();
}

/**
 * @description Whether a NEW worker would not start on an account for want of room in its five-hour window: the window's used percent as
 * of `nowMs` is at {@link claudeLaunchSessionCeilingPercent} or more. No five-hour window = room.
 */
export function checkIsClaudeSessionPastLaunchCeiling(buckets: readonly ClaudeUsageBucket[], nowMs: number): boolean {
  const session = buckets.find((bucket) => bucket.kind === 'session');
  return session !== undefined && getClaudeUsagePercentAsOf(session, nowMs) >= claudeLaunchSessionCeilingPercent;
}

// ── small readers ──

function readIso(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}
