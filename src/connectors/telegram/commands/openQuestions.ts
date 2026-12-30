/**
 * An agent never waits for the answer to its question. Asking makes an OPEN QUESTION at once: a record of the conversation
 * (`state.json` `setAsideQuestions`), one message in the topic with its buttons and its pin, and the agent told «it is in the topic,
 * nobody answered yet, go on» as the result of its call (`utils/openQuestionPlan.ts` words it, the adapter's `setQuestionAside` sends
 * it). An answer, whenever it comes, reaches the agent as a new message. This module owns the order of an ask, the answers (a tap, a
 * reply to the message, an option's number or words right below it), and what else ends a question: the agent itself (`close_question`),
 * the end of its conversation, a sixth open question, and its time, which `questionWithdrawal.ts` watches: a withdrawn question loses its
 * buttons and its pin, and an answer to it still counts.
 * README: contracts.
 */
import type { Context, Telegraf } from 'telegraf';
import type { InlineKeyboardMarkup, User } from 'telegraf/typings/core/types/typegram';
import type { SessionKey } from '../../../sessionKey';
import { keyToString } from '../../../sessionKey';
import { t } from '../../../i18n';
import type { QuestionEnd } from '../../../openCodeQuestionFlow';
import type { StateStore } from '../../../state';
import type { AgentAdapter, OpenCodePendingQuestion, OpenCodeQuestion, OpenQuestionRecord, QuestionOver, QuestionStoreChanges, UnclosedQuestionMessage, UntoldQuestionRecord, WithdrawnQuestionRecord } from '../../../types';
import type { LatePromptOutcome } from '../../../utils/promptDelivery';
import type { ArrivingInputTicket } from '../../../utils/arrivingInputs';
import {
  addOpenQuestion,
  answerOnItsWayText,
  buildAnswerPrompt,
  buildNothingToCloseText,
  buildOpenQuestionsNote,
  buildQuestionAskedText,
  buildQuestionClosedText,
  buildWithdrawnQuestionClosedText,
  checkIsMessageOfRecord,
  checkIsOpenQuestionMessage,
  createRecordOfReAskedQuestion,
  createRecordOfWaitingQuestion,
  createOpenQuestionId,
  formatEarlierAnswers,
  getCloseQuestionTarget,
  getOpenQuestionReply,
  getOpenAnswerTarget,
  getOpenQuestionAskedAgain,
  getPlainWordsAnswer,
  getQuestionOverText,
  maxUnclosedQuestionMessages,
  maxUntoldQuestions,
  questionNotShownText,
  type LateAnswerEntry,
  type OpenQuestionAskedAgain,
  type PlainWordsAnswer,
} from '../../../utils/openQuestionPlan';
import { getWithdrawnWaitHours, listKeptWithdrawnQuestions } from '../../../utils/questionWithdrawPlan';
import { tellRetryDelayMs } from '../../../utils/questionTiming';
import { getAnswerWithAttribution } from '../../../utils/authorMark';
import { getTelegramTalkerContext } from '../inbound';
import { getCallbackMessageId } from './callbackMessage';
import { answerCallbackWithFittedText } from './callbackToast';
import type { ThreadEditOutcome } from '../sendOutcome';
import { buildQuestionOptionsKeyboard } from '../questionKeyboards';
import type { BotCore, ThreadMessageEdit, TopicSpeaker } from './botCore';

/** The prefix of an open question's button data: `qs_<record id>_<option index>`, and `_<question index>` for a later question of a call. */
const openQuestionButtonPrefix = 'qs_';
const openQuestionButtonPattern = new RegExp(`^${openQuestionButtonPrefix}([0-9a-z]+)_(\\d+)(?:_(\\d+))?$`);

/** After the agent's server could not be told to go on, it is tried again at most this many times (a pause of {@link tellRetryDelayMs} between). */
export const tellRetryLimit = 3;

/**
 * What became of the post of a question: `sent`; `unknown` — it may be in the topic, so it is not posted again, and the first tap on it
 * tells which message it is; `failed` — nobody sees it.
 */
export type QuestionPostOutcome = { kind: 'sent'; messageId: number } | { kind: 'unknown' } | { kind: 'failed' };

/**
 * What became of an edit of a question's message: `edited`; `gone` — the message is not in the topic; `failed` — it will not take the edit;
 * `failedForNow` — a later try may land; `unknown` — Telegram never answered: it may show the edit, and a later try makes sure.
 */
export type QuestionMessageEdit = ThreadEditOutcome;

/**
 * What the open questions need from the bot: the shared core, the lifecycle queue everything about a question runs in (the ask, the
 * answers and the close never overlap), and the few bot-owned effects around the question's message.
 */
export interface OpenQuestionPorts extends Pick<BotCore, 'withThreadLocale' | 'authoriseSpeaker' | 'replyToThread'> {
  /** The state store (assigned at boot): the saved records, the counter their ids come from, what an older version left. */
  getState: () => Pick<StateStore,
    | 'takeNextOpenQuestionSequence' | 'getOpenQuestions' | 'getWithdrawnQuestions' | 'getUntoldQuestions' | 'getUnclosedQuestionMessages' | 'updateQuestions' | 'flush' | 'pushMessageId' | 'recordAgentMessageIds'
    | 'getPendingQuestions' | 'clearPendingQuestion' | 'getReAskedQuestions' | 'clearReAskedQuestion'>;
  getThreadAdapter: (key: SessionKey) => Pick<AgentAdapter, 'setQuestionAside' | 'resyncOpenQuestion' | 'surfaceOpenQuestion'>;
  runQuestionLifecycleOp: <TResult>(key: SessionKey, op: () => Promise<TResult>) => Promise<TResult>;
  /**
   * The question takes over from the agent's live status, and what the agent said before it lands above it. Everything but the landing is
   * done when it returns; resolves once the text has landed (or its time is over).
   */
  prepareQuestionPost: (key: SessionKey) => Promise<void>;
  /** Put a note under a question's message, and `keyboard` as its buttons (none: the buttons go). Resolves what became of the text. */
  editQuestionMessageWithNote: (key: SessionKey, messageId: number, question: OpenCodeQuestion, note: string, keyboard?: InlineKeyboardMarkup) => Promise<QuestionMessageEdit>;
  /** The question's message as it was asked, with `keyboard` as its buttons; `gone`: the message is not in the topic any more. */
  redrawQuestionMessage: (key: SessionKey, messageId: number, question: OpenCodeQuestion, keyboard: InlineKeyboardMarkup | undefined) => Promise<ThreadMessageEdit>;
  /** End a question's message without deleting it (the buttons go, a note says how it ended). */
  closeQuestionMessage: (key: SessionKey, messageId: number, question: OpenCodeQuestion, ending: QuestionEnd) => Promise<QuestionMessageEdit>;
  /** Take a question's pin off. Resolves `false` when Telegram did not take that for now and a later try may work. */
  unpinMessage: (key: SessionKey, messageId: number) => Promise<boolean>;
  /** Pin a question: with its one notification (a pin pierces a muted topic), or silently. Resolves whether it is pinned. */
  pinMessage: (key: SessionKey, messageId: number, options: { isSilent: boolean }) => Promise<boolean>;
  /** Post a question as a new message of the topic with `keyboard` as its buttons. */
  sendQuestionMessage: (key: SessionKey, question: OpenCodeQuestion, keyboard: InlineKeyboardMarkup | undefined) => Promise<QuestionPostOutcome>;
  /**
   * Deliver an answer to the agent as a message of the owner's, by the state of its session: written to a live one behind whatever it is
   * doing, buffered behind a start, or waking a sleeping conversation. `noSession`: nothing could take it (the topic was told).
   * `isTapped`: a button gave it, which stays on the question then — nothing was lost, unlike words the person typed or spoke.
   * `arrival`: the ticket of the voice note it was spoken in (`utils/arrivingInputs.ts`), claimed at the write.
   */
  deliverLateAnswer: (key: SessionKey, text: string, isTapped: boolean, arrival?: ArrivingInputTicket) => Promise<LatePromptOutcome>;
  /** The next agent output starts a message of its own, below the question. */
  markNeedsNewMessage: (key: SessionKey) => void;
  /** A person answered one question of a call: the topic is in use. */
  notePersonClock: (key: SessionKey) => void;
  /** The agent was told to go on: the topic shows it working again. */
  showAgentWorking: (key: SessionKey) => void;
  /** The conversation's open questions changed: the topic's name shows whether there is one. */
  noteOpenQuestionsChanged: (key: SessionKey) => void;
  /** The open request the agent works on, `undefined` for none. */
  getRequestWorkedOn: (key: SessionKey) => string | undefined;
  /** A question asked under this request is in the topic: a word to its requester. */
  noteAskedUnderRequest: (key: SessionKey, requestId: string) => Promise<void>;
  /** Whether a question nobody answers is withdrawn in this conversation after a time (`/question_wait`). */
  checkIsWithdrawnInTime: (key: SessionKey) => boolean;
  /** Whether the start of the bot left the conversation unopened (`openCodeReopening.ts`): what its agent stands on is not known yet. */
  checkIsConversationUnopened: (key: SessionKey) => boolean;
  /** The length of an hour of that time (a test shortens it). */
  hourMs: number;
  /** The wait between two tries when the server could not be told ({@link tellRetryDelayMs} unless a test shortens it). */
  retryDelayMs?: number;
}

