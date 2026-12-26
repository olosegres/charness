/**
 * @description The end of a removed OpenCode 2 account's store (`openCodeV2/removeStore.ts`): gone in one step, with the
 * server that ran on it, also when the folder cannot be deleted at once. Its logins, when the server does not start or refuses to delete
 * them: `agentLoginOpenCodeV2.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getProcessIdentity } from '../installManager';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { deleteOpenCodeV2StoreAside, deleteOpenCodeV2StoresLeftAside, moveOpenCodeV2StoreAside } from '../openCodeV2/removeStore';
import { getOpenCodeV2Store, getOpenCodeV2StoreRecordFile } from '../openCodeV2/storePaths';
import { createOpenCodeProfile, deriveOpenCodeProfileId, listOpenCodeProfiles } from '../utils/openCodeProfiles';

describe('the store of a removed OpenCode 2 account', () => {
  let dataDirectory: string;
  let store: ReturnType<typeof getOpenCodeV2Store>;
  const servers: ChildProcess[] = [];

  beforeEach(() => {
    dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-remove-'));
    store = getOpenCodeV2Store(dataDirectory, 'work');
    for (const folder of [store.data, store.config]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(store.data, 'label'), 'Work');
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.kill('SIGKILL');
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });

  const getRemovedRoot = () => path.join(dataDirectory, 'opencode2', 'removed');
  const isGone = (server: ChildProcess) => server.exitCode !== null || server.signalCode !== null;

  /** A process of its own group that the store's record names as its server. */
  function startServer(): ChildProcess {
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    servers.push(server);
    assert.ok(server.pid);
    fs.writeFileSync(getOpenCodeV2StoreRecordFile(store.root), JSON.stringify({ ...getProcessIdentity(server.pid), port: 1, pin: 'any', configHash: 'any' }));
    return server;
  }

  it('goes in one step: the name is free at once; a folder it links to is untouched', async () => {
    const mine = path.join(dataDirectory, 'mine');
    fs.mkdirSync(mine);
    fs.writeFileSync(path.join(mine, 'SKILL.md'), 'mine');
    fs.symlinkSync(mine, path.join(store.config, 'skills'));
    const aside = moveOpenCodeV2StoreAside(dataDirectory, 'work');
    assert.ok(aside);
    assert.equal(fs.existsSync(store.root), false);
    assert.equal(moveOpenCodeV2StoreAside(dataDirectory, 'work'), null, 'one that was never made');
    fs.mkdirSync(store.data, { recursive: true });
    await deleteOpenCodeV2StoreAside(dataDirectory, aside);
    assert.deepEqual(fs.readdirSync(getRemovedRoot()), []);
    assert.equal(fs.existsSync(store.data), true, 'an account made again under the name');
    assert.equal(fs.readFileSync(path.join(mine, 'SKILL.md'), 'utf8'), 'mine');
  });

  it('a server that still runs on it is stopped before the files go', async () => {
    const server = startServer();
    const aside = moveOpenCodeV2StoreAside(dataDirectory, 'work');
    assert.ok(aside);
    await deleteOpenCodeV2StoreAside(dataDirectory, aside);
    assert.equal(isGone(server), true);
    assert.equal(fs.existsSync(aside), false);
  });

  it('a large one goes while the bot does other things', async () => {
    // One in the other: each goes only after the bot's own loop has turned, so none is missed however busy the machine is.
    const depth = 40;
    const listFolders = (root: string) => Array.from({ length: depth }, (_, index) => path.join(root, ...Array<string>(index + 1).fill('in')));
    const folders = listFolders(store.data);
    fs.mkdirSync(folders[depth - 1], { recursive: true });
    const aside = moveOpenCodeV2StoreAside(dataDirectory, 'work');
    assert.ok(aside);
    const movedFolders = listFolders(path.join(aside, path.relative(store.root, store.data)));
    const countLeft = () => movedFolders.filter((folder) => fs.existsSync(folder)).length;
    assert.equal(countLeft(), depth);
    const seen = new Set<number>();
    const deletion = deleteOpenCodeV2StoreAside(dataDirectory, aside);
    while (countLeft() > 0) {
      seen.add(countLeft());
      await new Promise((resolve) => setImmediate(resolve));
    }
    await deletion;
    assert.equal(fs.existsSync(aside), false);
    assert.ok([...seen].some((left) => left < depth), 'it was seen half deleted');
  });

  describe('the full outputs its history points to', () => {
    const [toolOutput, shellOutput] = [path.join('tool-output', 'tool_1'), path.join('shell', 'project-1', 'sh_1.out')];
    const getOutputPath = (root: string, file: string) => path.join(root, 'data', 'opencode', file);

    function saveOutput(file: string, text: string): string {
      const filePath = getOutputPath(store.root, file);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, text);
      return filePath;
    }

    beforeEach(() => {
      fs.writeFileSync(path.join(dataDirectory, 'opencode2', 'ACTIVE.json'), JSON.stringify({ pin: pinnedOpenCodeV2Version }));
    });

    async function remove(): Promise<void> {
      const aside = moveOpenCodeV2StoreAside(dataDirectory, 'work');
      assert.ok(aside);
      await deleteOpenCodeV2StoreAside(dataDirectory, aside);
      assert.equal(fs.existsSync(aside), false);
    }

    it('are read at their old paths, lie where OpenCode clears its old outputs away, and are no account', async () => {
      const longAgo = new Date('2026-12-01T00:00:00.000Z');
      const paths = [saveOutput(toolOutput, 'all of it'), saveOutput(shellOutput, 'all it printed')];
      fs.utimesSync(paths[0], longAgo, longAgo);
      const defaultRoot = getOpenCodeV2Store(dataDirectory).root;
      const kept = getOutputPath(defaultRoot, path.join('tool-output', 'tool_0'));
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.writeFileSync(kept, 'its own');
      await remove();
      assert.deepEqual(paths.map((file) => fs.readFileSync(file, 'utf8')), ['all of it', 'all it printed']);
      assert.deepEqual([toolOutput, shellOutput].map((file) => fs.lstatSync(getOutputPath(defaultRoot, file)).isFile()), [true, true]);
      assert.equal(fs.statSync(paths[0]).mtimeMs, longAgo.getTime(), 'its age is kept');
      assert.equal(fs.readFileSync(kept, 'utf8'), 'its own');
      assert.deepEqual(listOpenCodeProfiles(dataDirectory), []);
      assert.equal(deriveOpenCodeProfileId(dataDirectory, 'Work'), 'work-2', 'a new account writes nothing through the links');
    });

    it('are kept by a removal that the next start finishes, whatever it had done', async () => {
      const paths = [saveOutput(toolOutput, 'all of it')];
      moveOpenCodeV2StoreAside(dataDirectory, 'work');
      await deleteOpenCodeV2StoresLeftAside(dataDirectory);
      paths.push(saveOutput(path.join('tool-output', 'tool_2'), 'the rest'));
      assert.equal(fs.lstatSync(path.dirname(paths[0])).isSymbolicLink(), true);
      const aside = path.join(getRemovedRoot(), 'work-0123456789ab');
      const leftOver = path.join(aside, 'data', 'opencode');
      fs.mkdirSync(path.join(leftOver, 'tool-output'), { recursive: true });
      fs.writeFileSync(path.join(leftOver, 'tool-output', 'tool_3'), 'half way');
      await deleteOpenCodeV2StoresLeftAside(dataDirectory);
      paths.push(path.join(path.dirname(paths[0]), 'tool_3'));
      assert.deepEqual(paths.map((file) => fs.readFileSync(file, 'utf8')), ['all of it', 'the rest', 'half way']);
      assert.deepEqual(fs.readdirSync(getRemovedRoot()), []);
    });

    it('go into the folder of an account that was made again under the id', async () => {
      const output = saveOutput(toolOutput, 'all of it');
      moveOpenCodeV2StoreAside(dataDirectory, 'work');
      createOpenCodeProfile(dataDirectory, 'work', 'Work', 'openai');
      await deleteOpenCodeV2StoresLeftAside(dataDirectory);
      assert.equal(fs.readFileSync(output, 'utf8'), 'all of it');
      assert.equal(fs.lstatSync(path.dirname(output)).isDirectory(), true, 'and are no link');
      assert.equal(listOpenCodeProfiles(dataDirectory).length, 1);
    });
  });

  it('what is left goes at the next start, its server too; one that cannot be deleted stops neither the start nor the others', async () => {
    const stuck = moveOpenCodeV2StoreAside(dataDirectory, 'work');
    assert.ok(stuck);
    fs.chmodSync(path.join(stuck, 'data'), 0o500);
    fs.mkdirSync(store.data, { recursive: true });
    const server = startServer();
    moveOpenCodeV2StoreAside(dataDirectory, 'work');
    try {
      await deleteOpenCodeV2StoresLeftAside(dataDirectory);
      assert.equal(isGone(server), true);
      assert.deepEqual(fs.readdirSync(getRemovedRoot()), [path.basename(stuck)]);
    } finally {
      fs.chmodSync(path.join(stuck, 'data'), 0o700);
    }
    await deleteOpenCodeV2StoresLeftAside(dataDirectory);
    assert.deepEqual(fs.readdirSync(getRemovedRoot()), []);
    await deleteOpenCodeV2StoresLeftAside(path.join(dataDirectory, 'never-used'));
  });
});
