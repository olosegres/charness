/**
 * @description Pure logic of a question's message in the topic: its body with the options and their descriptions, the text it ends
 * with, and the option a typed number picks. The bot owns all I/O.
 */

import type { OpenCodeQuestion, OpenCodeQuestionOption, PendingQuestionState } from './types';

/** Whitespace and punctuation (`. ! ? … , ; :` and their CJK forms) at the end of a text — what a label gains when it is said as a sentence ("Red" / "Red."). */
const trailingPunctuation = /[\s.!?…,;:。！？、]+$/u;

/** A label or description as a reader compares them: trimmed, without its trailing punctuation, in lower case. */
function getComparableOptionText(text: string): string {
  return text.trimStart().replace(trailingPunctuation, '').toLowerCase();
}

/**
 * @description The description to print under an option's label: the option's own, or `undefined` when there is none or
 * it only repeats the label (agents often fill the field with the label itself, and the option would show twice —
 * `1. Red` / `   Red`). A repeat is the same words compared trimmed and case-insensitively, trailing punctuation aside; a
 * description that says anything more stays.
 */
export function getOptionDescriptionToShow(option: OpenCodeQuestionOption): string | undefined {
  const { label, description } = option;
  if (!description) return undefined;
  return getComparableOptionText(description) === getComparableOptionText(label) ? undefined : description;
}

/**
 * @description Build the message-BODY text lines for ONE question: the header,
 * the question text (only when it differs from the header), then the numbered
 * option labels each followed by its description (S1 — descriptions were
 * previously discarded even though OpenCode delivers them) — except a description
 * that only repeats its label ({@link getOptionDescriptionToShow}).
 *
 * The numbering is 1-based and lines up with the inline option buttons, so a
 * user can answer by tapping a button OR by replying with the digit.
 * Descriptions go ONLY in the body (indented under the label), never on the button — buttons stay label-only under Telegram's 40-char cap.
 *
 * The lines are HTML; `renderText` turns a text of the agent into it. Injected so
 * this stays pure: the bot passes `renderAgentEmphasisHtml`.
 */
export function buildQuestionBodyLines(
  question: OpenCodeQuestion,
  renderText: (text: string) => string,
): string[] {
  const header = question.header || question.question || 'Question';
  const lines: string[] = [`❓ <b>${renderText(header)}</b>`];
  if (question.question && question.question !== header) {
    lines.push(renderText(question.question));
  }
  question.options.forEach((option, optIdx) => {
    lines.push(`${optIdx + 1}. ${renderText(option.label)}`);
    const description = getOptionDescriptionToShow(option);
    if (description) {
      // Indented under the label so it reads as that option's sub-line.
      lines.push(`   ${renderText(description)}`);
    }
  });
  return lines;
}

/**
 * @description Build the same body as {@link buildQuestionBodyLines} but with NO
 * escaping and no bold markers — the plain-text fallback used when Telegram
 * rejects the HTML render of a question.
 */
export function buildQuestionBodyLinesPlain(question: OpenCodeQuestion): string[] {
  const header = question.header || question.question || 'Question';
  const lines: string[] = [`❓ ${header}`];
  if (question.question && question.question !== header) {
    lines.push(question.question);
  }
  question.options.forEach((option, optIdx) => {
    lines.push(`${optIdx + 1}. ${option.label}`);
    const description = getOptionDescriptionToShow(option);
    if (description) lines.push(`   ${description}`);
  });
  return lines;
}

/**
 * @description How a question's message ends in the topic. A question message is never deleted: the buttons go, the
 * text stays, and the note below it says what became of the question.
 *  - `unanswered` — it was closed with no answer (a message sent instead, `/esc`, the session gone);
 *  - `askedAgain` — the same question was put again further down (re-posted to the bottom, re-asked after the idle
 *    compaction), so this copy is only the record;
 *  - `answeredInWords` — the agent closed it: the answer was in an ordinary message of the person;
 *  - `notNeeded` — the agent closed it: it does not need an answer any more.
 * An answer is a note of its own (`agent.question_answered_note`), built where the chosen label is known.
 */
export type QuestionClosing = 'unanswered' | 'askedAgain' | 'answeredInWords' | 'notNeeded';

/** How a question's message ends: a {@link QuestionClosing}, with the answer that was given, or withdrawn after so many hours without one. */
export type QuestionEnd = QuestionClosing | { answer: string } | { withdrawnAfterHours: number };

