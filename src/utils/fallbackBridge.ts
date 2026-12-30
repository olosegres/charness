/**
 * @description The CONTEXT BRIDGE a cross-backend fallback switch hands the new agent (`utils/fallbackChain.ts`):
 * when a topic moves between Claude Code and OpenCode the adapter changes, the new session cannot read the
 * old transcript, and the only thing it knows is what its first prompt tells it. That prompt is built here:
 * why it takes over, the folder it shares with its predecessor, the predecessor's last turns verbatim
 * (user and assistant; a long one is cut, unless the agent has not answered it), and the instruction to establish
 * the state of the work from the project itself before carrying on — then to say in one short message what the task is, what is done and what remains.
 *
 * A topic whose bot moved to OpenCode 2 gets the same turns and summary another way ({@link buildUpgradeHandover}): the agent
 * is told of them ahead of the person's next message and answers that message, instead of reporting where the work stands.
 *
 * English on purpose (an agent-facing template, like the thread-context preamble) with a baked reply-language
 * directive. Pure: the turns and labels come from the caller, so the shape is unit-tested.
 */

import { checkIsTellingTurn, getUserPromptWithoutGlue } from '../threadContextPreamble';
import type { RecentTurn } from '../types';
import { buildEarlierConversationBlock, splitEarlierConversationBlock } from './earlierConversationBlock';

/** How many of the previous agent's last turns the bridge carries (user and assistant turns alike). */
export const fallbackBridgeTurnLimit = 6;

/**
 * A single turn longer than this is cut in the middle — the bridge is a hand-over, not a transcript copy. Not one after the previous
 * agent's last answer: that agent may not have read it, and the bridge is then the only place its words are left.
 */
export const fallbackBridgeTurnMaxChars = 2500;

/** The compaction summary of the earlier conversation is cut the same way above this: it is the longest text a bridge carries. */
export const fallbackBridgeSummaryMaxChars = 8000;

const bridgeMarker = '[Backend switch]';
const bridgeUserMessageLine = 'The operator also wrote, together with the switch:';
const bridgeNoTurnsLineStart = 'No turns of the previous agent are available:';
const bridgeSummaryHeading = '--- Summary of the earlier conversation (written by the previous agent\'s own compaction; not a message of the user) ---';
const bridgeTurnsHeadingStart = '--- Last ';

/**
 * @description The bridge prompt. `turns` are chronological (oldest first), already capped by the caller.
 * `reason` is why the agent changes: `limit` (the previous one hit a usage limit; `resetsAtText` names when it
 * comes back, omitted when unknown) or `manual` (the operator switched the topic's backend by hand).
 * `userMessage` is text the operator sent together with a manual switch (`/opencode do X`), led by the message it replied to; passed on as it is.
 * `compactionSummary` is the summary the previous agent's own compaction left of the earlier conversation: it goes in
 * under its own heading, as context, never as a turn of the user.
 * `isEarlierConversationAbove`: the prompt opens with what an earlier session said ({@link buildUpgradeHandover}), so a bridge with
 * nothing of its own must not say that nothing is known.
 */
export function buildFallbackBridgePrompt(input: {
  fromLabel: string;
  toLabel: string;
  turns: readonly RecentTurn[];
  reason: 'limit' | 'manual';
  resetsAtText: string | null;
  userMessage?: string;
  compactionSummary?: string | null;
  isEarlierConversationAbove?: boolean;
  replyLanguage: string;
}): string {
  const isEarlierConversationAbove = input.isEarlierConversationAbove === true;
  const turns = getTurnsBesideSummary(input);
  const why = input.reason === 'limit'
    ? `which hit a usage limit${input.resetsAtText ? ` (it resets at ${input.resetsAtText})` : ''}`
    : "because the operator switched this topic's agent";
  const readableParts: string[] = [];
  if (input.compactionSummary) readableParts.push('the summary of the earlier conversation');
  if (turns.length > 0) readableParts.push('the recent turns');
  const readStep = readableParts.length > 0 || isEarlierConversationAbove
    ? `Read ${[...(isEarlierConversationAbove ? ['the earlier conversation above'] : []), ...(readableParts.length > 0 ? [`${readableParts.join(' and ')} below`] : [])].join(', then ')} to understand the task and where it stopped.`
    : 'Find out the task and where it stopped; none of the previous conversation is available below.';
  const lines: string[] = [
    `${bridgeMarker} You (${input.toLabel}) are taking this conversation over from ${input.fromLabel}, ${why}. You work in the same project folder, but you cannot see its transcript.`,
    '',
    'Do this now:',
    `1. ${readStep}`,
    '2. Establish the real state of the work from the project itself (git status, git diff, git log, the files mentioned) — trust the folder over the transcript when they disagree.',
    `3. Reply IN ${input.replyLanguage} with ONE short message: the task as you understand it, what is already done, what remains.`,
    '4. Then continue the work from where it stopped, without redoing what is done.',
  ];
  if (input.userMessage) lines.push('', bridgeUserMessageLine, input.userMessage);
  if (turns.length === 0 && !input.compactionSummary) {
    if (!isEarlierConversationAbove) lines.push('', `${bridgeNoTurnsLineStart} start from the project state and ask the user what the task is if it is not evident.`);
    return lines.join('\n');
  }
  lines.push(...getConversationLines({ turns, compactionSummary: input.compactionSummary }, { turnsOf: ` of ${input.fromLabel}`, endLine: "--- End of the previous agent's turns ---" }));
  return lines.join('\n');
}

