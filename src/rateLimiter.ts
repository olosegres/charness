import { AsyncLocalStorage } from 'async_hooks';
import { getAbortError, sleep } from './utils';
import type { SessionKey } from './sessionKey';
import { keyToString } from './sessionKey';
import { getTelegramChatId } from './connectors/telegram/sessionKeyCodec';
import { createTelegramPrimitiveGuard, notTelegramChatPhrase } from './connectors/telegram/foreignKeyFallbacks';
import { SendRateTracker } from './utils/sendRateTracker';
import { formatRateLimit429Line, formatRateSummaryLine } from './utils/rateLimitLog';
import { AbortableFifo } from './utils/abortableFifo';

/**
 * @description Telegram-side rate limiting for the multi-thread bot.
 *
 * Three layers, with different responsibilities:
 *
 *   1. **Per-thread FIFO queue** (`enqueueSend`). Keyed by **SessionKey**
 *      (`chatId+threadId`). Its only job is to preserve ordering between
 *      *dependent* operations on the same Telegram thread — e.g. an
 *      `editMessageText` that depends on a preceding `sendMessage`. Two
 *      forum topics interleave freely; only within one thread is ordering
 *      guaranteed.
 *
 *   2. **Global send pacer** ({@link GlobalSendPacer}). ONE process-wide
 *      frequency gate: it releases at most one send every
 *      {@link globalSendIntervalMs} across ALL chats (supergroup + owner DM),
 *      FCFS among waiters. It is CLOCK-BASED and NON-BLOCKING: a permit is
 *      granted on a timer, decoupled from whether the previous send's `fn`
 *      finished, so a slow/stuck send never head-of-line-blocks the others.
 *      This replaced the old per-chat priority token bucket: at ~1 send / 2 s
 *      Telegram never 429s under normal multi-topic use, and pure temporal
 *      FCFS (no priority classes) keeps cross-topic output in the order it
 *      was produced.
 *
 *   3. **`withRateLimitRetry`.** Keyed by **chatId**. Reactive: if Telegram
 *      still returns 429, sleep `retry_after + jitter` and retry once. A
 *      second 429 marks the chat blocked for the cooldown and surfaces a
 *      typed {@link RateLimitedError}. 429-state is per-chat because that's
 *      how Telegram returns it.
 *
 * The layers compose: `enqueueSend(key, fn)` chains behind the previous send
 * for the *same thread*, then waits the global pacer, then runs `fn` through
 * `withRateLimitRetry`. `withRateLimitRetry` stays exported for callers that
 * need the retry without the proactive pacer (e.g. boot admin / health-check
 * operations).
 */

/**
 * @description The global frequency gate: at most one send is released every
 * {@link globalSendIntervalMs} across ALL chats. Steady state ≈ 1 send / 2 s,
 * so Telegram's per-chat budget is never overrun under multi-topic streaming.
 */
export const globalSendIntervalMs = 2000;

/**
 * @description Default bound (ms) for {@link drainPendingSends}: how long the
 * graceful-shutdown flush waits for the per-thread send FIFOs to empty before
 * giving up. Sized well under the 10s shutdown watchdog so the later steps
 * (transient-frame sweep, update drain, `state.flush()`) keep their budgets.
 */
export const shutdownDrainMaxMs = 6000;

/**
 * @description How long into a stop a message of an agent's answer may still BEGIN to go out; the rest of the output flush waits for the
 * ones on their way. The bot cannot know whether a message it did not hear the end of is in the topic, so the next bot tells it again;
 * one that was not begun is told once. Short, because Telegram may take seconds to confirm (live 2026-12-26: 15 of 99 messages took 3 to
 * 7.2 s, most others under half a second).
 */
export const shutdownOutputStartMaxMs = 2000;

/**
 * @description How much text of answers a stop begins to send to one topic within {@link answerBurstWindowMs}, what began shortly before the
 * stop included: two messages of the longest Telegram takes. Without the pause of {@link globalSendIntervalMs} between them Telegram was slow
 * with the third long message in a row (live 2026-12-26: 7.4 s and over 7.2 s, two of two; at the usual pace the slow ones took 3.3 s at
 * most), which is longer than a stop waits. What is over the limit is left to the next bot, and all behind it.
 */
export const shutdownAnswerBurstMaxLength = 2 * 4096;

