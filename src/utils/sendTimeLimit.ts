/**
 * @description The time a send tool has (TGC-58). An agent's MCP client gives up on a call after its own timeout
 * (`scheduler/mcpClientTimeout.ts`): the agent then reads «timed out» instead of what happened to each item, the call is cancelled with
 * the rest unsent, and the natural next step, sending everything again, posts what had landed twice. So the bot stops first.
 *
 * Two moments, both counted from the start of the call: at the first, SENDING stops ({@link SendTimeLimit.signal} aborts, which takes
 * back whatever has not left: a message still queued, an upload still going out), and what Telegram already has gets a last while to be
 * confirmed; at the second the answer is DUE, and a send that has still not settled is of unknown outcome.
 */

/** The longest the send in flight gets to settle once sending stopped, and the part of a short timeout it may take. */
const settleMaxMs = 20_000;
const settleShare = 1 / 3;

/** How long before the client gives up the answer is due, and the part of a short timeout it may take. */
const answerMarginMaxMs = 5_000;
const answerMarginShare = 1 / 10;

/** What {@link SendTimeLimit.settleInTime} resolves for a send that had not settled when the answer was due. */
export const sendNotSettled = Symbol('sendNotSettled');

export interface SendTimeLimit {
  /** Aborts when the caller gives up on the call, or when sending has to stop. */
  signal: AbortSignal | undefined;
  /** Whether sending stopped because the time ran out (not because the caller gave up). */
  checkIsTimeUp: () => boolean;
  /** `send`, or {@link sendNotSettled} once the answer is due. The send goes on in the background; its late end changes nothing. */
  settleInTime: <TResult>(send: Promise<TResult>) => Promise<TResult | typeof sendNotSettled>;
  /** Ends the timers; call it when the answer is ready. */
  dispose: () => void;
}

/** @description When sending stops and when the answer is due, for a client that waits `clientTimeoutMs`. */
export function getSendTimeLimits(clientTimeoutMs: number): { stopSendingAtMs: number; answerDueAtMs: number } {
  const answerDueAtMs = clientTimeoutMs - Math.min(answerMarginMaxMs, clientTimeoutMs * answerMarginShare);
  return { answerDueAtMs, stopSendingAtMs: answerDueAtMs - Math.min(settleMaxMs, clientTimeoutMs * settleShare) };
}

/**
 * @description Start the clock of one call. Without `clientTimeoutMs` nobody waits for the answer with a timeout (a notice of the bot's
 * own), and there is no limit: only `callerSignal` stops the sending.
 */
export function startSendTimeLimit(clientTimeoutMs: number | undefined, callerSignal: AbortSignal | undefined): SendTimeLimit {
  if (clientTimeoutMs === undefined) {
    return { signal: callerSignal, checkIsTimeUp: () => false, settleInTime: (send) => send, dispose: () => {} };
  }
  const { stopSendingAtMs, answerDueAtMs } = getSendTimeLimits(clientTimeoutMs);
  const stopController = new AbortController();
  let isTimeUp = false;
  const stopTimer = setTimeout(() => {
    isTimeUp = callerSignal?.aborted !== true;
    stopController.abort();
  }, stopSendingAtMs);
  let dueTimer: NodeJS.Timeout | undefined;
  const answerDue = new Promise<typeof sendNotSettled>((resolve) => {
    dueTimer = setTimeout(() => resolve(sendNotSettled), answerDueAtMs);
  });
  return {
    signal: callerSignal ? AbortSignal.any([callerSignal, stopController.signal]) : stopController.signal,
    checkIsTimeUp: () => isTimeUp,
    settleInTime: (send) => Promise.race([send, answerDue]),
    dispose: () => {
      clearTimeout(stopTimer);
      clearTimeout(dueTimer);
    },
  };
}
