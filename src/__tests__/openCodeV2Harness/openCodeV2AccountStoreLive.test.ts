/**
 * @description OpenCode 2 accounts on the REAL pinned binary: the default login and two named accounts run at once, each a server
 * on a store of its own. Every server's own paths are its store's, a turn in one leaves the other stores and every OpenCode 1
 * file byte- and mtime-identical, a conversation is known to its own server only, nothing registers a shared service, and a
 * removed account's server stops.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createOpenCodeV2Server, getOpenCodeV2BinaryPath, type OpenCodeV2Connection, type OpenCodeV2Server } from '../../openCodeV2/openCodeV2Server';
import { pinnedOpenCodeV2Version } from '../../openCodeV2/pin';
import { defaultOpenCodeV2StoreName, getOpenCodeV2Store } from '../../openCodeV2/storePaths';
import { createOpenCodeMessageId } from '../../utils/openCodeMessageId';
import { createOpenCodeProfile } from '../../utils/openCodeProfiles';
import { offlineEnvironment, resolveOpenCodeV2Binary } from './binary';
import { getEventSessionId, openEventStream } from './eventStream';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';
import { killUntilGone, listProcessesWithEnvironmentEntry, scriptedModelId, scriptedProviderId, writeConfig } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const stableTimeoutMs = 60_000;
/** How long nothing may change for a store to count as quiet: a turn's title is written after it ends. */
const quietMs = 3_000;

const storeNames = [defaultOpenCodeV2StoreName, 'work', 'home'];

/** Every file and folder under `directory`, with what a change would alter. */
function snapshot(directory: string): Record<string, string> {
  return Object.fromEntries(
    fs.readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort().map((entry) => {
      const full = path.join(directory, entry);
      const stats = fs.lstatSync(full);
      if (!stats.isFile()) return [entry, 'folder'];
      return [entry, `${createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${stats.mtimeMs}`];
    }),
  );
}

async function waitUntilQuiet(directory: string): Promise<Record<string, string>> {
  const deadline = Date.now() + stableTimeoutMs;
  let previous = snapshot(directory);
  let isQuiet = false;
  while (!isQuiet) {
    assert.ok(Date.now() < deadline, `the store never went quiet: ${directory}`);
    await new Promise((resolve) => setTimeout(resolve, quietMs));
    const next = snapshot(directory);
    isQuiet = JSON.stringify(next) === JSON.stringify(previous);
    previous = next;
  }
  return previous;
}

