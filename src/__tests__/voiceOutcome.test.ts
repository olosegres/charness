/**
 * @description The record of the last voice note (`utils/voiceOutcome.ts`): its error is cleaned before it is stored — no bot
 * token, no link beyond its host, no folders of a path, no key — and kept to one short line. That `/doctor` shows the record after
 * a real voice note: `telegramCommandsE2e.test.ts` › the voice steps.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { createVoiceOutcomeRecord, getSafeVoiceErrorText, voiceErrorInputMaxLength, voiceErrorTextMaxLength } from '../utils/voiceOutcome';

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

test('a folder whose name holds a space is cut away too: Windows and POSIX', () => {
  assert.equal(getSafeVoiceErrorText('cannot read C:\\Users\\John Smith\\AppData\\Local\\Temp\\voice.ogg'), 'cannot read voice.ogg');
  assert.equal(getSafeVoiceErrorText("open '/home/john smith/.charness/files/x.ogg' failed"), "open 'x.ogg' failed");
  assert.equal(getSafeVoiceErrorText('ENOENT /home/john smith/x.ogg'), 'ENOENT x.ogg', 'unquoted, at the end');
  assert.equal(
    getSafeVoiceErrorText('cannot copy /tmp/a.ogg to /home/john smith/b.ogg'),
    'cannot copy a.ogg to b.ogg',
    'the words between two paths are no folder of either',
  );
});

test('a Windows folder with an apostrophe, a UNC or relative path: no folder stays', () => {
  assert.equal(getSafeVoiceErrorText("open 'C:\\Users\\Sean O'Brien\\AppData\\Local\\Temp\\x.ogg'"), "open 'x.ogg'");
  assert.equal(getSafeVoiceErrorText('cannot read \\\\fileserver\\john\\voice.ogg'), 'cannot read voice.ogg');
  assert.equal(getSafeVoiceErrorText('cannot read Users\\john\\voice.ogg'), 'cannot read voice.ogg');
});

test('a network path keeps no folder, a space in one included; a doubled-backslash path neither', () => {
  assert.equal(getSafeVoiceErrorText('cannot read \\\\fileserver\\John Smith\\voice.ogg'), 'cannot read voice.ogg');
  assert.equal(getSafeVoiceErrorText("FileNotFoundError: 'C:\\\\Users\\\\John Smith\\\\AppData\\\\voice.ogg'"), "FileNotFoundError: 'voice.ogg'");
});

test('a quoted Windows path followed by a later backslash keeps the text between them', () => {
  assert.equal(getSafeVoiceErrorText("open 'C:\\Temp\\x.ogg' (see logs\\sidecar.log)"), "open 'x.ogg' (see logs\\sidecar.log)");
  assert.equal(getSafeVoiceErrorText("open 'C:\\Users\\Sean O'Brien\\x.ogg' failed"), "open 'x.ogg' failed", 'an apostrophe inside a name is still part of it');
});

test('every cleaning rule takes linear time: a 64 KB error of any shape, read whole, is cleaned at once', () => {
  // The input limit is raised for this test, so the rules themselves are timed, not the 4 KB cut that bounds them in use. A rule that
  // scanned to the end once per start took seconds here (one long word: 0.45 s already at 16 KB; ` \,` repeated: 0.3 s at 16 KB).
  const length = 64 * 1024;
  const shapes: Record<string, string> = {
    'one long word': 'A'.repeat(length),
    'a word with one backslash': `x ${'A'.repeat(length / 2)}\\${'B'.repeat(length / 2)}`,
    'backslash, space': 'a\\ '.repeat(length / 3),
    'space, backslash, comma': ' \\,'.repeat(length / 3),
    'space, two backslashes, comma': ' \\\\,'.repeat(length / 4),
    'network folders with spaces': ' \\\\a \\'.repeat(length / 6),
    'equals, slash, comma': '=/,'.repeat(length / 3),
    'equals, slash, bracket': '=/a(/'.repeat(length / 5),
    'relative words': 'a\\b\\ '.repeat(length / 5),
    'doubled drive paths': ' C:\\\\(\\\\'.repeat(length / 8),
    'dotted run': 'a.'.repeat(length / 2),
    'base64': 'QUJD+REVG/aGk='.repeat(length / 14),
    'slashes after spaces': ' /a /a'.repeat(length / 6),
  };
  for (const [shape, text] of Object.entries(shapes)) {
    const startedAt = performance.now();
    getSafeVoiceErrorText(text, length);
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 200, `${shape}: ${elapsedMs.toFixed(0)} ms for ${text.length} characters`);
  }
});

test('an error longer than the input limit is cut at a word before the cleaning; one giant word is hidden whole', () => {
  const startedAt = performance.now();
  assert.equal(getSafeVoiceErrorText(`HTTP 500: ${'word '.repeat(40_000)}`).startsWith('HTTP 500: word word'), true);
  // A dotted word: the key rule does not hide it, so only the cut can.
  assert.equal(getSafeVoiceErrorText('a.'.repeat(50_000)), '<hidden>');
  assert.ok(performance.now() - startedAt < 1000, 'a 100 000-character error takes well under a second');
  // The cut falls 20 characters into the token: a plain slice would keep `123456789:AAHfakeFak`, which no rule recognises.
  const tokenAcrossTheCut = `${'w '.repeat((voiceErrorInputMaxLength - 20) / 2)}123456789:AAHfakeFakeFakeFakeFakeFakeFakeFake12`;
  assert.ok(!getSafeVoiceErrorText(tokenAcrossTheCut).includes('AAHfake'), 'a token the cut goes through is dropped, not half kept');
});

test('a cut over the limit ends at the last line break: a path with a space in a folder name is never split into a «file name»', () => {
  // The limit falls inside `Smith`: cut at a space, `C:\Users\John` would be left, and `John` kept as its file name.
  const firstLine = 'HTTP 500: engine down\n';
  const filler = 'w '.repeat((voiceErrorInputMaxLength - 16 - firstLine.length) / 2);
  const text = `${firstLine}${filler}C:\\Users\\John Smith\\voice.ogg failed`;
  assert.equal(text.indexOf('Smith') + 2, voiceErrorInputMaxLength, 'the limit falls inside the folder name');
  assert.equal(getSafeVoiceErrorText(text), 'HTTP 500: engine down');
});

test('two relative paths on one line stay apart, the words between them kept', () => {
  assert.equal(getSafeVoiceErrorText('open \\\\srv\\a.txt or \\\\srv\\b.txt'), 'open a.txt or b.txt', 'two network paths too');
  assert.equal(getSafeVoiceErrorText('cannot read \\\\fileserver\\John Smith\\voice.ogg'), 'cannot read voice.ogg', 'a folder name with a space inside still is one');
  assert.equal(getSafeVoiceErrorText('cannot open logs\\a.txt or cache\\b.txt'), 'cannot open logs\\a.txt or cache\\b.txt');
  assert.equal(getSafeVoiceErrorText('cannot open Users\\john\\a.txt or cache\\b.txt'), 'cannot open a.txt or cache\\b.txt');
});

test('the error after a POSIX path (`<file>: <error>`) stays: it is no folder', () => {
  assert.equal(getSafeVoiceErrorText('/tmp/voice.ogg: Input/output error'), 'voice.ogg: Input/output error');
  assert.equal(getSafeVoiceErrorText('cannot decode /tmp/x.ogg: expected audio/ogg'), 'cannot decode x.ogg: expected audio/ogg');
  assert.equal(getSafeVoiceErrorText('open /srv/a:b/x.ogg'), 'open x.ogg', 'a folder name with a colon inside is still a folder');
});

test('a long number — a chat, topic or user id, a timestamp — is hidden; short numbers stay', () => {
  assert.equal(getSafeVoiceErrorText("EACCES: permission denied, open 'voice_-1001234567890_42.ogg'"), "EACCES: permission denied, open 'voice_-<number>_42.ogg'");
  assert.equal(
    getSafeVoiceErrorText("EACCES: permission denied, open 'voice_-1001234567890_42_1733740000000.ogg'"),
    "EACCES: permission denied, open '<hidden>.ogg'",
    'a name long enough to pass for a key goes whole',
  );
  assert.equal(
    getSafeVoiceErrorText('bad key sk-proj-abcdefgh12345678ijklmnopqrstuvwxyz'),
    'bad key <hidden>',
    'a key with digits in it is hidden whole, never split by the id rule into pieces short enough to stay',
  );
  assert.equal(getSafeVoiceErrorText('HTTP 429: retry after 20000 ms on port 42921'), 'HTTP 429: retry after 20000 ms on port 42921');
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
