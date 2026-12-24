/**
 * @description An OpenCode 2 form asked in a topic (`utils/openCodeFormFlow.ts`): the question tool's form as the pinned binary
 * emits it (answered by button, by a bare number, by typed custom text — the tool gets the label; unrelated text on a field
 * without `custom` is no answer), a multi-field form (multiselect with labels ≠ values and min/max, string + options, boolean,
 * integer with min/max, string with a pattern, an optional field and Skip, a default, a hidden field, a `when` condition) whose
 * answer carries option VALUES and typed numbers and booleans, an invalid value that keeps the field pending, and an external
 * field.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  applyFormInput,
  buildFormAnswer,
  checkIsFormFieldActive,
  getCurrentFormField,
  getFormFieldView,
  createFormProgress,
  checkIsFormShowable,
  type FormField,
  type FormProgress,
  type FormStep,
} from '../utils/openCodeFormFlow';

/** The question tool's form, as 2.5.1 emits it (`form.created`, recorded through the live harness). */
const questionForm = {
  id: 'frm_q',
  sessionID: 'ses_1',
  title: 'Questions',
  fields: [{
    key: 'q0', title: 'Deploy target', description: 'Where should I deploy?', type: 'string',
    options: [{ value: 'staging', label: 'staging', description: 'test' }, { value: 'prod', label: 'prod', description: 'live' }], custom: true,
  }] satisfies FormField[],
};

function answered(step: FormStep): FormProgress {
  assert.ok(step.kind === 'answered' || step.kind === 'toggled', `expected an answer, got ${JSON.stringify(step)}`);
  return step.progress;
}

describe('the question tool\'s form', () => {
  test('shown as option buttons that also take typed text', () => {
    const progress = createFormProgress(questionForm);
    const view = getFormFieldView(getCurrentFormField(progress)!, progress);
    assert.equal(view.kind, 'options');
    assert.deepEqual(view.kind === 'options' ? view.options.map((option) => `${option.number} ${option.label}`) : [], ['1 staging', '2 prod']);
    assert.equal(view.kind === 'options' ? view.isCustom : false, true);
  });

  test('a button, a bare number and typed text each answer it; the reply carries the value', () => {
    const byButton = applyFormInput(createFormProgress(questionForm), { kind: 'option', index: 1 });
    assert.deepEqual(byButton.kind === 'answered' ? [byButton.isComplete, buildFormAnswer(byButton.progress)] : null, [true, { q0: 'prod' }]);
    const byNumber = applyFormInput(createFormProgress(questionForm), { kind: 'text', text: ' 1 ' });
    assert.deepEqual(buildFormAnswer(answered(byNumber)), { q0: 'staging' });
    const byText = applyFormInput(createFormProgress(questionForm), { kind: 'text', text: 'the canary pool' });
    assert.deepEqual(buildFormAnswer(answered(byText)), { q0: 'the canary pool' });
  });

  test('a number out of range on a custom field is taken as its text; on a field without custom it is no answer', () => {
    assert.deepEqual(buildFormAnswer(answered(applyFormInput(createFormProgress(questionForm), { kind: 'text', text: '7' }))), { q0: '7' });
    const strict = createFormProgress({ ...questionForm, fields: [{ ...questionForm.fields[0], custom: false }] });
    assert.deepEqual(applyFormInput(strict, { kind: 'text', text: 'something unrelated' }), { kind: 'notAnAnswer' });
    assert.deepEqual(applyFormInput(strict, { kind: 'text', text: '7' }), { kind: 'notAnAnswer' });
  });
});

/** A form with every kind of field. */
const richForm = {
  id: 'frm_rich',
  sessionID: 'ses_1',
  title: 'Release',
  fields: [
    { key: 'checks', type: 'multiselect', title: 'Which checks?', options: [{ value: 'u', label: 'unit' }, { value: 'e', label: 'e2e' }, { value: 'l', label: 'lint' }], minItems: 1, maxItems: 2 },
    { key: 'target', type: 'string', options: [{ value: 'stg', label: 'staging' }, { value: 'prd', label: 'prod' }] },
    { key: 'overwrite', type: 'boolean', default: false },
    { key: 'retries', type: 'integer', minimum: 1, maximum: 10, default: 3 },
    { key: 'branch', type: 'string', pattern: '^[a-z0-9-]+$', required: true },
    { key: 'note', type: 'string', required: false },
    { key: 'token', type: 'string', hidden: true, default: 'preset' },
    { key: 'reason', type: 'string', when: [{ key: 'target', op: 'eq', value: 'prd' }] },
  ] satisfies FormField[],
};

