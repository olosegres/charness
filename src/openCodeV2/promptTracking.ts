/**
 * @description A prompt to an OpenCode 2 session is executed once and answered once, across stream drops and bot restarts
 * (TGC-88 «Prompt tracking»). Pure: the adapter saves the record in the topic's state BEFORE the POST and feeds this module what
 * it sees; this module says what the record is now and what to do.
 *
 *   saved (`sending`) ──POST 200──► `admitted` ──`session.inbox.delivered` with the bot's id──► `delivered`
 *        │                                     │                                                          │
 *        │ no answer (dropped)                 │ (the server lost it)                                     │ the execution ends
 *        ▼                                     ▼                                                          ▼
 *   reconcile: in history → delivered; in the inbox → admitted; nowhere → send AGAIN WITH THE SAME ID     cleared («answered»)
 *
 * The id is the bot's ascending `msg_` id (`utils/openCodeMessageId.ts`). A retry of the same id in its session answers the
 * first item (measured on 2.5.1), so a lost POST is safe to send again. 409 means the id belongs to something else: the prompt
 * is posted once more under a new id. A wedge: the prompt was delivered, the session went idle, and no step started after the
 * delivery.
 */

export type OpenCodePromptState = 'sending' | 'admitted' | 'delivered';

/** One prompt the bot sent, as saved in the topic's state. */
export interface OpenCodePromptRecord {
  sessionId: string;
  /** The bot's id of the prompt — the server's inbox and history id of it. */
  messageId: string;
  text: string;
  state: OpenCodePromptState;
  /** Its mid-turn answer is watched (`utils/midTurnAnswerWatch.ts`). */
  isWatched: boolean;
  savedAt: number;
  /** A step began after the delivery (the model is working on it). */
  isStepStarted?: boolean;
  /** The id was refused once (409) and replaced. */
  isRenewed?: boolean;
}

/** What a POST of the prompt came back with. */
export type OpenCodePromptPostResult =
  | { kind: 'admitted' }
  /** 409: the id belongs to something else; `newMessageId` is the id to post under instead. */
  | { kind: 'conflict'; newMessageId: string }
  /** No answer: the request may or may not have reached the server. */
  | { kind: 'noAnswer' }
  /** Any other refusal (the session is gone, a bad request): the prompt did not go in. */
  | { kind: 'refused'; status: number; message: string };

/** What the server shows of a session at a reconcile. */
export interface OpenCodePromptView {
  /** Ids of the user items still waiting in the session's inbox (`GET /api/session/:id/inbox`). */
  inboxIds: readonly string[];
  /** Ids of the user messages in the session's history (`GET /api/session/:id/message`, paged far enough back). */
  historyUserIds: readonly string[];
  /** The session runs an execution now (`GET /api/session/active`). */
  isExecutionActive: boolean;
}

/** What the adapter does for one record after a reconcile. */
export type OpenCodePromptAction =
  | { kind: 'keep'; record: OpenCodePromptRecord }
  /** POST it again with the SAME id. */
  | { kind: 'resend'; record: OpenCodePromptRecord }
  /** Its turn is over: clear it. */
  | { kind: 'clear' };

/** @description A new record, saved before the POST. */
export function createOpenCodePromptRecord(input: { sessionId: string; messageId: string; text: string; isWatched: boolean; now: number }): OpenCodePromptRecord {
  return { sessionId: input.sessionId, messageId: input.messageId, text: input.text, state: 'sending', isWatched: input.isWatched, savedAt: input.now };
}

/**
 * @description The record after its POST: admitted on 200; unchanged on no answer (the next reconcile decides); on a 409 the same
 * record under the new id, to be posted again; `null` when the prompt did not go in (a refusal, a second 409) — the caller tells
 * the topic and drops the record.
 */
export function applyOpenCodePromptPost(record: OpenCodePromptRecord, result: OpenCodePromptPostResult): OpenCodePromptRecord | null {
  // The answer of an earlier POST of a record an event has already moved on changes nothing.
  if (result.kind === 'noAnswer' || (result.kind !== 'refused' && record.state !== 'sending')) return record;
  if (result.kind === 'admitted') return { ...record, state: 'admitted' };
  if (result.kind === 'conflict' && !record.isRenewed) return { ...record, messageId: result.newMessageId, isRenewed: true };
  return null;
}

/** The events of a session the tracking reads. */
export type OpenCodePromptEvent =
  | { kind: 'inboxDelivered'; inboxId: string }
  | { kind: 'stepStarted' }
  | { kind: 'executionEnded' };

/** @description The record after one event of its session; `null` = its turn is over (clear it). */
export function applyOpenCodePromptEvent(record: OpenCodePromptRecord, event: OpenCodePromptEvent): OpenCodePromptRecord | null {
  switch (event.kind) {
    case 'inboxDelivered':
      return event.inboxId === record.messageId && record.state !== 'delivered' ? { ...record, state: 'delivered', isStepStarted: false } : record;
    case 'stepStarted':
      return record.state === 'delivered' && !record.isStepStarted ? { ...record, isStepStarted: true } : record;
    case 'executionEnded':
      return record.state === 'delivered' ? null : record;
  }
}

/**
 * @description Is the record's turn wedged: delivered, the session idle (no execution), and no step started after the delivery?
 * The adapter then recovers the turn (as 4.11's wedge recovery).
 */
export function checkIsOpenCodePromptWedged(record: OpenCodePromptRecord, isExecutionActive: boolean): boolean {
  return record.state === 'delivered' && record.isStepStarted !== true && !isExecutionActive;
}

/**
 * @description What to do with a record after a reconnect or a boot, from what the server shows (see the file's header):
 * delivered and the session no longer runs → clear; delivered and running → keep; still in the inbox → keep as admitted; in
 * neither → resend with the same id (a POST lost on the way, or an item the server dropped).
 */
export function reconcileOpenCodePrompt(record: OpenCodePromptRecord, view: OpenCodePromptView): OpenCodePromptAction {
  if (view.historyUserIds.includes(record.messageId)) {
    if (!view.isExecutionActive) return { kind: 'clear' };
    return { kind: 'keep', record: record.state === 'delivered' ? record : { ...record, state: 'delivered', isStepStarted: true } };
  }
  if (view.inboxIds.includes(record.messageId)) return { kind: 'keep', record: record.state === 'admitted' ? record : { ...record, state: 'admitted' } };
  return { kind: 'resend', record: { ...record, state: 'sending' } };
}
