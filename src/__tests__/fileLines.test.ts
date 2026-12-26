/**
 * @description The walk through a file's lines in steps of 1 MB, from either end (`utils/fileLines.ts`): the same lines as the file split at its
 * newlines, wherever a step cuts them, and no more of the file read than the walk needs. What it is for: `longClaudeTranscript.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { walkFileLinesBackwards, walkFileLinesBackwardsSync, walkFileLinesSync, type TakeLine } from '../utils/fileLines';

const mb = 1024 * 1024;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'file-lines-'));
const filePath = path.join(directory, 'file.jsonl');

interface Line {
  text: string;
  start: number;
}

function getExpectedLines(text: string): Line[] {
  let start = 0;
  return text.split('\n').flatMap((line) => {
    const lineStart = start;
    start += Buffer.byteLength(line) + 1;
    return line === '' ? [] : [{ text: line, start: lineStart }];
  });
}

/** The lines a walk hands on, up to `maxLines`; `size` is what the walk returned. */
async function collectLines(walk: (target: string, takeLine: TakeLine) => number | null | Promise<number | null>, maxLines = Infinity, target = filePath) {
  const lines: Line[] = [];
  const size = await walk(target, (lineBytes, start) => {
    lines.push({ text: lineBytes.toString('utf8'), start });
    return lines.length >= maxLines;
  });
  return { lines, size };
}

afterEach(() => { mock.restoreAll(); });
after(() => { fs.rmSync(directory, { recursive: true, force: true }); });

describe('the lines of a file, whatever a step cuts', () => {
  for (const { what, text } of [
    { what: 'an empty file', text: '' },
    { what: 'one newline', text: '\n' },
    { what: 'empty lines are left out', text: '\n\none\n\n\ntwo\n\n' },
    { what: 'a last line without a newline', text: 'one\ntwo' },
    { what: 'a newline is the last byte of a step', text: `${'a'.repeat(mb - 1)}\n${'b'.repeat(mb - 1)}\n` },
    { what: 'a newline is the first byte of a step', text: `${'a'.repeat(mb)}\n${'b'.repeat(mb - 1)}\nc` },
    { what: 'a line over several steps', text: `first\n${'long '.repeat(mb)}\nlast\n` },
    { what: 'a letter of several bytes on every border', text: `x${'ж€'.repeat(mb)}\n${'🙂'.repeat(mb / 2)}\nend\n` },
  ]) {
    it(what, async () => {
      fs.writeFileSync(filePath, text);
      const expected = { lines: getExpectedLines(text), size: Buffer.byteLength(text) };
      const backwards = { ...expected, lines: [...expected.lines].reverse() };
      assert.deepEqual(await collectLines(walkFileLinesSync), expected);
      assert.deepEqual(await collectLines(walkFileLinesBackwardsSync), backwards);
      assert.deepEqual(await collectLines(walkFileLinesBackwards), backwards);
    });
  }
});

describe('only what is needed is read', () => {
  const text = `first\n${`${'x'.repeat(1023)}\n`.repeat(5 * 1024)}last\n`;

  for (const { what, walk, line } of [
    { what: 'from the start', walk: walkFileLinesSync, line: 'first' },
    { what: 'from the end', walk: walkFileLinesBackwardsSync, line: 'last' },
  ]) {
    it(what, async () => {
      fs.writeFileSync(filePath, text);
      const reads = mock.method(fs, 'readSync');
      const { lines, size } = await collectLines(walk, 1);
      assert.deepEqual({ lines: lines.map((taken) => taken.text), size, reads: reads.mock.callCount() }, { lines: [line], size: text.length, reads: 1 });
    });
  }
});

describe('a file that cannot be read', () => {
  it('that is not there: no line, no size', async () => {
    for (const walk of [walkFileLinesSync, walkFileLinesBackwardsSync, walkFileLinesBackwards]) {
      assert.deepEqual(await collectLines(walk, Infinity, path.join(directory, 'nope')), { lines: [], size: null });
    }
  });

  it('that is cut shorter during the walk: the lines handed so far, no size', async () => {
    fs.writeFileSync(filePath, `first\n${'x'.repeat(2 * mb)}\nlast\n`);
    const lines: string[] = [];
    const size = walkFileLinesSync(filePath, (lineBytes) => {
      lines.push(lineBytes.toString('utf8'));
      fs.truncateSync(filePath, 10);
      return false;
    });
    assert.deepEqual({ lines, size }, { lines: ['first'], size: null });
  });
});
