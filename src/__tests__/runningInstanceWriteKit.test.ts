/**
 * The flows' way to seed their own RUNNING bot (`e2e/runningInstanceWriteKit.ts`): it lets a write through the write guard for
 * the instance this test process made, and refuses — before it reads or writes anything — any folder that is not that instance's.
 */

import { test, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'node:child_process';
import { checkMayWriteAt, clearHeldDataDirCache } from '../dataDirFs';
import { createIsolatedInstanceLayout, isolatedInstanceOwnerFileName, removeIsolatedInstanceSync, type IsolatedInstanceLayout } from './e2e/isolatedCharness';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { checkIsInsideTempFolder, writeLiveInstanceLock } from './testOwnedDirectory';

const layout = createIsolatedInstanceLayout('tgcode-write-kit-', []);
fs.mkdirSync(layout.dataDir, { recursive: true });
// The flow's bot: a live process here holding the data dir under a bot token of its own.
const runningBot = spawn(fs.existsSync('/bin/sleep') ? '/bin/sleep' : '/usr/bin/sleep', ['60'], { stdio: 'ignore' });

after(() => {
  runningBot.kill('SIGKILL');
  clearHeldDataDirCache();
  removeIsolatedInstanceSync(layout, null);
});

/** @description Run `act` and report whether the kit's `write` was called. */
function checkIsWriteCalled(act: (write: () => void) => void): boolean {
  let isCalled = false;
  try {
    act(() => {
      isCalled = true;
    });
  } catch {
    // The caller asserts the throw itself.
  }
  return isCalled;
}

test('the kit lets the product\'s own writer into the flow\'s running bot for one write, and the guard refuses it again after', () => {
  assert.ok(runningBot.pid !== undefined);
  writeLiveInstanceLock(layout.dataDir, runningBot.pid, 'abcabcabcabc');
  clearHeldDataDirCache();
  const target = path.join(layout.dataDir, 'seeded.json');
  assert.equal(checkMayWriteAt(target), false, 'without the kit the guard refuses the test process');
  clearHeldDataDirCache();
  const isAllowedInside = writeIntoRunningInstance(layout, () => checkMayWriteAt(target));
  assert.equal(isAllowedInside, true, 'inside the kit the write goes through');
  assert.equal(checkMayWriteAt(target), false, 'the claim is dropped after the write');
});

test('the kit refuses a layout this test process did not make, before it calls the writer', () => {
  const otherTestRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-write-kit-other-')));
  try {
    const cases: Array<{ name: string; foreign: IsolatedInstanceLayout; reason: RegExp }> = [
      { name: 'a folder outside the temp folder', foreign: { ...layout, testRoot: os.homedir(), dataDir: path.join(os.homedir(), 'data') }, reason: /not inside the temp folder/ },
      { name: 'a data dir outside its own folder', foreign: { ...layout, dataDir: otherTestRoot }, reason: /data dir is not inside its folder/ },
      { name: 'a folder with no owner file', foreign: { ...layout, testRoot: otherTestRoot, dataDir: path.join(otherTestRoot, 'data') }, reason: /owner file does not name this test process/ },
    ];
    for (const { name, foreign, reason } of cases) {
      assert.throws(() => writeIntoRunningInstance(foreign, () => undefined), reason, name);
      assert.equal(checkIsWriteCalled((write) => writeIntoRunningInstance(foreign, write)), false, `${name}: the writer never ran`);
    }
    // Another test process's instance: its owner file names that process.
    const owner = JSON.parse(fs.readFileSync(path.join(layout.testRoot, isolatedInstanceOwnerFileName), 'utf8'));
    assert.equal(owner.pid, process.pid, 'the layout\'s own owner file names this process');
    fs.writeFileSync(path.join(otherTestRoot, isolatedInstanceOwnerFileName), JSON.stringify({ ...owner, pid: process.ppid, tmuxTmpDir: path.join(otherTestRoot, 'tmux') }));
    const anotherProcessLayout = { ...layout, testRoot: otherTestRoot, dataDir: path.join(otherTestRoot, 'data') };
    assert.throws(() => writeIntoRunningInstance(anotherProcessLayout, () => undefined), /owner file does not name this test process/, 'another process\'s instance');
  } finally {
    fs.rmSync(otherTestRoot, { recursive: true, force: true });
  }
});

test('with no live lock in its data dir (the bot not started yet, or stopped) the kit runs the writer as is', () => {
  fs.rmSync(path.join(layout.dataDir, 'instance.lock'), { force: true });
  clearHeldDataDirCache();
  assert.equal(writeIntoRunningInstance(layout, () => 'written'), 'written');
});

test('a temp folder reached through a symlink (macOS: /var → /private/var): the kit still seeds the flow\'s own instance, and the temp check takes a folder named either way', () => {
  assert.ok(runningBot.pid !== undefined);
  const savedTmpDir = process.env.TMPDIR;
  const realTempFolder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-write-kit-realtmp-')));
  const linkedTempFolder = `${realTempFolder}-link`;
  fs.symlinkSync(realTempFolder, linkedTempFolder);
  let linkedLayout: IsolatedInstanceLayout | null = null;
  try {
    process.env.TMPDIR = linkedTempFolder;
    assert.equal(os.tmpdir(), linkedTempFolder, 'the temp folder is named through the symlink');
    linkedLayout = createIsolatedInstanceLayout('tgcode-write-kit-linked-', []);
    assert.ok(linkedLayout.testRoot.startsWith(`${realTempFolder}${path.sep}`), 'the layout is named by its real path');
    assert.equal(checkIsInsideTempFolder(linkedLayout.testRoot), true, 'a real path inside the temp folder');
    assert.equal(checkIsInsideTempFolder(path.join(linkedTempFolder, path.basename(linkedLayout.testRoot))), true, 'the same folder named through the symlink');
    assert.equal(checkIsInsideTempFolder(path.join(linkedTempFolder, 'not-made-yet', 'data')), true, 'a folder not made yet');
    assert.equal(checkIsInsideTempFolder(path.dirname(realTempFolder)), false, 'the folder above the temp folder');

    fs.mkdirSync(linkedLayout.dataDir, { recursive: true });
    writeLiveInstanceLock(linkedLayout.dataDir, runningBot.pid, 'abcabcabcabc');
    clearHeldDataDirCache();
    const target = path.join(linkedLayout.dataDir, 'seeded.json');
    assert.equal(checkMayWriteAt(target), false, 'without the kit the guard refuses the test process');
    clearHeldDataDirCache();
    assert.equal(writeIntoRunningInstance(linkedLayout, () => checkMayWriteAt(target)), true, 'the flow\'s own instance is seeded');
  } finally {
    if (savedTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpDir;
    clearHeldDataDirCache();
    removeIsolatedInstanceSync(linkedLayout, null);
    fs.rmSync(linkedTempFolder, { force: true });
    fs.rmSync(realTempFolder, { recursive: true, force: true });
  }
});
