/**
 * @description The live harness never leaves anything behind, proven on stand-in binaries (`fakeServeBinary.ts`), so it runs
 * with the unit tests: a start that fails — the binary exits at once, cannot be run, or listens but gives no event stream — rejects with
 * the reason and leaves no process and no store folder; a test process that is killed takes its server, the server's daemon
 * and the store with it. The same on the real binary: `harnessLive.test.ts` › "stop leaves no process behind".
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeFakeServeBinary } from './fakeServeBinary';
import { listProcessesWithEnvironmentEntry, startOpenCodeV2Server } from './server';

const ownerPath = path.join(__dirname, 'startedServerOwner.ts');

describe('the OpenCode 2 harness leaves nothing behind', () => {
  let folder: string;
  let previousTmpDir: string | undefined;

  // The stores go into a temp folder of the test's own, so "nothing left" is the whole folder's content.
  beforeEach(() => {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-life-')));
    fs.mkdirSync(path.join(folder, 'stores'));
    previousTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = path.join(folder, 'stores');
  });

  afterEach(() => {
    if (previousTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpDir;
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const listStores = () => fs.readdirSync(path.join(folder, 'stores')).filter((name) => /^ocv2-/.test(name));

  /** The processes running on the store at `root`. */
  const listStoreProcesses = (root: string) => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${path.join(root, 'data')}`);

  test('a binary that exits at once: the start rejects with its output', async () => {
    await assert.rejects(startOpenCodeV2Server({ binaryPath: writeFakeServeBinary(folder, 'exits') }), /exited \(3\) before listening[^]*a plugin broke the start/);
    assert.deepEqual(listStores(), []);
  });

  test('a binary that cannot be run: the start rejects', async () => {
    await assert.rejects(startOpenCodeV2Server({ binaryPath: path.join(folder, 'missing') }), /ENOENT/);
    assert.deepEqual(listStores(), []);
  });

  test('a server that listens but gives no event stream is stopped', async () => {
    const pidFile = path.join(folder, 'pid');
    const binaryPath = writeFakeServeBinary(folder, 'refusesEvents');
    fs.appendFileSync(binaryPath, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, process.pid.toString());\n`);
    await assert.rejects(startOpenCodeV2Server({ binaryPath }), /\/api\/event answered 500/);
    assert.deepEqual(listStores(), []);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  });

  test('a killed test process takes its server, the daemon and the store along', { skip: process.platform === 'linux' ? false : 'finding a store\'s processes needs /proc (Linux)' }, async () => {
    const binaryPath = writeFakeServeBinary(folder, 'serves');
    const owner = spawn(process.execPath, ['--import', 'tsx', ownerPath, binaryPath], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const [output]: Buffer[] = await once(owner.stdout, 'data');
      const root = output.toString().trim();
      assert.equal(listStoreProcesses(root).length, 2, 'the server and its daemon run');
      const exited = once(owner, 'exit');
      owner.kill('SIGTERM');
      await exited;
      assert.deepEqual(listStoreProcesses(root), []);
      assert.deepEqual(listStores(), []);
    } finally {
      owner.kill('SIGKILL');
    }
  });
});
