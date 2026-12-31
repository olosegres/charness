/**
 * @description Pure plan for the open questions of a conversation (`connectors/telegram/commands/openQuestions.ts`): what the agent is
 * told at once as the result of its question, what it is told when the answer comes, which question a reply or a plain message answers,
 * which one the agent closes itself, and how many stay open at once.
 *
 * The bot owns every side effect; this module only decides and words, so the rules are unit-testable without a live agent. The texts
 * here are agent-facing English, never i18n, and never phrased as the user's words.
 */

import { getOptionLabelByNumber, migratePendingQuestionState } from '../openCodeQuestionFlow';
import type { OpenCodeQuestion, PendingQuestionState, QuestionCall, QuestionOver, ReAskedQuestionRecord, OpenQuestionRecord } from '../types';
import { neutraliseHeaderLookalikes } from './authorMark';
import { formatLocalClockWithDateIfNotToday } from './localClock';

/** The tool of the bot's MCP server an agent closes its own question with. */
export const closeQuestionToolName = 'close_question';

/** The most questions open in one conversation; a further one closes the oldest. */
export const maxOpenQuestions = 5;

/** How many questions whose agent did not confirm that it goes on a conversation keeps: the newest, a bound for agents that never do. */
export const maxUntoldQuestions = 10;

/** How many messages of ended questions a conversation keeps to close: the newest, a bound for a topic Telegram takes nothing in. */
export const maxUnclosedQuestionMessages = 20;

/** What a question is called to the agent: its full text, else its header. */
function getQuestionText(question: OpenCodeQuestion): string {
  return question.question || question.header || 'Question';
}

/** A multi-select answer reads as its labels in a row. */
function formatAnswer(answer: string[]): string {
  return answer.join(', ');
}

/**
 * A text of somebody's words inside a line of ours, as a JSON string: the agent cannot mistake it for a line of the text around
 * it. The line breaks (`\n` and the others a reader takes for one: U+2028, U+2029, a carriage return) go through
 * `neutraliseHeaderLookalikes` first — JSON leaves U+2028 / U+2029 raw, and an answer carries a topic member's name.
 */
function quoteWords(words: string): string {
  return JSON.stringify(neutraliseHeaderLookalikes(words));
}

/** What the agent's tool result says about a call's questions that are answered already (the call was asked again). */
function formatGivenAnswers(questions: OpenCodeQuestion[], answers: (string[] | null)[]): string | null {
  const given: string[] = [];
  questions.forEach((question, index) => {
    const answer = answers[index];
    if (answer) given.push(`${quoteWords(getQuestionText(question))} = ${quoteWords(formatAnswer(answer))}`);
  });
  return given.length > 0 ? `Answers already given in this call: ${given.join('; ')}.` : null;
}

/** The questions of a record nobody answered yet: the words of a person may answer any of them. */
export function listUnansweredQuestions(record: OpenQuestionRecord): OpenCodeQuestion[] {
  return record.questions.filter((_, index) => record.answers[index] === null);
}

/** The unanswered questions of a record, each quoted. */
function formatUnansweredQuestions(record: OpenQuestionRecord): string {
  return listUnansweredQuestions(record).map((question) => quoteWords(getQuestionText(question))).join('; ');
}

/**
 * @description The answers a call has got and its agent has not: they are kept until its last question is answered, so whatever else ends
 * the call hands them over. `null` when there are none.
 */
export function formatEarlierAnswers(record: OpenQuestionRecord): string | null {
  const pairs = record.questions.flatMap((question, index) => {
    const answer = index < record.lateFromIndex ? null : record.answers[index];
    return answer ? [`${quoteWords(getQuestionText(question))} → ${quoteWords(formatAnswer(answer))}`] : [];
  });
  return pairs.length === 0 ? null : `Answered before that: ${pairs.join('; ')}`;
}

/** @description What {@link buildQuestionAskedText} words. */
export interface QuestionAskedTextInput {
  /** The questions of the call the agent asked. */
  questions: OpenCodeQuestion[];
  /** One slot per question: the answer given already (the call was asked again), `null` while open. */
  answers: (string[] | null)[];
  /** The id of the question's message in the topic, `null` when the bot could not learn it. */
  messageId: number | null;
  isSubagent?: boolean;
  /** The questions this one closed, as one too many: the agent must not count on an answer to them. */
  closedRecords?: readonly OpenQuestionRecord[];
  /** Whether a question nobody answers is withdrawn after a time. */
  isWithdrawnInTime?: boolean;
  /** What {@link formatEarlierAnswers} says of the withdrawn call this one asks the rest of again, before its agent was told of the withdrawal. */
  earlierAnswers?: string | null;
}