/** @description See {@link shutdownAnswerBurstMaxLength}: a message was slow when two others had begun in the 6 s before it. */
export const answerBurstWindowMs = 6000;

/** What a topic was sent of answers lately. */
interface TopicAnswers {
  begun: { atMs: number; length: number }[];
  /** A stop left a message to the next bot: nothing behind it may go out ahead of it. */
  isLeftToNextBot: boolean;
}

/**
 * @description Injectable clock + timer so timing tests can drive the pacer
 * deterministically with a fake clock instead of real-time sleeps.
 */
export interface PacerClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => void;
}

const realPacerClock: PacerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => { setTimeout(fn, ms); },
};

/**
 * @description Process-wide FCFS frequency gate. `acquire()` resolves when a
 * send permit is granted; permits are released one per {@link intervalMs},
 * granted to waiters in strict arrival order (FCFS).
 *
 * CLOCK-BASED + NON-BLOCKING by design: the "next permit" time advances on a
 * timer, never on the completion of a previous caller's send. A caller whose
 * `fn` hangs after `acquire()` therefore cannot delay any other waiter — there
 * is no head-of-line blocking through this gate.
 */
export class GlobalSendPacer {
  /** Waiters parked for a permit, resolved in FIFO (arrival) order. */
  private waiters = new AbortableFifo();
  /** Earliest clock time the next permit may be granted. */
  private nextAllowedAt = 0;
  /** A drain timer is already armed for the current waiter set. */
  private timerArmed = false;
  /** Generation token that makes overdue, logically replaced timers inert. */
  private timerGeneration = 0;
  /** Since when shutdown-drain mode is on: permits are granted immediately, no spacing. `null`: it is off. */
  private shutdownDrainStartedAtMs: number | null = null;
  /** By topic. */
  private answers = new Map<string, TopicAnswers>();

  constructor(
    private intervalMs: number,
    private clock: PacerClock = realPacerClock,
  ) {}

  /** How many sends are currently parked waiting for a permit. */
  getPendingCount(): number {
    return this.waiters.size;
  }

  /**
   * Flip the pacer into shutdown-drain mode: every parked waiter is released
   * NOW (in FIFO order) and every subsequent `acquire()` resolves immediately.
   * ONLY for the graceful-shutdown flush — during live operation the spacing is
   * what keeps Telegram from 429ing; `withRateLimitRetry` stays on every send
   * either way, so the small shutdown burst remains 429-safe. One-way: the
   * process is exiting, so there is no leave-drain path.
   */
  enterShutdownDrain(): void {
    this.shutdownDrainStartedAtMs ??= this.clock.now();
    this.invalidateDrainTimer();
    this.waiters.resolveAll();
  }

  checkIsShutdownDrain(): boolean {
    return this.shutdownDrainStartedAtMs !== null;
  }

  /**
   * A message of an agent's answer, or an edit that adds `length` to one, is about to be asked of Telegram: whether it may be. In a stop only in
   * the first {@link shutdownOutputStartMaxMs}, and up to {@link shutdownAnswerBurstMaxLength} per topic.
   */
  beginAnswer(topicId: string, length: number): boolean {
    const nowMs = this.clock.now();
    const topic = this.answers.get(topicId) ?? { begun: [], isLeftToNextBot: false };
    this.answers.set(topicId, topic);
    topic.begun = topic.begun.filter(({ atMs }) => nowMs - atMs < answerBurstWindowMs);
    if (this.shutdownDrainStartedAtMs !== null) {
      const burstLength = topic.begun.reduce((sum, begun) => sum + begun.length, length);
      const isStartOver = nowMs - this.shutdownDrainStartedAtMs >= shutdownOutputStartMaxMs;
      topic.isLeftToNextBot ||= isStartOver || burstLength > shutdownAnswerBurstMaxLength;
      if (topic.isLeftToNextBot) return false;
    }
    topic.begun.push({ atMs: nowMs, length });
    return true;
  }

