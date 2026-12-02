/**
 * @description A process that is not the running instance never writes that instance's OpenCode server files, nor adopts or
 * stops its server. An agent's shell inherits the live bot's `DATA_DIR` and — from a tmux server an older bot started — its
 * hot-mode handshake (the ownership file of the live data dir, under the pre-rename name too). A test or a script run there that
 * brings an OpenCode server up then passed for the live worker: it overwrote the live credential and ownership record with those
 * of its own throw-away server, and the bot got 401 from its own server until someone killed it by hand.
 *
 * Here the "live" data dir is a temp folder whose `instance.lock` names a live process that is not this one (this process's
 * parent), holding a credential, an ownership record and the bot's OpenCode config folder. With the leaked environment, `ensure`
 * must refuse and leave every entry of it as it was. With a real "live" server listening on the endpoint and recorded as the
 * instance's own, neither `ensure` (its version current or stale), nor the stop a test's teardown or the hot supervisor's failed
 * pre-start runs after it, may signal that server. A lock held by this process (a plain instance) still lets it start and save its
 * server as before.
 *
 * Test case: N/A - Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { prepareHotOpenCodeServer } from '../cli/hot';
import {
  checkIsProcessIdentityCurrent,
  ensureOpenCodeServer,
  getProcessIdentity,
  openCodeServerCredentialFileName,
  stopOpenCodeServer,
  type ExternalProcessIdentity,
} from '../installManager';
import { hotReloadEnvName, openCodeProcessFileEnvName } from '../legacyNames';
import { openCodeAgentConfigDirName } from '../utils/agentPlugin';
import {
  eventWaitHangGuardMs,
  fakeServerScript,
  getSpawnedPids,
  getUnusedPort,
  processExitPollMs,
  restoreTestEnvironment,
  stopTestProcess,
} from './openCodeOwnershipFixtures';

const ownershipFileName = '.opencode-server-process';
const liveCredentialText = '{"endpoint":"http://localhost:4096","username":"opencode","password":"live-instance-password"}\n';
/** A pid above any `pid_max`: the record reads as stale, the kind a process that may write here removes on sight. */
const goneServerPid = 999_999_999;

/** @description The live instance's ownership record — of a server on `endpoint` that is gone. */
function createLiveOwnershipText(endpoint: string): string {
  return `${goneServerPid}\n123456\n${endpoint}\ngroup\nready\n`;
}
const liveSkillsTarget = '/opt/live-instance/agent-plugin/skills';

/**
 * How the process the test stands in for got the live instance's variables: `handshake` — DATA_DIR and the pre-rename hot-mode
 * variables (an agent's shell on a tmux server an older bot started); `dataDirOnly` — DATA_DIR alone (a plain instance's
 * credential path); `ownHandshake` — DATA_DIR, but a hot-mode handshake of its own (a test that names its own ownership file,
 * whose server would still link the bot's OpenCode config folder into DATA_DIR).
 */
type LeakedEnvironment = 'handshake' | 'dataDirOnly' | 'ownHandshake';

interface LiveDirFixture {
  liveDataDir: string;
  spawnLogPath: string;
  serverUrl: string;
}

/** What `opencode --version` of the fake binary prints (`fakeServerScript`). */
const installedVersion = '1.0.0';
const liveServerPassword = 'live-instance-password';

/**
 * A stand-in for the live instance's `opencode serve`: listens on the endpoint, requires the live password like the real one,
 * reports `version` on `/global/health`, and exits once the test process is gone (it ignores nothing, so a SIGTERM ends it).
 */
const liveServerScript = `
const http = require('node:http');
const [port, version, ownerPid, password] = process.argv.slice(1);
const expected = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
http.createServer((request, response) => {
  if (request.headers.authorization !== expected) { response.writeHead(401); response.end(); return; }
  if (request.url === '/global/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ healthy: true, version }));
    return;
  }
  response.writeHead(404);
  response.end();
}).listen(Number(port), '127.0.0.1', () => process.stdout.write('listening\\n'));
setInterval(() => { try { process.kill(Number(ownerPid), 0); } catch { process.exit(0); } }, 100).unref();
`;

interface LiveServer {
  identity: ExternalProcessIdentity;
  child: ChildProcess;
}