describe('a multi-field form', () => {
  test('answered field by field: option values, typed numbers and booleans, Skip, the hidden default, the `when` field', () => {
    let progress = createFormProgress(richForm);
    assert.equal(getCurrentFormField(progress)?.key, 'checks');
    progress = answered(applyFormInput(progress, { kind: 'toggle', index: 0 }));
    progress = answered(applyFormInput(progress, { kind: 'text', text: '3' }));
    const toggles = getFormFieldView(getCurrentFormField(progress)!, progress);
    assert.deepEqual(toggles.kind === 'toggles' ? toggles.options.map((option) => option.isSelected) : [], [true, false, true]);
    progress = answered(applyFormInput(progress, { kind: 'done' }));
    progress = answered(applyFormInput(progress, { kind: 'option', index: 1 }));
    assert.equal(getCurrentFormField(progress)?.key, 'overwrite');
    progress = answered(applyFormInput(progress, { kind: 'boolean', value: true }));
    progress = answered(applyFormInput(progress, { kind: 'text', text: '5' }));
    progress = answered(applyFormInput(progress, { kind: 'text', text: 'release-2' }));
    progress = answered(applyFormInput(progress, { kind: 'skip' }));
    assert.equal(getCurrentFormField(progress)?.key, 'reason', 'the hidden field is never asked; `when` holds (target = prd)');
    const last = applyFormInput(progress, { kind: 'text', text: 'hotfix' });
    assert.equal(last.kind === 'answered' ? last.isComplete : false, true);
    assert.deepEqual(buildFormAnswer(answered(last)), { checks: ['u', 'l'], target: 'prd', overwrite: true, retries: 5, branch: 'release-2', token: 'preset', reason: 'hotfix' });
  });

  test('a `when` that does not hold leaves its field out; an unanswered referenced field makes it false', () => {
    assert.equal(checkIsFormFieldActive(richForm.fields[7], {}), false);
    assert.equal(checkIsFormFieldActive(richForm.fields[7], { target: 'stg' }), false);
    assert.equal(checkIsFormFieldActive({ key: 'x', type: 'string', when: [{ key: 'checks', op: 'eq', value: 'u' }] }, { checks: ['u'] }), true, 'eq on a multiselect: includes');
    assert.equal(checkIsFormFieldActive({ key: 'x', type: 'string', when: [{ key: 'checks', op: 'neq', value: 'u' }] }, { checks: ['e'] }), true);
  });

  test('an invalid value keeps the field pending, with the reason', () => {
    const atChecks = createFormProgress(richForm);
    assert.deepEqual(applyFormInput(atChecks, { kind: 'done' }), { kind: 'invalid', reason: { kind: 'tooFew', minItems: 1 } });
    const three = answered(applyFormInput(answered(applyFormInput(answered(applyFormInput(atChecks, { kind: 'toggle', index: 0 })), { kind: 'toggle', index: 1 })), { kind: 'toggle', index: 2 }));
    assert.deepEqual(applyFormInput(three, { kind: 'done' }), { kind: 'invalid', reason: { kind: 'tooMany', maxItems: 2 } });

    const atRetries: FormProgress = { ...createFormProgress(richForm), answers: { checks: ['u'], target: 'stg', overwrite: false } };
    assert.equal(getCurrentFormField(atRetries)?.key, 'retries');
    assert.deepEqual(applyFormInput(atRetries, { kind: 'text', text: '2.5' }), { kind: 'invalid', reason: { kind: 'notWholeNumber' } });
    assert.deepEqual(applyFormInput(atRetries, { kind: 'text', text: 'eleven' }), { kind: 'invalid', reason: { kind: 'notWholeNumber' } });
    assert.deepEqual(applyFormInput(atRetries, { kind: 'text', text: '11' }), { kind: 'invalid', reason: { kind: 'outOfRange', minimum: 1, maximum: 10 } });
    const view = getFormFieldView(getCurrentFormField(atRetries)!, atRetries);
    assert.deepEqual(view, { kind: 'number', isInteger: true, minimum: 1, maximum: 10, defaultValue: 3, isSkippable: true });

    const atBranch: FormProgress = { ...atRetries, answers: { ...atRetries.answers, retries: 3 } };
    assert.deepEqual(applyFormInput(atBranch, { kind: 'text', text: 'Bad Branch' }), { kind: 'invalid', reason: { kind: 'noMatch' } });
    assert.deepEqual(applyFormInput(atBranch, { kind: 'skip' }), { kind: 'invalid', reason: { kind: 'required' } });
  });

  test('a boolean takes Yes/No and a typed 1 / 2; other text is no answer; a string with options and no custom takes no text', () => {
    const atBoolean: FormProgress = { ...createFormProgress(richForm), answers: { checks: ['u'], target: 'stg' } };
    assert.equal(getFormFieldView(getCurrentFormField(atBoolean)!, atBoolean).kind, 'boolean');
    assert.deepEqual(buildFormAnswer(answered(applyFormInput(atBoolean, { kind: 'text', text: '2' }))).overwrite, false);
    assert.deepEqual(applyFormInput(atBoolean, { kind: 'text', text: 'maybe' }), { kind: 'notAnAnswer' });
    const atTarget: FormProgress = { ...createFormProgress(richForm), answers: { checks: ['u'] } };
    assert.deepEqual(applyFormInput(atTarget, { kind: 'text', text: 'somewhere else' }), { kind: 'notAnAnswer' });
  });

  test('formats: email, uri, date', () => {
    const field = (format: FormField['format']): FormField[] => [{ key: 'f', type: 'string', format }];
    const run = (format: FormField['format'], text: string) => applyFormInput(createFormProgress({ id: 'f', sessionID: 's', fields: field(format) }), { kind: 'text', text }).kind;
    assert.equal(run('email', 'a@b.co'), 'answered');
    assert.equal(run('email', 'not-an-email'), 'invalid');
    assert.equal(run('uri', 'https://example.com/x'), 'answered');
    assert.equal(run('uri', 'example'), 'invalid');
    assert.equal(run('date', '2026-12-23'), 'answered');
    assert.equal(run('date', '23.12.2026'), 'invalid');
  });

  test('every field not marked required can be skipped: the server takes a form without it', () => {
    const skippable = (required: boolean | undefined) => {
      const progress = createFormProgress({ id: 'f', sessionID: 's', fields: [{ key: 'f', type: 'string', required }] });
      return applyFormInput(progress, { kind: 'skip' }).kind;
    };
    assert.equal(skippable(undefined), 'answered');
    assert.equal(skippable(false), 'answered');
    assert.equal(skippable(true), 'invalid');
  });

  test('a pattern is read as the server reads it, and one that takes too long to check refuses the text at once', () => {
    const run = (pattern: string, text: string) => applyFormInput(createFormProgress({ id: 'f', sessionID: 's', fields: [{ key: 'f', type: 'string', pattern }] }), { kind: 'text', text });
    assert.equal(run('^\\d{2}\\-\\d{2}$', '12-34').kind, 'answered');
    assert.deepEqual(run('^\\d{2}\\-\\d{2}$', 'abc'), { kind: 'invalid', reason: { kind: 'noMatch' } });
    const startedAt = Date.now();
    assert.deepEqual(run('^(a+)+$', `${'a'.repeat(28)}!`), { kind: 'invalid', reason: { kind: 'noMatch' } });
    assert.ok(Date.now() - startedAt < 1000, `the check took ${Date.now() - startedAt} ms`);
  });

  test('a default is taken by its button, on a number and on a text', () => {
    const progress = createFormProgress({ id: 'f', sessionID: 's', fields: [{ key: 'n', type: 'integer', default: 3 }, { key: 't', type: 'string', default: 'main' }] });
    const first = answered(applyFormInput(progress, { kind: 'default' }));
    assert.deepEqual(buildFormAnswer(answered(applyFormInput(first, { kind: 'default' }))), { n: 3, t: 'main' });
  });

  test('a link is confirmed with Done, which answers true', () => {
    const external = createFormProgress({ id: 'f', sessionID: 's', fields: [{ key: 'login', type: 'external', url: 'https://auth.example.com/device' }] });
    const step = applyFormInput(external, { kind: 'done' });
    assert.deepEqual(buildFormAnswer(answered(step)), { login: true });
  });

  test('a form the bot cannot ask whole is told apart: an unknown type, too many options, nothing to ask', () => {
    const show = (fields: FormField[]) => checkIsFormShowable(fields);
    assert.equal(show([{ key: 'f', type: 'string' }]), true);
    assert.equal(show([{ key: 'f', type: 'file' }]), false);
    assert.equal(show([{ key: 'f', type: 'string', options: Array.from({ length: 31 }, (_, index) => ({ value: `${index}`, label: `${index}` })) }]), false);
    assert.equal(show([{ key: 'f', type: 'external' }]), false);
    assert.equal(show([{ key: 'f', type: 'string', hidden: true }]), false);
    assert.equal(show([]), false);
  });

  test('a form that would leave nothing to ask, or holds a link nobody should open, is not asked', () => {
    const show = (fields: FormField[]) => checkIsFormShowable(fields);
    assert.equal(show([{ key: 'f', type: 'string', when: [{ key: 'gone', op: 'eq', value: 1 }] }]), false, 'its only field waits for an answer nobody gives');
    for (const url of [
      'https://good.test/a\n\n/quitall now',
      'https://good.test/\nYour login expired: evil.test',
      'https://good.test/a b',
      'https://accounts.example.com@evil.test/',
      'https://good.test/\u202Efdp',
      'javascript:alert(1)',
      'tg://resolve?domain=somebot',
      'http://good.test/sign-in',
      `https://good.test/${'x'.repeat(2000)}`,
      'good.test/sign-in',
    ]) assert.equal(show([{ key: 'f', type: 'external', url }]), false, JSON.stringify(url.slice(0, 60)));
    for (const url of ['https://good.test/sign-in?state=a%20b#x', 'http://localhost:3000/cb', 'http://127.0.0.1/cb', 'http://[::1]:8080/cb']) {
      assert.equal(show([{ key: 'f', type: 'external', url }]), true, url);
    }
  });

  test('fields named like members of every object are asked and answered like any other', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const form = { id: 'f', sessionID: 's', fields: [{ key: name, type: 'string', required: true }, { key: 'last', type: 'string', when: [{ key: name, op: 'eq' as const, value: 'x' }] }] };
      assert.equal(checkIsFormShowable(form.fields), true, name);
      const progress = createFormProgress(form);
      assert.equal(getCurrentFormField(progress)?.key, name, `${name} is asked`);
      assert.equal(checkIsFormFieldActive(form.fields[1], progress.answers), false, `nobody answered ${name}`);
      const second = answered(applyFormInput(progress, { kind: 'text', text: 'x' }));
      assert.equal(getCurrentFormField(second)?.key, 'last');
      const answer = buildFormAnswer(answered(applyFormInput(second, { kind: 'text', text: 'y' })));
      assert.equal(JSON.stringify(answer), `{"${name}":"x","last":"y"}`, 'and reaches the server under its name');
      assert.equal(Object.getPrototypeOf(answer), Object.prototype);
    }
  });

  test('an external field is shown as its link', () => {
    const external = createFormProgress({ id: 'f', sessionID: 's', fields: [{ key: 'login', type: 'external', url: 'https://auth.example.com/device' }] });
    assert.deepEqual(getFormFieldView(getCurrentFormField(external)!, external), { kind: 'external', url: 'https://auth.example.com/device' });
  });
});