/**
 * @description The text a question's message is edited to when it ends: the same body it was posted with (header,
 * question, numbered options with their descriptions), a blank line, then `note`. `renderText` is the one
 * {@link buildQuestionBodyLines} takes; the note goes through it too, since it may carry the chosen label.
 */
export function buildClosedQuestionText(
  question: OpenCodeQuestion,
  note: string,
  renderText: (text: string) => string,
): string {
  return [...buildQuestionBodyLines(question, renderText), '', renderText(note)].join('\n');
}

/** What stands where a cut body ends. */
const cutBodyEllipsis = '…';

/**
 * @description {@link buildClosedQuestionText} as plain text: no escaping, no bold marker — what the close is edited to
 * when Telegram cannot parse the HTML render of it, the way {@link buildQuestionBodyLinesPlain} is for a post.
 *
 * `maxLength` is the most characters the text may have (a Telegram message holds a few thousand): a question that
 * filled a message when it was asked cannot take an answer note under it, and the note is the result the person looks
 * for, so the BODY gives way — first the option descriptions (what a long question is mostly made of; the labels stay,
 * they are what the answer names), then, if that is still too long, the end of the body, cut with an ellipsis. The note
 * is never cut. No limit by default.
 */
export function buildClosedQuestionPlainText(question: OpenCodeQuestion, note: string, maxLength: number = Number.POSITIVE_INFINITY): string {
  const render = (shown: OpenCodeQuestion): string => [...buildQuestionBodyLinesPlain(shown), '', note].join('\n');
  const full = render(question);
  if (full.length <= maxLength) return full;

  const withoutDescriptions: OpenCodeQuestion = { ...question, options: question.options.map((option) => ({ label: option.label })) };
  const shortened = render(withoutDescriptions);
  if (shortened.length <= maxLength) return shortened;

  const noteBlock = `\n\n${note}`;
  const bodyBudget = Math.max(maxLength - noteBlock.length - cutBodyEllipsis.length, 0);
  const body = buildQuestionBodyLinesPlain(withoutDescriptions).join('\n');
  // Whole characters up to the budget, which counts UTF-16 units as a message limit does: a code point is never split in two.
  let cutBody = '';
  for (const character of body) {
    if (cutBody.length + character.length > bodyBudget) break;
    cutBody += character;
  }
  return `${cutBody}${cutBodyEllipsis}${noteBlock}`;
}

/** The two forms a closed question's message is edited to. */
export interface ClosedQuestionForms {
  /** `null` when the text is too long to be shown in one message: then only `plain`, which is cut to fit, can go out. */
  html: string | null;
  plain: string;
}

/**
 * @description {@link buildClosedQuestionText} and its plain twin for a message of at most `maxLength` characters. Telegram counts
 * what is READ, not the tags and entities of the source, so the uncut plain text decides: it is never shorter than what is shown.
 */
export function buildClosedQuestionForms(
  question: OpenCodeQuestion,
  note: string,
  renderText: (text: string) => string,
  maxLength: number,
): ClosedQuestionForms {
  const isShownWhole = buildClosedQuestionPlainText(question, note).length <= maxLength;
  return {
    html: isShownWhole ? buildClosedQuestionText(question, note, renderText) : null,
    plain: buildClosedQuestionPlainText(question, note, maxLength),
  };
}

/** @description The label of the option a bare 1-based number names, `undefined` for a number out of range and for any other text. */
export function getOptionLabelByNumber(text: string, question: OpenCodeQuestion): string | undefined {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  return question.options[parseInt(trimmed, 10) - 1]?.label;
}

/**
 * @description A waiting question an older version of the bot saved, in the last shape such a version wrote: the oldest entries hold
 * only `{ data, messageId }`.
 *  - missing/mismatched-length `answers` → rebuilt as `[null…]` sized to the
 *    question count (the user must re-answer — the in-progress local answers
 *    were never sent to the agent anyway);
 *  - missing/out-of-range `currentIndex` → `0`.
 */
export function migratePendingQuestionState(raw: PendingQuestionState): PendingQuestionState {
  const questionCount = raw.data.questions.length;
  const hasValidAnswers =
    Array.isArray(raw.answers) && raw.answers.length === questionCount;
  const answers: (string[] | null)[] = hasValidAnswers
    ? raw.answers
    : new Array(questionCount).fill(null);

  const hasValidIndex =
    typeof raw.currentIndex === 'number' &&
    raw.currentIndex >= 0 &&
    raw.currentIndex < questionCount;
  const currentIndex = hasValidIndex ? raw.currentIndex : 0;

  return { ...raw, answers, currentIndex };
}
