import { keyToString, tryKeyFromString, type SessionKey } from '../sessionKey';
import type { RequestLedger } from '../requests/requestLedger';
import type { OpenRequestState } from '../requests/types';
import type { LimitHeldPrompt } from '../utils/limitHeldPrompts';
import type { HeldPromptsClaim, LimitHeldPromptQueue } from '../utils/limitHeldPromptQueue';
import { checkIsSlotHoldingOrigin, type TaskAgentSlots, type TaskPauseEnd, type TaskPauseStart } from './taskAgentSlots';
import type { TaskPauseReason } from './types';

/**
 * @description The life of a task PAUSE (S4b): a working tracker conversation paused so another issue can take its task-agent slot
 * (`taskAgentSlots.ts` decides it and writes the marks and places in one step; `priorityPause.ts` picks the victim). From there, over
 * ports so every path runs in a test:
 *
 *  - the WIND-DOWN: the 5-min timer armed at every pause; with a turn running the agent is told inside it to reach a safe point and end
 *    the turn (`offerInTurnNotice`); a turn still running when the timer fires is interrupted as `/sleep` interrupts one (its requests
 *    stay open and paused); once no turn runs, the STOP step — a context above 200 000 tokens compacted once, then the forced stop
 *    (`compactAndStop`) — and an armed retry that is not a usage-limit wait cancelled; the pause's comment on the issue, retried at the
 *    next polls while it did not land (up to {@link taskPauseNoticeTryLimit} tries per process);
 *  - the RESUME, when its place reaches a free slot: the wind-down cancelled (a stop already running finishes first), the flags lifted
 *    and `resumedAt` stamped in one flushed step, then ONE continue prompt (`isResumePromptPending` until it is written: the engine
 *    decides nothing and every post is held for it) — or, with a limit or account wait armed, no prompt: the pause note rides the wait's
 *    own resume as a held item;
 *  - the LIFT for a newer request of the issue (it IS the resume: lifted before the request is created; its prompt carries what was held);
 *  - the END without a resume (the issue no longer handed, or every paused request closed by itself): the flags cleared, the paused
 *    requests closed `cancelled` (cancel path), and everything held released to its own path, in held order;
 *  - the BOOT: each half state a restart can leave, put right; a live paused process is decided once its downtime is replayed, and its
 *    wind-down gets only what is left of its 5 minutes, counted from the pause (a restart never grants them again).
 *
 * Nothing wakes a paused conversation but its resume: the hold (`LimitHeldPromptQueue`) keeps every post for it, and the wake-up rules
 * read a paused request as stopped (`checkIsWakingStopped`).
 */

/** How long a paused conversation's running turn may go on before it is interrupted. */
export const taskPauseWindDownMs = 5 * 60 * 1000;
/** A paused conversation whose context is above this is compacted once before its stop. */
export const taskPauseCompactionThresholdTokens = 200_000;
/** How many times one process tries the pause's comment before it gives up (a restart gives as many more). */
export const taskPauseNoticeTryLimit = 5;
/** How often a paused conversation whose turn (or start) still runs is looked at again for its stop. */
export const taskPauseStopRecheckMs = 5_000;

/**
 * @name TaskPauseContinuePrompt
 * @description The resume's one continue prompt as built: its text and the requests whose own prompts it carries (their words, never
 * taken in, are owed an answer).
 */
export interface TaskPauseContinuePrompt {
  text: string;
  carriedRequestIds: readonly string[];
}

