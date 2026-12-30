/**
 * @description Which running OpenCode servers are the bot's own and which the move between versions stops
 * (`opencodeProvision/ownServers.ts`, `trialServer.ts`, `findOwnOpenCodeServer`): only a proven one. Every server here is a
 * real process of the test: a script that serves `/global/health` behind the password it was started with, as `opencode serve`
 * does.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkIsProcessIdentityCurrent,
  clearOpenCodeExternalHostEnv,
  getProcessIdentity,
  openCodeServerCredentialFileName,
  openCodeOwnershipFileEnvName,
  setOpenCodeOwnershipFileEnv,
  startExternallyParentedProcess,
  stopOwnOpenCodeProcess,
} from '../installManager';
import { openCodeProcessFileEnvName } from '../legacyNames';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { listOwnServers, stopLeftoverServers, stopOwnServers, type OwnServer } from '../opencodeProvision/ownServers';
import { startTrialServer } from '../opencodeProvision/trialServer';
import { getOpenCodeV2BinaryPath } from '../openCodeV2/openCodeV2Server';
import { reserveLoopbackPort } from '../utils/reserveLoopbackPort';
import { sleep } from '../utils';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';
import { fakeServeUpstreamEnvName, fakeServeUpstreamPasswordEnvName } from './openCodeE2e/fakeOpenCodeV2Serve';
import { getTestDataDir, writeLiveInstanceLock } from './testOwnedDirectory';

const dataDirectory = getTestDataDir();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-own-servers-'));
const environmentBefore = { ...process.env };

/** An `opencode` of version 1: `--version`, and `serve` behind `OPENCODE_SERVER_PASSWORD`. */
const fakeOpenCode = path.join(root, 'opencode');
fs.writeFileSync(fakeOpenCode, `#!/usr/bin/env node
const http = require('node:http');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.17.11'); process.exit(0); }
const password = process.env.OPENCODE_SERVER_PASSWORD;
const expected = password ? 'Basic ' + Buffer.from((process.env.OPENCODE_SERVER_USERNAME || 'opencode') + ':' + password).toString('base64') : null;
if (process.env.FAKE_IGNORES_SIGTERM) process.on('SIGTERM', () => {});
/** 'always': every answer about health is late; 'onceWithoutPassword': only the first one to a caller with no password. */
let late = process.env.FAKE_LATE;
const answer = (request, response) => {
  if (process.env.FAKE_HEALTH_STATUS) return void response.writeHead(Number(process.env.FAKE_HEALTH_STATUS)).end();
  if (expected && request.headers.authorization !== expected) return void response.writeHead(401).end();
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ healthy: true, version: '1.17.11' }));
};
http.createServer((request, response) => {
  if (request.url !== '/global/health') return void response.writeHead(404).end();
  const isLate = late === 'always' || (late === 'onceWithoutPassword' && !request.headers.authorization);
  if (!isLate) return answer(request, response);
  if (late !== 'always') late = undefined;
  // Longer than one attempt of the bot's (2 s).
  setTimeout(() => answer(request, response), 2600);
}).listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1');
`, { mode: 0o755 });

const started: OwnServer[] = [];
const generatedPassword = 'a'.repeat(43);

interface FakeServer extends OwnServer {
  port: number;
  url: string;
}

/** A server of the test, outside its process tree, as a server an earlier bot left. */
async function startServer(environment: Record<string, string> = {}): Promise<FakeServer> {
  const port = await reserveLoopbackPort();
  const identity = await startExternallyParentedProcess(fakeOpenCode, ['serve', '--port', port.toString()], { PATH: process.env.PATH, ...environment });
  started.push(identity);
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 5000;
  let isListening = false;
  while (!isListening && Date.now() < deadline) {
    // Not the health route: a test's late first answer is the bot's to meet.
    isListening = await fetch(`${url}/listening`).then(() => true, () => false);
    if (!isListening) await sleep(50);
  }
  assert.ok(isListening, 'the fake server listens');
  return { ...identity, port, url };
}

/** The default server: `OPENCODE_URL` names it. */
async function startDefaultServer(environment?: Record<string, string>): Promise<FakeServer> {
  const server = await startServer(environment);
  process.env.OPENCODE_URL = server.url;
  return server;
}

function writeSavedCredential(endpoint: string, password: string): void {
  fs.writeFileSync(path.join(dataDirectory, openCodeServerCredentialFileName), JSON.stringify({ endpoint, username: 'opencode', password }), { mode: 0o600 });
}

const getIdentity = ({ pid, startToken }: OwnServer): OwnServer => ({ pid, startToken });

/** The record a named OpenCode 1 login keeps of its server. */
function writeProfileRecord(id: string, record: OwnServer & { port: number }): void {
  const folder = path.join(dataDirectory, 'opencode-profiles', id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, '.server'), JSON.stringify({ ...record, password: generatedPassword }));
}

