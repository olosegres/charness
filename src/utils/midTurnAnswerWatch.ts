/**
 * @description The safety net for an answer to a person's message that reached a RUNNING turn (mid-turn): the model sometimes writes
 * that answer into a hidden reasoning block (a live incident: three such answers held only thinking blocks and a tool call, no text),
 * so the topic shows nothing although the agent believes it answered. Each backend that takes a message into a running turn (the
 * json-stream Claude host, OpenCode) keeps one {@link MidTurnAnswerWatch} per session: it is armed when a watched message (one the bot
 * marked: {@link checkIsMidTurnAnswerWatched}) is taken in mid-turn, marked answered by a DELIVERED answer after it — a SUCCESSFUL call
 * of one of the bot's send tools or of `answer_request`, the channel every agent is told to answer such a message through — and decided
 * at the turn's end. The agent's plain text does not count (the owner's choice): it cannot tell an answer from the narration of the
 * work, which an orchestrating agent writes in nearly every turn — in the live incident a narration line made two unanswered messages
 * read as answered. The turn's closing text does not count either: Claude Code writes one in nearly every turn, whatever it speaks of.
 *
 * A turn that ended normally with the watch still unanswered gets ONE reminder, which the bot writes as its own prompt: it is never a
 * watched message, so it arms no watch of its own — no loop. When the topic shows plain text the agent wrote since the message, the
 * reminder says that the person has that text and asks only for what is not answered there ({@link midTurnAnswerCheckPrompt};
 * `utils/midTurnPlainText.ts` picks the wording). Either wording carries the rule on what follows a delivered answer
 * (`scheduler/sentReplyRule.ts`): no further repeat, the last message may end the turn with `end_turn`, and a turn that goes on with
 * nothing more to say ends with exactly `Answered via MCP.`. A turn that failed or was interrupted gets no reminder. A native question
 * alone is no answer: it is not one of {@link answerToolNames}. Pure.
 */

import { getBotMcpToolBaseName } from '../scheduler/injection';
import type { TopicView } from '../types';
import { checkAreRequestsEnabled } from './topicView';
import { answeredViaMcpFinalText, sentReplyRuleShortText } from '../scheduler/sentReplyRule';

/**
 * The bot's tools whose successful call puts something in front of the person: such a call after the message counts as its answer.
 * `answer_request` too: a watched message opened no request, but the turn may be answering an earlier one (an answer to the agent's
 * question joins it) — its successful answer is posted, and the agent is told to write no recap of it. With no open request the call
 * fails, so it never counts in the view without requests.
 */
const answerToolNames: readonly string[] = ['send_messages_to_user', 'send_file_to_user', 'answer_request'];

/**
 * When an acknowledgement or a promise is an answer, for both reminders. No later turn of the agent comes by itself, so a promise in
 * place of an answer loses the question: live agents wrote «I'll answer after this turn» and never did. Agent-facing: English.
 */
const promiseRuleText =
  'The turn they arrived in is over: an answer put off until after it, by the user or by you, is due now, the answer itself. A short acknowledgement or a promise answers only a message that needs nothing more or that the user left for some later time. ';

/**
 * What the bot writes into the conversation when a mid-turn message's turn ended with no delivered answer after it. Each watched message
 * re-arms the watch, so one reminder stands for every message taken in since the last delivered answer: it names them all. This wording
 * is for a turn whose plain text the topic does not show. Agent-facing: English.
 */
export const midTurnAnswerReminderPrompt =
  '[charness] Your answer to the user\'s message(s) that arrived mid-turn was not sent through send_messages_to_user (plain text may not reach the user). ' +
  `${promiseRuleText}Send each such answer now through send_messages_to_user. ` +
  sentReplyRuleShortText;

/**
 * The same reminder when the topic does show plain text the agent wrote since the first of the messages: that text may hold the answers,
 * and only the agent can tell. It must learn both that the person has the text and that its reasoning reaches nobody; with nothing left
 * to send it needs words of its own to end the turn on, or it repeats the answer (Claude Code ends no turn without visible text). An
 * acknowledgement counts where it is enough ({@link promiseRuleText}): asked for one more, a live agent said in other words what its
 * closing text had just said. The ban covers all of that text, not only the answers in it: a live agent sent the turn's result once more
 * along with the answer it still owed.
 */
export const midTurnAnswerCheckPrompt =
  '[charness] No answer to the user\'s message(s) that arrived mid-turn went through send_messages_to_user. The plain text you wrote since the first of them WAS posted in the topic: the user has it, so never send any of it again, not even shortened or reworded. Your reasoning was not posted. ' +
  `Check each of those messages against that plain text. ${promiseRuleText}Answered there → nothing to send for it. ` +
  'Not answered there (a text about your other work is no answer) → send that answer alone now through send_messages_to_user. ' +
  `All answered there → send nothing, your whole final text is exactly \`${answeredViaMcpFinalText}\` (the user never sees it). ` +
  sentReplyRuleShortText;

/** One session's watch: whether a watched message taken in mid-turn still waits for a delivered answer after it. */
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
  /** It answers the agent's own question: the person asked nothing, so there is nothing to answer. */
  isAnswerToQuestion?: boolean;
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
 * @description The watch after a delivered answer of a step that READ the watched message (the backend decides which call that is:
 * json-stream counts what follows the take-in, OpenCode a call of a step whose `parentID` is that message or a later one): an armed
 * watch is answered.
 */
export function getWatchAfterDeliveredAnswer(watch: MidTurnAnswerWatch): MidTurnAnswerWatch {
  return watch.isArmed ? { isArmed: true, isAnswered: true } : watch;
}

/** @description Whether `agentToolName` is one of the bot's send tools or `answer_request`, as the agent's CLI names it (`getBotMcpToolBaseName`). */
export function checkIsAnswerTool(agentToolName: string): boolean {
  const baseName = getBotMcpToolBaseName(agentToolName);
  return baseName !== null && answerToolNames.includes(baseName);
}

/**
 * @description Whether a prompt the bot forwards is a message whose mid-turn answer is watched: a person's own that opened no request,
 * in the topic's `view` only when it is the view without requests («Stream only»). In a view with requests every message a person types opens one,
 * and a request's silent turn already gets the wake-ups' reminder (`requests/README.md`). An answer to the agent's own question
 * is watched in no view. Decided ONCE where
 * the prompt's request is known, then carried with it (a buffered prompt keeps the decision).
 */
export function checkIsMidTurnAnswerWatched(prompt: ForwardedPromptOrigin, view: TopicView): boolean {
  return prompt.isPersonInput === true && prompt.isAnswerToQuestion !== true && (prompt.requestId ?? null) === null && !checkAreRequestsEnabled(view);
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