/** @name TaskPausePorts @description What the pause acts through (`bot.ts` wires them). */
export interface TaskPausePorts {
  ledger: Pick<RequestLedger, 'listOpenRequests' | 'listOpenRequestsOf' | 'updateOpenRequestsOfSync' | 'closeRequest'>;
  slots: Pick<TaskAgentSlots, 'getPausePlace' | 'updatePausePlace' | 'noteStarted' | 'restorePausePlace' | 'cancelPause' | 'listPausePlaces'>;
  /** Save `state.json` now; a failure is logged by the pause, never undoing a step. */
  flush: () => Promise<void>;
  held: Pick<LimitHeldPromptQueue, 'takePauseItems' | 'addPauseItem' | 'claimPauseItems' | 'listPauseItems'>;
  /** The conversations that hold prompts (a limit wait's or a pause's), for the boot's release of pause items nothing holds any more. */
  listConversationsWithHeldPrompts: () => SessionKey[];
  /** A turn runs in the conversation, or a session start is under way, or input waits unread: no stop yet. */
  checkIsTurnRunning: (key: SessionKey) => boolean;
  /** The conversation's process is live (adopted at a boot, say). */
  checkIsProcessLive: (key: SessionKey) => boolean;
  /**
   * Interrupt the running turn as `/sleep` does (a question it waits on rejected, then the interrupt) — never as `/esc`. Settles within a
   * bound: the stop waits for it.
   */
  interruptTurn: (key: SessionKey) => Promise<void>;
  /** Tell the agent inside its running turn: Claude through the mid-turn inbox, OpenCode a queued prompt, tmux an interrupt. */
  offerInTurnNotice: (key: SessionKey, text: string) => Promise<void>;
  /** Take an unread in-turn notice back (its turn ended, the process stopped, the pause ended). */
  withdrawInTurnNotice: (key: SessionKey) => void;
  /** The stop step: compaction above the threshold, then the forced stop. */
  compactAndStop: (key: SessionKey) => Promise<void>;
  /**
   * Resolves once the process adopted at this boot replayed what it wrote while the bot was down (bounded; at once when nothing was
   * adopted): a turn it ran meanwhile, a background task it reported. The boot decides a live paused conversation's wind-down only then.
   */
  awaitAdoptReplay: (key: SessionKey) => Promise<void>;
  /** Cancel an armed API-error retry that is not a usage-limit wait, as `/sleep` cancels it. */
  cancelNonLimitRetry: (key: SessionKey) => void;
  /** A usage-limit wait or an account wait is armed for the conversation: its own resume carries the pause note. */
  checkIsWaitArmed: (key: SessionKey) => boolean;
  /** The pause's comment on the issue (`reason` names why); `true` when it landed. Never rejects. */
  postNotice: (key: SessionKey, reason: TaskPauseReason) => Promise<boolean>;
  /** The one text the in-turn notice says. */
  buildInTurnNotice: (key: SessionKey) => string;
  /** The pause note a limit or account wait's resume carries when the resume lands in it. */
  buildPauseNote: (key: SessionKey) => string;
  /** The continue prompt of a resume: names the requests open now, carries `items` (what was held) under their own header. */
  buildContinuePrompt: (key: SessionKey, items: readonly LimitHeldPrompt[]) => TaskPauseContinuePrompt;
  /** A bot wake waits for its account's turn in the wake queue (S2's gate); resolves once admitted or cancelled. */
  awaitBotWakeSlot: (key: SessionKey) => Promise<void>;
  /** End the conversation's wait in the wake queue (a person's word came). */
  cancelBotWakeWait: (key: SessionKey) => void;
  /** Ensure a session for the continue prompt (`isPersonWake`: S3's person account choice, the cold wake logged as a person's); `true` when one is up. */
  ensureSession: (key: SessionKey, isPersonWake: boolean) => Promise<boolean>;
  /** Write the continue prompt (through the startup buffer when a start is under way) and watch its turn; `true` once it reached the session. */
  deliverContinuePrompt: (key: SessionKey, prompt: TaskPauseContinuePrompt) => Promise<boolean>;
  /** Release one held item to its own path, as if it had never been held. Never rejects. */
  releaseHeldItem: (key: SessionKey, item: LimitHeldPrompt) => Promise<void>;
  /** The pause holds the conversation no more: what is kept for it since OpenCode was not ready (`openCodeHold.ts`) goes on. Never throws. */
  handOnKeptPrompts: (key: SessionKey) => void;
  windDownMs?: number;
  stopRecheckMs?: number;
  now?: () => number;
}

/** One paused conversation's wind-down, in memory. */
interface WindDown {
  timer: NodeJS.Timeout | null;
  recheckTimer: NodeJS.Timeout | null;
  /** The stop step under way. */
  stopping: Promise<void> | null;
  isStopDone: boolean;
  /** The wind-down's 5 minutes ran out: a recheck that finds a turn running no longer waits for it, it goes to the interrupt. */
  isWindDownOver: boolean;
  /** The wind-down's interrupt is awaited: nothing interrupts again, and the running call arms the final recheck once its await ends. */
  isInterrupting: boolean;
  /** The wind-down ran out and interrupted the turn: the next recheck stops the process whether or not the turn still runs. */
  isInterrupted: boolean;
}

