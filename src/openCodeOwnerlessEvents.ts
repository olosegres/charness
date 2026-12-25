/**
 * @description The events of OpenCode sessions no topic is known to hold, kept until it is known whose they are. The one event stream
 * serves every conversation, so an event may come before its topic: the restarted bot takes its conversations up one after the
 * other, and does not know which sub-agents they had started. Such an event waits, in its order, while the server is asked for the
 * session's parent or until its conversation is back; one of nobody's is dropped. Its folder says nothing of its topic: two topics,
 * and a person's own OpenCode, may work in one.
 */

import { getSessionChain } from './openCodeSessionRouting';
import { sleep } from './utils';

/** Events held at once; a boot takes seconds, a running answer sends some dozens a second. */
export const maxOwnerlessEvents = 5_000;
/** Sessions known to have no parent, the oldest forgotten first: one forgotten is asked about again. */
const maxKnownRoots = 1_000;
const parentReadAttempts = 3;
const parentReadRetryMs = 1_000;
/** A server that did not answer {@link parentReadAttempts} times is asked again after this long, as long as somebody waits for an answer. */
const waitedForReadPauseMs = 30_000;

export interface OwnerlessEvent<TEvent> {
  sessionId: string;
  event: TEvent;
  /** Given up neither for lack of room nor for a server that does not answer: a question or a permission somebody waits for. */
  isKept: boolean;
}

export interface OwnerlessEventsPorts<TEvent> {
  /** Which session started which, child → parent, as known now. */
  childToParent: ReadonlyMap<string, string>;
  noteParent: (childId: string, parentId: string) => void;
  /** Ask the server; `null` for a session nobody started, and for one the server does not have. */
  readParentId: (sessionId: string) => Promise<string | null>;
  checkHasOwner: (sessionId: string) => boolean;
  /** Hand an event to the topic that turned out to hold its session. */
  dispatch: (event: TEvent) => void;
  noteDropped: (sessionId: string, event: TEvent) => void;
}

export class OpenCodeOwnerlessEvents<TEvent> {
  private held: Array<OwnerlessEvent<TEvent>> = [];
  private awaitedSessionIds: ReadonlySet<string> = new Set();
  private readonly rootIds = new Set<string>();
  /** The sessions the server is being asked about, by id. */
  private readonly parentReads = new Map<string, Promise<boolean>>();
  /** The sessions the server did not tell of, asked about again after a pause. */
  private readonly pausedReadIds = new Set<string>();

  constructor(private readonly ports: OwnerlessEventsPorts<TEvent>) {}

  get heldCount(): number {
    return this.held.length;
  }

  /** @description The conversations a boot is about to take up; an empty list once all of them were. */
  setAwaited(sessionIds: readonly string[]): void {
    this.awaitedSessionIds = new Set(sessionIds);
    this.settle();
  }

  /** @description An event told that nobody started this session. */
  noteRoot(sessionId: string): void {
    this.rootIds.add(sessionId);
    if (this.rootIds.size <= maxKnownRoots) return;
    const [oldest] = this.rootIds;
    this.rootIds.delete(oldest);
  }

  /** @description Take an event whose session has no topic now: it is held, or dropped when it is known to be nobody's. */
  take(entry: OwnerlessEvent<TEvent>): void {
    this.place(entry);
    if (this.held.length <= maxOwnerlessEvents) return;
    // The oldest first: what is left of a cut text looks like one the bot came in the middle of, which is told when it ends.
    const oldest = this.held.findIndex((held) => !held.isKept);
    this.held.splice(Math.max(oldest, 0), 1);
  }

  /** @description Hand on, in their order, the events whose session has a topic by now: called as soon as one is taken up. */
  settle(): void {
    const waiting = this.held;
    this.held = [];
    for (const entry of waiting) {
      if (this.ports.checkHasOwner(entry.sessionId)) this.ports.dispatch(entry.event);
      else this.place(entry);
    }
  }

  /** @description Find out who started the session, and who started that one, up to a topic's own or the first one. Never throws. */
  async learnAncestors(sessionId: string): Promise<void> {
    let topId = this.getTopId(sessionId);
    let isRead = true;
    while (isRead && !this.ports.checkHasOwner(topId) && !this.rootIds.has(topId)) {
      isRead = await this.readParentOnce(topId);
      topId = this.getTopId(sessionId);
    }
  }

  private place(entry: OwnerlessEvent<TEvent>): void {
    const topId = this.getTopId(entry.sessionId);
    if (!this.checkIsAwaited(entry.sessionId)) {
      if (this.rootIds.has(topId)) {
        this.ports.noteDropped(entry.sessionId, entry.event);
        return;
      }
      if (!this.parentReads.has(topId) && !this.pausedReadIds.has(topId)) void this.learnAncestors(entry.sessionId);
    }
    this.held.push(entry);
  }

  /** One question to the server at a time per session, however many events ask it; whoever asked, what is held is looked at again after it. */
  private readParentOnce(sessionId: string): Promise<boolean> {
    const pending = this.parentReads.get(sessionId);
    if (pending) return pending;
    const reading = this.readParent(sessionId).finally(() => {
      this.parentReads.delete(sessionId);
      this.settle();
    });
    this.parentReads.set(sessionId, reading);
    return reading;
  }

  /**
   * `false` when the server does not answer. What is held of the session is let go, and a later event asks anew; a question and a permission
   * stay, and the server is asked again after a pause.
   */
  private async readParent(sessionId: string): Promise<boolean> {
    for (let attempt = 1; attempt <= parentReadAttempts; attempt += 1) {
      try {
        const parentId = await this.ports.readParentId(sessionId);
        if (parentId !== null) this.ports.noteParent(sessionId, parentId);
        // Also for a parent that could not be noted (no session's id, or the session itself): it would be asked for again and again.
        if (this.getTopId(sessionId) === sessionId) this.noteRoot(sessionId);
        return true;
      } catch (error) {
        console.warn(`[OpenCode] whose session ${sessionId} is could not be read (${attempt}/${parentReadAttempts}):`, error instanceof Error ? error.message : error);
        if (attempt < parentReadAttempts) await sleep(parentReadRetryMs);
      }
    }
    this.held = this.held.filter((entry) => {
      if (this.getTopId(entry.sessionId) !== sessionId || this.checkIsAwaited(entry.sessionId)) return true;
      if (entry.isKept) {
        this.pauseRead(sessionId);
        return true;
      }
      this.ports.noteDropped(entry.sessionId, entry.event);
      return false;
    });
    return false;
  }

  private pauseRead(sessionId: string): void {
    if (this.pausedReadIds.has(sessionId)) return;
    this.pausedReadIds.add(sessionId);
    const timer = setTimeout(() => {
      this.pausedReadIds.delete(sessionId);
      this.settle();
    }, waitedForReadPauseMs);
    timer.unref?.();
  }

  private checkIsAwaited(sessionId: string): boolean {
    return this.awaitedSessionIds.size > 0 && getSessionChain(sessionId, this.ports.childToParent).some((id) => this.awaitedSessionIds.has(id));
  }

  private getTopId(sessionId: string): string {
    const chain = getSessionChain(sessionId, this.ports.childToParent);
    return chain[chain.length - 1];
  }
}