  /**
   * Resolve when a send permit is granted. Fast path: when nobody is waiting
   * and the window is already open, grant immediately (so a send after a ≥
   * interval-long idle never eats a needless delay). Otherwise queue FIFO and
   * let the clock-driven drain grant it in turn.
   */
  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(getAbortError(signal));
    if (this.shutdownDrainStartedAtMs !== null) return Promise.resolve();
    const now = this.clock.now();
    if (this.waiters.size === 0 && now >= this.nextAllowedAt) {
      this.invalidateDrainTimer();
      this.nextAllowedAt = now + this.intervalMs;
      return Promise.resolve();
    }
    const waiter = this.waiters.wait(signal);
    this.armDrain();
    return waiter;
  }

  /** Arm a single timer to grant the head waiter when the window next opens. */
  private armDrain(): void {
    if (this.timerArmed || this.waiters.size === 0) return;
    const waitMs = Math.max(this.nextAllowedAt - this.clock.now(), 0);
    this.timerArmed = true;
    const timerGeneration = ++this.timerGeneration;
    this.clock.setTimeout(() => {
      if (timerGeneration !== this.timerGeneration) return;
      this.timerArmed = false;
      this.drainOne();
    }, Math.max(waitMs, 1));
  }

  /** Logically cancel an armed timer when the pacing window is replaced. */
  private invalidateDrainTimer(): void {
    if (!this.timerArmed) return;
    this.timerArmed = false;
    this.timerGeneration += 1;
  }

  /** Grant exactly one permit (the head waiter), advance the clock, re-arm. */
  private drainOne(): void {
    if (!this.waiters.resolveNext()) return;
    // Advance from whichever is later — the scheduled slot or NOW — so a late
    // timer never bunches two grants closer than the interval.
    this.nextAllowedAt = Math.max(this.nextAllowedAt, this.clock.now()) + this.intervalMs;
    if (this.waiters.size > 0) this.armDrain();
  }
}

/** The process-wide pacer. Swappable in tests via {@link __setGlobalPacerForTest}. */
let globalPacer = new GlobalSendPacer(globalSendIntervalMs, realPacerClock);

/**
 * @description Replace the process pacer with one releasing a send every `intervalMs` — called once at boot, before
 * the first send, with the `CHARNESS_TEST_TIMINGS` override of a test instance (`testTimings.ts`); production keeps
 * {@link globalSendIntervalMs}.
 */
export function configureGlobalSendInterval(intervalMs: number): void {
  globalPacer = new GlobalSendPacer(intervalMs, realPacerClock);
}

/**
 * @description Test-only seam: replace the process pacer with one on a
 * deterministic clock so `enqueueSend` integration tests run instantly instead
 * of waiting real 2 s windows. Never called in production.
 */
export function __setGlobalPacerForTest(pacer: GlobalSendPacer): void {
  globalPacer = pacer;
}

export const rateLimiterConstants = {
  globalSendIntervalMs,
} as const;

/**
 * @description The longest one Bot API call of a topic's send queue may take: a send, an edit, a pin, a delete. A call answers
 * in well under a second; the HTTP client's own bound is minutes (Telegraf waits 500 s for a response), and while one call
 * waits every later send of the topic waits behind it — the agent's answer and its question too. Past the deadline the call
 * is aborted and settles as {@link SendOutcomeUnknownError}. It covers the call only: the global pacer's wait and a 429's
 * retry-after wait are not counted. A file upload has its own bounds and opts out (`hasOperationDeadline: false`).
 */
export const telegramSendOperationDeadlineMs = 30_000;

/** The deadline in force: {@link telegramSendOperationDeadlineMs}, or a test instance's shorter one (`testTimings.ts`). */
let sendOperationDeadlineMs = telegramSendOperationDeadlineMs;

/** @description Set the send queue's per-call deadline — a test instance's `CHARNESS_TEST_TIMINGS` override, at boot. */
export function configureSendOperationDeadline(deadlineMs: number): void {
  sendOperationDeadlineMs = deadlineMs;
}

/**
 * @description A Bot API call of the send queue that did not answer within its deadline: it was aborted, but Telegram may have
 * received it and applied it — the message may or may not be in the topic. A caller must NOT send it again (that could post it
 * twice): it reports the outcome as unknown.
 */
export class SendOutcomeUnknownError extends Error {
  constructor(deadlineMs: number) {
    super(`the Bot API did not answer within ${deadlineMs} ms; the call was aborted and its outcome is unknown`);
    this.name = 'SendOutcomeUnknownError';
  }
}