/**
 * Which question an answer was meant for: its index in the record and the message it replies to — `null` for a tapped button, whose
 * data names the question whatever message it is on.
 */
export interface LateAnswerTarget {
  recordId: string;
  questionIndex: number;
  messageId: number | null;
}

/** A text message of the topic as far as the answer route reads it: what it says, what it replies to, whether it is a forward. */
export interface OpenQuestionReplyCandidate {
  message_id: number;
  text: string;
  /** The message it is genuinely a reply to (`getTelegramReplyTargetId`: «post in this topic» is no reply), `null` for none. */
  replyToMessageId: number | null;
  isForwarded: boolean;
}

/** What the agent says about the question it closes: the person answered it in an ordinary message, or it is not needed any more. */
export type CloseQuestionReason = 'answered' | 'not_needed';

const closeReasonEndings: Record<CloseQuestionReason, QuestionEnd> = { answered: 'answeredInWords', not_needed: 'notNeeded' };

/** A question an older version of the bot left, now a record: what its messages still need. */
interface ConvertedQuestion {
  key: SessionKey;
  recordId: string;
  /** An earlier message of the same question that still looks open: its «asked again below» never landed. */
  unclosedPredecessorId: number | null;
}

function checkIsWithdrawnRecord(record: OpenQuestionRecord | WithdrawnQuestionRecord): record is WithdrawnQuestionRecord {
  return 'withdrawnAt' in record;
}

