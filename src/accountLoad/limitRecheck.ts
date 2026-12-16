import {
  getClaudeUsageBucket,
  getClaudeUsagePercentAsOf,
  getRelevantClaudeUsageKinds,
  type ClaudeUsageBucket,
  type ClaudeUsageSnapshot,
} from '../utils/claudeUsage';

/**
 * @description The 30-minute re-check of the limit marks (plan `2026-12-14-account-load-and-context-caps` B, ported from the limit
 * re-check draft): an account marked limited whose fresh figures show room again loses its mark before the reset the mark named, and
 * the conversations held for it go on — through the wake queue, never all at once. Switching stays per conversation: the re-check
 * never moves a conversation that runs. Pure: the bot passes the accounts, the waits and the clock.
 */

/** How often the limit marks are re-checked: at most this often, after a usage poll (the poll itself stays every 10 minutes). */
export const limitMarkRecheckIntervalMs = 30 * 60_000;

/** One account as the re-check reads it: its limit mark, when that was set (absent for an older mark) and its usage figures. */
export interface LimitRecheckAccount {
  name: string;
  limitedUntil: string | null;
  limitedAt: string | null;
  usage: ClaudeUsageSnapshot | undefined;
}

/**
 * @description The accounts whose limit mark the re-check clears at `nowMs`: a mark still ahead, on figures that are fresh (not stale)
 * and read AFTER the mark was set — `markTimeFallbackMs` stands in for the moment of an older mark that did not keep it (the bot's boot:
 * only figures read since count) —, whose every window shared by all models (the five-hour and the weekly one) is known and below
 * 100 % as of now. Figures read before the mark may lag the limit that set it, so they never clear it.
 */
export function listLimitMarksToClear(input: { accounts: readonly LimitRecheckAccount[]; nowMs: number; markTimeFallbackMs: number }): string[] {
  return input.accounts.filter((account) => {
    const limitedUntilMs = account.limitedUntil === null ? Number.NaN : Date.parse(account.limitedUntil);
    if (!Number.isFinite(limitedUntilMs) || limitedUntilMs <= input.nowMs) return false;
    const usage = account.usage;
    if (usage === undefined || usage.isStale === true) return false;
    const markedAtMs = account.limitedAt === null ? input.markTimeFallbackMs : Date.parse(account.limitedAt);
    if (!(Date.parse(usage.fetchedAt) > (Number.isFinite(markedAtMs) ? markedAtMs : input.markTimeFallbackMs))) return false;
    const buckets = getRelevantClaudeUsageKinds(null).map((kind) => getClaudeUsageBucket(usage, kind));
    return buckets.every((bucket): bucket is ClaudeUsageBucket => bucket !== null && getClaudeUsagePercentAsOf(bucket, input.nowMs) < 100);
  }).map((account) => account.name);
}

/**
 * @name ArmedLimitWait
 * @description An armed usage-limit wait of a Claude conversation as the re-check reads it: the account it runs on, the account its
 * wait is aimed at (`resumeOn`, `null` when none) and whether its automatic switch is ON.
 */
export interface ArmedLimitWait {
  key: string;
  ownAccount: string;
  resumeOnAccount: string | null;
  isAutoSwitchOn: boolean;
}

/**
 * @description The armed limit waits that fire NOW once `clearedAccounts` lost their marks, and so join the wake queue: a wait on such
 * an account, or aimed at one; and, with its automatic switch ON, a wait whose chain holds such an account (`chainAccounts`: the
 * `/limits` list's enabled Claude accounts, else every account the implicit chain may move to) — the queue may admit it there. With the
 * switch OFF a wait keeps its own account: the operator picks.
 */
export function listLimitWaitsToFire(input: { waits: readonly ArmedLimitWait[]; clearedAccounts: ReadonlySet<string>; chainAccounts: ReadonlySet<string> }): string[] {
  const isChainCleared = [...input.clearedAccounts].some((account) => input.chainAccounts.has(account));
  return input.waits.filter((wait) => input.clearedAccounts.has(wait.ownAccount)
    || (wait.resumeOnAccount !== null && input.clearedAccounts.has(wait.resumeOnAccount))
    || (wait.isAutoSwitchOn && isChainCleared)).map((wait) => wait.key);
}
