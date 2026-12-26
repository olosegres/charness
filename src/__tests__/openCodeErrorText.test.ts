/** What of an OpenCode error text a topic shows: the reason in the provider's words, without the stack of OpenCode's own code. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getOpenCodeErrorMessage } from '../utils/openCodeErrorText';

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
