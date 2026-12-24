/**
 * @description An OpenCode 2 form (`form.created`: the built-in question tool, an MCP elicitation, a sign-in step) asked in a
 * Telegram topic, pure. The adapter keeps a {@link FormProgress} per open form in the topic's state; one field is asked at a
 * time, with one keyboard:
 *
 *   string + options   → option buttons (the option's VALUE is sent); `custom` → typed text is accepted as the answer
 *   string, no options → typed reply checked against format / pattern / minLength / maxLength
 *   multiselect        → toggle buttons + Done (minItems / maxItems); `custom` → typed text is added as a value
 *   boolean            → Yes / No            integer | number → typed, checked against minimum / maximum (integer: whole)
 *   external           → its link and Done (which answers true)
 *   hidden             → never asked (its default goes in)      `when` → evaluated against the answers so far
 *   not required       → a Skip button                          default → preselected / shown as the suggested value
 *
 * Typed text on a pending field: a bare number in the range of its options picks option N (as OpenCode 1); else it is the
 * answer where the field takes text (`custom`, or a string / number without options — invalid → an error, the field stays
 * pending); else it is no answer: the caller cancels the form and forwards the text to the agent as an ordinary prompt.
 *
 * The form is a tool server's words: nothing here reads them as markup or a command, and its `pattern` is checked within a
 * time limit ({@link patternCheckTimeoutMs}).
 */

import * as vm from 'node:vm';
import { readFormLink } from './formLink';

/** How long a tool server's `pattern` may take on one typed text: a runaway regex is stopped, and the text refused. */
export const patternCheckTimeoutMs = 100;
/** A longer pattern is not compiled: the text is refused. */
const maxPatternLength = 1000;
/** What a form may hold for the bot to ask it: one keyboard carries a field's options. */
export const maxFormFields = 20;
export const maxFormOptions = 30;
const knownFieldTypes: readonly string[] = ['string', 'number', 'integer', 'boolean', 'multiselect', 'external'];

/** A field of a form, as the server sends it (pinned 2.5.1 `Form.Field`). */
export interface FormField {
  key: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external' | string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  when?: Array<{ key: string; op: 'eq' | 'neq'; value: string | number | boolean }>;
  options?: Array<{ value: string; label: string; description?: string }>;
  custom?: boolean;
  default?: unknown;
  format?: 'email' | 'uri' | 'date' | 'date-time';
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  url?: string;
}

/** An answer value (`Form.Value`). */
export type FormValue = string | number | boolean | string[];

/** One open form and where its asking stands. */
export interface FormProgress {
  formId: string;
  sessionId: string;
  title: string | null;
  fields: FormField[];
  answers: Record<string, FormValue>;
  /** Optional fields the person skipped. */
  skipped: string[];
  /** The current multiselect field's toggled values, before Done. */
  draft: string[];
}

/** Why a typed value or a Done was refused; the caller says it in the topic and the field stays pending. */
export type FormInvalidReason =
  | { kind: 'notNumber' }
  | { kind: 'notWholeNumber' }
  | { kind: 'outOfRange'; minimum: number | null; maximum: number | null }
  | { kind: 'tooShort'; minLength: number }
  | { kind: 'tooLong'; maxLength: number }
  | { kind: 'noMatch' }
  | { kind: 'badFormat'; format: string }
  | { kind: 'tooFew'; minItems: number }
  | { kind: 'tooMany'; maxItems: number }
  | { kind: 'required' };

/** What the person did on the current field. */
export type FormInput =
  | { kind: 'option'; index: number }
  | { kind: 'toggle'; index: number }
  /** A multiselect's Done, or a link's: the person finished in the browser. */
  | { kind: 'done' }
  | { kind: 'default' }
  | { kind: 'skip' }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'text'; text: string };

/** The outcome of an input. */
export type FormStep =
  /** The field took the input; `isComplete` = no field is left, send {@link buildFormAnswer}. */
  | { kind: 'answered'; progress: FormProgress; isComplete: boolean }
  /** A multiselect toggle: the field stays current, its keyboard is re-drawn. */
  | { kind: 'toggled'; progress: FormProgress }
  | { kind: 'invalid'; reason: FormInvalidReason }
  /** Typed text that is no answer to this field: cancel the form, forward the text. */
  | { kind: 'notAnAnswer' };

