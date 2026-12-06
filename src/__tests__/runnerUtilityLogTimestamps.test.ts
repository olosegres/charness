/**
 * @description `runnerUtility/logTimestamps.ts`: every line a runner's service writes to its log starts with the ISO time, so the link's side can be lined up with
 * the machine's own logs (`pmset -g log` on a Mac). The real link's output is checked by the link flow (`runnerLinkE2e.test.ts`).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTimestampedWriter } from '../runnerUtility/logTimestamps';
import { createCommandOutput } from '../runnerUtility/runnerCli';
import { createGuiAgentDeps } from '../runnerUtility/guiAgent';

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

describe('which output is stamped', () => {
  const stamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z charness-runner: x\n$/;

  function write(command: string, isTerminal: boolean): { out: string; err: string } {
    const written = { out: '', err: '' };
    const output = createCommandOutput(command, { writeOut: (text) => { written.out += text; }, writeErr: (text) => { written.err += text; }, isTerminal });
    output.writeOut('charness-runner: x\n');
    // What the program writes when `main` rejects: the same writer, so the line that says when the link crashed has its time too.
    output.writeErr('charness-runner: x\n');
    return written;
  }

  it('`run` and `gui-agent` into a file (their service logs): both streams, the fatal line included', () => {
    for (const command of ['run', 'gui-agent']) {
      const written = write(command, false);
      assert.match(written.out, stamp, command);
      assert.match(written.err, stamp, command);
    }
  });

  it('a terminal, and every other command, keep plain lines', () => {
    assert.deepEqual(write('run', true), { out: 'charness-runner: x\n', err: 'charness-runner: x\n' });
    assert.deepEqual(write('status', false), { out: 'charness-runner: x\n', err: 'charness-runner: x\n' });
  });

  it('the login session\'s agent reports its errors (a request it could not answer, a step it could not start) through the line it is given — the command\'s stamped one — not straight to stderr', () => {
    const reported: string[] = [];
    createGuiAgentDeps(() => ({}), (line) => { reported.push(line); }).reportError('the answer of request r1 could not be written');
    assert.deepEqual(reported, ['the answer of request r1 could not be written']);
  });
});
