/**
 * @description The one rule on what an agent writes after `send_messages_to_user` delivered something (TGC-69): that message IS its reply,
 * so the turn's final text never repeats it. Before, the tool said it did «NOT replace your normal reply at the end of a turn», and
 * nearly every answer reached the owner twice — once through the tool, once as the turn's final text (word for word, summarised, or in
 * English). Something more to say goes through the tool again.
 *
 * The LAST message of a turn may carry `end_turn: true`: once every item is delivered, the tool says so in its result
 * ({@link sendEndTurnConfirmation}) and the bot's `PostToolUse` hook (`hooks/claudeSendEndTurnHook.ts`, written into the Claude launch
 * settings by `utils/claudeCompactHook.ts`) answers `{"continue": false}`: Claude Code ends the turn right at the tool, with no further
 * model request — the repeat is never generated. A failed, partial or unknown delivery carries no confirmation, so the turn goes on and
 * the agent sees the result. Claude Code does not let a turn end without visible text any other way, so a turn that goes on after its
 * last send (no mark, the frozen tmux backend, OpenCode — where the mark is only advice) and has nothing more to say ends with exactly
 * {@link answeredViaMcpFinalText}, which the bot never posts to the topic (`utils/answeredPhraseFilter.ts`). A turn that delivered nothing through the tool answers in plain text as before; a `[Request]` message
 * keeps its `answer_request` rules.
 *
 * The send tool and, in a Telegram topic, `answer_request` also take `reply_to` (TGC-74): the agent's earlier message a call points back
 * at, mostly a question it reminds of. Its words and the lines that say no reply was linked are here too.
 *
 * The tool description carries the whole rule ({@link sentReplyRuleText}); the always-read instructions and the mid-turn reminder carry
 * it in short ({@link sentReplyRuleShortText}). Agent-facing: English. Pure: imports nothing but types, so the hook process stays light.
 */

import type { ReplyOutcome } from '../utils/sentIdsSummary';

/** The whole final text of a turn whose answer went out through `send_messages_to_user` and that has nothing more to say. */
export const answeredViaMcpFinalText = 'Answered via MCP.';

/** The send tool's argument that marks its message as the turn's last. */
export const sendEndTurnArgumentName = 'end_turn';

/** The rule in full, as the send tool's description states it. */
export const sentReplyRuleText =
  'A message delivered through send_messages_to_user IS your reply to the user. Never repeat, summarise or translate it in plain text. ' +
  'If you have something more to tell the user, call send_messages_to_user again. ' +
  `When it is your last message and you will do nothing more in this turn, set ${sendEndTurnArgumentName}: true (never on an answer sent ` +
  'in the middle of work): on Claude Code the bot then ends your turn right at this call, once every item is delivered. ' +
  'If your turn goes on after your last send anyway (no mark, or another CLI) and you have nothing more to say, your whole final text ' +
  `is exactly: \`${answeredViaMcpFinalText}\` ` +
  'A turn that delivered nothing through it answers in plain text as usual; a failed delivery is not an answer.';

/** The rule in short, for the always-read instructions and the mid-turn reminder: never repeat; more → again; last → the mark; else the phrase. */
export const sentReplyRuleShortText =
  'What it delivers IS your reply: never repeat, summarise or translate it in text; more to say → call it again. ' +
  `Last message, no more work → ${sendEndTurnArgumentName}: true (Claude Code ends the turn there; never mid-work); ` +
  `else nothing more to say → your whole final text is exactly \`${answeredViaMcpFinalText}\``;

/** The argument of the send tools that makes the call's first text a reply. */
export const sendReplyToArgumentName = 'reply_to';

export const sendReplyToArgumentDescription =
  'A message id from an earlier result of yours in this topic: the first text message of this call is posted as a reply to it, so one tap ' +
  'opens that message. Use it when you remind the user of your earlier question, or point at an earlier message of your own. One id per call.';

/** @description The line a result adds when `reply_to` (`messageId`) was asked for and no reply was linked; `null` otherwise. */
export function getReplyResultLine(replyOutcome: ReplyOutcome | undefined, messageId: number | undefined): string | null {
  if (replyOutcome === 'noText') return `${sendReplyToArgumentName} needs a text item; sent without a reply.`;
  if (replyOutcome === 'notInTopic') return `${sendReplyToArgumentName} ${messageId}: not one of your recent messages in this topic; sent without a reply.`;
  if (replyOutcome !== 'lost') return null;
  return `${sendReplyToArgumentName} ${messageId}: could not be linked, that message is most likely deleted; sent without a reply. ` +
    'If the question still needs an answer, send it again in full.';
}

