/**
 * @description `runnerUtility/logTimestamps.ts`: every line a runner's service writes to its log starts with the ISO time, so the link's side can be lined up with
 * the machine's own logs (`pmset -g log` on a Mac). The real link's output is checked by the link flow (`runnerLinkE2e.test.ts`).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTimestampedWriter } from '../runnerUtility/logTimestamps';

describe('createTimestampedWriter', () => {
  const at = new Date('2026-12-06T00:27:10.123Z');

  function collect(): { written: string[]; write: (text: string) => void } {
    const written: string[] = [];
    return { written, write: createTimestampedWriter((text) => { written.push(text); }, () => at) };
  }

  it('puts the ISO time before each line, several lines of one write included', () => {
    const { written, write } = collect();
    write('charness-runner: one\ncharness-runner: two\n');
    assert.equal(written.join(''), '2026-12-06T00:27:10.123Z charness-runner: one\n2026-12-06T00:27:10.123Z charness-runner: two\n');
  });

  it('a line written in pieces gets ONE stamp, at its start; nothing is held back between writes', () => {
    const { written, write } = collect();
    write('charness-runner: checking');
    assert.equal(written.join(''), '2026-12-06T00:27:10.123Z charness-runner: checking', 'the piece is passed on at once');
    write(' … done\nnext');
    write('\n');
    assert.equal(written.join(''), '2026-12-06T00:27:10.123Z charness-runner: checking … done\n2026-12-06T00:27:10.123Z next\n');
  });

  it('a blank line is stamped as a line; an empty write writes nothing', () => {
    const { written, write } = collect();
    write('');
    write('\nPaired\n');
    assert.equal(written.join(''), '2026-12-06T00:27:10.123Z \n2026-12-06T00:27:10.123Z Paired\n');
  });
});
