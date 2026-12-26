/**
 * @description One session's compactions on OpenCode 2: the one the bot asked for, from the request to its end. The server has
 * no call that waits for a compaction, so its end is told by the events, and where events were missed (a dropped stream, a
 * restarted server or bot) by what the server holds under its id:
 *
 *   completed → done                 failed → asked again under a new id      running, the session active → waited for
 *   running, not active → it died with its server: asked again under a new id (the same one would be refused)
 *   in the inbox, not active → asked again under the same id: that starts it  nowhere → the same id again
 *
 * A new id is taken at most twice; one the person stopped is not asked again, nor one the server had nothing to compact for. The
 * server writes the same `aborted` for every interrupt, its own polite shutdown included: only one that came after the bot asked
 * for a stop ({@link OpenCodeV2Compaction.noteInterrupted}) was stopped, any other failed.
 * Only a compaction that failed is reported as failed; with no end for 15 minutes it is «not finished». A call with no answer is no
 * failure: it is made again. One the server refuses for good, such as the topic's model ahead of it, is.
 *
 * A server that is gone for good puts the compaction off: it stays saved, its caller is let go without an end, and the session's
 * next resume takes it up with its full time.
 *
 * One whose provider has no login is not asked for, and ends at once.
 *
 * It waits while another compaction runs or is pending: an instruction reaches only the compaction it was sent with.
 */

import { checkIsOpenCodeV2Refusal, type OpenCodeV2HttpError } from './client';
import type { OpenCodeV2StructuredError } from './events';
import { checkIsOpenCodeV2PluginMissing, type OpenCodeV2CompactAnswer } from './pluginRpc';

export const openCodeV2CompactionDeadlineMs = 15 * 60_000;
/** How often a failed compaction is asked for again under a new id. */
const maxNewAttempts = 2;
/** The error type of a compaction that was interrupted, by whom it does not say. */
const interruptedErrorType = 'aborted';
/** The error type of one the server refuses because nothing new is there since the last: asked again it says the same. */
const unavailableErrorType = 'compaction.unavailable';

/** The error tag of every refusal of a plugin's method. */
const pluginErrorTag = 'RpcError';

/** A compaction asked for whose end is not known yet; saved, so that a restarted bot takes it up. */
export interface OpenCodeV2SavedCompaction {
  sessionId: string;
  /** The id the newest attempt was asked under. */
  id: string;
  instruction?: string;
  /** 0 for the first. */
  attempt: number;
  /** The bot asked for a stop of the session's turn since this attempt was last sent. */
  isStopAsked?: boolean;
}

/** What asking for a compaction came to. */
export type OpenCodeV2CompactionSendAnswer = OpenCodeV2CompactAnswer | OpenCodeV2SignedOut;

/** The provider that would write the summary has no login: nothing was asked for. */
interface OpenCodeV2SignedOut {
  kind: 'signedOut';
  provider: string;
}

export type OpenCodeV2CompactionOutcome =
  /** `summary`: what the server holds of one whose end it was asked for, as the events may not have brought it. */
  | { kind: 'done'; summary?: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'pluginMissing' }
  | OpenCodeV2SignedOut
  | { kind: 'stopped' }
  /** The server is gone: how it ends is told once the session is taken up again. */
  | { kind: 'postponed' }
  | { kind: 'notFinished' };

/** What the server holds under a compaction's id. */
export interface OpenCodeV2CompactionView {
  /** The history's message; `null` while it only waits, or when the server never had it. */
  message: { status: string; error: OpenCodeV2StructuredError | null; summary?: string } | null;
  isInInbox: boolean;
  isSessionActive: boolean;
}

export interface OpenCodeV2CompactionPorts {
  /** Ask for the compaction; throws when nothing is known of the call's outcome, and when no plugin answers. */
  send(id: string, instruction: string | undefined): Promise<OpenCodeV2CompactionSendAnswer>;
  /** Throws when the server does not answer. */
  read(id: string): Promise<OpenCodeV2CompactionView>;
  save(saved: OpenCodeV2SavedCompaction | null): void;
  /** Take a waiting compaction off the server. */
  abandon(id: string): void;
  createId(): string;
  getRetryDelayMs(failureCount: number): number;
}

type CompactionSignal =
  /** A compaction ended; `id` is `null` for the server's own. */
  | { kind: 'ended'; id: string | null }
  | { kind: 'failed'; id: string; error: OpenCodeV2StructuredError | null }
  /** Another compaction failed. */
  | { kind: 'otherFailed' }
  /** Look at what the server holds. */
  | { kind: 'check' }
  | { kind: 'resend'; id: string }
  | { kind: 'deadline' }
  /** It is no longer waited for: {@link OpenCodeV2Compaction.stop}, {@link OpenCodeV2Compaction.release}. */
  | { kind: 'left' };

