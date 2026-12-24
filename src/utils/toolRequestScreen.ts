/**
 * @description How a tool server's request (OpenCode 2) looks in a topic, pure: the field asked now as a plain message with
 * its buttons, the button data, and the words for a value that does not fit. Everything a tool server wrote is content: it is
 * sent as plain text, with its `/commands` and `@names` made untappable and its length cut.
 */

import { t } from '../i18n';
import type { ToolRequestRecord } from '../types';
import { getCurrentFormField, getFormFieldView, type FormField, type FormInput, type FormInvalidReason, type FormValue } from './openCodeFormFlow';

/** The prefix of the request's button data: `tf_<record id>_<field index>_<action>`. */
export const toolRequestButtonPrefix = 'tf_';
export const toolRequestButtonPattern = /^tf_([0-9a-z]+)_(\d+)_(o\d+|t\d+|d|s|y|n|f|c)$/;

const maxServerNameLength = 60;
const maxHeaderLength = 300;
const maxDescriptionLength = 1000;
const maxOptionLabelLength = 60;
const maxUrlLength = 2000;

const controlCharsPattern = /[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;
/** A `/` or `@` Telegram would read as a command or a mention: at the start, or behind no letter or digit. */
const entityStartPattern = /(?<![\p{L}\p{N}])([/@])(?=\p{L})/gu;

export interface ToolRequestButton {
  label: string;
  data: string;
}

export interface ToolRequestScreen {
  text: string;
  buttons: ToolRequestButton[][];
}

/** @description A tool server's words as the topic shows them: no control characters, nothing Telegram would make tappable, cut to `maxLength`. */
export function getToolServerWords(words: string, maxLength: number): string {
  const cleaned = words.replace(controlCharsPattern, '').trim();
  const cut = cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
  // A word joiner between the sign and the name: it reads the same and is no entity.
  return cut.replace(entityStartPattern, '$1\u2060');
}

/** What a field is called: its title, else its key. */
function getFieldName(field: FormField): string {
  return getToolServerWords(field.title || field.key, maxHeaderLength);
}

function getOptionName(field: FormField, value: string): string {
  const option = (field.options ?? []).find((entry) => entry.value === value);
  return getToolServerWords(option?.label ?? value, maxOptionLabelLength);
}

/** The head every message of the request has: who asks, and what. */
function getHeader(record: ToolRequestRecord, isLink: boolean): string {
  const server = getToolServerWords(record.server, maxServerNameLength);
  if (isLink) return t('toolRequest.linkHeader', { server });
  const asked = getToolServerWords(record.message || record.progress.title || '', maxHeaderLength);
  return t('toolRequest.header', { server, title: asked });
}

function getNumberHint(isInteger: boolean, minimum: number | null, maximum: number | null): string {
  const kind = isInteger ? 'wholeNumber' : 'number';
  if (minimum !== null && maximum !== null) return t(`toolRequest.type.${kind}Range`, { min: minimum, max: maximum });
  if (minimum !== null) return t(`toolRequest.type.${kind}Min`, { min: minimum });
  if (maximum !== null) return t(`toolRequest.type.${kind}Max`, { max: maximum });
  return t(`toolRequest.type.${kind}`);
}

/** @description The message and buttons of the field asked now; `null` when no field is left to ask. */
export function buildToolRequestScreen(record: ToolRequestRecord): ToolRequestScreen | null {
  const field = getCurrentFormField(record.progress);
  if (!field) return null;
  const view = getFormFieldView(field, record.progress);
  const fieldIndex = record.progress.fields.indexOf(field);
  const button = (label: string, action: string): ToolRequestButton => ({ label, data: `${toolRequestButtonPrefix}${record.id}_${fieldIndex}_${action}` });
  const markDefault = (label: string, isDefault: boolean) => (isDefault ? t('toolRequest.defaultMark', { label }) : label);

  if (view.kind === 'external') {
    return {
      // The link is the one thing here meant to be tapped.
      text: `${getHeader(record, true)}\n${view.url.replace(controlCharsPattern, '').slice(0, maxUrlLength)}`,
      buttons: [[button(t('toolRequest.doneButton'), 'd'), button(t('toolRequest.cancelButton'), 'c')]],
    };
  }

  const lines = [getHeader(record, false)];
  const title = getFieldName(field);
  if (title && !lines[0].endsWith(title)) lines.push(title);
  if (field.description) lines.push(getToolServerWords(field.description, maxDescriptionLength));
  const buttons: ToolRequestButton[][] = [];
  const last: ToolRequestButton[] = [];

  switch (view.kind) {
    case 'options':
    case 'toggles': {
      const optionLines = view.options.flatMap((option) => (option.description
        ? [`${option.number}. ${getToolServerWords(option.label, maxOptionLabelLength)} — ${getToolServerWords(option.description, maxHeaderLength)}`]
        : []));
      if (optionLines.length > 0) lines.push('', ...optionLines);
      const isToggle = view.kind === 'toggles';
      view.options.forEach((option, index) => {
        const label = `${option.number} ${getToolServerWords(option.label, maxOptionLabelLength)}`;
        buttons.push([isToggle
          ? button(`${option.isSelected ? '✓ ' : ''}${label}`, `t${index}`)
          : button(markDefault(label, option.isSelected), `o${index}`)]);
      });
      if (view.kind === 'toggles') {
        const typed = record.progress.draft.filter((value) => !(field.options ?? []).some((option) => option.value === value));
        if (typed.length > 0) lines.push('', t('toolRequest.added', { values: typed.map((value) => getToolServerWords(value, maxOptionLabelLength)).join(', ') }));
        last.push(button(t('toolRequest.doneButton'), 'd'));
      }
      if (view.isCustom) lines.push('', t('toolRequest.type.orOwn'));
      break;
    }
    case 'boolean':
      buttons.push([
        button(markDefault(t('toolRequest.yesButton'), view.defaultValue === true), 'y'),
        button(markDefault(t('toolRequest.noButton'), view.defaultValue === false), 'n'),
      ]);
      break;
    case 'number':
      lines.push('', getNumberHint(view.isInteger, view.minimum, view.maximum));
      if (view.defaultValue !== null) buttons.push([button(markDefault(view.defaultValue.toString(), true), 'f')]);
      break;
    case 'text':
      lines.push('', t('toolRequest.type.answer'));
      if (view.defaultValue !== null) buttons.push([button(markDefault(getToolServerWords(view.defaultValue, maxOptionLabelLength), true), 'f')]);
      break;
  }

  if (view.isSkippable) last.push(button(t('toolRequest.skipButton'), 's'));
  if (last.length > 0) buttons.push(last);
  return { text: lines.join('\n'), buttons };
}

/** @description What a tapped button's action is on the field: an input, or the request's cancel. */
export function readToolRequestAction(action: string): FormInput | { kind: 'cancel' } {
  const index = Number(action.slice(1));
  switch (action[0]) {
    case 'o':
      return { kind: 'option', index };
    case 't':
      return { kind: 'toggle', index };
    case 'y':
      return { kind: 'boolean', value: true };
    case 'n':
      return { kind: 'boolean', value: false };
    case 'd':
      return { kind: 'done' };
    case 's':
      return { kind: 'skip' };
    case 'f':
      return { kind: 'default' };
    default:
      return { kind: 'cancel' };
  }
}

/** @description The line a field's message turns into once it is answered or skipped (`value` `undefined`). */
export function getAnsweredLine(field: FormField, value: FormValue | undefined): string {
  if (field.type === 'external') return t('toolRequest.linkDone');
  const title = getFieldName(field);
  if (value === undefined) return t('toolRequest.skipped', { title });
  const getName = (entry: string | number | boolean) => {
    if (typeof entry === 'boolean') return t(entry ? 'toolRequest.yesButton' : 'toolRequest.noButton');
    return typeof entry === 'string' ? getOptionName(field, entry) : entry.toString();
  };
  return t('toolRequest.answered', { title, answer: Array.isArray(value) ? value.map(getName).join(', ') : getName(value) });
}

/** @description Why a value was refused, in the topic's words. */
export function getInvalidLine(reason: FormInvalidReason, field: FormField): string {
  switch (reason.kind) {
    case 'notNumber':
    case 'notWholeNumber': {
      const kind = reason.kind === 'notNumber' ? 'number' : 'wholeNumber';
      return getRangeLine(kind, field.minimum ?? null, field.maximum ?? null);
    }
    case 'outOfRange':
      return getRangeLine(field.type === 'integer' ? 'wholeNumber' : 'number', reason.minimum, reason.maximum);
    case 'tooShort':
      return t('toolRequest.invalid.tooShort', { count: reason.minLength });
    case 'tooLong':
      return t('toolRequest.invalid.tooLong', { count: reason.maxLength });
    case 'tooFew':
      return t('toolRequest.invalid.tooFew', { count: reason.minItems });
    case 'tooMany':
      return t('toolRequest.invalid.tooMany', { count: reason.maxItems });
    case 'required':
      return t('toolRequest.invalid.required');
    case 'noMatch':
    case 'badFormat':
      return t('toolRequest.invalid.format');
  }
}

function getRangeLine(kind: 'number' | 'wholeNumber', minimum: number | null, maximum: number | null): string {
  if (minimum !== null && maximum !== null) return t(`toolRequest.invalid.${kind}Range`, { min: minimum, max: maximum });
  if (minimum !== null) return t(`toolRequest.invalid.${kind}Min`, { min: minimum });
  if (maximum !== null) return t(`toolRequest.invalid.${kind}Max`, { max: maximum });
  return t(`toolRequest.invalid.${kind}`);
}
