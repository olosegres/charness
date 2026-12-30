/**
 * @description A length of time as a screen names it, in the reader's language: «30 min», «30 мин». The words and the plural come from
 * the language data of Node, so no locale file repeats them.
 */
export function formatMinutes(minutes: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(minutes);
}
