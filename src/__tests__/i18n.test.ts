/**
 * @description Audit S19 / #50: cover the placeholder substitution
 * pipeline, locale normalization, async locale scoping, and the missing-key
 * fallback. The default runtime locale is English; Telegram/chat-specific
 * locale selection is supplied through `runWithLocale`.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  t,
  checkKeyInAllLangs,
  getKeyInLang,
  localeCodes,
  localeEndonyms,
  getLocaleEndonym,
  formatLanguageDisplay,
  defaultLocale,
  getActiveLang,
  normalizeLocale,
  runWithLocale,
} from '../i18n';
import type { Locale } from '../i18n';
import { enDict } from '../i18n/en';
import { ruDict } from '../i18n/ru';
import { reminderTextMaxLength } from '../utils/reminderWizard';
import { buildCheckStatusLine } from '../scheduler/checkStatus';

test('default active locale is English', () => {
  assert.equal(defaultLocale, 'en');
  assert.equal(getActiveLang(), 'en');
});

test('normalizeLocale accepts Telegram region/script variants', () => {
  assert.equal(normalizeLocale('EN'), 'en');
  assert.equal(normalizeLocale('pt-BR'), 'pt');
  assert.equal(normalizeLocale('zh_Hans'), 'zh');
  assert.equal(normalizeLocale('zh_Hans_CN'), 'zh');
  assert.equal(normalizeLocale(' ru '), 'ru');
  assert.equal(normalizeLocale('xx'), null);
  assert.equal(normalizeLocale(undefined), null);
});

test('runWithLocale scopes t across async work and restores the previous locale', async () => {
  assert.equal(getActiveLang(), 'en');

  const out = await runWithLocale('ru', async () => {
    assert.equal(getActiveLang(), 'ru');
    await Promise.resolve();
    return t('status.global_empty');
  });

  assert.equal(out, '📊 Топиков пока нет.');
  assert.equal(getActiveLang(), 'en');
});

/**
 * The texts the bot posts with `parse_mode` (or as agent output, which it renders): only there does a pair of backticks become code. Every other
 * text goes out as it is, so its backticks would be read as they stand («OpenCode ready in `sample`»).
 */
const markedUpTextKeys = new Set([
  'access.bindNote',
  'binding.welcome.git',
  'binding.welcome.header',
  'binding.welcome.mcp_json',
  'doctor.can_delete_messages',
  'doctor.can_manage_topics',
  'doctor.can_pin_messages',
  'doctor.cli_version_unreadable',
  'doctor.datadir_path',
  'doctor.openCodeBinaryMissing',
  'doctor.workroot_subdirs',
  'effort.cleared_on_model_switch',
  'error.tg.perm.delete',
  'error.tg.perm.manage_topics',
  'help.general',
  'help.thread_bound',
  'list.row',
  'list.row_closed',
  'ls.header',
  'mcp.row',
  'mcp.source_group',
  'mcp.source_project',
  'mcp.source_thread',
  'onboarding.welcome',
  'status.global_row',
  'whoami.report',
]);

test('a text carries backticks only when the bot posts it with markup — anywhere else a person would read the backticks themselves', () => {
  const rawlyPosted = Object.keys(enDict).flatMap((key) => {
    if (markedUpTextKeys.has(key)) return [];
    const locales = localeCodes.filter((locale) => getKeyInLang(locale, key)?.includes('`'));
    return locales.length === 0 ? [] : [`${key} (${locales.join(', ')})`];
  });
  assert.deepEqual(rawlyPosted, [], 'write a name bare or in «…», or post the text with `parse_mode` and list its key here');
  const withoutMarks = [...markedUpTextKeys].filter((key) => !getKeyInLang('en', key)?.includes('`'));
  assert.deepEqual(withoutMarks, [], 'listed here, but no backticks left in the text');
});

test('t substitutes single {name} placeholder', () => {
  // Use any known key that takes a placeholder. `cb.binding_to` was
  // added in S18.
  const out = t('cb.binding_to', { subdir: 'overview' });
  assert.ok(out.includes('overview'), `expected substring "overview" in "${out}"`);
});

test('t puts a value in as it is: a person\'s name with `$` in it is no replacement pattern, and the pairing note carries it in every language', () => {
  const name = "Cash $& $' $1 $$";
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('runners.pairingLineSentToPersonText', { name }));
    assert.ok(out.includes(name), `${locale}: «${out}» must show the name as written`);
    assert.ok(!out.includes('{name}'), `${locale}: the placeholder must be replaced`);
  }
});

test('t substitutes in one pass: a value that holds another placeholder\'s text (a free-text account name) is shown as written, never filled in by a later value', () => {
  const name = 'x{topics} {email} {max}';
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('account.confirmRemove', { name, email: 'me@example.com', topics: '3' }));
    assert.ok(out.includes(name), `${locale}: «${out}» must show the name as written`);
    assert.ok(out.includes('me@example.com') && out.includes('3'), `${locale}: the real placeholders are still filled: «${out}»`);
  }
  assert.equal(t('bind.not_found', { subdir: '{workRoot}', workRoot: '/work' }).includes('{workRoot}'), true, 'an earlier value is not substituted by a later key either');
});

test('t substitutes multiple placeholders', () => {
  // `bind.not_found` mentions `{subdir}` once + `{workRoot}` once.
  const out = t('bind.not_found', { subdir: 'src', workRoot: '/work' });
  assert.ok(out.includes('src'));
  assert.ok(out.includes('/work'));
});

test('bind.current resolves with the subdir in the active locale', () => {
  const out = t('bind.current', { subdir: 'overview' });
  assert.ok(out.includes('overview'), `expected "overview" in "${out}"`);
  assert.ok(!out.includes('{subdir}'), `placeholder not substituted: "${out}"`);
});

test('bind.current_none resolves to a non-empty message', () => {
  const out = t('bind.current_none');
  assert.ok(out.length > 0);
  assert.ok(!out.includes('{'));
});

test('thread.bind_required resolves in ru (not the bare-code fallback) and names /bind', () => {
  const out = runWithLocale('ru', () => t('thread.bind_required'));
  assert.notEqual(out, 'bind_required', 'ru catalog is missing thread.bind_required');
  assert.ok(out.includes('/bind'), `expected "/bind" in "${out}"`);
});

test('retired topic-creation keys are gone from both locales', () => {
  // The old /new created a forum topic; its keys must not linger as orphans.
  for (const code of ['new.in_topic', 'new.usage', 'new.created', 'new.created_unbound', 'new.failed', 'new.bind_failed']) {
    assert.ok(!checkKeyInAllLangs(code), `retired key still present: ${code}`);
  }
});

test('reattach recap keys exist in every locale', () => {
  for (const code of ['recap.missedCountHeader', 'recap.restartedFallbackHeader', 'recap.stillWorkingLine']) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('recap.missedCountHeader substitutes the {count}', () => {
  const out = t('recap.missedCountHeader', { count: 7 });
  assert.ok(out.includes('7'), `expected the count in "${out}"`);
  assert.ok(!out.includes('{count}'), `placeholder not substituted: "${out}"`);
});

test('the /verbosity view keys exist in every locale (request/answer plan S6)', () => {
  for (const code of [
    'verbosity.view.stream',
    'verbosity.view.streamAnswers',
    'verbosity.view.answers',
    'verbosity.view_set_success',
    'verbosity.view_set_successGeneral',
    'verbosity.viewLine',
    'cb.view_set',
    'status.viewLine',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
  // The picker text names the view and the invalid-argument reply lists the view spellings.
  assert.ok(enDict['verbosity.viewLine'].includes('{view}'));
  assert.ok(enDict['verbosity.invalid_mode'].includes('{views}'));
});

test('file intake keys exist in every locale', () => {
  assert.ok(checkKeyInAllLangs('file.too_big'), 'file.too_big missing in some locale');
  assert.ok(checkKeyInAllLangs('file.download_failed'), 'file.download_failed missing in some locale');
});

test('model-selection keys exist in every locale (S5)', () => {
  assert.ok(checkKeyInAllLangs('model.saved_for_next_start'), 'model.saved_for_next_start missing in some locale');
});

test('start-notice model + effort keys exist in every locale', () => {
  for (const code of ['agent.ready_model', 'effort.current_hint', 'model.set_success']) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('the /model "Recently used" keys exist in every locale and substitute their placeholders', () => {
  for (const code of ['model.recent_button', 'model.recent_header', 'cb.model_recent_gone']) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
  for (const locale of localeCodes) {
    const button = runWithLocale(locale, () => t('model.recent_button', { count: 7 }));
    const header = runWithLocale(locale, () => t('model.recent_header', { count: 7, current: 'openai/gpt-5' }));
    assert.ok(button.includes('7'), `expected the count in ${locale}: "${button}"`);
    assert.ok(header.includes('7') && header.includes('openai/gpt-5'), `header lost a placeholder in ${locale}: "${header}"`);
    assert.ok(!button.includes('{') && !header.includes('{'), `placeholder not substituted in ${locale}`);
  }
});

test('agent.ready carries the {infoBlock} placeholder in every locale', () => {
  // The block is what makes the notice name the model + effort. A locale that
  // lost the placeholder would silently drop both rows for its users.
  for (const locale of localeCodes) {
    for (const code of ['agent.ready', 'agent.ready_resumed']) {
      const template = getKeyInLang(locale, code);
      assert.ok(template, `${code} missing in ${locale}`);
      assert.ok(
        template?.includes('{infoBlock}'),
        `${code} in ${locale} lost the {infoBlock} placeholder: "${template}"`,
      );
    }
  }
});

test('voice.retrying names the error and the pause in every locale', () => {
  // The notice must tell the user a retry is coming AND when; a locale that lost
  // {seconds} would announce a retry with no delay, one that lost {error} no cause.
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('voice.retrying', { error: 'transcription timed out', seconds: 15 }));
    assert.ok(out.includes('transcription timed out'), `expected the error in ${locale}: "${out}"`);
    assert.ok(out.includes('15'), `expected the seconds in ${locale}: "${out}"`);
    assert.ok(!out.includes('{'), `placeholder not substituted in ${locale}: "${out}"`);
  }
});

test('voice.transcribing exists in every locale, is translated and needs no placeholder', () => {
  // The silent «transcribing…» note of a voice message that waits for its text: a locale that fell back to the English
  // text would show it in the wrong language, and a stray placeholder would reach the topic as it is.
  assert.ok(checkKeyInAllLangs('voice.transcribing'), 'voice.transcribing missing in some locale');
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('voice.transcribing'));
    assert.ok(out.startsWith('🎙'), `expected the microphone mark in ${locale}: "${out}"`);
    assert.ok(!out.includes('{'), `unexpected placeholder in ${locale}: "${out}"`);
    if (locale !== defaultLocale) {
      assert.notEqual(out, enDict['voice.transcribing'], `${locale} still carries the English text`);
    }
  }
});

test('a compaction with no end names the time it was given, in every locale', () => {
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('compact.notFinished', { minutes: 7 }));
    assert.match(out, /(?<!\d)7(?!\d)/, `${locale}: ${out}`);
  }
});

test('compaction completion keys exist in every locale and keep both token placeholders', () => {
  for (const code of ['compact.done', 'compact.done_tokens', 'compact.summaryHeader']) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
  // The numbers are the whole point of the `_tokens` variant: a locale that lost
  // one placeholder would report "314 150 → {post} tokens" to the operator.
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('compact.done_tokens', { pre: '314 150', post: '12 883' }));
    assert.ok(out.includes('314 150'), `expected the pre-count in ${locale}: "${out}"`);
    assert.ok(out.includes('12 883'), `expected the post-count in ${locale}: "${out}"`);
    assert.ok(!out.includes('{'), `placeholder not substituted in ${locale}: "${out}"`);
  }
});