export function checkIsSendOutcomeUnknownError(error: unknown): error is SendOutcomeUnknownError {
  return error instanceof SendOutcomeUnknownError;
}

/**
 * @description A message or edit of an agent's answer that a stop does not begin any more ({@link GlobalSendPacer.beginAnswer}): Telegram was
 * not asked, and the next bot tells the text.
 */
export class SendNotStartedError extends Error {
  constructor() {
    super('the bot is going away: nothing more of an answer is sent, the next start tells it');
    this.name = 'SendNotStartedError';
  }
}

export function checkIsSendNotStartedError(error: unknown): error is SendNotStartedError {
  return error instanceof SendNotStartedError;
}

/**
 * The abort signal of the send-queue call running in the current async context: the Bot API client passes it to its request
 * (`connectors/telegram/botApiConnection.ts`), so the deadline aborts the request itself, not just the wait for it.
 */
const sendOperationSignalStorage = new AsyncLocalStorage<AbortSignal>();

/** @description The abort signal of the send-queue call this code runs inside, `undefined` outside one. */
export function getSendOperationSignal(): AbortSignal | undefined {
  return sendOperationSignalStorage.getStore();
}

/** The conversation whose send runs in the current async context (see {@link runAsConversationSend}). */
const sendConversationStorage = new AsyncLocalStorage<SessionKey>();

/**
 * @description The conversation the send this code runs inside was made for, `undefined` outside one. The topic isolation's call gate
 * (`connectors/telegram/topicIsolationGate.ts`) places an edit, a delete or a pin by it: the Bot API call names a message only.
 */
export function getSendConversationKey(): SessionKey | undefined {
  return sendConversationStorage.getStore();
}

/** @description Run a Bot API call made for `key` outside the send queue (which does this itself), so {@link getSendConversationKey} names it. */
export function runAsConversationSend<T>(key: SessionKey, operation: () => Promise<T>): Promise<T> {
  return sendConversationStorage.run(key, operation);
}

/**
 * @description Run one call of the send queue with the deadline in force: it gets an abort signal (see
 * {@link getSendOperationSignal}) that fires at the deadline, and the call settles then as {@link SendOutcomeUnknownError} —
 * also when it ignores the signal, so the queue never waits past the deadline. A call that ignored the abort and SUCCEEDED
 * after its deadline is logged: its message landed after the topic gave up on it.
 */
function runWithSendOperationDeadline<T>(operation: () => Promise<T>): Promise<T> {
  const deadlineMs = sendOperationDeadlineMs;
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let isTimedOut = false;
    const timer = setTimeout(() => {
      isTimedOut = true;
      controller.abort();
      reject(new SendOutcomeUnknownError(deadlineMs));
    }, deadlineMs);
    const reportLateSuccess = (): void => {
      if (isTimedOut) console.warn(`[send] a Bot API call that had timed out after ${deadlineMs} ms succeeded later: its message landed after the topic gave up on it`);
    };
    let started: Promise<T>;
    try {
      started = sendOperationSignalStorage.run(controller.signal, operation);
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    started.then(
      (value) => {
        clearTimeout(timer);
        reportLateSuccess();
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        // After the deadline this changes nothing: the call already settled as outcome unknown (its abort ends here).
        reject(error);
      },
    );
  });
}

/**
 * @description Always-on per-chat outbound send-rate instrumentation
 * (plan 2026-06-24-rate-limit-429-metrics). Records every outbound send at the
 * single chokepoint ({@link enqueueSend}), so the rich 429 log line and the
 * periodic rate summary can characterise how hard each chat's channel is being
 * pushed. Bounded + best-effort — it never throws into the send hot path.
 */
const sendRateTracker = new SendRateTracker();

/**
 * @description Snapshot of one chat's recent outbound rate, for the periodic
 * summary in `bot.ts`. Returned together with the chat id by
 * {@link getActiveChatRateSummaries}.
 */
export interface ChatRateSummary {
  chatId: number;
  sentPerMin: number;
  peak10s: number;
}

/**
 * @description Per-chat outbound-rate snapshots for every chat with activity in
 * the rolling minute (silent chats omitted). The `bot.ts` periodic janitor logs
 * these as `[RateLimit] rate …` lines — see {@link formatRateSummaryLine}.
 */
