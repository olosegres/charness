/**
 * The web search consent of OpenCode 2 (`webSearchConsent`): until a provider is chosen, the server's `websearch` tool asks
 * which one to use. The bot asks it once for the whole server, in the topic whose search came first. The server waits one
 * minute, far less than a person takes, so the question and its buttons stay up after that: a late choice becomes the
 * server's default through the Charness plugin. Only an admin's tap chooses, since the choice is for every topic and folder.
 * A message within the minute rejects the question, as with any question. Contracts: `openCodeV2/README.md`.
 */
import type { InlineKeyboardMarkup } from 'telegraf/typings/core/types/typegram';
import type { SessionKey } from '../../../sessionKey';
import { keyToString, tryKeyFromString } from '../../../sessionKey';
import { t } from '../../../i18n';
import type { StateStore } from '../../../state';
import type { AgentAdapter, WebSearchChoice, WebSearchConsentRecord, WebSearchConsentRequest, WebSearchFormField } from '../../../types';
import type { FormValue } from '../../../utils/openCodeFormFlow';
import { createSerialQueue } from '../../../utils/serialQueue';
import { getToolServerWords } from '../../../utils/toolRequestScreen';
import { getCallbackMessageId } from './callbackMessage';
import { answerCallbackWithFittedText } from './callbackToast';
import type { BotCore } from './botCore';

export const webSearchConsentButtonPattern = /^wsc_([0-9a-z]+)_(\d+)$/;

const maxTitleLength = 200;
const maxDescriptionLength = 1000;
const maxOptionLabelLength = 60;

type ConsentAdapter = Pick<AgentAdapter, 'answerFormRequest' | 'cancelFormRequest' | 'getWebSearchForms' | 'setWebSearchDefault' | 'listWebSearchProviders'>;

export interface WebSearchConsentPorts extends Pick<BotCore, 'bot' | 'withThreadLocale' | 'authoriseSpeaker' | 'replyToThread' | 'editThreadMessage' | 'editThreadKeyboard'> {
  getState: () => Pick<StateStore, 'getWebSearchConsent' | 'setWebSearchConsent' | 'takeNextRequestSequence'>;
  /** The OpenCode backend, which holds the forms of every topic. */
  getRequestAdapter: () => ConsentAdapter;
  /** Does the topic's platform have buttons? A consent it cannot ask is cancelled. */
  checkHasButtons: (key: SessionKey) => boolean;
  /** What the agent said before the question lands first. */
  landStreamedOutput: (key: SessionKey) => Promise<void>;
  /** Pin with a notification: the topic is muted, and the question waits for a person. */
  pinMessage: (key: SessionKey, messageId: number, options: { isSilent: boolean }) => Promise<void>;
  unpinMessage: (key: SessionKey, messageId: number) => Promise<void>;
}

/** The answer a form of the consent takes for a choice; `null` when the form cannot take it. */
export function getWebSearchFormAnswer(field: WebSearchFormField, selection: WebSearchChoice['selection']): Record<string, FormValue> | null {
  if (field === 'provider') return typeof selection === 'string' && selection !== 'random' ? { provider: selection } : null;
  if (selection === false) return { choice: 'disable' };
  return { choice: selection === 'random' ? 'allow' : 'choose' };
}