/** The record an OpenCode 2 store keeps of its server, in the data folder `directory`. */
function writeStoreRecord(storeName: string, server: FakeServer, directory = dataDirectory): void {
  const store = getOpenCodeV2Store(directory, storeName);
  fs.mkdirSync(store.root, { recursive: true });
  fs.writeFileSync(store.recordFile, JSON.stringify({ pid: server.pid, startToken: server.startToken, port: server.port, pin: pinnedOpenCodeV2Version, configHash: 'x' }));
}

/** Stops what runs beside OpenCode 2, and asserts whether `server` is that. */
async function assertStopped(server: FakeServer, isStopped: boolean): Promise<void> {
  const leftovers = await stopLeftoverServers(dataDirectory, 2);
  assert.deepEqual(leftovers, {
    stopped: isStopped ? [getIdentity(server)] : [],
    failed: [],
    unprovenEndpoint: isStopped ? null : server.url,
    unreadRecords: [],
  });
  assert.equal(checkIsProcessIdentityCurrent(server), !isStopped);
}

afterEach(() => {
  for (const server of started.splice(0)) {
    if (checkIsProcessIdentityCurrent(server)) process.kill(server.pid, 'SIGKILL');
  }
  clearOpenCodeExternalHostEnv();
  for (const name of [openCodeProcessFileEnvName.current, openCodeProcessFileEnvName.legacy, 'OPENCODE_URL', 'OPENCODE_PASSWORD', 'OPENCODE_BIN']) {
    if (environmentBefore[name] === undefined) delete process.env[name];
    else process.env[name] = environmentBefore[name];
  }
  for (const entry of [openCodeServerCredentialFileName, '.opencode-server-process', 'opencode-profiles', 'opencode2']) {
    fs.rmSync(path.join(dataDirectory, entry), { recursive: true, force: true });
  }
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('the default OpenCode 1 server', () => {
  test('that takes only the saved random password is the bot\'s: it is stopped', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: generatedPassword });
    writeSavedCredential(server.url, generatedPassword);
    assert.deepEqual(await listOwnServers(dataDirectory, 1), { own: [getIdentity(server)], unprovenEndpoint: null, unreadRecords: [] });
    await assertStopped(server, true);
  });

  test('with OPENCODE_PASSWORD set the password proves nothing: it stays and is named', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: generatedPassword });
    writeSavedCredential(server.url, generatedPassword);
    process.env.OPENCODE_PASSWORD = generatedPassword;
    await assertStopped(server, false);
  });

  test('a server with no password stays, healthy as it is', async () => {
    const server = await startDefaultServer();
    writeSavedCredential(server.url, generatedPassword);
    await assertStopped(server, false);
  });

  test('a server with a password of its own stays', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: 'b'.repeat(43) });
    writeSavedCredential(server.url, generatedPassword);
    await assertStopped(server, false);
  });

  test('a saved password the bot did not make is no proof', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: 'chosen-by-a-person' });
    writeSavedCredential(server.url, 'chosen-by-a-person');
    await assertStopped(server, false);
  });

  test('a password saved for another address is no proof', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: generatedPassword });
    writeSavedCredential('http://127.0.0.1:1', generatedPassword);
    await assertStopped(server, false);
  });

  test('a hot record of a server the bot started proves it, with OPENCODE_PASSWORD set too', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: 'chosen-by-a-person' });
    process.env.OPENCODE_PASSWORD = 'chosen-by-a-person';
    const recordFile = path.join(dataDirectory, '.opencode-server-process');
    setOpenCodeOwnershipFileEnv(recordFile);
    assert.equal(process.env[openCodeOwnershipFileEnvName], recordFile);
    fs.writeFileSync(recordFile, `${server.pid}\n${server.startToken}\n${server.url}\ngroup\nready\n`);
    await assertStopped(server, true);
  });

  test('a hot record of an adopted server proves nothing', async () => {
    const server = await startDefaultServer();
    const recordFile = path.join(dataDirectory, '.opencode-server-process');
    setOpenCodeOwnershipFileEnv(recordFile);
    fs.writeFileSync(recordFile, `${server.pid}\n${server.startToken}\n${server.url}\nprocess\nready\n`);
    await assertStopped(server, false);
  });

  test('a server on another machine is neither stopped nor named', async () => {
    process.env.OPENCODE_URL = 'http://203.0.113.1:4096';
    assert.deepEqual(await listOwnServers(dataDirectory, 1), { own: [], unprovenEndpoint: null, unreadRecords: [] });
  });

  test('one too slow for every attempt is not taken for gone: it stays and is named', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: generatedPassword, FAKE_LATE: 'always' });
    writeSavedCredential(server.url, generatedPassword);
    await assertStopped(server, false);
  });

  test('one late once is stopped all the same', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: generatedPassword, FAKE_LATE: 'onceWithoutPassword' });
    writeSavedCredential(server.url, generatedPassword);
    await assertStopped(server, true);
  });

  test('one that answers with an error stays and is named', async () => {
    const server = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: generatedPassword, FAKE_HEALTH_STATUS: '503' });
    writeSavedCredential(server.url, generatedPassword);
    await assertStopped(server, false);
  });

  test('one that leads no process group, a launcher\'s child, is stopped too', async () => {
    const port = await reserveLoopbackPort();
    const url = `http://127.0.0.1:${port}`;
    process.env.OPENCODE_URL = url;
    writeSavedCredential(url, generatedPassword);
    const child = spawn(fakeOpenCode, ['serve', '--port', port.toString()], { env: { PATH: process.env.PATH, OPENCODE_SERVER_PASSWORD: generatedPassword }, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const identity = getProcessIdentity(child.pid ?? 0);
    assert.ok(identity);
    started.push(identity);
    while (!(await fetch(`${url}/global/health`).then(() => true, () => false))) await sleep(50);
    assert.deepEqual((await stopLeftoverServers(dataDirectory, 2)).stopped, [identity]);
    await exited;
  });
});