/** Did the server refuse for good what goes ahead of the plugin's call, such as the topic's model? The plugin's own refusals are its answers. */
function checkIsRefusedAheadOfCall(error: unknown): error is OpenCodeV2HttpError {
  return checkIsOpenCodeV2Refusal(error) && error.tag !== pluginErrorTag;
}

function getDoneOutcome(summary: string | undefined): OpenCodeV2CompactionOutcome {
  return { kind: 'done', ...(summary === undefined ? {} : { summary }) };
}

export class OpenCodeV2Compaction {
  private saved: OpenCodeV2SavedCompaction | null = null;
  /** What the one waited for came to when it is left without an end. */
  private leftOutcome: OpenCodeV2CompactionOutcome = { kind: 'stopped' };
  /** Every id the bot asked under: the end of one that is no longer waited for is still the bot's. */
  private readonly ownIds = new Set<string>();
  /** The compaction the events show as running; `id` is `null` for the server's own. */
  private running: { id: string | null } | null = null;
  private signals: CompactionSignal[] = [];
  private wake: (() => void) | null = null;
  /** The compaction is to be asked for as soon as no other one runs or is pending. */
  private isToSend = false;
  /** The pending compaction the server named: ours waits for its end. */
  private blockingId: string | null = null;
  private failureCount = 0;
  /** A compaction of ours failed and no turn went on since: the turn's failure is the same one. */
  private isTurnFailureOwn = false;

  constructor(private readonly ports: OpenCodeV2CompactionPorts, private readonly deadlineMs = openCodeV2CompactionDeadlineMs) {}

  /** @description A compaction the bot asked for has not ended. */
  checkIsPending(): boolean {
    return this.saved !== null;
  }

  /** @description Did the bot ask for the compaction with this id? */
  checkIsOwn(inputId: string | null): boolean {
    return inputId !== null && this.ownIds.has(inputId);
  }

  /** @description Compact the session; resolves when it is over. One at a time: {@link checkIsPending} says so. */
  request(sessionId: string, instruction: string | undefined): Promise<OpenCodeV2CompactionOutcome> {
    this.begin({ sessionId, id: this.ports.createId(), ...(instruction === undefined ? {} : { instruction }), attempt: 0 });
    this.isToSend = true;
    return this.follow();
  }

  /** @description Take up the compaction an earlier run of the bot asked for. */
  resume(saved: OpenCodeV2SavedCompaction): Promise<OpenCodeV2CompactionOutcome> {
    this.begin(saved);
    this.push({ kind: 'check' });
    return this.follow();
  }

  // — What the events show —

  noteStarted(inputId: string | null): void {
    this.running = { id: inputId };
    if (inputId === null || this.saved?.id !== inputId) return;
    this.isToSend = false;
    this.blockingId = null;
  }

  /** @description A compaction ended; returns whether it is the bot's. */
  noteEnded(): boolean {
    const { running } = this;
    this.running = null;
    // The end names no compaction: with its start missed, only the server can say which one it was.
    if (running === null) this.push({ kind: 'check' });
    else this.push({ kind: 'ended', id: running.id });
    const isOwn = running !== null && this.checkIsOwn(running.id);
    if (isOwn && !this.saved) console.log(`[OpenCode 2] the compaction ${running?.id} ended after it was no longer waited for`);
    return isOwn;
  }

  noteFailed(inputId: string | null, error: OpenCodeV2StructuredError | null): void {
    this.running = null;
    if (inputId === null || !this.checkIsOwn(inputId)) {
      this.push({ kind: 'otherFailed' });
      return;
    }
    this.isTurnFailureOwn = true;
    this.push({ kind: 'failed', id: inputId, error });
  }

  /** @description The bot asks the server to stop the session's turn: a pending compaction that is aborted now was stopped by it. */
  noteInterrupted(): void {
    if (!this.saved) return;
    this.saved.isStopAsked = true;
    this.ports.save(this.saved);
  }

  /** @description A turn started, took a message in or went on to a model call: a later failure of it is its own. */
  noteTurnProgress(): void {
    this.isTurnFailureOwn = false;
  }

  /** @description Is the failure of the turn that ends now the one of our compaction, told with it? Asked once a turn. */
  takeOwnTurnFailure(): boolean {
    const isOwn = this.isTurnFailureOwn;
    this.isTurnFailureOwn = false;
    return isOwn;
  }

