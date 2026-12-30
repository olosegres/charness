/**
 * A tool server's request for input (OpenCode 2 `toolRequest`), asked in the topic one field per message: buttons and typed
 * answers, a link with Done and Cancel. A topic shows ONE thing at a time — a request, or a question of the agent — and the
 * next once that one is over, first come first shown; a tool server is foreign code, so how much it may ask is limited. A
 * request waits as long as the question wait lets a question (it cannot be answered later, so «don't wait» gives it the
 * shortest wait offered), then is cancelled. Only a message written after the field was shown can answer it, and only while the
 * field's message is there; one that is no answer cancels what waits and goes to the agent as usual. A conversation that ends
 * takes its requests along. What is open is saved, so a restarted bot goes on with the same messages. Contracts:
 * `openCodeV2/README.md`.
 */
import type { InlineKeyboardMarkup } from 'telegraf/typings/core/types/typegram';
import type { SessionKey } from '../../../sessionKey';
import { keyToString, tryKeyFromString } from '../../../sessionKey';
import { t } from '../../../i18n';
import type { StateStore } from '../../../state';
import type { AgentAdapter, OpenCodePendingQuestion, ToolRequestRecord, ToolServerRequest } from '../../../types';
import type { EntityText } from '../../../utils/entityText';
import { applyFormInput, buildFormAnswer, createFormProgress, getCurrentFormField, getInitialFormDraft, type FormProgress, type FormStep } from '../../../utils/openCodeFormFlow';
import { getQuestionSetAsideDelayMs } from '../../../utils/questionWaitPlan';
import type { QuestionWaitChoice } from '../../../utils/questionWaitChoices';
import {
  buildAnsweredText,
  buildClosedToolRequestText,
  buildToolRequestScreen,
  buildToolServerNotice,
  getInvalidLine,
  readToolRequestAction,
  toolRequestButtonPattern,
  type ToolRequestButton,
} from '../../../utils/toolRequestScreen';
import { getDisplayName } from '../inbound';
import { getCallbackMessageId } from './callbackMessage';
import { answerCallbackWithFittedText } from './callbackToast';
import type { BotCore, ThreadMessageEdit } from './botCore';

/** The session of a tool server's form: it names no conversation. */
const toolServerSessionId = 'global';
/** The shortest wait offered, which a request gets under «don't wait»: no time at all would leave nobody able to answer it. */
const shortestRequestWait: QuestionWaitChoice = 'tenMinutes';

/** How many requests of a topic wait behind the thing on screen; more are cancelled. */
const maxWaitingRequests = 5;
const msPerMinute = 60_000;
/** How many requests a topic takes within a minute: a server that asks again after every cancel is stopped by it. */
const maxRequestsPerMinute = 10;
/** The topics are muted and a pin notifies: at most one a minute. A request that comes sooner is pinned silently, and once more when the minute is over. */
const notificationPauseMs = msPerMinute;
/** A line about requests that were cancelled unseen is not repeated in a topic this long. */
const noticePauseMs = 10 * msPerMinute;
/** A field whose message did not land is posted again after these pauses, then the request is cancelled. */
const defaultPostRetryDelaysMs: readonly number[] = [5_000, 15_000, 30_000, msPerMinute];

type ToolServerNoticeCode = Parameters<typeof buildToolServerNotice>[0];