/**
 * @description The text the agent gets at once as the result of its question: Claude's `can_use_tool` deny message, OpenCode's custom
 * answer of every open question. It says the truth — the question is in the topic, nobody answered yet, an answer arrives later as a
 * message — and tells the agent to go on, so its turn does not stop on the tool call. With the message id the agent can
 * reply to its own question (`reply_to`) and close it; the person sees no ids in a chat, so the agent is told to keep it to itself, as in
 * every text about a question.
 */
export function buildQuestionAskedText(input: QuestionAskedTextInput): string {
  const givenAnswers = formatGivenAnswers(input.questions, input.answers);
  const closed = (input.closedRecords ?? []).map((record) => {
    const earlierAnswers = formatEarlierAnswers(record);
    return `Your oldest open question (${formatUnansweredQuestions(record)}) was closed unanswered: at most five stay open.${earlierAnswers === null ? '' : ` ${earlierAnswers}.`}`;
  });
  return [
    '[Charness] Your question is in the topic; nobody has answered it yet. This is NOT an answer.',
    'Go on now with everything that does not depend on it; if nothing is left, end your turn. Do not wait for it and do not ask it again.',
    ...(input.messageId === null ? [] : [`Its message id is ${input.messageId}, for ${closeQuestionToolName}, and for reply_to if you mention the question later. Never write it to the user.`]),
    input.isSubagent === true
      ? 'You are a sub-agent: the answer goes to the main agent. Finish without it and name this open question in your report.'
      : `An answer comes as a new message headed "[Answer to your question …]". The user may also answer in an ordinary message: then act on it and call ${closeQuestionToolName}${input.messageId === null ? '' : ' with this id'}. Call it too when the question no longer matters. The user sees in the topic that a question is over: do not tell them so.`,
    ...(input.isWithdrawnInTime === true && input.isSubagent !== true ? ['If nobody answers in time, the question is withdrawn and you are told.'] : []),
    ...(givenAnswers === null ? [] : [givenAnswers]),
    ...(input.earlierAnswers == null ? [] : [`${input.earlierAnswers}.`]),
    ...closed,
  ].join('\n');
}

/**
 * What a Claude agent reads as the result of a question it stood on when its turn was interrupted or its process ended: a person who
 * interrupts did not answer, and did not decline either.
 */
export const questionInterruptedText = 'Your turn was interrupted before anybody answered this question. This is NOT an answer, and the user did not refuse to give one: the question stays open until it is answered or withdrawn, and you are told either way.';

const questionOverTexts: Record<QuestionOver, string> = {
  answered: '[Charness] The user has answered this question. The answer is on its way to you as a new message headed "[Answer to your question …]". Go on now; do not ask it again.',
  closed: '[Charness] This question is closed. This is NOT an answer. Go on without it.',
  withdrawn: '[Charness] Nobody answered this question in time, so it is withdrawn. This is NOT an answer. Go on now; a note about the withdrawn question tells you what to do with it.',
};

/** @description What the agent reads as the result of a question that ended before it could be told to go on (its server did not take the word). */
export function getQuestionOverText(ending: QuestionOver): string {
  return questionOverTexts[ending];
}

/** What the agent reads when its question could not be posted: nobody will see it, so nobody will answer. */
export const questionNotShownText = '[Charness] Your question could not be shown to the user. This is NOT an answer. Go on with everything that does not depend on it, and ask again later if it still matters.';

/** One answer of an answer prompt: the question and what the person answered (a label, labels or typed text). */
export interface LateAnswerEntry {
  question: OpenCodeQuestion;
  answer: string[];
}

/** @description What {@link buildAnswerPrompt} words. */
export interface AnswerPromptInput {
  /** The questions answered now — one for an ordinary question, several when a call asked several. */
  entries: [LateAnswerEntry, ...LateAnswerEntry[]];
  askedAtMs: number;
  /** The moment of the answer: a clock of an earlier day reads with its date. */
  nowMs: number;
  /** The question was withdrawn before the answer came. */
  withdrawnAtMs?: number;
  isSubagent?: boolean;
}

