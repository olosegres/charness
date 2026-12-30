import { maxQuestionWithdrawHours, minQuestionWithdrawHours } from './questionWithdrawHours';

/** @name TypedWithdrawTime @description What a typed text says as a time: whole hours within the limits, a time outside them, or no time at all. */
export type TypedWithdrawTime = { kind: 'time'; hours: number } | { kind: 'tooShort' } | { kind: 'tooLong' } | { kind: 'unreadable' };

const hoursPerDay = 24;

/** Longer than any time somebody types: such a text is not looked into. */
const maxTimeTextLength = 64;

/** The words of an hour and of a day, of all 12 languages: every one is read whatever the language of the topic is. */
const hourWords = [
  'h', 'hr', 'hrs', 'hour', 'hours', 'std', 'stunde', 'stunden', 'heure', 'heures', 'hora', 'horas', 'ч', 'час', 'часа', 'часов',
  'година', 'години', 'годину', 'годин', '小时', '小時', '个小时', '個小時', '时', '時', '時間', 'घं', 'घंटा', 'घंटे', 'घंटों', 'soat', 'соат', 'სთ', 'საათი',
];
const dayWords = [
  'd', 'day', 'days', 'tag', 'tage', 'tagen', 'j', 'jour', 'jours', 'día', 'días', 'dia', 'dias', 'д', 'дн', 'день', 'дня', 'дней', 'дні', 'днів', 'сут', 'сутки', 'суток',
  'доба', 'доби', 'добу', 'діб', '天', '日', '日間', 'दिन', 'दिनों', 'kun', 'кун', 'დღე',
];
/** Short forms of «hour» that another language reads as something else: «год» is a year in Russian. */
const hourWordsOfLocale: Readonly<Record<string, readonly string[]>> = { uk: ['год', 'г'] };

/** A number, the word after it, and what may follow a word: the dot of an abbreviation (`॰` in Hindi), a comma, spaces. */
const timeTextRe = /^(?:\d+(?:[.,]\d+)?\s*[^\d\s.,॰]+[.॰]?[\s,]*)+$/;
const timePartRe = /(\d+(?:[.,]\d+)?)\s*([^\d\s.,॰]+)/g;
const bareNumberRe = /^\d+(?:[.,]\d+)?$/;
const devanagariDigitRe = /[०-९]/g;
const devanagariZero = '०'.charCodeAt(0);

/** @description Whether `word` (in lower case) names an hour or a day, in a topic of `locale`. */
export function checkIsTimeUnitWord(word: string, locale: string): boolean {
  return hourWords.includes(word) || dayWords.includes(word) || (hourWordsOfLocale[locale]?.includes(word) ?? false);
}

function readNumber(digits: string): number {
  return Number(digits.replace(',', '.'));
}

function readHours(hours: number): TypedWithdrawTime {
  if (hours > maxQuestionWithdrawHours) return { kind: 'tooLong' };
  if (hours < minQuestionWithdrawHours || !Number.isInteger(hours)) return { kind: 'tooShort' };
  return { kind: 'time', hours };
}

/**
 * @description Read a typed «own time» of `/question_wait`: `6h`, `2d`, `1d 12h` (days and hours, each at most once), a bare number
 * being hours. `locale` is the topic's language, for the words only it reads as hours.
 */
export function parseWithdrawTime(text: string, locale: string): TypedWithdrawTime {
  const normalized = text
    .normalize('NFKC')
    .replace(devanagariDigitRe, (digit) => (digit.charCodeAt(0) - devanagariZero).toString())
    .trim()
    .toLowerCase();
  if (normalized.length > maxTimeTextLength) return { kind: 'unreadable' };
  if (bareNumberRe.test(normalized)) return readHours(readNumber(normalized));
  if (!timeTextRe.test(normalized)) return { kind: 'unreadable' };
  const localHourWords = hourWordsOfLocale[locale] ?? [];
  let hours = 0;
  const namedUnits = new Set<number>();
  for (const [, digits, word] of normalized.matchAll(timePartRe)) {
    const unitHours = dayWords.includes(word) ? hoursPerDay : hourWords.includes(word) || localHourWords.includes(word) ? 1 : null;
    if (unitHours === null || namedUnits.has(unitHours)) return { kind: 'unreadable' };
    namedUnits.add(unitHours);
    hours += readNumber(digits) * unitHours;
  }
  return readHours(hours);
}
