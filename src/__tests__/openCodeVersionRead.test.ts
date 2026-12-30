/**
 * @description `readOpenCodeVersion` (`installManager.ts`), what `/version` and `/doctor` show of OpenCode: the binary the server
 * runs (`OPENCODE_BIN`, PATH, `~/.npm-global/bin`) asked for its version with a deadline a loaded host needs. A binary that is
 * there but slow or failing is «there but gave no version», never «missing»: the old check gave up after 1.5 s and called a slow
 * OpenCode «not found in PATH». How `/doctor` words each case: `doctorLine.test.ts` › the opencode line.
 */

import { after, afterEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { versionReadTestBinDir, versionReadTestHome } from './openCodeVersionRead.testSetup';
import { openCodeVersionReadTimeoutMs, readOpenCodeVersion } from '../installManager';

const isPosix = process.platform !== 'win32';

/** A fake `opencode` that prints `output` after `delaySeconds` and exits with `exitCode`. */
function writeFakeOpenCode(name: string, { delaySeconds = 0, output = '', exitCode = 0 }: { delaySeconds?: number; output?: string; exitCode?: number }): string {
  const binaryPath = path.join(versionReadTestBinDir, name);
  fs.writeFileSync(binaryPath, `#!/bin/sh\nPATH=/usr/bin:/bin\nsleep ${delaySeconds}\nprintf '%s\\n' '${output}'\nexit ${exitCode}\n`, { mode: 0o755 });
  return binaryPath;
}

afterEach(() => {
  delete process.env.OPENCODE_BIN;
});

after(() => {
  fs.rmSync(versionReadTestHome, { recursive: true, force: true });
});

test('the deadline is longer than the 1.5 s a slow OpenCode took on a loaded host', () => {
  assert.ok(openCodeVersionReadTimeoutMs > 1_500);
});

test('an OpenCode that answers slowly is read, with the version out of its output', { skip: !isPosix && 'POSIX shell scripts' }, async () => {
  process.env.OPENCODE_BIN = writeFakeOpenCode('slow-opencode', { delaySeconds: 0.3, output: 'opencode v1.17.11' });
  assert.deepEqual(await readOpenCodeVersion(5_000), { version: '1.17.11' });
});

test('an OpenCode that outlives the deadline is there but gave no version — not missing', { skip: !isPosix && 'POSIX shell scripts' }, async () => {
  process.env.OPENCODE_BIN = writeFakeOpenCode('stuck-opencode', { delaySeconds: 5, output: '1.0.0' });
  assert.deepEqual(await readOpenCodeVersion(200), { version: null, failureReason: 'timed out after 200 ms', isBinaryMissing: false, isEndedByItself: false });
});

test('an OpenCode that fails or prints no version is there but gave no version, with why', { skip: !isPosix && 'POSIX shell scripts' }, async () => {
  process.env.OPENCODE_BIN = writeFakeOpenCode('failing-opencode', { exitCode: 1 });
  assert.deepEqual(await readOpenCodeVersion(5_000), { version: null, failureReason: 'exit 1', isBinaryMissing: false, isEndedByItself: true });
  process.env.OPENCODE_BIN = writeFakeOpenCode('quiet-opencode', { output: 'no version here' });
  assert.deepEqual(await readOpenCodeVersion(5_000), { version: null, failureReason: 'printed nothing', isBinaryMissing: false, isEndedByItself: true });
});

test('an OpenCode that is found but cannot start (ENOENT: its script\'s interpreter is gone) is there, not missing; a link to nothing is not found at all', { skip: !isPosix && 'POSIX links and shebangs' }, async () => {
  const noInterpreter = path.join(versionReadTestBinDir, 'no-interpreter-opencode');
  fs.writeFileSync(noInterpreter, '#!/nonexistent/interpreter\n', { mode: 0o755 });
  process.env.OPENCODE_BIN = noInterpreter;
  assert.deepEqual(await readOpenCodeVersion(5_000), { version: null, failureReason: 'exit ENOENT', isBinaryMissing: false, isEndedByItself: false });
  // A link to nothing is not found by the lookup (it follows links): no binary — «missing» is true, and auto-install would run.
  const danglingLink = path.join(versionReadTestBinDir, 'opencode');
  fs.symlinkSync(path.join(versionReadTestBinDir, 'gone'), danglingLink);
  delete process.env.OPENCODE_BIN;
  try {
    const reading = await readOpenCodeVersion(5_000);
    assert.equal(reading.version === null && reading.isBinaryMissing, true);
  } finally {
    fs.rmSync(danglingLink);
  }
});

test('no OpenCode where the server looks for one is missing, and nothing is started', async () => {
  process.env.OPENCODE_BIN = path.join(versionReadTestBinDir, 'not-there');
  const reading = await readOpenCodeVersion(5_000);
  assert.equal(reading.version, null);
  assert.equal(reading.version === null && reading.isBinaryMissing, true);
});
