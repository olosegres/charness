/**
 * @description The bot's OpenCode 2 server (`openCodeV2/openCodeV2Server.ts`) with the REAL pinned binary at the managed path:
 * started with a hostile environment and a fake HOME holding OpenCode 1 files, a session leaves every V1 file byte- and
 * mtime-identical and nothing new in HOME; a bot restart adopts the same process; a record with another pin, a reused or dead pid,
 * or other settings is not adopted; a server with other settings stays while a session runs in it; a server that dies is started
 * again; an operator's `externalUrl` is only checked; the adapter's model list of a folder has the models of that folder's own
 * config and of no other's; the server loads the Charness plugin the bot wrote for it (needs `yarn build`).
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
import { getOpenCodeV2BinaryPath, createOpenCodeV2Server, type OpenCodeV2Connection, type OpenCodeV2Server, type OpenCodeV2ServerRecord } from '../../openCodeV2/openCodeV2Server';
import { getOpenCodeV2Store } from '../../openCodeV2/storePaths';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import { pingOpenCodeV2Plugin, retryOpenCodeV2PluginCall } from '../../openCodeV2/pluginRpc';
import { getBuildHash } from '../../opencodePlugin/buildHash';
import { shippedOpenCodePluginDirectory } from '../../utils/installOpenCodePlugin';
import { checkIsProcessIdentityCurrent, getProcessIdentity, signalExternallyHostedProcess } from '../../installManager';
import { createOpenCodeMessageId } from '../../utils/openCodeMessageId';
import { offlineEnvironment, resolveOpenCodeV2Binary } from './binary';
import { getEventSessionId, openEventStream } from './eventStream';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';
import { killUntilGone, listProcessesWithEnvironmentEntry, scriptedModelId, scriptedProviderId, writeConfig } from './server';
import { getTurnClearance } from '../turnClearance';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const waitTimeoutMs = 60_000;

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

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + waitTimeoutMs;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function waitForIdle(connection: OpenCodeV2Connection): Promise<void> {
  const deadline = Date.now() + waitTimeoutMs;
  let running = Object.keys(await connection.client.getActiveSessions());
  while (running.length > 0) {
    assert.ok(Date.now() < deadline, `still running: ${running.join(', ')}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running = Object.keys(await connection.client.getActiveSessions());
  }
}

describe('the bot\'s OpenCode 2 server on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  let root: string;
  let dataDirectory: string;
  let home: string;
  let project: string;
  let model: ScriptedModelServer;
  let environment: NodeJS.ProcessEnv;
  const bots: OpenCodeV2Server[] = [];

  /** A bot on the same data dir: the first one, or one after a restart. */
  function createBot(isBotSkillsEnabled = true): OpenCodeV2Server {
    const bot = createOpenCodeV2Server({ dataDirectory, env: environment, checkAreBotSkillsEnabled: () => isBotSkillsEnabled });
    bots.push(bot);
    return bot;
  }
  const readRecord = (): OpenCodeV2ServerRecord => JSON.parse(fs.readFileSync(getOpenCodeV2Store(dataDirectory).recordFile, 'utf8'));
  const writeRecord = (record: OpenCodeV2ServerRecord) => fs.writeFileSync(getOpenCodeV2Store(dataDirectory).recordFile, JSON.stringify(record));
  /** A bot that knows nothing yet connects; the server of the given record is what it starts from. */
  async function connectAfterRestart(isBotSkillsEnabled = true): Promise<{ bot: OpenCodeV2Server; connection: OpenCodeV2Connection; record: OpenCodeV2ServerRecord }> {
    for (const bot of bots.splice(0)) bot.close();
    const bot = createBot(isBotSkillsEnabled);
    const connection = await bot.ensure();
    return { bot, connection, record: readRecord() };
  }

  async function runTurn(connection: OpenCodeV2Connection, sessionId: string, text: string): Promise<void> {
    const events = await openEventStream(connection.baseUrl, `Basic ${Buffer.from(`opencode:${connection.password}`).toString('base64')}`);
    try {
      model.enqueue({ kind: 'text', text: `answer to ${text}` });
      await connection.client.prompt(sessionId, { id: createOpenCodeMessageId(null), text, clearance: await getTurnClearance() });
      await events.waitFor((event) => event.type === 'session.execution.succeeded' && getEventSessionId(event) === sessionId, { fromIndex: 0, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    } finally {
      events.close();
    }
  }

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-bot-')));
    dataDirectory = path.join(root, 'bot-data');
    home = path.join(root, 'home');
    project = path.join(root, 'project');
    fs.mkdirSync(project);
    const v1Files: Record<string, string> = {
      '.local/share/opencode/opencode.db': 'the OpenCode 1 database',
      '.local/share/opencode/auth.json': '{"openai":{"type":"api","key":"v1"}}',
      '.config/opencode/opencode.json': '{"model":"openai/gpt"}',
      '.local/state/opencode/kv.json': '{}',
      '.cache/opencode/models.json': '{}',
      'tmp/kept': 'x',
    };
    for (const [file, content] of Object.entries(v1Files)) {
      fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
      fs.writeFileSync(path.join(home, file), content);
    }
    // What a shell of the operator can hold and the server must not follow.
    environment = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_STATE_HOME: path.join(home, '.local', 'state'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      OPENCODE_DB: path.join(home, '.local', 'share', 'opencode', 'opencode.db'),
      OPENCODE_CONFIG_DIR: path.join(home, '.config', 'opencode'),
      OPENCODE_CONFIG_CONTENT: '{"model":"openai/gpt"}',
      TMPDIR: path.join(home, 'tmp'),
    };
    model = await startScriptedModel();
    // The person's own config, which the bot hands to its store.
    writeConfig(path.join(home, '.config'), model.baseUrl);
    const managedBinary = getOpenCodeV2BinaryPath(dataDirectory);
    fs.mkdirSync(path.dirname(managedBinary), { recursive: true });
    const offlineExports = Object.entries(offlineEnvironment).map(([name, value]) => `export ${name}='${value}'`).join('\n');
    // The real binary behind a wrapper that keeps the test off the network, the only thing here the bot does not set; `exec` keeps the pid.
    fs.writeFileSync(managedBinary, `#!/bin/sh\n${offlineExports}\nexec '${binary.binaryPath}' "$@"\n`, { mode: 0o755 });
  });

  after(async () => {
    for (const bot of bots.splice(0)) await bot.stop();
    await killUntilGone(() => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(dataDirectory).data}`), 5_000);
    await model?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('a session on a hostile environment changes nothing of OpenCode 1 and adds nothing to HOME', async () => {
    const before = snapshot(home);
    const connection = await createBot().ensure();
    const store = getOpenCodeV2Store(dataDirectory);
    const models = await connection.client.listModels(project);
    assert.ok(models.some((entry) => entry.providerID === scriptedProviderId && entry.id === scriptedModelId), 'the store\'s own config is read');
    const session = await connection.client.createSession({ directory: project, model: { providerID: scriptedProviderId, id: scriptedModelId } });
    await runTurn(connection, session.id, 'hello');
    assert.deepEqual((await connection.client.listSessions({ directory: project })).map((entry) => entry.id), [session.id]);
    assert.deepEqual(snapshot(home), before);
    assert.ok(fs.existsSync(store.databasePath), 'the database is in the store');

    assert.equal(fs.statSync(store.passwordFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(store.root).mode & 0o777, 0o700);
    assert.equal(fs.readFileSync(store.recordFile, 'utf8').includes(connection.password), false, 'the password is not in server.json');
  });

  test('the server loads the Charness plugin the bot wrote', async () => {
    const { connection } = await connectAfterRestart();
    const ping = await retryOpenCodeV2PluginCall(() => pingOpenCodeV2Plugin(connection.client, project), { budgetMs: waitTimeoutMs, delayMs: 100 });
    assert.equal(ping.build, getBuildHash(shippedOpenCodePluginDirectory));
    assert.equal(ping.loadError, undefined);
  });

  test('after a bot restart the same process is adopted', async () => {
    const before = readRecord();
    const { connection, record } = await connectAfterRestart();
    assert.deepEqual(record, before);
    assert.equal((await connection.client.getInfo()).pid, record.pid);
    assert.equal((await connection.client.listSessions({ directory: project })).length, 1, 'its sessions are there');
  });

  test('other settings or another pin: not adopted, the old process is stopped', async () => {
    const first = readRecord();
    const withoutSkills = await connectAfterRestart(false);
    assert.notEqual(withoutSkills.record.pid, first.pid);
    assert.notEqual(withoutSkills.record.configHash, first.configHash);
    assert.equal(checkIsProcessIdentityCurrent(first), false);

    writeRecord({ ...withoutSkills.record, pin: '2.4.0' });
    const otherPin = await connectAfterRestart(false);
    assert.notEqual(otherPin.record.pid, withoutSkills.record.pid);
    assert.equal(checkIsProcessIdentityCurrent(withoutSkills.record), false);
  });

  test('a pid taken by another process, or a dead one: not adopted, and another process is left alone', async () => {
    const real = readRecord();
    const own = getProcessIdentity(process.pid);
    assert.ok(own);
    writeRecord({ ...real, pid: own.pid, startToken: 'an-earlier-process' });
    const reused = await connectAfterRestart(false);
    assert.notEqual(reused.record.pid, process.pid);
    assert.equal(checkIsProcessIdentityCurrent(real), true, 'the record did not name it, so it is not stopped');
    signalExternallyHostedProcess(real, 'SIGKILL');

    for (const bot of bots.splice(0)) bot.close();
    signalExternallyHostedProcess(reused.record, 'SIGKILL');
    await waitFor(() => !checkIsProcessIdentityCurrent(reused.record), 'the server is dead');
    const dead = await connectAfterRestart(false);
    assert.notEqual(dead.record.pid, reused.record.pid);
  });

  test('a server with other settings stays while a session runs in it, and is replaced once it is idle', async () => {
    const running = await connectAfterRestart(false);
    const session = await running.connection.client.createSession({ directory: project });
    model.enqueue({ kind: 'hang' });
    await running.connection.client.prompt(session.id, { id: createOpenCodeMessageId(null), text: 'work on it', clearance: await getTurnClearance() });
    await waitFor(() => model.requests.some((request) => request.kind === 'primary' && JSON.stringify(request.body.input).includes('work on it')), 'the turn runs');

    const next = await connectAfterRestart(true);
    assert.equal(next.record.pid, running.record.pid, 'kept while the session works');
    await next.bot.replaceMislaunched();
    assert.equal(readRecord().pid, running.record.pid);

    await next.connection.client.interrupt(session.id);
    // The interrupt is answered a moment before the session is no longer listed as running (some 20 ms in a git repository).
    await waitForIdle(next.connection);
    await next.bot.replaceMislaunched();
    assert.notEqual(readRecord().pid, running.record.pid);
    assert.notEqual(readRecord().configHash, running.record.configHash);
  });

  test('a server that dies is started again, and the next call reaches it', async () => {
    const { bot, record } = await connectAfterRestart();
    signalExternallyHostedProcess(record, 'SIGKILL');
    await waitFor(() => {
      const current = readRecord();
      return current.pid !== record.pid && checkIsProcessIdentityCurrent(current);
    }, 'a new server');
    const connection = await bot.ensure();
    assert.equal((await connection.client.getInfo()).version.length > 0, true);
  });

  test('the model list of a folder: a model of one project\'s config is offered there and nowhere else', async () => {
    const { connection } = await connectAfterRestart();
    const projectOnlyModelId = 'project-only-model';
    const withOwnModel = path.join(root, 'project-with-model');
    const withoutModel = path.join(root, 'project-without-model');
    for (const directory of [withOwnModel, withoutModel]) fs.mkdirSync(directory);
    fs.writeFileSync(path.join(withOwnModel, 'opencode.json'), JSON.stringify({
      providers: { [scriptedProviderId]: { models: { [projectOnlyModelId]: { name: 'Only here', limit: { context: 200_000, output: 32_000 } } } } },
    }));
    const adapter = new OpenCodeV2Adapter({ externalUrl: connection.baseUrl, env: { ...environment, OPENCODE_PASSWORD: connection.password } });
    const storeModel = `${scriptedProviderId}/${scriptedModelId}`;
    const projectModel = `${scriptedProviderId}/${projectOnlyModelId}`;
    const listed = await adapter.getAvailableModels(withOwnModel);
    assert.deepEqual([listed.includes(storeModel), listed.includes(projectModel)], [true, true], listed.join(', '));
    const listedElsewhere = await adapter.getAvailableModels(withoutModel);
    assert.deepEqual([listedElsewhere.includes(storeModel), listedElsewhere.includes(projectModel)], [true, false], listedElsewhere.join(', '));
  });

  test('an operator\'s own server is checked and used, never recorded or stopped', async () => {
    const own = await connectAfterRestart();
    const otherDataDirectory = path.join(root, 'other-bot');
    const external = createOpenCodeV2Server({
      dataDirectory: otherDataDirectory,
      externalUrl: own.connection.baseUrl,
      env: { ...environment, OPENCODE_PASSWORD: own.connection.password },
    });
    const connection = await external.ensure();
    assert.equal((await connection.client.getInfo()).pid, own.record.pid);
    await external.stop();
    assert.equal(checkIsProcessIdentityCurrent(own.record), true);
    assert.equal(fs.existsSync(path.join(otherDataDirectory, 'opencode2')), false);
  });

  test('the bot\'s skills are listed with «Bot skills» on, and not with it off', async () => {
    const botSkills = ['charness-delegate-claude', 'charness-delegate-opencode', 'charness-delivery-loop', 'charness-orchestration'];
    /** A folder's skills load on its first request, in steps: asked until the list holds still for a second. */
    const listBotSkills = async (connection: OpenCodeV2Connection): Promise<string[]> => {
      const read = async () => {
        const skills = await connection.client.request<Array<{ name: string }>>('GET', '/api/skill', { locationDirectory: project });
        return skills.map((skill) => skill.name).sort();
      };
      let names = await read();
      let heldSince = Date.now();
      const deadline = Date.now() + waitTimeoutMs;
      while (names.length === 0 || Date.now() - heldSince < 1_000) {
        assert.ok(Date.now() < deadline, 'the skills did not load');
        await new Promise((resolve) => setTimeout(resolve, 100));
        const next = await read();
        if (next.join() !== names.join()) heldSince = Date.now();
        names = next;
      }
      return names.filter((name) => name.startsWith('charness-'));
    };
    const withSkills = await connectAfterRestart();
    assert.deepEqual(await listBotSkills(withSkills.connection), botSkills);
    const without = await connectAfterRestart(false);
    assert.deepEqual(await listBotSkills(without.connection), []);
  });
});
