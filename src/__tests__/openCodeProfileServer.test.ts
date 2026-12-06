/**
 * `adapters/openCodeProfileServer.ts` — stopping a named OpenCode login's server for good when the account is removed:
 * the process an earlier bot run left (known only from its record file) is ended, the record goes, and the server never
 * starts again. The process is a decoy the test starts itself, never a real OpenCode server.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createOpenCodeProfileServer } from '../adapters/openCodeProfileServer';
import { checkIsProcessIdentityCurrent } from '../installManager';
import { createOpenCodeProfile } from '../utils/openCodeProfiles';

const decoyLifetimeSeconds = '60';
/** A binary that does nothing: should the stop's gate ever break, a start fails at once instead of launching a real `opencode serve`. */
const inertOpenCodeBinary = '/usr/bin/true';
const fixturePassword = 'a'.repeat(43);
const fixturePort = 1;

function readStartToken(pid: number): string {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
}

test('stop ends the server an earlier bot run left, removes its record, and the server never starts again', { skip: process.platform !== 'linux' }, async (context) => {
  const savedOpenCodeBinary = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = inertOpenCodeBinary;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-profile-server-'));
  // Its own process group, as a hosted server is: the stop signals the group.
  const decoy = spawn('sleep', [decoyLifetimeSeconds], { detached: true, stdio: 'ignore' });
  context.after(() => {
    if (decoy.exitCode === null && decoy.signalCode === null) decoy.kill('SIGKILL');
    fs.rmSync(directory, { recursive: true, force: true });
    if (savedOpenCodeBinary === undefined) delete process.env.OPENCODE_BIN;
    else process.env.OPENCODE_BIN = savedOpenCodeBinary;
  });
  assert.ok(decoy.pid, 'the decoy runs');
  const identity = { pid: decoy.pid, startToken: readStartToken(decoy.pid) };
  const profile = createOpenCodeProfile(directory, 'second', 'Second', 'openai');
  const recordFile = path.join(profile.dataHome, '.server');
  fs.writeFileSync(recordFile, JSON.stringify({ ...identity, port: fixturePort, password: fixturePassword }));
  let crashCount = 0;
  const server = createOpenCodeProfileServer(profile, () => { crashCount += 1; });

  await server.stop();

  assert.equal(checkIsProcessIdentityCurrent(identity), false, 'the left-over process is gone');
  assert.equal(fs.existsSync(recordFile), false);
  assert.equal(server.checkIsRunning(), false);
  await assert.rejects(server.ensure(), /removed/);
  await assert.rejects(server.restart(), /removed/);
  assert.equal(crashCount, 0, 'a stop is never reported as a crash');
});
