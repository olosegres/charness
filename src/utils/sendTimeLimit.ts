/**
 * @description The time a send tool has (TGC-58). An agent's MCP client gives up on a call after its own timeout
 * (`scheduler/mcpClientTimeout.ts`): the agent then reads «timed out» instead of what happened to each item, the call is cancelled with
 * the rest unsent, and the natural next step, sending everything again, posts what had landed twice. So the bot stops first.
 *
 * Two moments, both counted from the start of the call: at the first, SENDING stops ({@link SendTimeLimit.signal} aborts, which takes
 * back whatever has not left: a message still queued, an upload still going out), and what Telegram already has gets a last while to be
 * confirmed; at the second the answer is DUE, and a send that has still not settled is of unknown outcome.
 */

/** How long the send in flight gets to settle once sending stopped. */
const settleMs = 20_000;

/** How long before the client gives up the answer is due. */
const answerMarginMs = 5_000;

/** The shortest wait that has room for both in full: the shortest a real client waits. A shorter one (a test's) scales them down. */
const fullMarginsTimeoutMs = 60_000;

/** What the agent is told about an upload the time of the call cut off: the same upload may be cut off again. */
export const uploadCutOffAdvice = 'The connection is slow, or the topic\'s queue is long: try again later, or with a smaller file.';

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
  const scale = Math.min(1, clientTimeoutMs / fullMarginsTimeoutMs);
  const answerDueAtMs = clientTimeoutMs - answerMarginMs * scale;
  return { answerDueAtMs, stopSendingAtMs: answerDueAtMs - settleMs * scale };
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

/** @description Run `send` against the clock of one call ({@link startSendTimeLimit}), which stops when the answer is ready. */
export async function runWithinSendTimeLimit<TResult>(
  clientTimeoutMs: number | undefined,
  callerSignal: AbortSignal | undefined,
  send: (timeLimit: SendTimeLimit) => Promise<TResult>,
): Promise<TResult> {
  const timeLimit = startSendTimeLimit(clientTimeoutMs, callerSignal);
  try {
    return await send(timeLimit);
  } finally {
    timeLimit.dispose();
  }
}
