/**
 * @description Pure plan for «a question the agent asked never stops its work»: how long a question waits for the owner
 * (the «question wait» setting and its resolution), what the agent is told when the wait ends and the question is set aside,
 * what it is told when the answer comes later, how a typed message is routed while questions wait or are set aside, and how
 * many set-aside questions stay open at once.
 *
 * The bot owns every side effect (the timer, the deny / reply to the CLI, the Telegram edit and pin, the delivery of the late
 * answer); this module only decides and words — so the rules are unit-testable without a live agent. The texts here are
 * agent-facing English, never i18n, and the only place the model learns what «set aside» means: they are literal and
 * never phrased as the user's words.
 */

import { getQuestionReplyRoute, migratePendingQuestionState } from '../openCodeQuestionFlow';
import type { OpenCodeQuestion, PendingQuestionState, ReAskedQuestionRecord, SetAsideQuestionRecord } from '../types';
import { neutraliseHeaderLookalikes } from './authorMark';
import { formatLocalClockWithDateIfNotToday } from './localClock';
import { defaultQuestionWaitChoice, questionWaitMs, type QuestionWaitChoice } from './questionWaitChoices';

/** The most questions set aside and still open in one conversation; a further one closes the oldest. */
export const maxSetAsideQuestions = 5;

/**
 * @description The wait that applies to a topic: its own choice, else General's (the instance default), else
 * {@link defaultQuestionWaitChoice}.
 */
export function resolveQuestionWait(
  topicChoice: QuestionWaitChoice | undefined,
  generalChoice: QuestionWaitChoice | undefined,
): QuestionWaitChoice {
  return topicChoice ?? generalChoice ?? defaultQuestionWaitChoice;
}

/**
 * @description How long from `nowMs` until a question asked at `askedAtMs` is to be set aside: `0` when its wait is over
 * (also a `dontWait`), `null` when its choice never sets it aside. The point is `askedAtMs + wait` whatever the agent's
 * process looks like — the timer is armed from this at ask time and again at boot, so a restart keeps the original moment.
 * `shortenedToMs` is a test instance's own window (`CHARNESS_TEST_TIMINGS`): it cuts a finite wait to at most that, and
 * leaves `dontWait` and `untilAnswered` as they are.
 */
export function getQuestionSetAsideDelayMs(askedAtMs: number, choice: QuestionWaitChoice, nowMs: number, shortenedToMs?: number): number | null {
  const waitMs = questionWaitMs[choice];
  if (waitMs === null) return null;
  const effectiveWaitMs = shortenedToMs === undefined ? waitMs : Math.min(waitMs, shortenedToMs);
  return Math.max(askedAtMs + effectiveWaitMs - nowMs, 0);
}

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
  closedQuestions?: OpenCodeQuestion[];
}

/**
 * @description The text the agent gets at once as the result of its question: Claude's `can_use_tool` deny message, OpenCode's custom
 * answer of every open question. It says the truth — the question is in the topic, nobody answered yet, an answer arrives later as a
 * message — and tells the agent to go on, so its turn does not stop on the tool call. With the message id the agent can
 * reply to its own question (`reply_to`).
 */
export function buildQuestionAskedText(input: QuestionAskedTextInput): string {
  const givenAnswers = formatGivenAnswers(input.questions, input.answers);
  const closed = (input.closedQuestions ?? []).map((question) => `Your oldest open question (${quoteWords(getQuestionText(question))}) was closed unanswered: at most five stay open.`);
  return [
    '[Charness] Your question is in the topic; nobody has answered it yet. This is NOT an answer.',
    'Go on now with everything that does not depend on it; if nothing is left, end your turn. Do not wait for it and do not ask it again.',
    ...(input.messageId === null ? [] : [`Its message id is ${input.messageId}: use it as reply_to if you mention the question later.`]),
    input.isSubagent === true
      ? 'You are a sub-agent: the answer goes to the main agent. Finish without it and name this open question in your report.'
      : 'An answer comes as a new message headed "[Answer to your question …]". The user may also answer in an ordinary message: then act on it.',
    ...(givenAnswers === null ? [] : [givenAnswers]),
    ...closed,
  ].join('\n');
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
  isSubagent?: boolean;
}

