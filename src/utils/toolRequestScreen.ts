/**
 * @description How a tool server's request (OpenCode 2) looks in a topic, pure: the field asked now with its buttons, the
 * button data, and the words for a value that does not fit. Everything a tool server wrote is foreign: it is shown under
 * entities Telegram looks for no address, command or mention in (`entityText.ts`), a name or a title on one line, its length
 * cut so that a whole form fits one message. What a person typed is never repeated: it may be a secret.
 */

import { t } from '../i18n';
import type { ToolRequestRecord } from '../types';
import {
  createForeignBlock,
  createForeignWords,
  createPlainText,
  createShownLink,
  getTranslatedEntityText,
  joinEntityTexts,
  type EntityText,
} from './entityText';
import { readFormLink } from './formLink';
import { getCurrentFormField, getFormFieldView, type FormField, type FormFieldView, type FormInput, type FormInvalidReason, type FormOptionView, type FormValue } from './openCodeFormFlow';
import { stripControlCharacters } from './stripControlCharacters';
import { cutTextSurrogateSafe } from './surrogateSafeCut';

/** The prefix of the request's button data: `tf_<record id>_<field index>_<action>`. */
export const toolRequestButtonPrefix = 'tf_';
export const toolRequestButtonPattern = /^tf_([0-9a-z]+)_(\d+)_(o\d+|t\d+|d|s|y|n|f|c)$/;

/** Telegram takes a message of 4096 characters: these add up to less, with the bot's own words in the longest language. */
const maxServerNameLength = 60;
const maxPersonNameLength = 60;
const maxHeaderLength = 300;
const maxTitleLength = 200;
const maxDescriptionLength = 800;
const maxDescriptionLines = 15;
const maxOptionLabelLength = 60;
/** All the options' descriptions together, divided among them. */
const maxOptionLinesLength = 1800;
const maxOptionDescriptionLength = 300;
/** A shorter remainder of an option's description says nothing. */
const minOptionDescriptionLength = 10;

/** What a tool server without a name is called. */
const unnamedServer = 'MCP';

const lineBreakPattern = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/;
/** What {@link stripControlCharacters} leaves: half of a character, which Telegram refuses, and one more direction mark. */
const unsafeRestPattern = /[\p{Surrogate}\u061C\uFEFF]/gu;

export interface ToolRequestButton {
  label: string;
  data: string;
}

export interface ToolRequestScreen {
  text: EntityText;
  buttons: ToolRequestButton[][];
}

function cutWords(words: string, maxLength: number): string {
  return words.length > maxLength ? `${cutTextSurrogateSafe(words, maxLength - 1)}…` : words;
}

/** @description A tool server's words on one line: no control or direction characters, no half of a character, cut to `maxLength`. */
export function getToolServerWords(words: string, maxLength: number): string {
  const line = stripControlCharacters(words.split(lineBreakPattern).join(' ')).replace(unsafeRestPattern, '').replace(/\s+/g, ' ').trim();
  return cutWords(line, maxLength);
}

/** @description The name of a tool server as the topic shows it. */
export function getToolServerName(server: string): string {
  return getToolServerWords(server, maxServerNameLength) || unnamedServer;
}

/** A tool server's longer words, their lines kept. */
function getToolServerLines(words: string): string {
  const lines = words.split(lineBreakPattern).map((line) => getToolServerWords(line, maxDescriptionLength)).filter(Boolean);
  const shown = lines.length > maxDescriptionLines ? [...lines.slice(0, maxDescriptionLines - 1), '…'] : lines;
  return cutWords(shown.join('\n'), maxDescriptionLength);
}

const getServer = (record: ToolRequestRecord): EntityText => createForeignWords(getToolServerName(record.server));

/** What a field is called: its title, else its key. */
function getFieldName(field: FormField): string {
  return getToolServerWords(field.title || field.key, maxTitleLength);
}

function getNumberHint(isInteger: boolean, minimum: number | null, maximum: number | null): string {
  const kind = isInteger ? 'wholeNumber' : 'number';
  if (minimum !== null && maximum !== null) return t(`toolRequest.type.${kind}Range`, { min: minimum, max: maximum });
  if (minimum !== null) return t(`toolRequest.type.${kind}Min`, { min: minimum });
  if (maximum !== null) return t(`toolRequest.type.${kind}Max`, { max: maximum });
  return t(`toolRequest.type.${kind}`);
}

