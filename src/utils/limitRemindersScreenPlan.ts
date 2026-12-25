/**
 * @description The screens of `/limits_reminders` (how often an agent that launches workers is told where the accounts' limits stand,
 * `limitNotes/`) as pure data: the picker of General and of a topic, the line that replaces it after a tap, the 🔔 setting button and
 * sub-menu of `/limits_autoswitch` (D25), and the codec of their buttons. The words come from the caller's locale (`t`); what the setting holds
 * and which value is in force come from the caller too, so every rule is unit-tested. The command is
 * `connectors/telegram/commands/limitReminders.ts`.
 *
 * The picker is ONE-SHOT: a tap edits it into the confirmation and drops the buttons. The choice is the button's own data, so a keyboard
 * that has gone stale still means exactly what it says.
 */

import { t } from '../i18n';
import {
  limitReminderChoices,
  limitReminderIntervalOptions,
  limitReminderOffMinutes,
  resolveLimitRemindersMinutes,
  type LimitReminderChoice,
  type LimitReminderMinutes,
} from '../limitNotes/reminderChoices';
import { appendGeneralValueLine, buildSameAsGeneralButton } from './sameAsGeneralButton';

/** What a button picks: an interval, Off, or (a topic only) «as in General». */
export type LimitRemindersPick = LimitReminderChoice | 'general';

/** A button's caption and the data it carries. */
export interface LimitRemindersButton {
  label: string;
  data: string;
}

/** The picker of one scope: the message and its buttons, row by row. */
export interface LimitRemindersScreen {
  text: string;
  rows: LimitRemindersButton[][];
}

const callbackPrefix = 'lrm_';
/** The prefix of the same choices on `/limits_autoswitch`'s 🔔 sub-menu (`fbk_rem_<pick>`): there a choice applies and returns to that screen. */
const menuCallbackPrefix = 'fbk_rem_';
/** The data of «as in General»: a topic's own choice is dropped. */
const generalToken = 'g';
const minutesPerHour = 60;
const currentMark = ' ✓';

const pickTokens = `(${[generalToken, ...limitReminderChoices.map((choice) => choice.toString())].join('|')})`;

/** Matches every button of the picker (`lrm_g`, `lrm_0` for Off, `lrm_60`, `lrm_120`, `lrm_240`). */
export const limitRemindersCallbackRe = new RegExp(`^${callbackPrefix}${pickTokens}$`);
/** Matches every choice of `/limits_autoswitch`'s 🔔 sub-menu (`fbk_rem_g`, `fbk_rem_0`, `fbk_rem_60`, …). */
export const limitRemindersMenuCallbackRe = new RegExp(`^${menuCallbackPrefix}${pickTokens}$`);
/** `/limits_autoswitch`'s 🔔 setting button: it opens the sub-menu in the screen's message. */
export const limitRemindersMenuOpenCallback = `${menuCallbackPrefix}open`;

/** @description The data of the button that picks `pick` — on the picker, or (`isMenu`) on `/limits_autoswitch`'s 🔔 sub-menu. */
export function buildLimitRemindersCallbackData(pick: LimitRemindersPick, isMenu = false): string {
  return `${isMenu ? menuCallbackPrefix : callbackPrefix}${pick === 'general' ? generalToken : pick}`;
}

/** @description What `data` picks (the picker's, or `isMenu` the sub-menu's); `null` for anything that is no such button. */
export function parseLimitRemindersCallbackData(data: string, isMenu = false): LimitRemindersPick | null {
  const match = (isMenu ? limitRemindersMenuCallbackRe : limitRemindersCallbackRe).exec(data);
  if (match === null) return null;
  if (match[1] === generalToken) return 'general';
  return limitReminderChoices.find((choice) => choice.toString() === match[1]) ?? null;
}

/**
 * @description The interval in words: `every 2 h`, `every 1 h`, or `off`. One hour — the default, so the value people see most — has a
 * phrase of its own: «every {hours} h» with 1 is not grammatical in every language («каждые 1 ч», «toutes les 1 h»).
 */
export function formatLimitRemindersValue(minutes: LimitReminderMinutes | null): string {
  if (minutes === null) return t('limitReminders.valueOff');
  const hours = minutes / minutesPerHour;
  return hours === 1 ? t('limitReminders.valueEveryHour') : t('limitReminders.valueEvery', { hours: hours.toString() });
}

function buildChoiceButton(choice: LimitReminderChoice, isCurrent: boolean): LimitRemindersButton {
  const label = choice === limitReminderOffMinutes ? t('limitReminders.offButton') : t('limitReminders.hoursButton', { hours: (choice / minutesPerHour).toString() });
  return { label: `${label}${isCurrent ? currentMark : ''}`, data: buildLimitRemindersCallbackData(choice) };
}

/** The picker's buttons in the order it shows them: the intervals, then Off. */
const pickerChoices: readonly LimitReminderChoice[] = [...limitReminderIntervalOptions, limitReminderOffMinutes];

/** The intervals and Off as one row of buttons, the one that is `current` marked ✓. */
function buildChoiceRow(current: LimitReminderChoice | undefined): LimitRemindersButton[] {
  return pickerChoices.map((choice) => buildChoiceButton(choice, choice === current));
}

/** What the picker of one scope needs to know: where it is opened and what is stored. */
export interface LimitRemindersScreenInput {
  isGeneral: boolean;
  /** General's value as `settings.json` holds it; `null` = the file says nothing (the built-in default applies). */
  generalChoice: LimitReminderChoice | null;
  /** A topic's own choice; `undefined` = it follows General. Ignored in General. */
  ownChoice: LimitReminderChoice | undefined;
}

