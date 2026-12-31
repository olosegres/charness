/**
 * @description Takes the note about the open questions (`openQuestionPlan.ts` `buildOpenQuestionsNote`) off a stored prompt: it is the
 * bot's glue, so whoever shows or judges what a person said must not read it — least of all an agent that takes the conversation over,
 * which would follow its ids. This module imports nothing; `stripOpenQuestionsNote.test.ts` fails when the note's wording changes
 * here or there alone. Stored conversations hold the note of older versions too, which ended with «with that id.]».
 */

/** The note's fixed first line, one line per open question, its fixed last line, and the blank line ahead of what follows it. */
const notePattern = /(^|\n)\[Your open questions in this topic; this message may answer one of them:\n(?:- [^\n]*\n)+If it does, act on the answer and call close_question(?: with that id)?\.[^\n]*\]\n\n/g;

/** @description `text` without every such note that opens a line of it (the CLI may store two messages as one turn). */
export function stripOpenQuestionsNote(text: string): string {
  return text.replace(notePattern, '$1');
}