describe('the servers of named OpenCode 1 logins', () => {
  test('are stopped by their records; a record whose process is gone names no other', async () => {
    const server = await startServer();
    const other = await startServer();
    writeProfileRecord('second', server);
    writeProfileRecord('third', { ...other, startToken: 'of-an-earlier-process' });
    process.env.OPENCODE_URL = `http://127.0.0.1:${await reserveLoopbackPort()}`;
    assert.deepEqual(await stopLeftoverServers(dataDirectory, 2), { stopped: [getIdentity(server)], failed: [], unprovenEndpoint: null, unreadRecords: [] });
    assert.equal(checkIsProcessIdentityCurrent(server), false);
    assert.equal(checkIsProcessIdentityCurrent(other), true);
  });

  test('are stopped also when OPENCODE_URL is no address', async () => {
    const server = await startServer();
    writeProfileRecord('second', server);
    process.env.OPENCODE_URL = 'not an address';
    assert.deepEqual(await stopLeftoverServers(dataDirectory, 2), { stopped: [getIdentity(server)], failed: [], unprovenEndpoint: null, unreadRecords: [] });
  });

  test('stay while OpenCode 1 runs', async () => {
    const server = await startServer();
    writeProfileRecord('second', server);
    assert.deepEqual((await stopLeftoverServers(dataDirectory, 1)).stopped, []);
    assert.equal(checkIsProcessIdentityCurrent(server), true);
  });
});

describe('the servers of the OpenCode 2 stores', () => {
  test('are stopped while OpenCode 1 runs and stay while OpenCode 2 runs', async () => {
    const server = await startServer();
    const named = await startServer();
    writeStoreRecord('default', server);
    writeStoreRecord('second', named);
    process.env.OPENCODE_URL = `http://127.0.0.1:${await reserveLoopbackPort()}`;
    assert.deepEqual((await stopLeftoverServers(dataDirectory, 2)).stopped, []);
    const { stopped } = await stopLeftoverServers(dataDirectory, 1);
    assert.deepEqual(stopped.map(({ pid }) => pid).sort(), [server.pid, named.pid].sort());
    assert.equal(checkIsProcessIdentityCurrent(server), false);
    assert.equal(checkIsProcessIdentityCurrent(named), false);
  });

  test('a server the caller recorded is stopped, record or none, once', async () => {
    const recorded = await startServer();
    const both = await startServer();
    writeStoreRecord('default', both);
    const { stopped } = await stopLeftoverServers(dataDirectory, 1, [getIdentity(recorded), getIdentity(both), { pid: recorded.pid, startToken: 'gone' }]);
    assert.deepEqual(stopped.map(({ pid }) => pid).sort(), [recorded.pid, both.pid].sort());
  });
});

describe('a server record that cannot be read', () => {
  test('is named: its server may still run', async () => {
    const profile = path.join('opencode-profiles', 'third', '.server');
    const torn = path.join('opencode2', 'stores', 'default', 'server.json');
    const folderInPlace = path.join('opencode2', 'stores', 'second', 'server.json');
    for (const [file, content] of [[profile, 'not a record'], [torn, '{"pid": 1']]) {
      fs.mkdirSync(path.dirname(path.join(dataDirectory, file)), { recursive: true });
      fs.writeFileSync(path.join(dataDirectory, file), content);
    }
    fs.mkdirSync(path.join(dataDirectory, folderInPlace), { recursive: true });
    // A store that has no server has no record: nothing to name.
    fs.mkdirSync(getOpenCodeV2Store(dataDirectory, 'third').root, { recursive: true });
    process.env.OPENCODE_URL = `http://127.0.0.1:${await reserveLoopbackPort()}`;
    assert.deepEqual((await stopLeftoverServers(dataDirectory, 2)).unreadRecords, [profile]);
    assert.deepEqual((await stopLeftoverServers(dataDirectory, 1)).unreadRecords.sort(), [torn, folderInPlace]);
  });
});