/** @description Start the stand-in live server on `serverUrl`'s port and wait until it listens. */
async function startLiveServer(serverUrl: string, version: string): Promise<LiveServer> {
  const port = new URL(serverUrl).port;
  const child = spawn(process.execPath, ['-e', liveServerScript, port, version, process.pid.toString(), liveServerPassword], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise<void>((resolve, reject) => {
    const hangGuard = setTimeout(() => reject(new Error('the live stand-in server did not start listening')), eventWaitHangGuardMs);
    child.once('exit', () => reject(new Error('the live stand-in server exited before it listened')));
    child.stdout?.once('data', () => {
      clearTimeout(hangGuard);
      resolve();
    });
  });
  assert.ok(child.pid);
  const identity = getProcessIdentity(child.pid);
  assert.ok(identity, 'the live stand-in server has a start token');
  return { identity, child };
}

/** @description Record `liveServer` in the live data dir as the running instance's own server, with its credential. */
function recordLiveServer(liveDataDir: string, serverUrl: string, liveServer: LiveServer): void {
  const { pid, startToken } = liveServer.identity;
  fs.writeFileSync(path.join(liveDataDir, ownershipFileName), `${pid}\n${startToken}\n${serverUrl}\nprocess\nready\n`, { mode: 0o600 });
  fs.writeFileSync(
    path.join(liveDataDir, openCodeServerCredentialFileName),
    `${JSON.stringify({ endpoint: serverUrl, username: 'opencode', password: liveServerPassword })}\n`,
    { mode: 0o600 },
  );
}

/** @description Give a SIGTERM that was sent a moment to land, so "still alive" is not read before the signal arrived. */
async function waitForSignalDelivery(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, processExitPollMs * 4));
}

/** @description Write `<dir>/instance.lock` as a running instance with pid `holderPid` on this host writes it. */
function writeInstanceLock(directory: string, holderPid: number): void {
  const pidNamespace = fs.existsSync('/proc/self/ns/pid') ? fs.readlinkSync('/proc/self/ns/pid') : undefined;
  fs.writeFileSync(
    path.join(directory, 'instance.lock'),
    JSON.stringify({ pid: holderPid, cwd: directory, startedAt: new Date().toISOString(), tokenHash: 'no-token', hostname: os.hostname(), pidNamespace }),
  );
}

/** @description Every entry of `directory` (recursively): a file's content, a link's target, `dir` — what "untouched" is compared by. */
function readDirectorySnapshot(directory: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    const entryPath = path.join(entry.parentPath, entry.name);
    const relativePath = path.relative(directory, entryPath);
    if (entry.isSymbolicLink()) snapshot[relativePath] = `link:${fs.readlinkSync(entryPath)}`;
    else if (entry.isFile()) snapshot[relativePath] = fs.readFileSync(entryPath, 'utf8');
    else snapshot[relativePath] = 'dir';
  }
  return snapshot;
}

/**
 * @description Run `body` in an environment an agent's shell of a live instance has: `DATA_DIR` names the "live" data dir
 * (and with `handshake`, the pre-rename hot-mode variables name its ownership file, as observed in an agent's shell); a fake
 * `opencode` on a free port.
 */
async function runWithLeakedLiveEnvironment(
  leakedEnvironment: LeakedEnvironment,
  body: (fixture: LiveDirFixture) => Promise<void>,
): Promise<void> {
  const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-opencode-live-guard-'));
  const liveDataDir = path.join(testDirectory, 'live-data');
  fs.mkdirSync(liveDataDir);
  fs.writeFileSync(path.join(liveDataDir, openCodeServerCredentialFileName), liveCredentialText, { mode: 0o600 });
  const port = await getUnusedPort();
  const serverUrl = `http://127.0.0.1:${port}`;
  // On the endpoint this process uses: what it would read as its own stale record and remove.
  fs.writeFileSync(path.join(liveDataDir, ownershipFileName), createLiveOwnershipText(serverUrl), { mode: 0o600 });
  // The live instance's OpenCode config folder links ITS package's skills; another tree's server would re-point it.
  fs.mkdirSync(path.join(liveDataDir, openCodeAgentConfigDirName));
  fs.symlinkSync(liveSkillsTarget, path.join(liveDataDir, openCodeAgentConfigDirName, 'skills'), 'dir');
  const fakeBinaryPath = path.join(testDirectory, 'fake-opencode');
  fs.writeFileSync(fakeBinaryPath, fakeServerScript, { mode: 0o755 });
  const spawnLogPath = path.join(testDirectory, 'spawn.log');
  const isHandshakeLeaked = leakedEnvironment === 'handshake';
  const isOwnHandshake = leakedEnvironment === 'ownHandshake';
  const environment: Record<string, string | undefined> = {
    OPENCODE_BIN: fakeBinaryPath,
    OPENCODE_URL: serverUrl,
    OPENCODE_PASSWORD: undefined,
    OPENCODE_USERNAME: undefined,
    XDG_CONFIG_HOME: path.join(testDirectory, 'config'),
    FAKE_OPENCODE_SPAWN_LOG: spawnLogPath,
    FAKE_OPENCODE_PID_FILE: path.join(testDirectory, 'server.pid'),
    DATA_DIR: liveDataDir,
    [hotReloadEnvName.current]: isOwnHandshake ? '1' : undefined,
    [openCodeProcessFileEnvName.current]: isOwnHandshake ? path.join(testDirectory, 'own-process') : undefined,
    [hotReloadEnvName.legacy]: isHandshakeLeaked ? '1' : undefined,
    [openCodeProcessFileEnvName.legacy]: isHandshakeLeaked ? path.join(liveDataDir, ownershipFileName) : undefined,
  };
  const savedEnv: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(environment)) {
    savedEnv[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    await body({ liveDataDir, spawnLogPath, serverUrl });
  } finally {
    stopOpenCodeServer();
    for (const pid of getSpawnedPids(spawnLogPath)) stopTestProcess(pid);
    restoreTestEnvironment(savedEnv);
    fs.rmSync(testDirectory, { recursive: true, force: true });
  }
}

