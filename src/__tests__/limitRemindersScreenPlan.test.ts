/**
 * The screens of `/limits_reminders` as pure data (`utils/limitRemindersScreenPlan.ts`): the codec of the picker's buttons, the picker of
 * General and of a topic, the confirmation a tap turns it into, the label of the `/limits` row — and the same screens in EVERY locale
 * (the strings exist, no placeholder is left, the buttons' data never depends on the language).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { localeCodes, runWithLocale, t } from '../i18n';
import { enDict } from '../i18n/en';
import { limitReminderChoices } from '../limitNotes/reminderChoices';
import {
  buildLimitRemindersCallbackData,
  buildLimitRemindersMenu,
  buildLimitRemindersConfirmation,
  buildLimitRemindersRowLabel,
  buildLimitRemindersScreen,
  formatLimitRemindersValue,
  limitRemindersCallbackRe,
  parseLimitRemindersCallbackData,
  type LimitRemindersPick,
} from '../utils/limitRemindersScreenPlan';

const labelsOf = (screen: ReturnType<typeof buildLimitRemindersScreen>): string[][] => screen.rows.map((row) => row.map((button) => button.label));
const dataOf = (screen: ReturnType<typeof buildLimitRemindersScreen>): string[][] => screen.rows.map((row) => row.map((button) => button.data));

describe('the callback codec', () => {
  it('every pick has its own data: lrm_<minutes>, Off as lrm_0, «as General» as lrm_g — and it is parsed back to the same pick', () => {
    const picks: LimitRemindersPick[] = [60, 120, 240, 0, 'general'];
    assert.deepEqual(picks.map((pick) => buildLimitRemindersCallbackData(pick)), ['lrm_60', 'lrm_120', 'lrm_240', 'lrm_0', 'lrm_g']);
    for (const pick of picks) assert.equal(parseLimitRemindersCallbackData(buildLimitRemindersCallbackData(pick)), pick);
  });

  it('/limits_autoswitch\'s 🔔 sub-menu has its own prefix (fbk_rem_<pick>); neither codec reads the other\'s data', () => {
    const picks: LimitRemindersPick[] = [60, 120, 240, 0, 'general'];
    assert.deepEqual(picks.map((pick) => buildLimitRemindersCallbackData(pick, true)), ['fbk_rem_60', 'fbk_rem_120', 'fbk_rem_240', 'fbk_rem_0', 'fbk_rem_g']);
    for (const pick of picks) {
      assert.equal(parseLimitRemindersCallbackData(buildLimitRemindersCallbackData(pick, true), true), pick);
      assert.equal(parseLimitRemindersCallbackData(buildLimitRemindersCallbackData(pick, true)), null);
      assert.equal(parseLimitRemindersCallbackData(buildLimitRemindersCallbackData(pick), true), null);
    }
    assert.equal(parseLimitRemindersCallbackData('fbk_rem_open', true), null, 'the open button is no pick');
  });

  it('the pattern matches exactly the buttons the picker offers and nothing a hand-made callback could carry', () => {
    for (const data of ['lrm_g', ...limitReminderChoices.map((choice) => `lrm_${choice}`)]) assert.match(data, limitRemindersCallbackRe);
    for (const data of ['lrm_', 'lrm_90', 'lrm_600', 'lrm_-60', 'lrm_g0', 'lrm_60 ', ' lrm_60', 'lrm_gg', 'lrm_1e2', 'qw_60', 'lim_rem']) {
      assert.doesNotMatch(data, limitRemindersCallbackRe, data);
      assert.equal(parseLimitRemindersCallbackData(data), null, data);
    }
  });

  it('a button\'s data fits Telegram\'s 64 bytes by far', () => {
    for (const choice of limitReminderChoices) assert.ok(Buffer.byteLength(buildLimitRemindersCallbackData(choice)) <= 64);
  });
});

describe('the picker', () => {
  it('General, nothing chosen: «every 1 h (default)» and ✓ on 1 h', () => {
    const screen = buildLimitRemindersScreen({ isGeneral: true, generalChoice: null, ownChoice: undefined });
    assert.equal(screen.text, ['🔔 Limit reminders to agents', enDict['limitReminders.explanationText'], 'Now: every 1 h (default)'].join('\n\n'));
    assert.deepEqual(labelsOf(screen), [['1 h ✓', '2 h', '4 h', 'Off']]);
    assert.deepEqual(dataOf(screen), [['lrm_60', 'lrm_120', 'lrm_240', 'lrm_0']]);
  });

  it('General, a chosen interval or Off: no «(default)», the mark follows the value; a topic\'s own choice is ignored there', () => {
    assert.ok(buildLimitRemindersScreen({ isGeneral: true, generalChoice: 60, ownChoice: undefined }).text.endsWith('Now: every 1 h'), 'chosen 1 h is no default');
    const four = buildLimitRemindersScreen({ isGeneral: true, generalChoice: 240, ownChoice: 120 });
    assert.deepEqual(labelsOf(four), [['1 h', '2 h', '4 h ✓', 'Off']]);
    const off = buildLimitRemindersScreen({ isGeneral: true, generalChoice: 0, ownChoice: undefined });
    assert.ok(off.text.endsWith('Now: off'));
    assert.deepEqual(labelsOf(off), [['1 h', '2 h', '4 h', 'Off ✓']]);
  });

  it('a topic that follows General: «as General (…)» with General\'s value (the default included), ✓ on «As General» only', () => {
    const screen = buildLimitRemindersScreen({ isGeneral: false, generalChoice: null, ownChoice: undefined });
    assert.equal(screen.text, ['🔔 Limit reminders to agents — this topic', enDict['limitReminders.explanationText'], 'Now: as General (every 1 h)'].join('\n\n'));
    assert.deepEqual(labelsOf(screen), [['As General ✓'], ['1 h', '2 h', '4 h', 'Off']]);
    assert.deepEqual(dataOf(screen), [['lrm_g'], ['lrm_60', 'lrm_120', 'lrm_240', 'lrm_0']]);
    assert.ok(buildLimitRemindersScreen({ isGeneral: false, generalChoice: 0, ownChoice: undefined }).text.endsWith('Now: as General (off)'));
  });

  it('a topic with its own choice: that value, ✓ on it, none on «As General»', () => {
    const screen = buildLimitRemindersScreen({ isGeneral: false, generalChoice: 240, ownChoice: 0 });
    assert.ok(screen.text.endsWith('Now: off'));
    assert.deepEqual(labelsOf(screen), [['As General'], ['1 h', '2 h', '4 h', 'Off ✓']]);
  });
});

describe('the confirmation and the row', () => {
  it('General: «(all topics without their own choice)»; a topic: «(this topic)»; a topic back on General: «as General — …»', () => {
    assert.equal(buildLimitRemindersConfirmation({ isGeneral: true, generalChoice: 120, ownChoice: undefined, pick: 120 }), '🔔 Limit reminders: every 2 h (all topics without their own choice).');
    assert.equal(buildLimitRemindersConfirmation({ isGeneral: true, generalChoice: 0, ownChoice: undefined, pick: 0 }), '🔔 Limit reminders: off (all topics without their own choice).');
    assert.equal(buildLimitRemindersConfirmation({ isGeneral: false, generalChoice: null, ownChoice: 120, pick: 120 }), '🔔 Limit reminders: every 2 h (this topic).');
    assert.equal(buildLimitRemindersConfirmation({ isGeneral: false, generalChoice: 240, ownChoice: undefined, pick: 'general' }), '🔔 Limit reminders: as General — every 4 h (this topic).');
    assert.equal(buildLimitRemindersConfirmation({ isGeneral: false, generalChoice: null, ownChoice: undefined, pick: 'general' }), '🔔 Limit reminders: as General — every 1 h (this topic).', 'General says nothing: the default');
  });

  it('the /limits row is the value in force, the way the notes resolve it: own beats General, General beats the default, Off reads «off»', () => {
    assert.equal(buildLimitRemindersRowLabel({ generalChoice: null, ownChoice: undefined }), '🔔 Reminders: every 1 h');
    assert.equal(buildLimitRemindersRowLabel({ generalChoice: 240, ownChoice: undefined }), '🔔 Reminders: every 4 h');
    assert.equal(buildLimitRemindersRowLabel({ generalChoice: 240, ownChoice: 0 }), '🔔 Reminders: off');
    assert.equal(buildLimitRemindersRowLabel({ generalChoice: 0, ownChoice: 120 }), '🔔 Reminders: every 2 h');
    assert.equal(formatLimitRemindersValue(null), 'off');
    assert.equal(formatLimitRemindersValue(60), 'every 1 h');
  });
});

describe('in every locale', () => {
  const keys = Object.keys(enDict).filter((key) => key.startsWith('limitReminders.') || key === 'limits.remindersRowLabel');

  it('the strings exist (16 of them), and a language that is not English says them in its own words', () => {
    assert.equal(keys.length, 16);
    for (const locale of localeCodes) {
      for (const key of keys) {
        const text = runWithLocale(locale, () => t(key as keyof typeof enDict));
        assert.ok(text.trim().length > 0, `${locale} ${key}`);
        if (locale !== 'en' && key === 'limitReminders.explanationText') assert.notEqual(text, enDict['limitReminders.explanationText'], `${locale}: the explanation is translated`);
      }
    }
  });

  it('one hour — the default, the value people see most — has a phrase of its own that is grammatical in the language: never «every 1 h» pasted into a plural form', () => {
    const oneHour: Record<string, string> = {
      en: 'every 1 h', de: 'jede Stunde', es: 'cada hora', fr: 'toutes les heures', hi: 'हर घंटे', ja: '1時間ごと', ka: 'ყოველ საათში',
      pt: 'a cada hora', ru: 'каждый час', uk: 'щогодини', uz: 'har soatda', zh: '每小时',
    };
    assert.deepEqual(Object.keys(oneHour).sort(), [...localeCodes].sort(), 'every locale is named');
    for (const locale of localeCodes) {
      assert.equal(runWithLocale(locale, () => formatLimitRemindersValue(60)), oneHour[locale], locale);
      const twoHours = runWithLocale(locale, () => formatLimitRemindersValue(120));
      assert.ok(twoHours.includes('2') && twoHours !== oneHour[locale], `${locale}: two hours names the number: ${twoHours}`);
    }
    // The places the value is read: the board's row and the picker's «Now» line, in the two languages whose plural made «1» wrong.
    assert.equal(runWithLocale('ru', () => buildLimitRemindersRowLabel({ generalChoice: null, ownChoice: undefined })), '🔔 Напоминания: каждый час');
    assert.ok(runWithLocale('fr', () => buildLimitRemindersScreen({ isGeneral: true, generalChoice: null, ownChoice: undefined })).text.endsWith('Maintenant : toutes les heures (par défaut)'));
  });

  it('/help names the command in General (where it sets every topic\'s default) and in a bound topic, in every locale', () => {
    for (const locale of localeCodes) {
      assert.ok(runWithLocale(locale, () => t('help.general')).includes('/limits\\_reminders'), `${locale}: help.general`);
      assert.ok(runWithLocale(locale, () => t('help.thread_bound', { subdir: 'x' })).includes('/limits_reminders'), `${locale}: help.thread_bound`);
    }
  });

  it('every screen renders with no placeholder left, the same buttons and the same data as English — only the words change', () => {
    const scopes = [
      { isGeneral: true, generalChoice: null, ownChoice: undefined },
      { isGeneral: true, generalChoice: 0, ownChoice: undefined },
      { isGeneral: false, generalChoice: 120, ownChoice: undefined },
      { isGeneral: false, generalChoice: null, ownChoice: 0 },
    ] as const;
    for (const scope of scopes) {
      const english = runWithLocale('en', () => buildLimitRemindersScreen(scope));
      for (const locale of localeCodes) {
        const screen = runWithLocale(locale, () => buildLimitRemindersScreen(scope));
        assert.deepEqual(dataOf(screen), dataOf(english), `${locale}: the data never depends on the language`);
        const everyLabel = labelsOf(screen).flat();
        assert.equal(everyLabel.length, labelsOf(english).flat().length, `${locale}: the same number of buttons`);
        for (const text of [screen.text, ...everyLabel]) assert.doesNotMatch(text, /[{}]/, `${locale}: ${text}`);
        assert.equal(everyLabel.filter((label) => label.endsWith(' ✓')).length, 1, `${locale}: exactly one ✓`);
        assert.ok(screen.text.startsWith('🔔'), `${locale}: the title keeps its mark`);
      }
    }
  });

  it('the confirmations and the row render with no placeholder left, naming the value', () => {
    for (const locale of localeCodes) {
      runWithLocale(locale, () => {
        const texts = [
          buildLimitRemindersConfirmation({ isGeneral: true, generalChoice: 120, ownChoice: undefined, pick: 120 }),
          buildLimitRemindersConfirmation({ isGeneral: false, generalChoice: null, ownChoice: 240, pick: 240 }),
          buildLimitRemindersConfirmation({ isGeneral: false, generalChoice: 240, ownChoice: undefined, pick: 'general' }),
          buildLimitRemindersConfirmation({ isGeneral: false, generalChoice: null, ownChoice: 0, pick: 0 }),
          buildLimitRemindersRowLabel({ generalChoice: 120, ownChoice: undefined }),
          buildLimitRemindersRowLabel({ generalChoice: null, ownChoice: 0 }),
        ];
        for (const text of texts) assert.doesNotMatch(text, /[{}]/, `${locale}: ${text}`);
        assert.ok(texts[0].includes('2'), `${locale}: the interval is named: ${texts[0]}`);
        assert.ok(texts[4].startsWith('🔔'), `${locale}: the row keeps its bell`);
      });
    }
  });
});

describe('/limits_autoswitch\'s 🔔 sub-menu (D25)', () => {
  it('a topic: the title, one line, every interval and Off full-width with ✓ on its own choice, «As in General (value)», Back', () => {
    const menu = buildLimitRemindersMenu({ isGeneral: false, generalChoice: 240, ownChoice: 120 }, 'fbk_back');
    assert.equal(menu.text, '🔔 Limit reminders to agents — this topic\nHow often an agent that launches workers is told which account to use next and when each limit resets — only while it works.');
    assert.deepEqual(menu.rows.map((row) => row.map((button) => [button.label, button.data])), [
      [['every 1 h', 'fbk_rem_60']],
      [['every 2 h ✓', 'fbk_rem_120']],
      [['every 4 h', 'fbk_rem_240']],
      [['Off', 'fbk_rem_0']],
      [['As in General (every 4 h)', 'fbk_rem_g']],
      [['⬅️ Back', 'fbk_back']],
    ]);
    const following = buildLimitRemindersMenu({ isGeneral: false, generalChoice: null, ownChoice: undefined }, 'fbk_back');
    assert.equal(following.rows[4][0].label, 'As in General (every 1 h) ✓', 'no own choice: General\'s value, the default while it chose none');
    assert.equal(following.rows.flat().filter((button) => button.label.endsWith('✓')).length, 1);
  });

  it('General: no «As in General»; the ✓ on its value, on the default while it chose none, on Off when it chose Off', () => {
    const fresh = buildLimitRemindersMenu({ isGeneral: true, generalChoice: null, ownChoice: undefined }, 'fbk_back');
    assert.equal(fresh.text.split('\n')[0], '🔔 Limit reminders to agents');
    assert.deepEqual(fresh.rows.map((row) => row[0].label), ['every 1 h ✓', 'every 2 h', 'every 4 h', 'Off', '⬅️ Back']);
    assert.deepEqual(buildLimitRemindersMenu({ isGeneral: true, generalChoice: 0, ownChoice: undefined }, 'fbk_back').rows.map((row) => row[0].label).slice(0, 4), ['every 1 h', 'every 2 h', 'every 4 h', 'Off ✓']);
  });
});