/** The options that say more than their button does, all of them within one message. */
function getOptionLines(options: readonly FormOptionView[]): EntityText[] {
  const maxLineLength = Math.floor(maxOptionLinesLength / Math.max(options.length, 1));
  return options.flatMap((option) => {
    const label = getToolServerWords(option.label, Math.min(maxOptionLabelLength, maxLineLength));
    const maxLength = Math.min(maxOptionDescriptionLength, maxLineLength - label.length);
    if (!option.description || maxLength < minOptionDescriptionLength) return [];
    return [joinEntityTexts([
      createPlainText(`${option.number}. `),
      createForeignWords(label),
      createPlainText(' — '),
      createForeignWords(getToolServerWords(option.description, maxLength)),
    ], '')];
  });
}

/** The values of a multiselect that are no option of its: typed by the person. */
function countTypedValues(field: FormField, values: readonly string[]): number {
  return values.filter((value) => !(field.options ?? []).some((option) => option.value === value)).length;
}

/** The lines of a link field: who asks, why, which site, and the address itself unless the request is over. */
function getLinkLines(record: ToolRequestRecord, url: string, isOpen: boolean): EntityText[] {
  const link = readFormLink(url);
  const reason = getToolServerLines(record.message ?? '');
  const lines = [getTranslatedEntityText('toolRequest.linkHeader', { server: getServer(record) })];
  if (reason) lines.push(createForeignBlock(reason));
  if (!link) return lines;
  lines.push(getTranslatedEntityText('toolRequest.linkHost', { host: createForeignWords(link.host) }));
  if (!isOpen) return lines;
  if (link.isLookalikePossible) lines.push(createPlainText(t('toolRequest.linkLookalikeWarning')));
  lines.push(link.isLinkable ? createShownLink(link.href) : createForeignWords(link.href));
  return lines;
}

/** The lines of a field that is answered in the topic; how to answer it is said only while it is open. */
function getFieldLines(record: ToolRequestRecord, field: FormField, view: Exclude<FormFieldView, { kind: 'external' }>, isOpen: boolean): EntityText[] {
  const asked = getToolServerWords(record.message || record.progress.title || '', maxHeaderLength);
  const lines = [getTranslatedEntityText('toolRequest.header', { server: getServer(record), title: createForeignWords(asked) })];
  const title = getFieldName(field);
  if (title && title !== asked) lines.push(createForeignWords(title));
  const description = getToolServerLines(field.description ?? '');
  if (description) lines.push(createForeignBlock(description));

  const hints: string[] = [];
  if (view.kind === 'options' || view.kind === 'toggles') {
    const optionLines = getOptionLines(view.options);
    if (optionLines.length > 0) lines.push(createPlainText(''), ...optionLines);
    const typedCount = view.kind === 'toggles' ? countTypedValues(field, record.progress.draft) : 0;
    if (typedCount > 0) hints.push(t('toolRequest.added', { count: typedCount }));
    if (view.isCustom) hints.push(t('toolRequest.type.orOwn'));
  }
  if (!isOpen) return lines;
  if (view.kind === 'number') hints.push(getNumberHint(view.isInteger, view.minimum, view.maximum));
  if (view.kind === 'text') hints.push(t('toolRequest.type.answer'));
  if (hints.length > 0) lines.push(createPlainText(''), ...hints.map(createPlainText));
  if (checkTakesTypedValue(view)) lines.push(getTranslatedEntityText('toolRequest.goesTo', { server: getServer(record) }));
  return lines;
}

/** Does the field take what a person types, which may be anything? */
function checkTakesTypedValue(view: FormFieldView): boolean {
  if (view.kind === 'options' || view.kind === 'toggles') return view.isCustom;
  return view.kind === 'number' || view.kind === 'text';
}