export function getActiveChatRateSummaries(nowMs: number = Date.now()): ChatRateSummary[] {
  return sendRateTracker.getActiveChats(nowMs).map((chatId) => ({
    chatId,
    sentPerMin: sendRateTracker.getSendsPerMin(chatId, nowMs),
    peak10s: sendRateTracker.getPeakInSubWindow(chatId, undefined, nowMs),
  }));
}

/** Re-export the pure summary formatter so `bot.ts` has one import surface. */
export { formatRateSummaryLine };

/**
 * @description Per-thread FIFO of in-flight sends, keyed by serialised
 * `SessionKey` (`"<chatId>:<threadId>"`).
 *
 * The global pacer already spaces sends across the whole process; we
 * additionally chain sends within a single Telegram thread so
 * `bot.telegram.sendMessage` returns to callers in the order they were queued.
 * This preserves sequencing for operations that *do* depend on order (an
 * `editMessageText` after the `sendMessage` whose id it edits, a
 * `pinChatMessage` after the banner-send that produced the id) — but only
 * within one thread, where those dependencies actually live. Different threads
 * stay independent, so a slow send / 429 sleep in one thread never freezes the
 * others.
 */
const queues = new Map<string, Promise<unknown>>();

/**
 * @description Flip the process pacer into shutdown-drain mode (immediate
 * release, no 2s spacing). ONLY called from the graceful-shutdown output flush
 * — never during live operation, where the spacing is the 429 protection.
 * Sends drained in this mode still run through {@link withRateLimitRetry}.
 */
export function enterShutdownDrain(): void {
  globalPacer.enterShutdownDrain();
}

/** @description Whether the bot goes away: what it could not send of an answer is not tried again, the next bot tells it. */
export function checkIsShutdownDrain(): boolean {
  return globalPacer.checkIsShutdownDrain();
}

/** Verdict of {@link drainPendingSends}: did the FIFOs empty within the bound? */
export type ShutdownDrainVerdict = 'drained' | 'timeout';

/**
 * @description Resolve once every per-thread send FIFO is empty, or after
 * `maxWaitMs` — whichever comes first — reporting which. Pure bookkeeping over
 * the existing {@link queues} map: it awaits the current queue tails (which
 * never reject — `enqueueSend` tracks them settled-only) and loops, because a
 * send finishing may have chained a successor onto the same thread's queue.
 * Used by the graceful-shutdown flush after {@link enterShutdownDrain} so
 * already-enqueued output lands before the process exits.
 */
export async function drainPendingSends(
  maxWaitMs: number = shutdownDrainMaxMs,
): Promise<ShutdownDrainVerdict> {
  const deadline = Date.now() + maxWaitMs;
  while (queues.size > 0) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return 'timeout';
    const tails = [...queues.values()];
    const isTimedOut = await Promise.race([
      Promise.all(tails).then(() => false),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(true), remainingMs);
        timer.unref?.();
      }),
    ]);
    if (isTimedOut) return 'timeout';
    // The settled tails delete their map entries in `enqueueSend`'s `finally`,
    // which runs a microtask after the tracked promise resolves — yield one
    // macrotask so those deletes land before the emptiness re-check.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return 'drained';
}

interface RateLimitState {
  /** Timestamp (ms) when rate limit cooldown expires */
  blockedUntil: number;
}

const rateLimitStates = new Map<number, RateLimitState>();

function getRateLimitState(chatId: number): RateLimitState {
  let state = rateLimitStates.get(chatId);
  if (!state) {
    state = { blockedUntil: 0 };
    rateLimitStates.set(chatId, state);
  }
  return state;
}

/**
 * @description Check if a chat is currently rate-limited by Telegram.
 * Used by the output debounce to lengthen delays during cooldown.
 */
export function checkIsRateLimited(chatId: number): boolean {
  const state = getRateLimitState(chatId);
  return Date.now() < state.blockedUntil;
}

/** Get remaining cooldown time in ms, 0 if not limited. */
export function getRateLimitRemainingMs(chatId: number): number {
  const state = getRateLimitState(chatId);
  return Math.max(0, state.blockedUntil - Date.now());
}

interface TelegramErrorLike {
  response?: {
    error_code?: number;
    parameters?: {
      retry_after?: number;
    };
  };
}

