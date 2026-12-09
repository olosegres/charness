/**
 * @description The record of the last voice note (`utils/voiceOutcome.ts`): its error is cleaned before it is stored — no bot
 * token, no link beyond its host, no folders of a path, no key — and kept to one short line. That `/doctor` shows the record after
 * a real voice note: `telegramCommandsE2e.test.ts` › the voice steps.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { createVoiceOutcomeRecord, getSafeVoiceErrorText, voiceErrorTextMaxLength } from '../utils/voiceOutcome';

const fakeBotToken = '123456789:AAHfakeFakeFakeFakeFakeFakeFakeFake12';

test('a link keeps only its scheme and host: the file link\'s path carries the bot token', () => {
  const error = `request to https://api.telegram.org/file/bot${fakeBotToken}/voice/file_7.oga failed, reason: socket hang up`;
  const safe = getSafeVoiceErrorText(error);
  assert.equal(safe, 'request to https://api.telegram.org failed, reason: socket hang up');
  assert.ok(!safe.includes('123456789'), 'no part of the token');
});

test('a bot token outside a link is hidden too', () => {
  assert.equal(getSafeVoiceErrorText(`getFile failed for ${fakeBotToken}`), 'getFile failed for <token>');
});

test('a path keeps only its file name; a key-like run is hidden', () => {
  assert.equal(
    getSafeVoiceErrorText("ENOENT: no such file or directory, open '/home/user/.charness/files/voice.ogg'"),
    "ENOENT: no such file or directory, open 'voice.ogg'",
  );
  assert.equal(getSafeVoiceErrorText('cannot read C:\\Users\\user\\AppData\\Local\\Temp\\voice.ogg'), 'cannot read voice.ogg');
  assert.equal(
    getSafeVoiceErrorText('HTTP 401: Incorrect API key provided: gsk_abcdefghijklmnopqrstuvwxyz0123456789ABCD'),
    'HTTP 401: Incorrect API key provided: <hidden>',
  );
  assert.equal(getSafeVoiceErrorText('HTTP 503: busy, try in 5/10 s'), 'HTTP 503: busy, try in 5/10 s', 'a slash inside words is no path');
});

test('the text is one line, cut to the kept length', () => {
  assert.equal(getSafeVoiceErrorText('HTTP 500:\n  {"error":\n  "down"}'), 'HTTP 500: {"error": "down"}');
  const long = getSafeVoiceErrorText(`HTTP 500: ${'word '.repeat(100)}`);
  assert.equal(long.length, voiceErrorTextMaxLength);
  assert.ok(long.endsWith('…'));
});

test('the record cleans a failure\'s error before it is kept, and names the engine only when one was reached', () => {
  assert.deepEqual(createVoiceOutcomeRecord({ isRecognised: true, engineId: 'q1' }, 1000), { at: 1000, isRecognised: true, engineId: 'q1' });
  assert.deepEqual(createVoiceOutcomeRecord({ isRecognised: true }, 1000), { at: 1000, isRecognised: true });
  assert.deepEqual(
    createVoiceOutcomeRecord({ isRecognised: false, error: `download failed: https://api.telegram.org/file/bot${fakeBotToken}/x.oga timed out` }, 2000),
    { at: 2000, isRecognised: false, error: 'download failed: https://api.telegram.org timed out' },
  );
});
