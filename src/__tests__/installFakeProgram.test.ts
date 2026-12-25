/**
 * @description `e2e/installFakeProgram.ts`, the way a flow swaps a fake program while the bot may be starting it: the script at the path is
 * replaced, never written over. Checked on the old file itself, held open across the swap — not by starting the program at the right moment.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { installFakeProgram } from './e2e/installFakeProgram';

let directory: string;

before(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'install-fake-program-'));
});

after(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

it('a fake program is swapped by a new file: what reads the old one still gets all of it, the next start runs the new one, and nothing else is left in the folder', () => {
  const programPath = path.join(directory, 'claude');
  installFakeProgram(programPath, ['#!/bin/sh', 'echo first']);
  const oldProgram = fs.openSync(programPath, 'r');
  try {
    assert.equal(spawnSync(programPath, { encoding: 'utf8' }).stdout, 'first\n');
    installFakeProgram(programPath, ['#!/bin/sh', 'echo second']);
    assert.equal(fs.readFileSync(oldProgram, 'utf8'), '#!/bin/sh\necho first\n', 'the old file was not written over');
    assert.equal(spawnSync(programPath, { encoding: 'utf8' }).stdout, 'second\n');
    assert.deepEqual(fs.readdirSync(directory), ['claude']);
  } finally {
    fs.closeSync(oldProgram);
  }
});