/**
 * @name RateLimitedError
 * @description Thrown by {@link withRateLimitRetry} when a send still gets a
 * 429 *after* the single retry. Carries the chat id and the remaining cooldown
 * as a typed signal. The global pacer makes a sustained 429 essentially
 * impossible, so this no longer drives any redelivery re-arm — it stays a typed
 * error so a caller can recognise the 429 class if it ever surfaces.
 *
 * The original Telegram error payload is preserved on `response` so the
 * existing classifier helpers (`checkIsApiError`, `getErrorCode`,
 * `getErrorDescription`) keep working unchanged on this error.
 */
export class RateLimitedError extends Error {
  readonly response?: TelegramErrorLike['response'];

  constructor(
    readonly chatId: number,
    readonly retryAfterMs: number,
    original?: TelegramErrorLike,
  ) {
    super(`Telegram rate limit on chat ${chatId}, cooldown ${Math.ceil(retryAfterMs / 1000)}s`);
    this.name = 'RateLimitedError';
    this.response = original?.response;
  }
}

export function checkIsRateLimitedError(err: unknown): err is RateLimitedError {
  return err instanceof RateLimitedError;
}

function checkIsTelegramRateLimitError(err: unknown): err is TelegramErrorLike {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as TelegramErrorLike;
  return e.response?.error_code === 429;
}

/** Default cooldown when Telegram omits `retry_after` (mirrors {@link getRetryAfterMs}). */
const defaultRetryAfterSec = 30;

function getRetryAfterMs(err: TelegramErrorLike): number {
  const retryAfterSec = err.response?.parameters?.retry_after ?? defaultRetryAfterSec;
  // Add jitter: multiply by random factor 1.0–1.3 to avoid thundering herd
  const jitter = 1 + Math.random() * 0.3;
  return Math.ceil(retryAfterSec * 1000 * jitter);
}

/** The raw `retry_after` Telegram returned (seconds) — the value we log. */
function getRawRetryAfterSec(err: TelegramErrorLike): number {
  return err.response?.parameters?.retry_after ?? defaultRetryAfterSec;
}

/**
 * @description Emit the rich, greppable `[RateLimit] 429` instrumentation line
 * for one 429, gathering the measured send-rate (from the tracker) and the
 * global pacer's current queue depth. Best-effort: a failure to build the line
 * must never mask the 429 handling itself.
 */
function logRateLimit429(chatId: number, err: TelegramErrorLike, isAfterRetry: boolean): void {
  try {
    const line = formatRateLimit429Line({
      chatId,
      retryAfterSec: getRawRetryAfterSec(err),
      sentPerMin: sendRateTracker.getSendsPerMin(chatId),
      peak10s: sendRateTracker.getPeakInSubWindow(chatId),
      queuedSends: globalPacer.getPendingCount(),
      isAfterRetry,
    });
    if (isAfterRetry) console.error(line);
    else console.log(line);
  } catch { /* instrumentation must never break 429 handling */ }
}

/**
 * @description Wraps a Telegram API call with 429 retry-after handling.
 * On 429: waits the specified retry_after + jitter, retries once.
 * If second attempt also fails with 429: marks chat as rate-limited, throws.
 *
 * Most call sites should prefer {@link enqueueSend}, which runs `fn` through
 * the global pacer *and* `withRateLimitRetry`. Use this function directly only
 * when you must bypass the proactive pacer (e.g. admin / health-check
 * operations during boot).
 */
export async function withRateLimitRetry<T>(
  chatId: number,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw getAbortError(signal);
  const state = getRateLimitState(chatId);

  // If currently rate-limited, wait for cooldown
  const remainingMs = state.blockedUntil - Date.now();
  if (remainingMs > 0) {
    console.log(`[RateLimit] chat ${chatId} blocked for ${Math.ceil(remainingMs / 1000)}s, waiting...`);
    await sleep(remainingMs, signal);
  }

  try {
    if (signal?.aborted) throw getAbortError(signal);
    return await operation();
  } catch (err) {
    if (!checkIsTelegramRateLimitError(err)) throw err;

    const waitMs = getRetryAfterMs(err);
    state.blockedUntil = Date.now() + waitMs;
    logRateLimit429(chatId, err, /* isAfterRetry */ false);

    await sleep(waitMs, signal);

    // Single retry
    try {
      if (signal?.aborted) throw getAbortError(signal);
      const result = await operation();
      state.blockedUntil = 0;
      return result;
    } catch (retryErr) {
      if (checkIsTelegramRateLimitError(retryErr)) {
        const secondWaitMs = getRetryAfterMs(retryErr);
        state.blockedUntil = Date.now() + secondWaitMs;
        logRateLimit429(chatId, retryErr, /* isAfterRetry */ true);
        // Surface a typed error so a caller can recognise the 429 class. The
        // global pacer makes a sustained double-429 essentially impossible, so
        // this no longer re-arms any redelivery.
        throw new RateLimitedError(chatId, secondWaitMs, retryErr);
      }
      throw retryErr;
    }
  }
}

