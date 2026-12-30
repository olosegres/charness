/**
 * @description What becomes of a text while `/question_wait` waits for a typed «own time»: every row of the input table. A text is taken
 * for a time only when it is meant for the bot; whatever is meant for the agent goes to it, and nothing is lost.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decideOwnTimeText, type OwnTimeTextInput } from '../utils/decideOwnTimeText';
import { localeCodes, runWithLocale, t, type Locale } from '../i18n';

const promptMessageId = 50;

function decide(text: string, overrides: Partial<OwnTimeTextInput> = {}) {
  return decideOwnTimeText({ text, locale: 'en', isFromAsker: true, isForwarded: false, isOtherStepArmed: false, replyToMessageId: null, promptMessageId, ...overrides });
}

describe('a text while the bot waits for a time', () => {
  it('a time within the limits from the person who tapped is taken', () => {
    assert.deepEqual(decide('1d 12h'), { kind: 'apply', hours: 36 });
    assert.deepEqual(decide('6', { replyToMessageId: promptMessageId }), { kind: 'apply', hours: 6 });
  });

  it('a time out of the limits gets its hint and the step waits on', () => {
    assert.deepEqual(decide('0'), { kind: 'hint', problem: 'tooShort' });
    assert.deepEqual(decide('31d'), { kind: 'hint', problem: 'tooLong' });
    assert.deepEqual(decide('1.5h'), { kind: 'hint', problem: 'tooShort' });
  });

  it('an attempt that is no time gets the hint: it starts with a number and has at most one word besides numbers and units', () => {
    // «3 bugs» is a hint too: by its shape it is the typo «6 чсов», and the hint says the agent did not get it.
    for (const text of ['3 bugs', '6 чсов', '30 min', '12:00', '1d 12h tomorrow', '12345678901234567890 whatever']) {
      assert.deepEqual(decide(text), { kind: 'hint', problem: 'unreadable' }, text);
    }
    assert.deepEqual(decide('0.5h'), { kind: 'hint', problem: 'tooShort' });
    assert.deepEqual(decide('99 days'), { kind: 'hint', problem: 'tooLong' });
    assert.deepEqual(decide('3'), { kind: 'apply', hours: 3 });
  });

  it('a reply to the prompt with at most one such word is an attempt too', () => {
    for (const text of ['tomorrow', 'в 6', 'about 2 days']) {
      assert.deepEqual(decide(text, { replyToMessageId: promptMessageId }), { kind: 'hint', problem: 'unreadable' }, text);
    }
  });

  it('any other text of that person goes to the agent and ends the step', () => {
    for (const text of ['fix 3 bugs', 'ok', 'thanks', '3 bugs in login', '1) fix the build', '6 hours or so', 'in 5 mins', 'please look at issue 4312 once more']) {
      assert.deepEqual(decide(text), { kind: 'release' }, text);
    }
    assert.deepEqual(decide('2 вопроса по коду', { locale: 'ru' }), { kind: 'release' });
    assert.deepEqual(decide('until the evening, please', { replyToMessageId: promptMessageId }), { kind: 'release' });
  });

  it('counts the words of a language written without spaces', () => {
    assert.deepEqual(decide('3つのバグを直して', { locale: 'ja' }), { kind: 'release' });
    assert.deepEqual(decide('3个错误要修', { locale: 'zh' }), { kind: 'release' });
    assert.deepEqual(decide('5分', { locale: 'ja' }), { kind: 'hint', problem: 'unreadable' });
  });

  it('a reply to another message is meant for that message, a time or not', () => {
    for (const text of ['6', '6h', '30 min']) assert.deepEqual(decide(text, { replyToMessageId: promptMessageId - 1 }), { kind: 'release' }, text);
  });

  it('another person\'s message and a forward go their usual way, the step stays', () => {
    assert.deepEqual(decide('6h', { isFromAsker: false }), { kind: 'stays' });
    assert.deepEqual(decide('6h', { isForwarded: true }), { kind: 'stays' });
    assert.deepEqual(decide('6h', { isFromAsker: false, isOtherStepArmed: true }), { kind: 'release' });
  });

  it('another typed step armed meanwhile takes the text: this one ends', () => {
    assert.deepEqual(decide('6h', { isOtherStepArmed: true }), { kind: 'release' });
  });
});

describe('the hints', () => {
  /** How each language says that the agent did not get the message. */
  const notGivenWords: Readonly<Record<Locale, string>> = {
    en: 'the agent did not get',
    de: 'der Agent hat es nicht bekommen',
    fr: 'l’agent ne l’a pas reçu',
    es: 'el agente no lo ha recibido',
    pt: 'o agente não recebeu a mensagem',
    ru: 'агенту это не передано',
    zh: '也没有发给智能体',
    ja: 'エージェントには送っていません',
    hi: 'एजेंट को नहीं भेजा गया',
    uz: 'agentga yuborilmadi',
    ka: 'აგენტს არ გადაეცა',
    uk: 'агенту це не передано',
  };

  it('each says that the agent did not get the text, in every language', () => {
    for (const locale of localeCodes) {
      for (const key of ['questionWait.inputUnclear', 'questionWait.inputTooShort', 'questionWait.inputTooLong']) {
        const hint = runWithLocale(locale, () => t(key));
        assert.ok(hint.includes(notGivenWords[locale]), `${locale} ${key}: ${hint}`);
      }
    }
  });
});