/** What was read of a conversation for the agent that goes on without it. */
export interface HandedOverConversation {
  turns: readonly RecentTurn[];
  compactionSummary?: string | null;
}

/**
 * @description The block told ahead of the next message once the bot has moved to OpenCode 2: what was said in the session the agent
 * cannot see; `null`: it could not be read.
 */
export function buildUpgradeHandover(conversation: HandedOverConversation | null): string {
  const lines = ["The bot has moved to another version of OpenCode, so this topic's conversation goes on in a new session. You cannot see the earlier one."];
  if (conversation === null) {
    lines.push('It could not be read. If the message below refers to something you do not know, say so and ask.');
  } else {
    lines.push('What follows is from it. Use it as context, do not retell it, and answer the message below it.');
    lines.push(...getConversationLines({ ...conversation, turns: getTurnsBesideSummary(conversation) }, { turnsOf: '', endLine: '--- End of the turns ---' }));
  }
  return buildEarlierConversationBlock(lines);
}

/**
 * The turns worth handing over. A backend may keep its compaction summary as an answer too: told as the summary, it is no turn beside it. A
 * prompt that was only the bot's own is none either, unless it told of a still earlier session.
 */
function getTurnsBesideSummary({ turns, compactionSummary }: HandedOverConversation): RecentTurn[] {
  const summary = compactionSummary?.trim();
  return turns
    .filter(checkIsTellingTurn)
    .filter((turn) => !summary || turn.role !== 'assistant' || turn.text.trim() !== summary);
}

/**
 * The summary and the turns under their headings, each cut to its length. What a turn's prompt itself told of a still earlier session
 * stays, cut like a summary.
 */
function getConversationLines({ turns, compactionSummary }: HandedOverConversation, { turnsOf, endLine }: { turnsOf: string; endLine: string }): string[] {
  const lines: string[] = [];
  if (compactionSummary) {
    lines.push('', bridgeSummaryHeading, truncateTurnText(compactionSummary.trim(), fallbackBridgeSummaryMaxChars), '--- End of the summary ---');
  }
  if (turns.length === 0) return lines;
  lines.push('', `${bridgeTurnsHeadingStart}${turns.length} turn(s)${turnsOf} (oldest first) ---`);
  const lastAnswerIndex = turns.map((turn) => turn.role).lastIndexOf('assistant');
  for (const [index, turn] of turns.entries()) {
    const label = turn.role === 'user' ? 'User' : 'Assistant';
    const earlier = turn.role === 'user' ? splitEarlierConversationBlock(turn.text).block : null;
    if (earlier !== null) lines.push('', 'Told to the agent ahead of the next message, about a still earlier session:', truncateTurnText(earlier, fallbackBridgeSummaryMaxChars));
    // The accounts note's figures are of the moment it was written: a new agent must not read them as today's.
    const text = (turn.role === 'user' ? getUserPromptWithoutGlue(turn.text) : turn.text).trim();
    if (text !== '') lines.push('', `${label}:`, index > lastAnswerIndex ? text : truncateTurnText(text));
  }
  lines.push('', endLine);
  return lines;
}

/** Cut the middle of an over-long turn, keeping its head and tail (the ask and the outcome are at the ends). */
export function truncateTurnText(text: string, maxChars: number = fallbackBridgeTurnMaxChars): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor((maxChars - 20) / 2);
  return `${text.slice(0, half)}\n[… ${text.length - 2 * half} characters cut …]\n${text.slice(-half)}`;
}

/** Whether a prompt is a bridge (the request ledger and the trace must not read it as the user's own text). */
export function checkIsFallbackBridgePrompt(text: string): boolean {
  return text.startsWith(bridgeMarker);
}

/** @description What the person wrote together with the switch, off its bridge; `''`: nothing, the rest is the bot's and the previous agent's. */
export function getUserMessageOfBridge(bridge: string): string {
  const lineAt = bridge.indexOf(`\n${bridgeUserMessageLine}\n`);
  if (lineAt === -1) return '';
  const rest = bridge.slice(lineAt + bridgeUserMessageLine.length + 2);
  const end = [bridgeSummaryHeading, bridgeTurnsHeadingStart, bridgeNoTurnsLineStart].map((heading) => rest.indexOf(`\n\n${heading}`)).find((index) => index !== -1);
  return rest.slice(0, end).trim();
}