export interface ToolRequestPorts extends Pick<BotCore, 'bot' | 'withThreadLocale' | 'authoriseSpeaker' | 'replyToThread' | 'replyToThreadDetailed' | 'editThreadMessageDetailed' | 'editThreadKeyboard'> {
  getState: () => Pick<StateStore, 'getToolRequests' | 'setToolRequests' | 'takeNextRequestSequence'>;
  /** The OpenCode backend of the topic's account, which holds its requests: whatever the topic runs now, and before its session is taken up at boot. */
  getRequestAdapter: (key: SessionKey) => Pick<AgentAdapter, 'answerFormRequest' | 'cancelFormRequest' | 'holdToolRequest'>;
  /** Does the topic run the backend that holds the requests? A question of any other agent never stands in line behind one. */
  checkIsRequestBackend: (key: SessionKey) => boolean;
  /** Is the topic's conversation on that backend up? Asked at boot: nobody waits for the requests of one that did not come back. */
  checkIsConversationUp: (key: SessionKey) => boolean;
  /** Does the topic's platform have buttons? A request it cannot show is cancelled. */
  checkHasButtons: (key: SessionKey) => boolean;
  /** The serial queue of the topic's question messages. */
  runQuestionLifecycleOp: <TResult>(key: SessionKey, op: () => Promise<TResult>) => Promise<TResult>;
  /** Is a question of the agent on screen? */
  checkHasPendingQuestion: (key: SessionKey) => boolean;
  /** Put a question of the agent that stood in line on screen; it is pending when this returns. */
  postQuestion: (key: SessionKey, question: OpenCodePendingQuestion) => void;
  /** A question the idle compaction asked again takes bare numbers too: it is closed when a request is shown. */
  closeReAskedQuestion: (key: SessionKey) => void;
  /** What the agent said before the request lands first. */
  landStreamedOutput: (key: SessionKey) => Promise<void>;
  /** Pin: with a notification, as the topic is muted and the request waits for a person, unless `isSilent`. */
  pinMessage: (key: SessionKey, messageId: number, options: { isSilent: boolean }) => Promise<void>;
  unpinMessage: (key: SessionKey, messageId: number) => Promise<void>;
  getQuestionWaitChoice: (key: SessionKey) => QuestionWaitChoice;
  /** A test instance's shorter wait, `undefined` in production. */
  shortenedWaitMs: number | undefined;
  /** A test's shorter pauses before a message that did not land is posted again. */
  postRetryDelaysMs?: readonly number[];
}

/** A text message of the topic as far as a request reads it. */
export interface ToolRequestText {
  text: string;
  /** The message it was written in (a voice note's own for its transcript): one older than the field answers nothing. */
  messageId: number;
  replyToMessageId: number | null;
  isForwarded: boolean;
  /** Typed with a command that starts an agent: meant for that agent. */
  isStartText: boolean;
  /** The topic member who wrote it, `null` for the operator. A member answers by a button or a bare number. */
  talkerName: string | null;
  /** Asked once the text is the field's, before it is taken: `false` — the bot stops and told its sender to send it again. */
  claimHandOver?: () => boolean;
}

/**
 * What became of a text. `none`: no request is on screen, it is an ordinary message. `kept`: written before the request was shown,
 * or once its message was gone, so it goes to the agent and the request stays. `consumed`: the request took it. `dropped`: it is no answer, what waited is
 * cancelled and the text goes to the agent; `droppedWithQuestion`: a question of the agent waited too, never shown.
 */
export type ToolRequestTextOutcome = 'none' | 'kept' | 'consumed' | 'dropped' | 'droppedWithQuestion';

/** A question of the agent that waits for the request on screen. */
interface HeldQuestion {
  question: OpenCodePendingQuestion;
  /** Its place in the line, from the counter the requests' ids come from. */
  sequence: number;
}

function buildKeyboard(buttons: ToolRequestButton[][]): InlineKeyboardMarkup {
  return { inline_keyboard: buttons.map((row) => row.map(({ label, data }) => ({ text: label, callback_data: data }))) };
}

const sequenceRadix = 36;
const getRecordSequence = (record: ToolRequestRecord): number => Number.parseInt(record.id, sequenceRadix);

