/**
 * @description Tells whether the updates that waited while the bot was down are handled — the question the topic status marks ask before
 * they write a name (an owner's rename made during the downtime must be learned first). Telegram answers a `getUpdates` at once when
 * updates wait, and holds the long poll open (Telegraf asks for 50 s) when none does. So «the first poll was answered and the dispatcher
 * — which queues what it brought — is empty» means they are handled, and a first poll still open after a short hold means NONE waited:
 * the marks must not stay held back for the whole poll. «No update is in flight» alone says nothing before the first poll returned, and
 * none between two batches.
 *
 * The withdrawal of unanswered questions asks more, at any time: whether what people wrote until a moment has come in. After a sleep of the
 * server or a network that was gone an open poll says nothing, it may hang for minutes: only a poll sent since then and ANSWERED does.
 */
import type { CallApiHost } from '../../outputTrace';

/**
 * How long the first `getUpdates` may stay unanswered before it counts as «nothing waited»: far more than a round trip to Telegram, far
 * less than the long poll's 50 s — ❓ would otherwise show that much later after every restart.
 */
export const firstPollHoldMs = 3_000;

/** How old the last answer to a long poll may be while Telegram counts as heard: a poll is held for 50 s and then answered, empty or not. */
export const longestPollSilenceMs = 180_000;

/** @name FirstUpdateBatchNote @description What {@link installFirstUpdateBatchNote} gives back. */
export interface FirstUpdateBatchNote {
  /**
   * Whether the updates that waited while the bot was down are handled: the first `getUpdates` was answered and `pendingUpdateCount`
   * (what the dispatcher still holds) is 0, or that first poll is still open after {@link firstPollHoldMs} — Telegram had nothing for it.
   */
  checkIsBacklogHandled: (pendingUpdateCount: number) => boolean;
  /** Whether a `getUpdates` sent at `sinceMs` or later was answered and nothing it brought is left to handle. */
  checkHasHeardSince: (sinceMs: number, pendingUpdateCount: number) => boolean;
  /** Whether a `getUpdates` was answered within the last {@link longestPollSilenceMs}. */
  checkIsHearing: () => boolean;
}

/** What the note reads the time from — a test's clock instead of the real one. */
export interface FirstUpdateBatchNoteOptions {
  getNowMs?: () => number;
  holdMs?: number;
}

/** @description Wrap `host.callApi` so the first `getUpdates` is noted — when it was sent and when it was answered; every call and every answer goes through untouched. */
export function installFirstUpdateBatchNote(host: CallApiHost, options: FirstUpdateBatchNoteOptions = {}): FirstUpdateBatchNote {
  const getNowMs = options.getNowMs ?? Date.now;
  const holdMs = options.holdMs ?? firstPollHoldMs;
  /** When the poll now open was sent; `null` while none is (a poll that failed leaves none: the next one starts its own hold). */
  let openPollSentAtMs: number | null = null;
  let lastAnswered: { sentAtMs: number; answeredAtMs: number } | null = null;
  const originalCallApi = host.callApi.bind(host);
  host.callApi = async (method, payload, callOptions) => {
    if (method !== 'getUpdates') return originalCallApi(method, payload, callOptions);
    const sentAtMs = getNowMs();
    openPollSentAtMs ??= sentAtMs;
    try {
      const answer = await originalCallApi(method, payload, callOptions);
      lastAnswered = { sentAtMs, answeredAtMs: getNowMs() };
      return answer;
    } finally {
      openPollSentAtMs = null;
    }
  };
  return {
    checkIsBacklogHandled: (pendingUpdateCount) => {
      if (lastAnswered !== null) return pendingUpdateCount === 0;
      return openPollSentAtMs !== null && getNowMs() - openPollSentAtMs >= holdMs;
    },
    checkHasHeardSince: (sinceMs, pendingUpdateCount) => lastAnswered !== null && lastAnswered.sentAtMs >= sinceMs && pendingUpdateCount === 0,
    checkIsHearing: () => lastAnswered !== null && getNowMs() - lastAnswered.answeredAtMs <= longestPollSilenceMs,
  };
}
