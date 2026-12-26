/**
 * @description `utils/codeBlocks.ts`: where a text cut into pieces stands between code blocks, and how a block is closed at the end of one
 * message and opened again in the next. The whole way of an answer, cut at any moment: `codeBlockStaysOne.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkIsInCodeBlock, closeCodeBlock, getCodeBlockState, openCodeBlockAgain, outsideCodeBlocks } from '../utils/codeBlocks';

const text = 'Look:\n```js\nrunFirst();\n\n  runNext();\n```\nA `word`, then ```sh ls``` in one line.\n```inline``` too.\n~\n````\nlast\n````\nEnd.';

describe('getCodeBlockState', () => {
  it('the same whether the text comes whole or in pieces cut anywhere, a fence included', () => {
    const whole = getCodeBlockState(text);
    assert.deepEqual(whole, { isInBlock: false, lineInProgress: '-' });
    for (let first = 0; first <= text.length; first += 1) {
      for (const second of [first, first + 1, first + 7, text.length]) {
        const pieces = [text.slice(0, first), text.slice(first, second), text.slice(Math.max(first, second))];
        const state = pieces.reduce((before, piece) => getCodeBlockState(piece, before), outsideCodeBlocks);
        assert.deepEqual(state, whole, `cut at ${first} and ${second}`);
      }
    }
  });

  it('a fence counts as soon as it stands there; a line with code in it between backticks is none', () => {
    const checkIsCode = (before: string): boolean => checkIsInCodeBlock(getCodeBlockState(before));
    assert.deepEqual(['Look:\n```', '```js', '```js\nrun();', '  ```\nrun();'].map(checkIsCode), [true, true, true, true]);
    assert.deepEqual(['Look:\n``', '```js\nrun();\n```', '```sh ls```\n', 'Say ``` to open one\n'].map(checkIsCode), [false, false, false, false]);
  });
});

describe('openCodeBlockAgain', () => {
  const openRest = (before: string, rest: string): string => openCodeBlockAgain(rest, getCodeBlockState(before));

  it('the rest of a block is a block; its line breaks and indents stay', () => {
    assert.equal(openRest('```js\nrunFirst();', '\n  runNext();\n```\nEnd.'), '```\n  runNext();\n```\nEnd.');
    assert.equal(openRest('```js\nrunFi', 'rst();\n```'), '```\nrst();\n```');
  });

  it('a block that ends right there is not opened to stay empty', () => {
    assert.equal(openRest('```js\nrun();', '\n```\n\nEnd.'), 'End.');
    assert.equal(openRest('```js\nrun();\n', '```'), '');
    assert.equal(openRest('```js\nrun();\n``', '`\nEnd.'), 'End.');
    assert.equal(openRest('```js\nrun();\n```', '\nEnd.'), 'End.');
  });

  it('cut in the line that opens the block', () => {
    assert.equal(openRest('Look:\n```', 'js\nrun();\n```'), '```js\nrun();\n```');
    assert.equal(openRest('Look:\n```js', '\nrun();\n```'), '```\nrun();\n```');
    assert.equal(openRest('Look:\n``', '`js\nrun();\n```'), '```js\nrun();\n```');
  });

  it('outside of a block the rest is as it was, without the blank lines before it', () => {
    assert.equal(openRest('Look.', '\n\nThen `run` it.'), 'Then `run` it.');
    assert.equal(openRest('`', 'run` it.'), 'run` it.');
  });

  it('the opening line may name the language again', () => {
    assert.equal(openCodeBlockAgain('\nrunNext();', getCodeBlockState('```js\nrunFirst();'), '```js'), '```js\nrunNext();');
  });
});

describe('closeCodeBlock', () => {
  it('closes a block that is open at the end, leaves out one with nothing in it, and touches nothing else', () => {
    assert.equal(closeCodeBlock('```js\nrun();'), '```js\nrun();\n```');
    assert.equal(closeCodeBlock('```js\nrun();\n'), '```js\nrun();\n```');
    assert.equal(closeCodeBlock('Look:\n```js\n'), 'Look:');
    assert.equal(closeCodeBlock(text), text);
  });
});