for (const leakedEnvironment of ['handshake', 'dataDirOnly', 'ownHandshake'] as const) {
  test(
    `a leaked live environment (${leakedEnvironment}) leaves the running instance's data dir untouched and starts no server`,
    { skip: process.platform === 'win32' },
    async () => {
      await runWithLeakedLiveEnvironment(leakedEnvironment, async ({ liveDataDir, spawnLogPath }) => {
        // The running instance: a live process that is not this one.
        writeInstanceLock(liveDataDir, process.ppid);
        const before = readDirectorySnapshot(liveDataDir);

        await assert.rejects(ensureOpenCodeServer(), /belongs to the running instance pid \d+ \(its instance\.lock\)/);

        assert.deepEqual(readDirectorySnapshot(liveDataDir), before, 'the live credential, ownership record (stale or not) and OpenCode config folder are as they were');
        assert.deepEqual(getSpawnedPids(spawnLogPath), [], 'no server was started');
      });
    },
  );
}

for (const liveServerVersion of [installedVersion, '0.9.0']) {
  const versionLabel = liveServerVersion === installedVersion ? 'current' : 'stale';
  test(
    `the running instance's listening server (version ${versionLabel}) is never adopted or stopped: ensure, a teardown stop, a hot pre-start`,
    { skip: process.platform === 'win32' },
    async () => {
      await runWithLeakedLiveEnvironment('handshake', async ({ liveDataDir, spawnLogPath, serverUrl }) => {
        const liveServer = await startLiveServer(serverUrl, liveServerVersion);
        try {
          recordLiveServer(liveDataDir, serverUrl, liveServer);
          writeInstanceLock(liveDataDir, process.ppid);
          const before = readDirectorySnapshot(liveDataDir);

          await assert.rejects(ensureOpenCodeServer(), /belongs to the running instance pid \d+ \(its instance\.lock\)/);
          // What a test's `finally` (or `after`) runs once its start failed.
          stopOpenCodeServer();
          // A `charness hot` started from the agent's shell: a failed pre-start stops "its" server.
          assert.equal(await prepareHotOpenCodeServer(), false, 'the hot pre-start fails');
          await waitForSignalDelivery();

          assert.ok(checkIsProcessIdentityCurrent(liveServer.identity), 'the live server still runs');
          assert.equal(liveServer.child.exitCode, null, 'the live server got no signal that ended it');
          assert.deepEqual(readDirectorySnapshot(liveDataDir), before, 'the live credential, ownership record and config folder are as they were');
          assert.deepEqual(getSpawnedPids(spawnLogPath), [], 'no server was started');
        } finally {
          liveServer.child.kill('SIGKILL');
        }
      });
    },
  );
}

test(
  'the instance itself (it holds the lock) still saves its server',
  { skip: process.platform === 'win32' },
  async () => {
    await runWithLeakedLiveEnvironment('handshake', async ({ liveDataDir, spawnLogPath }) => {
      writeInstanceLock(liveDataDir, process.pid);
      await ensureOpenCodeServer();
      assert.equal(getSpawnedPids(spawnLogPath).length, 1);
      assert.notEqual(fs.readFileSync(path.join(liveDataDir, openCodeServerCredentialFileName), 'utf8'), liveCredentialText, 'the instance saved its own credential');
      assert.ok(!fs.readFileSync(path.join(liveDataDir, ownershipFileName), 'utf8').startsWith(`${goneServerPid}\n`), 'the instance recorded its server');
    });
  },
);