/**
 * @description A send for a conversation of another platform (Jira connector
 * plan J2b, R2): its operation never runs. Like a failed Telegram call it
 * rejects, so an awaiting caller takes its error path.
 */
export class ForeignKeySendRefusedError extends Error {
  constructor(key: SessionKey) {
    super(`Telegram send refused: ${key.platform} conversation ${key.space}/${key.thread} ${notTelegramChatPhrase}`);
    this.name = 'ForeignKeySendRefusedError';
  }
}

/** The second line behind the bot's per-primitive guards; logs once per entry point and conversation. */
const checkIsTelegramSendKey = createTelegramPrimitiveGuard();

/**
 * The refusal of a foreign key's send. A handler is attached before it is
 * returned, so a caller that fires and forgets it never raises an unhandled
 * rejection — which would end the whole process.
 */
function getForeignKeySendRefusal<T>(key: SessionKey): Promise<T> {
  const refusal = Promise.reject<T>(new ForeignKeySendRefusedError(key));
  refusal.catch(() => {});
  return refusal;
}

/**
 * @description The shared send tail both the paced and unpaced paths end in:
 * record the outbound send for the per-chat rate summary (best-effort — never
 * throws into the send path), then run `fn` through the reactive 429 retry.
 * Keeping it in one place stops {@link enqueueSend} and {@link sendUnpaced} from
 * drifting on 429-safety or instrumentation.
 */
function recordAndRetry<T>(
  key: SessionKey,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  // Record exactly one outbound send per logical send (best-effort
  // instrumentation — never let it break a send).
  const chatId = getTelegramChatId(key);
  try { sendRateTracker.recordSend(chatId); } catch { /* never throw into the send path */ }
  return withRateLimitRetry(chatId, () => runAsConversationSend(key, fn), signal);
}

/**
 * @description Send a Telegram operation OUTSIDE the global message pacer and
 * the per-thread FIFO — still 429-safe ({@link withRateLimitRetry}) and still
 * counted by {@link sendRateTracker}, but WITHOUT taking a
 * {@link globalSendIntervalMs} permit and WITHOUT chaining behind the thread's
 * other sends. Runs immediately.
 *
 * Reserved for the rare, non-output sends that must not consume the paced
 * message budget nor queue behind streaming agent output:
 *  - the typing indicator (`sendChatAction` — not a Telegram message, not
 *    subject to the flood limit, so pacing it just wastes ~60% of the budget);
 *  - the voice-transcript echo (the user's own input being acknowledged, which
 *    should surface ahead of queued agent output);
 *  - the «transcribing…» note of a voice message and ITS delete: the note must be
 *    gone before the echo goes out, so its delete cannot queue behind agent output.
 *
 * Do NOT route ordinary agent-output `sendMessage`s through this — that would
 * break the FCFS ordering the pacer guarantees.
 */
export function sendUnpaced<T>(
  key: SessionKey,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  // Not `async`, for the same reason as {@link enqueueSend}.
  if (!checkIsTelegramSendKey(key, 'sendUnpaced')) return getForeignKeySendRefusal(key);
  return sendTelegramUnpaced(key, fn, signal);
}

/** Async, so a synchronous throw on the way to the send still arrives as a rejection. */
async function sendTelegramUnpaced<T>(key: SessionKey, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return recordAndRetry(key, fn, signal);
}