/** How the current field is shown. */
export type FormFieldView =
  | { kind: 'options'; options: FormOptionView[]; isCustom: boolean; isSkippable: boolean }
  | { kind: 'toggles'; options: FormOptionView[]; isCustom: boolean; isSkippable: boolean; minItems: number | null; maxItems: number | null }
  | { kind: 'boolean'; defaultValue: boolean | null; isSkippable: boolean }
  | { kind: 'number'; isInteger: boolean; minimum: number | null; maximum: number | null; defaultValue: number | null; isSkippable: boolean }
  | { kind: 'text'; defaultValue: string | null; isSkippable: boolean }
  | { kind: 'external'; url: string };

export interface FormOptionView {
  /** 1-based, the number a person may type. */
  number: number;
  label: string;
  description: string | null;
  isSelected: boolean;
}

/** @description The progress of a form just asked. */
export function createFormProgress(form: { id: string; sessionID: string; title?: string; fields: FormField[] }): FormProgress {
  return { formId: form.id, sessionId: form.sessionID, title: form.title ?? null, fields: form.fields, answers: {}, skipped: [], draft: [] };
}

/** @description Is `field` active under the answers so far (every `when` holds; an unanswered referenced field fails it)? */
export function checkIsFormFieldActive(field: FormField, answers: Record<string, FormValue>): boolean {
  return (field.when ?? []).every((condition) => {
    if (!Object.hasOwn(answers, condition.key)) return false;
    const answer = answers[condition.key];
    const isEqual = Array.isArray(answer) ? answer.includes(String(condition.value)) : answer === condition.value;
    return condition.op === 'eq' ? isEqual : !isEqual;
  });
}

/** @description The field to ask now: the first active, not hidden, not yet answered or skipped; `null` = the form is complete. */
export function getCurrentFormField(progress: FormProgress): FormField | null {
  return progress.fields.find((field) => !field.hidden
    && !Object.hasOwn(progress.answers, field.key)
    && !progress.skipped.includes(field.key)
    && checkIsFormFieldActive(field, progress.answers)) ?? null;
}

/** @description Which of the form's fields is asked now, of how many: those that are asked under the answers so far. */
export function getFormPosition(progress: FormProgress): { number: number; count: number } {
  const asked = progress.fields.filter((field) => !field.hidden && checkIsFormFieldActive(field, progress.answers));
  const current = getCurrentFormField(progress);
  return { number: current ? asked.indexOf(current) + 1 : asked.length, count: asked.length };
}

/** The server takes a form without a field that is not marked required. A link is finished or cancelled. */
function checkIsFormFieldSkippable(field: FormField): boolean {
  return field.required !== true && field.type !== 'external';
}

/**
 * @description Can the bot ask this form? Not one with a field it does not know, a link it would not show ({@link readFormLink}),
 * more fields or options than a chat holds, a required value nobody is shown, or nothing to ask first.
 */
export function checkIsFormShowable(fields: readonly FormField[]): boolean {
  if (fields.length > maxFormFields) return false;
  if (getCurrentFormField(createFormProgress({ id: '', sessionID: '', fields: [...fields] })) === null) return false;
  return fields.every((field) => knownFieldTypes.includes(field.type)
    && (field.options ?? []).length <= maxFormOptions
    && (field.type !== 'external' || readFormLink(field.url) !== null)
    && !(field.hidden && field.required && field.default === undefined));
}

/** @description How to show `field` (see the file's header); a multiselect's toggles follow the progress's draft. */
export function getFormFieldView(field: FormField, progress: FormProgress): FormFieldView {
  const options = (selected: (value: string) => boolean) => (field.options ?? []).map((option, index) => ({
    number: index + 1,
    label: option.label,
    description: option.description ?? null,
    isSelected: selected(option.value),
  }));
  switch (field.type) {
    case 'external':
      return { kind: 'external', url: field.url ?? '' };
    case 'boolean':
      return { kind: 'boolean', defaultValue: typeof field.default === 'boolean' ? field.default : null, isSkippable: checkIsFormFieldSkippable(field) };
    case 'integer':
    case 'number':
      return {
        kind: 'number',
        isInteger: field.type === 'integer',
        minimum: field.minimum ?? null,
        maximum: field.maximum ?? null,
        defaultValue: typeof field.default === 'number' ? field.default : null,
        isSkippable: checkIsFormFieldSkippable(field),
      };
    case 'multiselect':
      return {
        kind: 'toggles',
        options: options((value) => progress.draft.includes(value)),
        isCustom: field.custom === true,
        isSkippable: checkIsFormFieldSkippable(field),
        minItems: field.minItems ?? null,
        maxItems: field.maxItems ?? null,
      };
    default:
      if ((field.options ?? []).length > 0) {
        return { kind: 'options', options: options((value) => value === field.default), isCustom: field.custom === true, isSkippable: checkIsFormFieldSkippable(field) };
      }
      return { kind: 'text', defaultValue: typeof field.default === 'string' ? field.default : null, isSkippable: checkIsFormFieldSkippable(field) };
  }
}

