/**
 * A tool server's request for input (OpenCode 2 `toolRequest`), asked in the topic one field per message: buttons and typed
 * answers, a link with Done and Cancel. It waits as long as the question wait lets a question (a request cannot be answered
 * later, so «don't wait» gives it the shortest wait offered), then is cancelled. A message that is no answer cancels it and
 * goes to the agent as usual. What is open is saved, so a restarted bot goes on with the same messages. Contracts:
 * `openCodeV2/README.md`.
 */
import type { InlineKeyboardMarkup } from 'telegraf/typings/core/types/typegram';
import type { SessionKey } from '../../../sessionKey';
import { keyToString, tryKeyFromString } from '../../../sessionKey';
import { t } from '../../../i18n';
import type { StateStore } from '../../../state';
import type { AgentAdapter, ToolRequestRecord, ToolServerRequest } from '../../../types';
import { applyFormInput, buildFormAnswer, createFormProgress, getCurrentFormField, getInitialFormDraft, type FormStep } from '../../../utils/openCodeFormFlow';
import { getQuestionSetAsideDelayMs } from '../../../utils/questionWaitPlan';
import type { QuestionWaitChoice } from '../../../utils/questionWaitChoices';
import {
  buildToolRequestScreen,
  getAnsweredLine,
  getInvalidLine,
  getToolServerWords,
  readToolRequestAction,
  toolRequestButtonPattern,
  type ToolRequestButton,
} from '../../../utils/toolRequestScreen';
import { getCallbackMessageId } from './callbackMessage';
import { answerCallbackWithFittedText } from './callbackToast';
import type { BotCore } from './botCore';

/** The session of a tool server's form: it names no conversation. */
const toolServerSessionId = 'global';
/** The shortest wait offered, which a request gets under «don't wait»: no time at all would leave nobody able to answer it. */
const shortestRequestWait: QuestionWaitChoice = 'tenMinutes';

export interface ToolRequestPorts extends Pick<BotCore, 'bot' | 'withThreadLocale' | 'authoriseSpeaker' | 'replyToThread' | 'editThreadMessage' | 'editThreadKeyboard'> {
  getState: () => Pick<StateStore, 'getToolRequests' | 'setToolRequests' | 'takeNextRequestSequence'>;
  /** The OpenCode backend, which holds the requests: whatever the topic runs now, and before its session is taken up at boot. */
  getRequestAdapter: () => Pick<AgentAdapter, 'answerFormRequest' | 'cancelFormRequest' | 'holdToolRequest'>;
  /** Does the topic's platform have buttons? A request it cannot show is cancelled. */
  checkHasButtons: (key: SessionKey) => boolean;
  /** The serial queue of the topic's question messages. */
  runQuestionLifecycleOp: <TResult>(key: SessionKey, op: () => Promise<TResult>) => Promise<TResult>;
  /** What the agent said before the request lands first. */
  landStreamedOutput: (key: SessionKey) => Promise<void>;
  /** Pin with a notification: the topic is muted, and the request waits for a person. */
  pinMessage: (key: SessionKey, messageId: number) => Promise<void>;
  unpinMessage: (key: SessionKey, messageId: number) => Promise<void>;
  getQuestionWaitChoice: (key: SessionKey) => QuestionWaitChoice;
  /** A test instance's shorter wait, `undefined` in production. */
  shortenedWaitMs: number | undefined;
}

/** A text message of the topic as far as a request reads it. */
export interface ToolRequestText {
  text: string;
  replyToMessageId: number | null;
  isForwarded: boolean;
  /** A talker answers by a button or a bare number; other words of theirs are a message. */
  isTalker: boolean;
}

/** What became of a text: not about a request, taken by one, or the request was cancelled and the text goes on to the agent. */
export type ToolRequestTextOutcome = 'none' | 'consumed' | 'dropped';

function buildKeyboard(buttons: ToolRequestButton[][]): InlineKeyboardMarkup {
  return { inline_keyboard: buttons.map((row) => row.map(({ label, data }) => ({ text: label, callback_data: data }))) };
}