/** What the argument's own description says. */
export const sendEndTurnArgumentDescription =
  'true = this is your LAST message and you will do nothing more in this turn. On Claude Code the bot then ends your turn right here once ' +
  `every item is delivered, with no final text; if your turn goes on, your whole final text is exactly \`${answeredViaMcpFinalText}\` ` +
  'Never on an answer sent in the middle of work. A failed or partial delivery does not end the turn.';

/**
 * The sentence the tool's result carries when `end_turn` was set and every item was delivered — the ONLY signal the hook ends the turn on.
 * Text JSON leaves unescaped (no quote, no backslash), so the hook finds it in the raw `tool_response`. Both hooks of a launch get it
 * as an ARGUMENT baked into that launch's settings ({@link ClaudeEndTurnSend}), never from the code they run: Claude Code reads the
 * settings once at its start while `dist/` changes under it, so a later change of this sentence can only cost a session launched
 * before it the stop (its baked sentence no longer matches the result), never the inbox note one hook would take and the other drop.
 */
export const sendEndTurnConfirmation = '[charness] end_turn: every message was delivered; on Claude Code your turn ends here.';

/** The rest of that result: what to do when the turn goes on (OpenCode, the tmux backend). */
const sendEndTurnGoesOnText = `If it goes on, your whole final text is exactly \`${answeredViaMcpFinalText}\``;

/** What the result says when `end_turn` was set but not every item landed: the turn goes on, the agent decides what to do. */
export const sendEndTurnNotAppliedText = '[charness] end_turn was not applied: not every message was delivered, so your turn goes on.';

/**
 * @description The line a delivered send adds to its result for `end_turn`: the confirmation when it was set and nothing is left
 * undelivered, the not-applied note when it was set and something did not land, nothing when it was not set.
 */
export function getSendEndTurnResultLine(input: { isEndTurn: boolean; undeliveredCount: number }): string | null {
  if (!input.isEndTurn) return null;
  return input.undeliveredCount === 0 ? `${sendEndTurnConfirmation} ${sendEndTurnGoesOnText}` : sendEndTurnNotAppliedText;
}

/** What the hook prints to end the turn (Claude Code: «If `false`, Claude ends its turn after the hook runs»). */
export const sendEndTurnHookOutput = JSON.stringify({ continue: false, stopReason: 'The message was delivered; the turn ends here (end_turn).' });

/**
 * The send that ends a turn, as ONE launch's two `PostToolUse` hooks know it (the end-turn hook and the inbox hook beside it,
 * `utils/claudeCompactHook.ts`): the send tool's name as Claude Code calls it and the confirmation sentence its result carries. One value
 * per launch is passed to both, so they always agree on which call ends the turn — the inbox is left exactly where the stop comes.
 */
export interface ClaudeEndTurnSend {
  sendToolName: string;
  confirmation: string;
}

/** @description Whether `value` is a plain object. */
function checkIsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @description Whether the `PostToolUse` hook input (`hookInput`, the parsed stdin) is a send that ends the turn: the main agent's own
 * (a sub-agent's input carries `agent_id`) call of `endTurnSend.sendToolName` with `end_turn: true`, whose result carries
 * `endTurnSend.confirmation` — the tool writes it only when every item was delivered. A failed call never reaches `PostToolUse`. An
 * empty confirmation (a command that passed none) matches nothing.
 */
export function checkShouldEndTurnAfterSend(hookInput: unknown, endTurnSend: ClaudeEndTurnSend): boolean {
  const { sendToolName, confirmation } = endTurnSend;
  if (confirmation === '' || !checkIsObject(hookInput)) return false;
  if (hookInput.hook_event_name !== 'PostToolUse' || hookInput.tool_name !== sendToolName) return false;
  if (typeof hookInput.agent_id === 'string' && hookInput.agent_id !== '') return false;
  const toolInput = hookInput.tool_input;
  if (!checkIsObject(toolInput) || toolInput[sendEndTurnArgumentName] !== true) return false;
  return JSON.stringify(hookInput.tool_response ?? null).includes(confirmation);
}
