/**
 * The web search consent of OpenCode 2 (`webSearchConsent`): until a provider is chosen, the server's `websearch` tool asks
 * which one to use. The bot asks it once for the whole server, in the topic whose search came first. The server waits one
 * minute, far less than a person takes, so the question and its buttons stay up after that: a late choice becomes the
 * server's default through the Charness plugin, and a search of another topic moves the question there. Only an admin's tap chooses, since the choice is for every topic and folder.
 * A message within the minute rejects the question, as with any question. Contracts: `openCodeV2/README.md`.
 */
import type { InlineKeyboardMarkup } from 'telegraf/typings/core/types/typegram';
import type { SessionKey } from '../../../sessionKey';
import { keyToString, tryKeyFromString } from '../../../sessionKey';
import { t } from '../../../i18n';
import type { StateStore } from '../../../state';
import type { AgentAdapter, WebSearchChoice, WebSearchConsentRecord, WebSearchConsentRequest, WebSearchFormField } from '../../../types';
import { createForeignBlock, createForeignWords, createPlainText, getTranslatedEntityText, joinEntityTexts, type EntityText } from '../../../utils/entityText';
import type { FormValue } from '../../../utils/openCodeFormFlow';
import { createSerialQueue } from '../../../utils/serialQueue';
import { getToolServerWords } from '../../../utils/toolRequestScreen';
import { getCallbackMessageId } from './callbackMessage';
import { answerCallbackWithFittedText } from './callbackToast';
import type { BotCore, ThreadMessageEdit } from './botCore';

export const webSearchConsentButtonPattern = /^wsc_([0-9a-z]+)_(\d+|b)$/;

/**
 * The server asks for one search at a time, and the time a search waits for its turn is taken off its own minute: one that waited
 * behind another asks and gives up almost at once. The question moves only to a search still waiting after this.
 */
const defaultMoveDelayMs = 5_000;
/** Two topics that search in turn pass the question back and forth: one that only moves notifies at most this often. */
const movedNotificationPauseMs = 60 * 60_000;
const maxTopicNameLength = 60;
const maxTitleLength = 200;
const maxDescriptionLength = 1000;
const maxOptionLabelLength = 60;

type ConsentAdapter = Pick<AgentAdapter, 'answerFormRequest' | 'cancelFormRequest' | 'getWebSearchForms' | 'setWebSearchDefault' | 'listWebSearchProviders'>;

export interface WebSearchConsentPorts extends Pick<BotCore, 'bot' | 'withThreadLocale' | 'authoriseSpeaker' | 'replyToThread' | 'editThreadMessageDetailed' | 'editThreadKeyboard'> {
  getState: () => Pick<StateStore, 'getWebSearchConsent' | 'setWebSearchConsent' | 'takeNextRequestSequence'>;
  /** The OpenCode backend of the topic's account: each account's server holds the forms of its own topics. */
  getRequestAdapter: (key: SessionKey) => ConsentAdapter;
  /** The forms that wait on any account's server: the one question is every topic's. */
  listWebSearchForms: () => Array<{ formId: string; field: WebSearchFormField; key: SessionKey }>;
  /** Does the topic's platform have buttons? A consent it cannot ask is cancelled. */
  checkHasButtons: (key: SessionKey) => boolean;
  /** What the agent said before the question lands first. */
  landStreamedOutput: (key: SessionKey) => Promise<void>;
  /** Pin: with a notification, as the topic is muted and the question waits for a person, unless `isSilent`. */
  pinMessage: (key: SessionKey, messageId: number, options: { isSilent: boolean }) => Promise<void>;
  unpinMessage: (key: SessionKey, messageId: number) => Promise<void>;
  /** What people call the topic; `null` when the bot does not know. */
  getTopicName: (key: SessionKey) => string | null;
  /** A test's shorter {@link defaultMoveDelayMs}. */
  moveDelayMs?: number;
}

