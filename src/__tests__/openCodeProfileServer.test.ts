/**
 * `adapters/openCodeProfileServer.ts` and `removeOpenCodeAccount` (`adapters/createAdapter.ts`) — stopping a named
 * OpenCode login's server for good when the account is removed: the process an earlier bot run left (known only from its
 * record file) is ended, the record goes, the server never starts again, and a removal takes the login's files away
 * first so nothing can start a new server for it. The process is a decoy the test starts itself, never a real server.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { removeOpenCodeAccount } from '../adapters/createAdapter';
import { createOpenCodeProfileServer } from '../adapters/openCodeProfileServer';
import { checkIsProcessIdentityCurrent, type ExternalProcessIdentity } from '../installManager';
import { getOpenCodeAuthFilePath } from '../utils/openCodeAuthLogin';
import { createOpenCodeProfile, getOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';

const decoyLifetimeSeconds = '60';
/** A binary that does nothing: should a stop's gate ever break, a start fails at once instead of launching a real `opencode serve`. */
const inertOpenCodeBinary = '/usr/bin/true';
const fixturePassword = 'a'.repeat(43);
const fixturePort = 1;
const isLinux = process.platform === 'linux';

function readStartToken(pid: number): string {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
}

interface LeftServerFixture {
  directory: string;
  profile: OpenCodeProfile;
  recordFile: string;
  identity: ExternalProcessIdentity;
}

/** A named login whose `.server` record names a decoy process in its own group, as a server an earlier bot run left would. */
function createLeftServerFixture(context: TestContext): LeftServerFixture {
  const savedOpenCodeBinary = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = inertOpenCodeBinary;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-profile-server-'));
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
  return { directory, profile, recordFile, identity };
}

test('stop ends the server an earlier bot run left, removes its record, and the server never starts again', { skip: !isLinux }, async (context) => {
  const { profile, recordFile, identity } = createLeftServerFixture(context);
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

test('removing an account deletes its sign-in, name and provider, then stops its server; the workers\' data stays', { skip: !isLinux }, async (context) => {
  const { directory, profile, recordFile, identity } = createLeftServerFixture(context);
  const authFile = getOpenCodeAuthFilePath({ XDG_DATA_HOME: profile.dataHome });
  fs.mkdirSync(path.dirname(authFile), { recursive: true });
  fs.writeFileSync(authFile, '{}');
  const workerTranscript = path.join(profile.dataHome, 'opencode', 'storage', 'session.json');
  fs.mkdirSync(path.dirname(workerTranscript), { recursive: true });
  fs.writeFileSync(workerTranscript, '{}');

  await removeOpenCodeAccount(profile);

  assert.equal(getOpenCodeProfile(directory, profile.id), undefined, 'no adapter can be made for it any more');
  assert.deepEqual(['label', 'provider'].map((file) => fs.existsSync(path.join(profile.dataHome, file))), [false, false]);
  assert.equal(fs.existsSync(authFile), false);
  assert.equal(checkIsProcessIdentityCurrent(identity), false, 'the server is stopped through the record the removal left');
  assert.equal(fs.existsSync(recordFile), false);
  assert.equal(fs.existsSync(workerTranscript), true);
});