/** A continue prompt on its way: `isPersonWake` turns true when a person's word is held for it meanwhile. */
interface ContinuePromptRun {
  isPersonWake: boolean;
}

/** Held kinds that carry a person's words: a resume that carries one is a person's wake (outside the wake queue). */
const personHeldKinds: ReadonlySet<string> = new Set(['update', 'request']);

function logFailure(what: string, error: unknown): void {
  console.warn(`[tasks] ${what}: ${error instanceof Error ? error.message : String(error)}`);
}

export class TaskPause {
  private readonly windDowns = new Map<string, WindDown>();
  /** Per conversation, how many times this process tried the pause's comment. */
  private readonly noticeTryCounts = new Map<string, number>();
  private readonly noticesInFlight = new Set<string>();
  private readonly continuePrompts = new Map<string, ContinuePromptRun>();
  /** Per conversation, who waits for its pause to be lifted ({@link awaitPauseLifted}). */
  private readonly liftWaiters = new Map<string, Array<() => void>>();
  private readonly now: () => number;

  constructor(private readonly ports: TaskPausePorts) {
    this.now = ports.now ?? Date.now;
  }

  /** @description Whether a request of `key`'s conversation is paused now. */
  checkIsPaused(key: SessionKey): boolean {
    return this.ports.ledger.listOpenRequestsOf(key).some((request) => request.isPriorityPaused === true);
  }

  /** @description Whether the pause holds `key`'s conversation: paused, or its resume's continue prompt is not written yet. */
  checkIsHolding(key: SessionKey): boolean {
    return this.ports.ledger.listOpenRequestsOf(key).some((request) => request.isPriorityPaused === true || request.isResumePromptPending === true);
  }

  /** @description Whether `key`'s resume's continue prompt is not written yet (the engine decides nothing for it meanwhile). */
  checkIsResumePromptPending(key: SessionKey): boolean {
    return this.ports.ledger.listOpenRequestsOf(key).some((request) => request.isResumePromptPending === true);
  }

  /**
   * @description Resolves once `key`'s conversation is not paused (at once when it is not): a limit wait's kick and S2's wake gate wait
   * here, so nothing wakes a paused conversation but its resume.
   */
  awaitPauseLifted(key: SessionKey): Promise<void> {
    if (!this.checkIsPaused(key)) return Promise.resolve();
    const conversationKey = keyToString(key);
    return new Promise((resolve) => {
      const waiters = this.liftWaiters.get(conversationKey) ?? [];
      waiters.push(resolve);
      this.liftWaiters.set(conversationKey, waiters);
    });
  }

  /** The pause of `key` is lifted (a resume, a lift, an end): whoever waited for it goes on. */
  private notePauseLifted(key: SessionKey): void {
    const conversationKey = keyToString(key);
    const waiters = this.liftWaiters.get(conversationKey) ?? [];
    this.liftWaiters.delete(conversationKey);
    for (const resolve of waiters) resolve();
  }

  /**
   * @description A pause landed on `key` (its marks and places are written): the 5-min timer, then — with a turn running — the notice
   * into it, else the stop step at once; last the comment. Each part logged on failure, none undoing the pause or the grant.
   */
  noteConversationPaused(key: SessionKey, pause: TaskPauseStart): void {
    const conversationKey = keyToString(key);
    const windDown = this.getWindDown(conversationKey);
    this.armWindDownTimer(key, windDown);
    if (this.ports.checkIsTurnRunning(key)) {
      void this.ports.offerInTurnNotice(key, this.ports.buildInTurnNotice(key)).catch((error: unknown) => logFailure(`the in-turn notice of the pause of ${conversationKey} failed`, error));
      this.armStopRecheck(key, windDown);
    } else {
      this.startStopStep(key);
    }
    void this.postNoticeOnce(key, pause.reason);
  }