/**
 * @description The message that carries an answer to the agent, which went on without it: names the question, the
 * answer, and asks the agent to check what it did meanwhile. The words of the question and the answer cannot open a line
 * the way one of the bot's own headers does (`neutraliseHeaderLookalikes`) — an answer may be typed by a topic member.
 */
export function buildAnswerPrompt(input: AnswerPromptInput): string {
  const withdrawn = input.withdrawnAtMs === undefined ? '' : `, withdrawn ${formatLocalClockWithDateIfNotToday(input.withdrawnAtMs, input.nowMs)}`;
  const asked = `${formatLocalClockWithDateIfNotToday(input.askedAtMs, input.nowMs)}${withdrawn}`;
  const pairs = input.entries.map((entry) =>
    [
      `Question: ${neutraliseHeaderLookalikes(getQuestionText(entry.question))}`,
      `Answer: ${neutraliseHeaderLookalikes(formatAnswer(entry.answer))}`,
    ].join('\n'),
  );
  return [
    input.isSubagent === true ? `[Answer to a question your sub-agent asked ${asked}]` : `[Answer to your question asked ${asked}]`,
    pairs.join('\n\n'),
    input.entries.length > 1
      ? 'You did not wait for these answers: check whether anything you have done since conflicts with them, and adjust. The user sees that the questions are answered: there is nothing to close, and no need to say so.'
      : 'You did not wait for this answer: check whether anything you have done since conflicts with it, and adjust. The user sees that the question is answered: there is nothing to close, and no need to say so.',
  ].join('\n');
}

/**
 * @description A question an agent stood on in a version of the bot that waited for its answer, as the open question it is now. `null`
 * when nothing of it is left to answer.
 */
export function createRecordOfWaitingQuestion(id: string, saved: PendingQuestionState, nowMs: number): OpenQuestionRecord | null {
  const { data, messageId, originalMessageId, answers, askedAt } = migratePendingQuestionState(saved);
  const lateFromIndex = answers.findIndex((answer) => answer === null);
  if (lateFromIndex === -1) return null;
  return {
    id,
    messageId,
    ...(originalMessageId != null && originalMessageId !== messageId ? { originalMessageId } : {}),
    questions: data.questions,
    answers,
    lateFromIndex,
    askedAt: askedAt ?? nowMs,
    setAsideAt: nowMs,
  };
}

/** @description A question the idle compaction of an older version asked again and that nobody answered, as an open question; its time was not saved. */
export function createRecordOfReAskedQuestion(id: string, saved: ReAskedQuestionRecord, nowMs: number): OpenQuestionRecord {
  return {
    id,
    messageId: saved.messageId,
    ...(saved.predecessorMessageId != null ? { originalMessageId: saved.predecessorMessageId } : {}),
    questions: [saved.question],
    answers: [null],
    lateFromIndex: 0,
    askedAt: nowMs,
    setAsideAt: nowMs,
  };
}

/** Radix of a record id: letters and digits only, so the `_` that separates the parts of the button data never occurs in one. */
const openQuestionIdRadix = 36;

/**
 * @description The id of the record of the topic's `sequence`-th open question (the counter starts at 1, only goes up, and is kept
 * for the topic's lifetime — closing a record, an eviction or a new conversation never resets it). A
 * counter, not a hash or a clock: two questions can never share an id, so an old keyboard that stayed live can never answer a
 * newer question. Short, as the button data holds 64 bytes.
 */
export function createOpenQuestionId(sequence: number): string {
  return sequence.toString(openQuestionIdRadix);
}

/**
 * @description Whether `messageId` is one of the messages that show an open question: the live one (`messageId`) or, when a
 * re-post put a copy at the bottom, the original it left up (`originalMessageId`). A reply to either answers the record, and a
 * tap is honoured only on one of them.
 */
export function checkIsOpenQuestionMessage(record: OpenQuestionRecord, messageId: number): boolean {
  return record.messageId === messageId || record.originalMessageId === messageId;
}