/** What the question on screen is to a search that asks now: enough, to be moved to its topic if it goes on waiting, or gone. */
type QuestionPlace = 'here' | 'elsewhere' | 'gone';

/** The answer a form of the consent takes for a choice; `null` when the form cannot take it. */
export function getWebSearchFormAnswer(field: WebSearchFormField, selection: WebSearchChoice['selection']): Record<string, FormValue> | null {
  if (field === 'provider') return typeof selection === 'string' && selection !== 'random' ? { provider: selection } : null;
  if (selection === false) return { choice: 'disable' };
  return { choice: selection === 'random' ? 'allow' : 'choose' };
}

/** @description Build the web search consent over its ports and register its buttons. */
export function createWebSearchConsent(ports: WebSearchConsentPorts) {
  const {
    bot, withThreadLocale, authoriseSpeaker, replyToThread, editThreadMessageDetailed, editThreadKeyboard, getState, getRequestAdapter,
    listWebSearchForms, checkHasButtons, landStreamedOutput, pinMessage, unpinMessage, getTopicName, moveDelayMs = defaultMoveDelayMs,
  } = ports;

  /** The one question is every topic's: one thing at a time. */
  const queue = createSerialQueue();
  let lastNotificationAtMs = -Infinity;

  /** The server's words, under entities that make nothing in them tappable; while it is open, also whom the choice is for. */
  function getText(record: WebSearchConsentRecord, isOpen: boolean): EntityText {
    const parts = [
      createForeignWords(getToolServerWords(record.title, maxTitleLength)),
      createForeignBlock(getToolServerWords(record.description, maxDescriptionLength)),
    ];
    const asked = joinEntityTexts(parts.filter((part) => part.text !== ''), '\n');
    return isOpen ? joinEntityTexts([asked, createPlainText(t('webSearchConsent.forAllTopics'))], '\n\n') : asked;
  }

  const getChoiceLine = (code: 'webSearchConsent.saved' | 'webSearchConsent.chosen' | 'webSearchConsent.later', label: string): EntityText =>
    getTranslatedEntityText(code, { label: createForeignWords(label) });

  /** Not waited for: it is made again until the server has the form closed, which may take as long as the server is away. */
  function cancelOnServer(key: SessionKey, formId: string): void {
    getRequestAdapter(key).cancelFormRequest?.(formId).catch((error: unknown) => console.warn('[webSearchConsent] the cancel was not sent:', error instanceof Error ? error.message : error));
  }

  function buildKeyboard(record: WebSearchConsentRecord): InlineKeyboardMarkup {
    const rows = record.options.map((option, index) => [{ text: getToolServerWords(option.label, maxOptionLabelLength), callback_data: `wsc_${record.id}_${index}` }]);
    if (record.firstQuestion) rows.push([{ text: t('webSearchConsent.backButton'), callback_data: `wsc_${record.id}_b` }]);
    return { inline_keyboard: rows };
  }

  function getKey(record: WebSearchConsentRecord): SessionKey | null {
    return tryKeyFromString(record.threadKey);
  }

  /** Rewrite the question's message: with its buttons, or with a closing line and none. */
  async function editQuestion(record: WebSearchConsentRecord, line: EntityText | null): Promise<ThreadMessageEdit> {
    const key = getKey(record);
    const { messageId } = record;
    if (!key || messageId === null) return 'gone';
    return withThreadLocale(key, () => {
      const { text, entities } = line === null ? getText(record, true) : joinEntityTexts([getText(record, false), line], '\n\n');
      return editThreadMessageDetailed(key, messageId, text, { entities, ...(line === null ? { reply_markup: buildKeyboard(record) } : {}) });
    });
  }

  /** The question is over: forgotten, its message closed with `line` and its pin released. */
  async function finish(record: WebSearchConsentRecord, line: EntityText): Promise<void> {
    getState().setWebSearchConsent(undefined);
    await editQuestion(record, line);
    const key = getKey(record);
    if (key && record.messageId !== null) void unpinMessage(key, record.messageId);
  }

  async function postQuestion(key: SessionKey, record: WebSearchConsentRecord, isSilent: boolean): Promise<void> {
    getState().setWebSearchConsent(record);
    await landStreamedOutput(key);
    const messageId = await withThreadLocale(key, () => {
      const { text, entities } = getText(record, true);
      return replyToThread(key, text, { entities, reply_markup: buildKeyboard(record) });
    });
    if (messageId === null) return;
    getState().setWebSearchConsent({ ...record, messageId });
    if (!isSilent) lastNotificationAtMs = Date.now();
    await pinMessage(key, messageId, { isSilent });
  }

  /** A person deleted the question's message, which Telegram tells no bot: it is posted again. `false` while it is there. */
  async function postAgainWhenGone(key: SessionKey, record: WebSearchConsentRecord): Promise<boolean> {
    if (record.messageId === null || await editQuestion(record, null) !== 'gone') return false;
    void unpinMessage(key, record.messageId);
    // The person is in the topic now.
    await postQuestion(key, { ...record, messageId: null }, true);
    return true;
  }

  /** How the message left behind says where the question went. A group is not told what another one calls its topics. */
  function getMovedLine(from: SessionKey, to: SessionKey): EntityText {
    const topic = from.space === to.space ? getToolServerWords(getTopicName(to) ?? '', maxTopicNameLength) : '';
    return withThreadLocale(from, () => (topic
      ? getTranslatedEntityText('webSearchConsent.movedTo', { topic: createForeignWords(topic) })
      : createPlainText(t('webSearchConsent.moved'))));
  }

  /** Answer one waiting form with the choice: `final` once the server has it, `sent` while the provider's form is still to come. */
  async function answerForm(form: { formId: string; field: WebSearchFormField; key: SessionKey }, choice: WebSearchChoice): Promise<'final' | 'sent' | 'none'> {
    const adapter = getRequestAdapter(form.key);
    const answer = getWebSearchFormAnswer(form.field, choice.selection);
    if (!answer) {
      cancelOnServer(form.key, form.formId);
      return 'none';
    }
    const outcome = await adapter.answerFormRequest?.(form.formId, answer);
    if (outcome !== 'sent') return 'none';
    return form.field === 'choice' && answer.choice === 'choose' ? 'sent' : 'final';
  }

  /** Give the server the choice: by the forms that wait, else as its default. */
  async function takeChoice(key: SessionKey, record: WebSearchConsentRecord, choice: WebSearchChoice): Promise<void> {
    const chosen = { ...record, decision: choice, isChoosing: false };
    // Saved first: the provider's form may arrive while the choice form is being answered.
    getState().setWebSearchConsent(chosen);
    const results: Array<'final' | 'sent' | 'none'> = [];
    for (const form of listWebSearchForms()) results.push(await answerForm(form, choice));
    if (results.includes('final')) return finish(chosen, getChoiceLine('webSearchConsent.saved', choice.label));
    if (results.includes('sent')) {
      await editQuestion(chosen, getChoiceLine('webSearchConsent.chosen', choice.label));
      return;
    }
    // The default is the asking topic's server's: another account's server asks once for itself.
    const isSaved = await getRequestAdapter(key).setWebSearchDefault?.(record.directory, choice.selection);
    if (isSaved) return finish(chosen, getChoiceLine('webSearchConsent.saved', choice.label));
    await editQuestion(chosen, getChoiceLine('webSearchConsent.later', choice.label));
    if (chosen.messageId !== null) void unpinMessage(key, chosen.messageId);
  }

  const getQuestion = ({ title, description, options }: WebSearchConsentRecord) => ({ title, description, options });

  /** From the list of providers back to the first question; the server is past it, so its choice is taken as the default. */
  async function showFirstQuestion({ firstQuestion, ...record }: WebSearchConsentRecord): Promise<void> {
    if (!firstQuestion) return;
    const next: WebSearchConsentRecord = { ...record, ...firstQuestion, step: 'choice' };
    getState().setWebSearchConsent(next);
    await editQuestion(next, null);
  }

  /** «Choose another provider»: the server's own list, by its form while the search waits for it, else read from the server. */
  async function chooseProvider(key: SessionKey, record: WebSearchConsentRecord): Promise<void> {
    const choosing = { ...record, isChoosing: true };
    getState().setWebSearchConsent(choosing);
    let isAsked = false;
    for (const form of listWebSearchForms()) {
      if (form.field !== 'choice') continue;
      const outcome = await getRequestAdapter(form.key).answerFormRequest?.(form.formId, { choice: 'choose' });
      isAsked ||= outcome === 'sent';
    }
    // The server asks its provider's form, which edits this message.
    if (isAsked) return;
    const providers = await getRequestAdapter(key).listWebSearchProviders?.(record.directory);
    if (!providers?.length) throw new Error('the server lists no web search provider');
    const next: WebSearchConsentRecord = {
      ...record,
      step: 'provider',
      isChoosing: false,
      options: providers.map(({ id, name }) => ({ value: id, label: name })),
      firstQuestion: getQuestion(record),
    };
    getState().setWebSearchConsent(next);
    await editQuestion(next, null);
  }

  const checkIsFormWaiting = (check: (form: { formId: string; key: SessionKey }) => boolean): boolean => listWebSearchForms().some(check);

  /** Where the question on screen is for a search of `key`: another topic keeps it while a search of its own waits there. */
  async function getQuestionPlace(key: SessionKey, record: WebSearchConsentRecord): Promise<QuestionPlace> {
    if (record.messageId === null) return 'gone';
    if (record.threadKey === keyToString(key)) {
      const edit = await editQuestion(record, null);
      return edit === 'gone' ? 'gone' : 'here';
    }
    return checkIsFormWaiting((form) => keyToString(form.key) === record.threadKey) ? 'here' : 'elsewhere';
  }

  /** The server asks: once for all, unless a choice waits for the asking. */
  async function handleConsent(key: SessionKey, request: WebSearchConsentRequest): Promise<void> {
    const isAskedElsewhere = await queue.run(() => takeConsent(key, request, false));
    if (!isAskedElsewhere) return;
    await new Promise<void>((resolve) => { setTimeout(resolve, moveDelayMs).unref(); });
    await queue.run(async () => {
      if (checkIsFormWaiting((form) => form.formId === request.formId)) await takeConsent(key, request, true);
    });
  }

  /** Runs in the queue; `true` when the question is on screen in another topic, whose own search gave up, and is not `isMoved` here. */
  async function takeConsent(key: SessionKey, request: WebSearchConsentRequest, isMoved: boolean): Promise<boolean> {
    if (!checkHasButtons(key)) {
      cancelOnServer(key, request.formId);
      return false;
    }
    const record = getState().getWebSearchConsent();
    let isSilent = false;
    if (record?.decision) {
      const result = await answerForm({ formId: request.formId, field: request.field, key }, record.decision);
      if (result === 'final') await finish(record, getChoiceLine('webSearchConsent.saved', record.decision.label));
      return false;
    }
    if (record?.isChoosing && request.field === 'provider') {
      const next: WebSearchConsentRecord = { ...record, step: 'provider', isChoosing: false, title: request.title, description: request.description, options: request.options, firstQuestion: getQuestion(record) };
      getState().setWebSearchConsent(next);
      await editQuestion(next, null);
      return false;
    }
    if (record) {
      const place = await getQuestionPlace(key, record);
      if (place === 'here') return false;
      if (place === 'elsewhere') {
        if (!isMoved) return true;
        const recordKey = getKey(record);
        if (recordKey) await finish(record, getMovedLine(recordKey, key));
        isSilent = Date.now() - lastNotificationAtMs < movedNotificationPauseMs;
      }
    }
    await postQuestion(key, {
      id: getState().takeNextRequestSequence().toString(36),
      threadKey: keyToString(key),
      directory: request.directory,
      messageId: null,
      step: request.field,
      title: request.title,
      description: request.description,
      options: request.options,
    }, isSilent);
    return false;
  }

  /**
   * A message of the topic that asks, while a search of that topic waits for the answer: the question is rejected, and the
   * caller interrupts the turn and sends the message on. `false` for any other message: one written before the question, or once
   * its message was gone, included.
   */
  function rejectByMessage(key: SessionKey, messageId: number): Promise<boolean> {
    if (!getState().getWebSearchConsent()) return Promise.resolve(false);
    return queue.run(async () => {
      const record = getState().getWebSearchConsent();
      const forms = listWebSearchForms();
      const own = forms.filter((form) => keyToString(form.key) === keyToString(key));
      if (!record || record.threadKey !== keyToString(key) || record.decision || own.length === 0) return false;
      if (record.messageId === null || messageId < record.messageId || await postAgainWhenGone(key, record)) return false;
      for (const form of own) cancelOnServer(form.key, form.formId);
      // Another topic's search still waits for this question.
      if (own.length === forms.length) await finish(record, createPlainText(t('toolRequest.dropped')));
      return true;
    });
  }

  bot.action(webSearchConsentButtonPattern, async (ctx) => {
    const speaker = await authoriseSpeaker(ctx);
    if (!speaker || speaker.role === 'talker') {
      await ctx.answerCbQuery(t('cb.access_denied'));
      return;
    }
    const { key } = speaker;
    const [, id, optionIndex] = ctx.match;
    const messageId = getCallbackMessageId(ctx);
    const toast = await queue.run(async () => Promise.resolve(withThreadLocale(key, async () => {
      const record = getState().getWebSearchConsent();
      const isBack = optionIndex === 'b' && record?.firstQuestion !== undefined;
      const option = record?.options[Number(optionIndex)];
      if (!record || record.id !== id || record.messageId !== messageId || record.decision || !(option || isBack)) {
        if (messageId !== null) await editThreadKeyboard(key, messageId, null, 'webSearchConsent');
        return t('toolRequest.closed');
      }
      if (!option) {
        await showFirstQuestion(record);
        return '';
      }
      try {
        const label = getToolServerWords(option.label, maxOptionLabelLength);
        if (record.step === 'provider') await takeChoice(key, record, { selection: option.value, label });
        else if (option.value === 'choose') await chooseProvider(key, record);
        else if (option.value === 'allow') await takeChoice(key, record, { selection: 'random', label });
        else if (option.value === 'disable') await takeChoice(key, record, { selection: false, label });
        else return t('toolRequest.closed');
      } catch (error) {
        console.error('[webSearchConsent] the choice was not sent:', error instanceof Error ? error.message : error);
        // As it was before the tap: the buttons choose again.
        getState().setWebSearchConsent(record);
        await editQuestion(record, null);
        return t('toolRequest.sendFailed');
      }
      return '';
    })));
    await answerCallbackWithFittedText(ctx, toast);
  });

  /** Messages of the topic were deleted: the question that went with them is posted again while a search of the topic waits for it. */
  async function showAgainWhenGone(key: SessionKey): Promise<void> {
    const conversation = keyToString(key);
    const checkIsAskedHere = (record: WebSearchConsentRecord | undefined): record is WebSearchConsentRecord =>
      record?.threadKey === conversation && !record.decision && checkIsFormWaiting((form) => keyToString(form.key) === conversation);
    if (!checkIsAskedHere(getState().getWebSearchConsent())) return;
    await queue.run(async () => {
      const record = getState().getWebSearchConsent();
      if (checkIsAskedHere(record)) await postAgainWhenGone(key, record);
    });
  }

  return { handleConsent, rejectByMessage, showAgainWhenGone };
}