  /**
   * @description `key`'s turn ended: a paused conversation goes on to its stop step at the next recheck, not in the turn end's own tick —
   * the CLI reports a background task the turn left running only AFTER the turn's result, and the stop step must see it (with such work
   * the forced stop comes first).
   */
  noteTurnEnded(key: SessionKey): void {
    const windDown = this.windDowns.get(keyToString(key));
    if (windDown === undefined || windDown.isStopDone || windDown.stopping !== null || !this.checkIsPaused(key)) return;
    this.armStopRecheck(key, windDown);
  }

  /** @description Every pause place whose comment did not land is tried again, while it has tries left (a poll calls it). */
  retryPendingNotices(): void {
    for (const place of this.ports.slots.listPausePlaces()) {
      if (place.isNoticePending !== true) continue;
      const key = tryKeyFromString(place.conversationKey);
      if (key === null || this.noticesInFlight.has(place.conversationKey)) continue;
      if ((this.noticeTryCounts.get(place.conversationKey) ?? 0) >= taskPauseNoticeTryLimit) continue;
      void this.postNoticeOnce(key, place.pauseReason ?? 'top');
    }
  }

  /**
   * @description `key`'s pause place reached a free slot in a poll that found its issue handed: resume it in its own conversation (see the
   * module). Resolves once the step is written; the continue prompt goes on its own.
   */
  async resume(key: SessionKey): Promise<void> {
    const conversationKey = keyToString(key);
    await this.cancelWindDown(key);
    const isWaitArmed = this.ports.checkIsWaitArmed(key);
    const resumedAt = this.now();
    this.ports.ledger.updateOpenRequestsOfSync(key, () => ({
      isPriorityPaused: undefined,
      pausedAt: undefined,
      resumedAt,
      ...(isWaitArmed ? {} : { isResumePromptPending: true as const }),
    }));
    this.ports.slots.noteStarted(key);
    if (isWaitArmed) this.ports.held.addPauseItem(key, this.ports.buildPauseNote(key), { kind: 'note' });
    else this.ports.cancelNonLimitRetry(key);
    await this.flushOrWarn(`the resume of ${conversationKey}`);
    console.log(`[tasks] ${conversationKey} resumed${isWaitArmed ? ' into its armed wait: the wait\'s own resume carries the pause note' : ''}`);
    this.notePauseLifted(key);
    // The continue prompt still holds the conversation; its end hands them on.
    if (isWaitArmed) this.ports.handOnKeptPrompts(key);
    else void this.sendContinuePrompt(key);
  }

  /**
   * @description A new request that takes a slot is about to open in `key`'s conversation (a newer hand-over, a comment's or a mention's
   * request granted at the place's turn): it IS the resume — every pause lifted first (one flushed step), the wind-down cancelled; what
   * was held rides its prompt. Nothing when it is not paused.
   */
  async liftForNewRequest(key: SessionKey): Promise<void> {
    if (!this.checkIsPaused(key)) return;
    await this.cancelWindDown(key);
    const resumedAt = this.now();
    this.ports.ledger.updateOpenRequestsOfSync(key, (request) => (request.isPriorityPaused === true ? { isPriorityPaused: undefined, pausedAt: undefined, resumedAt } : null));
    await this.flushOrWarn(`the lift of the pause of ${keyToString(key)}`);
    console.log(`[tasks] ${keyToString(key)} resumed by a new request of its issue`);
    this.notePauseLifted(key);
    this.ports.handOnKeptPrompts(key);
  }

  /**
   * @description A pause place went without a resume ({@link TaskPauseEnd}): the wind-down cancelled, the flags cleared (one flushed
   * step), the paused requests closed `cancelled` on the cancel path, then every held item released to its own path, in held order.
   */
  async end(key: SessionKey, end: TaskPauseEnd): Promise<void> {
    const conversationKey = keyToString(key);
    await this.cancelWindDown(key);
    this.ports.ledger.updateOpenRequestsOfSync(key, (request) => (request.isPriorityPaused === true || request.isResumePromptPending === true
      ? { isPriorityPaused: undefined, pausedAt: undefined, isResumePromptPending: undefined }
      : null));
    await this.flushOrWarn(`the end of the pause of ${conversationKey}`);
    this.notePauseLifted(key);
    if (end.isCancelled) {
      for (const requestId of end.pausedRequestIds) {
        await this.ports.ledger.closeRequest(requestId, 'cancelled').catch((error: unknown) => logFailure(`closing the paused request ${requestId}`, error));
      }
    }
    await this.releaseHeldItems(key);
    this.ports.handOnKeptPrompts(key);
  }