/**
 * @description {@link checkIsOpenQuestionMessage}, or the message of the question the record is just moving on from: a reply to that one is
 * meant as an answer too, one that comes too late.
 */
export function checkIsMessageOfRecord(record: OpenQuestionRecord, messageId: number): boolean {
  return checkIsOpenQuestionMessage(record, messageId) || (record.answeredStep !== undefined && checkIsOpenQuestionMessage(record.answeredStep.before, messageId));
}

/**
 * @description The question of a record an answer goes to: its first one still open (the questions of one call
 * are answered in order, like on screen), `null` when none is. `index` is its place in `record.questions` / `record.answers`.
 */
export function getOpenAnswerTarget(record: OpenQuestionRecord): { index: number; question: OpenCodeQuestion } | null {
  const index = record.answers.findIndex((answer) => answer === null);
  if (index === -1) return null;
  const question = record.questions[index];
  return question ? { index, question } : null;
}

/**
 * A question as the check «the same question again» reads it: its text and its option labels, in order. A run of whitespace and the
 * ends do not tell two apart; the header and the option descriptions do not count. The labels are part of it because short
 * questions repeat word for word across unrelated steps («Proceed?»), and only a question with the same choices has the same answers.
 */
function getQuestionMatchKey(question: OpenCodeQuestion): string {
  const normalise = (words: string): string => words.replace(/\s+/g, ' ').trim();
  return JSON.stringify([normalise(getQuestionText(question)), question.options.map((option) => normalise(option.label))]);
}

/** @description What {@link getOpenQuestionAskedAgain} found. */
export interface OpenQuestionAskedAgain<TRecord extends QuestionCall = OpenQuestionRecord> {
  record: TRecord;
  /** One slot per question of the call the agent asks now: what the owner answered before, `null` for a question still open. */
  answers: (string[] | null)[];
}

/**
 * @description The open question the one the agent asks NOW repeats — it did not take «do not ask it again»: the same question
 * texts AND option labels (the header does not count), in the same order, as the record's whole call — the answers the owner
 * already gave ride along — or as the questions the record still has open (the rest of a call the owner answered in part, asked
 * again alone). The newest such record; `null` for a question that is new.
 */
export function getOpenQuestionAskedAgain<TRecord extends QuestionCall>(records: readonly TRecord[], questions: OpenCodeQuestion[]): OpenQuestionAskedAgain<TRecord> | null {
  if (questions.length === 0) return null;
  const askedKeys = questions.map(getQuestionMatchKey);
  const checkIsAsked = (candidates: OpenCodeQuestion[]): boolean =>
    candidates.length === askedKeys.length && candidates.every((candidate, index) => getQuestionMatchKey(candidate) === askedKeys[index]);
  for (const record of [...records].reverse()) {
    if (checkIsAsked(record.questions)) return { record, answers: record.answers };
    const openQuestions = record.questions.filter((_, index) => record.answers[index] === null);
    if (checkIsAsked(openQuestions)) return { record, answers: openQuestions.map(() => null) };
  }
  return null;
}

/** @description What a reply answers: the question `questionIndex` of the record `recordId`, with `answer` (an option's label, else the typed text). */
export interface OpenQuestionReply {
  recordId: string;
  questionIndex: number;
  answer: string[];
}

/** @description What {@link getOpenQuestionReply} decides on. */
export interface OpenQuestionReplyInput {
  text: string;
  /** The Telegram message the text replies to. */
  replyToMessageId: number;
  /** The conversation's open questions, oldest first. */
  records: readonly OpenQuestionRecord[];
  /** The message is a forward: somebody else's words are content, never control, so it answers no question. */
  isForwarded: boolean;
  /**
   * Whether the reply may be the answer in the person's own words. The operator's may; a topic member answers only with an option
   * number or an option's label — their free text is an ordinary prompt.
   */
  canAnswerWithFreeText: boolean;
}

/**
 * What does not tell two replies apart at their ends: the quotes a person wraps an option in, and the sentence punctuation a speech
 * engine puts after a lone answer («1.», «Wait for the review.»). Leading quotes and trailing quotes and punctuation only — a
 * punctuation mark inside the words stays.
 */