/** @description Build the tool requests over their ports and register their buttons. */
export function createToolRequests(ports: ToolRequestPorts) {
  const {
    bot, withThreadLocale, authoriseSpeaker, replyToThread, editThreadMessage, editThreadKeyboard, getState, getRequestAdapter, checkHasButtons,
    runQuestionLifecycleOp, landStreamedOutput, pinMessage, unpinMessage, getQuestionWaitChoice, shortenedWaitMs,
  } = ports;

  /** One wait per open request, by conversation and record. */
  const timers = new Map<string, NodeJS.Timeout>();
  const getTimerKey = (key: SessionKey, id: string) => `${keyToString(key)}:${id}`;

  const getRecords = (key: SessionKey): ToolRequestRecord[] => getState().getToolRequests()[keyToString(key)] ?? [];
  const findRecord = (key: SessionKey, id: string) => getRecords(key).find((record) => record.id === id);

  function saveRecords(key: SessionKey, records: ToolRequestRecord[]): void {
    getState().setToolRequests(key, records);
  }

  function updateRecord(key: SessionKey, record: ToolRequestRecord): void {
    saveRecords(key, getRecords(key).map((entry) => (entry.id === record.id ? record : entry)));
  }

  function stopTimer(key: SessionKey, id: string): void {
    const timerKey = getTimerKey(key, id);
    clearTimeout(timers.get(timerKey));
    timers.delete(timerKey);
  }

  /** The request is over: forgotten, its wait stopped and its pin released. */
  function removeRecord(key: SessionKey, record: ToolRequestRecord): void {
    stopTimer(key, record.id);
    saveRecords(key, getRecords(key).filter((entry) => entry.id !== record.id));
    if (record.messageId !== null) void unpinMessage(key, record.messageId);
  }

  /** End the field's message without its buttons, saying how the request ended. */
  async function closeMessage(key: SessionKey, record: ToolRequestRecord, line: string): Promise<void> {
    if (record.messageId === null) return;
    const screen = buildToolRequestScreen(record);
    await editThreadMessage(key, record.messageId, screen ? `${screen.text}\n\n${line}` : line);
  }

  function cancelOnServer(formId: string): void {
    getRequestAdapter().cancelFormRequest?.(formId).catch((error: unknown) => console.warn('[toolRequest] the cancel was not sent:', error instanceof Error ? error.message : error));
  }

  function getWaitChoice(key: SessionKey): QuestionWaitChoice {
    const choice = getQuestionWaitChoice(key);
    return choice === 'dontWait' ? shortestRequestWait : choice;
  }

  function armTimer(key: SessionKey, record: ToolRequestRecord): void {
    stopTimer(key, record.id);
    const delayMs = getQuestionSetAsideDelayMs(record.askedAtMs, getWaitChoice(key), Date.now(), shortenedWaitMs);
    if (delayMs === null) return;
    const timer = setTimeout(() => {
      runQuestionLifecycleOp(key, () => Promise.resolve(withThreadLocale(key, () => endByWait(key, record.id))))
        .catch((error: unknown) => console.error('[toolRequest] ending the wait failed:', error));
    }, delayMs);
    timer.unref();
    timers.set(getTimerKey(key, record.id), timer);
  }

  async function endByWait(key: SessionKey, id: string): Promise<void> {
    const record = findRecord(key, id);
    if (!record) return;
    removeRecord(key, record);
    cancelOnServer(record.formId);
    await closeMessage(key, record, t('toolRequest.timedOut', { wait: t(`questionWait.${getWaitChoice(key)}`) }));
  }

  /** Post the field asked now as a new message and pin it. */
  async function postField(key: SessionKey, id: string): Promise<void> {
    const record = findRecord(key, id);
    const screen = record && buildToolRequestScreen(record);
    if (!screen) return;
    const messageId = await replyToThread(key, screen.text, { reply_markup: buildKeyboard(screen.buttons) });
    if (messageId === null) return;
    const current = findRecord(key, id);
    // Closed while the send waited for its turn.
    if (!current) {
      await editThreadMessage(key, messageId, `${screen.text}\n\n${t('toolRequest.closed')}`);
      return;
    }
    updateRecord(key, { ...current, messageId });
    await pinMessage(key, messageId);
  }

  /** Send a complete request's answer; one the server did not get is asked again at its last field. */
  async function sendAnswer(key: SessionKey, record: ToolRequestRecord, step: Extract<FormStep, { kind: 'answered' }>): Promise<void> {
    removeRecord(key, record);
    let outcome;
    try {
      outcome = await getRequestAdapter().answerFormRequest?.(record.formId, buildFormAnswer(step.progress));
    } catch (error) {
      console.error('[toolRequest] the answer was not sent:', error instanceof Error ? error.message : error);
      const again = { ...record, messageId: null };
      saveRecords(key, [...getRecords(key), again]);
      armTimer(key, again);
      await replyToThread(key, t('toolRequest.sendFailed'));
      await postField(key, record.id);
      return;
    }
    if (outcome === 'closed') await replyToThread(key, t('toolRequest.closed'));
    if (outcome === 'refused') {
      cancelOnServer(record.formId);
      await replyToThread(key, t('openCodeServer.formNotShownNotice', { server: getToolServerWords(record.server, 60) }));
    }
  }

  /** Take what an input did to the field; resolves to the words for a refused one. */
  async function takeStep(key: SessionKey, record: ToolRequestRecord, step: FormStep): Promise<string | null> {
    const field = getCurrentFormField(record.progress);
    if (!field) return null;
    switch (step.kind) {
      case 'invalid':
        return getInvalidLine(step.reason, field);
      case 'toggled': {
        const next = { ...record, progress: step.progress };
        updateRecord(key, next);
        const screen = buildToolRequestScreen(next);
        if (screen && next.messageId !== null) await editThreadMessage(key, next.messageId, screen.text, { reply_markup: buildKeyboard(screen.buttons) });
        return null;
      }
      case 'answered': {
        if (record.messageId !== null) {
          await editThreadMessage(key, record.messageId, `✅ ${getAnsweredLine(field, step.progress.answers[field.key])}`);
          void unpinMessage(key, record.messageId);
        }
        if (step.isComplete) {
          await sendAnswer(key, record, step);
          return null;
        }
        updateRecord(key, { ...record, progress: step.progress, messageId: null });
        await postField(key, record.id);
        return null;
      }
      case 'notAnAnswer':
        return null;
    }
  }

  /** A tool server asks: its first field goes to the topic and its wait starts. */
  async function handleToolRequest(key: SessionKey, request: ToolServerRequest): Promise<void> {
    if (!checkHasButtons(key)) {
      cancelOnServer(request.formId);
      return;
    }
    const sequence = getState().takeNextRequestSequence();
    const progress = createFormProgress({ id: request.formId, sessionID: toolServerSessionId, title: request.title ?? undefined, fields: request.fields });
    const firstField = getCurrentFormField(progress);
    const record: ToolRequestRecord = {
      id: sequence.toString(36),
      formId: request.formId,
      server: request.server,
      message: request.message,
      directory: request.directory,
      progress: { ...progress, draft: firstField ? getInitialFormDraft(firstField) : [] },
      messageId: null,
      askedAtMs: Date.now(),
    };
    await runQuestionLifecycleOp(key, async () => {
      saveRecords(key, [...getRecords(key), record]);
      armTimer(key, record);
      await landStreamedOutput(key);
      await postField(key, record.id);
    });
  }

  /** The server closed a request: an answer given elsewhere, a stop, its own restart. */
  async function handleRequestClosed(key: SessionKey, formId: string): Promise<void> {
    await runQuestionLifecycleOp(key, async () => {
      const record = getRecords(key).find((entry) => entry.formId === formId);
      if (!record) return;
      removeRecord(key, record);
      await closeMessage(key, record, t('toolRequest.closed'));
    });
  }

  /** A message of the topic while a request is open. */
  function handleRequestText(key: SessionKey, message: ToolRequestText): Promise<ToolRequestTextOutcome> {
    if (getRecords(key).length === 0) return Promise.resolve('none');
    return runQuestionLifecycleOp(key, async () => {
      const records = getRecords(key);
      const repliedTo = records.find((record) => record.messageId === message.replyToMessageId);
      const target = repliedTo ?? records.at(-1);
      if (!target) return 'none';
      const isReplyElsewhere = message.replyToMessageId !== null && !repliedTo;
      const isAnswerText = !message.isForwarded && !isReplyElsewhere && (!message.isTalker || /^\d+$/.test(message.text.trim()));
      const step: FormStep = isAnswerText ? applyFormInput(target.progress, { kind: 'text', text: message.text }) : { kind: 'notAnAnswer' };
      if (step.kind === 'notAnAnswer') {
        for (const record of records) {
          removeRecord(key, record);
          cancelOnServer(record.formId);
          if (record.messageId !== null) await editThreadKeyboard(key, record.messageId, null, 'toolRequest');
        }
        await replyToThread(key, t('toolRequest.dropped'));
        return 'dropped';
      }
      const refusal = await takeStep(key, target, step);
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
    const [, id, fieldIndex, action] = ctx.match;
    const messageId = getCallbackMessageId(ctx);
    const toast = await runQuestionLifecycleOp(key, async () => Promise.resolve(withThreadLocale(key, async () => {
      const record = findRecord(key, id);
      const field = record && getCurrentFormField(record.progress);
      if (!record || !field || record.progress.fields.indexOf(field) !== Number(fieldIndex)) {
        if (messageId !== null) await editThreadKeyboard(key, messageId, null, 'toolRequest');
        return t('toolRequest.closed');
      }
      const input = readToolRequestAction(action);
      if (input.kind === 'cancel') {
        removeRecord(key, record);
        cancelOnServer(record.formId);
        await closeMessage(key, record, t('toolRequest.cancelled'));
        return '';
      }
      return (await takeStep(key, record, applyFormInput(record.progress, input))) ?? '';
    })));
    await answerCallbackWithFittedText(ctx, toast);
  });

  return {
    handleToolRequest,
    handleRequestClosed,
    handleRequestText,
    /** Is a request open in the topic? */
    checkHasToolRequest: (key: SessionKey) => getRecords(key).length > 0,
    /** At boot, before the conversations are taken up again: the saved requests are the topics' still, and timed again. */
    restoreToolRequests(): void {
      for (const [keyString, records] of Object.entries(getState().getToolRequests())) {
        const key = tryKeyFromString(keyString);
        if (!key) continue;
        for (const record of records) {
          getRequestAdapter().holdToolRequest?.(key, { formId: record.formId, directory: record.directory });
          armTimer(key, record);
        }
      }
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