  /**
   * @description A person's word was held for `key` while its resume's continue prompt waits in the wake queue: it goes at once, as a
   * person's wake (the queue never holds a person's message back).
   */
  notePersonWordHeld(key: SessionKey): void {
    const run = this.continuePrompts.get(keyToString(key));
    if (run === undefined || run.isPersonWake) return;
    run.isPersonWake = true;
    this.ports.cancelBotWakeWait(key);
  }

  /** @description The boot's checks, run after the retries are restored and before the connectors poll (see the module). */
  async restoreAtBoot(): Promise<void> {
    const byConversation = new Map<string, { key: SessionKey; requests: OpenRequestState[] }>();
    for (const { key, request } of this.ports.ledger.listOpenRequests()) {
      const entry = byConversation.get(keyToString(key)) ?? { key, requests: [] };
      entry.requests.push(request);
      byConversation.set(keyToString(key), entry);
    }
    for (const [conversationKey, { key, requests }] of byConversation) {
      const pausedSlotHolding = requests.filter((request) => request.isPriorityPaused === true && checkIsSlotHoldingOrigin(request.origin) && !request.isWakeStopped);
      const place = this.ports.slots.getPausePlace(key);
      if (pausedSlotHolding.length > 0 && place === undefined) {
        this.ports.slots.restorePausePlace(key, pausedSlotHolding.map((request) => request.id), 'top');
        console.warn(`[tasks] ${conversationKey}: paused requests ${pausedSlotHolding.map((request) => request.id).join(', ')} had no pause place at boot; it is back at the head of its rank`);
      } else if (pausedSlotHolding.length === 0 && place === undefined && requests.some((request) => request.isPriorityPaused === true)) {
        this.ports.ledger.updateOpenRequestsOfSync(key, (request) => (request.isPriorityPaused === true ? { isPriorityPaused: undefined, pausedAt: undefined } : null));
        console.warn(`[tasks] ${conversationKey}: an answer-only request was marked paused with no pause place at boot; the mark is cleared`);
      }
    }
    for (const place of this.ports.slots.listPausePlaces()) {
      const key = tryKeyFromString(place.conversationKey);
      if (key === null) continue;
      const markedIds = new Set(this.ports.ledger.listOpenRequestsOf(key).filter((request) => request.isPriorityPaused === true).map((request) => request.id));
      if ((place.pausedRequestIds ?? []).some((id) => markedIds.has(id))) continue;
      console.warn(`[tasks] ${place.conversationKey}: its pause place names no paused request at boot; it is dropped`);
      this.ports.slots.cancelPause(key, false);
    }
    await this.flushOrWarn('the boot\'s pause checks');
    for (const { key } of byConversation.values()) {
      if (this.checkIsPaused(key)) {
        this.ports.cancelNonLimitRetry(key);
        void this.restoreWindDownAtBoot(key);
      }
      if (!this.checkIsResumePromptPending(key)) continue;
      if (this.ports.checkIsWaitArmed(key)) {
        this.ports.held.addPauseItem(key, this.ports.buildPauseNote(key), { kind: 'note' });
        await this.clearResumePromptMark(key);
      } else {
        void this.sendContinuePrompt(key);
      }
    }
    for (const key of this.ports.listConversationsWithHeldPrompts()) {
      if (this.checkIsHolding(key) || this.ports.checkIsWaitArmed(key) || this.ports.slots.getPausePlace(key) !== undefined) continue;
      if (this.ports.held.listPauseItems(key).length === 0) continue;
      console.log(`[tasks] ${keyToString(key)}: prompts held over a pause that is over; released to their own paths`);
      void this.releaseHeldItems(key);
    }
  }