const replyEdgeNoise = /^[\s"'`«»“”„‘’]+|[\s"'`«»“”„‘’.,;:!?…]+$/g;

/** A reply, or an option label, as an option is matched against it: without the noise at its ends, and with no regard to the case. */
function normaliseReplyText(text: string): string {
  return text.replace(replyEdgeNoise, '').toLowerCase();
}

/**
 * The label of the option a text names — by its number, or by the option's own words —, `undefined` for any other text. Read the way it
 * was probably meant: a transcript carries a full stop after the «1» or the label it says.
 */
function getNamedOptionLabel(text: string, question: OpenCodeQuestion): string | undefined {
  const meant = normaliseReplyText(text);
  return getOptionLabelByNumber(meant, question)
    ?? (meant === '' ? undefined : question.options.find((option) => normaliseReplyText(option.label) === meant)?.label);
}

/**
 * @description The answer a typed REPLY to an open question's message (either of its messages) gives, `null` when it gives none and
 * goes on as an ordinary message. A bare option number in range picks that label, so does an option's own label (both read without the
 * quotes and the closing punctuation around them, which a transcript adds); any other text is the answer itself, as it was typed —
 * but only where `canAnswerWithFreeText`. A message that replies to nothing is {@link getPlainWordsAnswer}'s.
 */
export function getOpenQuestionReply(input: OpenQuestionReplyInput): OpenQuestionReply | null {
  const text = input.text.trim();
  if (input.isForwarded || text === '') return null;
  const record = input.records.find((candidate) => checkIsMessageOfRecord(candidate, input.replyToMessageId));
  const target = record ? getOpenAnswerTarget(record) : null;
  if (!record || !target) return null;
  const pickedLabel = getNamedOptionLabel(text, target.question);
  if (pickedLabel === undefined && !input.canAnswerWithFreeText) return null;
  return { recordId: record.id, questionIndex: target.index, answer: [pickedLabel ?? text] };
}

/** @description What {@link getPlainWordsAnswer} decides on. */
export interface PlainWordsAnswerInput {
  text: string;
  /** The message the text came in. */
  messageId: number;
  replyToMessageId: number | null;
  isForwarded: boolean;
  records: readonly OpenQuestionRecord[];
  /** The record whose question is the last thing the agent said in the topic, `null` when it said something since, or nobody knows. */
  lastSaidRecordId: string | null;
}

/** @description What {@link getPlainWordsAnswer} found: the question, the message it stands in, and the option. */
export interface PlainWordsAnswer extends OpenQuestionReply {
  messageId: number;
}

/**
 * @description The answer a message that replies to NOTHING gives: only an option number or an option's own words, and only while the
 * question is the last thing the agent said — a number typed below a list the agent wrote afterwards picks from that list. `null`: it is an
 * ordinary message. One sent before the question was in the topic (its id is lower) was not about it.
 */
export function getPlainWordsAnswer(input: PlainWordsAnswerInput): PlainWordsAnswer | null {
  if (input.isForwarded || input.replyToMessageId !== null || input.lastSaidRecordId === null) return null;
  const record = input.records.find((candidate) => candidate.id === input.lastSaidRecordId);
  const target = record ? getOpenAnswerTarget(record) : null;
  if (!record || record.messageId === null || !target || input.messageId < record.messageId) return null;
  const label = getNamedOptionLabel(input.text, target.question);
  return label === undefined ? null : { recordId: record.id, questionIndex: target.index, messageId: record.messageId, answer: [label] };
}

/** How much of a question, and of one option, the note about the open questions repeats. */
const noteQuestionMaxLength = 200;
const noteLabelMaxLength = 60;

/** `words` on one line, cut at `maxLength` characters with an ellipsis (whole characters: a pair of UTF-16 units is never split). */
function cutToLine(words: string, maxLength: number): string {
  const characters = [...words.replace(/\s+/g, ' ').trim()];
  return characters.length <= maxLength ? characters.join('') : `${characters.slice(0, maxLength - 1).join('')}…`;
}

/** A question the way the agent recognises it as its own: its words, then its options with their numbers. */
export function formatQuestionWithOptions(question: OpenCodeQuestion): string {
  const options = question.options.map((option, index) => `${index + 1}. ${cutToLine(option.label, noteLabelMaxLength)}`).join(' ');
  return `${quoteWords(cutToLine(getQuestionText(question), noteQuestionMaxLength))}${options === '' ? '' : ` (${options})`}`;
}

/** How a text for the agent names the message a question stands in, where `close_question` needs it. */
function formatQuestionMessageId(record: Pick<OpenQuestionRecord, 'messageId'>): string {
  return record.messageId === null ? 'message id unknown' : `message id ${record.messageId}`;
}

/**
 * @description The note a plain message of the operator carries while questions are open: the agent did not wait, so it is told which
 * questions these words may answer, and to close the one they do. The message ids are there only with several open, for the tool to tell them
 * apart. `null` with nothing open.
 */
export function buildOpenQuestionsNote(records: readonly OpenQuestionRecord[], nowMs: number): string | null {
  const isIdNeeded = records.length > 1;
  const lines = records.flatMap((record) => listUnansweredQuestions(record).map((question) =>
    `- ${isIdNeeded ? `${formatQuestionMessageId(record)}, ` : ''}asked ${formatLocalClockWithDateIfNotToday(record.askedAt, nowMs)}: ${formatQuestionWithOptions(question)}`));
  if (lines.length === 0) return null;
  return [
    '[Your open questions in this topic; this message may answer one of them:',
    ...lines,
    isIdNeeded
      ? `If it does, act on the answer and call ${closeQuestionToolName} with that id. If it does not, do not bring the questions up. Say nothing to the user about closing one, and never write a message id to them.]`
      : `If it does, act on the answer and call ${closeQuestionToolName}. If it does not, do not bring the question up. Say nothing to the user about closing it.]`,
  ].join('\n');
}

/**
 * @description The open question the agent closes: the one that stands in message `messageId`; without an id the only one there is. `null`:
 * none, or it cannot be told which.
 */
export function getCloseQuestionTarget<TRecord extends OpenQuestionRecord>(records: readonly TRecord[], messageId: number | undefined): TRecord | null {
  if (messageId === undefined) return records.length === 1 ? records[0] : null;
  return records.find((record) => checkIsOpenQuestionMessage(record, messageId)) ?? null;
}

/** @description What `close_question` answers when it closed `record`, with the answers that were kept for the rest of the call. */
export function buildQuestionClosedText(record: OpenQuestionRecord): string {
  const earlierAnswers = formatEarlierAnswers(record);
  return `Closed: ${formatUnansweredQuestions(record)}.${earlierAnswers === null ? '' : ` ${earlierAnswers}.`}`;
}

/** @description What `close_question` answers for a question that was withdrawn already: its answers given before, as for an open one. */
export function buildWithdrawnQuestionClosedText(record: OpenQuestionRecord): string {
  const earlierAnswers = formatEarlierAnswers(record);
  return `Noted. ${formatUnansweredQuestions(record)} was withdrawn already; nothing more comes about it.${earlierAnswers === null ? '' : ` ${earlierAnswers}.`}`;
}

/** @description What `close_question` answers when nothing was closed: why, and which questions are open. */
export function buildNothingToCloseText(records: readonly OpenQuestionRecord[], messageId: number | undefined): string {
  if (records.length === 0) return 'Nothing to close: you have no open question in this topic.';
  const reason = messageId === undefined
    ? `Nothing closed: ${records.length} questions are open, name one with message_id.`
    : `Nothing to close: no open question has the message id ${messageId}.`;
  const open = records.map((record) => `${formatQuestionMessageId(record)} (${formatUnansweredQuestions(record)})`);
  return `${reason} Open now: ${open.join(', ')}.`;
}

/** What `close_question` answers when the user answered the question a moment ago: the answer is the end of it. */
export const answerOnItsWayText = 'Nothing to close: the user has just answered this question, the answer reaches you as a message.';

/**
 * @description Add a newly asked question to the conversation's list (oldest first), keeping at most
 * {@link maxOpenQuestions}: the oldest ones that no longer fit are handed back as `evicted`, for the bot to close as
 * «not answered» and unpin.
 */
export function addOpenQuestion(
  records: readonly OpenQuestionRecord[],
  added: OpenQuestionRecord,
): { records: OpenQuestionRecord[]; evicted: OpenQuestionRecord[] } {
  const all = [...records, added];
  const overflow = Math.max(all.length - maxOpenQuestions, 0);
  return { records: all.slice(overflow), evicted: all.slice(0, overflow) };
}
