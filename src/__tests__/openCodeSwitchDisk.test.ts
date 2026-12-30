/**
 * @description What the switch to OpenCode 2 asks of the disk (TGC-90 part 1, step 1 and the files of the commit): the checks
 * before it, `switch.json` and `ACTIVE.json`. `XDG_DATA_HOME` points into the test's own folder, so no real sign-in
 * is read. The steps themselves: `openCodeSwitch.test.ts`; the download, the trial and the servers: `openCodeProvision*.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import nodeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getOpenCodeV2ActivationPath, readOpenCodeV2Activation } from '../openCodeV2/selectOpenCodeVersion';
import { createOpenCodeSwitchDiskPorts } from '../opencodeSwitch/diskPorts';
import { listOpenCodeSwitchProblems, requiredFreeBytes, type OpenCodeSwitchCheckInput } from '../opencodeSwitch/switchChecks';
import { getOpenCodeSwitchFilePath, nothingOpen, type OpenCodeSwitchFile } from '../opencodeSwitch/switchFile';

const asset = { fileName: 'opencode-linux-x64.tar.gz', url: 'http://127.0.0.1:1/opencode.tar.gz', sha256: '00' };

let root: string;
let dataDirectory: string;
let previousDataHome: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-switch-disk-'));
  dataDirectory = path.join(root, 'data');
  fs.mkdirSync(dataDirectory);
  previousDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = path.join(root, 'xdg-data');
});

afterEach(() => {
  if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousDataHome;
  fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('the checks before the switch', () => {
  const list = async (changed: Partial<OpenCodeSwitchCheckInput> = {}): Promise<string[]> => {
    const problems = await listOpenCodeSwitchProblems({
      dataDirectory,
      isHotMode: false,
      nodeVersion: '22.15.0',
      plainRestartProblems: [],
      openCodeUrl: undefined,
      isUpdateUnderWay: false,
      asset,
      ...changed,
    });
    return problems.map(({ kind }) => kind);
  };

  it('let a bot that has everything go ahead', async () => {
    assert.deepEqual([await list(), await list({ isHotMode: true })], [[], []]);
  });

  it('refuse when the bot could not restart itself: a plain one in place, a hot one never', async () => {
    const plainRestartProblems = ['no execve'];
    assert.deepEqual(await list({ plainRestartProblems }), ['restart']);
    assert.deepEqual(await list({ isHotMode: true, plainRestartProblems }), []);
  });

  it('refuse a hot bot whose Node cannot read the stores of OpenCode 2', async () => {
    assert.deepEqual(await list({ isHotMode: true, nodeVersion: '22.12.0' }), ['node']);
    assert.deepEqual(await list({ isHotMode: true, nodeVersion: '22.13.0' }), []);
  });

  it('refuse during an update of the bot', async () => {
    assert.deepEqual(await list({ isUpdateUnderWay: true }), ['update']);
  });

  it('refuse a system without a build, and a server on another machine', async () => {
    assert.deepEqual(await list({ asset: null }), ['noBuild']);
    assert.deepEqual(await list({ openCodeUrl: 'http://server.example:4096' }), ['remoteServer']);
    assert.deepEqual(await list({ openCodeUrl: 'http://localhost:4096' }), []);
  });

  it('refuse a disk with less than 1 GB free', async (context) => {
    const real = await fs.promises.statfs(dataDirectory);
    const withFree = (freeBytes: number) => Object.assign(real, { bsize: 1, bavail: freeBytes });
    let freeBytes = requiredFreeBytes - 1;
    context.mock.method(fs.promises, 'statfs', async () => withFree(freeBytes));
    assert.deepEqual(await list(), ['noSpace']);
    freeBytes = requiredFreeBytes;
    assert.deepEqual(await list(), []);
  });

  it('refuse sign-ins that cannot be read', async () => {
    writeFile(path.join(root, 'xdg-data', 'opencode', 'auth.json'), '{"openai": ');
    assert.deepEqual(await list(), ['accountsUnreadable']);
  });
});

describe('the files of the switch', () => {
  const file: OpenCodeSwitchFile = {
    id: 'switch-1',
    phase: 'committed',
    signInFirst: ['openai'],
    message: { chatId: -1001111111111, messageId: 7 },
    trialServer: null,
    oldServers: [{ pid: 123, startToken: '456' }],
    open: { ...nothingOpen, state: true, keys: [{ account: null, provider: 'openai' }] },
  };
  const createPorts = () => createOpenCodeSwitchDiskPorts(() => dataDirectory, () => asset);

  it('switch.json comes back as it was written, readable by the owner alone, and goes', () => {
    const ports = createPorts();
    assert.equal(ports.readFile(), null);
    ports.writeFile(file);
    assert.deepEqual(ports.readFile(), file);
    assert.equal(fs.statSync(getOpenCodeSwitchFilePath(dataDirectory)).mode & 0o777, 0o600);
    ports.deleteFile();
    ports.deleteFile();
    assert.equal(ports.readFile(), null);
  });

  it('a switch.json that says nothing is told apart from none', () => {
    for (const content of ['{"id": "switch-1", "phase"', '{}', JSON.stringify({ ...file, phase: 'begun' }), JSON.stringify({ ...file, id: '../elsewhere' })]) {
      writeFile(getOpenCodeSwitchFilePath(dataDirectory), content);
      assert.equal(createPorts().readFile(), 'unreadable', content);
    }
  });

  // A power cut right after the commit: nothing writes these two again (`state.json` does the same).
  it('both files of the commit are on the disk before the bot goes on, and so are their names', (context) => {
    const steps: string[] = [];
    const { fsyncSync, renameSync } = nodeFs;
    context.mock.method(nodeFs, 'fsyncSync', (descriptor: number) => {
      steps.push(fs.fstatSync(descriptor).isDirectory() ? 'sync the folder' : 'sync the file');
      fsyncSync(descriptor);
    });
    context.mock.method(nodeFs, 'renameSync', (from: string, to: string) => {
      steps.push('rename');
      renameSync(from, to);
    });
    const ports = createPorts();
    for (const write of [() => ports.writeFile(file), () => ports.activate({ switchId: 'switch-1', signInFirst: [] })]) {
      steps.length = 0;
      write();
      assert.deepEqual(steps, ['sync the file', 'rename', 'sync the folder']);
    }
  });

  it('the commit writes ACTIVE.json, and can be undone', () => {
    const ports = createPorts();
    const activation = { switchId: 'switch-1', signInFirst: ['openai'] };
    ports.activate(activation);
    assert.deepEqual(readOpenCodeV2Activation(dataDirectory), activation);
    ports.undoActivation();
    assert.equal(readOpenCodeV2Activation(dataDirectory), null);
  });

  it('a lost or damaged ACTIVE.json is written anew, any other is left as it is', () => {
    const ports = createPorts();
    const activation = { switchId: 'switch-1', signInFirst: ['openai'] };
    const activationPath = getOpenCodeV2ActivationPath(dataDirectory);
    ports.mendActivation(activation);
    assert.deepEqual(readOpenCodeV2Activation(dataDirectory), activation);
    writeFile(activationPath, '{"format": 2, "op');
    ports.mendActivation(activation);
    assert.deepEqual(readOpenCodeV2Activation(dataDirectory), activation);
    const kept = '{"format":2,"openCode":"2.7.0","switchId":"switch-1","signInFirst":["openai"]}';
    writeFile(activationPath, kept);
    ports.mendActivation(activation);
    assert.equal(fs.readFileSync(activationPath, 'utf8'), kept);
  });
});