  /** @description The session's turn is over: no compaction runs, and one that still waits has nothing to start it. */
  noteTurnEnded(): void {
    this.running = null;
    this.check();
  }

  /** @description Events may have been missed. */
  noteStreamGap(): void {
    this.running = null;
  }

  /** @description Ask the server what became of the pending compaction. */
  check(): void {
    if (this.saved) this.push({ kind: 'check' });
  }

  /** @description The server is gone for good: the compaction is put off, saved for the session's next resume. */
  release(): void {
    if (this.saved) this.leave({ kind: 'postponed' });
  }

  /** @description The session is being left: the compaction is given up, and taken off the server if it still waits. */
  stop(): void {
    const { saved } = this;
    if (!saved) return;
    this.ports.save(null);
    this.ports.abandon(saved.id);
    this.leave({ kind: 'stopped' });
  }

  private leave(outcome: OpenCodeV2CompactionOutcome): void {
    this.saved = null;
    this.leftOutcome = outcome;
    this.push({ kind: 'left' });
  }

  // — Following the pending one —

  private begin(saved: OpenCodeV2SavedCompaction): void {
    this.saved = saved;
    this.ownIds.add(saved.id);
    this.signals = [];
    this.blockingId = null;
    this.isToSend = false;
    this.failureCount = 0;
    this.ports.save(saved);
  }

  private async follow(): Promise<OpenCodeV2CompactionOutcome> {
    const deadlineTimer = setTimeout(() => this.push({ kind: 'deadline' }), this.deadlineMs);
    deadlineTimer.unref();
    let outcome: OpenCodeV2CompactionOutcome | null = null;
    while (outcome === null) outcome = await this.takeStep();
    clearTimeout(deadlineTimer);
    // Nothing left to forget after a stop, and one put off stays saved.
    if (this.saved) {
      this.saved = null;
      this.ports.save(null);
    }
    return outcome;
  }

  private async takeStep(): Promise<OpenCodeV2CompactionOutcome | null> {
    if (!this.saved) return this.leftOutcome;
    // Signals first: a stop or an end that is in already decides before anything more is asked.
    if (this.signals.length === 0 && this.isToSend && this.running === null && this.blockingId === null) return this.send(this.saved);
    const signal = await this.takeSignal();
    return this.handle(signal);
  }

  private async send(saved: OpenCodeV2SavedCompaction): Promise<OpenCodeV2CompactionOutcome | null> {
    const { id, instruction } = saved;
    this.isToSend = false;
    if (saved.isStopAsked) {
      // That stop ended the turn it waited behind, not this compaction.
      delete saved.isStopAsked;
      this.ports.save(saved);
    }
    let answer: OpenCodeV2CompactionSendAnswer;
    try {
      answer = await this.ports.send(id, instruction);
    } catch (error) {
      // Given up meanwhile: how the call went says nothing any more.
      if (this.saved !== saved) return null;
      if (checkIsOpenCodeV2PluginMissing(error)) return { kind: 'pluginMissing' };
      if (checkIsRefusedAheadOfCall(error)) return { kind: 'failed', reason: error.serverMessage };
      console.warn(`[OpenCode 2] the compaction ${id} got no answer and is asked for again:`, error instanceof Error ? error.message : error);
      this.pushLater({ kind: 'resend', id });
      return null;
    }
    if (this.saved?.id !== id) return null;
    this.failureCount = 0;
    switch (answer.kind) {
      case 'admitted':
        return null;
      case 'alreadyStarted':
        this.push({ kind: 'check' });
        return null;
      case 'anotherPending':
        this.blockingId = answer.id;
        this.isToSend = true;
        this.push({ kind: 'check' });
        return null;
      case 'refused':
        return { kind: 'failed', reason: answer.reason };
      case 'signedOut':
        return this.takeSignedOut(saved, answer);
    }
  }

  /** An earlier request of the same compaction may wait at the server, where the next turn would run it. */
  private takeSignedOut(saved: OpenCodeV2SavedCompaction, signedOut: OpenCodeV2SignedOut): OpenCodeV2CompactionOutcome {
    this.ports.abandon(saved.id);
    return signedOut;
  }

