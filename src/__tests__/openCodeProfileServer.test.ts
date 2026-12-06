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
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { removeOpenCodeAccount } from '../adapters/createAdapter';
import { createOpenCodeProfileServer, getProfileServerStaleness } from '../adapters/openCodeProfileServer';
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

test('an adopted server is stale when it runs another OpenCode version than the one installed, or was launched with another skills folder; else it is current', () => {
  const current = { runningVersion: '1.17.11', installedVersion: '1.17.11', launchedConfigDir: '/data/skills', currentConfigDir: '/data/skills' };
  assert.equal(getProfileServerStaleness(current), null);
  assert.equal(getProfileServerStaleness({ ...current, installedVersion: '1.18.0' }), 'version', 'the binary was updated since');
  assert.equal(getProfileServerStaleness({ ...current, runningVersion: null }), null, 'an unknown version never forces a restart');
  assert.equal(getProfileServerStaleness({ ...current, currentConfigDir: '' }), 'skills', 'the «Bot skills» switch was turned off since');
  assert.equal(getProfileServerStaleness({ ...current, launchedConfigDir: undefined }), 'skills', 'a record from before the field, while skills are offered');
  assert.equal(getProfileServerStaleness({ ...current, launchedConfigDir: undefined, currentConfigDir: '' }), null);
});

/** A decoy left server that answers its health check with `version`, recorded with `configDir`, and the stub binary that reports 9.9.9. */
async function createLeftHealthServer(context: TestContext, version: string, configDir: string): Promise<{ profile: OpenCodeProfile; identity: ExternalProcessIdentity }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-profile-stale-'));
  const binary = path.join(directory, 'opencode');
  // `--version` answers 9.9.9; anything else (`db path` of a relaunch) prints no path, so a relaunch fails without starting anything.
  fs.writeFileSync(binary, '#!/bin/sh\n[ "$1" = "--version" ] && echo 9.9.9\n', { mode: 0o755 });
  const savedOpenCodeBinary = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = binary;
  const port = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
  const decoy = spawn(process.execPath, ['-e', `require('http').createServer((q, r) => r.end(JSON.stringify({ healthy: true, version: '${version}' }))).listen(${port}, '127.0.0.1')`], { detached: true, stdio: 'ignore' });
  context.after(() => {
    if (decoy.exitCode === null && decoy.signalCode === null) decoy.kill('SIGKILL');
    fs.rmSync(directory, { recursive: true, force: true });
    if (savedOpenCodeBinary === undefined) delete process.env.OPENCODE_BIN;
    else process.env.OPENCODE_BIN = savedOpenCodeBinary;
  });
  assert.ok(decoy.pid);
  const profile = createOpenCodeProfile(directory, 'second', 'Second', 'openai');
  // The decoy needs a moment to listen before the health check.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const identity = { pid: decoy.pid, startToken: readStartToken(decoy.pid) };
  fs.writeFileSync(path.join(profile.dataHome, '.server'), JSON.stringify({ ...identity, port, password: fixturePassword, configDir }));
  return { profile, identity };
}

test('a server an earlier bot run left on an older OpenCode version than the installed one is never adopted: it is replaced at once, as the shared server is', { skip: !isLinux }, async (context) => {
  const { profile, identity } = await createLeftHealthServer(context, '1.0.0', '');
  const adoptedStale: string[] = [];
  const server = createOpenCodeProfileServer(profile, () => {}, () => { adoptedStale.push(profile.id); });
  await assert.rejects(server.ensure(), 'the relaunch fails on the stub binary — after the old process was ended');
  assert.equal(checkIsProcessIdentityCurrent(identity), false, 'the old server is gone');
  assert.deepEqual(adoptedStale, []);
});

test('a server left with another skills setting is adopted, and the adapter is told to replace it once idle — whenever this bot run adopts it, not only at boot', { skip: !isLinux }, async (context) => {
  const { profile } = await createLeftHealthServer(context, '9.9.9', '/nowhere/another-skills-folder');
  const adoptedStale: string[] = [];
  const server = createOpenCodeProfileServer(profile, () => {}, () => { adoptedStale.push(profile.id); });
  await server.ensure();
  assert.equal(server.checkIsRunning(), true, 'adopted: its turns go on');
  assert.equal(server.getStaleness(), 'skills');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(adoptedStale, ['second'], 'the adapter is asked to replace it');
});
