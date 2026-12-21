/**
 * @description The two account-load rows of `/limits_autoswitch` in General (plan `2026-12-14-account-load-and-context-caps` S3,
 * `settings.json` `accountLoad`): «👥 Per account at once» and «🧩 Workers per conversation». Pure: the choices, the buttons a row shows
 * for the value in force (a hand-edited value without a button of its own gets one, checked), and the callback codec (`fbk_cap_<n>`,
 * `fbk_wpc_<n>`). The screen is for repeated use: a tap applies and the screen re-renders in place.
 */

import { accountLoadCapUpperBound } from '../instanceSettings';

/** The two caps a row sets. */
export type AccountLoadCapKind = 'perAccount' | 'workers';

/** The buttons of «Per account at once» (`0` = Off). */
export const accountLoadPerAccountChoices: readonly number[] = [0, 2, 3, 4, 5, 8];

/** The buttons of «Workers per conversation» (`0` = Off). */
export const accountLoadWorkersChoices: readonly number[] = [0, 2, 3, 5];

const callbackPrefixes: Readonly<Record<AccountLoadCapKind, string>> = { perAccount: 'fbk_cap_', workers: 'fbk_wpc_' };

/** Matches every button of both rows. */
export const accountLoadCallbackRe = /^fbk_(cap|wpc)_(\d{1,2})$/;

/** @description The callback data of one button (`fbk_cap_3`, `fbk_wpc_0`). */
export function buildAccountLoadCallbackData(kind: AccountLoadCapKind, value: number): string {
  return `${callbackPrefixes[kind]}${value}`;
}

/** @description The row and value a button names; `null` for anything else (out of range included). */
export function parseAccountLoadCallbackData(data: string): { kind: AccountLoadCapKind; value: number } | null {
  const match = accountLoadCallbackRe.exec(data);
  if (match === null) return null;
  const value = Number(match[2]);
  if (!Number.isInteger(value) || value < 0 || value > accountLoadCapUpperBound) return null;
  return { kind: match[1] === 'cap' ? 'perAccount' : 'workers', value };
}

/** @description The choices of a row. */
export function getAccountLoadChoices(kind: AccountLoadCapKind): readonly number[] {
  return kind === 'perAccount' ? accountLoadPerAccountChoices : accountLoadWorkersChoices;
}

/**
 * @description The buttons of a row, in value order, ✓ on the value in force: the row's choices, plus `current` as a button of its own
 * when the file holds a value no button names (a hand edit, e.g. 6).
 */
export function listAccountLoadButtons(kind: AccountLoadCapKind, current: number): Array<{ value: number; isChecked: boolean }> {
  const choices = getAccountLoadChoices(kind);
  const values = choices.includes(current) ? [...choices] : [...choices, current].sort((a, b) => a - b);
  return values.map((value) => ({ value, isChecked: value === current }));
}
