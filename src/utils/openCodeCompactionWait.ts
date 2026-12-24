/**
 * @description How long the bot waits for a compaction OpenCode runs for it (`POST /session/:id/summarize`).
 *
 * The call answers only when the compaction is over, and how long that takes is the model's business: half a minute to minutes. So
 * elapsed time says nothing, and the bot asks the server instead, `GET /session/status`: `busy` (or `retry`) means it works on the
 * session. The wait ends early only when nobody works on it any more — the server answers nothing, or works on something else.
 */

/** What the event stream said of the bot's own compaction: `/summarize` answers `true` for a failed or interrupted one too. */
export type OpenCodeCompactionOutcome = { isCompleted: true } | { isCompleted: false; reason: string };

/** The limits of one wait. */
export interface OpenCodeCompactionWaitPolicy {
  /** Pause between two looks at the server. */
  pollMs: number;
  /** This many looks in a row without an answer: the server hangs. */
  unansweredReadLimit: number;
  /** This many looks in a row at a server that does not work on the session, with the call still open: it was dropped. */
  idleReadLimit: number;
  /** The outcome event can reach the bot a moment after the call's answer: how long it is waited for. */
  outcomeEventGraceMs: number;
}

export const openCodeCompactionWaitPolicy: OpenCodeCompactionWaitPolicy = {
  pollMs: 10_000,
  unansweredReadLimit: 3,
  idleReadLimit: 3,
  outcomeEventGraceMs: 1_000,
};

/** The code of Node's own `fetch` limit on a response whose headers take over 5 minutes: the request broke, the server did not. */
const responseHeadersTimeoutCode = 'UND_ERR_HEADERS_TIMEOUT';

/**
 * @description Whether a failed request only ran into Node's own limit on the wait for a response ({@link responseHeadersTimeoutCode}),
 * looked up along the error's causes. The server may still be working on it.
 */
export function checkIsResponseHeadersTimeout(error: unknown): boolean {
  let current = error;
  while (current instanceof Error) {
    if ('code' in current && current.code === responseHeadersTimeoutCode) return true;
    current = current.cause;
  }
  return false;
}

/**
 * @description Whether a `GET /session/status` map says the server works on `sessionId`: it lists a session that is `busy` or waits
 * out a provider's `retry`, and drops an idle one. A map the bot cannot read counts as working: a compaction is never given up on a guess.
 */
export function checkIsOpenCodeSessionWorking(sessionStatus: unknown, sessionId: string): boolean {
  if (!sessionStatus || typeof sessionStatus !== 'object' || Array.isArray(sessionStatus)) return true;
  const entry = Object.entries(sessionStatus).find(([listedSessionId]) => listedSessionId === sessionId)?.[1];
  if (entry === undefined) return false;
  return !(typeof entry === 'object' && entry !== null && 'type' in entry && entry.type === 'idle');
}