/** @description Build the tool requests over their ports and register their buttons. */
export function createToolRequests(ports: ToolRequestPorts) {
  const {
    bot, withThreadLocale, authoriseSpeaker, replyToThread, replyToThreadDetailed, editThreadMessageDetailed, editThreadKeyboard, getState, getRequestAdapter,
    checkIsRequestBackend, checkIsConversationUp, checkHasButtons, runQuestionLifecycleOp, checkHasPendingQuestion, postQuestion, closeReAskedQuestion, landStreamedOutput, pinMessage, unpinMessage,
    getQuestionWaitChoice, shortenedWaitMs, postRetryDelaysMs = defaultPostRetryDelaysMs,
  } = ports;

  /** One wait per request that was shown, by conversation and record. */
  const timers = new Map<string, NodeJS.Timeout>();
  /** What waits for its minute to notify, by the same key. */
  const notificationTimers = new Map<string, NodeJS.Timeout>();
  /** How often the message of a record's field did not land, by the same key. */
  const failedPostCounts = new Map<string, number>();
  const heldQuestions = new Map<string, HeldQuestion>();
  /** When a topic took its last requests, was last notified, and was last told a line, all by conversation. */
  const recentRequestTimes = new Map<string, number[]>();
  const lastNotificationTimes = new Map<string, number>();
  const lastNoticeTimes = new Map<string, number>();
  const getRecordKey = (key: SessionKey, id: string) => `${keyToString(key)}:${id}`;

  const getRecords = (key: SessionKey): ToolRequestRecord[] => getState().getToolRequests()[keyToString(key)] ?? [];
  const findRecord = (key: SessionKey, id: string) => getRecords(key).find((record) => record.id === id);

  function runInLine<TResult>(key: SessionKey, op: () => Promise<TResult>): Promise<TResult> {
    return runQuestionLifecycleOp(key, () => Promise.resolve(withThreadLocale(key, op)));
  }

  function saveRecords(key: SessionKey, records: ToolRequestRecord[]): void {
    getState().setToolRequests(key, records);
  }

  function updateRecord(key: SessionKey, record: ToolRequestRecord): void {
    saveRecords(key, getRecords(key).map((entry) => (entry.id === record.id ? record : entry)));
  }

  function stopTimer(key: SessionKey, id: string, from = timers): void {
    const recordKey = getRecordKey(key, id);
    clearTimeout(from.get(recordKey));
    from.delete(recordKey);
  }

  /** The request is over: forgotten, its wait stopped and its pin released. The caller shows what waits next. */
  function removeRecord(key: SessionKey, record: ToolRequestRecord): void {
    stopTimer(key, record.id);
    stopTimer(key, record.id, notificationTimers);
    failedPostCounts.delete(getRecordKey(key, record.id));
    saveRecords(key, getRecords(key).filter((entry) => entry.id !== record.id));
    if (record.messageId !== null) void unpinMessage(key, record.messageId);
  }

  function editMessage(key: SessionKey, messageId: number, { text, entities }: EntityText, buttons?: ToolRequestButton[][]): Promise<ThreadMessageEdit> {
    return editThreadMessageDetailed(key, messageId, text, { entities, ...(buttons ? { reply_markup: buildKeyboard(buttons) } : {}) });
  }

  /** End the field's message without its buttons, saying how the request ended. */
  async function closeMessage(key: SessionKey, record: ToolRequestRecord, line: string): Promise<void> {
    if (record.messageId !== null) await editMessage(key, record.messageId, buildClosedToolRequestText(record, line));
  }

  /**
   * Is the field's message still in the topic? Telegram tells no bot of a message a person deleted, so it is drawn again. One that is
   * gone is forgotten: the request takes no text until {@link showNext} has posted it anew.
   */
  async function checkIsStillShown(key: SessionKey, record: ToolRequestRecord): Promise<boolean> {
    const screen = buildToolRequestScreen(record);
    if (!screen || record.messageId === null) return false;
    const edit = await editMessage(key, record.messageId, screen.text, screen.buttons);
    const current = findRecord(key, record.id);
    if (!current) return false;
    if (edit !== 'gone') return true;
    updateRecord(key, { ...current, messageId: null });
    void unpinMessage(key, record.messageId);
    return false;
  }

  function cancelOnServer(key: SessionKey, formId: string): void {
    getRequestAdapter(key).cancelFormRequest?.(formId).catch((error: unknown) => console.warn('[toolRequest] the cancel was not sent:', error instanceof Error ? error.message : error));
  }

  /** Out of the line at once, before the server has them closed. */
  function cancelRecords(key: SessionKey, records: readonly ToolRequestRecord[]): void {
    for (const record of records) {
      removeRecord(key, record);
      cancelOnServer(key, record.formId);
    }
  }

  /** A line about requests cancelled unseen, once in a while: a tool server could ask for one after another. */
  async function postNotice(key: SessionKey, code: ToolServerNoticeCode, server: string): Promise<void> {
    const noticeKey = getRecordKey(key, code);
    const now = Date.now();
    if (now - (lastNoticeTimes.get(noticeKey) ?? -Infinity) < noticePauseMs) return;
    lastNoticeTimes.set(noticeKey, now);
    const { text, entities } = buildToolServerNotice(code, server);
    await replyToThread(key, text, { entities });
  }

  function getWaitChoice(key: SessionKey): QuestionWaitChoice {
    const choice = getQuestionWaitChoice(key);
    return choice === 'dontWait' ? shortestRequestWait : choice;
  }

  function armTimer(key: SessionKey, record: ToolRequestRecord): void {
    stopTimer(key, record.id);
    if (record.askedAtMs === null) return;
    const delayMs = getQuestionSetAsideDelayMs(record.askedAtMs, getWaitChoice(key), Date.now(), shortenedWaitMs);
    if (delayMs === null) return;
    const timer = setTimeout(() => {
      runInLine(key, () => endByWait(key, record.id)).catch((error: unknown) => console.error('[toolRequest] ending the wait failed:', error));
    }, delayMs);
    timer.unref();
    timers.set(getRecordKey(key, record.id), timer);
  }

  async function endByWait(key: SessionKey, id: string): Promise<void> {
    const record = findRecord(key, id);
    if (record) await cancelRequest(key, record, t('toolRequest.timedOut', { wait: t(`questionWait.${getWaitChoice(key)}`) }));
  }

  /** Cancel the request on screen, `line` saying why, and show what waits next. */
  async function cancelRequest(key: SessionKey, record: ToolRequestRecord, line: string): Promise<void> {
    removeRecord(key, record);
    cancelOnServer(key, record.formId);
    await closeMessage(key, record, line);
    await showNext(key);
  }

  /** A request the topic cannot show. */
  async function refuseRequest(key: SessionKey, record: ToolRequestRecord): Promise<void> {
    removeRecord(key, record);
    cancelOnServer(key, record.formId);
    await postNotice(key, 'openCodeServer.formNotShownNotice', record.server);
    await showNext(key);
  }

  /** The conversation is over: what it asked is cancelled at once, the message on screen closed later, and nothing is shown next. */
  function endRequests(key: SessionKey): void {
    heldQuestions.delete(keyToString(key));
    const records = getRecords(key);
    cancelRecords(key, records);
    const shown = records.find((record) => record.messageId !== null);
    if (!shown) return;
    runInLine(key, () => closeMessage(key, shown, t('toolRequest.closed'))).catch((error: unknown) => console.error('[toolRequest] closing the message of an ended request failed:', error));
  }

  /** Runs in the topic's queue: with nothing on screen, show what came first of the requests and the agent's question. */
  async function showNext(key: SessionKey): Promise<void> {
    if (checkHasPendingQuestion(key)) return;
    const [record] = getRecords(key);
    if (record && record.messageId !== null) return;
    const held = heldQuestions.get(keyToString(key));
    // A request that was shown goes on: its next field, or the one whose answer was not sent.
    if (held && (!record || (record.askedAtMs === null && held.sequence < getRecordSequence(record)))) {
      heldQuestions.delete(keyToString(key));
      postQuestion(key, held.question);
      return;
    }
    if (record) await postField(key, record);
  }

  function showNextInBackground(key: SessionKey): void {
    runInLine(key, () => showNext(key)).catch((error: unknown) => console.error('[toolRequest] showing the next request failed:', error));
  }

  /** The field's message is up: its wait starts with the first one. */
  function noteShown(key: SessionKey, record: ToolRequestRecord, messageId: number): ToolRequestRecord {
    const shown = { ...record, messageId, askedAtMs: record.askedAtMs ?? Date.now() };
    updateRecord(key, shown);
    failedPostCounts.delete(getRecordKey(key, record.id));
    if (record.askedAtMs === null) armTimer(key, shown);
    return shown;
  }

  /** Pin the field on screen. A request nobody was notified of, which came too soon after another, notifies when its minute is over. */
  async function pinShown(key: SessionKey, record: ToolRequestRecord, messageId: number): Promise<void> {
    const conversation = keyToString(key);
    const sinceLastMs = Date.now() - (lastNotificationTimes.get(conversation) ?? -Infinity);
    const isSilent = sinceLastMs < notificationPauseMs;
    if (!isSilent) {
      lastNotificationTimes.set(conversation, Date.now());
      updateRecord(key, { ...record, isNotified: true });
    } else if (!record.isNotified) {
      stopTimer(key, record.id, notificationTimers);
      const timer = setTimeout(() => {
        runInLine(key, () => notifyOfShown(key, record.id)).catch((error: unknown) => console.error('[toolRequest] notifying of a request failed:', error));
      }, notificationPauseMs - sinceLastMs);
      timer.unref();
      notificationTimers.set(getRecordKey(key, record.id), timer);
    }
    await pinMessage(key, messageId, { isSilent });
  }

  /** The request on screen was pinned silently and nobody has answered: pinned anew, as a second pin of a pinned message notifies nobody. */
  async function notifyOfShown(key: SessionKey, id: string): Promise<void> {
    const record = findRecord(key, id);
    if (!record || record.isNotified || record.messageId === null) return;
    await unpinMessage(key, record.messageId);
    const current = findRecord(key, id);
    if (current?.messageId === record.messageId) await pinShown(key, current, record.messageId);
  }

  /** Post the field asked now as a new message and pin it. One that did not land is posted again later: unseen, it takes no text. */
  async function postField(key: SessionKey, record: ToolRequestRecord): Promise<void> {
    const screen = buildToolRequestScreen(record);
    if (!screen) return refuseRequest(key, record);
    if (record.askedAtMs === null) {
      closeReAskedQuestion(key);
      await landStreamedOutput(key);
    }
    const outcome = await replyToThreadDetailed(key, screen.text.text, { entities: screen.text.entities, reply_markup: buildKeyboard(screen.buttons) });
    const current = findRecord(key, record.id);
    if (!current) {
      // Closed while the send waited for its turn.
      if (outcome.kind === 'sent') await closeMessage(key, { ...record, messageId: outcome.messageId }, t('toolRequest.closed'));
      return showNext(key);
    }
    if (outcome.kind === 'sent') {
      return pinShown(key, noteShown(key, current, outcome.messageId), outcome.messageId);
    }
    const failedCount = failedPostCounts.get(getRecordKey(key, record.id)) ?? 0;
    const isRefused = outcome.kind === 'failed' && !outcome.isRetryable;
    if (isRefused || failedCount >= postRetryDelaysMs.length) {
      console.warn(`[toolRequest] ${keyToString(key)}: a request could not be posted and is cancelled (${outcome.reason ?? outcome.kind})`);
      return refuseRequest(key, current);
    }
    failedPostCounts.set(getRecordKey(key, record.id), failedCount + 1);
    setTimeout(() => showNextInBackground(key), postRetryDelaysMs[failedCount]).unref();
  }

  /** Send a complete request's answer; one the server did not get is asked again at its last field. Until then it keeps its place. */
  async function sendAnswer(key: SessionKey, record: ToolRequestRecord, progress: FormProgress): Promise<void> {
    let outcome;
    try {
      outcome = await getRequestAdapter(key).answerFormRequest?.(record.formId, buildFormAnswer(progress));
    } catch (error) {
      console.error('[toolRequest] the answer was not sent:', error instanceof Error ? error.message : error);
      if (findRecord(key, record.id)) await replyToThread(key, t('toolRequest.sendFailed'));
      return showNext(key);
    }
    removeRecord(key, record);
    if (outcome === 'refused') {
      cancelOnServer(key, record.formId);
      const { text, entities } = buildToolServerNotice('toolRequest.answerRefusedNotice', record.server);
      await replyToThread(key, text, { entities });
    }
    if (outcome === 'closed') await replyToThread(key, t('toolRequest.closed'));
    await showNext(key);
  }

  /** Take what an input did to the field; resolves to the words for a refused one. */
  async function takeStep(key: SessionKey, record: ToolRequestRecord, step: FormStep, memberName: string | null): Promise<string | null> {
    const field = getCurrentFormField(record.progress);
    if (!field) return null;
    switch (step.kind) {
      case 'invalid':
        return getInvalidLine(step.reason, field);
      case 'toggled': {
        const next = { ...record, progress: step.progress };
        updateRecord(key, next);
        const screen = buildToolRequestScreen(next);
        if (screen && next.messageId !== null) await editMessage(key, next.messageId, screen.text, screen.buttons);
        return null;
      }
      case 'answered': {
        // Saved before anything is waited for: the message is over. An answer still to be sent keeps its field, to ask it again.
        const next = { ...record, progress: step.isComplete ? record.progress : step.progress, messageId: null };
        updateRecord(key, next);
        if (record.messageId !== null) {
          const answer = Object.hasOwn(step.progress.answers, field.key) ? step.progress.answers[field.key] : undefined;
          await editMessage(key, record.messageId, buildAnsweredText(record, field, answer, memberName));
          void unpinMessage(key, record.messageId);
        }
        await (step.isComplete ? sendAnswer(key, next, step.progress) : showNext(key));
        return null;
      }
      case 'notAnAnswer':
        return null;
    }
  }

  /** May the topic take one more request now? Counts it when it may. */
  function takeRequestPlace(key: SessionKey): boolean {
    const conversation = keyToString(key);
    const now = Date.now();
    const recentTimes = (recentRequestTimes.get(conversation) ?? []).filter((time) => now - time < msPerMinute);
    const maxOpenRequests = maxWaitingRequests + (checkHasPendingQuestion(key) ? 0 : 1);
    const isTaken = recentTimes.length < maxRequestsPerMinute && getRecords(key).length < maxOpenRequests;
    recentRequestTimes.set(conversation, isTaken ? [...recentTimes, now] : recentTimes);
    return isTaken;
  }

  /** A tool server asks: its first field goes to the topic, or stands in line behind what is on screen. */
  async function handleToolRequest(key: SessionKey, request: ToolServerRequest): Promise<void> {
    if (!checkHasButtons(key)) {
      cancelOnServer(key, request.formId);
      return;
    }
    if (!takeRequestPlace(key)) {
      cancelOnServer(key, request.formId);
      await postNotice(key, 'toolRequest.tooManyNotice', request.server);
      return;
    }
    const progress = createFormProgress({ id: request.formId, sessionID: toolServerSessionId, title: request.title ?? undefined, fields: request.fields });
    const firstField = getCurrentFormField(progress);
    // Saved at once, in the order of asking.
    saveRecords(key, [...getRecords(key), {
      id: getState().takeNextRequestSequence().toString(sequenceRadix),
      formId: request.formId,
      server: request.server,
      message: request.message,
      directory: request.directory,
      progress: { ...progress, draft: firstField ? getInitialFormDraft(firstField) : [] },
      messageId: null,
      askedAtMs: null,
    }]);
    await runInLine(key, () => showNext(key));
  }

  /** The server closed a request: an answer given elsewhere, a stop, its own restart. Out of the line at once: nothing shows it any more. */
  async function handleRequestClosed(key: SessionKey, formId: string): Promise<void> {
    const record = getRecords(key).find((entry) => entry.formId === formId);
    if (!record) return;
    removeRecord(key, record);
    await runInLine(key, async () => {
      await closeMessage(key, record, t('toolRequest.closed'));
      await showNext(key);
    });
  }

  /** A person left what was asked: everything that waits is cancelled, the message on screen loses its buttons. */
  async function dropLine(key: SessionKey, shown: ToolRequestRecord): Promise<ToolRequestTextOutcome> {
    const isQuestionHeld = heldQuestions.delete(keyToString(key));
    // Takes its place among the topic's messages now: the agent goes on as soon as the server has the cancel.
    const told = replyToThread(key, t('toolRequest.dropped'));
    cancelRecords(key, getRecords(key));
    await closeMessage(key, shown, t('toolRequest.cancelled'));
    await told;
    return isQuestionHeld ? 'droppedWithQuestion' : 'dropped';
  }

  /** A message of the topic while a request is open. */
  function handleRequestText(key: SessionKey, message: ToolRequestText): Promise<ToolRequestTextOutcome> {
    if (getRecords(key).length === 0) return Promise.resolve('none');
    return runInLine(key, async () => {
      const [record] = getRecords(key);
      // Behind a question of the agent: the message is that question's.
      if (!record || checkHasPendingQuestion(key)) return 'none';
      if (record.messageId === null || message.messageId < record.messageId) return 'kept';
      if (!await checkIsStillShown(key, record)) {
        showNextInBackground(key);
        return 'kept';
      }
      const isReplyToField = message.replyToMessageId === record.messageId;
      const isAnswerText = !message.isForwarded && !message.isStartText && (isReplyToField || message.replyToMessageId === null)
        // A command is for the agent, unless it is a reply to the field: a folder's path begins with a slash too.
        && (isReplyToField || !message.text.trimStart().startsWith('/'))
        && (message.talkerName === null || /^\d+$/.test(message.text.trim()));
      const step: FormStep = isAnswerText ? applyFormInput(record.progress, { kind: 'text', text: message.text }) : { kind: 'notAnAnswer' };
      if (step.kind === 'notAnAnswer') return dropLine(key, record);
      if (message.claimHandOver?.() === false) return 'consumed';
      const refusal = await takeStep(key, record, step, message.talkerName);
      if (refusal !== null) await replyToThread(key, refusal);
      return 'consumed';
    });
  }

  bot.action(toolRequestButtonPattern, async (ctx) => {
    const speaker = await authoriseSpeaker(ctx);
    if (!speaker) {
      await ctx.answerCbQuery(t('cb.access_denied'));
      return;
    }
    const { key } = speaker;
    const memberName = speaker.role === 'talker' ? getDisplayName(ctx.from) : null;
    const [, id, fieldIndex, action] = ctx.match;
    const messageId = getCallbackMessageId(ctx);
    const toast = await runInLine(key, async () => {
      const [record] = getRecords(key);
      const field = record && getCurrentFormField(record.progress);
      // The send of a field's message may get no answer and land after all: of the two copies only the known one is live.
      const isOtherCopy = record !== undefined && record.messageId !== null && record.messageId !== messageId;
      if (!record || record.id !== id || !field || isOtherCopy || record.progress.fields.indexOf(field) !== Number(fieldIndex)) {
        if (messageId !== null) await editThreadKeyboard(key, messageId, null, 'toolRequest');
        return t('toolRequest.closed');
      }
      // A message whose send got no answer did land, as it was tapped.
      const shown = record.messageId === null && messageId !== null ? noteShown(key, record, messageId) : record;
      const input = readToolRequestAction(action);
      if (input.kind === 'cancel') {
        await cancelRequest(key, shown, t('toolRequest.cancelled'));
        return '';
      }
      return (await takeStep(key, shown, applyFormInput(shown.progress, input), memberName)) ?? '';
    });
    await answerCallbackWithFittedText(ctx, toast);
  });

  return {
    handleToolRequest,
    handleRequestClosed,
    handleRequestText,
    /** Is a request open in the topic? */
    checkHasToolRequest: (key: SessionKey) => getRecords(key).length > 0,
    /** @description The agent asks a question: while a request is on screen it stands in line (`true`), else the caller asks it now. */
    holdQuestion(key: SessionKey, question: OpenCodePendingQuestion): boolean {
      if (getRecords(key).length === 0 || checkHasPendingQuestion(key) || !checkIsRequestBackend(key)) return false;
      const conversation = keyToString(key);
      heldQuestions.set(conversation, { question, sequence: heldQuestions.get(conversation)?.sequence ?? getState().takeNextRequestSequence() });
      return true;
    },
    checkHasHeldQuestion: (key: SessionKey) => heldQuestions.has(keyToString(key)),
    /** @description A question that stands in line can no longer be answered; `requestId` `null`: whichever it is. */
    dropHeldQuestion(key: SessionKey, requestId: string | null): void {
      const held = heldQuestions.get(keyToString(key));
      if (held && (requestId === null || held.question.requestId === requestId)) heldQuestions.delete(keyToString(key));
    },
    /** @description The topic's question is over, however it ended: what waited behind it is shown. */
    handleQuestionDropped(key: SessionKey): void {
      heldQuestions.delete(keyToString(key));
      if (getRecords(key).length > 0) showNextInBackground(key);
    },
    /** @description The person left the question these requests stand behind: they are cancelled, never shown. */
    cancelWaitingRequests(key: SessionKey): void {
      cancelRecords(key, getRecords(key).filter((record) => record.messageId === null));
    },
    /** @description The conversation that asked is over, whether it still ran or not: its requests go, whoever the topic talks to next. */
    endRequests,
    /** @description Messages of the topic were deleted: a request whose message went with them is posted again. */
    async showAgainWhenGone(key: SessionKey): Promise<void> {
      if (getRecords(key).length === 0) return;
      await runInLine(key, async () => {
        const [record] = getRecords(key);
        if (record && record.messageId !== null && !await checkIsStillShown(key, record)) await showNext(key);
      });
    },
    /** At boot, before the conversations are taken up again: the saved requests are the topics' still, and timed again. */
    restoreToolRequests(): void {
      for (const [keyString, records] of Object.entries(getState().getToolRequests())) {
        const key = tryKeyFromString(keyString);
        if (!key) continue;
        for (const record of records) {
          getRequestAdapter(key).holdToolRequest?.(key, { formId: record.formId, directory: record.directory });
          armTimer(key, record);
        }
      }
    },
    /**
     * At boot, once the conversations and their questions are back: a request the old bot had saved but not posted is asked, and those
     * of a conversation that did not come back are ended. `checkIsMeant`: the topics to look at, as some come back later than others.
     */
    async showWaitingRequests(checkIsMeant: (key: SessionKey) => boolean = () => true): Promise<void> {
      const keys = Object.keys(getState().getToolRequests()).flatMap((keyString) => tryKeyFromString(keyString) ?? []).filter(checkIsMeant);
      for (const key of keys) if (!checkIsConversationUp(key)) endRequests(key);
      await Promise.all(keys.map((key) => runInLine(key, async () => {
        await showNext(key);
        const [record] = getRecords(key);
        if (record) await notifyOfShown(key, record.id);
      })));
    },
    /** The question wait changed: what waits is timed anew. */
    rearmToolRequestTimers(): void {
      for (const [keyString, records] of Object.entries(getState().getToolRequests())) {
        const key = tryKeyFromString(keyString);
        if (key) for (const record of records) armTimer(key, record);
      }
    },
  };
}
