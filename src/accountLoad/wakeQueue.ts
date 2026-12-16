import { keyToString, type SessionKey } from '../sessionKey';
import { planWakeAdmission, wakeQueueTickMs, wakeSpacingMs, wakeWaitNoticeAfterMs } from './wakeAdmission';

/**
 * @description The wake queue (plan `2026-12-14-account-load-and-context-caps` B): ONE gate every cold wake the bot starts of a
 * sleeping Claude conversation awaits before it resumes anything — a limit wait's resume, a scheduled run, the lost-work note, the
 * wake-up engine's reminders, an account wait's release. It admits at most one cold wake per account per {@link wakeSpacingMs}, the
 * higher priority first, then the oldest, on an account that can take it (`wakeAdmission.ts`); several accounts admit in parallel, so
 * a reset never wakes a herd that re-reads all its contexts in the same minute. In memory: the callers re-enter it after a restart (a
 * restored limit wait's kick, a persisted account wait, a boot's restart wake), and it admits nothing until {@link WakeQueue.open}, so
 * the oldest still goes first. The decisions are `wakeAdmission.ts`'s; this is their clock, their waiters and their timers.
 */

/** How a wait for a slot ended: admitted on an account, let go without one (the conversation is live now, or nothing is left to wake), or cancelled. */
export type WakeSlotOutcome = { kind: 'admitted'; account: string } | { kind: 'goNow' } | { kind: 'cancelled' };

/**
 * @name WakeQueueConversation
 * @description What a pass reads of one waiting conversation, afresh each time: `isGoNow` — it needs no slot any more (a person woke it,
 * it was released, it is not on a Claude backend now); its priority rank; the accounts it may be admitted on, best first.
 */
export interface WakeQueueConversation {
  isGoNow: boolean;
  rank: number;
  candidates: readonly string[];
}

/**
 * @name WakeQueueDeps
 * @description The queue's ports. `readConversation` answers for one waiting conversation (`targetAccount`: the account its wake is aimed
 * at, `null` = its own). `getNextAccountChangeAtMs` names the earliest instant an account the queue may wait on comes back (a limit mark
 * that ends), so a pass runs then. `onAdmitted` runs as a wake is let go on an account (the admission log), `onWaitNotice` once a wake has
 * waited {@link wakeWaitNoticeAfterMs} and again whenever its count ahead changes, `onWaitEnded` when a wake that had a notice leaves.
 * The windows and the timer are injectable for tests.
 */
export interface WakeQueueDeps {
  now: () => number;
  readConversation: (key: SessionKey, targetAccount: string | null) => WakeQueueConversation;
  getNextAccountChangeAtMs: () => number | null;
  onAdmitted: (key: SessionKey, account: string, waitedMs: number) => void;
  onWaitNotice?: (key: SessionKey, aheadCount: number) => void;
  onWaitEnded?: (key: SessionKey) => void;
  spacingMs?: number;
  tickMs?: number;
  noticeAfterMs?: number;
  /** Arm a timer; returns its cancel. Default: an unref'd `setTimeout`. */
  setTimer?: (run: () => void, delayMs: number) => () => void;
}

/** @name WakeQueueEnqueueOptions @description `heldSinceMs` — when the wake was due (its place in the order); `targetAccount` — the account a limit wait was aimed at, absent for the conversation's own. */
export interface WakeQueueEnqueueOptions {
  heldSinceMs: number;
  targetAccount?: string;
}

export interface WakeQueue {
  /** Wait for the conversation's slot. One entry per conversation: a second wake of it joins the first and takes the same outcome. */
  enqueue: (key: SessionKey, options: WakeQueueEnqueueOptions) => Promise<WakeSlotOutcome>;
  /** End the conversation's wait: every waiter gets `cancelled`. Nothing when it does not wait. */
  cancel: (key: SessionKey) => void;
  /** Whether the conversation waits for its slot now. */
  has: (key: SessionKey) => boolean;
  /** Run a pass soon (something that may admit a wake changed: a usage poll, a mark cleared, an account usable again). */
  requestPass: () => void;
  /** Start admitting, `settleMs` from now; until then the wakes only join. */
  open: (settleMs: number) => void;
  /** Cancel the timers (a test's end, a shutdown). The waiters stay. */
  stop: () => void;
}

interface QueueEntry {
  key: SessionKey;
  heldSinceMs: number;
  targetAccount: string | null;
  enqueuedAtMs: number;
  resolvers: Array<(outcome: WakeSlotOutcome) => void>;
  /** The count ahead the topic's line shows; `null` while it shows none. */
  noticedAheadCount: number | null;
}

