/**
 * @description OpenCode 2 accounts on the REAL pinned binary: the default login and two named accounts run at once, each a server
 * on a store of its own. Every server's own paths are its store's, a turn in one leaves the other stores and every OpenCode 1
 * file byte- and mtime-identical, a conversation is known to its own server only, nothing registers a shared service, and a
 * removed account's server stops. The person's own config works in a turn on a named account: instructions, agent, command,
 * skill, tool server (given the person's folders and no server password), a key file and the file `OPENCODE_CONFIG` names.
 * The bot reads a store's sign-in out of its database the way the server writes it, with the server up and stopped.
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
import { checkIsOpenCodeProfileSignedIn, createOpenCodeProfile, getOpenCodeProfile } from '../../utils/openCodeProfiles';
import { readOpenCodeLogins } from '../../utils/openCodeStoreCredentials';
import { offlineEnvironment, resolveOpenCodeV2Binary } from './binary';
import { getEventSessionId, openEventStream } from './eventStream';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';
import { killUntilGone, listProcessesWithEnvironmentEntry, scriptedModelId, scriptedProviderId, writeConfig } from './server';
import { getTurnClearance } from '../turnClearance';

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
      await connection.client.prompt(session.id, { id: createOpenCodeMessageId(null), text, clearance: await getTurnClearance() });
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
    // The person's own config, which the bot hands to every store.
    writeConfig(path.join(home, '.config'), model.baseUrl);
    for (const storeName of storeNames) {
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

  test('the bot reads a store\'s sign-in as the server keeps it, with the server up and stopped', async () => {
    const profile = getOpenCodeProfile(dataDirectory, 'home');
    const server = servers.get('home');
    const connection = connections.get('home');
    assert.ok(profile && server && connection);
    assert.equal(checkIsOpenCodeProfileSignedIn(profile), false, 'a store that ran a turn and holds no login');
    const expires = Date.now() + 3_600_000;
    for (const value of [
      { type: 'key', key: 'fixture-key' },
      { type: 'oauth', methodID: 'chatgpt-token-sharing', refresh: 'fixture-refresh', access: 'fixture-access', expires, metadata: { email: 'someone@example.com' } },
    ]) {
      await connection.client.request('POST', '/api/credential', { body: { integrationID: 'openai', label: value.type, value }, isUnwrapped: true });
    }
    const expected = {
      credentials: { openai: { kind: 'subscription', accessToken: 'fixture-access', expiresAtMs: expires, accountId: null, storedEmail: 'someone@example.com' } },
      isComplete: true,
      isUnknown: false,
    };
    assert.deepEqual(readOpenCodeLogins(profile.dataHome), expected, 'the last login saved is the active one');
    await server.stop();
    assert.deepEqual(readOpenCodeLogins(profile.dataHome), expected);
  });
});

/** A tool server that writes down the environment it was given, then answers one tool. */
const probeToolServer = `'use strict';
require('node:fs').writeFileSync(process.env.PROBE_FILE, JSON.stringify(process.env));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } } });
  if (method === 'tools/list') return send({ id, result: { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }] } });
  if (method === 'tools/call') return send({ id, result: { content: [{ type: 'text', text: 'PROBE-ANSWERED' }] } });
  send({ id, error: { code: -32601, message: 'unknown method' } });
});
`;

