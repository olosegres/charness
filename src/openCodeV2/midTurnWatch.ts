/**
 * @description The mid-turn answer watch (`utils/midTurnAnswerWatch.ts`) of one OpenCode 2 session, fed by its events: a watched
 * message posted into the running turn is read by the steps that start after the server delivered it, and a successful call of
 * one of the bot's send tools by such a step is its answer.
 */

import {
  checkIsAnswerTool,
  checkIsMidTurnAnswerReminderDue,
  getWatchAfterDeliveredAnswer,
  getWatchAfterMidTurnMessage,
  type MidTurnAnswerWatch,
} from '../utils/midTurnAnswerWatch';

interface WatchedMessage {
  inboxId: string;
  isDelivered: boolean;
  /** The steps that started after the delivery. */
  stepIds: Set<string>;
  watch: MidTurnAnswerWatch;
}

export class OpenCodeV2MidTurnWatch {
  /** The watched messages of the running turn. */
  private messages: WatchedMessage[] = [];
  /** The turn's calls of the bot's send tools, by call id. */
  private readonly answerCallIds = new Set<string>();

  /** @description A watched message is posted into the running turn. The returned function takes it back (the post failed). */
  arm(inboxId: string): () => void {
    const armed: WatchedMessage = { inboxId, isDelivered: false, stepIds: new Set(), watch: getWatchAfterMidTurnMessage() };
    this.messages.push(armed);
    return () => {
      this.messages = this.messages.filter((message) => message !== armed);
    };
  }

  /** @description The watched message goes on under another id. */
  rename(inboxId: string, newInboxId: string): void {
    for (const message of this.messages) {
      if (message.inboxId === inboxId) message.inboxId = newInboxId;
    }
  }

  noteDelivered(inboxId: string): void {
    for (const message of this.messages) {
      if (message.inboxId === inboxId) message.isDelivered = true;
    }
  }

  noteStepStarted(assistantMessageId: string): void {
    for (const message of this.messages) {
      if (message.isDelivered) message.stepIds.add(assistantMessageId);
    }
  }

  noteToolStarted(callId: string, toolName: string): void {
    if (checkIsAnswerTool(toolName)) this.answerCallIds.add(callId);
  }

  /** One send answers every message its step had read. */
  noteToolSucceeded(callId: string, assistantMessageId: string): void {
    if (!this.answerCallIds.has(callId)) return;
    for (const message of this.messages) {
      if (message.stepIds.has(assistantMessageId)) message.watch = getWatchAfterDeliveredAnswer(message.watch);
    }
  }

  /** @description The turn is over; `true` when it owes the reminder for any message. One that no step of it read owes nothing. */
  endTurn(isFailedOrInterrupted: boolean): boolean {
    const isDue = this.messages.some((message) => message.isDelivered && checkIsMidTurnAnswerReminderDue(message.watch, { isFailedOrInterrupted }));
    this.messages = [];
    this.answerCallIds.clear();
    return isDue;
  }
}