/** @description A multiselect field's draft when it becomes current: its default, else nothing. */
export function getInitialFormDraft(field: FormField): string[] {
  return field.type === 'multiselect' && Array.isArray(field.default) ? field.default.filter((value): value is string => typeof value === 'string') : [];
}

/** @description Apply one input to the current field (see {@link FormStep}). */
export function applyFormInput(progress: FormProgress, input: FormInput): FormStep {
  const field = getCurrentFormField(progress);
  if (!field) return { kind: 'notAnAnswer' };
  const answer = (value: FormValue): FormStep => advance(progress, field, { answers: { ...progress.answers, [field.key]: value } });
  const options = field.options ?? [];
  switch (input.kind) {
    case 'skip':
      return checkIsFormFieldSkippable(field) ? advance(progress, field, { skipped: [...progress.skipped, field.key] }) : { kind: 'invalid', reason: { kind: 'required' } };
    case 'boolean':
      return field.type === 'boolean' ? answer(input.value) : { kind: 'notAnAnswer' };
    case 'option': {
      const option = options[input.index];
      if (!option || field.type === 'multiselect') return { kind: 'notAnAnswer' };
      return answer(option.value);
    }
    case 'toggle': {
      const option = options[input.index];
      if (!option || field.type !== 'multiselect') return { kind: 'notAnAnswer' };
      return { kind: 'toggled', progress: { ...progress, draft: toggle(progress.draft, option.value) } };
    }
    case 'default': {
      const { default: value } = field;
      const isFitting = field.type === 'string' ? typeof value === 'string' : (field.type === 'integer' || field.type === 'number') && typeof value === 'number';
      return isFitting && checkIsFormValue(value) ? answer(value) : { kind: 'notAnAnswer' };
    }
    case 'done': {
      if (field.type === 'external') return answer(true);
      if (field.type !== 'multiselect') return { kind: 'notAnAnswer' };
      const invalid = getMultiselectInvalid(field, progress.draft);
      return invalid ? { kind: 'invalid', reason: invalid } : answer([...progress.draft]);
    }
    case 'text':
      return applyTypedText(progress, field, input.text.trim());
  }
}

function applyTypedText(progress: FormProgress, field: FormField, text: string): FormStep {
  const options = field.options ?? [];
  const optionNumber = /^\d+$/.test(text) ? Number(text) : NaN;
  if (field.type === 'boolean') {
    if (optionNumber === 1 || optionNumber === 2) return applyFormInput(progress, { kind: 'boolean', value: optionNumber === 1 });
    return { kind: 'notAnAnswer' };
  }
  if (options.length > 0 && optionNumber >= 1 && optionNumber <= options.length) {
    return applyFormInput(progress, field.type === 'multiselect' ? { kind: 'toggle', index: optionNumber - 1 } : { kind: 'option', index: optionNumber - 1 });
  }
  if (field.type === 'multiselect') {
    if (field.custom !== true || text === '') return { kind: 'notAnAnswer' };
    return { kind: 'toggled', progress: { ...progress, draft: progress.draft.includes(text) ? progress.draft : [...progress.draft, text] } };
  }
  if (field.type === 'integer' || field.type === 'number') {
    const invalid = getNumberInvalid(field, text);
    return invalid ? { kind: 'invalid', reason: invalid } : advance(progress, field, { answers: { ...progress.answers, [field.key]: Number(text) } });
  }
  if (field.type === 'string' && (field.custom === true || options.length === 0)) {
    const invalid = getStringInvalid(field, text);
    return invalid ? { kind: 'invalid', reason: invalid } : advance(progress, field, { answers: { ...progress.answers, [field.key]: text } });
  }
  return { kind: 'notAnAnswer' };
}

