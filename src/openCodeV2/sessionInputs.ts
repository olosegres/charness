/**
 * @description What the bot sent into one OpenCode 2 session and whose turn has not ended, in the order it was sent: each with
 * its saved record (`promptTracking.ts`) and what this process has seen of it. Every change to what is saved calls `onChange`.
 */

import type { OpenCodePromptRecord } from './promptTracking';

export interface OpenCodeV2SessionInput extends OpenCodePromptRecord {
  /** Its call to the server went out, or failed before it could; until then it waits behind the session's earlier calls. */
  isPosted: boolean;
  /** Parked, and with the bot only: the server's inbox does not have it. The next prompt posts it first. Not saved: a restarted bot finds it out from the server. */
  isHeldBack: boolean;
  /** The model has taken it in. */
  isDelivered: boolean;
  /** A step of the model began after that. */
  hasStep: boolean;
}

export class OpenCodeV2SessionInputs {
  private inputs = new Map<string, OpenCodeV2SessionInput>();

  constructor(private readonly onChange: () => void) {}

  /** @description Take over what an earlier run of the bot had saved: it was posted, or was about to be. */
  restore(records: readonly OpenCodePromptRecord[]): void {
    for (const record of records) this.inputs.set(record.messageId, { ...record, isPosted: true, isHeldBack: false, isDelivered: false, hasStep: false });
  }

  /** @description A new input, saved before it is posted. */
  add(record: OpenCodePromptRecord): OpenCodeV2SessionInput {
    const input = { ...record, isPosted: false, isHeldBack: false, isDelivered: false, hasStep: false };
    this.inputs.set(record.messageId, input);
    this.onChange();
    return input;
  }

  get(messageId: string): OpenCodeV2SessionInput | undefined {
    return this.inputs.get(messageId);
  }

  list(): OpenCodeV2SessionInput[] {
    return [...this.inputs.values()];
  }

  /** @description What no turn has read, parked or not. */
  listUndelivered(): OpenCodeV2SessionInput[] {
    return this.list().filter((input) => !input.isDelivered);
  }

  getRecords(): OpenCodePromptRecord[] {
    return this.list().map(({ sessionId, messageId, text, isParked, isNote, isFromPerson }) => ({ sessionId, messageId, text, isParked, isNote, isFromPerson }));
  }

  delete(messageId: string): void {
    if (this.inputs.delete(messageId)) this.onChange();
  }

  /** @description The id belongs to something else on the server: the same input goes on under another one. */
  rename(input: OpenCodeV2SessionInput, messageId: string): void {
    const entries = [...this.inputs.values()];
    input.messageId = messageId;
    this.inputs = new Map(entries.map((entry) => [entry.messageId, entry]));
    this.onChange();
  }

  markStepStarted(): void {
    for (const input of this.inputs.values()) {
      if (input.isDelivered) input.hasStep = true;
    }
  }

  /** @description A turn ended: what it took in is done with. */
  takeDelivered(): OpenCodeV2SessionInput[] {
    const delivered = this.list().filter((input) => input.isDelivered);
    for (const input of delivered) this.inputs.delete(input.messageId);
    if (delivered.length > 0) this.onChange();
    return delivered;
  }

  /** @description The person stopped the turn, or a limit did: what still waits, waits for the next prompt. */
  parkWaiting(): void {
    for (const input of this.inputs.values()) {
      if (!input.isDelivered) input.isParked = true;
    }
    this.onChange();
  }

  /** @description The server does not have it, and gets it with the next prompt only. */
  holdBack(input: OpenCodeV2SessionInput): void {
    input.isHeldBack = true;
    input.isPosted = false;
  }

  /** @description Nothing may be sent for it now: it is held back and waits for the next prompt, which a restarted bot knows too. */
  keepForNextPrompt(input: OpenCodeV2SessionInput): void {
    input.isParked = true;
    this.holdBack(input);
    this.onChange();
  }

  /** @description The held-back ones, in order, for the caller to post now: whatever becomes of its calls, they count as posted. */
  takeHeldBack(): OpenCodeV2SessionInput[] {
    const held = this.list().filter((input) => input.isHeldBack && !input.isDelivered);
    for (const input of held) {
      input.isHeldBack = false;
      input.isPosted = true;
    }
    return held;
  }

  /** @description The next prompt takes the waiting prompts along; a note still only joins a turn. */
  unparkPrompts(): void {
    for (const input of this.inputs.values()) {
      if (!input.isNote) input.isParked = false;
    }
  }

  /** @description Something sent that the model has yet to take in, and nothing holds back. */
  checkHasUnread(): boolean {
    return this.getUnreadCount() > 0;
  }

  /** @description How many the model has still to read, those waiting for the next prompt apart. */
  getUnreadCount(): number {
    return this.list().filter((input) => !input.isDelivered && !input.isParked).length;
  }

  /** @description A prompt is on its way to a turn. */
  checkIsPromptOnItsWay(): boolean {
    return this.list().some((input) => !input.isNote && !input.isDelivered && !input.isParked);
  }
}
