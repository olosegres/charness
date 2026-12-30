/**
 * @description A length of time as a screen names it, in the reader's language: «30 min», «30 мин». The words and the plural come from
 * the language data of Node, so no locale file repeats them.
 */
export function formatMinutes(minutes: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(minutes);
}

const hoursPerDay = 24;

/**
 * @description A length in hours as a screen names it: hours up to a day («24 hr», «24 ч»), then days and hours («3 days», «1 day 12 hr»,
 * «1 день 12 ч»).
 */
export function formatHours(hours: number, locale: string): string {
  const formatHourCount = (count: number): string => new Intl.NumberFormat(locale, { style: 'unit', unit: 'hour', unitDisplay: 'short' }).format(count);
  if (hours <= hoursPerDay) return formatHourCount(hours);
  const restHours = hours % hoursPerDay;
  const days = new Intl.NumberFormat(locale, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format((hours - restHours) / hoursPerDay);
  return restHours === 0 ? days : `${days} ${formatHourCount(restHours)}`;
}
