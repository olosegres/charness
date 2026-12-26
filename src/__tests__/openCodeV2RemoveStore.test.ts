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
import { deleteOpenCodeV2StoreAside, deleteOpenCodeV2StoresLeftAside, moveOpenCodeV2StoreAside } from '../openCodeV2/removeStore';
import { getOpenCodeV2Store, getOpenCodeV2StoreRecordFile } from '../openCodeV2/storePaths';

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
    await deleteOpenCodeV2StoreAside(aside);
    assert.deepEqual(fs.readdirSync(getRemovedRoot()), []);
    assert.equal(fs.existsSync(store.data), true, 'an account made again under the name');
    assert.equal(fs.readFileSync(path.join(mine, 'SKILL.md'), 'utf8'), 'mine');
  });

  it('a server that still runs on it is stopped before the files go', async () => {
    const server = startServer();
    const aside = moveOpenCodeV2StoreAside(dataDirectory, 'work');
    assert.ok(aside);
    await deleteOpenCodeV2StoreAside(aside);
    assert.equal(isGone(server), true);
    assert.equal(fs.existsSync(aside), false);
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
