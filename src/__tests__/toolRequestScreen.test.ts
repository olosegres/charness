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
          assertSafe(buildAnsweredText(record, field, field.type === 'multiselect' ? ['v1', hostileWords] : 'v1', hostileWords), `${name}, answered`);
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
      en: /English/, ru: /английск/, uk: /англійськ/, de: /englisch/, fr: /anglais/, es: /inglés/, pt: /inglês/, uz: /ingliz/, ka: /ინგლისურ/, hi: /अंग्रेज़ी/, ja: /英語のアルファベット/, zh: /英文/,
    };
    for (const locale of localeCodes) runWithLocale(locale, () => assert.match(t('toolRequest.linkLookalikeWarning'), names[locale], locale));
  });
});

/** A record of ordinary words. */
function createOrdinaryRecord(ownFields: FormField[], over: Partial<ToolRequestRecord> = {}): ToolRequestRecord {
  return { ...createRecord(ownFields[0]), server: 'deployer', message: 'Deploy what?', progress: createFormProgress({ id: 'frm_1', sessionID: 'global', title: 'Deploy', fields: ownFields }), ...over };
}

function getScreen(record: ToolRequestRecord) {
  const screen = buildToolRequestScreen(record);
  assert.ok(screen);
  return screen;
}

describe('a tool server\'s request as a person reads it on a phone', () => {
  const rackName = (rack: number) => `Machine in the data centre of the northern region, rack number ${rack}, second row from the door`;

  test('names too long for a button are listed whole, the default marked there too', () => {
    const racks = Array.from({ length: 30 }, (_, index) => ({ value: `r${index}`, label: rackName(index + 1) }));
    const rackField: FormField = { key: 'rack', title: 'Rack', type: 'string', options: racks, default: 'r1' };
    const { text } = getScreen(createOrdinaryRecord([rackField]));
    assert.ok(text.text.includes(`\n1. ${rackName(1)}\n2. ${rackName(2)} (default)\n`), text.text);
    assert.ok(text.text.includes(`\n30. ${rackName(30)}`));
    assertSafe(text, 'thirty long names');
    const answered = buildAnsweredText(createOrdinaryRecord([rackField]), rackField, 'r29', null);
    assert.equal(answered.text, `✅ Rack: ${rackName(30)}`);
  });

  test('a short name is on its button alone', () => {
    const { text } = getScreen(createOrdinaryRecord([{ key: 'env', title: 'Environment', type: 'string', options: [{ value: 's', label: 'staging' }, { value: 'p', label: 'prod' }], default: 's' }]));
    assert.equal(text.text, 'deployer asks: Deploy what?\nEnvironment');
  });

  test('a suggested text too long for its button is shown whole', () => {
    const suggested = 'Rebuild the search index of the northern region after the nightly import has ended';
    const { text } = getScreen(createOrdinaryRecord([{ key: 'title', title: 'Title', type: 'string', default: suggested }]));
    assert.ok(text.text.includes(`\n${suggested} (default)\n`), text.text);
  });

  test('an address of the agent\'s own computer is text to copy, and says where it opens', () => {
    for (const url of ['http://127.0.0.1:8080/callback?code=1', 'http://localhost:8080/callback?code=1', 'https://app.localhost/callback']) {
      const { text } = getScreen(createOrdinaryRecord([{ key: 'link', type: 'external', url }]));
      assert.ok(text.text.includes(t('toolRequest.linkLocal')), url);
      assert.ok(text.text.endsWith(`\n${url}`));
      assert.ok(!text.entities.some((entity) => entity.type === 'text_link'), `${url} is no link`);
    }
    const site = getScreen(createOrdinaryRecord([{ key: 'link', type: 'external', url: 'https://example.com/login' }]));
    assert.ok(!site.text.text.includes(t('toolRequest.linkLocal')));
  });

  test('a link that is done says whose it was and which site', () => {
    const field: FormField = { key: 'link', type: 'external', url: 'https://example.com/login' };
    const { text, entities } = buildAnsweredText(createOrdinaryRecord([field]), field, true, null);
    assert.equal(text, '✅ deployer, example.com: done in the browser');
    assert.equal(entities.length, 2);
  });

  test('a field of several options says that more than one may be picked', () => {
    const several: FormField = { key: 'checks', title: 'Checks', type: 'multiselect', options: [{ value: 'a', label: 'unit' }, { value: 'b', label: 'e2e' }] };
    const line = t('toolRequest.type.several', { done: t('toolRequest.doneButton') });
    assert.ok(getScreen(createOrdinaryRecord([several])).text.text.endsWith(`\n${line}`));
    assert.ok(!buildClosedToolRequestText(createOrdinaryRecord([several]), t('toolRequest.closed')).text.includes(line));
    assert.ok(!getScreen(createOrdinaryRecord([{ ...several, type: 'string' }])).text.text.includes(line));
  });

  test('cuts between words and never inside an emoji', () => {
    const optionOf = (label: string) => getScreen(createOrdinaryRecord([{ key: 'a', title: 'A', type: 'string', options: [{ value: 'a', label }] }])).buttons[0][0].label;
    assert.equal(optionOf('The deployment window of the northern region is closed until Monday morning'), '1 The deployment window of the northern region is closed…');
    const family = '👨‍👩‍👧‍👦';
    assert.equal(optionOf(`${'a'.repeat(52)}${family}${family}`), `1 ${'a'.repeat(52)}…`);
    assert.equal(optionOf('б'.repeat(80)), `1 ${'б'.repeat(59)}…`, 'a word longer than the button is cut inside');
  });

  test('words of characters that look empty count as none: the key or the number stands instead', () => {
    for (const empty of ['\u3164', '\u2800\u2800', '\u200b', ' \u00a0 ', '\u115f\u1160', '\uffa0']) {
      const record = createOrdinaryRecord([{ key: 'env', title: empty, type: 'string', required: true, options: [{ value: 'a', label: empty }, { value: 'b', label: 'prod' }] }], { message: empty });
      const { text, buttons } = getScreen(record);
      assert.equal(text.text, 'deployer asks: Deploy\nenv', JSON.stringify(empty));
      assert.equal(buttons[0][0].label, '1');
      assert.equal(buildAnsweredText(record, record.progress.fields[0], 'a', null).text, '✅ env: 1');
    }
  });

  test('a form of several fields says which of them is asked', () => {
    const sure: FormField = { key: 'sure', title: 'Sure', type: 'boolean' };
    const form: FormField[] = [sure, { key: 'hidden', type: 'string', hidden: true }, { key: 'why', title: 'Why', type: 'string', when: [{ key: 'sure', op: 'eq', value: false }] }, { key: 'link', type: 'external', url: 'https://example.com/' }];
    const record = createOrdinaryRecord(form);
    assert.ok(getScreen(record).text.text.startsWith('1/2 · deployer asks: '));
    const answeredNo = { ...record, progress: { ...record.progress, answers: { sure: false } } };
    assert.ok(getScreen(answeredNo).text.text.startsWith('2/3 · deployer asks: '), 'a field that depends on an answer counts once it is asked');
    const last = { ...record, progress: { ...record.progress, answers: { sure: false }, skipped: ['why'] } };
    assert.ok(getScreen(last).text.text.startsWith('3/3 · deployer '));
  });

  test('puts no colon after a question', () => {
    for (const [title, shown] of [['Overwrite file?', 'Overwrite file? No'], ['Go on:', 'Go on: No'], ['Sure', 'Sure: No'], ['続けますか？', '続けますか？ No']]) {
      const field: FormField = { key: 'sure', title, type: 'boolean' };
      const { text, entities } = buildAnsweredText(createOrdinaryRecord([field]), field, false, null);
      assert.equal(text, `✅ ${shown}`);
      assert.deepEqual(entities, [{ type: 'code', offset: 2, length: title.length }]);
      const skipped = buildAnsweredText(createOrdinaryRecord([field]), field, undefined, null).text;
      assert.equal(skipped, `✅ ${title}${title === 'Sure' ? ':' : ''} skipped`);
    }
    runWithLocale('fr', () => {
      const field: FormField = { key: 'sure', title: 'Sûr ?', type: 'boolean' };
      assert.equal(buildAnsweredText(createOrdinaryRecord([field]), field, false, null).text, '✅ Sûr ? Non');
    });
  });
});
