/**
 * @description A tool server's request at its longest (`utils/toolRequestScreen.ts`): whatever a server writes, the message fits
 * what Telegram takes, in every language, and nothing it wrote is outside an entity Telegram looks for no address in. What the
 * topic does with the screens: `toolRequestsCommand.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { localeCodes, runWithLocale, t } from '../i18n';
import type { ToolRequestRecord } from '../types';
import type { EntityText } from '../utils/entityText';
import { createFormProgress, type FormField } from '../utils/openCodeFormFlow';
import { buildAnsweredText, buildClosedToolRequestText, buildToolRequestScreen, buildToolServerNotice } from '../utils/toolRequestScreen';

const maxTelegramTextLength = 4096;
const maxCallbackDataBytes = 64;
/** A word with an address, a command and a mention in it: long, and an emoji on every cut. */
const hostileWords = '😀 evil.test/login /quitall @somebot t.me/x '.repeat(200);
const hostileLines = 'evil.test/login\n'.repeat(400);
const hostileUrl = `https://xn--80ak6aa92e.test/${'a'.repeat(1900)}`;

const options = Array.from({ length: 30 }, (_, index) => ({ value: `v${index}`, label: hostileWords, description: hostileWords }));
const base = { key: 'a', title: hostileWords, description: hostileLines, required: false };
const fields: Array<{ name: string; field: FormField }> = [
  { name: 'thirty options', field: { ...base, type: 'string', custom: true, options } },
  { name: 'several of thirty options', field: { ...base, type: 'multiselect', custom: true, options } },
  { name: 'a number', field: { ...base, type: 'number', minimum: -1.5, maximum: 1e21, default: 1 } },
  { name: 'a text', field: { ...base, type: 'string', default: hostileWords } },
  { name: 'yes or no', field: { ...base, type: 'boolean', default: true } },
  { name: 'a link', field: { ...base, type: 'external', url: hostileUrl } },
];

function createRecord(field: FormField): ToolRequestRecord {
  return {
    id: 'zzzzzz',
    formId: 'frm_1',
    server: hostileWords,
    message: hostileWords,
    directory: '/home/user/proj',
    progress: { ...createFormProgress({ id: 'frm_1', sessionID: 'global', title: hostileWords, fields: [field] }), draft: field.type === 'multiselect' ? ['v1', hostileWords] : [] },
    messageId: 1,
    askedAtMs: 1,
  };
}

/** `JSON.stringify` writes half of a surrogate pair as its escape, a whole character as it is. */
const checkHasHalfCharacter = (text: string) => /\\ud[89a-f]/.test(JSON.stringify(text));

/** The words of a message no entity covers: what Telegram looks for addresses, commands and mentions in. */
function getBareWords({ text, entities }: EntityText): string {
  return [...entities].reverse().reduce((rest, { offset, length }) => `${rest.slice(0, offset)}\n${rest.slice(offset + length)}`, text);
}

function assertSafe(message: EntityText, label: string): void {
  assert.ok(message.text.length <= maxTelegramTextLength, `${label}: ${message.text.length} characters`);
  assert.ok(!checkHasHalfCharacter(message.text), `${label}: half a character`);
  assert.doesNotMatch(getBareWords(message), /evil\.test|\/quitall|@somebot|t\.me|xn--/, label);
}

describe('a tool server\'s request at its longest', () => {
  for (const locale of localeCodes) {
    test(`fits a message and holds nothing tappable of the server's, in ${locale}`, () => {
      runWithLocale(locale, () => {
        for (const { name, field } of fields) {
          const record = createRecord(field);
          const screen = buildToolRequestScreen(record);
          assert.ok(screen, name);
          assertSafe(screen.text, name);
          for (const { label, data } of screen.buttons.flat()) {
            assert.ok(!checkHasHalfCharacter(label) && label.length <= 100, `${name}: the button «${label}»`);
            assert.ok(Buffer.byteLength(data) <= maxCallbackDataBytes, data);
          }
          assertSafe(buildClosedToolRequestText(record, t('toolRequest.dropped')), `${name}, closed`);
          assertSafe(buildAnsweredText(field, field.type === 'multiselect' ? ['v1', hostileWords] : 'v1', hostileWords), `${name}, answered`);
        }
        assertSafe(buildToolServerNotice('openCodeServer.formNotShownNotice', hostileWords), 'the cannot-show line');
        assertSafe(buildToolServerNotice('toolRequest.tooManyNotice', hostileWords), 'the too-many line');
      });
    });
  }

  test('only the address of an open link is tappable, and it opens what it shows', () => {
    const record = createRecord(fields[5].field);
    const screen = buildToolRequestScreen(record);
    const links = (screen?.text.entities ?? []).flatMap((entity) => (entity.type === 'text_link' ? [entity] : []));
    assert.equal(links.length, 1);
    assert.equal(screen?.text.text.slice(links[0].offset, links[0].offset + links[0].length), links[0].url);
    const closed = buildClosedToolRequestText(record, t('toolRequest.cancelled'));
    assert.ok(!closed.entities.some((entity) => entity.type === 'text_link') && !closed.text.includes('aaaa'), 'a closed link keeps no address');
  });

  test('warns of a look-alike site by naming the English alphabet, which another language is not', () => {
    const names: Record<string, RegExp> = {
      en: /English/, ru: /английск/, uk: /англійськ/, de: /englisch/, fr: /anglais/, es: /inglés/, pt: /inglês/, uz: /ingliz/, ka: /ინგლისურ/, hi: /अंग्रेज़ी/, ja: /英数字/, zh: /英文/,
    };
    for (const locale of localeCodes) runWithLocale(locale, () => assert.match(t('toolRequest.linkLookalikeWarning'), names[locale], locale));
  });
});
