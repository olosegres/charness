/**
 * @description The safety net for an answer to a person's message that reached a RUNNING turn (mid-turn): the model sometimes writes
 * that answer into a hidden reasoning block (a live incident: three such answers held only thinking blocks and a tool call, no text),
 * so the topic shows nothing although the agent believes it answered. Each backend that takes a message into a running turn (the
 * json-stream Claude host, OpenCode) keeps one {@link MidTurnAnswerWatch} per session: it is armed when a watched message (one the bot
 * marked: {@link checkIsMidTurnAnswerWatched}) is taken in mid-turn, marked answered by visible output after it — the agent's own text,
 * or a SUCCESSFUL call of one of the bot's send tools or of `answer_request` — and decided at the turn's end. A turn that ended normally with the watch still
 * unanswered gets ONE reminder (`midTurnAnswerReminderPrompt`), which the bot writes as its own prompt: it is never a watched message,
 * so it arms no watch of its own — no loop. A turn that failed or was interrupted gets none. A native question alone is no answer: it
 * is not one of {@link visibleAnswerToolNames}. Pure.
 */

import { getBotMcpToolBaseName } from '../scheduler/injection';
import type { TopicView } from '../types';
import { checkAreRequestsEnabled } from './topicView';

/**
 * The bot's tools whose successful call puts something in front of the person: such a call after the message counts as its answer.
 * `answer_request` too: a watched message opened no request, but the turn may be answering an earlier one (a late answer to the agent's
 * question joins it) — its successful answer is posted, and the agent is told to write no recap of it. With no open request the call
 * fails, so it never counts in the view without requests.
 */
const visibleAnswerToolNames: readonly string[] = ['send_messages_to_user', 'send_file_to_user', 'answer_request'];

/**
 * What the bot writes into the conversation when a mid-turn message's turn ended with nothing visible after it. Each watched message re-arms
 * the watch, so one reminder stands for every message taken in since the last visible output: it names them all. Agent-facing: English.
 */
export const midTurnAnswerReminderPrompt =
  '[charness] Your answer to the user\'s message(s) that arrived mid-turn was not posted (no visible text reached the topic). Repeat each such answer now through send_messages_to_user.';

/** One session's watch: whether a watched message taken in mid-turn still waits for visible output after it. */
export interface MidTurnAnswerWatch {
  isArmed: boolean;
  isAnswered: boolean;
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
  return { isArmed: false, isAnswered: false };
}

/**
 * @description The watch after a watched message was taken into the running turn (json-stream) or posted into it (OpenCode): armed,
 * and what came before it no longer counts.
 */
export function getWatchAfterMidTurnMessage(): MidTurnAnswerWatch {
  return { isArmed: true, isAnswered: false };
}

/**
 * @description The watch after visible output of a step that READ the watched message (the backend decides which output that is:
 * json-stream counts what follows the take-in, OpenCode what a step whose `parentID` is that message or a later one wrote): an armed
 * watch is answered.
 */
export function getWatchAfterVisibleOutput(watch: MidTurnAnswerWatch): MidTurnAnswerWatch {
  return watch.isArmed ? { isArmed: true, isAnswered: true } : watch;
}

/** @description Whether `agentToolName` is one of the bot's send tools or `answer_request`, as the agent's CLI names it (`getBotMcpToolBaseName`). */
export function checkIsVisibleAnswerTool(agentToolName: string): boolean {
  const baseName = getBotMcpToolBaseName(agentToolName);
  return baseName !== null && visibleAnswerToolNames.includes(baseName);
}

/**
 * @description Whether a prompt the bot forwards is a message whose mid-turn answer is watched: a person's own that opened no request,
 * in the topic's `view` only when it is the view without requests («Stream only»). In a view with requests every message a person types opens one,
 * and a request's silent turn already gets the wake-ups' reminder (`requests/README.md`); what opens none there — a late answer to the
 * agent's question, a re-asked question's label — belongs to a request the agent answers through `answer_request`, and in «Answers
 * only» the agent's text is hidden, so text could never count as the answer. Decided ONCE where the prompt's request is known, then
 * carried with it (a buffered prompt keeps the decision).
 */
export function checkIsMidTurnAnswerWatched(prompt: ForwardedPromptOrigin, view: TopicView): boolean {
  return prompt.isPersonInput === true && (prompt.requestId ?? null) === null && !checkAreRequestsEnabled(view);
}

/** @description Whether the turn that just ended owes the reminder: a watch armed and never answered, in a turn that ended normally. */
export function checkIsMidTurnAnswerReminderDue(watch: MidTurnAnswerWatch, turnEnd: MidTurnTurnEnd): boolean {
  return watch.isArmed && !watch.isAnswered && !turnEnd.isFailedOrInterrupted;
}

/**
 * @description OpenCode: whether a step whose `parentID` is `parentId` read the watched user message `watchedUserMessageId` — the id
 * the bot posted it with — or a later one (OpenCode's message ids ascend: a note, another post or OpenCode's own «Continue…» stored
 * before the step). A step whose parent is unknown (its `message.updated` never reached the bot) counts as none: at worst that turn
 * gets a reminder too many, and nothing carries over to the next turn.
 */
export function checkIsParentAtOrAfterWatchedMessage(parentId: string | undefined, watchedUserMessageId: string | null): boolean {
  return parentId !== undefined && watchedUserMessageId !== null && parentId >= watchedUserMessageId;
}
