/**
 * What of an OpenCode error text a topic shows: the reason in the provider's words, without the stack of OpenCode's own code and
 * without the credentials of a web address (the other credentials: `openCodeAbortErrorSwallow.test.ts`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getOpenCodeErrorMessage, redactOpenCodeCredentials } from '../utils/openCodeErrorText';

describe('getOpenCodeErrorMessage: the stack trace', () => {
  it('cuts a stack from its first line, one without a position included', () => {
    const position = '    at SessionPrompt.getModel (/$bunfs/root/src/index.js:101:7)';
    for (const first of ['at <anonymous>', 'at async <anonymous>', 'at new Promise (<anonymous>)', 'at new Session', 'at async Promise.all (index 0)', 'at Array.map (native)', 'at native']) {
      assert.equal(getOpenCodeErrorMessage(`ModelError: gone\n    ${first}\n${position}\n    at last`), 'gone', first);
    }
    assert.equal(getOpenCodeErrorMessage(`ModelError: gone\r\n    at <anonymous>\r\n${position}\r\n`).trimEnd(), 'gone');
  });

  it('keeps the provider\'s own words that begin with "at", also right above a stack', () => {
    const words = 'Request rejected:\n  at most 5 images are allowed';
    assert.equal(getOpenCodeErrorMessage(words), words);
    assert.equal(getOpenCodeErrorMessage(`${words}\n    at <anonymous>\n    at f (/a.js:1:2)`), words);
  });

  it('is done at once with a very long foreign trace: the whole bot waits for it', () => {
    // Java names one number per line, so none of these is a stack line of OpenCode's.
    const foreignTrace = '\n    at com.example.Handler.run(Handler.java:12)'.repeat(12_000);
    const ownStack = `${'\n    at <anonymous>'.repeat(12_000)}\n    at f (/a.js:1:2)`;
    for (const [name, text] of Object.entries({ foreignTrace, ownStack, both: foreignTrace + ownStack })) {
      const startedAt = performance.now();
      assert.match(getOpenCodeErrorMessage(`Request rejected${text}`), /^Request rejected/);
      const tookMs = performance.now() - startedAt;
      assert.ok(tookMs < 1_000, `${name}: ${Math.round(tookMs)} ms`);
    }
  });
});

describe('redactOpenCodeCredentials: the credentials in a web address', () => {
  it('cuts out what stands before the `@`, and nothing else of the text', () => {
    const cases: Array<[text: string, shown: string]> = [
      ['GET https://user:pa55@host.example/v1 failed', 'GET https://[redacted]@host.example/v1 failed'],
      ['a bare one: https://t0ps3cret@host.example', 'a bare one: https://[redacted]@host.example'],
      ['postgres://a:b@db.example, redis://:c@cache.example', 'postgres://[redacted]@db.example, redis://[redacted]@cache.example'],
      ['git+ssh://git:d@host.example', 'git+ssh://[redacted]@host.example'],
      ['x://y://e@host.example', 'x://y://[redacted]@host.example'],
      ['https://f@g@host.example', 'https://[redacted]@g@host.example'],
      // No credentials: an address without them, a path with an `@`, a mail address, no scheme.
      ['https://host.example/@scope/package', 'https://host.example/@scope/package'],
      ['https://host.example ask me@host.example', 'https://host.example ask me@host.example'],
      ['://h@host.example and -://h@host.example', '://h@host.example and -://h@host.example'],
    ];
    for (const [text, shown] of cases) assert.equal(redactOpenCodeCredentials(text), shown);
  });

  it('is done at once with a very long text without a break: the whole bot waits for it', () => {
    const longTextLength = 100_000;
    const getRepeated = (part: string): string => part.repeat(longTextLength / part.length);
    const longTexts = {
      letters: getRepeated('a'), base64: getRepeated('Ab3_'), schemes: getRepeated('a://'), address: `https://${getRepeated('a')}`, addresses: getRepeated('https://aaaaaaaa'), keys: getRepeated('key_'),
    };
    for (const [name, text] of Object.entries(longTexts)) {
      const startedAt = performance.now();
      const shown = redactOpenCodeCredentials(`${text} https://user:pa55@host.example`);
      const tookMs = performance.now() - startedAt;
      assert.ok(shown.endsWith(' https://[redacted]@host.example'), name);
      assert.ok(tookMs < 1_000, `${name}: ${Math.round(tookMs)} ms`);
    }
  });
});
