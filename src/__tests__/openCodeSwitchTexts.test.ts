/**
 * @description The lines about a change of the OpenCode version stand on the same screens as the bot's other lines to a person, which
 * address them informally in these languages. That every language has every line: `i18n.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ptDict } from '../i18n/pt';
import { ruDict } from '../i18n/ru';
import { ukDict } from '../i18n/uk';
import { zhDict } from '../i18n/zh';

/** A formal «your», and an imperative said to a stranger. «Вы остановились» / «ви зупинилися» is not one: it means the person and the agent. */
const formalWords: ReadonlyArray<[string, Record<string, string>, RegExp]> = [
  ['ru', ruDict, /(?<!\p{L})ваш|\p{L}+(?:ите|йте)(?!\p{L})/iu],
  ['uk', ukDict, /(?<!\p{L})ваш|\p{L}+(?:іть|йте)(?!\p{L})/iu],
  ['zh', zhDict, /您/u],
  ['pt', ptDict, /(?<!\p{L})(?:sua|seu|você|diga|tente|trocando)(?!\p{L})/iu],
];

for (const [language, dictionary, formalWord] of formalWords) {
  it(`${language}: the person is addressed as in the lines around them`, () => {
    const lines = Object.entries(dictionary).filter(([key]) => key.startsWith('openCodeSwitch.'));
    assert.ok(lines.length > 0);
    assert.deepEqual(lines.filter(([, text]) => formalWord.test(text)), []);
  });
}