/** Reject while queued, but never race a started operation's cleanup/result. */
function waitForQueuedExecution<T>(
  execution: Promise<T>,
  checkOperationStarted: () => boolean,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return execution;
  if (signal.aborted) return Promise.reject(getAbortError(signal));
  return new Promise((resolve, reject) => {
    const handleAbort = () => {
      if (!checkOperationStarted()) reject(getAbortError(signal));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    execution.then(
      (result) => {
        signal.removeEventListener('abort', handleAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener('abort', handleAbort);
        reject(error);
      },
    );
  });
}

/**
 * @description Send a Telegram operation through the per-thread FIFO queue, the
 * global send pacer, and per-chat 429 retry.
 *
 * - **Serialised per thread**: the next send for the same `SessionKey` only runs
 *   after this one settles (success or failure). Sends for *different* threads
 *   run concurrently, gated only by the global pacer.
 * - **Bounded**: each call settles within {@link telegramSendOperationDeadlineMs}
 *   (aborted, as {@link SendOutcomeUnknownError}), so one hung call never holds
 *   the thread's later sends.
 * - **Paced globally**: {@link GlobalSendPacer} releases ≤1 send /
 *   {@link globalSendIntervalMs} across all chats, FCFS. Permits are granted on
 *   a clock, so a slow send never blocks another thread's permit.
 * - **Retry on 429**: reactive backoff via {@link withRateLimitRetry}.
 *
 * Errors from the operation are returned to the caller (we don't swallow
 * them — only the queue tail is swallowed so a single failure doesn't poison
 * every subsequent send on that thread).
 *
 * @example
 *   await enqueueSend(key, () =>
 *     bot.telegram.sendMessage(key.chatId, text, { message_thread_id: key.threadId }));
 */
export function enqueueSend<T>(
  key: SessionKey,
  fn: () => Promise<T>,
  signal?: AbortSignal,
  options: EnqueueSendOptions = {},
): Promise<T> {
  // Not `async`: an async function would wrap the handled refusal in a NEW, unhandled promise.
  if (!checkIsTelegramSendKey(key, 'enqueueSend')) return getForeignKeySendRefusal(key);
  return enqueueTelegramSend(key, fn, signal, options);
}

/** @description How {@link enqueueSend} runs one call. */
export interface EnqueueSendOptions {
  /**
   * `false` exempts the call from {@link telegramSendOperationDeadlineMs}: a file upload, which may take long by its size and
   * bounds itself, both the upload (by its size and by each pause in its progress) and its wait for Telegram's answer
   * (`connectors/telegram/fileSendGateway.ts`). Default `true`.
   */
  hasOperationDeadline?: boolean;
  /**
   * For a message or edit of an agent's answer: how much text it adds to the topic. A stop may leave such a one to the next bot, which tells
   * it (`utils/shownAnswers.ts`): it is not begun then and rejects with {@link SendNotStartedError}. Decided right before Telegram is asked,
   * also after a 429's wait: a text may stand long behind a slow call of its topic. Absent: every other message, sent as long as the bot lives.
   */
  answerLength?: number;
}

async function enqueueTelegramSend<T>(
  key: SessionKey,
  fn: () => Promise<T>,
  signal: AbortSignal | undefined,
  options: EnqueueSendOptions,
): Promise<T> {
  if (signal?.aborted) throw getAbortError(signal);
  const queueKey = keyToString(key);
  const prev = queues.get(queueKey);
  let isOperationStarted = false;

  const exec = async (): Promise<T> => {
    await globalPacer.acquire(signal);
    return recordAndRetry(
      key,
      () => {
        if (options.answerLength !== undefined && !globalPacer.beginAnswer(queueKey, options.answerLength)) throw new SendNotStartedError();
        isOperationStarted = true;
        // Each attempt (a 429's retry is a second one) has its own deadline, so a hung call never holds the topic's queue.
        return options.hasOperationDeadline === false ? fn() : runWithSendOperationDeadline(fn);
      },
      signal,
    );
  };

  // Chain: wait for prev (ignore its errors), then run our exec.
  const execution: Promise<T> = (async () => {
    if (prev) {
      try { await prev; } catch { /* swallow predecessor errors */ }
    }
    if (signal?.aborted) throw getAbortError(signal);
    return exec();
  })();

  const tracked = execution.then(
    () => undefined,
    () => undefined,
  );
  queues.set(queueKey, tracked);
  void tracked.then(() => {
    if (queues.get(queueKey) === tracked) {
      queues.delete(queueKey);
    }
  });

  return waitForQueuedExecution(execution, () => isOperationStarted, signal);
}