/** The interval General puts every topic without a choice of its own under: its value, else the default. */
function getGeneralMinutes(generalChoice: LimitReminderChoice | null): LimitReminderMinutes | null {
  return resolveLimitRemindersMinutes(generalChoice, undefined);
}

/**
 * @description The interval in force for a scope, in words — what the `/limits` row and the picker's «Now» line show: a topic's own
 * choice, else General's, else the default.
 */
export function getLimitRemindersEffectiveMinutes(input: Pick<LimitRemindersScreenInput, 'generalChoice' | 'ownChoice'>): LimitReminderMinutes | null {
  return resolveLimitRemindersMinutes(input.generalChoice, input.ownChoice);
}

/**
 * @description The picker: the title (General's, or the topic's), what the notes are, the value in force — a topic that follows General
 * says so with General's value, General says «(default)» while nothing was chosen — and the buttons with ✓ on the value in force. A
 * topic gets «As General» above the intervals (✓ while it has no choice of its own); General has none.
 */
export function buildLimitRemindersScreen(input: LimitRemindersScreenInput): LimitRemindersScreen {
  const generalMinutes = getGeneralMinutes(input.generalChoice);
  const own = input.isGeneral ? undefined : input.ownChoice;
  const now = input.isGeneral
    ? input.generalChoice === null
      ? t('limitReminders.valueDefaultMark', { value: formatLimitRemindersValue(generalMinutes) })
      : formatLimitRemindersValue(generalMinutes)
    : own === undefined
      ? t('limitReminders.valueAsGeneral', { value: formatLimitRemindersValue(generalMinutes) })
      : formatLimitRemindersValue(getLimitRemindersEffectiveMinutes({ generalChoice: input.generalChoice, ownChoice: own }));
  const text = [
    t(input.isGeneral ? 'limitReminders.titleGeneral' : 'limitReminders.titleTopic'),
    t('limitReminders.explanationText'),
    t('limitReminders.nowLine', { value: now }),
  ].join('\n\n');
  if (input.isGeneral) {
    // General's mark follows the value in force: with nothing chosen the default's own button carries it.
    const current = input.generalChoice ?? generalMinutes ?? limitReminderOffMinutes;
    return { text, rows: [buildChoiceRow(current)] };
  }
  return {
    text,
    rows: [
      [{ label: `${t('limitReminders.asGeneralButton')}${own === undefined ? currentMark : ''}`, data: buildLimitRemindersCallbackData('general') }],
      buildChoiceRow(own),
    ],
  };
}

/**
 * @description The line a tap turns the picker into: the value now in force and its scope — all topics without a choice of their own
 * (General), this topic, or this topic following General again (with General's value).
 */
export function buildLimitRemindersConfirmation(input: LimitRemindersScreenInput & { pick: LimitRemindersPick }): string {
  const value = formatLimitRemindersValue(getLimitRemindersEffectiveMinutes({ generalChoice: input.generalChoice, ownChoice: input.ownChoice }));
  if (input.isGeneral) return t('limitReminders.setGeneralConfirmation', { value });
  return t(input.pick === 'general' ? 'limitReminders.followGeneralConfirmation' : 'limitReminders.setTopicConfirmation', { value });
}

/**
 * @description `/limits_autoswitch`'s 🔔 sub-menu (D25), in the screen's own message: the title, one line on what the reminders are, then
 * one full-width button per interval and Off — ✓ on the choice in force (a topic: its own; General: its value, the default while it
 * chose none) — a topic's «As in General (<value>)» (✓ while it has no choice of its own), and ⬅️ back to the screen (`backData`).
 */
export function buildLimitRemindersMenu(input: LimitRemindersScreenInput, backData: string): LimitRemindersScreen {
  const generalMinutes = getGeneralMinutes(input.generalChoice);
  const current = input.isGeneral ? (input.generalChoice ?? generalMinutes ?? limitReminderOffMinutes) : input.ownChoice;
  const choiceLabel = (choice: LimitReminderChoice): string => (choice === limitReminderOffMinutes ? t('limitReminders.offButton') : formatLimitRemindersValue(choice));
  const rows: LimitRemindersButton[][] = pickerChoices.map((choice) => [{
    label: `${choiceLabel(choice)}${choice === current ? currentMark : ''}`,
    data: buildLimitRemindersCallbackData(choice, true),
  }]);
  const backRow: LimitRemindersButton[] = [{ label: t('fallback.backButton'), data: backData }];
  const text = [t(input.isGeneral ? 'limitReminders.titleGeneral' : 'limitReminders.titleTopic'), t('limits.remindersMenuText')].join('\n');
  if (input.isGeneral) return { text, rows: [...rows, backRow] };
  const sameButton = buildSameAsGeneralButton({ value: formatLimitRemindersValue(generalMinutes), isCurrent: input.ownChoice === undefined });
  const sameRow: LimitRemindersButton[] = [{ label: sameButton.label, data: buildLimitRemindersCallbackData('general', true) }];
  return { text: appendGeneralValueLine(text, sameButton), rows: [...rows, sameRow, backRow] };
}

/** @description The label of `/limits_autoswitch`'s 🔔 setting button: `🔔 Reminders: every 1 h` (the value in force). */
export function buildLimitRemindersRowLabel(input: Pick<LimitRemindersScreenInput, 'generalChoice' | 'ownChoice'>): string {
  return t('limits.remindersRowLabel', { value: formatLimitRemindersValue(getLimitRemindersEffectiveMinutes(input)) });
}