/** @description Build the open questions over their ports. */
export function createOpenQuestions(ports: OpenQuestionPorts) {
  const {
    getState, withThreadLocale, authoriseSpeaker, replyToThread, getThreadAdapter, runQuestionLifecycleOp, prepareQuestionPost, editQuestionMessageWithNote,
    redrawQuestionMessage, closeQuestionMessage, unpinMessage, pinMessage, sendQuestionMessage, deliverLateAnswer, markNeedsNewMessage, notePersonClock,
    showAgentWorking, noteOpenQuestionsChanged, getRequestWorkedOn, noteAskedUnderRequest, checkIsWithdrawnInTime, checkIsConversationUnopened, hourMs,
  } = ports;
  const retryDelayMs = ports.retryDelayMs ?? tellRetryDelayMs;

  /** The questions between their ask and the agent's «go on», by conversation: the agent stands on them, and will not for long. */
  const questionsInWork = new Map<string, Set<string>>();
  /** How many times telling the agent failed to reach its server, by conversation and request. */
  const replyFailures = new Map<string, number>();
  /** One pending re-try of such a reply per conversation. */
  const replyRetryTimers = new Map<string, NodeJS.Timeout>();
  /** The records whose message says the server did not confirm the «go on» reply, by conversation and record id (in memory only: a restart leaves the note, which stays true). */
  const notTakenNotes = new Set<string>();
  /**
   * The record whose question is the last thing the agent said, by conversation: an option's number typed now is meant for it. In memory
   * only: after a restart nobody knows what the agent said last.
   */
  const lastSaidQuestions = new Map<string, string>();
  /** What {@link convertSavedQuestions} turned into records and {@link showConvertedQuestions} has not drawn yet. */
  let convertedQuestions: ConvertedQuestion[] = [];

  /** What is counted for a question: the conversation and the request (or, for the notes of a record, the record id). */
  const getAttemptKey = (key: SessionKey, id: string): string => `${keyToString(key)}:${id}`;

  /** The conversation's open questions, oldest first. */
  function getOpenRecords(key: SessionKey): OpenQuestionRecord[] {
    return getState().getOpenQuestions()[keyToString(key)] ?? [];
  }

  /** The conversation's withdrawn questions, oldest first. */
  function getWithdrawnRecords(key: SessionKey): WithdrawnQuestionRecord[] {
    return getState().getWithdrawnQuestions()[keyToString(key)] ?? [];
  }

  /** The questions an answer still counts for: the open ones and the withdrawn ones. */
  function listAnswerableRecords(key: SessionKey): (OpenQuestionRecord | WithdrawnQuestionRecord)[] {
    return [...getOpenRecords(key), ...getWithdrawnRecords(key)];
  }

  /** @description Whether a message shows a question of `key` that can still be answered, an open or a withdrawn one. */
  function checkIsQuestionMessage(key: SessionKey, messageId: number): boolean {
    return listAnswerableRecords(key).some((record) => checkIsMessageOfRecord(record, messageId));
  }

  /** @description Whether `data` is of a button of such a question: it names the question, also on a message the bot never learnt of. */
  function checkIsQuestionButton(key: SessionKey, data: string): boolean {
    const recordId = openQuestionButtonPattern.exec(data)?.[1];
    return listAnswerableRecords(key).some((record) => record.id === recordId);
  }

  /** The conversation's questions whose agent did not confirm yet that it goes on, oldest first. */
  function getUntoldQuestions(key: SessionKey): UntoldQuestionRecord[] {
    return getState().getUntoldQuestions()[keyToString(key)] ?? [];
  }

  /** The open questions with `updated` in the place of the one of its id. */
  function listOpenRecordsWith(key: SessionKey, updated: OpenQuestionRecord): OpenQuestionRecord[] {
    return getOpenRecords(key).map((candidate) => (candidate.id === updated.id ? updated : candidate));
  }

  function saveUpdatedRecord(key: SessionKey, updated: OpenQuestionRecord): Promise<void> {
    return saveQuestions(key, { open: listOpenRecordsWith(key, updated) });
  }

  /** Saved on disk before it returns: a question must not be asked, or answered, twice because the bot died a moment later. */
  async function saveQuestions(key: SessionKey, changes: QuestionStoreChanges): Promise<void> {
    await getState().updateQuestions(key, changes);
    if (changes.open !== undefined) noteOpenQuestionsChanged(key);
    await getState().flush();
  }

  /**
   * What the end of `records` changes of the questions whose agent was not told to go on: raised again, it is told how its question
   * ended. Belongs in the save that ends them; nothing for a question whose agent went on. In a conversation that is not open yet its
   * agent may stand on the same question with a request the bot has not seen: there the question is kept by its words.
   */
  function buildUntoldEnding(key: SessionKey, records: readonly OpenQuestionRecord[], ending: QuestionOver): Pick<QuestionStoreChanges, 'untold'> {
    const untold = getUntoldQuestions(key);
    const checkIsEnded = (candidate: UntoldQuestionRecord): boolean => records.some((record) => record.id === candidate.recordId);
    if (checkIsConversationUnopened(key)) {
      const byRequest = untold.filter((candidate) => candidate.asked === undefined || !checkIsEnded(candidate));
      const byWords = records.map(({ id, questions, answers }): UntoldQuestionRecord => ({ recordId: id, ending, asked: { questions, answers } }));
      return { untold: [...byRequest.map((candidate) => (checkIsEnded(candidate) ? { ...candidate, ending } : candidate)), ...byWords].slice(-maxUntoldQuestions) };
    }
    return untold.some(checkIsEnded) ? { untold: untold.map((candidate) => (checkIsEnded(candidate) ? { ...candidate, ending } : candidate)) } : {};
  }

  /** The kept question of a request that is raised: known by its request, else by its words. */
  function findUntoldQuestion(key: SessionKey, asked: OpenCodePendingQuestion): UntoldQuestionRecord | undefined {
    const untold = getUntoldQuestions(key);
    const known = untold.find((candidate) => candidate.requestId === asked.requestId);
    if (known) return known;
    const calls = untold.flatMap(({ recordId, asked: call }) => (call === undefined ? [] : [{ ...call, recordId }]));
    const recordId = getOpenQuestionAskedAgain(calls, asked.questions)?.record.recordId;
    return recordId === undefined ? undefined : untold.find((candidate) => candidate.asked !== undefined && candidate.recordId === recordId);
  }

  /** The same for a question its agent now stands on with `requestId`. */
  function buildUntoldQuestion(key: SessionKey, requestId: string, recordId: string): Pick<QuestionStoreChanges, 'untold'> {
    const others = getUntoldQuestions(key).filter((candidate) => candidate.requestId !== requestId);
    return { untold: [...others, { requestId, recordId }].slice(-maxUntoldQuestions) };
  }

  /** A question known by its words so far is raised: from now on its request tells it. */
  async function keepUntoldByRequest(key: SessionKey, asked: OpenCodePendingQuestion): Promise<void> {
    const known = findUntoldQuestion(key, asked);
    if (known?.asked === undefined) return;
    const { asked: _words, ...kept } = known;
    await saveQuestions(key, { untold: getUntoldQuestions(key).map((candidate) => (candidate === known ? { ...kept, requestId: asked.requestId } : candidate)) });
  }

  /** The conversation is open, and what its agent stands on was raised: the same words asked from now on are a new question. */
  async function forgetUntoldWords(key: SessionKey): Promise<void> {
    const untold = getUntoldQuestions(key);
    const kept = untold.filter((candidate) => candidate.asked === undefined);
    if (kept.length < untold.length) await saveQuestions(key, { untold: kept });
  }

  /** The agent went on, or stands on no such question any more: the same words asked from now on are a new question. */
  async function forgetUntoldQuestion(key: SessionKey, requestId: string): Promise<void> {
    const untold = getUntoldQuestions(key);
    const kept = untold.filter((candidate) => candidate.requestId !== requestId);
    if (kept.length < untold.length) await saveQuestions(key, { untold: kept });
  }

  /** {@link forgetUntoldQuestion} from outside the lifecycle queue; never rejects: at worst its agent is told once more how it ended. */
  function forgetUntoldQuestionInTurn(key: SessionKey, requestId: string): void {
    runQuestionLifecycleOp(key, () => forgetUntoldQuestion(key, requestId))
      .catch((error) => console.error(`[openQuestions] ${keyToString(key)}: forgetting the request ${requestId} failed:`, error));
  }

  /** The withdrawn questions with `updated` in the place of the one of its id, or without it (`null`). */
  function listWithdrawnRecordsWith(key: SessionKey, recordId: string, updated: WithdrawnQuestionRecord | null): WithdrawnQuestionRecord[] {
    return getWithdrawnRecords(key).flatMap((candidate) => {
      if (candidate.id !== recordId) return [candidate];
      return updated === null ? [] : [updated];
    });
  }

  // ── the messages of the questions that are over ──

  function getUnclosedMessages(key: SessionKey): UnclosedQuestionMessage[] {
    return getState().getUnclosedQuestionMessages()[keyToString(key)] ?? [];
  }

  /** The messages the end of `record` closes: its own, and that of the question its last answer moved the call on from. */
  function listMessagesToClose({ answeredStep, ...record }: OpenQuestionRecord, ending: QuestionEnd): UnclosedQuestionMessage[] {
    const answered = answeredStep === undefined ? [] : listMessagesToClose(answeredStep.before, { answer: answeredStep.answer.join(', ') });
    const question = getOpenAnswerTarget(record)?.question ?? record.questions[0];
    return record.messageId === null || !question ? answered : [...answered, { messageId: record.messageId, question, ending }];
  }

  /**
   * Every end of a question goes through here: `changes` end it, and in the same save `messages` are kept as still to be closed, so neither a
   * stop nor a Telegram that takes nothing for now leaves one looking open. Then they are closed. Resolves whether each now shows its ending.
   */
  async function endMessages(key: SessionKey, messages: UnclosedQuestionMessage[], changes: QuestionStoreChanges = {}): Promise<boolean> {
    await saveEndedMessages(key, messages, changes);
    return closeMessages(key, messages);
  }

  function saveEndedMessages(key: SessionKey, messages: UnclosedQuestionMessage[], changes: QuestionStoreChanges): Promise<void> {
    const others = getUnclosedMessages(key).filter(({ messageId }) => !messages.some((message) => message.messageId === messageId));
    return saveQuestions(key, { ...changes, unclosed: [...others, ...messages].slice(-maxUnclosedQuestionMessages) });
  }

  /** Take the buttons and the pin of `messages`; one Telegram took both for is not tried again. */
  async function closeMessages(key: SessionKey, messages: readonly UnclosedQuestionMessage[]): Promise<boolean> {
    const closedIds = new Set<number>();
    let isEachShown = messages.length > 0;
    for (const { messageId, question, ending } of messages) {
      const edit = await closeQuestionMessage(key, messageId, question, ending);
      const isUnpinned = await unpinMessage(key, messageId);
      if (isUnpinned && edit !== 'failedForNow' && edit !== 'unknown') closedIds.add(messageId);
      isEachShown &&= edit === 'edited' || edit === 'unknown';
    }
    if (closedIds.size > 0) await saveQuestions(key, { unclosed: getUnclosedMessages(key).filter(({ messageId }) => !closedIds.has(messageId)) });
    return isEachShown;
  }

  /** @description Try the messages of `key` again that may still look like open questions. */
  function closeDueMessages(key: SessionKey): Promise<void> {
    return runQuestionLifecycleOp(key, async () => { await closeMessages(key, getUnclosedMessages(key)); });
  }

  /** The option buttons of the record's question `index`: their data names the record, and the question when it is not the first. */
  function buildOpenQuestionKeyboard(record: OpenQuestionRecord, { index, question }: { index: number; question: OpenCodeQuestion }): InlineKeyboardMarkup | undefined {
    const questionPart = index === 0 ? '' : `_${index}`;
    return buildQuestionOptionsKeyboard(question, (optionIndex) => `${openQuestionButtonPrefix}${record.id}_${optionIndex}${questionPart}`);
  }

  /** Post the question of `record` that is open: from here on it is the last thing the agent said, until it says more. */
  async function postQuestion(key: SessionKey, record: OpenQuestionRecord, target: { index: number; question: OpenCodeQuestion }): Promise<QuestionPostOutcome> {
    const kStr = keyToString(key);
    lastSaidQuestions.set(kStr, record.id);
    const post = await sendQuestionMessage(key, target.question, buildOpenQuestionKeyboard(record, target));
    if (post.kind === 'failed' && lastSaidQuestions.get(kStr) === record.id) lastSaidQuestions.delete(kStr);
    return post;
  }

  /** @description The agent said something in the topic: a number typed from now on may be about that. */
  function noteAgentSpoke(key: SessionKey): void {
    lastSaidQuestions.delete(keyToString(key));
  }

  // ── an ask ──

  /** Whether the agent stands on a question the bot is about to tell it to leave: nothing needs to free its turn. */
  function checkIsQuestionInWork(key: SessionKey): boolean {
    return questionsInWork.has(keyToString(key));
  }

  /** How the question of a request that is raised again ended, `null` for one that is open or was never asked. An answer on its way counts. */
  function getQuestionOver(key: SessionKey, asked: OpenCodePendingQuestion): QuestionOver | null {
    const untold = findUntoldQuestion(key, asked);
    if (!untold) return null;
    return untold.ending ?? (answeringRecords.has(getAttemptKey(key, untold.recordId)) ? 'answered' : null);
  }

  function endQuestionWork(key: SessionKey, requestId: string): void {
    const kStr = keyToString(key);
    const inWork = questionsInWork.get(kStr);
    inWork?.delete(requestId);
    if (inWork?.size === 0) questionsInWork.delete(kStr);
  }

  /**
   * @description The agent asked something, now or before the bot restarted (the adapter raises what it still stands on). A question
   * already in work is not taken twice. What the agent said before it starts landing at once, ahead of anything that moves next.
   */
  function handleQuestionAsked(key: SessionKey, asked: OpenCodePendingQuestion): void {
    const kStr = keyToString(key);
    const inWork = questionsInWork.get(kStr) ?? new Set<string>();
    if (inWork.has(asked.requestId)) return;
    questionsInWork.set(kStr, inWork.add(asked.requestId));
    const isAskedAgain = getQuestionOver(key, asked) !== null || getOpenQuestionAskedAgain(getOpenRecords(key), asked.questions) !== null;
    const prepared = isAskedAgain ? null : prepareForQuestion(key);
    runQuestionLifecycleOp(key, () => askQuestion(key, asked, prepared)).catch((error) => {
      console.error(`[openQuestions] ${kStr}: asking the question ${asked.requestId} failed:`, error);
      endQuestionWork(key, asked.requestId);
      // The agent stands on it still.
      countReplyFailure(key, asked.requestId, null, 'was not told about its question');
    });
  }

  /** Never rejects: the question goes to the topic whatever became of the text before it. */
  async function prepareForQuestion(key: SessionKey): Promise<void> {
    try {
      await prepareQuestionPost(key);
    } catch (error) {
      console.error(`[openQuestions] ${keyToString(key)}: the agent's text ahead of its question did not land:`, error);
    }
  }

  /**
   * One ask, in the lifecycle queue. The record is saved ahead of the post, and the agent is told last: the bot may die at any step, the
   * agent then stands on the question still, it is raised again at the start, and the record is found.
   */
  async function askQuestion(key: SessionKey, asked: OpenCodePendingQuestion, prepared: Promise<void> | null): Promise<void> {
    const over = getQuestionOver(key, asked);
    if (over !== null) {
      await keepUntoldByRequest(key, asked);
      await tellAgent(key, asked.requestId, { text: getQuestionOverText(over), answers: asked.questions.map(() => null), recordId: null });
      return;
    }
    const again = getOpenQuestionAskedAgain(getOpenRecords(key), asked.questions);
    if (again) {
      await (prepared ?? Promise.resolve());
      const shown = await postUnpostedQuestion(key, again.record);
      // As it stands now: an answer whose next question could not be posted was not taken.
      if (shown) await tellAgentQuestionIsOpen(key, asked, shown, getOpenQuestionAskedAgain([shown], asked.questions)?.answers ?? again.answers);
      else await tellAgentQuestionIsNotShown(key, asked, again.answers);
      return;
    }
    await (prepared ?? prepareForQuestion(key));
    markNeedsNewMessage(key);
    const openRequestId = getRequestWorkedOn(key);
    // The same question, withdrawn before: this one stands in its place, with the answers the call had got.
    const before = getWithdrawnQuestionAskedAgain(key, asked.questions);
    const answers = before?.answers ?? asked.questions.map(() => null);
    const isRestAskedAgain = before !== null && before.record.answers.length !== answers.length;
    const earlierAnswers = isRestAskedAgain && !before.record.isAgentTold ? formatEarlierAnswers(before.record) : null;
    const sequence = await getState().takeNextOpenQuestionSequence(key);
    const nowMs = Date.now();
    const record: OpenQuestionRecord = {
      id: createOpenQuestionId(sequence),
      messageId: null,
      ...(before === null ? {} : { originalMessageId: before.record.messageId }),
      questions: asked.questions,
      answers,
      lateFromIndex: 0,
      askedAt: nowMs,
      setAsideAt: nowMs,
      ...(asked.isSubagent === true ? { isSubagent: true } : {}),
      ...(openRequestId === undefined ? {} : { openRequestId }),
    };
    // The oldest question is closed only for one that is in the topic, so until then there may be one more.
    await saveQuestions(key, { open: [...getOpenRecords(key), record], ...buildUntoldQuestion(key, asked.requestId, record.id) });
    const posted = await postUnpostedQuestion(key, record);
    if (!posted) {
      await tellAgentQuestionIsNotShown(key, asked, record.answers);
      return;
    }
    const { records, evicted } = addOpenQuestion(getOpenRecords(key).filter((candidate) => candidate.id !== posted.id), posted);
    const evictedMessages = evicted.flatMap((closed) => listMessagesToClose(closed, 'unanswered'));
    if (evicted.length > 0) await saveEndedMessages(key, evictedMessages, { open: records, ...buildUntoldEnding(key, evicted, 'closed') });
    await tellAgentQuestionIsOpen(key, asked, posted, posted.answers, { evicted, earlierAnswers });
    await closeMessages(key, evictedMessages);
  }

  /**
   * Put a saved question that is not in the topic there: posted, its message id saved ahead of everything else, pinned with its one
   * notification. One the bot died on before its pin is pinned now, and an answered question it did not close yet closes; any other whose
   * question is there, or may be, is handed back as it is. `null`: it could not be posted, the record is gone.
   */
  async function postUnpostedQuestion(key: SessionKey, record: OpenQuestionRecord): Promise<OpenQuestionRecord | null> {
    const posted = await putQuestionInTopic(key, record);
    if (posted?.answeredStep === undefined) return posted;
    const finished = await finishAnsweredStep(key, posted);
    return finished.record;
  }

  /**
   * The post and the pin of {@link postUnpostedQuestion}. The next question of a call an answer moved on is silent: its call was
   * notified. When that one cannot be posted, the answer is not taken: the record stands on the answered question again.
   */
  async function putQuestionInTopic(key: SessionKey, record: OpenQuestionRecord): Promise<OpenQuestionRecord | null> {
    if (record.messageId !== null) return pinDueQuestion(key, record);
    if (record.isPostUnconfirmed === true) return record;
    const target = getOpenAnswerTarget(record);
    const post: QuestionPostOutcome = target ? await postQuestion(key, record, target) : { kind: 'failed' };
    if (post.kind === 'failed') {
      console.warn(`[openQuestions] ${keyToString(key)}: the question ${record.id} could not be posted`);
      if (record.answeredStep !== undefined) {
        await saveUpdatedRecord(key, record.answeredStep.before);
        return record.answeredStep.before;
      }
      await saveQuestions(key, {
        open: getOpenRecords(key).filter((candidate) => candidate.id !== record.id),
        untold: getUntoldQuestions(key).filter((candidate) => candidate.recordId !== record.id),
      });
      return null;
    }
    const isNextOfCall = record.answeredStep !== undefined;
    const shown: OpenQuestionRecord = { ...record, countedFrom: Date.now() };
    const posted: OpenQuestionRecord = post.kind === 'sent' ? { ...shown, messageId: post.messageId, pinDue: isNextOfCall ? 'silent' : 'notifying' } : { ...shown, isPostUnconfirmed: true };
    await saveShownQuestion(key, posted);
    if (posted.messageId !== null) return pinDueQuestion(key, posted);
    if (posted.openRequestId !== undefined && !isNextOfCall) await noteAskedUnderRequest(key, posted.openRequestId);
    return posted;
  }

  /**
   * Make the pin a record still owes its question (`pinDue`), and resolve the record without it. A stop between the pin and the save
   * makes it a second time: two notifications of a question are better than none. Its time counts from the notification.
   */
  async function pinDueQuestion(key: SessionKey, record: OpenQuestionRecord): Promise<OpenQuestionRecord> {
    const { pinDue, ...kept } = record;
    if (record.messageId === null || pinDue === undefined) return record;
    // Not through the pin of a scraped question, which would retire the pin of the question before this one.
    await pinMessage(key, record.messageId, { isSilent: pinDue === 'silent' });
    const pinned: OpenQuestionRecord = pinDue === 'notifying' ? { ...kept, countedFrom: Date.now() } : kept;
    await saveUpdatedRecord(key, pinned);
    // The question is in the topic now, for its requester too.
    if (pinDue === 'notifying' && record.openRequestId !== undefined) await noteAskedUnderRequest(key, record.openRequestId);
    return pinned;
  }

  /** The last part of a step to the next question, which is in the topic now. Resolves the record without the step, and whether the topic shows the answer. */
  async function finishAnsweredStep(key: SessionKey, record: OpenQuestionRecord): Promise<{ record: OpenQuestionRecord; isAnswerShown: boolean }> {
    const { answeredStep: step, ...finished } = record;
    const answered = step === undefined ? [] : listMessagesToClose(step.before, { answer: step.answer.join(', ') });
    const isAnswerShown = await endMessages(key, answered, { open: listOpenRecordsWith(key, finished) });
    return { record: finished, isAnswerShown };
  }

  /** The withdrawn question `questions` ask again, unless its answer is on its way. */
  function getWithdrawnQuestionAskedAgain(key: SessionKey, questions: OpenCodeQuestion[]): OpenQuestionAskedAgain<WithdrawnQuestionRecord> | null {
    return getOpenQuestionAskedAgain(getWithdrawnRecords(key).filter((record) => !answeringRecords.has(getAttemptKey(key, record.id))), questions);
  }

  /**
   * `posted` stands in the topic. When it asks a withdrawn question again, that one goes in the same save, so the note to the agent never
   * names a question that is open again; its message points down to the new one.
   */
  async function saveShownQuestion(key: SessionKey, posted: OpenQuestionRecord): Promise<void> {
    const before = getWithdrawnQuestionAskedAgain(key, posted.questions);
    if (before === null) {
      await saveUpdatedRecord(key, posted);
      return;
    }
    await endMessages(key, listMessagesToClose(before.record, 'askedAgain'), {
      open: listOpenRecordsWith(key, posted),
      withdrawn: listWithdrawnRecordsWith(key, before.record.id, null),
    });
  }

  function tellAgentQuestionIsNotShown(key: SessionKey, asked: OpenCodePendingQuestion, answers: (string[] | null)[]): Promise<void> {
    return tellAgent(key, asked.requestId, { text: questionNotShownText, answers, recordId: null });
  }

  async function tellAgentQuestionIsOpen(
    key: SessionKey,
    asked: OpenCodePendingQuestion,
    record: OpenQuestionRecord,
    /** One slot per question of the call the agent asks NOW: what the owner answered before. */
    answers: (string[] | null)[],
    { evicted, earlierAnswers }: { evicted: readonly OpenQuestionRecord[]; earlierAnswers: string | null } = { evicted: [], earlierAnswers: null },
  ): Promise<void> {
    const text = buildQuestionAskedText({
      questions: asked.questions,
      answers,
      messageId: record.messageId,
      isSubagent: asked.isSubagent,
      closedRecords: evicted,
      isWithdrawnInTime: checkIsWithdrawnInTime(key),
      earlierAnswers,
    });
    const isKnown = getUntoldQuestions(key).some((candidate) => candidate.requestId === asked.requestId && candidate.recordId === record.id);
    if (!isKnown) await saveQuestions(key, buildUntoldQuestion(key, asked.requestId, record.id));
    await tellAgent(key, asked.requestId, { text, answers, recordId: record.id });
    await recordQuestionMessage(key, record.messageId);
  }

  /**
   * @description The agent's call returns `text` and its turn goes on. An adapter that says it holds no such question means, by backend:
   *  - json-stream: the CLI stands on none — nobody waits, the question stays open in the topic;
   *  - OpenCode: the adapter only CACHES the server's list, so the server is asked (`resyncOpenQuestion`): it holds the question → the
   *    adapter takes it and is told after all; it holds none → nobody waits, as above; it cannot tell → another try later
   *    ({@link countReplyFailure}).
   */
  async function tellAgent(key: SessionKey, requestId: string, told: { text: string; answers: (string[] | null)[]; recordId: string | null }): Promise<void> {
    const adapter = getThreadAdapter(key);
    const send = (): boolean => adapter.setQuestionAside?.(key, requestId, told.text, told.answers, handleReplySettled(key, requestId, told.recordId)) === true;
    let isTold = send();
    if (!isTold) {
      const server = adapter.resyncOpenQuestion ? await adapter.resyncOpenQuestion(key, requestId) : 'none';
      isTold = server === 'held' && send();
      if (!isTold) {
        endQuestionWork(key, requestId);
        if (server === 'none') {
          console.warn(`[openQuestions] ${keyToString(key)}: the agent holds no question ${requestId} any more, there is nobody to tell`);
          await forgetUntoldQuestion(key, requestId);
        } else countReplyFailure(key, requestId, told.recordId, `did not confirm that it holds the question ${requestId} (${server})`);
      }
    }
    if (isTold) showAgentWorking(key);
    // A question the agent's server holds BESIDE this one (its parallel tool calls) may never have been raised. Not awaited — the server
    // may still list this question for a moment, so it is left out.
    void adapter.surfaceOpenQuestion?.(key, requestId);
  }

  /**
   * What the agent's server made of the reply to question `requestId`, as `setQuestionAside`'s `onSettled` hands it over. One it took
   * ends the count of failures and takes the note «the server did not confirm» back.
   */
  function handleReplySettled(key: SessionKey, requestId: string, recordId: string | null): (isSent: boolean) => void {
    return (isSent) => {
      endQuestionWork(key, requestId);
      if (!isSent) {
        countReplyFailure(key, requestId, recordId, `did not take the reply to the question ${requestId}`);
        return;
      }
      replyFailures.delete(getAttemptKey(key, requestId));
      forgetUntoldQuestionInTurn(key, requestId);
      if (recordId !== null && notTakenNotes.delete(getAttemptKey(key, recordId))) void rewriteQuestionNote(key, recordId, null);
    };
  }

  /**
   * One more failure to tell the agent to go on. The question stays OPEN on its server and the agent stands still on it, while the topic
   * shows a question like any other. After a pause the question is handed to the bot again (`surfaceOpenQuestion`), which finds its
   * record and tells the agent once more. At most {@link tellRetryLimit} times; then the topic is told — a message, and a note under
   * the question — so a stuck agent is not left to a console line.
   */
  function countReplyFailure(key: SessionKey, requestId: string, recordId: string | null, cause: string): void {
    const attemptKey = getAttemptKey(key, requestId);
    const failures = (replyFailures.get(attemptKey) ?? 0) + 1;
    replyFailures.set(attemptKey, failures);
    const kStr = keyToString(key);
    clearTimeout(replyRetryTimers.get(kStr));
    replyRetryTimers.delete(kStr);
    if (failures > tellRetryLimit) {
      console.warn(`[openQuestions] ${kStr}: the agent's server ${cause} ${failures} times; it may still wait for it`);
      replyFailures.delete(attemptKey);
      if (recordId !== null) {
        notTakenNotes.add(getAttemptKey(key, recordId));
        void rewriteQuestionNote(key, recordId, withThreadLocale(key, () => t('agent.question_set_aside_not_taken_note')));
      }
      void replyToThread(key, withThreadLocale(key, () => t('agent.set_aside_reply_failed_notice')));
      return;
    }
    console.warn(`[openQuestions] ${kStr}: the agent's server ${cause}; trying again in ${retryDelayMs / 1000} s (try ${failures} of ${tellRetryLimit})`);
    const timer = setTimeout(() => {
      replyRetryTimers.delete(kStr);
      void surfaceQuestionAgain(key, requestId, recordId);
    }, retryDelayMs);
    timer.unref();
    replyRetryTimers.set(kStr, timer);
  }

  /**
   * The pause after a reply the server did not take is over: the server's own question is handed to the bot again. When it is
   * shown (`emitted`) the telling runs once more and its outcome comes back through {@link handleReplySettled}; when the server holds
   * none any more nothing waits and the count ends; when it could not be read the question may still be open there, which is another
   * failure — the chain never stops silently on a read that failed.
   */
  async function surfaceQuestionAgain(key: SessionKey, requestId: string, recordId: string | null): Promise<void> {
    const outcome = await getThreadAdapter(key).surfaceOpenQuestion?.(key);
    if (outcome === 'readFailed') countReplyFailure(key, requestId, recordId, `could not be read to find the question ${requestId} again`);
    else if (outcome === 'none') {
      replyFailures.delete(getAttemptKey(key, requestId));
      forgetUntoldQuestionInTurn(key, requestId);
    }
  }

  /**
   * The question's message is the agent's own words: the agent was told its id, so a later `reply_to` may name it. A record that
   * cannot be written only costs that link.
   */
  async function recordQuestionMessage(key: SessionKey, messageId: number | null): Promise<void> {
    if (messageId === null) return;
    try {
      await getState().recordAgentMessageIds(key, [messageId]);
    } catch (error) {
      console.warn(`[openQuestions] ${keyToString(key)}: the question's message id was not recorded, a reply_to cannot name it — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Put `note` under record `recordId`'s question, or take it off (`null`). Decided inside the lifecycle queue against the record as it
   * is THEN: one that was answered or closed meanwhile has a message that is no longer the note's to rewrite — its «✅ Answer» must stay.
   */
  async function rewriteQuestionNote(key: SessionKey, recordId: string, note: string | null): Promise<void> {
    try {
      await runQuestionLifecycleOp(key, async () => {
        const record = getOpenRecords(key).find((candidate) => candidate.id === recordId);
        const target = record ? getOpenAnswerTarget(record) : null;
        if (!record || record.messageId === null || !target) return;
        const keyboard = buildOpenQuestionKeyboard(record, target);
        if (note === null) await redrawQuestionMessage(key, record.messageId, target.question, keyboard);
        else await editQuestionMessageWithNote(key, record.messageId, target.question, note, keyboard);
      });
    } catch (error) {
      console.error(`[openQuestions] ${keyToString(key)}: rewriting the note of the question ${recordId} failed:`, error);
    }
  }

  /** An open question got another message (`post`): it is the record's now, pinned without a notification. */
  async function showInNewMessage(key: SessionKey, record: OpenQuestionRecord, post: Exclude<QuestionPostOutcome, { kind: 'failed' }>): Promise<void> {
    if (post.kind === 'unknown') {
      await saveUpdatedRecord(key, { ...record, messageId: null, isPostUnconfirmed: true });
      return;
    }
    const { isPostUnconfirmed: _confirmed, ...kept } = record;
    const shown: OpenQuestionRecord = { ...kept, messageId: post.messageId, pinDue: 'silent' };
    await saveUpdatedRecord(key, shown);
    await pinDueQuestion(key, shown);
    await recordQuestionMessage(key, post.messageId);
  }

  // ── the topic's messages ──

  /**
   * @description The topic's messages were deleted: an open question whose message went with them is posted again, silently — nobody would
   * see it any more, and nobody could answer it.
   */
  function showOpenQuestionsAgainWhenGone(key: SessionKey): Promise<void> {
    return runQuestionLifecycleOp(key, async () => {
      for (const record of getOpenRecords(key)) {
        const target = getOpenAnswerTarget(record);
        if (record.messageId === null || !target) continue;
        const keyboard = buildOpenQuestionKeyboard(record, target);
        // Telegram has no call that asks for a message: an edit that changes nothing tells whether it is there.
        if (await redrawQuestionMessage(key, record.messageId, target.question, keyboard) !== 'gone') continue;
        const post = await postQuestion(key, record, target);
        if (post.kind === 'failed') continue;
        const { originalMessageId: _deleted, ...kept } = record;
        await showInNewMessage(key, kept, post);
      }
    });
  }

  // ── what an older version left ──

  /**
   * @description Boot, ahead of the reattach: what an older version of the bot saved as a question that waits (`pendingQuestions`) or
   * that the idle compaction asked again (`reAskedQuestions`) becomes an open question. The adapter then raises what its agent stands on,
   * the record is found, and the agent goes on. `getServedKey` leaves out a conversation of a platform this instance does not serve.
   */
  async function convertSavedQuestions(getServedKey: (keyString: string) => SessionKey | null): Promise<void> {
    const waiting = getState().getPendingQuestions();
    const reAsked = getState().getReAskedQuestions();
    for (const keyString of new Set([...Object.keys(waiting), ...Object.keys(reAsked)])) {
      const key = getServedKey(keyString);
      if (key === null) continue;
      const createId = async (): Promise<string> => createOpenQuestionId(await getState().takeNextOpenQuestionSequence(key));
      const savedReAsk = reAsked[keyString];
      const savedWaiting = waiting[keyString];
      const nowMs = Date.now();
      const waitingRecord = savedWaiting ? createRecordOfWaitingQuestion(await createId(), savedWaiting, nowMs) : null;
      // The agent asked the copy's question itself since: one question, in the newer message.
      const isCopyOfWaiting = savedReAsk !== undefined && waitingRecord !== null && getOpenQuestionAskedAgain([waitingRecord], [savedReAsk.question]) !== null;
      const reAskedRecord = savedReAsk && !isCopyOfWaiting ? createRecordOfReAskedQuestion(await createId(), savedReAsk, nowMs) : null;
      const added = [reAskedRecord, waitingRecord].filter((record): record is OpenQuestionRecord => record !== null);
      await getState().updateQuestions(key, {
        open: [...getOpenRecords(key), ...added],
        ...(savedWaiting && waitingRecord ? buildUntoldQuestion(key, savedWaiting.data.requestId, waitingRecord.id) : {}),
      });
      if (savedReAsk) await getState().clearReAskedQuestion(key);
      if (savedWaiting) await getState().clearPendingQuestion(key);
      for (const record of added) {
        const isPredecessorLeft = record === reAskedRecord && savedReAsk?.isPosted !== false && savedReAsk?.isPredecessorClosed !== true;
        const copyId = isCopyOfWaiting && savedReAsk.messageId !== record.messageId ? savedReAsk.messageId : null;
        convertedQuestions.push({ key, recordId: record.id, unclosedPredecessorId: isPredecessorLeft ? savedReAsk?.predecessorMessageId ?? null : copyId });
      }
    }
    if (convertedQuestions.length > 0) await getState().flush();
  }

  /** @description Boot, once the conversations are back: the messages of the converted questions get the buttons and the pin of an open one. */
  async function showConvertedQuestions(): Promise<void> {
    const converted = convertedQuestions;
    convertedQuestions = [];
    for (const { key, recordId, unclosedPredecessorId } of converted) {
      await runQuestionLifecycleOp(key, async () => {
        const record = getOpenRecords(key).find((candidate) => candidate.id === recordId);
        const target = record ? getOpenAnswerTarget(record) : null;
        if (!record || !target) return;
        if (record.messageId !== null) {
          await redrawQuestionMessage(key, record.messageId, target.question, buildOpenQuestionKeyboard(record, target));
          await pinMessage(key, record.messageId, { isSilent: true });
        }
        if (unclosedPredecessorId !== null) await endMessages(key, [{ messageId: unclosedPredecessorId, question: target.question, ending: 'askedAgain' }]);
      });
    }
  }

  /**
   * @description Boot, once the conversation is back, and again once one is open that the start had left: a question the bot died on before
   * it was in the topic goes there now.
   */
  async function postUnpostedQuestions(key: SessionKey): Promise<void> {
    const isOpen = !checkIsConversationUnopened(key);
    await runQuestionLifecycleOp(key, async () => {
      if (isOpen) await forgetUntoldWords(key);
      for (const record of getOpenRecords(key)) {
        const posted = await postUnpostedQuestion(key, record);
        if (posted !== record && posted) await recordQuestionMessage(key, posted.messageId);
      }
    });
  }

  // ── an answer ──

  /**
   * Who answered, as the agent must read it: the description of a topic member (`topic member "Tess Talker" (@tess)`), `undefined`
   * for the operator. The answer message is the BOT's block — a member's author mark ahead of it would end at its own header
   * («everything after it up to the next line that starts with `[` is theirs»), so the attribution travels INSIDE each answer, as
   * it always did.
   */
  function getAnsweringMember(from: User | undefined, role: 'admin' | 'talker'): string | undefined {
    return role === 'talker' && from ? getTelegramTalkerContext(from).nonOperatorSender : undefined;
  }

  /** The records whose last answer is on its way to the agent: a second tap on one of them answers nothing. */
  const answeringRecords = new Set<string>();

  /** The answers of a record the agent does not have yet — of the questions from `lateFromIndex` on — with the one given now (already attributed, like the kept ones). */
  function buildLateEntries(record: OpenQuestionRecord, questionIndex: number, answer: string[]): [LateAnswerEntry, ...LateAnswerEntry[]] {
    const [first, ...rest] = record.questions.slice(record.lateFromIndex, questionIndex + 1).map((question, offset): LateAnswerEntry => {
      const index = record.lateFromIndex + offset;
      return { question, answer: index === questionIndex ? answer : record.answers[index] ?? [] };
    });
    if (!first) throw new Error(`the open question ${record.id} has nothing left to answer`);
    return [first, ...rest];
  }

  /**
   * What became of a late answer: it reached the agent (`answered`), it is kept for the questions still open (`collected`), the
   * conversation has no session to take it, or the bot stops and told the person to say it again (`noSession`), the next question of the call could not be posted so the answer was not
   * taken (`notPosted`), or the question is not the open one any more (`gone`).
   */
  type LateAnswerOutcome = 'answered' | 'collected' | 'noSession' | 'notPosted' | 'gone';

  /**
   * @description Give the answer `answer` to the question `target` names of an open record. The record's questions are answered in
   * order, as on screen:
   *  - while another question of the record is still open the answer is KEPT: the next question is posted as a message of its own
   *    with its own buttons, and only then does the answered question's message close with «✅ Answer: …» (the agent hears
   *    nothing yet; an answer whose next question could not be posted is not taken);
   *  - the last one sends ONE message with every answer to the agent (`deliverLateAnswer`); only once it reached
   *    a session is the record over — its message closes with the answer, its pin is released. A conversation with no session to
   *    take it leaves the record open.
   * An answer to a WITHDRAWN question goes to the agent at once, whatever else its call asked: the rest was withdrawn with it.
   * Everything is decided inside the question lifecycle queue, against the record as it is THEN: an answer meant for a question that
   * is no longer the open one (two taps made at once, the first of which moved the record on) is `gone`, never given to the next
   * question. `answeredBy` (see {@link getAnsweringMember}) rides inside the answer. Resolves the outcome and whether the topic now
   * shows the whole answer (the question's message was edited to carry it).
   */
  async function giveOpenAnswer(key: SessionKey, request: { target: LateAnswerTarget; answer: string[]; answeredBy?: string; isTapped: boolean; arrival?: ArrivingInputTicket }): Promise<{ outcome: LateAnswerOutcome; isAnswerShown: boolean }> {
    const { target: meant } = request;
    const answeringKey = getAttemptKey(key, meant.recordId);
    const attributed = request.answeredBy === undefined ? request.answer : getAnswerWithAttribution(request.answer, request.answeredBy);
    const step = await runQuestionLifecycleOp(key, async () => {
      const record = listAnswerableRecords(key).find((candidate) => candidate.id === meant.recordId);
      const open = record ? getOpenAnswerTarget(record) : null;
      if (!record || !open || open.index !== meant.questionIndex || (meant.messageId !== null && !checkIsOpenQuestionMessage(record, meant.messageId)) || answeringRecords.has(answeringKey)) return { kind: 'gone' as const };
      const isLastOpenQuestion = checkIsWithdrawnRecord(record) || record.answers.every((answer, index) => answer !== null || index === open.index);
      if (!isLastOpenQuestion) {
        if (request.arrival?.claimHandOver() === false) return { kind: 'noSession' as const };
        const collected = await collectLateAnswer(key, record, open, request.answer, attributed);
        if (collected !== null) notePersonClock(key);
        return collected === null ? { kind: 'notPosted' as const } : { kind: 'collected' as const, isAnswerShown: collected };
      }
      answeringRecords.add(answeringKey);
      return { kind: 'last' as const, record, open };
    });
    if (step.kind === 'gone' || step.kind === 'notPosted' || step.kind === 'noSession') return { outcome: step.kind, isAnswerShown: false };
    if (step.kind === 'collected') return { outcome: 'collected', isAnswerShown: step.isAnswerShown };

    try {
      const prompt = buildAnswerPrompt({
        entries: buildLateEntries(step.record, step.open.index, attributed),
        askedAtMs: step.record.askedAt,
        nowMs: Date.now(),
        withdrawnAtMs: checkIsWithdrawnRecord(step.record) ? step.record.withdrawnAt : undefined,
        isSubagent: step.record.isSubagent,
      });
      const delivery = await deliverLateAnswer(key, prompt, request.isTapped, request.arrival);
      if (delivery === 'noSession') {
        await runQuestionLifecycleOp(key, () => restartQuestionTime(key, step.record.id));
        return { outcome: 'noSession', isAnswerShown: false };
      }
      const isAnswerShown = await runQuestionLifecycleOp(key, () => finishAnsweredRecord(key, step.record, step.open, { shown: request.answer, attributed }));
      return { outcome: 'answered', isAnswerShown };
    } finally {
      answeringRecords.delete(answeringKey);
    }
  }

  /** An answer found no session: somebody is there, so the question, if it is open still, is not withdrawn a moment later. */
  async function restartQuestionTime(key: SessionKey, recordId: string): Promise<void> {
    const record = getOpenRecords(key).find((candidate) => candidate.id === recordId);
    if (record) await saveUpdatedRecord(key, { ...record, countedFrom: Date.now() });
  }

  /**
   * The answer was delivered: the record is over. Its message carries the answer, its pin goes. Of a withdrawn call the agent was not told
   * of yet, the questions still without an answer stay for the note.
   */
  async function finishAnsweredRecord(
    key: SessionKey,
    record: OpenQuestionRecord | WithdrawnQuestionRecord,
    { index }: { index: number },
    answer: { shown: string[]; attributed: string[] },
  ): Promise<boolean> {
    notTakenNotes.delete(getAttemptKey(key, record.id));
    const messages = listMessagesToClose(record, { answer: answer.shown.join(', ') });
    const untoldEnding = buildUntoldEnding(key, [record], 'answered');
    if (checkIsWithdrawnRecord(record)) {
      const answers = record.answers.map((given, answerIndex) => (answerIndex === index ? answer.attributed : given));
      const { isPostUnconfirmed: _answered, originalMessageId: _original, ...kept } = record;
      const isRestUntold = !record.isAgentTold && answers.includes(null);
      const rest = isRestUntold ? { ...kept, messageId: null, answers, lateFromIndex: index + 1 } : null;
      return endMessages(key, messages, { withdrawn: listWithdrawnRecordsWith(key, record.id, rest), ...untoldEnding });
    }
    const isShown = await endMessages(key, messages, { open: getOpenRecords(key).filter((candidate) => candidate.id !== record.id), ...untoldEnding });
    return isShown && record.messageId !== null;
  }

  /**
   * One answer of a record with more questions still open. It is saved FIRST, with the step it makes (`answeredStep`), so a stop from here
   * on loses nothing; then the next open question is posted as a message of its own, and only once it is there does the answered
   * question's message close with the answer («✅ Answer: …», its pin released, the new message pinned). A post that fails changes nothing —
   * the answer is not taken, the record stands on this question again — and resolves `null`. Otherwise resolves whether the answered
   * question's message shows the answer.
   * `answer` is the plain one (the note under the question), `attributed` the one the record keeps for the agent.
   */
  async function collectLateAnswer(key: SessionKey, given: OpenQuestionRecord, open: { index: number }, answer: string[], attributed: string[]): Promise<boolean | null> {
    // The step before this one, when a stop left it half done.
    let record = given;
    if (given.answeredStep !== undefined) {
      const finished = await finishAnsweredStep(key, given);
      record = finished.record;
    }
    const answers = record.answers.slice();
    answers[open.index] = attributed;
    // Nothing of the answered question's message is the next one's.
    const { originalMessageId: _original, isPostUnconfirmed: _unconfirmed, pinDue: _pin, ...kept } = record;
    const moved: OpenQuestionRecord = { ...kept, messageId: null, answers, answeredStep: { before: record, answer } };
    await saveUpdatedRecord(key, moved);
    const posted = await putQuestionInTopic(key, moved);
    if (posted?.answeredStep === undefined) return null;
    await recordQuestionMessage(key, posted.messageId);
    const { isAnswerShown } = await finishAnsweredStep(key, posted);
    return isAnswerShown;
  }

  /** What the topic is told when an answer was not taken: the question is no longer open, or the next question could not be posted. */
  async function tellAnswerNotTaken(key: SessionKey, outcome: 'gone' | 'notPosted'): Promise<void> {
    await replyToThread(key, withThreadLocale(key, () => t(outcome === 'gone' ? 'agent.set_aside_question_gone_notice' : 'agent.set_aside_next_question_failed_notice')));
  }

  /**
   * @description A tap on a button of an open question (`qs_<record id>_<option index>[_<question index>]`). A topic member may answer
   * the agent's question (the speaker gate, not the admin one). The button must be of the question that is open NOW — one left on a
   * message that carries a result, or one of another record, answers nothing —, on whichever message it is: a bot that died while the
   * question was being posted posted it again, and both copies are the question. The toast is the label (the closed question carries it whole). The answer is meant for the question it was tapped on: one that is no longer
   * the open one by the time it is taken (a double tap) is not given to the next.
   */
  async function handleOpenQuestionTap(ctx: Context, recordId: string, optionIndex: number, questionIndex: number): Promise<void> {
    const speaker = await authoriseSpeaker(ctx);
    if (!speaker) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    const { key } = speaker;
    const tappedMessageId = getCallbackMessageId(ctx);
    const findRecord = (): OpenQuestionRecord | WithdrawnQuestionRecord | undefined => listAnswerableRecords(key).find((candidate) => candidate.id === recordId);
    let record = findRecord();
    // Tapped before the bot saved, or ever learnt, which message its question became.
    if (record?.messageId === null && tappedMessageId !== null) {
      record = await runQuestionLifecycleOp(key, () => adoptTappedMessage(key, findRecord(), tappedMessageId, questionIndex));
    }
    // A button of an older version carries no question index: the message it is on tells which question it is.
    const isOpenQuestion = record !== undefined && (record.messageId === tappedMessageId || getOpenAnswerTarget(record)?.index === questionIndex);
    await answerOpenQuestionTap(ctx, speaker, isOpenQuestion ? record : undefined, optionIndex);
  }

  /** The tapped message carries the record's button: it is the message of the question whose post was never confirmed. */
  async function adoptTappedMessage(
    key: SessionKey,
    record: OpenQuestionRecord | WithdrawnQuestionRecord | undefined,
    messageId: number,
    questionIndex: number,
  ): Promise<OpenQuestionRecord | undefined> {
    if (!record || record.messageId !== null || getOpenAnswerTarget(record)?.index !== questionIndex) return record;
    if (checkIsWithdrawnRecord(record)) {
      const { isPostUnconfirmed: _tapped, ...withdrawn } = record;
      await saveQuestions(key, { withdrawn: listWithdrawnRecordsWith(key, record.id, { ...withdrawn, messageId }) });
      return { ...withdrawn, messageId };
    }
    const { isPostUnconfirmed: _confirmed, ...kept } = record;
    const adopted: OpenQuestionRecord = { ...kept, messageId };
    await saveUpdatedRecord(key, adopted);
    return adopted;
  }

  /**
   * @description The tap of an authorised `speaker` on option `optionIndex` of `record` (`undefined`: its button is of no open question),
   * answered with the toast and the late answer — the part of a tap that comes after the record is found.
   */
  async function answerOpenQuestionTap(ctx: Context, speaker: TopicSpeaker, record: OpenQuestionRecord | undefined, optionIndex: number): Promise<void> {
    const { key } = speaker;
    const recordId = record?.id ?? '';
    const open = record ? getOpenAnswerTarget(record) : null;
    const tappedMessageId = getCallbackMessageId(ctx);
    // A second tap made while the first answer of the record's last question is still on its way answers nothing — in the toast alone:
    // the topic shows the first answer, and a notice beside it would read as «your answer was not sent».
    const isLastAnswerOnItsWay = answeringRecords.has(getAttemptKey(key, recordId));
    if (!record || !open || tappedMessageId === null || isLastAnswerOnItsWay) { await ctx.answerCbQuery(t('cb.no_pending_question')); return; }
    const label = open.question.options[optionIndex]?.label;
    if (!label) { await ctx.answerCbQuery(t('cb.invalid_option')); return; }
    const isLabelCut = await answerCallbackWithFittedText(ctx, label);
    const { outcome, isAnswerShown } = await giveOpenAnswer(key, {
      target: { recordId, questionIndex: open.index, messageId: null },
      answer: [label],
      answeredBy: getAnsweringMember(ctx.from, speaker.role),
      isTapped: true,
    });
    const isCopyTapped = record.messageId !== tappedMessageId && (outcome === 'answered' || outcome === 'collected');
    const isShownOnCopy = isCopyTapped
      && await runQuestionLifecycleOp(key, () => endMessages(key, [{ messageId: tappedMessageId, question: open.question, ending: { answer: label } }]));
    if (outcome === 'gone' || outcome === 'notPosted') await tellAnswerNotTaken(key, outcome);
    // The closed question carries the whole label; one that could not be edited does not, and a toast cut it.
    else if (outcome === 'answered' && !isAnswerShown && !isShownOnCopy && isLabelCut) await replyToThread(key, label);
  }

  /**
   * A button an OLDER version of the bot put on a question (`qa_<question>_<option>`, or `reask_<option>`: `questionIndex`
   * null): the swap of its buttons has not landed yet, or never did. The message tells which question it is, so the tap answers IT, as its
   * own button would — unless the button is for a question of the call that is not the open one.
   */
  async function handleOldButtonTap(ctx: Context, questionIndex: number | null, optionIndex: number): Promise<void> {
    const speaker = await authoriseSpeaker(ctx);
    if (!speaker) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    const tappedMessageId = getCallbackMessageId(ctx);
    const record = listAnswerableRecords(speaker.key).find((candidate) => tappedMessageId !== null && candidate.messageId === tappedMessageId);
    const isOpenQuestion = record !== undefined && (questionIndex === null || getOpenAnswerTarget(record)?.index === questionIndex);
    await answerOpenQuestionTap(ctx, speaker, isOpenQuestion ? record : undefined, optionIndex);
  }

  /**
   * @description A text typed as a REPLY to an open question's message (either of its messages, when it was re-posted) is its
   * late answer: a bare option number in range picks that option, so does an option's own label, and — for the operator only — any
   * other text is the answer itself (a topic member answers only with an option number or label: their other words are an ordinary
   * prompt, as on the waiting-question route). A voice note is a reply too: the bot hands its transcript here. Resolves whether it
   * was taken as one — otherwise it is an ordinary message. `role`: a topic member's answer reaches the agent as theirs (`from` says who). A
   * reply that matched a question which is no longer the open one (a second reply made at once, a record closed meanwhile) is
   * still no ordinary message — it was meant as an answer, so it is answered with a note, never passed on as a prompt or a pick. `arrival`: the
   * voice note's ticket (`utils/arrivingInputs.ts`).
   */
  async function answerOpenQuestionByReply(from: User | undefined, key: SessionKey, message: OpenQuestionReplyCandidate, role: 'admin' | 'talker', arrival?: ArrivingInputTicket): Promise<boolean> {
    const { replyToMessageId } = message;
    const records = listAnswerableRecords(key);
    const text = message.text.trim();
    // A slash command is no answer; a message that replies to nothing, or when nothing is open, is none either.
    if (replyToMessageId === null || records.length === 0 || text === '' || (!message.isForwarded && text.startsWith('/'))) return false;
    const reply = getOpenQuestionReply({ text, replyToMessageId, records, isForwarded: message.isForwarded, canAnswerWithFreeText: role === 'admin' });
    if (reply === null) return false;
    await takeWrittenAnswer(from, key, message, role, { ...reply, messageId: replyToMessageId }, arrival);
    return true;
  }

  /**
   * @description A text or a transcript that replies to nothing and is only an option number or an option's own words answers the question
   * that is the last thing the agent said (`getPlainWordsAnswer`) — of the operator and of a topic member alike. An open one only: after
   * a withdrawal a bare number may be meant for anything. Resolves whether it was
   * taken; otherwise it is an ordinary message. The caller asks once nothing else in the topic waits for a number.
   */
  async function answerOpenQuestionByPlainWords(from: User | undefined, key: SessionKey, message: OpenQuestionReplyCandidate, role: 'admin' | 'talker', arrival?: ArrivingInputTicket): Promise<boolean> {
    // A command for the agent is no answer, whatever an option is called.
    if (!message.isForwarded && message.text.trim().startsWith('/')) return false;
    const answer = getPlainWordsAnswer({
      text: message.text,
      messageId: message.message_id,
      replyToMessageId: message.replyToMessageId,
      isForwarded: message.isForwarded,
      records: getOpenRecords(key),
      lastSaidRecordId: lastSaidQuestions.get(keyToString(key)) ?? null,
    });
    if (answer === null) return false;
    await takeWrittenAnswer(from, key, message, role, answer, arrival);
    return true;
  }

  /** Give the answer a person typed or said; one that comes too late is told, never handed on as a prompt: it was meant as an answer. */
  async function takeWrittenAnswer(
    from: User | undefined,
    key: SessionKey,
    message: OpenQuestionReplyCandidate,
    role: 'admin' | 'talker',
    { recordId, questionIndex, messageId, answer }: PlainWordsAnswer,
    arrival: ArrivingInputTicket | undefined,
  ): Promise<void> {
    await getState().pushMessageId(key, message.message_id);
    const { outcome } = await giveOpenAnswer(key, { target: { recordId, questionIndex, messageId }, answer, answeredBy: getAnsweringMember(from, role), isTapped: false, arrival });
    if (outcome === 'gone' || outcome === 'notPosted') await tellAnswerNotTaken(key, outcome);
  }

  /** Register the buttons of an open question (`qs_<record id>_<option index>`, a later question of a call with its index behind). */
  function registerOpenQuestionCallbacks(bot: Telegraf): void {
    bot.action(openQuestionButtonPattern, (ctx) =>
      handleOpenQuestionTap(ctx, ctx.match[1], parseInt(ctx.match[2], 10), ctx.match[3] === undefined ? 0 : parseInt(ctx.match[3], 10)));
    bot.action(/^qa_(\d+)_(\d+)$/, (ctx) => handleOldButtonTap(ctx, parseInt(ctx.match[1], 10), parseInt(ctx.match[2], 10)));
    bot.action(/^reask_(\d+)$/, (ctx) => handleOldButtonTap(ctx, null, parseInt(ctx.match[1], 10)));
  }

  // ── the agent closes its own question ──

  /** @description What the operator's plain message tells the agent about its open questions (`buildOpenQuestionsNote`), `null` with none. */
  function getOpenQuestionsNote(key: SessionKey): string | null {
    // Not one that is still being posted, nor one whose answer is on its way.
    const records = getOpenRecords(key).filter((record) =>
      (record.messageId !== null || record.isPostUnconfirmed === true) && !answeringRecords.has(getAttemptKey(key, record.id)));
    return buildOpenQuestionsNote(records, Date.now());
  }

  /**
   * @description `close_question`: the agent read the answer in an ordinary message, or needs none any more. The question's message says
   * which, its buttons and its pin go. Nothing to close is no error. Resolves the text the agent reads.
   */
  function closeQuestionByAgent(key: SessionKey, { messageId, reason }: { messageId?: number; reason: CloseQuestionReason }): Promise<string> {
    return runQuestionLifecycleOp(key, async () => {
      const records = getOpenRecords(key);
      const record = getCloseQuestionTarget(records, messageId);
      if (!record) return closeWithdrawnQuestion(key, messageId, reason) ?? buildNothingToCloseText(records, messageId);
      if (answeringRecords.has(getAttemptKey(key, record.id))) return answerOnItsWayText;
      await endMessages(key, listMessagesToClose(record, closeReasonEndings[reason]), {
        open: records.filter((candidate) => candidate.id !== record.id),
        ...buildUntoldEnding(key, [record], 'closed'),
      });
      return buildQuestionClosedText(record);
    });
  }

  /** The agent ends a question that was withdrawn already: the note names it no more, and its message says why. `null`: there is none. */
  function closeWithdrawnQuestion(key: SessionKey, messageId: number | undefined, reason: CloseQuestionReason): Promise<string> | null {
    const record = messageId === undefined ? null : getCloseQuestionTarget(getWithdrawnRecords(key), messageId);
    if (!record) return null;
    if (answeringRecords.has(getAttemptKey(key, record.id))) return Promise.resolve(answerOnItsWayText);
    return endMessages(key, listMessagesToClose(record, closeReasonEndings[reason]), {
      withdrawn: listWithdrawnRecordsWith(key, record.id, null),
      ...buildUntoldEnding(key, [record], 'closed'),
    }).then(() => buildWithdrawnQuestionClosedText(record));
  }

  // ── the withdrawal (`questionWithdrawal.ts` decides when) ──

  /**
   * @description Withdraw the open questions `listDue` names, read in the lifecycle queue: they leave the open ones and are saved as
   * withdrawn, then their messages lose the buttons and the pin. Resolves how many. Not one whose answer is on its way, and none while
   * the agent is being told to go on after a question it just asked.
   */
  function withdrawQuestions(key: SessionKey, listDue: (records: readonly OpenQuestionRecord[]) => OpenQuestionRecord[]): Promise<number> {
    return runQuestionLifecycleOp(key, async () => {
      if (checkIsQuestionInWork(key)) return 0;
      const open = getOpenRecords(key);
      const due = listDue(open).filter((record) => !answeringRecords.has(getAttemptKey(key, record.id)));
      if (due.length === 0) return 0;
      const withdrawnAt = Date.now();
      const withdrawn = due.map(({ pinDue: _unpinned, answeredStep: _finished, ...record }): WithdrawnQuestionRecord => ({ ...record, withdrawnAt, isAgentTold: false }));
      const messages = due.flatMap((record, index) => listMessagesToClose(record, { withdrawnAfterHours: getWithdrawnWaitHours(withdrawn[index], hourMs) }));
      await endMessages(key, messages, {
        open: open.filter((record) => !due.includes(record)),
        withdrawn: listKeptWithdrawnQuestions([...getWithdrawnRecords(key), ...withdrawn]),
        ...buildUntoldEnding(key, due, 'withdrawn'),
      });
      return withdrawn.length;
    });
  }

  /** @description The withdrawn questions the agent has not heard of yet; not one whose answer is on its way. */
  function listUntoldWithdrawnQuestions(key: SessionKey): WithdrawnQuestionRecord[] {
    return getWithdrawnRecords(key).filter((record) => !record.isAgentTold && !answeringRecords.has(getAttemptKey(key, record.id)));
  }

  /**
   * @description Take the questions the agent has not heard of for the note that is written NOW: they count as told, and the answers the
   * note carries are not sent again with a later one. Handed back as they were. {@link settleWithdrawnNote} says what became of the note.
   */
  function takeUntoldWithdrawnQuestions(key: SessionKey): Promise<WithdrawnQuestionRecord[]> {
    return runQuestionLifecycleOp(key, async () => {
      const taken = listUntoldWithdrawnQuestions(key);
      if (taken.length === 0) return [];
      await saveQuestions(key, {
        withdrawn: getWithdrawnRecords(key).map((record) =>
          (taken.includes(record) ? { ...record, isAgentTold: true, tellingFromIndex: record.lateFromIndex, lateFromIndex: getOpenAnswerTarget(record)?.index ?? record.lateFromIndex } : record)),
      });
      return taken;
    });
  }

  /**
   * @description What became of the note that named the questions taken last: written (`isWritten`), or not, and those of them that nothing
   * ended meanwhile are untold again. Also asked at the start: a bot that stopped before the write left them taken.
   */
  function settleWithdrawnNote(key: SessionKey, isWritten: boolean): Promise<void> {
    return runQuestionLifecycleOp(key, async () => {
      if (!getWithdrawnRecords(key).some((record) => record.tellingFromIndex !== undefined)) return;
      await saveQuestions(key, {
        withdrawn: getWithdrawnRecords(key).map(({ tellingFromIndex, ...record }) =>
          (tellingFromIndex === undefined || isWritten ? record : { ...record, isAgentTold: false, lateFromIndex: tellingFromIndex })),
      });
    });
  }

  // ── the end of a conversation ──

  /**
   * @description The conversation ended or was replaced (`/new`, `/quit`, `/quitall`, leaving the folder, another conversation or
   * backend): every open question ends as «not answered», its pin released, and the saved list is emptied FIRST — a late
   * tap finds nothing. Run in the question lifecycle queue, so it orders after an ask in flight (the question it is about to
   * save is closed too, not left open for a conversation that is gone) and after an answer on its way. A withdrawn question is forgotten:
   * the agent it belonged to is not told of it any more. The messages that could not be closed are still tried again.
   */
  function closeOpenQuestions(key: SessionKey): Promise<void> {
    return runQuestionLifecycleOp(key, async () => {
      const records = getOpenRecords(key);
      if (records.length === 0 && getWithdrawnRecords(key).length === 0 && getUntoldQuestions(key).length === 0) return;
      // The turns that asked them are over too: none of their requests is raised again.
      await endMessages(key, records.flatMap((record) => listMessagesToClose(record, 'unanswered')), { open: [], withdrawn: [], untold: [] });
    });
  }

  return {
    handleQuestionAsked,
    checkIsQuestionInWork,
    checkIsQuestionMessage,
    checkIsQuestionButton,
    registerOpenQuestionCallbacks,
    answerOpenQuestionByReply,
    answerOpenQuestionByPlainWords,
    noteAgentSpoke,
    getOpenQuestionsNote,
    closeQuestionByAgent,
    giveOpenAnswer,
    showOpenQuestionsAgainWhenGone,
    convertSavedQuestions,
    showConvertedQuestions,
    postUnpostedQuestions,
    closeOpenQuestions,
    withdrawQuestions,
    closeDueMessages,
    listUntoldWithdrawnQuestions,
    takeUntoldWithdrawnQuestions,
    settleWithdrawnNote,
  };
}