/** @description The message and buttons of the field asked now; `null` when no field is left to ask. */
export function buildToolRequestScreen(record: ToolRequestRecord): ToolRequestScreen | null {
  const field = getCurrentFormField(record.progress);
  if (!field) return null;
  const view = getFormFieldView(field, record.progress);
  const fieldIndex = record.progress.fields.indexOf(field);
  const button = (label: string, action: string): ToolRequestButton => ({ label, data: `${toolRequestButtonPrefix}${record.id}_${fieldIndex}_${action}` });
  const markDefault = (label: string, isDefault: boolean) => (isDefault ? t('toolRequest.defaultMark', { label }) : label);
  const cancel = button(t('toolRequest.cancelButton'), 'c');

  if (view.kind === 'external') {
    return { text: joinEntityTexts(getLinkLines(record, view.url, true), '\n'), buttons: [[button(t('toolRequest.doneButton'), 'd'), cancel]] };
  }

  const buttons: ToolRequestButton[][] = [];
  switch (view.kind) {
    case 'options':
    case 'toggles': {
      const isToggle = view.kind === 'toggles';
      view.options.forEach((option, index) => {
        const label = `${option.number} ${getToolServerWords(option.label, maxOptionLabelLength)}`;
        buttons.push([isToggle
          ? button(`${option.isSelected ? '✓ ' : ''}${label}`, `t${index}`)
          : button(markDefault(label, option.isSelected), `o${index}`)]);
      });
      if (isToggle) buttons.push([button(t('toolRequest.doneButton'), 'd')]);
      break;
    }
    case 'boolean':
      buttons.push([
        button(markDefault(t('toolRequest.yesButton'), view.defaultValue === true), 'y'),
        button(markDefault(t('toolRequest.noButton'), view.defaultValue === false), 'n'),
      ]);
      break;
    case 'number':
      if (view.defaultValue !== null) buttons.push([button(markDefault(view.defaultValue.toString(), true), 'f')]);
      break;
    case 'text':
      if (view.defaultValue !== null) buttons.push([button(markDefault(getToolServerWords(view.defaultValue, maxOptionLabelLength), true), 'f')]);
      break;
  }
  buttons.push(view.isSkippable ? [button(t('toolRequest.skipButton'), 's'), cancel] : [cancel]);
  return { text: joinEntityTexts(getFieldLines(record, field, view, true), '\n'), buttons };
}

/** @description The field's message once the request ended without an answer, `line` saying how: no buttons, and no address to open. */
export function buildClosedToolRequestText(record: ToolRequestRecord, line: string): EntityText {
  const field = getCurrentFormField(record.progress);
  const view = field && getFormFieldView(field, record.progress);
  if (!field || !view) return createPlainText(line);
  const lines = view.kind === 'external' ? getLinkLines(record, view.url, false) : getFieldLines(record, field, view, false);
  return joinEntityTexts([...lines, createPlainText(''), createPlainText(line)], '\n');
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

/** An answered value as the topic shows it: an option's name, yes or no, the default; anything else a person typed. */
function getAnswerWords(field: FormField, value: FormValue): EntityText {
  const getOptionName = (entry: string) => (field.options ?? []).find((option) => option.value === entry)?.label;
  if (Array.isArray(value)) {
    const names = value.flatMap((entry) => getOptionName(entry) ?? []).map((name) => createForeignWords(getToolServerWords(name, maxOptionLabelLength)));
    const typedCount = countTypedValues(field, value);
    if (typedCount > 0) names.push(createPlainText(`+${typedCount}`));
    return names.length > 0 ? joinEntityTexts(names, ', ') : createPlainText('—');
  }
  if (typeof value === 'boolean') return createPlainText(t(value ? 'toolRequest.yesButton' : 'toolRequest.noButton'));
  const shown = typeof value === 'string' ? getOptionName(value) : undefined;
  if (shown !== undefined) return createForeignWords(getToolServerWords(shown, maxOptionLabelLength));
  return createPlainText(typeof value === 'number' && value === field.default ? value.toString() : t('toolRequest.typedAnswer'));
}

/**
 * @description The message of a field once it is answered or skipped (`value` `undefined`); `memberName` names the topic member
 * who answered, `null` for the operator.
 */
export function buildAnsweredText(field: FormField, value: FormValue | undefined, memberName: string | null): EntityText {
  const title = createForeignWords(getFieldName(field));
  const getLine = (): EntityText => {
    if (field.type === 'external') return createPlainText(t('toolRequest.linkDone'));
    if (value === undefined) return getTranslatedEntityText('toolRequest.skipped', { title });
    return getTranslatedEntityText('toolRequest.answered', { title, answer: getAnswerWords(field, value) });
  };
  const line = joinEntityTexts([createPlainText('✅ '), getLine()], '');
  if (memberName === null) return line;
  const name = createForeignWords(getToolServerWords(memberName, maxPersonNameLength));
  return joinEntityTexts([line, getTranslatedEntityText('toolRequest.answeredBy', { name })], '\n');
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

/** @description The line for a request the bot does not show or an answer its server does not take; the name is the tool server's own. */
export function buildToolServerNotice(code: 'openCodeServer.formNotShownNotice' | 'toolRequest.tooManyNotice' | 'toolRequest.answerRefusedNotice', server: string): EntityText {
  return getTranslatedEntityText(code, { server: createForeignWords(getToolServerName(server)) });
}
