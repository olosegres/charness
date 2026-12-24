/**
 * @description The prompts of one OpenCode 2 session the server does not take: each is told once, when it has waited for the
 * whole notice time and a call has failed. The time counts, not the failures: against a server that never answers each of them
 * takes as long as a call may.
 */

import type { OpenCodeV2SessionInput } from './sessionInputs';

interface PromptDelay {
  /** The time is up; the topic is told as soon as a failed call says why. */
  isDue: boolean;
  timer: NodeJS.Timeout;
}

export interface OpenCodeV2PromptDelaysOptions {
  noticeMs: number;
  /** The input still waits for a turn that is to come by itself. */
  checkIsWaiting: (input: OpenCodeV2SessionInput) => boolean;
  /** One line for all that are late when a call fails. */
  tell: (error: Error) => void;
}

export class OpenCodeV2PromptDelays {
  private readonly delays = new Map<OpenCodeV2SessionInput, PromptDelay>();
  private readonly told = new WeakSet<OpenCodeV2SessionInput>();
  /** Why the calls fail; `null` while they go through. */
  private lastError: Error | null = null;

  constructor(private readonly options: OpenCodeV2PromptDelaysOptions) {}

  /** @description The input is to reach a turn from now on; one watched or told already goes on as it is. */
  watch(input: OpenCodeV2SessionInput): void {
    if (input.isNote || this.delays.has(input) || this.told.has(input)) return;
    const timer = setTimeout(() => {
      if (!this.options.checkIsWaiting(input)) {
        this.settle(input);
        return;
      }
      delay.isDue = true;
      this.tellDue();
    }, this.options.noticeMs);
    timer.unref();
    const delay: PromptDelay = { isDue: false, timer };
    this.delays.set(input, delay);
  }

  /** @description The server has it, or it is over. */
  settle(input: OpenCodeV2SessionInput): void {
    const delay = this.delays.get(input);
    if (!delay) return;
    clearTimeout(delay.timer);
    this.delays.delete(input);
  }

  /** @description The topic has its line about this input: there is no second one. */
  noteTold(input: OpenCodeV2SessionInput): void {
    this.settle(input);
    this.told.add(input);
  }

  noteFailure(error: Error): void {
    this.lastError = error;
    this.tellDue();
  }

  /** @description The server answers again, and has been asked about every input. */
  noteRecovered(): void {
    this.lastError = null;
  }

  private tellDue(): void {
    if (this.lastError === null) return;
    const due = [...this.delays].filter(([, delay]) => delay.isDue).map(([input]) => input);
    const waiting = due.filter(this.options.checkIsWaiting);
    for (const input of due) this.settle(input);
    for (const input of waiting) this.noteTold(input);
    if (waiting.length > 0) this.options.tell(this.lastError);
  }
}