describe('a data folder that another running bot holds', () => {
  test('is left alone: its servers are neither listed nor stopped', async () => {
    const held = fs.mkdtempSync(path.join(root, 'held-'));
    const server = await startServer();
    writeStoreRecord('default', server, held);
    writeLiveInstanceLock(held, process.ppid);
    const refusal = /running instance/;
    await assert.rejects(listOwnServers(held, 2), refusal);
    await assert.rejects(stopLeftoverServers(held, 1), refusal);
    await assert.rejects(stopOwnServers(held, [getIdentity(server)]), refusal);
    assert.equal(checkIsProcessIdentityCurrent(server), true);
  });
});

describe('stopping a server', () => {
  // `process.kill` is mocked first: with the guard gone, the signal would reach every process of the account.
  test('a record that names pid 1 signals nothing', async (context) => {
    const init = getProcessIdentity(1);
    assert.ok(init);
    const kill = context.mock.method(process, 'kill', () => true);
    await stopOwnOpenCodeProcess(init, 10);
    assert.equal(kill.mock.callCount(), 0);
  });

  test('one that ignores SIGTERM is killed', async () => {
    const server = await startServer({ FAKE_IGNORES_SIGTERM: '1' });
    await stopOwnOpenCodeProcess(server, 300);
    assert.equal(checkIsProcessIdentityCurrent(server), false);
  });
});

describe('the trial start of the other version', () => {
  test('of OpenCode 1: the server is the bot\'s by its handle, even with OPENCODE_PASSWORD set, and can be stopped', async () => {
    process.env.OPENCODE_BIN = fakeOpenCode;
    process.env.OPENCODE_PASSWORD = 'chosen-by-a-person';
    process.env.OPENCODE_URL = `http://127.0.0.1:${await reserveLoopbackPort()}`;
    const server = await startTrialServer({ dataDirectory, version: 1, signInFirst: [] });
    assert.ok(server);
    started.push(server);
    assert.equal(checkIsProcessIdentityCurrent(server), true);
    assert.deepEqual((await stopLeftoverServers(dataDirectory, 2)).stopped, [server]);
  });

  test('of OpenCode 1 on a port that another program holds rejects', async () => {
    process.env.OPENCODE_BIN = fakeOpenCode;
    const other = await startDefaultServer({ OPENCODE_SERVER_PASSWORD: 'another' });
    await assert.rejects(startTrialServer({ dataDirectory, version: 1, signInFirst: [] }), /port/);
    assert.equal(checkIsProcessIdentityCurrent(other), true);
  });

  describe('of OpenCode 2', () => {
    let fake: FakeOpenCodeV2Server;
    const binary = getOpenCodeV2BinaryPath(dataDirectory);
    const writeBinary = (lines: readonly string[]) => {
      fs.mkdirSync(path.dirname(binary), { recursive: true });
      fs.writeFileSync(binary, ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
    };

    after(async () => {
      await fake?.close();
      fs.rmSync(path.join(dataDirectory, 'tools'), { recursive: true, force: true });
    });

    test('leaves it running for the next start, which finds the same one', async () => {
      fake = await startFakeOpenCodeV2Server({ password: 'upstream', models: [] });
      const tsxLoader = require.resolve('tsx');
      writeBinary([
        `export ${fakeServeUpstreamEnvName}='${fake.url}'`,
        `export ${fakeServeUpstreamPasswordEnvName}='upstream'`,
        `exec '${process.execPath}' --import '${pathToFileURL(tsxLoader).href}' '${path.join(__dirname, 'openCodeE2e', 'fakeOpenCodeV2Serve.ts')}' "$@"`,
      ]);
      const server = await startTrialServer({ dataDirectory, version: 2, signInFirst: ['openai'] });
      assert.ok(server);
      started.push(server);
      assert.equal(checkIsProcessIdentityCurrent(server), true);
      assert.deepEqual(await listOwnServers(dataDirectory, 2), { own: [server], unprovenEndpoint: null, unreadRecords: [] });
      assert.deepEqual(await startTrialServer({ dataDirectory, version: 2, signInFirst: ['openai'] }), server);
    });

    test('that does not start rejects, with nothing left running', async () => {
      writeBinary(['exit 1']);
      await assert.rejects(startTrialServer({ dataDirectory, version: 2, signInFirst: [] }));
      assert.deepEqual((await listOwnServers(dataDirectory, 2)).own, []);
    });
  });
});