  private async handle(signal: CompactionSignal): Promise<OpenCodeV2CompactionOutcome | null> {
    const { saved } = this;
    if (!saved) return this.leftOutcome;
    switch (signal.kind) {
      case 'left':
        return this.leftOutcome;
      case 'ended':
        if (signal.id === saved.id) return { kind: 'done' };
        this.blockingId = null;
        return null;
      case 'failed':
        return signal.id === saved.id ? this.takeFailure(saved, signal.error) : null;
      case 'otherFailed':
        this.blockingId = null;
        return null;
      case 'resend':
        if (signal.id === saved.id) this.isToSend = true;
        return null;
      case 'check':
        return this.blockingId === null ? this.checkOwn(saved) : this.checkBlocking(saved, this.blockingId);
      case 'deadline': {
        const view = await this.ports.read(saved.id).catch(() => null);
        if (this.saved !== saved) return null;
        return view?.message?.status === 'completed' ? getDoneOutcome(view.message.summary) : { kind: 'notFinished' };
      }
    }
  }

  private takeFailure(saved: OpenCodeV2SavedCompaction, error: OpenCodeV2StructuredError | null): OpenCodeV2CompactionOutcome | null {
    if (error?.type === interruptedErrorType && saved.isStopAsked) return { kind: 'stopped' };
    if (error?.type === unavailableErrorType) return { kind: 'failed', reason: error.message };
    return this.askAgain(saved, error?.message ?? 'unknown error');
  }

  /** A failed compaction runs no more under its id. */
  private askAgain(saved: OpenCodeV2SavedCompaction, reason: string): OpenCodeV2CompactionOutcome | null {
    if (saved.attempt >= maxNewAttempts) return { kind: 'failed', reason };
    // Its id may still be taken as running: the server it ran on is gone without an end.
    if (this.running?.id === saved.id) this.running = null;
    const { isStopAsked: _isStopAsked, ...kept } = saved;
    this.saved = { ...kept, id: this.ports.createId(), attempt: saved.attempt + 1 };
    this.ownIds.add(this.saved.id);
    console.warn(`[OpenCode 2] the compaction ${saved.id} failed and is asked for again as ${this.saved.id}: ${reason}`);
    this.ports.save(this.saved);
    this.isToSend = true;
    return null;
  }

  /** `null` with the next look set up when the server does not answer. */
  private async readView(id: string): Promise<OpenCodeV2CompactionView | null> {
    try {
      const view = await this.ports.read(id);
      return view;
    } catch (error) {
      console.warn(`[OpenCode 2] the compaction ${id} could not be looked up:`, error instanceof Error ? error.message : error);
      this.pushLater({ kind: 'check' });
      return null;
    }
  }

  private async checkOwn(saved: OpenCodeV2SavedCompaction, isConfirmed = false): Promise<OpenCodeV2CompactionOutcome | null> {
    const view = await this.readView(saved.id);
    if (!view || this.saved !== saved) return null;
    const { message } = view;
    if (!message) {
      if (view.isInInbox && view.isSessionActive) return null;
      this.isToSend = true;
      return null;
    }
    if (message.status === 'completed') return getDoneOutcome(message.summary);
    if (message.status === 'failed') return this.takeFailure(saved, message.error);
    if (view.isSessionActive) {
      this.running = { id: saved.id };
      this.isToSend = false;
      return null;
    }
    // It may have ended between the reads of one look.
    return isConfirmed ? this.askAgain(saved, 'the server stopped while it ran') : this.checkOwn(saved, true);
  }

  private async checkBlocking(saved: OpenCodeV2SavedCompaction, blockingId: string): Promise<OpenCodeV2CompactionOutcome | null> {
    const view = await this.readView(blockingId);
    if (!view || this.blockingId !== blockingId) return null;
    if (view.message?.status === 'running' && view.isSessionActive) return null;
    if (view.message || !view.isInInbox) {
      this.blockingId = null;
      return null;
    }
    // It waits with nothing to start it: asked for again it starts, with the instruction it was given.
    if (view.isSessionActive) return null;
    try {
      const answer = await this.ports.send(blockingId, undefined);
      if (answer.kind === 'signedOut' && this.saved === saved) return this.takeSignedOut(saved, answer);
    } catch (error) {
      console.warn(`[OpenCode 2] the compaction ${blockingId} could not be started:`, error instanceof Error ? error.message : error);
    }
    return null;
  }

  private push(signal: CompactionSignal): void {
    // With nothing waited for there is nobody to read it, but for the word that it was left.
    if (!this.saved && signal.kind !== 'left') return;
    this.signals.push(signal);
    this.wake?.();
    this.wake = null;
  }

  private pushLater(signal: CompactionSignal): void {
    this.failureCount += 1;
    setTimeout(() => this.push(signal), this.ports.getRetryDelayMs(this.failureCount)).unref();
  }

  private async takeSignal(): Promise<CompactionSignal> {
    let signal = this.signals.shift();
    while (!signal) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      signal = this.signals.shift();
    }
    return signal;
  }
}