/** @description Build the web search consent over its ports and register its buttons. */
export function createWebSearchConsent(ports: WebSearchConsentPorts) {
  const {
    bot, withThreadLocale, authoriseSpeaker, replyToThread, editThreadMessage, editThreadKeyboard, getState, getRequestAdapter,
    checkHasButtons, landStreamedOutput, pinMessage, unpinMessage,
  } = ports;

  /** The one question is every topic's: one thing at a time. */
  const queue = createSerialQueue();

  function getText(record: WebSearchConsentRecord): string {
    return [getToolServerWords(record.title, maxTitleLength), getToolServerWords(record.description, maxDescriptionLength)].filter(Boolean).join('\n');
  }

  function buildKeyboard(record: WebSearchConsentRecord): InlineKeyboardMarkup {
    return {
      inline_keyboard: record.options.map((option, index) => [{ text: getToolServerWords(option.label, maxOptionLabelLength), callback_data: `wsc_${record.id}_${index}` }]),
    };
  }

  function getKey(record: WebSearchConsentRecord): SessionKey | null {
    return tryKeyFromString(record.threadKey);
  }

  /** Rewrite the question's message: with its buttons, or with a closing line and none. */
  async function editQuestion(record: WebSearchConsentRecord, line: string | null): Promise<void> {
    const key = getKey(record);
    if (!key || record.messageId === null) return;
    await withThreadLocale(key, () => (line === null
      ? editThreadMessage(key, record.messageId ?? 0, getText(record), { reply_markup: buildKeyboard(record) })
      : editThreadMessage(key, record.messageId ?? 0, `${getText(record)}\n\n${line}`)));
  }

  /** The question is over: forgotten, its message closed with `line` and its pin released. */
  async function finish(record: WebSearchConsentRecord, line: string): Promise<void> {
    getState().setWebSearchConsent(undefined);
    await editQuestion(record, line);
    const key = getKey(record);
    if (key && record.messageId !== null) void unpinMessage(key, record.messageId);
  }

  async function postQuestion(key: SessionKey, record: WebSearchConsentRecord): Promise<void> {
    await landStreamedOutput(key);
    const messageId = await withThreadLocale(key, () => replyToThread(key, getText(record), { reply_markup: buildKeyboard(record) }));
    if (messageId === null) return;
    getState().setWebSearchConsent({ ...record, messageId });
    await pinMessage(key, messageId, { isSilent: false });
  }

  /** Answer one waiting form with the choice: `final` once the server has it, `sent` while the provider's form is still to come. */
  async function answerForm(form: { formId: string; field: WebSearchFormField }, choice: WebSearchChoice): Promise<'final' | 'sent' | 'none'> {
    const adapter = getRequestAdapter();
    const answer = getWebSearchFormAnswer(form.field, choice.selection);
    if (!answer) {
      await adapter.cancelFormRequest?.(form.formId);
      return 'none';
    }
    const outcome = await adapter.answerFormRequest?.(form.formId, answer);
    if (outcome !== 'sent') return 'none';
    return form.field === 'choice' && answer.choice === 'choose' ? 'sent' : 'final';
  }

  /** Give the server the choice: by the forms that wait, else as its default. */
  async function takeChoice(key: SessionKey, record: WebSearchConsentRecord, choice: WebSearchChoice): Promise<void> {
    const adapter = getRequestAdapter();
    const chosen = { ...record, decision: choice, isChoosing: false };
    // Saved first: the provider's form may arrive while the choice form is being answered.
    getState().setWebSearchConsent(chosen);
    const results: Array<'final' | 'sent' | 'none'> = [];
    for (const form of adapter.getWebSearchForms?.() ?? []) results.push(await answerForm(form, choice));
    if (results.includes('final')) return finish(chosen, t('webSearchConsent.saved', { label: choice.label }));
    if (results.includes('sent')) return editQuestion(chosen, t('webSearchConsent.chosen', { label: choice.label }));
    const isSaved = await adapter.setWebSearchDefault?.(record.directory, choice.selection);
    if (isSaved) return finish(chosen, t('webSearchConsent.saved', { label: choice.label }));
    await editQuestion(chosen, t('webSearchConsent.later', { label: choice.label }));
    if (chosen.messageId !== null) void unpinMessage(key, chosen.messageId);
  }

  /** «Choose another provider»: the server's own list, by its form while the search waits for it, else read from the server. */
  async function chooseProvider(record: WebSearchConsentRecord): Promise<void> {
    const adapter = getRequestAdapter();
    const choosing = { ...record, isChoosing: true };
    getState().setWebSearchConsent(choosing);
    let isAsked = false;
    for (const form of adapter.getWebSearchForms?.() ?? []) {
      if (form.field !== 'choice') continue;
      const outcome = await adapter.answerFormRequest?.(form.formId, { choice: 'choose' });
      isAsked ||= outcome === 'sent';
    }
    // The server asks its provider's form, which edits this message.
    if (isAsked) return;
    const providers = await adapter.listWebSearchProviders?.(record.directory);
    if (!providers?.length) throw new Error('the server lists no web search provider');
    const next: WebSearchConsentRecord = {
      ...record,
      step: 'provider',
      isChoosing: false,
      options: providers.map(({ id, name }) => ({ value: id, label: name })),
    };
    getState().setWebSearchConsent(next);
    await editQuestion(next, null);
  }

  /** The server asks: once for all, unless a choice waits for the asking. */
  async function handleConsent(key: SessionKey, request: WebSearchConsentRequest): Promise<void> {
    await queue.run(async () => {
      if (!checkHasButtons(key)) {
        await getRequestAdapter().cancelFormRequest?.(request.formId);
        return;
      }
      const record = getState().getWebSearchConsent();
      if (record?.decision) {
        const result = await answerForm({ formId: request.formId, field: request.field }, record.decision);
        if (result === 'final') await finish(record, t('webSearchConsent.saved', { label: record.decision.label }));
        return;
      }
      // A question whose send failed is asked anew.
      if (record && record.messageId !== null) {
        if (request.field !== 'provider' || !record.isChoosing) return;
        const next: WebSearchConsentRecord = { ...record, step: 'provider', isChoosing: false, title: request.title, description: request.description, options: request.options };
        getState().setWebSearchConsent(next);
        await editQuestion(next, null);
        return;
      }
      const next: WebSearchConsentRecord = {
        id: getState().takeNextRequestSequence().toString(36),
        threadKey: keyToString(key),
        directory: request.directory,
        messageId: null,
        step: request.field,
        title: request.title,
        description: request.description,
        options: request.options,
      };
      getState().setWebSearchConsent(next);
      await postQuestion(key, next);
    });
  }

  /**
   * A message of the topic that asks, while a search of that topic waits for the answer: the question is rejected, and the
   * caller interrupts the turn and sends the message on. `false` for any other message.
   */
  function rejectByMessage(key: SessionKey): Promise<boolean> {
    if (!getState().getWebSearchConsent()) return Promise.resolve(false);
    return queue.run(async () => {
      const record = getState().getWebSearchConsent();
      const forms = getRequestAdapter().getWebSearchForms?.() ?? [];
      const own = forms.filter((form) => keyToString(form.key) === keyToString(key));
      if (!record || record.threadKey !== keyToString(key) || record.decision || own.length === 0) return false;
      for (const form of own) await getRequestAdapter().cancelFormRequest?.(form.formId);
      // Another topic's search still waits for this question.
      if (own.length === forms.length) await finish(record, t('toolRequest.dropped'));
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
      const option = record?.options[Number(optionIndex)];
      if (!record || record.id !== id || record.messageId !== messageId || record.decision || !option) {
        if (messageId !== null) await editThreadKeyboard(key, messageId, null, 'webSearchConsent');
        return t('toolRequest.closed');
      }
      try {
        const label = getToolServerWords(option.label, maxOptionLabelLength);
        if (record.step === 'provider') await takeChoice(key, record, { selection: option.value, label });
        else if (option.value === 'choose') await chooseProvider(record);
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

  return { handleConsent, rejectByMessage };
}
