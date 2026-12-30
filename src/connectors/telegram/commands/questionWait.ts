/**
 * `/question_wait` — after how long an unanswered question of an agent is withdrawn (`utils/questionWithdrawHours.ts`): a button per
 * usual time, «Never withdraw», and «My own time», typed. In General it sets the value of every topic without one of its own
 * (`settings.json` `questionWithdrawHours`), in a topic that topic's own value or «as in General» (`state.json`). One message,
 * re-rendered in place on every tap, the typed step included. See README.md in this folder.
 */
import { Markup, type Context } from 'telegraf';
import { keyToString, type SessionKey } from '../../../sessionKey';
import { getActiveLang, t } from '../../../i18n';
import { saveInstanceSettingsChange } from '../../../instanceSettings';
import type { ArrivingInputTicket } from '../../../utils/arrivingInputs';
import { decideOwnTimeText, type OwnTimeTextVerdict } from '../../../utils/decideOwnTimeText';
import { neverWithdrawHours, questionWithdrawButtonHours, resolveQuestionWithdrawHours } from '../../../utils/questionWithdrawHours';
import { appendGeneralValueLine, buildSameAsGeneralButton } from '../../../utils/sameAsGeneralButton';
import { formatHours } from '../../../utils/timeLengthText';
import type { BotCore } from './botCore';
import { getCallbackMessageId } from './callbackMessage';
import { answerCallbackWithFittedText } from './callbackToast';

/** How long the typed «own time» is waited for before the screen takes its buttons back. */
export const ownTimeInputTimeoutMs = 10 * 60 * 1000;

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

/** A text of the topic, as the typed step reads it. */
export interface OwnTimeText {
  text: string;
  senderId: number | undefined;
  /** The message it is genuinely a reply to, `null` for none. */
  replyToMessageId: number | null;
  isForwarded: boolean;
}

/** A topic whose next text of `userId` may be the time. */
interface PendingOwnTime {
  userId: number;
  /** The screen message, which holds the prompt meanwhile. */
  promptMessageId: number;
  timer: NodeJS.Timeout;
}

/** What the module needs from the bot: the shared core and what only the composition root knows. */
export interface QuestionWaitPorts extends Pick<BotCore, 'bot' | 'command' | 'getState' | 'replyToThread' | 'editThreadMessage' | 'authoriseContext' | 'withThreadLocale' | 'checkIsGeneral'> {
  /** General's value as `settings.json` holds it; `null` when the file says nothing (the built-in default then applies). */
  readInstanceQuestionWithdrawHours: () => number | null;
  /** The hours after which a topic's unanswered question is withdrawn (`0` = never). */
  readQuestionWithdrawHours: (key: SessionKey) => number;
  /** Where `settings.json` lives (the config directory of the instance's real env file). */
  getSettingsPath: () => string;
  /** End whatever typed step another feature waits in, before this one is armed: a topic waits for one typed text. */
  exitOtherInputSteps: (key: SessionKey) => Promise<void>;
  /** Whether another feature's typed step takes the topic's next text. */
  checkIsOtherInputAwaited: (key: SessionKey) => boolean;
  /** A value was set: it holds for the open questions too. `null`: General's, for every topic without its own. */
  applyWithdrawHoursChange: (key: SessionKey | null) => void;
}

/**
 * @description Build the `/question_wait` screen over its ports: the command, its buttons and the typed «own time». A tap writes the
 * value and re-renders the screen (a repeated-use one, like `/compact_summary`), the ✓ following the value in force.
 */