  /**
   * A live paused process found at boot, decided once its adopted process replayed the downtime (a turn the CLI ran meanwhile, a background
   * task it reported — the stop step must see them): a turn running gets what is left of the wind-down, counted from the pause (none left:
   * the wind-down is over at once), with the notice while time is left; no turn running — its stop. A stopped one is left as it is.
   */
  private async restoreWindDownAtBoot(key: SessionKey): Promise<void> {
    const conversationKey = keyToString(key);
    await this.ports.awaitAdoptReplay(key).catch((error: unknown) => logFailure(`waiting for the downtime replay of the paused ${conversationKey}`, error));
    // A resume, a lift or an end during the wait left nothing to decide; a pause noted meanwhile armed its own wind-down.
    if (!this.checkIsPaused(key) || this.windDowns.has(conversationKey) || !this.ports.checkIsProcessLive(key)) return;
    const windDown = this.getWindDown(conversationKey);
    if (!this.ports.checkIsTurnRunning(key)) {
      this.startStopStep(key);
      return;
    }
    const windDownLeftMs = this.getWindDownLeftMs(key);
    if (windDownLeftMs === 0) {
      console.log(`[tasks] ${conversationKey} paused: its wind-down ran out during the restart`);
      void this.handleWindDownElapsed(key, windDown);
      return;
    }
    this.armWindDownTimer(key, windDown, windDownLeftMs);
    void this.ports.offerInTurnNotice(key, this.ports.buildInTurnNotice(key)).catch((error: unknown) => logFailure(`the in-turn notice of the pause of ${conversationKey} failed`, error));
    this.armStopRecheck(key, windDown);
  }

  /** What is left of `key`'s wind-down, counted from its earliest paused request's `pausedAt` (none stamped: nothing is left). */
  private getWindDownLeftMs(key: SessionKey): number {
    const pausedAts = this.ports.ledger.listOpenRequestsOf(key).flatMap((request) => (request.isPriorityPaused === true && request.pausedAt !== undefined ? [request.pausedAt] : []));
    if (pausedAts.length === 0) return 0;
    return Math.max(0, Math.min(...pausedAts) + this.getWindDownMs() - this.now());
  }

  private getWindDownMs(): number {
    return this.ports.windDownMs ?? taskPauseWindDownMs;
  }

  private getWindDown(conversationKey: string): WindDown {
    const existing = this.windDowns.get(conversationKey);
    if (existing !== undefined) return existing;
    const created: WindDown = { timer: null, recheckTimer: null, stopping: null, isStopDone: false, isWindDownOver: false, isInterrupting: false, isInterrupted: false };
    this.windDowns.set(conversationKey, created);
    return created;
  }

  private armWindDownTimer(key: SessionKey, windDown: WindDown, delayMs = this.getWindDownMs()): void {
    if (windDown.timer !== null) clearTimeout(windDown.timer);
    windDown.timer = setTimeout(() => {
      windDown.timer = null;
      void this.handleWindDownElapsed(key, windDown);
    }, delayMs);
    windDown.timer.unref?.();
  }

  /**
   * The 5 minutes are up: a turn still running is interrupted as `/sleep` does it, then the stop step ONE recheck later — as after a
   * turn's own end: nothing in the stream orders the frame of a background task the cut turn left running before the interrupt's end (the
   * bot does not await the interrupt's response, and even that would not order the frame); the recheck's wait is what lets the stop step
   * read it. That recheck stops the process even if the turn outlived the interrupt, as `/sleep` does: the pause stays bounded. A recheck
   * armed by a turn that just ended is left to run, and it ends the wait too: a turn that started again by the time it fires is
   * interrupted here, never waited for (the wind-down is over). The interrupt runs once: while it is awaited nothing calls it again, and an
   * entry a resume, a lift or an end detached meanwhile arms nothing.
   */
  private async handleWindDownElapsed(key: SessionKey, windDown: WindDown): Promise<void> {
    const conversationKey = keyToString(key);
    if (this.windDowns.get(conversationKey) !== windDown || !this.checkIsPaused(key)) return;
    // The stop step is under way (its compaction's turn is busy on purpose), or the interrupt is: nothing to interrupt.
    if (windDown.stopping !== null || windDown.isStopDone || windDown.isInterrupting) return;
    windDown.isWindDownOver = true;
    if (this.ports.checkIsTurnRunning(key)) {
      console.log(`[tasks] ${conversationKey} paused: its turn still runs after the wind-down; it is interrupted (its requests stay open and paused)`);
      windDown.isInterrupting = true;
      await this.ports.interruptTurn(key).catch((error: unknown) => logFailure(`interrupting the paused turn of ${conversationKey}`, error));
      windDown.isInterrupting = false;
      if (this.windDowns.get(conversationKey) === windDown && !windDown.isStopDone && windDown.stopping === null && this.checkIsPaused(key)) {
        windDown.isInterrupted = true;
        this.armStopRecheck(key, windDown);
      }
      return;
    }
    if (windDown.recheckTimer === null) this.startStopStep(key);
  }

