/**
 * @description The CONTEXT BRIDGE a cross-backend fallback switch hands the new agent (`utils/fallbackChain.ts`):
 * when a topic moves between Claude Code and OpenCode the adapter changes, the new session cannot read the
 * old transcript, and the only thing it knows is what its first prompt tells it. That prompt is built here:
 * why it takes over, the folder it shares with its predecessor, the predecessor's last turns verbatim
 * (user and assistant; a long one is cut, unless the agent has not answered it), and the instruction to establish
 * the state of the work from the project itself before carrying on — then to say in one short message what the task is, what is done and what remains.
 *
 * English on purpose (an agent-facing template, like the thread-context preamble) with a baked reply-language
 * directive. Pure: the turns and labels come from the caller, so the shape is unit-tested.
 */

import { getUserPromptWithoutGlue } from '../threadContextPreamble';
import type { RecentTurn } from '../types';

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

/**
 * @description The bridge prompt. `turns` are chronological (oldest first), already capped by the caller.
 * `reason` is why the agent changes: `limit` (the previous one hit a usage limit; `resetsAtText` names when it
 * comes back, omitted when unknown) or `manual` (the operator switched the topic's backend by hand).
 * `userMessage` is text the operator sent together with a manual switch (`/opencode do X`), led by the message it replied to; passed on as it is.
 * `compactionSummary` is the summary the previous agent's own compaction left of the earlier conversation: it goes in
 * under its own heading, as context, never as a turn of the user.
 */
export function buildFallbackBridgePrompt(input: {
  fromLabel: string;
  toLabel: string;
  turns: readonly RecentTurn[];
  reason: 'limit' | 'manual';
  resetsAtText: string | null;
  userMessage?: string;
  compactionSummary?: string | null;
  replyLanguage: string;
}): string {
  const why = input.reason === 'limit'
    ? `which hit a usage limit${input.resetsAtText ? ` (it resets at ${input.resetsAtText})` : ''}`
    : "because the operator switched this topic's agent";
  const readableParts: string[] = [];
  if (input.compactionSummary) readableParts.push('the summary of the earlier conversation');
  if (input.turns.length > 0) readableParts.push('the recent turns');
  const readStep = readableParts.length > 0
    ? `Read ${readableParts.join(' and ')} below to understand the task and where it stopped.`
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
  if (input.userMessage) lines.push('', 'The operator also wrote, together with the switch:', input.userMessage);
  if (input.compactionSummary) {
    lines.push('', '--- Summary of the earlier conversation (written by the previous agent\'s own compaction; not a message of the user) ---', truncateTurnText(input.compactionSummary.trim(), fallbackBridgeSummaryMaxChars), '--- End of the summary ---');
  }
  if (input.turns.length === 0) {
    if (!input.compactionSummary) lines.push('', 'No turns of the previous agent are available: start from the project state and ask the user what the task is if it is not evident.');
    return lines.join('\n');
  }
  lines.push('', `--- Last ${input.turns.length} turn(s) of ${input.fromLabel} (oldest first) ---`);
  const lastAnswerIndex = input.turns.map((turn) => turn.role).lastIndexOf('assistant');
  for (const [index, turn] of input.turns.entries()) {
    const label = turn.role === 'user' ? 'User' : 'Assistant';
    // The accounts note's figures are of the moment it was written: a new agent must not read them as today's.
    const text = (turn.role === 'user' ? getUserPromptWithoutGlue(turn.text) : turn.text).trim();
    lines.push('', `${label}:`, index > lastAnswerIndex ? text : truncateTurnText(text));
  }
  lines.push('', '--- End of the previous agent\'s turns ---');
  return lines.join('\n');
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
