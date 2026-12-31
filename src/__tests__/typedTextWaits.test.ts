/**
 * @description One typed text at a time (`connectors/telegram/commands/typedTextWaits.ts`): a newer question ends the older ones and the
 * topic is told once. That each feature asks for it: its own test (`endedTextWaitKeys` of `commandModuleHarness.ts`); how `bot.ts` lists
 * the features: the last tests here; the whole way through the built bot: `typedTextWaitsE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { createTypedTextWaits, type TypedTextWait, type TypedTextWaitName } from '../connectors/telegram/commands/typedTextWaits';
import { getKeyInLang, localeCodes, t, type Locale } from '../i18n';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

const key = makeTelegramKey(-1001111111111, 111);
const otherKey = makeTelegramKey(-1001111111111, 222);
const names: TypedTextWaitName[] = ['signIn', 'accountName', 'topicName', 'sttInput', 'reminderText', 'folderName', 'runnersAddress', 'setting'];

/** Which feature waits in which topic. */
const awaited = new Map<TypedTextWaitName, SessionKey>();
/** What happened, in order: a wait that ended, a line said. */
let events: string[] = [];
let failingEnd: TypedTextWaitName | null = null;

function createWait(name: TypedTextWaitName): TypedTextWait {
  return {
    checkIsAwaited: (asked) => {
      const waiting = awaited.get(name);
      return waiting !== undefined && keyToString(waiting) === keyToString(asked);
    },
    end: async () => {
      awaited.delete(name);
      events.push(`ended ${name}`);
      if (failingEnd === name) throw new Error('the screen could not be drawn');
    },
    ...(name === 'signIn' ? { isEndTold: true as const } : {}),
  };
}

const { endWaits } = createTypedTextWaits({
  replyToThread: async (_key, text) => { events.push(text); return 1; },
  waits: Object.fromEntries(names.map((name) => [name, createWait(name)])) as Record<TypedTextWaitName, TypedTextWait>,
});

describe('one typed text at a time', () => {
  beforeEach(() => {
    awaited.clear();
    events = [];
    failingEnd = null;
  });

  it('every feature that waits is ended at once, and the topic is told in one line', () => {
    awaited.set('accountName', key).set('sttInput', key);
    endWaits(key);
    assert.equal(awaited.size, 0, 'over on return: the next text is not theirs');
    assert.deepEqual(events, ['ended accountName', 'ended sttInput', t('typedText.replaced')]);
  });

  it('the line is about what was to be typed: in no language does it read as the end of the agent\'s question', () => {
    const questionWords: Record<Locale, RegExp> = {
      en: /question/i, ru: /вопрос/i, uk: /запитанн|питанн/i, de: /frage/i, es: /pregunta/i, fr: /question/i, pt: /pergunta/i, hi: /सवाल|प्रश्न/, ja: /質問/, ka: /კითხვ/, uz: /savol/i, zh: /问题|提问/,
    };
    for (const locale of localeCodes) assert.doesNotMatch(getKeyInLang(locale, 'typedText.replaced') ?? '', questionWords[locale], locale);
  });

  it('nothing waits, or only in another topic: nothing ends and nothing is said', () => {
    awaited.set('accountName', otherKey);
    endWaits(key);
    assert.deepEqual(events, []);
    assert.equal(awaited.size, 1);
  });

  it('the feature that asks can see to its own earlier question', () => {
    awaited.set('folderName', key).set('topicName', key);
    endWaits(key, 'folderName');
    assert.deepEqual([...awaited.keys()], ['folderName']);
    awaited.delete('topicName');
    events = [];
    endWaits(key, 'folderName');
    assert.deepEqual(events, [], 'asked again: it replaced nothing');
  });

  it('a sign-in says its end itself, so the common line is not said beside it', () => {
    awaited.set('signIn', key);
    endWaits(key);
    assert.deepEqual(events, ['ended signIn']);
  });

  it('an end that could not be shown is logged and stops no other', async () => {
    const warn = mock.method(console, 'warn', () => {});
    try {
      failingEnd = 'sttInput';
      awaited.set('sttInput', key).set('setting', key);
      endWaits(key);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(awaited.size, 0);
      assert.match(String(warn.mock.calls[0]?.arguments[0]), /the end of an earlier question was not shown: the screen could not be drawn/);
    } finally {
      warn.mock.restore();
    }
  });
});

// `bot.ts` cannot be imported by a test, so its wiring is read as text.
describe('one typed text at a time: the wiring of bot.ts', () => {
  const botSource = fs.readFileSync(path.resolve(__dirname, '../bot.ts'), 'utf8');

  function getFunctionBody(name: string): string {
    const start = botSource.search(new RegExp(`\\n(export )?(async )?function ${name}\\b`));
    assert.ok(start >= 0, name);
    return botSource.slice(start, botSource.indexOf('\n}\n', start));
  }

  it('a sign-in, the folder of /bind, a typed setting and every command module end the others', () => {
    assert.match(botSource, /endOtherTextWaits: \(key\) => typedTextWaits\.endWaits\(key, 'signIn'\),/);
    assert.match(getFunctionBody('armFolderCreation'), /typedTextWaits\.endWaits\(key, 'folderName'\);\s*awaitingFolderName\.add\(kStr\);/);
    assert.match(botSource, /createTypedSteps\(\{[^}]*endOtherTextWaits: \(key\) => typedTextWaits\.endWaits\(key, 'setting'\),/);
    assert.match(botSource, /const botCore: BotCore = \{[^}]*endOtherTextWaits: \(key\) => typedTextWaits\.endWaits\(key\),\s*\};/);
  });

  it('a command ends a waiting name and address; /esc leaves the name to its own answer', () => {
    const body = getFunctionBody('exitPendingInputModes');
    assert.match(body, /if \(!checkIsEscapeCommandText\(messageText\)\) \{\s*cancelTopicInput\(key\);\s*cancelProfileNameCapture\(key\);\s*\}\s*cancelRunnersAddressWait\(key\);/);
  });
});
