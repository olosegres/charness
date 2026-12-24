/**
 * @description The mid-turn answer watch (`utils/midTurnAnswerWatch.ts`) of one OpenCode 2 session, fed by its events: a watched
 * message posted into the running turn is read by the steps that start after the server delivered it, and a successful call of
 * one of the bot's send tools by such a step is its answer.
 */

import {
  checkIsAnswerTool,
  checkIsMidTurnAnswerReminderDue,
  createIdleMidTurnAnswerWatch,
  getWatchAfterDeliveredAnswer,
  getWatchAfterMidTurnMessage,
  type MidTurnAnswerWatch,
} from '../utils/midTurnAnswerWatch';

interface WatchedMessage {
  inboxId: string;
  isDelivered: boolean;
  /** The steps that started after the delivery. */
  stepIds: Set<string>;
}

export class OpenCodeV2MidTurnWatch {
  private watch: MidTurnAnswerWatch = createIdleMidTurnAnswerWatch();
  private message: WatchedMessage | null = null;
  /** The turn's calls of the bot's send tools, by call id. */
  private readonly answerCallIds = new Set<string>();

  /** @description A watched message is posted into the running turn. The returned function takes it back (the post failed). */
  arm(inboxId: string): () => void {
    const before = { watch: this.watch, message: this.message };
    const armed: WatchedMessage = { inboxId, isDelivered: false, stepIds: new Set() };
    this.watch = getWatchAfterMidTurnMessage();
    this.message = armed;
    return () => {
      if (this.message !== armed) return;
      this.watch = before.watch;
      this.message = before.message;
    };
  }

  noteDelivered(inboxId: string): void {
    if (this.message?.inboxId === inboxId) this.message.isDelivered = true;
  }

  noteStepStarted(assistantMessageId: string): void {
    if (this.message?.isDelivered) this.message.stepIds.add(assistantMessageId);
  }

  noteToolStarted(callId: string, toolName: string): void {
    if (checkIsAnswerTool(toolName)) this.answerCallIds.add(callId);
  }

  noteToolSucceeded(callId: string, assistantMessageId: string): void {
    if (this.answerCallIds.has(callId) && this.message?.stepIds.has(assistantMessageId)) this.watch = getWatchAfterDeliveredAnswer(this.watch);
  }

  /** @description The turn is over; `true` when it owes the reminder. A message no step of it read owes nothing. */
  endTurn(isFailedOrInterrupted: boolean): boolean {
    const isDue = this.message?.isDelivered === true && checkIsMidTurnAnswerReminderDue(this.watch, { isFailedOrInterrupted });
    this.watch = createIdleMidTurnAnswerWatch();
    this.message = null;
    this.answerCallIds.clear();
    return isDue;
  }
}