test('compact.selfReviewHeader exists in every locale, is translated and carries the lightbulb that marks a proposal', () => {
  // The header of the self-review section the bot posts even when the compaction summary is hidden: a locale that fell
  // back to the English text would head a section the person reads in the wrong language.
  assert.ok(checkKeyInAllLangs('compact.selfReviewHeader'), 'compact.selfReviewHeader missing in some locale');
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('compact.selfReviewHeader'));
    assert.ok(out.startsWith('💡'), `expected the lightbulb in ${locale}: "${out}"`);
    assert.ok(!out.includes('{'), `unexpected placeholder in ${locale}: "${out}"`);
    if (locale !== defaultLocale) {
      assert.notEqual(out, enDict['compact.selfReviewHeader'], `${locale} still carries the English text`);
    }
  }
});

test('compact-summary setting keys exist in every locale and substitute {state}', () => {
  for (const code of [
    'compactSummary.on',
    'compactSummary.off',
    'compactSummary.title',
    'compactSummary.titleGeneral',
    'compactSummary.enableButton',
    'compactSummary.disableButton',
    'compactSummary.setThisTopic',
    'compactSummary.setGlobal',
    'compactSummary.unsupported',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
  // Both titles and both confirmations render the ON/OFF word; a locale that lost
  // the placeholder would report the setting as a literal "{state}".
  for (const locale of localeCodes) {
    for (const code of [
      'compactSummary.title',
      'compactSummary.titleGeneral',
      'compactSummary.setThisTopic',
      'compactSummary.setGlobal',
    ]) {
      const out = runWithLocale(locale, () => t(code, { state: 'ON' }));
      assert.ok(out.includes('ON'), `expected the state in ${locale} ${code}: "${out}"`);
      assert.ok(!out.includes('{state}'), `placeholder not substituted in ${locale} ${code}: "${out}"`);
    }
  }
});

test('compact-self-review setting keys exist in every locale, substitute {state}, are translated', () => {
  const stateKeys = ['compactSelfReview.title', 'compactSelfReview.titleGeneral', 'compactSelfReview.setThisTopic', 'compactSelfReview.setGlobal', 'compactOnIdle.selfReviewLine'] as const;
  for (const code of [
    'compactSelfReview.on',
    'compactSelfReview.off',
    'compactSelfReview.enableButton',
    'compactSelfReview.disableButton',
    'compactSelfReview.unsupported',
    'compactOnIdle.selfReviewShowButton',
    'compactOnIdle.selfReviewHideButton',
    ...stateKeys,
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
  for (const locale of localeCodes) {
    for (const code of stateKeys) {
      const out = runWithLocale(locale, () => t(code, { state: 'ON' }));
      assert.ok(out.includes('ON'), `expected the state in ${locale} ${code}: "${out}"`);
      assert.ok(!out.includes('{state}'), `placeholder not substituted in ${locale} ${code}: "${out}"`);
      if (locale !== defaultLocale) assert.notEqual(out, enDict[code].replace('{state}', 'ON'), `${locale} ${code} still carries the English text`);
    }
  }
});

test('the idle picker names the typed form `/compact_on_idle 45k` in every locale — a bare number typed in the topic goes to the agent, never to the setting', () => {
  for (const locale of localeCodes) {
    const line = runWithLocale(locale, () => t('compactOnIdle.growthLine', { tokens: '30 000' }));
    assert.ok(line.includes('30 000'), `the threshold in force is named in ${locale}: "${line}"`);
    assert.ok(runWithLocale(locale, () => t('compactOnIdle.noteGrowth')).includes('/compact_on_idle 45k'), `the growth line in ${locale} does not name the command form: "${line}"`);
  }
});

test('auto-continue-limits keys exist in every locale', () => {
  for (const code of [
    'autoContinueLimits.on',
    'autoContinueLimits.off',
    'autoContinueLimits.skipButton',
    'autoContinueLimits.skipDone',
    'autoContinueLimits.skipExpired',
    'autoContinueLimits.skippedNotice',
    'autoContinueLimits.setThisTopic',
    'autoContinueLimits.setGlobal',
    'autoContinueLimits.limitReachedDisabled',
    // Also asserted per-locale below, but `t()` falls back to `en` for a missing
    // key — only this parity check actually proves every locale carries it.
    'autoContinueLimits.noticeHint',
    'apiRetry.limitResetResuming',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('autoContinueLimits.* state texts substitute the {state} in every locale', () => {
  // Both titles and both confirmations render the ON/OFF word; a locale that lost
  // the placeholder would report the setting as a literal "{state}".
  for (const locale of localeCodes) {
    for (const code of [
      'autoContinueLimits.setThisTopic',
      'autoContinueLimits.setGlobal',
    ]) {
      const out = runWithLocale(locale, () => t(code, { state: 'ON' }));
      assert.ok(out.includes('ON'), `expected the state in ${locale} ${code}: "${out}"`);
      assert.ok(!out.includes('{state}'), `placeholder not substituted in ${locale} ${code}: "${out}"`);
    }
  }
});

test('autoContinueLimits.noticeHint names the command in every locale', () => {
  // The hint IS the escape hatch on a limit notice (Telegram auto-links the bare
  // command), so a locale that lost the command name leaves the user with no way out.
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('autoContinueLimits.noticeHint'));
    assert.ok(out.includes('/limits'), `expected the command in ${locale}: "${out}"`);
  }
});

test('agent.ready substitutes an empty {infoBlock} away entirely', () => {
  const out = t('agent.ready', { label: 'OpenCode', subdir: 'myProject', argsSuffix: '', infoBlock: '' });
  assert.ok(!out.includes('{infoBlock}'), `placeholder not substituted: "${out}"`);
  assert.ok(!out.includes('\n\n'), `an empty info block must leave no blank line: "${out}"`);
});

test('agent.ready_model substitutes the {model}', () => {
  const out = t('agent.ready_model', { model: 'anthropic/claude-opus-4-8' });
  assert.ok(out.includes('anthropic/claude-opus-4-8'), `expected the model name in "${out}"`);
  assert.ok(!out.includes('{model}'), `placeholder not substituted: "${out}"`);
});

test('effort.current_hint substitutes the {effort} and names /effort in every locale', () => {
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('effort.current_hint', { effort: 'xhigh' }));
    assert.ok(out.includes('xhigh'), `expected the level in ${locale}: "${out}"`);
    assert.ok(!out.includes('{effort}'), `placeholder not substituted in ${locale}: "${out}"`);
    // The command name itself stays literal — it is typed, not translated.
    assert.ok(out.includes('/effort'), `expected "/effort" in ${locale}: "${out}"`);
  }
});

test('model.set_success substitutes the {model} name', () => {
  const out = t('model.set_success', { model: 'anthropic/claude-opus-4-8' });
  assert.ok(out.includes('anthropic/claude-opus-4-8'), `expected the model name in "${out}"`);
  assert.ok(!out.includes('{model}'), `placeholder not substituted: "${out}"`);
});

test('rename-session keys exist in every locale', () => {
  assert.ok(checkKeyInAllLangs('rename_session.usage'), 'rename_session.usage missing in some locale');
  assert.ok(checkKeyInAllLangs('rename_session.start_agent_first'), 'rename_session.start_agent_first missing in some locale');
  assert.ok(checkKeyInAllLangs('rename_session.unsupported_backend'), 'rename_session.unsupported_backend missing in some locale');
  assert.ok(checkKeyInAllLangs('rename_session.success'), 'rename_session.success missing in some locale');
  assert.ok(checkKeyInAllLangs('rename_session.failed'), 'rename_session.failed missing in some locale');
});

test('compact keys exist in every locale', () => {
  for (const code of [
    'compact.started',
    'compact.start_agent_first',
    'compact.unsupported_backend',
    'compact.model_unresolved',
    'compact.failed',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('compact-on-idle keys exist in every locale', () => {
  for (const code of [
    'compact.busy',
    'compact.closingSectionInstruction',
    'compactOnIdle.notice',
    'compactOnIdle.on',
    'compactOnIdle.off',
    'compactOnIdle.title',
    'compactOnIdle.titleGeneral',
    'compactOnIdle.enableButton',
    'compactOnIdle.disableButton',
    'compactOnIdle.setThisTopic',
    'compactOnIdle.setGlobal',
    'compactOnIdle.unsupported',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('compact.closingSectionInstruction substitutes the marker placeholders', () => {
  const out = t('compact.closingSectionInstruction', {
    startMarker: '<<<WHERE_WE_STOPPED>>>',
    endMarker: '<<<END_WHERE_WE_STOPPED>>>',
  });
  assert.ok(out.includes('<<<WHERE_WE_STOPPED>>>'), `expected the start marker in "${out}"`);
  assert.ok(out.includes('<<<END_WHERE_WE_STOPPED>>>'), `expected the end marker in "${out}"`);
  assert.ok(!out.includes('{startMarker}'), 'startMarker placeholder not substituted');
  assert.ok(!out.includes('{endMarker}'), 'endMarker placeholder not substituted');
});

/** The "IN <LANGUAGE>" reply directive each locale bakes into its agent-facing templates. */
const expectedReplyLang: Record<string, string> = {
  en: 'IN ENGLISH',
  ru: 'IN RUSSIAN',
  de: 'IN GERMAN',
  fr: 'IN FRENCH',
  es: 'IN SPANISH',
  pt: 'IN PORTUGUESE',
  zh: 'IN CHINESE',
  ja: 'IN JAPANESE',
  hi: 'IN HINDI',
  uz: 'IN UZBEK',
  ka: 'IN GEORGIAN',
  uk: 'IN UKRAINIAN',
};

test('compact.closingSectionInstruction makes the next-steps checklist the last part of the closing section, in every locale', () => {
  const startMarker = '<<<WHERE_WE_STOPPED>>>';
  const endMarker = '<<<END_WHERE_WE_STOPPED>>>';
  const enText = getKeyInLang('en' as Locale, 'compact.closingSectionInstruction');
  assert.ok(enText, 'en closing instruction missing');
  for (const loc of localeCodes) {
    const text = getKeyInLang(loc as Locale, 'compact.closingSectionInstruction');
    assert.ok(text, `closing instruction missing in ${loc}`);
    // Agent-facing: the instruction stays English in every locale and only the reply language differs,
    // so a locale that lagged behind the checklist wording shows up as a diff against `en`.
    assert.equal(
      text.replace(expectedReplyLang[loc], expectedReplyLang.en),
      enText,
      `${loc} closing instruction drifted from en beyond its reply language`,
    );
    assert.ok(text.includes(expectedReplyLang[loc]), `${loc} closing instruction must direct the reply "${expectedReplyLang[loc]}"`);

    const rendered = runWithLocale(loc as Locale, () => t('compact.closingSectionInstruction', { startMarker, endMarker }));
    const stepsAt = rendered.indexOf('(1) one or two terse sentences');
    const questionAt = rendered.indexOf('(2) if you asked the user a question');
    const checklistAt = rendered.indexOf('(3) as the LAST part of the section, right before ' + endMarker);
    const tailAt = rendered.indexOf('Write nothing after ' + endMarker);
    assert.ok(stepsAt >= 0 && stepsAt < questionAt, `${loc}: step (1) must come first`);
    assert.ok(questionAt < checklistAt, `${loc}: the checklist comes after the question restatement`);
    assert.ok(checklistAt < tailAt, `${loc}: the checklist comes before "write nothing after the end marker"`);
    assert.ok(rendered.endsWith('Write nothing after ' + endMarker + '.'), `${loc}: nothing may follow the end marker: "${rendered}"`);

    // The checklist's own wording lives once, in `compactionChecklistGuidance`; the section only places it.
    assert.equal(
      rendered.slice(checklistAt, tailAt),
      `(3) as the LAST part of the section, right before ${endMarker}, the numbered what-to-do-next checklist that these instructions ask the summary to end with. `,
    );
  }
});

test('compactOnIdle.setThisTopic substitutes the {state}', () => {
  const out = t('compactOnIdle.setThisTopic', { state: 'ON' });
  assert.ok(out.includes('ON'), `expected the state in "${out}"`);
  assert.ok(!out.includes('{state}'), `placeholder not substituted: "${out}"`);
});

test('compact.failed substitutes the {reason}', () => {
  const out = t('compact.failed', { reason: 'HTTP 500 boom' });
  assert.ok(out.includes('HTTP 500 boom'), `expected the reason in "${out}"`);
  assert.ok(!out.includes('{reason}'), `placeholder not substituted: "${out}"`);
});

test('compact.unsupported_backend substitutes the {label}', () => {
  const out = t('compact.unsupported_backend', { label: '🖥 Terminal' });
  assert.ok(out.includes('🖥 Terminal'), `expected the label in "${out}"`);
  assert.ok(!out.includes('{label}'), `placeholder not substituted: "${out}"`);
});

test('connect provider-auth keys exist in every locale', () => {
  for (const code of [
    'connect.prompt_key_account',
    'connect.empty_key',
    'connect.invalid_provider',
    'connect.unsupported_provider',
    'connect.unsupported_backend',
    'connect.failed',
    'connect.apiKey_success_account',
    'connect.cancelled',
    'connect.pick_method',
    'connect.no_methods',
    'connect.oauth_device',
    'connect.oauth_url_only',
    'connect.oauth_paste',
    'connect.oauth_waiting',
    'connect.oauth_success',
    'connect.oauth_failed',
    'cb.connect_method_expired',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('the login-code relay notice names the receiving agent in every locale', () => {
  assert.ok(checkKeyInAllLangs('agent.login_code_relayed'));
  for (const locale of localeCodes) {
    const notice = runWithLocale(locale, () => t('agent.login_code_relayed', { agent: 'OpenCode' }));
    assert.match(notice, /OpenCode/, locale);
    assert.doesNotMatch(notice, /Claude|\{agent\}/, locale);
  }
});

test('rename_session.success substitutes the {title}', () => {
  const out = t('rename_session.success', { title: 'Refactor auth' });
  assert.ok(out.includes('Refactor auth'), `expected the title in "${out}"`);
  assert.ok(!out.includes('{title}'), `placeholder not substituted: "${out}"`);
});

test('model.saved_for_next_start substitutes the {model} name', () => {
  const out = t('model.saved_for_next_start', { model: 'anthropic/claude-opus-4-8' });
  assert.ok(out.includes('anthropic/claude-opus-4-8'), `expected the model name in "${out}"`);
  assert.ok(!out.includes('{model}'), `placeholder not substituted: "${out}"`);
});

test('the pending-login way out exists in every locale: the /esc hint names the command, the waiting and cancelled notices are set', () => {
  for (const code of ['login.esc_hint', 'login.waiting_code', 'login.cancelled']) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
  for (const locale of localeCodes) {
    assert.ok(getKeyInLang(locale, 'login.esc_hint')?.includes('/esc'), `login.esc_hint in ${locale} does not name /esc`);
  }
});

test('file.too_big substitutes the {cap} size', () => {
  const out = t('file.too_big', { cap: 20 });
  assert.ok(out.includes('20'), `expected "20" in "${out}"`);
  assert.ok(!out.includes('{cap}'), `placeholder not substituted: "${out}"`);
});

test('bind create-folder flow keys exist in every locale', () => {
  for (const code of [
    'bind.create_button',
    'bind.create_prompt',
    'bind.create_cb',
    'bind.create_empty',
    'bind.create_separator',
    'bind.create_dot_segment',
    'bind.create_hidden',
    'bind.create_invalid_chars',
    'bind.create_exists',
    'bind.create_failed',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('bind.create_exists substitutes the {subdir}', () => {
  const out = t('bind.create_exists', { subdir: 'overview' });
  assert.ok(out.includes('overview'), `expected the subdir in "${out}"`);
  assert.ok(!out.includes('{subdir}'), `placeholder not substituted: "${out}"`);
});

test('bind.create_failed substitutes the {error}', () => {
  const out = t('bind.create_failed', { error: 'EACCES' });
  assert.ok(out.includes('EACCES'), `expected the error in "${out}"`);
  assert.ok(!out.includes('{error}'), `placeholder not substituted: "${out}"`);
});

test('/topic keys exist in every locale and keep their placeholders', () => {
  const placeholdersByKey: Record<string, string[]> = {
    'topic.askName': [],
    'topic.nameTooLong': ['{max}'],
    'topic.askFolder': ['{name}'],
    'topic.sameFolderButton': ['{subdir}'],
    'topic.otherFolderButton': [],
    'topic.pickFolder': ['{name}'],
    'topic.createFolderPrompt': ['{name}'],
    'topic.creatingToast': [],
    'topic.created': ['{name}', '{subdir}'],
    'topic.createdNotBound': ['{name}', '{reason}'],
    'topic.openButton': [],
    'topic.createFailed': ['{reason}'],
    'topic.cancelled': [],
    'topic.dmUnsupported': [],
    'topic.staleChoice': [],
    'topic.cancelButton': [],
  };
  for (const [code, placeholders] of Object.entries(placeholdersByKey)) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
    for (const locale of localeCodes) {
      const template = getKeyInLang(locale, code) ?? '';
      for (const placeholder of placeholders) assert.ok(template.includes(placeholder), `${code} in ${locale} lost ${placeholder}`);
    }
  }
});

test('General and bound help render as legacy Markdown with literal command names in every locale', () => {
  for (const locale of localeCodes) {
    for (const code of ['help.general', 'help.thread_bound']) {
      const help = runWithLocale(locale, () => t(code, { subdir: 'my_project' }));
      // These templates use bold headings, literal code spans and escaped command underscores only.
      const outsideCode = help.replace(/`[^`\n]+`/g, '').replace(/^\*[^*\n]+\*/gm, (heading) => heading.slice(1, -1));
      assert.doesNotMatch(outsideCode.replace(/\\_/g, ''), /[_*`\[]/, `${code} in ${locale} has stray Markdown`);
      const displayed = outsideCode.replace(/\\_/g, '_');
      const specific = code === 'help.general' ? ['task_agents', 'runners'] : ['compact_self_review', 'topic_status', 'limits_autoswitch', 'clear_messages'];
      assert.doesNotMatch(displayed, /^\/clear — /m, `${code} in ${locale} advertises the agent's /clear command`);
      for (const command of ['compact_on_idle', 'bot_skills', 'question_wait', 'limits_reminders', ...specific]) {
        assert.ok(displayed.includes(`\n/${command} — `), `${code} in ${locale} does not display /${command}`);
      }
    }
  }
});

test('the bot says «the root folder», never the name of a variable, and General\'s help says that /status shows General\'s agent too — in every locale', () => {
  for (const locale of localeCodes) {
    // `/doctor` lists the instance's settings: there it is the setting's name.
    const naming = Object.keys(enDict).filter((code) => code !== 'doctor.workroot_subdirs' && getKeyInLang(locale, code)?.includes('WORK_ROOT'));
    assert.deepEqual(naming, [], locale);
    const statusLine = getKeyInLang(locale, 'help.general')?.split('\n').find((line) => line.startsWith('/status '));
    assert.ok(statusLine?.includes('General'), `${locale}: ${statusLine}`);
  }
});

test('no English word stands in for a translated one: effort, API key, the folder to type, the button that lists the conversations', () => {
  const effortKeys = Object.keys(enDict).filter((code) => code.startsWith('effort.') || code === 'cb.effort_set');
  const apiKeyKeys = Object.keys(enDict).filter((code) => code.startsWith('connect.'));
  assert.ok(effortKeys.length > 0 && apiKeyKeys.length > 0);
  for (const locale of localeCodes.filter((code) => code !== 'en')) {
    // French says «effort» itself; the command and the placeholder keep their names everywhere.
    const englishEffort = locale === 'fr' ? /reasoning/i : /(?<![/{])effort|reasoning/i;
    for (const code of effortKeys) assert.doesNotMatch(getKeyInLang(locale, code) ?? '', englishEffort, `${code} in ${locale}`);
    const effortHelp = getKeyInLang(locale, 'help.thread_bound')?.split('\n').find((line) => line.startsWith('/effort '));
    assert.doesNotMatch(effortHelp ?? '', englishEffort, `/effort in the help of ${locale}`);
    for (const code of apiKeyKeys) {
      assert.doesNotMatch(getKeyInLang(locale, code) ?? '', locale === 'de' ? /API key/ : /API[ -]key/, `${code} in ${locale}`);
    }
    for (const code of Object.keys(enDict)) assert.ok(!getKeyInLang(locale, code)?.includes('<subdir>'), `${code} in ${locale} says <subdir>`);
    for (const code of ['help.general', 'bind.outside_root', 'binding.welcome.resumeButtonLabel', 'timezone.autoButtonLabel', 'timezone.regionsButtonLabel', 'timezone.previousButtonLabel', 'timezone.nextButtonLabel']) {
      assert.notEqual(getKeyInLang(locale, code), getKeyInLang('en', code), `${code} in ${locale}`);
    }
  }
  for (const locale of ['ru', 'uk', 'uz'] as const) assert.doesNotMatch(getKeyInLang(locale, 'help.general') ?? '', /debug/i, locale);
});

test('General\'s help opens by saying it is a chat with an agent in its folder, and sends nobody to a topic — in every locale', () => {
  for (const locale of localeCodes) {
    const help = runWithLocale(locale, () => t('help.general', { folder: 'src (root)' }));
    const [opening] = help.split('\n\n');
    assert.ok(opening.includes('/claude') && opening.includes('/opencode') && opening.includes('`src (root)`'), `${locale}: ${opening}`);
    assert.ok(help.endsWith(help.split('\n').find((line) => line.startsWith('/whoami')) ?? ''), `${locale}: the command list closes the help`);
  }
});

test('General and topic help both advertise the same compaction settings as the command menu', () => {
  for (const locale of localeCodes) {
    const description = getKeyInLang(locale, 'compactOnIdle.commandDescription');
    assert.ok(description?.includes('Claude'), locale);
    for (const code of ['help.general', 'help.thread_bound']) {
      const help = getKeyInLang(locale, code) ?? '';
      assert.ok(help.replace(/\\_/g, '_').includes(`/compact_on_idle — ${description}\n`), `${locale} ${code}`);
    }
  }
});

test('/topic is named by the help of a bound topic and of General in every locale', () => {
  for (const locale of localeCodes) {
    for (const code of ['help.general', 'help.thread_bound']) {
      assert.ok(getKeyInLang(locale, code)?.includes('/topic'), `${code} in ${locale} does not name /topic`);
    }
  }
});

test('/access is named by the help of a bound topic and of General in every locale, as a line of its own', () => {
  for (const locale of localeCodes) {
    for (const code of ['help.general', 'help.thread_bound']) {
      assert.match(getKeyInLang(locale, code) ?? '', /(^|\n)\/access — /, `${code} in ${locale} does not name /access`);
    }
  }
});

test('the /access refusal that says where somebody may talk takes the scope words, and the bind note is a bullet of the welcome — in every locale', () => {
  const placeholdersOf = (text: string): string[] => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const locale of localeCodes) {
    const refusal = getKeyInLang(locale, 'access.refuseListed') ?? '';
    assert.deepEqual(placeholdersOf(refusal), ['{person}', '{scope}'], `access.refuseListed in ${locale} must carry the person and the scope (General's list is «in every topic», not «here»)`);
    const bindNote = getKeyInLang(locale, 'access.bindNote') ?? '';
    assert.deepEqual(placeholdersOf(bindNote), ['{count}', '{subdir}'], `access.bindNote in ${locale}`);
    assert.ok(bindNote.startsWith('• '), `access.bindNote in ${locale} is a bullet like its neighbours in the welcome`);
    assert.deepEqual(placeholdersOf(getKeyInLang(locale, 'access.removeInGeneralNotice') ?? ''), ['{person}'], `access.removeInGeneralNotice in ${locale}`);
    assert.deepEqual(placeholdersOf(getKeyInLang(locale, 'access.loginPendingForTalkerNotice') ?? ''), [], `access.loginPendingForTalkerNotice in ${locale}`);
    for (const code of ['access.removeInGeneralNotice', 'access.loginPendingForTalkerNotice']) {
      assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
      if (locale !== defaultLocale) assert.notEqual(getKeyInLang(locale, code), getKeyInLang(defaultLocale, code), `${code} in ${locale} still carries the English text`);
    }
  }
});

test('trace toggle keys exist in every locale', () => {
  for (const code of [
    'trace.onThisThreadReply',
    'trace.offThisThreadReply',
    'trace.onAllThreadsReply',
    'trace.offAllThreadsReply',
    'trace.statusReply',
    'trace.statusOnLabel',
    'trace.statusOffLabel',
    'trace.usageHint',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('timestamps toggle keys exist in every locale', () => {
  for (const code of [
    'timestamps.onReply',
    'timestamps.offReply',
    'timestamps.onGeneralReply',
    'timestamps.offGeneralReply',
    'timestamps.status',
    'timestamps.statusGeneral',
    'timestamps.stateOn',
    'timestamps.stateOff',
    'timestamps.usageHint',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('per-thread /status keys exist in every locale, keep their placeholders and hang under the account line like /accounts rows', () => {
  const placeholders: Record<string, string[]> = {
    'status.title': [],
    'status.agentRunning': ['agent', 'since'],
    'status.agentRunningNow': ['agent'],
    'status.agentSleeping': ['agent'],
    'status.agentStopped': ['agent'],
    'status.noAgent': [],
    'status.modelLine': ['model', 'effort'],
    'status.modelOnlyLine': ['model'],
    'status.effortOnlyLine': ['effort'],
    'status.effortNextStart': ['effort', 'next'],
    'status.contextLine': ['used', 'limit', 'percent'],
    'status.contextUsedLine': ['used'],
    'status.versionLine': ['version'],
    'status.accountLine': ['name', 'detail'],
    'status.accountNameOnly': ['name'],
    'status.accountUnknown': [],
    'status.usageNoFigures': [],
    'status.usageNotRead': [],
    'status.accountPending': ['name'],
    'status.openCodeMovePending': ['move'],
    'status.switchHint': [],
    'status.signInOrSwitchHint': [],
    'status.folderLine': ['workDir'],
    'status.folderNone': [],
    'status.viewLine': ['view'],
    'status.thread_workers': ['count'],
  };
  const hanging = ['status.usageNoFigures', 'status.usageNotRead', 'status.accountPending', 'status.openCodeMovePending', 'status.switchHint', 'status.signInOrSwitchHint'];
  for (const [code, names] of Object.entries(placeholders)) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
    for (const locale of localeCodes) {
      const text = getKeyInLang(locale as Locale, code) ?? '';
      for (const name of names) assert.ok(text.includes(`{${name}}`), `${locale}: ${code} lost {${name}}: "${text}"`);
      // The hanging lines carry the indent `account.row.*` carry, so they sit under the account line as usage lines do.
      if (hanging.includes(code)) assert.ok(text.startsWith('    ') && !text.startsWith('     '), `${locale}: ${code} is not indented four spaces: "${text}"`);
    }
  }
  // The retired one-line report and its rows are gone everywhere.
  for (const code of ['status.thread_report', 'status.thread_view', 'status.thread_account', 'status.thread_api_spend', 'status.thread_workdir', 'status.thread_no_binding', 'status.thread_context']) {
    assert.ok(!checkKeyInAllLangs(code), `retired key still present: ${code}`);
  }
});

test('the deprecated-tmux texts exist in every locale, are translated and keep their placeholders', () => {
  const recommended = '⚡ JSON-stream';
  const agent = 'Claude Code (claude)';
  const englishLabel = runWithLocale('en', () => t('claudeMode.tmuxButtonLabel'));
  for (const code of ['claudeMode.tmuxButtonLabel', 'claudeMode.tmuxDeprecatedHint', 'status.thread_agentTmuxDeprecated']) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
  for (const locale of localeCodes) {
    const label = runWithLocale(locale, () => t('claudeMode.tmuxButtonLabel'));
    const hint = runWithLocale(locale, () => t('claudeMode.tmuxDeprecatedHint', { recommended }));
    const statusLine = runWithLocale(locale, () => t('status.thread_agentTmuxDeprecated', { agent }));
    const pickLines = runWithLocale(locale, () => t('claudeMode.pick', { label: '⚡ JSON-stream', hint })).split('\n');
    assert.ok(label.includes('tmux'), `${locale}: the label names the backend: "${label}"`);
    if (locale !== 'en') assert.notEqual(label, englishLabel, `${locale}: the label is still English`);
    assert.ok(hint.includes(recommended) && !hint.includes('{recommended}'), `${locale}: the hint names the recommended backend: "${hint}"`);
    assert.ok(statusLine.includes(agent) && !statusLine.includes('{agent}'), `${locale}: the status line keeps the agent: "${statusLine}"`);
    // The picker text ends with the line that introduces the buttons, so the hint goes above it.
    assert.equal(pickLines.length, 3, `${locale}: the picker text is the current line, the hint and the prompt: ${JSON.stringify(pickLines)}`);
    assert.equal(pickLines[1], hint, `${locale}: the hint sits between the current line and the prompt`);
  }
});

test('language command keys exist in every locale', () => {
  for (const code of [
    'language.status',
    'language.set_success',
    'language.auto_success',
    'language.invalid',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('language.status renders ONLY the {display} — no source / Telegram line', () => {
  // The status line now carries just the human display (endonym or "auto (…)");
  // the Telegram-profile + source labels were dropped (the picker buttons and
  // the display line replace them).
  const out = t('language.status', { display: 'auto (English)' });
  assert.ok(out.includes('auto (English)'), `expected the display in "${out}"`);
  assert.ok(!/Telegram/i.test(out), `Telegram line should be gone: "${out}"`);
  assert.ok(!out.includes('{'), `placeholders not substituted: "${out}"`);
});

test('language.auto_success renders the {display} of the resolved language', () => {
  const out = t('language.auto_success', { display: 'auto (English)' });
  assert.ok(out.includes('auto (English)'), `expected the display in "${out}"`);
  assert.ok(!out.includes('{locale}') && !out.includes('{display}'),
    `placeholder not substituted: "${out}"`);
});

// ── endonyms + formatLanguageDisplay (kept in code, not the per-key dict) ──

test('every locale has a non-empty endonym, kept in code (parity-neutral)', () => {
  for (const loc of localeCodes) {
    const endonym = getLocaleEndonym(loc);
    assert.ok(endonym && endonym.trim().length > 0, `empty endonym for "${loc}"`);
  }
  // Exactly the 12 supported locales, no orphans / extras.
  assert.deepEqual(Object.keys(localeEndonyms).sort(), [...localeCodes].sort());
});

test('endonyms are the expected native names (each language written in itself)', () => {
  const expected: Record<string, string> = {
    en: 'English', de: 'Deutsch', fr: 'Français', es: 'Español', pt: 'Português',
    ru: 'Русский', zh: '中文', ja: '日本語', hi: 'हिन्दी', uz: 'Oʻzbekcha', ka: 'ქართული',
    uk: 'Українська',
  };
  for (const loc of localeCodes) {
    assert.equal(getLocaleEndonym(loc), expected[loc], `wrong endonym for "${loc}"`);
  }
});

test('formatLanguageDisplay: explicit override → the endonym alone', () => {
  assert.equal(formatLanguageDisplay({ locale: 'ru', source: 'override' }), 'Русский');
  assert.equal(formatLanguageDisplay({ locale: 'ka', source: 'override' }), 'ქართული');
});

test('formatLanguageDisplay: any auto source → "auto (<endonym>)"', () => {
  // telegram / storedTelegram / fallback are all non-override → auto form.
  assert.equal(formatLanguageDisplay({ locale: 'en', source: 'telegram' }), 'auto (English)');
  assert.equal(formatLanguageDisplay({ locale: 'de', source: 'storedTelegram' }), 'auto (Deutsch)');
  assert.equal(formatLanguageDisplay({ locale: 'en', source: 'fallback' }), 'auto (English)');
});

test('trace.statusReply substitutes thisThread/allThreads/count placeholders', () => {
  const out = t('trace.statusReply', { thisThread: 'on', allThreads: 'off', count: 3 });
  assert.ok(out.includes('3'), `expected count in "${out}"`);
  assert.ok(!out.includes('{thisThread}') && !out.includes('{allThreads}') && !out.includes('{count}'),
    `placeholders not substituted: "${out}"`);
});

test('scheduler fire and check keys exist in every locale, and the retired check alert key is gone', () => {
  for (const code of [
    'schedule.fired',
    'schedule.missedNote',
    'schedule.checkFired',
    'schedule.workerFinished',
    'schedule.workerSilent',
    'schedule.workerUnreported',
    'schedule.workerResumed',
    'schedule.checkRecovered',
    'schedule.everyMinutes',
    'schedule.everyHour',
    'schedule.everyHours',
    'schedule.runsLeftSuffix',
    'schedule.nextRunText',
    'schedule.lastRunText',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
  assert.ok(!checkKeyInAllLangs('schedule.checkFailed'), 'the old alert with the command is still present');
});

test('schedule.fired substitutes name/schedule and an empty missedNote on-time; the prompt is not part of it (it is folded under)', () => {
  const out = t('schedule.fired', {
    name: 'Daily reminder',
    schedule: 'daily at 09:00',
    missedNote: '',
  });
  assert.equal(out, '⏰ Scheduled: Daily reminder · daily at 09:00');
  assert.ok(!out.includes('{'), `placeholders not substituted: "${out}"`);
});

test('the check and worker sentences substitute every placeholder in every locale', () => {
  for (const locale of localeCodes) {
    runWithLocale(locale, () => {
      for (const [code, vars] of [
        ['schedule.checkFired', { name: 'N1' }],
        ['schedule.workerFinished', { name: 'N1', elapsed: 'E1' }],
        ['schedule.workerSilent', { name: 'N1', minutes: 45 }],
        ['schedule.workerUnreported', { name: 'N1', elapsed: 'E1' }],
        ['schedule.workerResumed', { name: 'N1' }],
        ['schedule.checkRecovered', { name: 'N1' }],
        ['schedule.fired', { name: 'N1', schedule: 'S1', missedNote: '' }],
      ] as const) {
        const out = t(code, vars);
        assert.ok(!/[{}]/.test(out), `${locale} ${code}: placeholders not substituted: "${out}"`);
        for (const value of Object.values(vars)) {
          if (value !== '') assert.ok(out.includes(value.toString()), `${locale} ${code} must carry ${value}: "${out}"`);
        }
        assert.ok(!out.includes('$ '), `${locale} ${code}: no command line in a topic sentence`);
      }
    });
  }
});

test('schedule.missedNote substitutes the {time}', () => {
  const out = t('schedule.missedNote', { time: '09:00' });
  assert.ok(out.includes('09:00'), `expected the time in "${out}"`);
  assert.ok(!out.includes('{time}'), `placeholder not substituted: "${out}"`);
});

test('schedule command wrapper keys exist in every locale (S7)', () => {
  assert.ok(
    checkKeyInAllLangs('schedule.forwardPromptTemplate'),
    'schedule.forwardPromptTemplate missing in some locale',
  );
  assert.ok(
    checkKeyInAllLangs('schedule.interviewPromptTemplate'),
    'schedule.interviewPromptTemplate missing in some locale',
  );
});

test('schedule.forwardPromptTemplate: English instructions, per-locale reply language (agent-facing)', () => {
  // These wrap the user request as an instruction the AGENT reads, never the
  // user. The instructions stay English in both catalogs, but the TARGET
  // reply language is baked per locale — on a fresh session the locale is
  // the only reliable user-language signal (live 2026-06-06: "in their
  // language" made the agent ask in English). `getKeyInLang` reads each
  // catalog directly (the active-lang `t` can't compare the other locale).
  const ru = getKeyInLang('ru', 'schedule.forwardPromptTemplate');
  const en = getKeyInLang('en', 'schedule.forwardPromptTemplate');
  assert.ok(ru && en, 'forward template missing in a catalog');
  assert.ok(ru.includes('IN RUSSIAN'), `ru catalog must direct replies to Russian: "${ru}"`);
  assert.ok(en.includes('IN ENGLISH'), `en catalog must direct replies to English: "${en}"`);
  // It must name the MCP tools so the agent knows how to act.
  assert.ok(ru.includes('schedule_create') && en.includes('schedule_create'));
});

test('schedule.interviewPromptTemplate: English instructions, per-locale reply language (agent-facing)', () => {
  const ru = getKeyInLang('ru', 'schedule.interviewPromptTemplate');
  const en = getKeyInLang('en', 'schedule.interviewPromptTemplate');
  assert.ok(ru && en, 'interview template missing in a catalog');
  assert.ok(ru.includes('IN RUSSIAN'), `ru catalog must direct the interview to Russian: "${ru}"`);
  assert.ok(en.includes('IN ENGLISH'), `en catalog must direct the interview to English: "${en}"`);
  assert.ok(ru.includes('schedule_create') && en.includes('schedule_create'));
});

test('schedule.forwardPromptTemplate substitutes {text} verbatim (markdown + quotes preserved)', () => {
  // The wrapper rides every /schedule <text> call — a request containing
  // markdown / quotes / braces must survive substitution untouched so the
  // agent sees exactly what the user typed (no escaping, single regex pass).
  const request = 'remind me to ship **release** and say "done" at 9am `daily`';
  const out = t('schedule.forwardPromptTemplate', { text: request });
  assert.ok(out.includes(request), `expected the verbatim request in "${out}"`);
  assert.ok(!out.includes('{text}'), `placeholder not substituted: "${out}"`);
});

test('the reminder fire key moved into the plural namespace (the old one is retired)', () => {
  // `reminder.fired` → `reminders.fired`, so the fire announcement shares the
  // namespace with every other `/reminders` string. A lingering orphan would be
  // dead weight that the next reader mistakes for the live key.
  assert.ok(checkKeyInAllLangs('reminders.fired'), 'reminders.fired missing in some locale');
  assert.ok(!checkKeyInAllLangs('reminder.fired'), 'the retired reminder.fired key is still present');
});

test('reminders.fired substitutes text/schedule and an empty missedNote on-time', () => {
  const out = t('reminders.fired', {
    text: 'Take the pills',
    schedule: 'every day at 09:00',
    missedNote: '',
  });
  assert.ok(out.includes('Take the pills'), `expected the reminder text in "${out}"`);
  assert.ok(out.includes('every day at 09:00'), `expected the schedule text in "${out}"`);
  assert.ok(!out.includes('{'), `placeholders not substituted: "${out}"`);
});

test('every /reminders key exists in every locale', () => {
  // The `/reminders` screens are ALL buttons, and `getKeyInLang` has no per-key en
  // fallback — a locale missing one of these renders a dead caption (or the bare
  // last code segment) on a button the operator has to tap.
  for (const code of [
    // fire announcement
    'reminders.fired',
    // localized schedule wording (one per descriptor kind)
    'reminders.scheduleDaily',
    'reminders.scheduleWeekdays',
    'reminders.scheduleWeekly',
    'reminders.scheduleMonthly',
    'reminders.scheduleOnce',
    'reminders.scheduleRaw',
    // next run
    'reminders.nextRunToday',
    'reminders.nextRunTomorrow',
    'reminders.nextRunOnDate',
    'reminders.nextRunNone',
    // hub
    'reminders.hubTitle',
    'reminders.hubEmptyLine',
    'reminders.hubActiveLine',
    'reminders.hubLimitLine',
    'reminders.addButton',
    'reminders.listButton',
    'reminders.closeButton',
    'reminders.closedNotice',
    // list
    'reminders.listTitle',
    'reminders.listPageLine',
    'reminders.listRow',
    'reminders.listPrevButton',
    'reminders.listNextButton',
    'reminders.listBackToHubButton',
    // card + created
    'reminders.cardTitle',
    'reminders.cardWhen',
    'reminders.cardText',
    'reminders.cardNext',
    'reminders.cardDeleteButton',
    'reminders.cardBackToListButton',
    'reminders.createdTitle',
    'reminders.doneListButton',
    // wizard chrome + running summary
    'reminders.wizardTitle',
    'reminders.pickRepeat',
    'reminders.pickDate',
    'reminders.pickWeekday',
    'reminders.pickDayOfMonth',
    'reminders.pickTime',
    'reminders.pickText',
    // wizard steps
    'reminders.stepRepeatQuestion',
    'reminders.stepDateQuestion',
    'reminders.stepDateGridQuestion',
    'reminders.stepWeekdayQuestion',
    'reminders.stepDayOfMonthQuestion',
    'reminders.stepDayOfMonthGridQuestion',
    'reminders.stepTimeQuestion',
    'reminders.stepHourQuestion',
    'reminders.stepMinuteQuestion',
    'reminders.stepTextQuestion',
    // wizard buttons
    'reminders.repeatOnceButton',
    'reminders.repeatDailyButton',
    'reminders.repeatWeekdaysButton',
    'reminders.repeatWeeklyButton',
    'reminders.repeatMonthlyButton',
    'reminders.dateTodayButton',
    'reminders.dateTomorrowButton',
    'reminders.dateOtherButton',
    'reminders.dayOfMonthOtherButton',
    'reminders.timeOtherButton',
    'reminders.backButton',
    'reminders.cancelButton',
    'reminders.weekdayMondayButton',
    'reminders.weekdayTuesdayButton',
    'reminders.weekdayWednesdayButton',
    'reminders.weekdayThursdayButton',
    'reminders.weekdayFridayButton',
    'reminders.weekdaySaturdayButton',
    'reminders.weekdaySundayButton',
    // outcomes
    'reminders.errorPastTime',
    'reminders.errorInvalidDate',
    'reminders.errorInvalidTime',
    'reminders.errorTextTooLong',
    'reminders.cancelledNotice',
    'reminders.expiredNotice',
    'reminders.capReachedNotice',
    // callback answers
    'reminders.wizardExpiredCbAnswer',
    'reminders.deletedCbAnswer',
    'reminders.deleteGoneCbAnswer',
    'reminders.cardExpiredCbAnswer',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('the reminders.* keys that carry a value substitute it in every locale', () => {
  // Each of these is read by an operator deciding something ("is this the day I
  // meant?"), so a locale that dropped its placeholder would render a line that
  // states nothing.
  const substitutions: Record<string, Record<string, string | number>> = {
    'reminders.scheduleDaily': { time: '09:00' },
    'reminders.scheduleWeekdays': { time: '09:00' },
    'reminders.scheduleWeekly': { weekday: 'Sun', time: '18:00' },
    'reminders.scheduleMonthly': { dayOfMonth: 5, time: '12:00' },
    'reminders.scheduleOnce': { date: '2026-06-07', time: '21:00' },
    'reminders.scheduleRaw': { text: '*/7 * * * *' },
    'reminders.nextRunToday': { time: '21:00' },
    'reminders.nextRunTomorrow': { time: '09:00' },
    'reminders.nextRunOnDate': { date: '2026-06-20', time: '12:30' },
    'reminders.hubActiveLine': { count: 3 },
    'reminders.hubLimitLine': { count: 30, limit: 30 },
    'reminders.listButton': { count: 3 },
    'reminders.listTitle': { count: 3 },
    'reminders.listPageLine': { page: 2, total: 4 },
    'reminders.listRow': { name: 'Pills', schedule: 'every day at 09:00' },
    'reminders.cardTitle': { name: 'Pills' },
    'reminders.cardWhen': { schedule: 'every day at 09:00' },
    'reminders.cardText': { text: 'Take the pills' },
    'reminders.cardNext': { next: 'today at 09:00' },
    'reminders.pickRepeat': { value: 'Every day' },
    'reminders.pickDate': { value: '2026-06-07' },
    'reminders.pickWeekday': { value: 'Sun' },
    'reminders.pickDayOfMonth': { value: 5 },
    'reminders.pickTime': { value: '21:00' },
    'reminders.pickText': { value: 'Take the pills' },
    'reminders.stepMinuteQuestion': { hour: '21' },
    'reminders.capReachedNotice': { limit: 30 },
    // The rejection has to NAME the bound it refused, or the operator retries blind.
    'reminders.errorTextTooLong': { limit: reminderTextMaxLength },
  };
  for (const locale of localeCodes) {
    for (const [code, vars] of Object.entries(substitutions)) {
      const out = runWithLocale(locale, () => t(code, vars));
      assert.ok(out.length > 0, `${code} empty in ${locale}`);
      assert.ok(!/\{[a-zA-Z]+\}/.test(out), `${code} in ${locale} left a placeholder: "${out}"`);
      for (const value of Object.values(vars)) {
        assert.ok(
          out.includes(value.toString()),
          `${code} in ${locale} dropped "${value}": "${out}"`,
        );
      }
    }
  }
});

test('reminders.wizardExpiredCbAnswer names /reminders literally in every locale', () => {
  // The answer is the ONLY thing a stale tap produces, so it has to say how to get
  // a fresh wizard. The command name is typed, not translated.
  for (const locale of localeCodes) {
    const out = runWithLocale(locale, () => t('reminders.wizardExpiredCbAnswer'));
    assert.ok(out.includes('/reminders'), `expected "/reminders" in ${locale}: "${out}"`);
  }
});

test('startup readiness status keys exist in every locale', () => {
  for (const code of [
    'startup.ready',
    'startup.header_not_ready',
    'startup.item.create_group',
    'startup.item.grant_admin',
    'startup.item.bind_topic',
    'startup.item.install_agent',
    'startup.item.optional_groq',
    'startup.item.optional_owner',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('in Russian a topic of the bot is «топик» everywhere; «тема» stays in the names of Telegram\'s own settings and lines', () => {
  const telegramWordKeys = ['topic.dmUnsupported', 'topicStatus.manageTopicsRightHintText', 'topicStatus.lineDeletionHintText', 'startup.ready', 'startup.item.create_group'];
  const topicWord = /(?<![а-яё])тем(а|ы|е|у|ой|ам|ах|ами)?(?![а-яё])/i;
  assert.deepEqual(Object.entries(ruDict).filter(([, text]) => topicWord.test(text)).map(([name]) => name).filter((name) => !telegramWordKeys.includes(name)), []);
});

test('the line under /sessions puts the comma Russian and Ukrainian need before «чтобы» / «щоб»', () => {
  assert.equal(runWithLocale('ru', () => t('session.list_footer', { numbers: '1' })), 'Отправь 1, чтобы возобновить · 0 для выхода');
  assert.equal(runWithLocale('uk', () => t('session.list_footer', { numbers: '1–3' })), 'Надішли 1–3, щоб відновити · 0 для виходу');
});

test('a bot with no folder bound yet points at both ways to start: an agent in General, or a topic of its own', () => {
  for (const locale of localeCodes) {
    for (const code of ['startup.item.bind_topic', 'list.empty'] as const) {
      const out = runWithLocale(locale, () => t(code));
      for (const hint of ['General', '/claude', '/opencode', '/bind']) {
        assert.ok(out.includes(hint), `expected "${hint}" in ${locale} ${code}: "${out}"`);
      }
    }
  }
});

test('the voice setup hints point at /stt (and the broken-file notice at stt.json) in every locale', () => {
  for (const locale of localeCodes) {
    for (const code of ['voice.no_api_key', 'startup.item.optional_groq', 'voice.config_invalid'] as const) {
      const out = runWithLocale(locale, () => t(code));
      assert.ok(out.includes('/stt'), `expected "/stt" in ${locale} ${code}: "${out}"`);
    }
    const brokenFile = runWithLocale(locale, () => t('voice.config_invalid'));
    assert.ok(brokenFile.includes('stt.json'), `expected "stt.json" in ${locale}: "${brokenFile}"`);
    for (const code of ['voice.no_api_key', 'startup.item.optional_groq'] as const) {
      const out = runWithLocale(locale, () => t(code));
      assert.ok(!out.includes('GROQ_API_KEY'), `${locale} ${code} still points at the retired env key: "${out}"`);
    }
  }
});

test('the local engine install progress strings exist in every locale and keep their placeholders', () => {
  const expectedPlaceholders: Record<string, string[]> = {
    'stt.install.header': ['{elapsed}'],
    'stt.install.creatingEnvironment': [],
    'stt.install.installingPackages': [],
    'stt.install.downloadingModel': ['{progress}'],
    'stt.install.checking': [],
    'stt.install.done': [],
    'stt.install.failed': ['{error}'],
  };
  for (const [code, placeholders] of Object.entries(expectedPlaceholders)) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
    for (const locale of localeCodes) {
      const raw = runWithLocale(locale, () => t(code));
      for (const placeholder of placeholders) {
        assert.ok(raw.includes(placeholder), `${locale} ${code} lost ${placeholder}: "${raw}"`);
      }
    }
  }
});

test('every stt.* string exists in every locale with the same placeholders and line count as English', () => {
  const placeholdersOf = (text: string): string[] => (text.match(/\{\w+\}/g) ?? []).sort();
  const sttCodes = Object.keys(enDict).filter((code) => code.startsWith('stt.'));
  assert.ok(sttCodes.length > 80, `expected the /stt catalogue, found ${sttCodes.length} keys`);
  for (const code of sttCodes) {
    for (const locale of localeCodes) {
      const text = getKeyInLang(locale, code);
      assert.ok(text !== undefined, `${locale} is missing ${code}`);
      assert.deepEqual(placeholdersOf(text), placeholdersOf(enDict[code]), `${locale} ${code}: placeholders differ`);
      assert.equal(text.split('\n').length, enDict[code].split('\n').length, `${locale} ${code}: line count differs`);
    }
  }
});

test('every stt.* key the /stt code asks for exists in English — literals and the dynamic families', () => {
  const sources = ['stt/sttScreenPlan.ts', 'connectors/telegram/commands/stt.ts', 'stt/sttInstallReporter.ts', 'stt/sttSidecarOwner.ts']
    .map((file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8'))
    .join('\n');
  const literals = new Set([...sources.matchAll(/'(stt\.[A-Za-z.]+[A-Za-z])'/g)].map((match) => match[1]));
  literals.delete('stt.json');
  assert.ok(literals.size > 60);
  for (const code of literals) assert.ok(code in enDict, `${code} is used but not defined`);
  const families: Record<string, readonly string[]> = {
    'stt.card.problem.': ['disabled', 'languageNotSupported', 'missingKey', 'missingUrl'],
    'stt.engineState.': ['running', 'stopped', 'installing', 'paused', 'noOwner', 'notInstalled'],
    'stt.input.': ['invalidUrl', 'invalidKey', 'urlHasCredentials'],
    'stt.install.': ['creatingEnvironment', 'installingPackages', 'downloadingModel', 'checking'],
  };
  for (const [prefix, names] of Object.entries(families)) {
    for (const name of names) assert.ok(`${prefix}${name}` in enDict, `${prefix}${name} is missing`);
  }
});

test('startup.item.grant_admin substitutes the {missing} rights list', () => {
  const out = t('startup.item.grant_admin', { missing: 'Manage Topics, Pin Messages' });
  assert.ok(out.includes('Manage Topics, Pin Messages'), `expected the rights in "${out}"`);
  assert.ok(!out.includes('{missing}'), `placeholder not substituted: "${out}"`);
});

test('thinking (/thinking) keys exist in every locale (S2)', () => {
  for (const code of [
    'thinking.live',
    'thinking.thoughtForSeconds',
    'thinking.choose',
    'thinking.set_success',
    'thinking.invalid_mode',
    'thinking.mode.minimal',
    'thinking.mode.short',
    'thinking.mode.full',
    'cb.thinking_set',
    'cb.thinking_error',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('thinking.live is the static ••• indicator in every locale (locked decision, S3)', () => {
  // Plan 2026-06-27: the live working cue is the STATIC three-bullet glyph —
  // no animation, no "thinking"/"думаю" word, identical across locales. The
  // native Telegram typing action stays the animated cue.
  for (const lang of localeCodes) {
    assert.equal(getKeyInLang(lang, 'thinking.live'), '•••', `thinking.live must be ••• in ${lang}`);
  }
});

test('unified display-mode label keys exist in every locale (S1)', () => {
  // One label per unified mode per command group — the pickers of /thinking,
  // /tool_results, /subagent and the /verbosity umbrella all render
  // minimal|short|full buttons.
  for (const group of ['thinking', 'toolResults', 'subagent', 'verbosity']) {
    for (const mode of ['minimal', 'short', 'full']) {
      const code = `${group}.mode.${mode}`;
      assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
    }
  }
});

test('verbosity (/verbosity umbrella) keys exist in every locale (S2)', () => {
  for (const code of [
    'verbosity.title',
    'verbosity.titleGeneral',
    'verbosity.detailLine',
    'topicSetting.sourceGeneral',
    'topicSetting.sourceTopic',
    'topicSetting.valueWithSource',
    'topicSetting.generalNote',
    'topicSetting.generalSetNote',
    'topicSetting.allSameAsGeneralButton',
    'topicSetting.sameAsGeneralButton',
    'cb.topic_setting_same',
    'thinking.chooseGeneral',
    'toolResults.chooseGeneral',
    'subagent.chooseGeneral',
    'verbosity.set_success',
    'verbosity.invalid_mode',
    'verbosity.custom',
    'cb.verbosity_set',
    'cb.verbosity_error',
  ]) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
  }
});

test('verbosity.custom substitutes all three per-pref placeholders (mixed state)', () => {
  const out = t('verbosity.custom', {
    thinking: 'кратко',
    toolResults: 'минимум',
    subagent: 'подробно',
  });
  assert.ok(out.includes('кратко') && out.includes('минимум') && out.includes('подробно'),
    `expected all three values in "${out}"`);
  assert.ok(!out.includes('{'), `placeholders not substituted: "${out}"`);
});

test('thinking.thoughtForSeconds substitutes the {seconds} count', () => {
  const out = t('thinking.thoughtForSeconds', { seconds: 12 });
  assert.ok(out.includes('12'), `expected the seconds in "${out}"`);
  assert.ok(!out.includes('{seconds}'), `placeholder not substituted: "${out}"`);
});

test('t falls back to last code segment for unknown key', () => {
  const out = t('nonexistent.key.path');
  assert.equal(out, 'path');
});

test('t returns plain message when no placeholders', () => {
  const out = t('access.denied');
  assert.ok(out.length > 0);
  assert.ok(!out.includes('{'));
});

test('t handles repeated {name} occurrences (each replaced)', () => {
  // No production key uses the same placeholder twice today, but the
  // regex builder is `new RegExp(..., 'g')` which is the behaviour we
  // want to lock in. Synthetic check via direct substitution on a key
  // that does use a placeholder: substitute the value, then count.
  const value = 'X';
  const out = t('cb.binding_to', { subdir: value });
  // We can't synthesise a multi-occurrence key without writing to the
  // dict, so we content-assert: result contains the substituted value
  // at least once and contains zero literal `{subdir}` placeholders.
  assert.ok(out.includes(value));
  assert.ok(!out.includes('{subdir}'));
});

// ── multi-locale tests (12 locales: en, de, fr, es, pt, ru, zh, ja, hi, uz, ka, uk) ──

test('localeCodes lists all 12 supported locales', () => {
  assert.equal(localeCodes.length, 12, `expected 12 locales, got ${localeCodes.length}`);
  assert.ok(localeCodes.includes('en'));
  assert.ok(localeCodes.includes('ru'));
  assert.ok(localeCodes.includes('de'));
  assert.ok(localeCodes.includes('fr'));
  assert.ok(localeCodes.includes('es'));
  assert.ok(localeCodes.includes('pt'));
  assert.ok(localeCodes.includes('zh'));
  assert.ok(localeCodes.includes('ja'));
  assert.ok(localeCodes.includes('hi'));
  assert.ok(localeCodes.includes('uz'));
  assert.ok(localeCodes.includes('ka'));
  assert.ok(localeCodes.includes('uk'));
});

test('every locale has full key parity with en (no missing keys)', () => {
  // en is the canonical reference — every other locale must have the same set
  // of keys. A missing key would silently fall back to en at runtime, but the
  // locked decision is FULL parity for the generated locales.
  const enKeys = Object.keys(enDict);
  assert.ok(enKeys.length >= 250, `en key count suspiciously low: ${enKeys.length}`);

  for (const loc of localeCodes) {
    for (const key of enKeys) {
      const val = getKeyInLang(loc as Locale, key);
      assert.ok(val !== undefined, `key "${key}" missing in locale "${loc}"`);
    }
  }
  // Also verify checkKeyInAllLangs is true for every en key
  for (const key of enKeys) {
    assert.ok(checkKeyInAllLangs(key), `checkKeyInAllLangs failed for "${key}"`);
  }
  // Verify no retired keys are present in ANY locale
  for (const code of [
    'new.in_topic', 'new.usage', 'new.created', 'new.created_unbound', 'new.failed', 'new.bind_failed',
    // /language status no longer shows the Telegram-profile / source labels.
    'language.telegram_unknown',
    'language.source.override', 'language.source.telegram',
    'language.source.storedTelegram', 'language.source.fallback',
  ]) {
    assert.ok(!checkKeyInAllLangs(code), `retired key still present: ${code}`);
  }
});

test('every locale has the same key count as en (full parity)', () => {
  const enKeys = Object.keys(enDict);
  assert.ok(enKeys.length >= 250, `en key count suspiciously low: ${enKeys.length}`);
  for (const loc of localeCodes) {
    let count = 0;
    for (const key of enKeys) {
      if (getKeyInLang(loc as Locale, key) !== undefined) count++;
    }
    assert.equal(count, enKeys.length, `locale "${loc}" has ${count} keys, expected ${enKeys.length}`);
  }
});

test('agent-facing template reply-language directive varies per locale', () => {
  // The schedule.forwardPromptTemplate keeps English instructions but bakes
  // the TARGET reply language per locale. Each locale must carry a distinct
  // "IN <LANGUAGE>" directive (or the existing ru/en ones).
  for (const loc of localeCodes) {
    const fwd = getKeyInLang(loc as Locale, 'schedule.forwardPromptTemplate');
    const ivw = getKeyInLang(loc as Locale, 'schedule.interviewPromptTemplate');
    assert.ok(fwd, `forwardPromptTemplate missing in ${loc}`);
    assert.ok(ivw, `interviewPromptTemplate missing in ${loc}`);
    const expected = expectedReplyLang[loc];
    assert.ok(expected, `no expected reply-lang for ${loc}`);
    assert.ok(fwd.includes(expected), `${loc} forwardPromptTemplate must contain "${expected}": "${fwd}"`);
    assert.ok(ivw.includes(expected), `${loc} interviewPromptTemplate must contain "${expected}": "${ivw}"`);
    // The instructions stay English in every locale
    assert.ok(fwd.includes('schedule_create'), `${loc} must name the MCP tool`);
    assert.ok(ivw.includes('schedule_create'), `${loc} must name the MCP tool`);
  }
});

test('apiRetry.continueNudge is translated per locale (agent-facing nudge)', () => {
  // The continueNudge is agent-facing — it tells the agent to resume. It must
  // be in the locale's language (mirroring the schedule template rule).
  for (const loc of localeCodes) {
    const nudge = getKeyInLang(loc as Locale, 'apiRetry.continueNudge');
    assert.ok(nudge, `continueNudge missing in ${loc}`);
    assert.ok(nudge.length > 5, `${loc} continueNudge suspiciously short: "${nudge}"`);
  }
  // Spot-check: en and ru have known values
  assert.equal(getKeyInLang('en' as Locale, 'apiRetry.continueNudge'), 'Continue from where you left off.');
  assert.equal(getKeyInLang('ru' as Locale, 'apiRetry.continueNudge'), 'Продолжай с того места, где ты остановился.');
});

test('the schedule templates carry the {timeNote} placeholder in every locale', () => {
  // The note is what gives the agent an absolute clock. A locale that lost the
  // placeholder would send its users back to the old failure mode: "tomorrow at
  // 9" resolved against whatever the model assumed rather than the operator's
  // zone. Also asserts the note itself substitutes cleanly.
  for (const loc of localeCodes) {
    for (const key of ['schedule.forwardPromptTemplate', 'schedule.interviewPromptTemplate']) {
      const template = getKeyInLang(loc as Locale, key);
      assert.ok(template, `${key} missing in ${loc}`);
      assert.ok(template.includes('{timeNote}'), `${key} in ${loc} lost {timeNote}: "${template}"`);
    }
    const note = runWithLocale(loc as Locale, () =>
      t('schedule.currentTimeNote', { now: '2026-09-14 18:42 (+03:00)', zone: 'Europe/Moscow' }),
    );
    assert.ok(note.includes('2026-09-14 18:42 (+03:00)'), `${loc} note lost the instant: "${note}"`);
    assert.ok(note.includes('Europe/Moscow'), `${loc} note lost the zone: "${note}"`);
    assert.ok(!note.includes('{'), `${loc} note has an unsubstituted placeholder: "${note}"`);
  }
});

test('the timezone.* strings substitute their placeholders in every locale', () => {
  // Every one of these is read by an operator making a decision ("is this the
  // zone I meant?"), so a locale that dropped {zone} or {now} would render a
  // confirmation that confirms nothing.
  const substitutions: Record<string, Record<string, string | number>> = {
    'timezone.status': { zone: 'Europe/Moscow', now: '18:42 (+03:00)' },
    'timezone.set_success': { zone: 'Europe/Moscow', now: '18:42 (+03:00)', count: 3 },
    'timezone.auto_success': { zone: 'UTC', now: '15:42 (+00:00)', count: 0 },
    'timezone.invalid': { zone: 'Bogus/Zone' },
    'timezone.picker_regions': { zone: 'Europe/Moscow', now: '2026-09-14 18:42 (+03:00)' },
    'timezone.picker_zones': { region: 'Europe', page: 2, total: 6 },
  };
  for (const loc of localeCodes) {
    for (const [key, vars] of Object.entries(substitutions)) {
      const out = runWithLocale(loc as Locale, () => t(key, vars));
      assert.ok(out.length > 0, `${key} empty in ${loc}`);
      assert.ok(!/\{[a-zA-Z]+\}/.test(out), `${key} in ${loc} has an unsubstituted placeholder: "${out}"`);
      for (const value of Object.values(vars)) {
        assert.ok(
          out.includes(String(value)),
          `${key} in ${loc} dropped the value "${value}": "${out}"`,
        );
      }
    }
    // These two take no variables but must still say something.
    for (const key of ['timezone.usage', 'timezone.fixed_offset_warning', 'timezone.picker_expired']) {
      const out = getKeyInLang(loc as Locale, key);
      assert.ok(out && out.length > 5, `${key} missing or suspiciously short in ${loc}`);
    }
    // The command name is typed, not translated.
    assert.ok(
      getKeyInLang(loc as Locale, 'timezone.usage')?.includes('/timezone'),
      `timezone.usage in ${loc} must name /timezone literally`,
    );
  }
});

test('the General-only refusal names /quitall in every locale: a hyphen ends a Telegram command, so /quit-all would run /quit', () => {
  for (const locale of localeCodes) {
    const text = getKeyInLang(locale, 'quit_all.general_only');
    assert.match(text ?? '', /(^|\s)\/quitall\s/, `quit_all.general_only in ${locale} must name /quitall literally`);
    assert.ok(!text?.includes('/quit-all'), `quit_all.general_only in ${locale} must not name the hyphenated spelling`);
  }
});

test('the /runners keys exist in every locale and keep their placeholders', () => {
  const placeholdersByKey: Record<string, string[]> = {
    'runners.title': [],
    'runners.pairButton': [],
    'runners.pauseButton': ['{name}'],
    'runners.resumeButton': ['{name}'],
    'runners.removeButton': ['{name}'],
    'runners.statusOffline': ['{time}'],
    'runners.hardwareLine': ['{cpu}', '{ramTotal}', '{ramFree}', '{disk}'],
    'runners.hardwareOldLine': ['{cpu}', '{ramTotal}', '{disk}'],
    'runners.cpuCores': ['{model}', '{cores}'],
    'runners.cpuThreads': ['{model}', '{threads}'],
    'runners.cpuLoad': ['{load}'],
    'runners.jobsLine': ['{running}', '{queued}', '{projects}'],
    'runners.capabilitiesLine': ['{list}'],
    'runners.capabilityNo': ['{name}'],
    'runners.capabilityNoWhy': ['{name}', '{detail}'],
    'runners.pendingCodeLine': ['{time}'],
    'runners.pendingCodesLine': ['{count}', '{time}'],
    'runners.pageLine': ['{page}', '{pages}'],
    'runners.pagePreviousButton': [],
    'runners.pageNextButton': [],
    'runners.removeConfirmText': ['{name}'],
    'runners.addressFound': ['{address}'],
    'runners.addressUseButton': ['{address}'],
    'runners.addressRejected': ['{reason}', '/runners'],
    'runners.addressNote': ['{note}'],
    'runners.generalOnlyText': ['/runners'],
    'runners.pairingIntro': ['{minutes}', '{account}'],
    'runners.pairedText': ['{name}', '{time}'],
    'runners.closedText': [],
    'runners.pairFailedText': ['{reason}'],
    'runners.pairLineTooLongReasonText': ['{length}', '{limit}', '{address}'],
    'runners.registryErrorText': ['{reason}'],
  };
  for (const [code, placeholders] of Object.entries(placeholdersByKey)) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
    for (const locale of localeCodes) {
      const template = getKeyInLang(locale, code) ?? '';
      for (const placeholder of placeholders) assert.ok(template.includes(placeholder), `${code} in ${locale} lost ${placeholder}`);
    }
  }
});

test('the status line of a passing check: its keys exist in every locale, keep their placeholders, and the whole line renders', () => {
  const placeholdersByKey: Record<string, string[]> = {
    'schedule.statusLineText': ['{name}', '{elapsed}', '{activity}'],
    'schedule.statusLineActivity': ['{activity}'],
    'schedule.statusElapsedMinutes': ['{minutes}'],
    'schedule.statusElapsedHours': ['{hours}', '{minutes}'],
  };
  for (const [code, placeholders] of Object.entries(placeholdersByKey)) {
    assert.ok(checkKeyInAllLangs(code), `${code} missing in some locale`);
    for (const locale of localeCodes) {
      const template = getKeyInLang(locale, code) ?? '';
      for (const placeholder of placeholders) assert.ok(template.includes(placeholder), `${code} in ${locale} lost ${placeholder}`);
    }
  }
  const minutesPerHour = 60;
  const msPerMinute = 60_000;
  for (const locale of localeCodes) {
    const line = runWithLocale(locale, () => buildCheckStatusLine({ name: 'watch builder S2', elapsedMs: (minutesPerHour + 15) * msPerMinute, activity: 'Edit: a.ts' }));
    assert.ok(line.startsWith('⏳ builder S2'), `${locale}: "${line}"`);
    assert.ok(line.includes('Edit: a.ts'), `${locale} lost the activity: "${line}"`);
    assert.ok(line.includes('15'), `${locale} lost the minutes: "${line}"`);
    assert.ok(!line.includes('{'), `placeholder not substituted in ${locale}: "${line}"`);
  }
});

test('the schedule sentences are typographically sound: German quotes are paired, Chinese keeps no Latin «worker», the first person of the approved wording stays', () => {
  const quotedKeys = ['schedule.checkFired', 'schedule.workerFinished', 'schedule.workerSilent', 'schedule.workerUnreported', 'schedule.workerResumed', 'schedule.checkRecovered'];
  for (const key of quotedKeys) {
    const german = runWithLocale('de', () => t(key, { name: 'N1', elapsed: 'E1', minutes: 45 }));
    assert.ok(german.includes('„N1“'), `de ${key} pairs „…“: "${german}"`);
    const chinese = runWithLocale('zh', () => t(key, { name: 'N1', elapsed: 'E1', minutes: 45 }));
    assert.ok(!/worker/i.test(chinese), `zh ${key} must not leave a Latin word in the sentence: "${chinese}"`);
  }
  // The topic hears one voice — the bot's and the agent's — so the wording that says what happens next is in the first person.
  assert.equal(runWithLocale('en', () => t('schedule.workerFinished', { name: 'N1', elapsed: 'E1' })), '✅ Worker "N1" finished (E1).');
  assert.equal(runWithLocale('ru', () => t('schedule.workerFinished', { name: 'N1', elapsed: 'E1' })), '✅ Воркер «N1» завершил работу (E1).');
  // The finished notice says who and how long, nothing after it (the owner dropped «Reading the result.»): only the closing bracket and a full stop follow the time.
  for (const locale of localeCodes) {
    const finished = runWithLocale(locale, () => t('schedule.workerFinished', { name: 'N1', elapsed: 'E1' }));
    const tail = finished.slice(finished.indexOf('E1') + 'E1'.length);
    assert.ok(tail.length <= 2, `${locale} schedule.workerFinished ends at the time: "${finished}"`);
  }
  assert.equal(runWithLocale('en', () => t('schedule.workerUnreported', { name: 'N1', elapsed: 'E1' })), '⚠️ Worker "N1" has been running E1 without a report. Checking on it.');
  assert.equal(runWithLocale('ru', () => t('schedule.workerUnreported', { name: 'N1', elapsed: 'E1' })), '⚠️ Воркер «N1» работает уже E1 без отчёта. Смотрю, что с ним.');
});

test('the «Bot skills» screen texts no longer call the bot\'s skill «the manager» in any locale: it is an orchestration add-on to the session\'s own manager skill, with a fallback delivery loop beside it', () => {
  // The word for «manager» of each locale (what the screens said before the bot's manager skill became `charness-orchestration`).
  const managerWordByLocale: Record<Locale, RegExp> = {
    en: /manager/i,
    ru: /менеджер/i,
    uk: /менеджер/i,
    de: /manager/i,
    es: /gestor/i,
    fr: /gestionnaire/i,
    pt: /gestor/i,
    ja: /マネージャー/,
    zh: /管理者/,
    hi: /मैनेजर/,
    ka: /მენეჯერ/,
    uz: /menejer/i,
  };
  const botSkillsKeys = Object.keys(enDict).filter((key) => key.startsWith('botSkills.'));
  assert.ok(botSkillsKeys.includes('botSkills.explanationText') && botSkillsKeys.includes('botSkills.openCodeTopicNote'));
  for (const locale of localeCodes) {
    for (const key of botSkillsKeys) {
      const text = runWithLocale(locale, () => t(key as keyof typeof enDict));
      assert.doesNotMatch(text, managerWordByLocale[locale], `${locale} ${key}: "${text}"`);
    }
  }
  assert.equal(
    runWithLocale('en', () => t('botSkills.explanationText')),
    'The skills Charness gives its agents (an add-on for orchestrating workers with the bot\'s tools, a fallback delivery loop and the two worker-delegation skills) and the hint in the bot\'s instructions to load the add-on.',
    'four skills ship, not three, and the hint loads the add-on',
  );
  assert.match(runWithLocale('en', () => t('botSkills.openCodeTopicNote')), /this switch only changes the hint to load the orchestration add-on, and only when the OpenCode server next restarts/);
});

test('all locales have the compaction picker labels and preserve their placeholders', () => {
  for (const [code, english] of Object.entries(enDict)) {
    if (!code.startsWith('compactOnIdle.')) continue;
    for (const locale of localeCodes) {
      const text = getKeyInLang(locale, code);
      assert.ok(text, `${locale}: ${code}`);
      assert.deepEqual(text.match(/\{\w+\}/g)?.sort(), english.match(/\{\w+\}/g)?.sort(), `${locale}: ${code}`);
    }
  }
});

test('the Chinese texts of a tool server\'s request call the agent by one word, and not by the one that also means «proxy»', () => {
  const keys = Object.keys(enDict).filter((key) => key.startsWith('toolRequest.'));
  const texts = keys.map((key) => [key, getKeyInLang('zh', key) ?? ''] as const);
  assert.ok(texts.some(([, text]) => text.includes('智能体')), 'the texts that name the agent are read');
  assert.deepEqual(texts.filter(([, text]) => text.includes('代理')), []);
});

test('Hindi speaks to the user formally («आप») everywhere: no text with the informal «तुम»', () => {
  assert.ok(getKeyInLang('hi', 'agent.stoppedByChangeNote')?.includes('आप'), 'the Hindi texts are read');
  assert.deepEqual(Object.keys(enDict).filter((key) => getKeyInLang('hi', key)?.includes('तुम')), []);
});

/** Words a formal address is told by: an imperative or a verb of the «вы» form, the pronouns themselves. */
const formalWordPatterns = {
  ru: /\p{L}*(?:ите|йте|ьте|ете|ёте)(?:сь)?(?!\p{L})|(?<!\p{L})(?:вы|вас|вам|вами|ваш\p{L}*)(?!\p{L})/giu,
  uk: /\p{L}*(?:іть|їть|йте|ьте|ете|єте|ите|їте|дасте|[бвгґджзклмнпрфхцчшщ]те)(?:ся|сь)?(?!\p{L})|(?<!\p{L})(?:ви|вас|вам|вами|ваш\p{L}*)(?!\p{L})/giu,
};

/** Words that end like a formal verb and are none, each with what it is. A formal word never goes here: the text is reworded. */
const wordsThatOnlyLookFormal: Record<keyof typeof formalWordPatterns, Record<string, string>> = {
  ru: {
    лимите: 'the noun «лимит», prepositional case',
    приоритете: 'the noun «приоритет», prepositional case',
  },
  uk: {
    навіть: 'the particle «even»',
    збоїть: 'the verb «збоїти», «it fails»',
    закрите: 'the participle «closed», neuter',
  },
};

test('Russian and Ukrainian speak to the user informally («ты» / «ти») everywhere: no formal word in any text', () => {
  for (const locale of ['ru', 'uk'] as const) {
    const lookalikes = wordsThatOnlyLookFormal[locale];
    const words = Object.keys(enDict).flatMap((key) => (getKeyInLang(locale, key)?.match(formalWordPatterns[locale]) ?? []).map((word) => ({ key, word: word.toLowerCase() })));
    assert.deepEqual(words.filter(({ word }) => !(word in lookalikes)).map(({ key, word }) => `${key}: ${word}`), [], locale);
    assert.deepEqual(Object.keys(lookalikes).filter((lookalike) => !words.some(({ word }) => word === lookalike)), [], `${locale}: an exception no text needs any more`);
  }
});

/** The second word for a topic and for an account, which the texts do not use beside «топик» / «топік» and «аккаунт» / «акаунт». */
const secondWordPatterns = {
  topic: /(?<!\p{L})(?:тем(?:а|ы|и|і|е|у|ой|ою|ам|ах|ами)?|тематич\p{L}*|тред\p{L}*)(?!\p{L})/giu,
  account: /(?:учётн|обліков)\p{L}* запис\p{L}*/giu,
};
/** Where it is right: a name Telegram itself gives («Темы», its rights and service lines), and an account of the computer. */
const secondWordKeys: Record<keyof typeof secondWordPatterns, readonly string[]> = {
  topic: ['topic.dmUnsupported', 'topicStatus.manageTopicsRightHintText', 'topicStatus.lineDeletionHintText', 'startup.item.create_group'],
  account: ['runners.pairingIntro'],
};

test('Russian and Ukrainian have one word for a topic and one for an account', () => {
  for (const locale of ['ru', 'uk'] as const) {
    for (const word of ['topic', 'account'] as const) {
      const keys = Object.keys(enDict).filter((key) => getKeyInLang(locale, key)?.match(secondWordPatterns[word]) != null);
      assert.deepEqual(keys.sort(), [...secondWordKeys[word]].sort(), `${locale}, ${word}`);
    }
  }
});

test('the check of formal words knows them in each form the texts used', () => {
  const formal = {
    ru: ['Отправьте ещё раз', 'Нажмите кнопку', 'откройте /stt', 'если вы не против', 'в вашем списке', 'Убедитесь', 'вы можете'],
    uk: ['Надішліть ще раз', 'натисніть кнопку', 'відкрийте /stt', 'якщо ви не проти', 'у вашому списку', 'Переконайтеся', 'увійдіть', 'ви можете', 'скасуєте'],
  };
  const informal = {
    ru: ['Отправь ещё раз', 'Нажми кнопку', 'твой список', 'вывод', 'совсем'],
    uk: ['Надішли ще раз', 'натисни кнопку', 'твій список', 'вивід', 'відповідь'],
  };
  for (const locale of ['ru', 'uk'] as const) {
    assert.deepEqual(formal[locale].filter((text) => text.match(formalWordPatterns[locale]) === null), [], `${locale}: missed`);
    assert.deepEqual(informal[locale].filter((text) => text.match(formalWordPatterns[locale]) !== null), [], `${locale}: taken for formal`);
  }
});

test('the hint for a too long own time names the two buttons to tap, «Cancel» first: only it is on the screen then — in every locale', () => {
  for (const locale of localeCodes) {
    const hint = getKeyInLang(locale, 'questionWait.inputTooLong') ?? '';
    const cancel = getKeyInLang(locale, 'typedStep.cancelButton')?.replace('✖️ ', '') ?? '';
    const never = getKeyInLang(locale, 'questionWait.neverButton') ?? '';
    const cancelAt = hint.indexOf(cancel);
    assert.ok(cancel !== '' && never !== '' && cancelAt >= 0 && hint.indexOf(never) > cancelAt, `${locale}: ${hint}`);
  }
});

test('a late sign-in link is answered in plain words and sends the person to /accounts, which every topic has — in every locale', () => {
  for (const locale of localeCodes) {
    const text = getKeyInLang(locale, 'connect.oauth_callback_no_flow') ?? '';
    assert.match(text, /\/accounts/, `${locale}: ${text}`);
    assert.doesNotMatch(text, /OAuth|callback|\/connect/i, `${locale}: ${text}`);
  }
});

test('the bot answers in the language of the chat: no reply of its own is a text written in the code', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
  assert.match(source, /replyToThread\(key, t\('/, 'the replies are read');
  assert.deepEqual(source.match(/replyToThread\(\w+, ['"`](?!\$)[^\n]*/g) ?? [], []);
});

test('the help says of `/question_wait` what it does: when an unanswered question is withdrawn, not how long an agent waits — in every locale', () => {
  const withdrawnWords: Record<Locale, RegExp> = {
    en: /withdrawn/, ru: /снимается/, uk: /знімається/, de: /zurückgezogen/, es: /se retira/, fr: /est retirée/, pt: /é retirada/,
    hi: /वापस/, ja: /取り下げ/, zh: /撤回/, ka: /იხსნება/, uz: /olib tashlanadi/,
  };
  for (const locale of localeCodes) {
    for (const key of ['help.general', 'help.thread_bound']) {
      const line = getKeyInLang(locale, key)?.split('\n').find((candidate) => candidate.startsWith('/question')) ?? '';
      assert.match(line, withdrawnWords[locale], `${locale} ${key}: ${line}`);
    }
  }
});

test('the help, the check of the setup and `/whoami` have no English «binding», in every other language', () => {
  for (const locale of localeCodes.filter((code) => code !== 'en')) {
    const english = Object.keys(enDict).filter((code) => /^(help|doctor|error|whoami)\./.test(code) && /binding/i.test((getKeyInLang(locale, code) ?? '').replace(/\{bindings?\}/g, '')));
    assert.deepEqual(english, [], locale);
  }
});

test('the check of the setup counts in a form that is right for any number, in Russian and Ukrainian', () => {
  const say = (locale: 'ru' | 'uk', code: string, vars: Record<string, string | number>): string => runWithLocale(locale, () => t(code, vars));
  for (const count of [1, 2, 5]) {
    assert.equal(say('ru', 'doctor.workroot_subdirs', { workRoot: '~/w', count }), `\`WORK_ROOT\`: \`~/w\` (подпапок: ${count})`);
    assert.equal(say('uk', 'doctor.workroot_subdirs', { workRoot: '~/w', count }), `\`WORK_ROOT\`: \`~/w\` (підпапок: ${count})`);
    assert.equal(say('ru', 'doctor.state_valid', { bindings: count, active: 1 }), `state.json валиден (привязок: ${count}, активных: 1)`);
    assert.equal(say('uk', 'doctor.state_valid', { bindings: count, active: 1 }), `state.json валідний (прив'язок: ${count}, активних: 1)`);
  }
});

test('what the check says without the right to pin names no stage of the bot\'s own making', () => {
  for (const locale of localeCodes) assert.doesNotMatch(getKeyInLang(locale, 'doctor.pin_hint') ?? '', /7/, locale);
});
