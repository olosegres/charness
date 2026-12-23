/**
 * @description The schedule of the OpenCode server's lifecycle retries, shared by the OpenCode 1 and OpenCode 2 sides.
 */

/**
 * Pauses before each retry of a failed attempt to bring the OpenCode server up
 * (a restart, or a session start / resume that finds it down). An attempt can
 * fail transiently — the binary missing (`spawn opencode ENOENT`), a server not
 * ready in time on a loaded machine; one attempt used to tear every active
 * session down and show the raw error.
 */
export const openCodeServerRestartRetryDelaysMs: readonly number[] = [2_000, 5_000, 10_000, 15_000, 20_000];

/**
 * The bound on the retries, counted from the first attempt: no retry is paused
 * for once it would start past this. An attempt that waits out the server
 * readiness probe takes ~15 s, so the bound — not the pause list — is what keeps
 * a hopeless start from holding the topics for minutes.
 */
export const openCodeServerRestartRetryBudgetMs = 60_000;

/**
 * How long an OpenCode adapter waits before it looks again at a server it must replace while a session works in it: a plain
 * instance boots rarely, so "the next boot" alone could leave a server without a password open for days.
 */
export const mislaunchedServerRecheckDelayMs = 10 * 60_000;

/**
 * @description The pause before retry number `retryIndex` (0-based), or
 * `null` once the pauses are used up or the retry would start past `budgetMs`
 * after the first attempt began (`elapsedMs` ago).
 */
export function getOpenCodeServerRestartRetryDelayMs(
  retryIndex: number,
  elapsedMs: number,
  delaysMs: readonly number[] = openCodeServerRestartRetryDelaysMs,
  budgetMs: number = openCodeServerRestartRetryBudgetMs,
): number | null {
  const delayMs = delaysMs[retryIndex];
  if (delayMs === undefined || elapsedMs + delayMs > budgetMs) return null;
  return delayMs;
}