/**
 * @description The message that carries an answer to the agent, which went on without it: names the question, the
 * answer, and asks the agent to check what it did meanwhile. The words of the question and the answer cannot open a line
 * the way one of the bot's own headers does (`neutraliseHeaderLookalikes`) — an answer may be typed by a topic member.
 */
export function buildAnswerPrompt(input: AnswerPromptInput): string {
  const asked = formatLocalClockWithDateIfNotToday(input.askedAtMs, input.nowMs);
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
      ? 'You did not wait for these answers: check whether anything you have done since conflicts with them, and adjust.'
      : 'You did not wait for this answer: check whether anything you have done since conflicts with it, and adjust.',
  ].join('\n');
}

/**
 * @description A question an agent stood on in a version of the bot that waited for its answer, as the open question it is now. `null`
 * when nothing of it is left to answer.
 */
export function createRecordOfWaitingQuestion(id: string, saved: PendingQuestionState, nowMs: number): SetAsideQuestionRecord | null {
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
export function createRecordOfReAskedQuestion(id: string, saved: ReAskedQuestionRecord, nowMs: number): SetAsideQuestionRecord {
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
const setAsideQuestionIdRadix = 36;

/**
 * @description The id of the set-aside record made from the topic's `sequence`-th set-aside question (the counter starts at 1,
 * only goes up, and is kept for the topic's lifetime — closing a record, an eviction or a new conversation never resets it). A
 * counter, not a hash or a clock: two questions can never share an id, so an old keyboard that stayed live can never answer a
 * newer question. Short, as the button data holds 64 bytes.
 */
export function createSetAsideQuestionId(sequence: number): string {
  return sequence.toString(setAsideQuestionIdRadix);
}

/**
 * @description Whether `messageId` is one of the messages that show a set-aside question: the live one (`messageId`) or, when a
 * re-post put a copy at the bottom, the original it left up (`originalMessageId`). A reply to either answers the record, and a
 * tap is honoured only on one of them.
 */
export function checkIsSetAsideRecordMessage(record: SetAsideQuestionRecord, messageId: number): boolean {
  return record.messageId === messageId || record.originalMessageId === messageId;
}

/**
 * @description The question of a set-aside record a late answer goes to: its first one still open (the questions of one call
 * are answered in order, like on screen), `null` when none is. `index` is its place in `record.questions` / `record.answers`.
 */
export function getSetAsideAnswerTarget(record: SetAsideQuestionRecord): { index: number; question: OpenCodeQuestion } | null {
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

/** @description What {@link getSetAsideRecordAskedAgain} found. */
export interface SetAsideRecordAskedAgain {
  record: SetAsideQuestionRecord;
  /** One slot per question of the call the agent asks now: what the owner answered before, `null` for a question still open. */
  answers: (string[] | null)[];
}

/**
 * @description The set-aside record the question the agent asks NOW repeats — it did not take «do not ask it again»: the same question
 * texts AND option labels (the header does not count), in the same order, as the record's whole call — the answers the owner
 * already gave ride along — or as the questions the record still has open (the rest of a call the owner answered in part, asked
 * again alone). The newest such record; `null` for a question that is new.
 */
export function getSetAsideRecordAskedAgain(records: SetAsideQuestionRecord[], questions: OpenCodeQuestion[]): SetAsideRecordAskedAgain | null {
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

/**
 * @description How a message typed in the topic is routed while a question may wait or may be set aside.
 *  - `answer` / `cancel` — a question is still waiting (the agent is blocked on it): today's route, see {@link getQuestionReplyRoute};
 *  - `answerSetAside` — the message answers the open question `questionIndex` of the set-aside record `recordId`, with `answer`
 *    (a reply: the label a bare option number names, else the typed text);
 *  - `prompt` — an ordinary message: it closes nothing and interrupts nothing, a set-aside question stays open.
 */
export type QuestionReplyRouteWithSetAside =
  | { kind: 'answer'; labels: string[] }
  | { kind: 'cancel' }
  | { kind: 'answerSetAside'; recordId: string; questionIndex: number; answer: string[] }
  | { kind: 'prompt' };

/** @description What {@link getQuestionReplyRouteWithSetAside} decides on. */
export interface QuestionReplyRouteInput {
  text: string;
  /** The Telegram message the text replies to, `null` when it is not a reply. */
  replyToMessageId: number | null;
  /** The question on screen that the agent is blocked on right now, if any. */
  liveQuestion: OpenCodeQuestion | undefined;
  /** The conversation's open set-aside questions, oldest first. */
  setAside: readonly SetAsideQuestionRecord[];
  /**
   * The message is a forward: somebody else's words are content, never control, so it answers no question (the same rule as
   * `deliverActivePrompt`'s). A waiting question is still cancelled by it, as by any other message that is not a pick.
   */
  isForwarded: boolean;
  /**
   * Whether the reply may be the answer in the person's own words. The operator's may; a topic member's answers only with an option
   * number or an option's label — their free text is an ordinary prompt, as on the waiting-question route.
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
 * @description Route a typed message, in this order. A forwarded message is somebody else's words — content, never control —
 * so it does not answer a set-aside question (1), and answers no waiting question either (2: it cancels it, like any message
 * that is not a pick).
 *  1. a REPLY to either message of a set-aside question answers that question — whatever else is open, the person named it: a
 *     bare option number in range picks that label, so does an option's own label (both read without the quotes and the closing
 *     punctuation around them, which a transcript adds), and any other text is the answer itself, as it was typed — but
 *     only where `canAnswerWithFreeText` (a topic member's other text routes on, as an ordinary message; a reply with no text routes
 *     on too);
 *  2. a question still waiting keeps its route (a number answers it, other text cancels it and goes as a prompt);
 *  3. anything else is an ordinary prompt — it never closes a set-aside question. In particular a bare number with nothing
 *     waiting is NOT an answer to one: the agent writes new numbered text right after a set-aside, and no guard on it can be kept
 *     across a restart, so a set-aside question is answered late only by a tap on its buttons or a reply to its message.
 */
export function getQuestionReplyRouteWithSetAside(input: QuestionReplyRouteInput): QuestionReplyRouteWithSetAside {
  const text = input.text.trim();

  const { replyToMessageId } = input;
  const repliedRecord = !input.isForwarded && replyToMessageId !== null
    ? input.setAside.find((record) => checkIsSetAsideRecordMessage(record, replyToMessageId))
    : undefined;
  const repliedTarget = repliedRecord ? getSetAsideAnswerTarget(repliedRecord) : null;
  if (repliedRecord && repliedTarget && text !== '') {
    // A reply is read the way it was probably meant: a voice reply's transcript carries a full stop after the «1» or the label it says.
    const meant = normaliseReplyText(text);
    const numberRoute = getQuestionReplyRoute(meant, repliedTarget.question);
    const ownLabel = meant === '' ? undefined : repliedTarget.question.options.find((option) => normaliseReplyText(option.label) === meant)?.label;
    const answer = numberRoute.kind === 'answer' ? numberRoute.labels : ownLabel !== undefined ? [ownLabel] : input.canAnswerWithFreeText ? [text] : null;
    if (answer !== null) return { kind: 'answerSetAside', recordId: repliedRecord.id, questionIndex: repliedTarget.index, answer };
  }

  if (input.liveQuestion) {
    const liveRoute = getQuestionReplyRoute(text, input.liveQuestion);
    return input.isForwarded && liveRoute.kind === 'answer' ? { kind: 'cancel' } : liveRoute;
  }

  return { kind: 'prompt' };
}

/**
 * @description Add a newly set-aside question to the conversation's list (oldest first), keeping at most
 * {@link maxSetAsideQuestions}: the oldest ones that no longer fit are handed back as `evicted`, for the bot to close as
 * «not answered» and unpin.
 */
export function addSetAsideQuestion(
  records: readonly SetAsideQuestionRecord[],
  added: SetAsideQuestionRecord,
): { records: SetAsideQuestionRecord[]; evicted: SetAsideQuestionRecord[] } {
  const all = [...records, added];
  const overflow = Math.max(all.length - maxSetAsideQuestions, 0);
  return { records: all.slice(overflow), evicted: all.slice(0, overflow) };
}