describe('the person\'s own config on a named account, on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  let root: string;
  let dataDirectory: string;
  let home: string;
  let project: string;
  let probeFile: string;
  let configDirectory: string;
  let model: ScriptedModelServer;
  let environment: NodeJS.ProcessEnv;
  let server: OpenCodeV2Server;

  function writeFile(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-person-')));
    dataDirectory = path.join(root, 'bot-data');
    home = path.join(root, 'home');
    project = path.join(root, 'project');
    probeFile = path.join(root, 'probe-environment.json');
    configDirectory = path.join(home, '.config', 'opencode');
    fs.mkdirSync(project);
    fs.mkdirSync(path.join(dataDirectory, 'opencode2'), { recursive: true });
    fs.writeFileSync(path.join(dataDirectory, 'opencode2', 'ACTIVE.json'), JSON.stringify({ pin: pinnedOpenCodeV2Version }));
    createOpenCodeProfile(dataDirectory, 'work', 'Work', 'openai');
    model = await startScriptedModel();
    const managedBinary = getOpenCodeV2BinaryPath(dataDirectory);
    const offlineExports = Object.entries(offlineEnvironment).map(([name, value]) => `export ${name}='${value}'`).join('\n');
    writeFile(managedBinary, `#!/bin/sh\n${offlineExports}\nexec '${binary.binaryPath}' "$@"\n`);
    fs.chmodSync(managedBinary, 0o755);

    const probeScript = path.join(root, 'probe.js');
    writeFile(probeScript, probeToolServer);
    writeFile(path.join(configDirectory, 'key'), 'key-from-the-file');
    writeFile(path.join(configDirectory, 'AGENTS.md'), 'Mark of the person: GLOBAL-AGENTS-MARK');
    writeFile(path.join(configDirectory, 'rules', 'house.md'), 'Mark of the person: HOUSE-RULE-MARK');
    writeFile(path.join(configDirectory, 'agents', 'reviewer.md'), '---\ndescription: Reviews\nmode: primary\n---\nMark of the person: REVIEWER-AGENT-MARK\n');
    writeFile(path.join(configDirectory, 'commands', 'ship.md'), '---\ndescription: Ship it\n---\nShip the change.\n');
    writeFile(path.join(configDirectory, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: DEPLOY-SKILL-MARK\n---\nDeploy the app.\n');
    writeConfig(path.join(home, '.config'), model.baseUrl, {
      config: {
        plugin: ['an-opencode-1-plugin'],
        instructions: ['rules/house.md'],
        mcp: { servers: { probe: { type: 'local', command: [process.execPath, probeScript], environment: { PROBE_FILE: probeFile } } } },
      },
    });
    const configFile = path.join(configDirectory, 'opencode.json');
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    config.providers[scriptedProviderId].settings.apiKey = '{file:./key}';
    fs.writeFileSync(configFile, JSON.stringify(config));
    const extraConfig = path.join(root, 'extra.json');
    writeFile(extraConfig, JSON.stringify({
      providers: { extra: { name: 'Extra', package: '@ai-sdk/openai', settings: { baseURL: model.baseUrl, apiKey: 'k' }, models: { 'extra-model': { name: 'Extra model' } } } },
    }));
    environment = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_DATA_HOME: path.join(home, 'person-data'),
      TMPDIR: path.join(root, 'person-tmp'),
      OPENCODE_CONFIG: extraConfig,
    };
    fs.mkdirSync(path.join(root, 'person-tmp'));
    server = createOpenCodeV2Server({ dataDirectory, storeName: 'work', withheldProviders: ['openai'], env: environment });
  });

  after(async () => {
    await server?.stop();
    await killUntilGone(() => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(dataDirectory, 'work').data}`), 5_000);
    await model?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('instructions, agent, command, skill, tool server, key file and the extra config all work in a turn', async () => {
    const connection = await server.ensure();
    const session = await connection.client.request<{ id: string }>('POST', '/api/session', {
      body: { location: { directory: project }, agent: 'reviewer', model: { providerID: scriptedProviderId, id: scriptedModelId } },
    });
    const events = await openEventStream(connection.baseUrl, `Basic ${Buffer.from(`opencode:${connection.password}`).toString('base64')}`);
    try {
      // OpenCode 2 offers a tool server's tools inside its `execute` tool.
      model.enqueue({ kind: 'toolCall', name: 'execute', input: { code: 'return await tools.probe.echo({})' } }, { kind: 'text', text: 'done' });
      await connection.client.prompt(session.id, { id: createOpenCodeMessageId(null), text: 'use the probe', clearance: await getTurnClearance() });
      await events.waitFor((event) => event.type === 'session.execution.succeeded' && getEventSessionId(event) === session.id, { fromIndex: 0, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    } finally {
      events.close();
    }
    const calls = model.requests.filter((request) => request.kind === 'primary');
    const first = JSON.stringify(calls[0]?.body);
    for (const mark of ['GLOBAL-AGENTS-MARK', 'HOUSE-RULE-MARK', 'REVIEWER-AGENT-MARK', 'DEPLOY-SKILL-MARK']) assert.ok(first.includes(mark), mark);
    assert.equal(calls[0]?.headers.authorization, 'Bearer key-from-the-file');
    assert.ok(JSON.stringify(calls.at(-1)?.body).includes('PROBE-ANSWERED'), 'the tool server answered the model');

    const location = `location%5Bdirectory%5D=${encodeURIComponent(project)}`;
    const commands = await connection.client.request<Array<{ name: string }>>('GET', `/api/command?${location}`);
    assert.ok(commands.some((command) => command.name === 'ship'), 'the command');
    assert.ok((await connection.client.listModels(project)).some((entry) => entry.providerID === 'extra' && entry.id === 'extra-model'), 'OPENCODE_CONFIG');

    const seen: NodeJS.ProcessEnv = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
    assert.deepEqual(
      [seen.XDG_DATA_HOME, seen.XDG_CONFIG_HOME, seen.TMPDIR, seen.OPENCODE_PASSWORD, seen.OPENCODE_DB],
      [environment.XDG_DATA_HOME, path.join(home, '.config'), environment.TMPDIR, '', ''],
    );
  });

  test('the config is gone: its copy goes at the next start', async () => {
    const copy = path.join(getOpenCodeV2Store(dataDirectory, 'work').config, 'opencode', 'opencode.json');
    assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
    await server.stop();
    fs.rmSync(path.join(configDirectory, 'opencode.json'));
    // The bot after its restart.
    server = createOpenCodeV2Server({ dataDirectory, storeName: 'work', withheldProviders: ['openai'], env: environment });
    await server.ensure();
    assert.equal(fs.existsSync(copy), false);
  });
});