function setUnrefTimer(run: () => void, delayMs: number): () => void {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

export function createWakeQueue(deps: WakeQueueDeps): WakeQueue {
  const spacingMs = deps.spacingMs ?? wakeSpacingMs;
  const tickMs = deps.tickMs ?? wakeQueueTickMs;
  const noticeAfterMs = deps.noticeAfterMs ?? wakeWaitNoticeAfterMs;
  const setTimer = deps.setTimer ?? setUnrefTimer;
  const entries = new Map<string, QueueEntry>();
  /** When each account last admitted a cold wake (memory only: a restart admits at once). */
  const lastAdmittedAtMs = new Map<string, number>();
  let isOpen = false;
  let isPassing = false;
  let isPassRequested = false;
  let cancelPassTimer: (() => void) | null = null;
  let cancelOpenTimer: (() => void) | null = null;

  function settle(entry: QueueEntry, outcome: WakeSlotOutcome): void {
    const k = keyToString(entry.key);
    if (entries.get(k) !== entry) return;
    entries.delete(k);
    if (entry.noticedAheadCount !== null) deps.onWaitEnded?.(entry.key);
    for (const resolve of entry.resolvers) resolve(outcome);
  }

  function armNextPass(nextSpacingEndMs: number | null): void {
    cancelPassTimer?.();
    cancelPassTimer = null;
    if (entries.size === 0) return;
    const nowMs = deps.now();
    const candidates = [nowMs + tickMs, nextSpacingEndMs, deps.getNextAccountChangeAtMs()].filter((atMs): atMs is number => atMs !== null && atMs > nowMs);
    cancelPassTimer = setTimer(() => {
      cancelPassTimer = null;
      runPass();
    }, Math.min(...candidates) - nowMs);
  }

  function runPassOnce(): void {
    const nowMs = deps.now();
    const wakes = [];
    for (const [k, entry] of [...entries]) {
      const conversation = deps.readConversation(entry.key, entry.targetAccount);
      if (conversation.isGoNow) {
        settle(entry, { kind: 'goNow' });
        continue;
      }
      wakes.push({ key: k, heldSinceMs: entry.heldSinceMs, rank: conversation.rank, candidates: conversation.candidates });
    }
    const plan = planWakeAdmission({ wakes, lastAdmittedAtMs, nowMs, spacingMs });
    for (const { key: k, account } of plan.admissions) {
      const entry = entries.get(k);
      if (!entry) continue;
      lastAdmittedAtMs.set(account, nowMs);
      deps.onAdmitted(entry.key, account, nowMs - entry.heldSinceMs);
      settle(entry, { kind: 'admitted', account });
    }
    for (const { key: k, aheadCount } of plan.waiting) {
      const entry = entries.get(k);
      if (!entry || nowMs - entry.enqueuedAtMs < noticeAfterMs || entry.noticedAheadCount === aheadCount) continue;
      entry.noticedAheadCount = aheadCount;
      deps.onWaitNotice?.(entry.key, aheadCount);
    }
    armNextPass(plan.nextSpacingEndMs);
  }

  /** One pass at a time; a request during a pass runs one more right after it (an `onAdmitted` may enqueue or cancel). */
  function runPass(): void {
    if (!isOpen) return;
    if (isPassing) {
      isPassRequested = true;
      return;
    }
    isPassing = true;
    try {
      do {
        isPassRequested = false;
        runPassOnce();
      } while (isPassRequested);
    } finally {
      isPassing = false;
    }
  }

  return {
    enqueue: (key, options) => new Promise<WakeSlotOutcome>((resolve) => {
      const k = keyToString(key);
      const existing = entries.get(k);
      if (existing) {
        existing.heldSinceMs = Math.min(existing.heldSinceMs, options.heldSinceMs);
        existing.targetAccount ??= options.targetAccount ?? null;
        existing.resolvers.push(resolve);
      } else {
        entries.set(k, {
          key,
          heldSinceMs: options.heldSinceMs,
          targetAccount: options.targetAccount ?? null,
          enqueuedAtMs: deps.now(),
          resolvers: [resolve],
          noticedAheadCount: null,
        });
      }
      runPass();
    }),
    cancel: (key) => {
      const entry = entries.get(keyToString(key));
      if (entry) settle(entry, { kind: 'cancelled' });
    },
    has: (key) => entries.has(keyToString(key)),
    requestPass: () => { runPass(); },
    open: (settleMs) => {
      cancelOpenTimer?.();
      cancelOpenTimer = setTimer(() => {
        cancelOpenTimer = null;
        isOpen = true;
        runPass();
      }, settleMs);
    },
    stop: () => {
      cancelPassTimer?.();
      cancelOpenTimer?.();
      cancelPassTimer = null;
      cancelOpenTimer = null;
    },
  };
}