  /**
   * Look again for the stop every few seconds while a turn (or a start) runs; the turn's end usually comes first ({@link noteTurnEnded}).
   * Once the wind-down ran out it waits no further: a running turn goes to the interrupt ({@link handleWindDownElapsed}) unless the
   * interrupt is already under way (that call arms this recheck once its await ends), and after the interrupt the stop step runs at this
   * recheck whatever the turn does.
   */
  private armStopRecheck(key: SessionKey, windDown: WindDown): void {
    if (windDown.recheckTimer !== null) clearTimeout(windDown.recheckTimer);
    windDown.recheckTimer = setTimeout(() => {
      windDown.recheckTimer = null;
      if (windDown.isInterrupting || windDown.isStopDone || windDown.stopping !== null || !this.checkIsPaused(key)) return;
      if (this.ports.checkIsTurnRunning(key) && !windDown.isInterrupted) {
        if (windDown.isWindDownOver) void this.handleWindDownElapsed(key, windDown);
        else this.armStopRecheck(key, windDown);
        return;
      }
      if (windDown.isInterrupted && this.ports.checkIsTurnRunning(key)) console.log(`[tasks] ${keyToString(key)} paused: its turn outlived the interrupt; stopped all the same`);
      this.startStopStep(key);
    }, this.ports.stopRecheckMs ?? taskPauseStopRecheckMs);
    windDown.recheckTimer.unref?.();
  }

  /** The stop step, once per pause: the in-turn notice withdrawn, the compaction and the stop, then a non-limit retry cancelled. */
  private startStopStep(key: SessionKey): void {
    const conversationKey = keyToString(key);
    const windDown = this.getWindDown(conversationKey);
    if (windDown.stopping !== null || windDown.isStopDone) return;
    windDown.stopping = (async () => {
      try {
        this.ports.withdrawInTurnNotice(key);
        await this.ports.compactAndStop(key);
      } catch (error) {
        logFailure(`the stop of the paused ${conversationKey} failed (the process is left to its idle lifecycle)`, error);
      } finally {
        this.ports.cancelNonLimitRetry(key);
        windDown.isStopDone = true;
        windDown.stopping = null;
        if (windDown.recheckTimer !== null) clearTimeout(windDown.recheckTimer);
        windDown.recheckTimer = null;
        if (windDown.timer !== null) clearTimeout(windDown.timer);
        windDown.timer = null;
      }
    })();
  }

  /** The wind-down ends (a resume, a lift, an end): its timers go, a stop already running finishes first. */
  private async cancelWindDown(key: SessionKey): Promise<void> {
    const conversationKey = keyToString(key);
    const windDown = this.windDowns.get(conversationKey);
    if (windDown === undefined) return;
    if (windDown.timer !== null) clearTimeout(windDown.timer);
    if (windDown.recheckTimer !== null) clearTimeout(windDown.recheckTimer);
    windDown.timer = null;
    windDown.recheckTimer = null;
    this.ports.withdrawInTurnNotice(key);
    if (windDown.stopping !== null) await windDown.stopping;
    this.windDowns.delete(conversationKey);
  }

  /** One try of the pause's comment; landed — the place's pending mark clears. */
  private async postNoticeOnce(key: SessionKey, reason: TaskPauseReason): Promise<void> {
    const conversationKey = keyToString(key);
    if (this.noticesInFlight.has(conversationKey)) return;
    this.noticesInFlight.add(conversationKey);
    const tryCount = (this.noticeTryCounts.get(conversationKey) ?? 0) + 1;
    this.noticeTryCounts.set(conversationKey, tryCount);
    try {
      const isPosted = await this.ports.postNotice(key, reason).catch((error: unknown) => {
        logFailure(`the pause comment of ${conversationKey} failed`, error);
        return false;
      });
      if (isPosted) {
        this.noticeTryCounts.delete(conversationKey);
        this.ports.slots.updatePausePlace(key, { isNoticePending: undefined });
        return;
      }
      if (tryCount >= taskPauseNoticeTryLimit) console.warn(`[tasks] ${conversationKey}: the pause comment did not land in ${taskPauseNoticeTryLimit} tries; given up (the pause goes on)`);
      else console.warn(`[tasks] ${conversationKey}: the pause comment did not land (try ${tryCount} of ${taskPauseNoticeTryLimit}); tried again at the next poll`);
    } finally {
      this.noticesInFlight.delete(conversationKey);
    }
  }

