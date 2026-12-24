/**
 * @description A prompt to an OpenCode 2 session is run once and answered once, across stream drops, server crashes and bot
 * restarts. Pure: the adapter saves a record BEFORE the POST (`promptStore.ts`) and removes it when its turn ends; after events
 * were missed this module says, from what the server shows, what becomes of each record.
 *
 *   in the inbox, session running        keep
 *   in the inbox, nothing running        post it again under the SAME id, which starts it; parked: leave it
 *   nowhere                              post it again under the same id; parked: hold it back for the next prompt, but for a
 *                                        note whose turn still runs
 *   in the history, session running      keep
 *   in the history, an end after it      over: the outcome and error of that `idle` message
 *   in the history, no end, not running  the server died in this turn
 *
 * The same id in its session answers the first item and never runs it twice; one taken back from the inbox can be posted under its
 * id again (both measured on 2.5.1). 409 means the id belongs to something else, so the prompt is posted once under a new one.
 *
 * A parked item in the inbox is safe only while nothing starts the session: the inbox keeps no mark of it, and a compaction goes on
 * to run whatever waits. So the bot takes parked items out before one (`openCodeV2Adapter.ts` `takeParkedOut`).
 */

import type { OpenCodeV2Message } from './client';
import { getOpenCodeV2MessageModel } from './history';
import { readStructuredError, type OpenCodeV2StructuredError } from './events';

/** One thing the bot sent into a session, as saved for the topic. */
export interface OpenCodePromptRecord {
  sessionId: string;
  /** The bot's id of it: the server's id of it in the inbox and the history. */
  messageId: string;
  text: string;
  /** It waits for the next prompt: the bot never starts it. */
  isParked: boolean;
  /** A note into a running turn: it never starts a turn, so the next prompt leaves it parked. */
  isNote: boolean;
  /** A person's own message: ended unread, it is told to them. */
  isFromPerson: boolean;
}

/** What the server shows of a session, read in the order of the fields. */
export interface OpenCodePromptView {
  /** Ids of the items waiting in the session's inbox. */
  inboxIds: ReadonlySet<string>;
  /** The session runs an execution now. */
  isSessionActive: boolean;
  /** Ids of the records the session's history holds. */
  historyIds: ReadonlySet<string>;
  /** The session's newest messages, newest first. */
  messages: readonly OpenCodeV2Message[];
}

export type OpenCodeTurnOutcome = 'succeeded' | 'failed' | 'interrupted';

export type OpenCodePromptAction =
  | { kind: 'keep' }
  /** POST it again with the SAME id. */
  | { kind: 'post' }
  /** Parked, and the server does not have it: it goes in with the next prompt. */
  | { kind: 'hold' }
  /** Its turn ended with the message `endId`; `hasStep`: the model answered after it; `model`: the one its last call was made on. */
  | { kind: 'over'; endId: string; outcome: OpenCodeTurnOutcome; error: OpenCodeV2StructuredError | null; hasStep: boolean; model: string | null }
  /** The server died in its turn: nothing resumes it. */
  | { kind: 'lost' };

function getOutcome(value: unknown): OpenCodeTurnOutcome {
  return value === 'failed' || value === 'interrupted' ? value : 'succeeded';
}

/** The messages newer than `messageId`, newest first; all of them when it is older than what was read. */
function getNewerMessages(messages: readonly OpenCodeV2Message[], messageId: string): readonly OpenCodeV2Message[] {
  const position = messages.findIndex((message) => message.id === messageId);
  return position < 0 ? messages : messages.slice(0, position);
}

/** @description The model has begun an answer since `messageId` entered the history. */
export function checkHasOpenCodeStepAfter(messages: readonly OpenCodeV2Message[], messageId: string): boolean {
  return getNewerMessages(messages, messageId).some((message) => message.type === 'assistant');
}

/** @description What becomes of `record`, by the table in the file's header. */
export function getOpenCodePromptAction(record: OpenCodePromptRecord, view: OpenCodePromptView): OpenCodePromptAction {
  if (view.inboxIds.has(record.messageId)) {
    return view.isSessionActive || record.isParked ? { kind: 'keep' } : { kind: 'post' };
  }
  if (!view.historyIds.has(record.messageId)) return record.isParked && !(record.isNote && view.isSessionActive) ? { kind: 'hold' } : { kind: 'post' };
  if (view.isSessionActive) return { kind: 'keep' };
  const newer = getNewerMessages(view.messages, record.messageId);
  // The first end after the record: the oldest of them.
  let endPosition = newer.length - 1;
  while (endPosition >= 0 && newer[endPosition].type !== 'idle') endPosition -= 1;
  if (endPosition < 0) return { kind: 'lost' };
  const end = newer[endPosition];
  const lastStep = newer.slice(endPosition + 1).find((message) => message.type === 'assistant');
  return {
    kind: 'over',
    endId: end.id,
    outcome: getOutcome(end.outcome),
    error: readStructuredError(end.error),
    hasStep: lastStep !== undefined,
    model: lastStep ? getOpenCodeV2MessageModel(lastStep) : null,
  };
}
