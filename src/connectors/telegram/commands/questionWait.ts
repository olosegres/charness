/**
 * `/question_wait` — after how long an unanswered question of an agent is withdrawn (`utils/questionWithdrawHours.ts`): a button per
 * usual time, «Never withdraw», and «My own time», typed. In General it sets the value of every topic without one of its own
 * (`settings.json` `questionWithdrawHours`), in a topic that topic's own value or «as in General» (`state.json`). One message,
 * re-rendered in place on every tap, the typed step included. See README.md in this folder.
 */
import { Markup, type Context } from 'telegraf';
import type { SessionKey } from '../../../sessionKey';
import { getActiveLang, t } from '../../../i18n';
import { saveInstanceSettingsChange } from '../../../instanceSettings';
import { decideOwnTimeText } from '../../../utils/decideOwnTimeText';
import { neverWithdrawHours, questionWithdrawButtonHours, resolveQuestionWithdrawHours } from '../../../utils/questionWithdrawHours';
import { appendGeneralValueLine, buildSameAsGeneralButton } from '../../../utils/sameAsGeneralButton';
import { formatHours } from '../../../utils/timeLengthText';
import type { BotCore } from './botCore';
import { getCallbackMessageId } from './callbackMessage';
import { answerCallbackWithFittedText } from './callbackToast';
import type { TypedSteps } from './typedStep';

/** The picker's buttons: `qwd_h_<hours>` (`0` = never), «as in General» (a topic only), «My own time» and its Cancel. */
const callbackPrefix = 'qwd_';
const hoursCallbackPrefix = `${callbackPrefix}h_`;
const sameAsGeneralCallback = `${callbackPrefix}same`;
const ownTimeCallback = `${callbackPrefix}own`;
const cancelCallback = `${callbackPrefix}cancel`;
const hoursCallbackRe = new RegExp(`^${hoursCallbackPrefix}(${[neverWithdrawHours, ...questionWithdrawButtonHours].join('|')})$`);
/** A button of the screen that asked how long an agent waits: its choices are gone, so a tap only redraws. */
const retiredCallbackRe = /^qw_/;

/** The hours as two rows: three and two, so that «12 時間 ✓» is not cut off on a phone. */
const firstRowLength = 3;
const hoursRows = [questionWithdrawButtonHours.slice(0, firstRowLength), questionWithdrawButtonHours.slice(firstRowLength)];

/** Why a typed time is not taken, as its hint. */
const problemTextCodes = {
  unreadable: 'questionWait.inputUnclear',
  tooShort: 'questionWait.inputTooShort',
  tooLong: 'questionWait.inputTooLong',
} as const;

/** What the module needs from the bot: the shared core and what only the composition root knows. */
export interface QuestionWaitPorts extends Pick<BotCore, 'bot' | 'command' | 'getState' | 'replyToThread' | 'editThreadMessage' | 'authoriseContext' | 'withThreadLocale' | 'checkIsGeneral'> {
  /** General's value as `settings.json` holds it; `null` when the file says nothing (the built-in default then applies). */
  readInstanceQuestionWithdrawHours: () => number | null;
  /** The hours after which a topic's unanswered question is withdrawn (`0` = never). */
  readQuestionWithdrawHours: (key: SessionKey) => number;
  /** Where `settings.json` lives (the config directory of the instance's real env file). */
  getSettingsPath: () => string;
  /** The typed step all settings screens share. */
  typedSteps: TypedSteps;
}

/**
 * @description Build the `/question_wait` screen over its ports: the command, its buttons and the typed «own time». A tap writes the
 * value and re-renders the screen (a repeated-use one, like `/compact_summary`), the ✓ following the value in force.
 */