  /**
   * The resume's continue prompt: the wake queue's turn (S2) unless a person's word rides it, the ensure, the build, the write. With no
   * marked request left by then nothing is written and the held items go their own way; written — the mark clears, and what was held
   * during the write is released by kind; no session to take it — the mark clears and the items stay held for the next forward.
   */
  private async sendContinuePrompt(key: SessionKey): Promise<void> {
    const conversationKey = keyToString(key);
    if (this.continuePrompts.has(conversationKey)) return;
    const run: ContinuePromptRun = { isPersonWake: this.checkHasPersonItems(key) };
    this.continuePrompts.set(conversationKey, run);
    let claim: HeldPromptsClaim | null = null;
    try {
      if (!run.isPersonWake) await this.ports.awaitBotWakeSlot(key);
      // Checked right after the gate, before the ensure: a request closed while the prompt waited does not cold-resume a stopped process
      // for nothing — and again at the build, after the ensure's own awaits.
      if (await this.checkHasNoResumedRequest(key)) return;
      const isPersonWake = run.isPersonWake || this.checkHasPersonItems(key);
      if (!(await this.ports.ensureSession(key, isPersonWake))) {
        console.warn(`[tasks] ${conversationKey}: no session could take the resume's continue prompt; the held prompts wait for the next one`);
        await this.clearResumePromptMark(key);
        return;
      }
      if (await this.checkHasNoResumedRequest(key)) return;
      claim = this.ports.held.claimPauseItems(key);
      const isWritten = await this.ports.deliverContinuePrompt(key, this.ports.buildContinuePrompt(key, claim.items));
      if (isWritten) claim.commit();
      else claim.release();
      claim = null;
      await this.clearResumePromptMark(key);
      if (isWritten) await this.releaseHeldItems(key);
      else console.warn(`[tasks] ${conversationKey}: the resume's continue prompt did not reach the session; the held prompts wait for the next one`);
    } catch (error) {
      logFailure(`the continue prompt of ${conversationKey}`, error);
      claim?.release();
      await this.clearResumePromptMark(key);
    } finally {
      this.continuePrompts.delete(conversationKey);
      this.ports.handOnKeptPrompts(key);
    }
  }

  /** No request carries the resume's mark any more (closed meanwhile): nothing is written, and the held items go their own way. */
  private async checkHasNoResumedRequest(key: SessionKey): Promise<boolean> {
    if (this.checkIsResumePromptPending(key)) return false;
    console.log(`[tasks] ${keyToString(key)}: no resumed request is open any more; nothing is written, the held prompts go their own way`);
    await this.releaseHeldItems(key);
    return true;
  }

  private checkHasPersonItems(key: SessionKey): boolean {
    return this.ports.held.listPauseItems(key).some((item) => personHeldKinds.has(item.kind ?? ''));
  }

  private async clearResumePromptMark(key: SessionKey): Promise<void> {
    this.ports.ledger.updateOpenRequestsOfSync(key, (request) => (request.isResumePromptPending === true ? { isResumePromptPending: undefined } : null));
    await this.flushOrWarn(`the clear of ${keyToString(key)}'s continue-prompt mark`);
  }

  /** Every pause item of `key` no taker writes now, released to its own path in held order. */
  private async releaseHeldItems(key: SessionKey): Promise<void> {
    for (const item of this.ports.held.takePauseItems(key)) {
      await this.ports.releaseHeldItem(key, item).catch((error: unknown) => logFailure(`releasing a prompt held over the pause of ${keyToString(key)}`, error));
    }
  }

  private async flushOrWarn(what: string): Promise<void> {
    try {
      await this.ports.flush();
    } catch (error) {
      logFailure(`${what} could not be saved at once (the next save writes it)`, error);
    }
  }
}