describe('OpenCode 2 accounts, a store and a server each, on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  let root: string;
  let dataDirectory: string;
  let home: string;
  let project: string;
  let model: ScriptedModelServer;
  const servers = new Map<string, OpenCodeV2Server>();
  const connections = new Map<string, OpenCodeV2Connection>();

  async function runTurn(connection: OpenCodeV2Connection, text: string): Promise<string> {
    const session = await connection.client.createSession({ directory: project, model: { providerID: scriptedProviderId, id: scriptedModelId } });
    const events = await openEventStream(connection.baseUrl, `Basic ${Buffer.from(`opencode:${connection.password}`).toString('base64')}`);
    try {
      model.enqueue({ kind: 'text', text: `answer to ${text}` });
      await connection.client.prompt(session.id, { id: createOpenCodeMessageId(null), text });
      await events.waitFor((event) => event.type === 'session.execution.succeeded' && getEventSessionId(event) === session.id, { fromIndex: 0, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    } finally {
      events.close();
    }
    return session.id;
  }

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-accounts-')));
    dataDirectory = path.join(root, 'bot-data');
    home = path.join(root, 'home');
    project = path.join(root, 'project');
    fs.mkdirSync(project);
    const v1Files: Record<string, string> = {
      [path.join(home, '.local/share/opencode/opencode.db')]: 'the OpenCode 1 database',
      [path.join(home, '.local/share/opencode/auth.json')]: '{"openai":{"type":"api","key":"v1"}}',
      [path.join(dataDirectory, 'opencode-profiles/work/label')]: 'Work of OpenCode 1',
      [path.join(dataDirectory, 'opencode-profiles/work/opencode/auth.json')]: '{"openai":{"type":"api","key":"v1-work"}}',
    };
    for (const [file, content] of Object.entries(v1Files)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    fs.mkdirSync(path.join(dataDirectory, 'opencode2'), { recursive: true });
    fs.writeFileSync(path.join(dataDirectory, 'opencode2', 'ACTIVE.json'), JSON.stringify({ pin: pinnedOpenCodeV2Version }));
    createOpenCodeProfile(dataDirectory, 'work', 'Work', 'openai');
    createOpenCodeProfile(dataDirectory, 'home', 'Home', 'openai');
    model = await startScriptedModel();
    const managedBinary = getOpenCodeV2BinaryPath(dataDirectory);
    fs.mkdirSync(path.dirname(managedBinary), { recursive: true });
    const offlineExports = Object.entries(offlineEnvironment).map(([name, value]) => `export ${name}='${value}'`).join('\n');
    // The real binary behind a wrapper that keeps the test off the network; `exec` keeps the pid.
    fs.writeFileSync(managedBinary, `#!/bin/sh\n${offlineExports}\nexec '${binary.binaryPath}' "$@"\n`, { mode: 0o755 });
    const environment = { PATH: process.env.PATH, HOME: home };
    for (const storeName of storeNames) {
      writeConfig(getOpenCodeV2Store(dataDirectory, storeName).config, model.baseUrl);
      servers.set(storeName, createOpenCodeV2Server({ dataDirectory, storeName, env: environment }));
    }
    await Promise.all([...servers].map(async ([storeName, server]) => connections.set(storeName, await server.ensure())));
  });

  after(async () => {
    for (const server of servers.values()) await server.stop();
    for (const storeName of storeNames) {
      await killUntilGone(() => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(dataDirectory, storeName).data}`), 5_000);
    }
    await model?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('each server works on the paths of its own store', async () => {
    for (const storeName of storeNames) {
      const connection = connections.get(storeName);
      assert.ok(connection);
      const info = await connection.client.request<{ pid: number; paths: { tmp: string } }>('GET', '/api/info', { isUnwrapped: true });
      assert.equal(path.dirname(info.paths.tmp), getOpenCodeV2Store(dataDirectory, storeName).tmp, storeName);
    }
    assert.equal(new Set([...connections.values()].map((connection) => connection.baseUrl)).size, storeNames.length);
  });

  test('a turn in one store changes no other store and no OpenCode 1 file', async () => {
    const sessions = new Map<string, string>();
    for (const [storeName, connection] of connections) {
      const others = [home, path.join(dataDirectory, 'opencode-profiles'), ...storeNames.filter((name) => name !== storeName).map((name) => getOpenCodeV2Store(dataDirectory, name).root)];
      const before: Array<Record<string, string>> = [];
      for (const directory of others) before.push(fs.existsSync(directory) ? await waitUntilQuiet(directory) : {});
      sessions.set(storeName, await runTurn(connection, `hello from ${storeName}`));
      for (const [index, directory] of others.entries()) assert.deepEqual(snapshot(directory), before[index], `${storeName} changed ${directory}`);
      assert.ok(fs.existsSync(getOpenCodeV2Store(dataDirectory, storeName).databasePath), storeName);
    }
    for (const [storeName, connection] of connections) {
      assert.deepEqual((await connection.client.listSessions({ directory: project })).map((entry) => entry.id), [sessions.get(storeName)], storeName);
    }
    const registrations = [root].flatMap((directory) => fs.readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter((entry) => path.basename(entry) === 'service.json'));
    assert.deepEqual(registrations, []);
  });

  test('a stopped account server is gone, and the others go on', async () => {
    const work = servers.get('work');
    assert.ok(work);
    await work.stop();
    assert.deepEqual(listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(dataDirectory, 'work').data}`), []);
    assert.equal(fs.existsSync(getOpenCodeV2Store(dataDirectory, 'work').recordFile), false);
    const other = connections.get('home');
    assert.ok(other);
    assert.equal((await other.client.getInfo()).version, pinnedOpenCodeV2Version);
  });
});