export function createQuestionWait(ports: QuestionWaitPorts) {
  const {
    bot, command, getState, replyToThread, editThreadMessage, authoriseContext, withThreadLocale, checkIsGeneral,
    readInstanceQuestionWithdrawHours, readQuestionWithdrawHours, getSettingsPath, typedSteps,
  } = ports;

  const formatTime = (hours: number): string => formatHours(hours, getActiveLang());

  const getValueName = (hours: number): string =>
    hours === neverWithdrawHours ? t('questionWait.neverValue') : t('questionWait.afterValue', { time: formatTime(hours) });

  /** The value of every topic without one of its own: the instance value, else the built-in default. */
  const getGeneralHours = (): number => resolveQuestionWithdrawHours(undefined, readInstanceQuestionWithdrawHours() ?? undefined);

  /** The value in force as the title and the toast name it: a topic that follows General says so, with General's. */
  function getValueText(key: SessionKey): string {
    const isFollowingGeneral = !checkIsGeneral(key) && getState().getQuestionWithdrawOverride(key) === undefined;
    const name = getValueName(readQuestionWithdrawHours(key));
    return isFollowingGeneral ? t('questionWait.valueAsGeneral', { value: name }) : name;
  }

  /** The screen of `key`'s topic, worded in its language: the value in force, what becomes of a question, and the buttons — the value in force marked ✓. */
  function buildScreen(key: SessionKey): { text: string; extra: object } {
    return withThreadLocale(key, () => {
      const isGeneral = checkIsGeneral(key);
      const generalHours = getGeneralHours();
      const own = isGeneral ? undefined : getState().getQuestionWithdrawOverride(key);
      const current = isGeneral ? generalHours : own;
      const mark = (label: string, isCurrent: boolean): string => (isCurrent ? `${label} ✓` : label);
      const rows = hoursRows.map((row) => row.map((hours) => Markup.button.callback(mark(formatTime(hours), hours === current), `${hoursCallbackPrefix}${hours}`)));
      const neverButton = Markup.button.callback(mark(t('questionWait.neverButton'), current === neverWithdrawHours), `${hoursCallbackPrefix}${neverWithdrawHours}`);
      const isOwnTime = current !== undefined && current !== neverWithdrawHours && !questionWithdrawButtonHours.includes(current);
      // With its value on it the «own time» button takes a row: half a row would cut the value off on a phone.
      if (isOwnTime) rows.push([neverButton], [Markup.button.callback(mark(t('questionWait.ownTimeValueButton', { time: formatTime(current) }), true), ownTimeCallback)]);
      else rows.push([neverButton, Markup.button.callback(t('questionWait.ownTimeButton'), ownTimeCallback)]);
      const sameButton = isGeneral ? null : buildSameAsGeneralButton({ value: getValueName(generalHours), isCurrent: own === undefined });
      if (sameButton !== null) rows.push([Markup.button.callback(sameButton.label, sameAsGeneralCallback)]);
      const title = t(isGeneral ? 'questionWait.titleGeneral' : 'questionWait.titleTopic', { value: getValueText(key) });
      const text = [
        sameButton === null ? title : appendGeneralValueLine(title, sameButton),
        t('questionWait.goesOnText'),
        t('questionWait.howToAnswerText'),
        t('questionWait.afterwardsText'),
        ...(isGeneral ? [t('questionWait.generalScopeNote')] : []),
      ].join('\n\n');
      return { text, extra: Markup.inlineKeyboard(rows) };
    });
  }

  async function redrawScreen(key: SessionKey, messageId: number): Promise<void> {
    const screen = buildScreen(key);
    await editThreadMessage(key, messageId, screen.text, screen.extra);
  }

  /** «My own time»: the screen asks for the time and reads the next text of the person who tapped (`typedStep.ts`). */
  async function openOwnTimeStep(key: SessionKey, userId: number, messageId: number): Promise<void> {
    await typedSteps.open(key, {
      userId,
      messageId,
      buildPrompt: () => t('questionWait.inputPrompt'),
      cancelCallback,
      read: (text, { isReplyToPrompt }) => {
        const verdict = decideOwnTimeText({ text, locale: getActiveLang(), isReplyToPrompt });
        if (verdict.kind === 'release') return verdict;
        if (verdict.kind === 'hint') return { kind: 'hint', text: t(problemTextCodes[verdict.problem]) };
        return { kind: 'take', apply: () => saveOwnTime(key, verdict.hours) };
      },
      redraw: (promptMessageId) => redrawScreen(key, promptMessageId),
    });
  }

  async function saveOwnTime(key: SessionKey, hours: number): Promise<string> {
    const code = await saveHours(key, hours);
    return withThreadLocale(key, () => (code === null
      ? t('questionWait.ownTimeApplied', { value: getValueName(hours) })
      : t('update.cmd.writeFailed', { path: getSettingsPath(), code })));
  }

  // ── saving ──

  /**
   * Write a value: General's goes to the instance (`settings.json`), a topic's is its own (`null`: it follows General again).
   * Resolves the errno code of a settings file that could not be written, else `null`. «As in General» means nothing in General.
   */
  async function saveHours(key: SessionKey, hours: number | null): Promise<string | null> {
    if (checkIsGeneral(key)) return hours === null ? null : saveInstanceSettingsChange(getSettingsPath(), { questionWithdrawHours: hours });
    await getState().setQuestionWithdrawOverride(key, hours);
    return null;
  }

  // ── buttons ──

  /** The topic a tap is for, `null` once a sender who may not tap has been told so. */
  async function authoriseTap(ctx: Context): Promise<SessionKey | null> {
    const key = await authoriseContext(ctx);
    if (!key) await ctx.answerCbQuery(t('cb.access_denied'));
    return key;
  }

  /** A tap on a value: apply it to the topic it was tapped in (or General), answer with the value now in force, re-render the screen. */
  async function handleValueTap(ctx: Context, hours: number | null): Promise<void> {
    const key = await authoriseTap(ctx);
    if (!key) return;
    const code = await saveHours(key, hours);
    if (code !== null) {
      await answerCallbackWithFittedText(ctx, withThreadLocale(key, () => t('update.cmd.writeFailed', { path: getSettingsPath(), code })));
      return;
    }
    await answerCallbackWithFittedText(ctx, withThreadLocale(key, () => t('questionWait.appliedToast', { value: getValueText(key) })));
    const messageId = getCallbackMessageId(ctx);
    await typedSteps.end(key, messageId);
    if (messageId !== null) await redrawScreen(key, messageId);
  }

  async function handleOwnTimeTap(ctx: Context): Promise<void> {
    const key = await authoriseTap(ctx);
    if (!key) return;
    await ctx.answerCbQuery();
    const messageId = getCallbackMessageId(ctx);
    const userId = ctx.from?.id;
    if (messageId !== null && userId !== undefined) await openOwnTimeStep(key, userId, messageId);
  }

  /** Cancel, or a button of the retired screen: no value changes, the screen is drawn as it stands — after a restart too. */
  async function handleRedrawTap(ctx: Context): Promise<void> {
    const key = await authoriseTap(ctx);
    if (!key) return;
    await ctx.answerCbQuery();
    const messageId = getCallbackMessageId(ctx);
    await typedSteps.end(key, messageId);
    if (messageId !== null) await redrawScreen(key, messageId);
  }

  function registerQuestionWaitCommands(): void {
    // `/question_wait` — in General the instance value, in a topic that topic's own. Not gated on an adapter or a session.
    command('question_wait', async (_ctx, key) => {
      const screen = buildScreen(key);
      await replyToThread(key, screen.text, screen.extra);
    });
  }

  function registerQuestionWaitCallbacks(): void {
    bot.action(hoursCallbackRe, async (ctx) => handleValueTap(ctx, Number(ctx.match[1])));
    bot.action(sameAsGeneralCallback, async (ctx) => handleValueTap(ctx, null));
    bot.action(ownTimeCallback, handleOwnTimeTap);
    bot.action(cancelCallback, handleRedrawTap);
    bot.action(retiredCallbackRe, handleRedrawTap);
  }

  return { registerQuestionWaitCommands, registerQuestionWaitCallbacks };
}
