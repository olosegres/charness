/**
 * @description The safety net for an answer to a person's message that reached a RUNNING turn (mid-turn): the model sometimes writes
 * that answer into a hidden reasoning block (a live incident: three such answers held only thinking blocks and a tool call, no text),
 * so the topic shows nothing although the agent believes it answered. Each backend that takes a message into a running turn (the
 * json-stream Claude host, OpenCode) keeps one {@link MidTurnAnswerWatch} per session: it is armed when a watched message (one the bot
 * marked: {@link checkIsMidTurnAnswerWatched}) is taken in mid-turn, marked answered by visible output after it — the agent's own text,
 * or a SUCCESSFUL call of one of the bot's send tools — and decided at the turn's end. A turn that ended normally with the watch still
 * unanswered gets ONE reminder (`midTurnAnswerReminderPrompt`), which the bot writes as its own prompt: it is never a watched message,
 * so it arms no watch of its own — no loop. A turn that failed or was interrupted gets none. A native question alone is no answer: it
 * is not one of {@link visibleAnswerToolNames}. Pure.
 */

import { getBotMcpToolBaseName } from '../scheduler/injection';

/**
 * The bot's tools whose successful call puts something in front of the person: such a call after the message counts as its answer.
 * Not `answer_request`: a watched message opened no request (a request's silent turn has the wake-ups' own reminder), so answering
 * it there fails.
 */
const visibleAnswerToolNames: readonly string[] = ['send_messages_to_user', 'send_file_to_user'];

/** What the bot writes into the conversation when a mid-turn message's turn ended with nothing visible after it. Agent-facing: English. */
export const midTurnAnswerReminderPrompt =
  '[charness] Your answer to the user\'s message that arrived mid-turn was not posted (no visible text reached the topic). Repeat it now through send_messages_to_user.';

/** One session's watch: whether a watched message taken in mid-turn still waits for visible output after it. */
export interface MidTurnAnswerWatch {
  isArmed: boolean;
  isAnswered: boolean;
  /**
   * The assistant message that was streaming when the message was posted (OpenCode, which reads a posted message only at its next
   * step): output of that message is the step before the message was read, never its answer. `null`: no such message (json-stream arms
   * at the take-in itself).
   */
  armedDuringMessageId: string | null;
}

/** How a turn ended, as far as the watch cares. */
export interface MidTurnTurnEnd {
  /** The turn ended in an error (an API error, a limit, a wedge) or was interrupted (`/esc`): nobody owes a reminder for it. */
  isFailedOrInterrupted: boolean;
}

/** What a prompt the bot forwards says about itself: who it came from and whether it opened a request. */
export interface ForwardedPromptOrigin {
  isPersonInput?: boolean;
  requestId?: string | null;
}

/** @description A watch with nothing armed: a new session, and every turn end. */
export function createIdleMidTurnAnswerWatch(): MidTurnAnswerWatch {
  return { isArmed: false, isAnswered: false, armedDuringMessageId: null };
}

/**
 * @description The watch after a watched message was taken into the running turn (json-stream) or posted into it (OpenCode, with the
 * assistant message streaming at that moment): armed, and what came before it no longer counts.
 */
export function getWatchAfterMidTurnMessage(armedDuringMessageId: string | null = null): MidTurnAnswerWatch {
  return { isArmed: true, isAnswered: false, armedDuringMessageId };
}

/**
 * @description The watch after visible output of the assistant message `outputMessageId` (`null`: the backend names none): an armed
 * watch is answered, unless the output belongs to the message that was streaming when the watched message was posted.
 */
export function getWatchAfterVisibleOutput(watch: MidTurnAnswerWatch, outputMessageId: string | null = null): MidTurnAnswerWatch {
  if (!watch.isArmed) return watch;
  if (watch.armedDuringMessageId !== null && outputMessageId === watch.armedDuringMessageId) return watch;
  return { ...watch, isAnswered: true };
}

/** @description Whether `agentToolName` is one of the bot's send tools, as the agent's CLI names it (`getBotMcpToolBaseName`). */
export function checkIsVisibleAnswerTool(agentToolName: string): boolean {
  const baseName = getBotMcpToolBaseName(agentToolName);
  return baseName !== null && visibleAnswerToolNames.includes(baseName);
}

/**
 * @description Whether a prompt the bot forwards is a message whose mid-turn answer is watched: a person's own that opened no request,
 * in a view that shows the agent's stream (`isStreamShown`; in «Answers only» the agent's text is hidden, so text could never count
 * as the answer there). A request's silent turn already gets the wake-ups' reminder (`requests/README.md`): a second one from here
 * would double it. Decided ONCE where the prompt's request is known, then carried with it (a buffered prompt keeps the decision).
 */
export function checkIsMidTurnAnswerWatched(prompt: ForwardedPromptOrigin, isStreamShown: boolean): boolean {
  return prompt.isPersonInput === true && (prompt.requestId ?? null) === null && isStreamShown;
}

/** @description Whether the turn that just ended owes the reminder: a watch armed and never answered, in a turn that ended normally. */
export function checkIsMidTurnAnswerReminderDue(watch: MidTurnAnswerWatch, turnEnd: MidTurnTurnEnd): boolean {
  return watch.isArmed && !watch.isAnswered && !turnEnd.isFailedOrInterrupted;
}