export function createQuestionWait(ports: QuestionWaitPorts) {
  const {
    bot, command, getState, replyToThread, editThreadMessage, authoriseContext, withThreadLocale, checkIsGeneral,
    readInstanceQuestionWithdrawHours, readQuestionWithdrawHours, getSettingsPath, exitOtherInputSteps, checkIsOtherInputAwaited,
    applyWithdrawHoursChange,
  } = ports;

  const pendingSteps = new Map<string, PendingOwnTime>();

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

  // ── the typed «own time» ──

  /** Drop the topic's step, if it has one, at once. */
  function clearPendingStep(key: SessionKey): PendingOwnTime | undefined {
    const threadKey = keyToString(key);
    const pending = pendingSteps.get(threadKey);
    if (pending) clearTimeout(pending.timer);
    pendingSteps.delete(threadKey);
    return pending;
  }

  /** End the topic's step: nothing more is read as a time, and the screen shows its buttons again. */
  async function endOwnTimeStep(key: SessionKey, redrawnMessageId: number | null = null): Promise<void> {
    const pending = clearPendingStep(key);
    if (pending && pending.promptMessageId !== redrawnMessageId) await redrawScreen(key, pending.promptMessageId);
  }

  /** {@link endOwnTimeStep} for a path that must not wait for the edit: the step is gone on return. */
  function endOwnTimeStepInBackground(key: SessionKey): void {
    endOwnTimeStep(key).catch((error: unknown) => {
      console.warn(`[question-wait] ${keyToString(key)}: the screen was not redrawn: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  function armStep(key: SessionKey, userId: number, promptMessageId: number): void {
    clearPendingStep(key);
    const timer = setTimeout(() => endOwnTimeStepInBackground(key), ownTimeInputTimeoutMs);
    timer.unref();
    pendingSteps.set(keyToString(key), { userId, promptMessageId, timer });
  }

  /** The screen message becomes the prompt; a message that takes no edit is left and the prompt is sent. */
  async function showPrompt(key: SessionKey, userId: number, messageId: number): Promise<void> {
    await exitOtherInputSteps(key);
    // Armed before the prompt is out, so that whatever ends the step meanwhile draws the screen after the prompt, not before it.
    armStep(key, userId, messageId);
    const { text, markup } = withThreadLocale(key, () => ({
      text: t('questionWait.inputPrompt'),
      markup: Markup.inlineKeyboard([[Markup.button.callback(t('questionWait.inputCancelButton'), cancelCallback)]]),
    }));
    if (await editThreadMessage(key, messageId, text, markup)) return;
    const promptMessageId = await replyToThread(key, text, markup);
    const pending = pendingSteps.get(keyToString(key));
    if (promptMessageId !== null && pending?.promptMessageId === messageId) pending.promptMessageId = promptMessageId;
  }

  /**
   * Read a text of the topic against its step: `true` — the text was the step's (a time, or an attempt at one) and goes no further;
   * `false` — it goes its usual way, the step ended or not as {@link decideOwnTimeText} says. `arrival` is claimed for a text that is taken.
   */
  async function takeOwnTimeText(key: SessionKey, message: OwnTimeText, arrival?: ArrivingInputTicket): Promise<boolean> {
    const pending = pendingSteps.get(keyToString(key));
    if (!pending) return false;
    const verdict: OwnTimeTextVerdict = withThreadLocale(key, () => decideOwnTimeText({
      text: message.text,
      locale: getActiveLang(),
      isFromAsker: message.senderId === pending.userId,
      isForwarded: message.isForwarded,
      isOtherStepArmed: checkIsOtherInputAwaited(key),
      replyToMessageId: message.replyToMessageId,
      promptMessageId: pending.promptMessageId,
    }));
    if (verdict.kind === 'stays') return false;
    if (verdict.kind === 'release') {
      endOwnTimeStepInBackground(key);
      return false;
    }
    if (arrival?.claimHandOver() === false) return true;
    if (verdict.kind === 'hint') {
      await replyToThread(key, withThreadLocale(key, () => t(problemTextCodes[verdict.problem])));
      return true;
    }
    clearPendingStep(key);
    const code = await saveHours(key, verdict.hours);
    const reply = withThreadLocale(key, () => (code === null
      ? t('questionWait.ownTimeApplied', { value: getValueName(verdict.hours) })
      : t('update.cmd.writeFailed', { path: getSettingsPath(), code })));
    await redrawScreen(key, pending.promptMessageId);
    await replyToThread(key, reply);
    return true;
  }

  /** Whether any topic waits for a typed time — a restart would drop it. */
  function checkIsOwnTimeAwaited(): boolean {
    return pendingSteps.size > 0;
  }

  // ── saving ──

  /**
   * Write a value: General's goes to the instance (`settings.json`), a topic's is its own (`null`: it follows General again).
   * Resolves the errno code of a settings file that could not be written, else `null`. «As in General» means nothing in General.
   */
  async function saveHours(key: SessionKey, hours: number | null): Promise<string | null> {
    const isGeneral = checkIsGeneral(key);
    if (isGeneral) {
      if (hours === null) return null;
      const code = saveInstanceSettingsChange(getSettingsPath(), { questionWithdrawHours: hours });
      if (code !== null) return code;
    } else {
      await getState().setQuestionWithdrawOverride(key, hours);
    }
    applyWithdrawHoursChange(isGeneral ? null : key);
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
    await endOwnTimeStep(key, messageId);
    if (messageId !== null) await redrawScreen(key, messageId);
  }

  async function handleOwnTimeTap(ctx: Context): Promise<void> {
    const key = await authoriseTap(ctx);
    if (!key) return;
    await ctx.answerCbQuery();
    const messageId = getCallbackMessageId(ctx);
    const userId = ctx.from?.id;
    if (messageId !== null && userId !== undefined) await showPrompt(key, userId, messageId);
  }

  /** Cancel, or a button of the retired screen: no value changes, the screen is drawn as it stands — after a restart too. */
  async function handleRedrawTap(ctx: Context): Promise<void> {
    const key = await authoriseTap(ctx);
    if (!key) return;
    await ctx.answerCbQuery();
    const messageId = getCallbackMessageId(ctx);
    await endOwnTimeStep(key, messageId);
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

  return { registerQuestionWaitCommands, registerQuestionWaitCallbacks, takeOwnTimeText, endOwnTimeStep, endOwnTimeStepInBackground, checkIsOwnTimeAwaited };
}
