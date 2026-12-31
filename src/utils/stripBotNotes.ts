/**
 * @description Takes off a stored prompt what the bot wrote into it for the agent: whoever shows or judges what a person said must not
 * read it as their words (TGC-120). Each note is known by its own first and last words, so a text of a person that only begins like one
 * stays whole. This module imports nothing; `stripBotNotes.test.ts` builds every note with the function that writes it, and fails when
 * its wording changes there or here alone.
 */

/** A note ahead of the person's words, or alone: it opens a line (the CLI may store two messages as one turn) and takes the blank line after it along. */
function createLeadingNotePattern(note: string): RegExp {
  return new RegExp(`(^|\\n)${note}(?:\\n\\n?|$)`, 'g');
}

/** The time of the message (`isoTimestamp.ts`), ahead of everything else. */
const messageTimePattern = /(^|\n)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\n\n/g;

const leadingNotePatterns: readonly RegExp[] = [
  // What `/sleep` did (`sleepPlan.ts`).
  createLeadingNotePattern('\\[charness\\] The operator (?:put this topic to sleep with|ran) /sleep [^]*?\\nRead this before the message below; tell the user about it, IN [^\\n]*'),
  // The work a process took with it (`lostWork.ts`).
  createLeadingNotePattern("\\[charness\\] This conversation's agent process ended while its own work was still pending [^]*?\\nCheck its state yourself \\(output files, processes, the repository\\)[^\\n]*"),
  // The header of a request (`requests/requestHeader.ts`), up to its blank line.
  /(^|\n)\[Request [^\s\]]+ · from: [^\n]*\]\nAnswer it (?:with the answer_request tool|through answer_request) \(requestId "[^\n]*\n(?:[^\n]+\n)*\n/g,
  // Its reminders: four lines each (`requests/requestHeader.ts`, `requests/answerTail.ts`).
  createLeadingNotePattern('\\[Reminder · (?:request \\S+ is still open|after your final answer to request \\S+)\\](?:\\n[^\\n]+){3}'),
  // The reminders of an answer owed (`midTurnAnswerWatch.ts`).
  createLeadingNotePattern("\\[charness\\] (?:Your answer to|No answer to) the user's message\\(s\\) that arrived mid-turn [^\\n]*"),
  // The todo reminder (`todos/nag.ts`), as a prompt of its own.
  createLeadingNotePattern('\\[Todo\\] You[^\\n]* No text reply is needed\\.'),
];

const boardPeerLine = '[^\\n]+ — (?:working now|active |asleep)[^\\n]*';
const boardDetailLine = '(?: {2}(?:[▶▷✓]|nothing in work)|… \\d+ more topics|No other topic of the project)[^\\n]*';

/** Where a person's words begin among the held prompts: an update of a tracker issue (`connectors/jira/prompt.ts`), a person's request. */
const heldPersonPromptStart = '\\n\\n\\[(?:Issue update · request |Request [^\\s\\]]+ · from: [^\\n]*\\]\\nAnswer it with )';
/**
 * What was held over a usage limit or a pause and rides the message, under a line of its own (`limitHeldPrompts.ts`): scheduled runs and
 * the bot's own prompts, whose texts have no end of their own, so all of it goes, up to a person's words among them.
 */
const heldPromptsPattern = new RegExp(
  `\\n\\n\\[Held (?:over the usage-limit wait|while this issue was paused) — not part of the message above\\](?:(?!${heldPersonPromptStart})[^])*`,
  'g',
);

/** Behind the person's words, after a blank line: the project board and the agent's own list (`todos/board.ts`, `todos/format.ts`), the todo reminder. */
const trailingNotePatterns: readonly RegExp[] = [
  heldPromptsPattern,
  new RegExp(`\\n\\n\\[Project board (?:· [^\\n]* other topics?|— changes since [^\\n]*)\\](?:\\n(?:${boardPeerLine}|${boardDetailLine}))*`, 'g'),
  /\n\nYour published todo list:(?:\n(?:▶ in work:|▷ queue \(|✓ done | {2}t\d| {2}\d+\. t\d)[^\n]*)+/g,
  /\n\n\[Todo\] You[^\n]* No text reply is needed\./g,
];

/** @description `text` without the time the bot put ahead of it: what else it put there begins behind that line. */
export function stripMessageTime(text: string): string {
  return text.replace(messageTimePattern, '$1');
}

/** @description `text` without every such note. */
export function stripBotNotes(text: string): string {
  const withoutTrailing = trailingNotePatterns.reduce((rest, pattern) => rest.replace(pattern, ''), text);
  return leadingNotePatterns.reduce((rest, pattern) => rest.replace(pattern, '$1'), withoutTrailing);
}