function advance(progress: FormProgress, field: FormField, change: Partial<FormProgress>): FormStep {
  const next: FormProgress = { ...progress, ...change, draft: [] };
  const current = getCurrentFormField(next);
  if (current && current.key !== field.key) next.draft = getInitialFormDraft(current);
  return { kind: 'answered', progress: next, isComplete: current === null };
}

function toggle(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter((entry) => entry !== value) : [...values, value];
}

function getMultiselectInvalid(field: FormField, values: string[]): FormInvalidReason | null {
  if (field.minItems !== undefined && values.length < field.minItems) return { kind: 'tooFew', minItems: field.minItems };
  if (field.maxItems !== undefined && values.length > field.maxItems) return { kind: 'tooMany', maxItems: field.maxItems };
  return null;
}

/** @description Why `text` is no valid value of a number / integer field, `null` when it is one. */
export function getNumberInvalid(field: FormField, text: string): FormInvalidReason | null {
  const value = text === '' ? NaN : Number(text);
  if (!Number.isFinite(value)) return { kind: field.type === 'integer' ? 'notWholeNumber' : 'notNumber' };
  if (field.type === 'integer' && !Number.isInteger(value)) return { kind: 'notWholeNumber' };
  if ((field.minimum !== undefined && value < field.minimum) || (field.maximum !== undefined && value > field.maximum)) {
    return { kind: 'outOfRange', minimum: field.minimum ?? null, maximum: field.maximum ?? null };
  }
  return null;
}

const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const dateRe = /^\d{4}-\d{2}-\d{2}$/;

/** @description Why `text` is no valid value of a string field, `null` when it is one. */
export function getStringInvalid(field: FormField, text: string): FormInvalidReason | null {
  if (field.minLength !== undefined && text.length < field.minLength) return { kind: 'tooShort', minLength: field.minLength };
  if (field.maxLength !== undefined && text.length > field.maxLength) return { kind: 'tooLong', maxLength: field.maxLength };
  if (field.pattern !== undefined && !checkMatchesPattern(field.pattern, text)) return { kind: 'noMatch' };
  if (field.format !== undefined && !checkMatchesFormat(field.format, text)) return { kind: 'badFormat', format: field.format };
  return null;
}

const patternScript = new vm.Script('pattern.test(text)');

/**
 * The server checks a reply with `new RegExp(pattern)` and no time limit, so a text is sent only when the same check here
 * ends in time: one that does not would hold the whole server.
 */
function checkMatchesPattern(source: string, text: string): boolean {
  if (source.length > maxPatternLength) return false;
  let pattern: RegExp;
  try {
    pattern = new RegExp(source);
  } catch {
    // The server refuses every value of such a field and says why.
    return true;
  }
  try {
    return patternScript.runInNewContext({ pattern, text }, { timeout: patternCheckTimeoutMs }) === true;
  } catch {
    return false;
  }
}

function checkMatchesFormat(format: string, text: string): boolean {
  switch (format) {
    case 'email':
      return emailRe.test(text);
    case 'uri':
      try {
        return new URL(text).protocol.length > 1;
      } catch {
        return false;
      }
    case 'date':
      return dateRe.test(text) && !Number.isNaN(Date.parse(text));
    case 'date-time':
      return !Number.isNaN(Date.parse(text)) && /\d{4}-\d{2}-\d{2}T/.test(text);
    default:
      return true;
  }
}

/**
 * @description The answer to send (`POST …/form/:id/reply {answer}`): every active answered field, and a hidden field's default
 * when nobody answered it; skipped and inactive fields are left out.
 */
export function buildFormAnswer(progress: FormProgress): Record<string, FormValue> {
  // `fromEntries` makes a property of any name, `__proto__` too.
  return Object.fromEntries(progress.fields.flatMap((field): Array<[string, FormValue]> => {
    if (!checkIsFormFieldActive(field, progress.answers)) return [];
    if (Object.hasOwn(progress.answers, field.key)) return [[field.key, progress.answers[field.key]]];
    return field.hidden && checkIsFormValue(field.default) ? [[field.key, field.default]] : [];
  }));
}

function checkIsFormValue(value: unknown): value is FormValue {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));
}

/** @description Does a typed text answer `field` (a string field that is `custom` or has no options)? */
export function checkTakesText(field: FormField): boolean {
  return field.type === 'string' && (field.custom === true || (field.options ?? []).length === 0);
}
