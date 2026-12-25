/**
 * The button that hands a setting of a topic back to General. A phone cuts a long button, and the value is at its end: a value that
 * does not fit is left out of the button and stands in the message above it.
 */
import { t, type Translate } from '../i18n';

/** What a full-width button shows on a phone before it is cut, in letters of a Latin text (a CJK letter and an emoji take two). */
const phoneButtonWidth = 40;
const currentMark = ' ✓';
const wideCharacterRe = /[\p{Extended_Pictographic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFF60]/u;

export interface SameAsGeneralInput {
  /** General's value, whole. */
  value: string;
  /** The program the button is for, on a screen with one per program. */
  program?: string;
  /** The topic follows General already, and the screen marks that. */
  isCurrent?: boolean;
  /** Where a screen builder takes its texts from; `t` when absent. */
  translate?: Translate;
}

export interface SameAsGeneralButton {
  label: string;
  /** The line for the message above when the value is not on the button, else `null`. */
  valueLine: string | null;
}

function measureWidth(text: string): number {
  return [...text].reduce((width, character) => width + (wideCharacterRe.test(character) ? 2 : 1), 0);
}

/** @description «As in General (sonnet)»; for a longer value «↩ As in General», with «In General: …» for the message. */
export function buildSameAsGeneralButton({ value, program, isCurrent = false, translate = t }: SameAsGeneralInput): SameAsGeneralButton {
  const mark = isCurrent ? currentMark : '';
  const fullValue = program === undefined ? value : `${program} · ${value}`;
  const fullLabel = translate('topicSetting.sameAsGeneralButton', { value: fullValue });
  // The room of the mark is kept free also without it: the same value reads the same before and after a tap.
  if (measureWidth(fullLabel + currentMark) <= phoneButtonWidth) return { label: `${fullLabel}${mark}`, valueLine: null };
  const shortLabel = translate('topicSetting.sameAsGeneralShortButton');
  return {
    label: `${program === undefined ? shortLabel : `${shortLabel} · ${program}`}${mark}`,
    valueLine: translate('topicSetting.generalValueLine', { value: fullValue }),
  };
}

/** `text` with the button's value line under it, when there is one. */
export function appendGeneralValueLine(text: string, button: SameAsGeneralButton): string {
  return button.valueLine === null ? text : `${text}\n${button.valueLine}`;
}
