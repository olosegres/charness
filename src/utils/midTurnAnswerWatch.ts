/**
 * @description The safety net for an answer to a person's message that reached a RUNNING turn (mid-turn): the model sometimes writes
 * that answer into a hidden reasoning block (a live incident: three such answers held only thinking blocks and a tool call, no text),
 * so the topic shows nothing although the agent believes it answered. Each backend that takes a message into a running turn (the
 * json-stream Claude host, OpenCode) keeps one {@link MidTurnAnswerWatch} per session: it is armed when a person's message is taken in
 * mid-turn, marked answered by visible output after it — text the bot posts, or a call of one of the bot's send tools — and decided at
 * the turn's end. A turn that ended normally with the watch still unanswered gets ONE reminder (`midTurnAnswerReminderPrompt`), which the
 * bot writes as its own prompt: it is no person's message, so it never arms a watch of its own — no loop. A turn that failed or was
 * interrupted gets none. A native question alone is no answer: it is not one of {@link visibleAnswerToolNames}. Pure.
 */

import { schedulerMcpServerName } from '../scheduler/injection';

/** The bot's tools whose call puts something in front of the person: a call of one after the message counts as its answer. */
const visibleAnswerToolNames: readonly string[] = ['send_messages_to_user', 'send_file_to_user', 'answer_request'];

/** What the bot writes into the conversation when a mid-turn message's turn ended with nothing visible after it. Agent-facing: English. */
export const midTurnAnswerReminderPrompt =
  '[charness] Your answer to the user\'s message that arrived mid-turn was not posted (no visible text reached the topic). Repeat it now through send_messages_to_user.';

/** One session's watch: whether a person's message taken in mid-turn still waits for visible output after it. */
export interface MidTurnAnswerWatch {
  isArmed: boolean;
  isAnswered: boolean;
}

/** How a turn ended, as far as the watch cares. */
export interface MidTurnTurnEnd {
  /** The turn ended in an error (an API error, a limit) or was interrupted (`/esc`): nobody owes a reminder for it. */
  isFailedOrInterrupted: boolean;
}

/** @description A watch with nothing armed: a new session, and every turn end. */
export function createIdleMidTurnAnswerWatch(): MidTurnAnswerWatch {
  return { isArmed: false, isAnswered: false };
}

/** @description The watch after a person's message was taken into the running turn: armed, and what came before it no longer counts. */
export function getWatchAfterMidTurnMessage(): MidTurnAnswerWatch {
  return { isArmed: true, isAnswered: false };
}

/** @description The watch after visible output: an armed one is answered; one with nothing armed stays as it is. */
export function getWatchAfterVisibleOutput(watch: MidTurnAnswerWatch): MidTurnAnswerWatch {
  return watch.isArmed ? { isArmed: true, isAnswered: true } : watch;
}

/**
 * @description Whether `agentToolName` is a call of one of the bot's send tools, as the agent's CLI names it: `mcp__charness__<tool>`
 * in Claude Code, `charness_<tool>` in OpenCode.
 */
export function checkIsVisibleAnswerTool(agentToolName: string): boolean {
  return visibleAnswerToolNames.some((toolName) =>
    agentToolName === `mcp__${schedulerMcpServerName}__${toolName}` || agentToolName === `${schedulerMcpServerName}_${toolName}`);
}

/**
 * @description Whether a prompt the bot forwards is a message whose mid-turn answer is watched: a person's own that opened no request.
 * A request's silent turn already gets the wake-ups' reminder (`requests/README.md`): a second one from here would double it.
 */
export function checkIsMidTurnAnswerWatched(prompt: { isPersonInput?: boolean; requestId?: string | null }): boolean {
  return prompt.isPersonInput === true && (prompt.requestId ?? null) === null;
}

/** @description Whether the turn that just ended owes the reminder: a watch armed and never answered, in a turn that ended normally. */
export function checkIsMidTurnAnswerReminderDue(watch: MidTurnAnswerWatch, turnEnd: MidTurnTurnEnd): boolean {
  return watch.isArmed && !watch.isAnswered && !turnEnd.isFailedOrInterrupted;
}
