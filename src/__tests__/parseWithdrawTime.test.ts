/**
 * @description The reading of a typed «own time» of `/question_wait`: whole hours from 1 hour to 30 days, `6h`, `2d`, `1d 12h` with the
 * unit words of all 12 languages, a bare number being hours. Whatever the screen itself prints as a time is read back.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseWithdrawTime } from '../utils/parseWithdrawTime';
import { formatHours } from '../utils/timeLengthText';
import { maxQuestionWithdrawHours } from '../utils/questionWithdrawHours';
import { localeCodes as locales, runWithLocale, t } from '../i18n';

const readAsHours = (text: string, locale = 'en'): number | string => {
  const result = parseWithdrawTime(text, locale);
  return result.kind === 'time' ? result.hours : result.kind;
};

describe('a time the operator types', () => {
  it('reads hours, days and both, with Latin h / d in every language, and a bare number as hours', () => {
    for (const locale of locales) {
      assert.equal(readAsHours('6h', locale), 6, locale);
      assert.equal(readAsHours('2d', locale), 48, locale);
      assert.equal(readAsHours('1d 12h', locale), 36, locale);
      assert.equal(readAsHours('36', locale), 36, locale);
    }
  });

  it('takes spaces, capitals, a comma between the parts, the dot of an abbreviation and full-width or Devanagari digits', () => {
    for (const [text, hours] of [
      ['6 H', 6], ['  1D12H  ', 36], ['1d, 12h', 36], ['12h 1d', 36], ['12 hr', 12], ['3 hours', 3], ['1 day', 24], ['30 days', 720],
      ['６ｈ', 6], ['१२', 12], ['1.5d', 36], ['6h.', 6],
    ] as const) assert.equal(readAsHours(text), hours, text);
  });

  it('knows the unit words of each language', () => {
    for (const [locale, text, hours] of [
      ['de', '1 Tag 12 Std.', 36], ['de', '2 Tage', 48], ['de', '5 Stunden', 5], ['de', '1 Stunde', 1],
      ['fr', '1 jour 12 heures', 36], ['fr', '2 j', 48], ['fr', '1 heure', 1],
      ['es', '1 día 12 horas', 36], ['es', '2 dias', 48], ['pt', '3 dias 1 hora', 73],
      ['ru', '1д 12ч', 36], ['ru', '6 часов', 6], ['ru', '1 час', 1], ['ru', '2 часа', 2], ['ru', '2 дня', 48], ['ru', '5 дней', 120], ['ru', '1 день 12 ч', 36], ['ru', '3 дн.', 72], ['ru', '2 суток', 48], ['ru', '1 сутки', 24],
      ['uk', '6 год', 6], ['uk', '1 година', 1], ['uk', '3 години', 3], ['uk', '5 годин', 5], ['uk', '2 дні', 48], ['uk', '5 днів', 120], ['uk', '1 доба', 24], ['uk', '2 г 1 д', 26],
      ['zh', '1天12小时', 36], ['zh', '6个小时', 6], ['zh', '3 天', 72],
      ['ja', '1日12時間', 36], ['ja', '2日間', 48],
      ['hi', '6 घंटे', 6], ['hi', '1 दिन 12 घं॰', 36], ['hi', '1 घंटा', 1],
      ['uz', '1 kun 12 soat', 36], ['uz', '2 кун 3 соат', 51],
      ['ka', '1 დღე 12 სთ', 36], ['ka', '6 საათი', 6],
    ] as const) assert.equal(readAsHours(text, locale), hours, `${locale}: ${text}`);
  });

  it('«год» and «г» are an hour in Ukrainian only: in Russian they are a year', () => {
    for (const text of ['1 год', '2 г']) {
      assert.equal(readAsHours(text, 'ru'), 'unreadable', text);
      assert.equal(readAsHours(text, 'en'), 'unreadable', text);
    }
    assert.equal(readAsHours('1 год', 'uk'), 1);
  });

  it('refuses what is under one hour or not whole hours', () => {
    for (const text of ['0', '0h', '0d', '0.5', '0,5h', '1.5h', '1,5', '0.1d']) assert.equal(readAsHours(text), 'tooShort', text);
  });

  it('refuses what is over 30 days', () => {
    for (const text of ['721', '721h', '31d', '30d 1h', '1000000000000000000000000', '30.5d']) assert.equal(readAsHours(text), 'tooLong', text);
    assert.equal(readAsHours('720'), maxQuestionWithdrawHours);
    assert.equal(readAsHours('1'), 1);
  });

  it('reads no time out of anything else', () => {
    for (const text of ['', ' ', 'h', 'd', 'tomorrow', 'через 6 часов', '6h please', '6 7', '1d 2d', '1h 2h', '-6', '+6', '6-12h', '6?', '24/7', '6w', '30m', '12:00', '1.2.3', 'h6', `${'1 '.repeat(200)}`]) {
      assert.equal(readAsHours(text), 'unreadable', JSON.stringify(text.slice(0, 40)));
    }
  });

  it('reads every example the prompt and the hint of each language show', () => {
    for (const locale of locales) {
      const [prompt, unclear] = runWithLocale(locale, () => [t('questionWait.inputPrompt'), t('questionWait.inputUnclear')]);
      const promptExamples = prompt.split('\n').find((line) => line.includes('·'))?.split(/[:：]/)[1]?.split('·') ?? [];
      assert.equal(promptExamples.length, 3, `${locale}: ${prompt}`);
      assert.deepEqual(promptExamples.map((example) => readAsHours(example, locale)), [6, 48, 36], `${locale}: ${promptExamples.join(' | ')}`);
      for (const example of promptExamples) assert.ok(unclear.includes(example.trim()), `${locale}: the hint shows «${example.trim()}»: ${unclear}`);
    }
  });

  it('reads back every time the screen prints, in every language', () => {
    for (const locale of locales) {
      for (let hours = 1; hours <= maxQuestionWithdrawHours; hours += 1) {
        const printed = formatHours(hours, locale);
        assert.equal(readAsHours(printed, locale), hours, `${locale}: ${printed}`);
      }
    }
  });
});

describe('a length in hours as the screen prints it', () => {
  it('hours up to a day, then days and hours', () => {
    assert.equal(formatHours(1, 'en'), '1 hr');
    assert.equal(formatHours(24, 'en'), '24 hr');
    assert.equal(formatHours(36, 'en'), '1 day 12 hr');
    assert.equal(formatHours(72, 'en'), '3 days');
    assert.equal(formatHours(24, 'ru'), '24 ч');
    assert.equal(formatHours(36, 'ru'), '1 день 12 ч');
    assert.equal(formatHours(72, 'ru'), '3 дня');
  });
});
