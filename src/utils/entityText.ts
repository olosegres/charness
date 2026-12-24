/**
 * @description A message built of the bot's own words and of foreign ones (a tool server's, a person's name), sent as plain text
 * with explicit entities instead of a markup language, pure. Foreign words go under `code` or `pre`: Telegram looks for no
 * address, command or mention inside them, whatever they hold, so nothing in them is tappable, and they are told apart from the
 * bot's own. Offsets and lengths count UTF-16 units, as Telegram does and as a string's `length` does.
 */

import { t } from '../i18n';

/** An entity of a message, as the Bot API takes it. */
export type MessageTextEntity =
  | { type: 'code' | 'pre'; offset: number; length: number }
  | { type: 'text_link'; offset: number; length: number; url: string };

export interface EntityText {
  text: string;
  entities: MessageTextEntity[];
}

/** Characters of a private use area: no text of the bot's own holds them, and foreign words are put in after they are read. */
const markerPattern = /\uE000(\d+)\uE001/;

/** @description The bot's own words: no entity. */
export function createPlainText(text: string): EntityText {
  return { text, entities: [] };
}

/** @description Foreign words on one line. */
export function createForeignWords(words: string): EntityText {
  return { text: words, entities: words === '' ? [] : [{ type: 'code', offset: 0, length: words.length }] };
}

/** @description Foreign words of several lines: a block of their own. */
export function createForeignBlock(words: string): EntityText {
  return { text: words, entities: words === '' ? [] : [{ type: 'pre', offset: 0, length: words.length }] };
}

/** @description An address shown whole that opens exactly what it shows. */
export function createShownLink(url: string): EntityText {
  return { text: url, entities: [{ type: 'text_link', offset: 0, length: url.length, url }] };
}

/** @description `parts` one after another with `separator` between them. */
export function joinEntityTexts(parts: readonly EntityText[], separator: string): EntityText {
  let text = '';
  const entities: MessageTextEntity[] = [];
  parts.forEach((part, index) => {
    if (index > 0) text += separator;
    const start = text.length;
    entities.push(...part.entities.map((entity) => ({ ...entity, offset: entity.offset + start })));
    text += part.text;
  });
  return { text, entities };
}

/** @description The bot's text `code` with `values` in its placeholders; a value keeps its entities. */
export function getTranslatedEntityText(code: string, values: Record<string, EntityText>): EntityText {
  const names = Object.keys(values);
  const markers = Object.fromEntries(names.map((name, index) => [name, `\uE000${index}\uE001`]));
  const parts = t(code, markers).split(markerPattern).map((part, index) => (index % 2 === 0 ? createPlainText(part) : values[names[Number(part)]]));
  return joinEntityTexts(parts, '');
}
