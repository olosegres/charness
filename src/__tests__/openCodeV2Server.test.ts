/**
 * @description What the bot's OpenCode 2 server side decides before and without the binary (`openCodeV2/openCodeV2Server.ts`):
 * the environment the server is started with, the refusals (a store inside an OpenCode 1 folder, another instance's data dir, no
 * binary), an operator's own server (`externalUrl`): only checked, never started, each wrong one told apart; and the server an
 * earlier bot left, played by a decoy process of the test: kept while it is alive and silent, stopped only for a definite answer,
 * looked at again when a look failed. With the real binary: `openCodeV2Harness/openCodeV2ServerLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentBackendNoticeError, AgentBackendUnavailableError } from '../adapters/backendUnavailableError';
import { clearHeldDataDirCache } from '../dataDirFs';
import { checkIsProcessIdentityCurrent, getProcessIdentity } from '../installManager';
import {
  assertStoreOutsideOpenCodeV1Homes,
  buildOpenCodeV2ConfigContent,
  buildOpenCodeV2ServerEnvironment,
  createOpenCodeV2Server,
  OpenCodeV2ServerRefusedError,
  type OpenCodeV2Server,
  type OpenCodeV2ServerOptions,
  type OpenCodeV2ServerRecord,
} from '../openCodeV2/openCodeV2Server';
import { planClaudeAgentLaunch } from '../openCodeV2/claudeAgentLaunch';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { planOpenCodeV2UserConfig } from '../openCodeV2/userConfig';
import { getOpenCodePluginDirectory } from '../utils/installOpenCodePlugin';
import { pendingWorkHoldDefaultMs } from '../utils/jsonStreamPendingWork';
import { reserveLoopbackPort } from '../utils/reserveLoopbackPort';
import { writeLiveInstanceLock } from './testOwnedDirectory';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-server-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const makeFolder = () => fs.mkdtempSync(path.join(root, 'case-'));
const unavailable = (pattern: RegExp) => (error: unknown) => error instanceof AgentBackendUnavailableError && pattern.test(error.message);

describe('the environment of the server', () => {
  const store = getOpenCodeV2Store('/data');
  const environment = buildOpenCodeV2ServerEnvironment({
    PATH: '/usr/bin',
    HOME: '/home/user',
    GH_TOKEN: 'kept',
    XDG_RUNTIME_DIR: '/run/user/1',
    XDG_DATA_HOME: '/elsewhere',
    XDG_STATE_HOME: '/elsewhere',
    XDG_CONFIG_HOME: '/elsewhere',
    XDG_CACHE_HOME: makeFolder(),
    TMPDIR: '/elsewhere',
    OPENCODE_DB: '/elsewhere/opencode.db',
    OPENCODE_CONFIG_DIR: '/elsewhere',
    OPENCODE_SERVER_PASSWORD: 'bot',
    OPENCODE_URL: 'http://127.0.0.1:4096',
    OPENAI_API_KEY: 'key',
    ANTHROPIC_API_KEY: 'key',
    GEMINI_API_KEY: 'key',
    TELEGRAM_BOT_TOKEN: 'secret',
  }, store, 'pw', '{"update":"disable"}', {
    keyVariables: { ANTHROPIC_API_KEY: 'key' },
    environment: { OPENCODE_CONFIG: '/data/config-copy.json' },
  });

  test('keeps what the agent\'s tools need; every OpenCode and XDG home of the bot is gone, of its provider keys all but those handed over', () => {
    assert.equal(environment.PATH, '/usr/bin');
    assert.equal(environment.HOME, '/home/user');
    assert.equal(environment.GH_TOKEN, 'kept');
    assert.equal(environment.XDG_RUNTIME_DIR, '/run/user/1');
    for (const name of ['OPENCODE_CONFIG_DIR', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_URL', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'TELEGRAM_BOT_TOKEN']) {
      assert.equal(environment[name], undefined, name);
    }
    assert.equal(environment.ANTHROPIC_API_KEY, 'key');
    assert.equal(environment.OPENCODE_CONFIG, '/data/config-copy.json');
  });

  test('the store\'s four folders, its temporary folder and database, the password and the bot\'s settings', () => {
    const storeRoot = path.join('/data', 'opencode2', 'stores', 'default');
    assert.deepEqual(
      Object.fromEntries(['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'TMPDIR', 'OPENCODE_DB', 'OPENCODE_PASSWORD', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_CONFIG_CONTENT'].map((name) => [name, environment[name]])),
      {
        XDG_DATA_HOME: path.join(storeRoot, 'data'),
        XDG_STATE_HOME: path.join(storeRoot, 'state'),
        XDG_CONFIG_HOME: path.join(storeRoot, 'config'),
        XDG_CACHE_HOME: path.join(storeRoot, 'cache'),
        TMPDIR: path.join(storeRoot, 'tmp'),
        OPENCODE_DB: path.join(storeRoot, 'data', 'opencode', 'opencode.db'),
        OPENCODE_PASSWORD: 'pw',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_CONFIG_CONTENT: '{"update":"disable"}',
      },
    );
  });
});

describe('a server that must not be started', () => {
  test('a data dir inside an OpenCode 1 folder, also through a link', async () => {
    const home = makeFolder();
    const dataDirectory = path.join(home, '.config', 'opencode', 'bot');
    fs.mkdirSync(dataDirectory, { recursive: true });
    const server = createOpenCodeV2Server({ dataDirectory, env: { HOME: home } });
    await assert.rejects(server.ensure(), unavailable(/inside the OpenCode 1 folder/));
    server.close();
    assert.equal(fs.existsSync(path.join(dataDirectory, 'opencode2')), false, 'nothing was written');

    const linked = makeFolder();
    fs.mkdirSync(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
    fs.symlinkSync(path.join(home, '.local', 'share', 'opencode'), path.join(linked, 'opencode2'));
    assert.throws(() => assertStoreOutsideOpenCodeV1Homes(getOpenCodeV2Store(linked), { HOME: home }, linked), /inside the OpenCode 1 folder/);
    assert.doesNotThrow(() => assertStoreOutsideOpenCodeV1Homes(getOpenCodeV2Store(makeFolder()), { HOME: home }, linked));
  });

  test('a data dir another running instance holds', async () => {
    const dataDirectory = makeFolder();
    writeLiveInstanceLock(dataDirectory, process.ppid);
    clearHeldDataDirCache();
    const server = createOpenCodeV2Server({ dataDirectory, env: { HOME: makeFolder() } });
    await assert.rejects(server.ensure(), unavailable(/belongs to the running instance/));
    server.close();
    assert.equal(fs.existsSync(path.join(dataDirectory, 'opencode2')), false);
  });

  test('the plugin is written before a start: a server may only ever load a whole copy of it', async () => {
    const dataDirectory = makeFolder();
    const built = makeFolder();
    fs.writeFileSync(path.join(built, 'index.js'), 'module.exports = {};');
    fs.writeFileSync(path.join(built, 'helper.js'), 'module.exports = 1;');
    const server = createOpenCodeV2Server({ dataDirectory, env: { HOME: makeFolder() }, pluginSourceDirectory: built });
    await assert.rejects(server.ensure(), unavailable(/is not installed/));
    server.close();
    assert.deepEqual(
      fs.readdirSync(getOpenCodePluginDirectory(dataDirectory)).filter((name) => name.endsWith('.js')).sort(),
      ['helper.js', 'index.js'],
    );
  });

  test('a plugin that cannot be written stops no start: only what calls it fails', async () => {
    const server = createOpenCodeV2Server({ dataDirectory: makeFolder(), env: { HOME: makeFolder() }, pluginSourceDirectory: makeFolder() });
    await assert.rejects(server.ensure(), unavailable(/is not installed/));
    server.close();
  });

  test('no binary at the managed path', async () => {
    const server = createOpenCodeV2Server({ dataDirectory: makeFolder(), env: { HOME: makeFolder() } });
    await assert.rejects(server.ensure(), unavailable(new RegExp(`OpenCode ${pinnedOpenCodeV2Version} is not installed`)));
    server.close();
  });

  test('the binary is mended ahead of every start; when that fails, the topic is told why at once', async () => {
    let mendCount = 0;
    const lost = new AgentBackendNoticeError('OpenCode', 'the file is gone', new Error('no network'));
    const server = createOpenCodeV2Server({
      dataDirectory: makeFolder(),
      env: { HOME: makeFolder() },
      mendBinary: async () => {
        mendCount += 1;
        if (mendCount === 1) throw lost;
      },
    });
    await assert.rejects(server.ensure(), (error: unknown) => error === lost);
    assert.equal(mendCount, 1, 'a download is not tried again and again behind one message');
    await assert.rejects(server.ensure(), unavailable(/is not installed/));
    assert.equal(mendCount, 2);
    server.close();
  });
});

describe('an operator\'s own server', () => {
  /** A server that answers `/api/info` (and OpenCode 1's health) as told, and records the credential it got. */
  async function serve(answer: (url: string) => { status?: number; body: unknown }) {
    const authorizations: string[] = [];
    const server = http.createServer((request, response) => {
      authorizations.push(request.headers.authorization ?? '');
      const { status = 200, body } = answer(request.url ?? '');
      const isText = typeof body === 'string';
      response.writeHead(status, { 'content-type': isText ? 'text/html' : 'application/json' });
      response.end(isText ? body : JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return { url: `http://127.0.0.1:${address.port}`, authorizations, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  async function connect(answer: Parameters<typeof serve>[0]) {
    const external = await serve(answer);
    const dataDirectory = makeFolder();
    const server = createOpenCodeV2Server({ dataDirectory, externalUrl: external.url, env: { HOME: makeFolder(), OPENCODE_PASSWORD: 'operator-pw' } });
    try {
      return await server.ensure().then(
        (connection) => ({ connection, error: undefined }),
        (error: unknown) => ({ connection: undefined, error }),
      );
    } finally {
      server.close();
      await external.close();
      assert.equal(fs.existsSync(path.join(dataDirectory, 'opencode2')), false, 'no store, no record for an external server');
      assert.ok(external.authorizations.every((value) => value === `Basic ${Buffer.from('opencode:operator-pw').toString('base64')}`));
    }
  }

  test('the pin is used with OPENCODE_PASSWORD', async () => {
    const { connection } = await connect(() => ({ body: { version: pinnedOpenCodeV2Version } }));
    assert.ok(connection);
  });

  test('a wrong server is refused at once, with what it is', async () => {
    for (const [answer, kind] of [
      [() => ({ body: { version: '2.6.0' } }), 'otherVersion'],
      [(url: string) => (url === '/global/health' ? { body: { healthy: true } } : { body: '<html></html>' }), 'openCodeV1'],
      [() => ({ body: '<html></html>' }), 'notOpenCode'],
      [() => ({ status: 401, body: {} }), 'unauthorized'],
    ] as const) {
      const { error } = await connect(answer);
      assert.ok(error instanceof OpenCodeV2ServerRefusedError, `${kind}: ${String(error)}`);
      assert.equal(error.check.kind, kind);
    }
  });

  // With the real retry budget: a wrong setting must not be tried again for a minute before the topic hears of it.
  test('a host that is not loopback, or no URL at all, is refused at once, without a request', { timeout: 5_000 }, async () => {
    for (const [externalUrl, reason] of [['http://192.0.2.1:4096', /non-loopback host/], ['not a url', /not a valid URL/]] as const) {
      const server = createOpenCodeV2Server({ dataDirectory: makeFolder(), externalUrl, env: { HOME: makeFolder() } });
      await assert.rejects(server.ensure(), unavailable(reason));
      server.close();
    }
  });
});

/** What the decoy answers from now on. */
interface DecoyState {
  isListening: boolean;
  /** `/api/info`: the version it names, or an HTTP status. */
  info: string | number;
  /** `/api/session/active`: the running sessions' count, or an HTTP status when the call fails. */
  activeSessions: number | 'failing';
  /** `/api/experimental/job`: how long ago its commands began; default: it has none. */
  commandAgesMs?: number[];
}

/** The server of an earlier bot: a process of its own that answers `/api/info` and `/api/session/active` as told over IPC. */
const decoyScript = `
import http from 'node:http';
const port = Number(process.argv[2]);
let state = JSON.parse(process.argv[3]);
const server = http.createServer((request, response) => {
  process.send({ path: request.url });
  const answer = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
  if (request.url === '/api/info') return typeof state.info === 'number' ? answer(state.info, {}) : answer(200, { version: state.info });
  if (request.url === '/api/session/active') {
    if (state.activeSessions === 'failing') return answer(500, { message: 'busy' });
    return answer(200, { data: Object.fromEntries(Array.from({ length: state.activeSessions }, (_, index) => ['ses_' + index, { type: 'running' }])) });
  }
  if (request.url === '/api/experimental/job') {
    return answer(200, { data: (state.commandAgesMs ?? []).map((ageMs, index) => ({ id: 'job_' + index, sessionID: 'ses_0', kind: 'shell', status: 'running', time: { started: Date.now() - ageMs } })) });
  }
  answer(404, {});
});
const apply = () => { if (state.isListening && !server.listening) server.listen(port, '127.0.0.1'); };
process.on('message', (next) => { state = next; apply(); process.send({ path: 'told' }); });
process.on('disconnect', () => process.exit(0));
apply();
process.send({ path: 'started' });
`;

describe('the server an earlier bot left', () => {
  const pollMs = 20;
  const waitTimeoutMs = 20_000;
  /** The settings of a bot with its skills off and a person with no config of their own, for the data dir it is started on. */
  const getCurrentConfigHash = (dataDirectory: string) => createHash('sha256')
    .update(buildOpenCodeV2ConfigContent(getOpenCodePluginDirectory(dataDirectory), null))
    .update(planOpenCodeV2UserConfig(getOpenCodeV2Store(dataDirectory), { HOME: makeFolder() }, []).fingerprint)
    .digest('hex');
  const cleanups: Array<() => void> = [];
  after(() => {
    for (const cleanup of cleanups) cleanup();
  });

  async function waitFor(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + waitTimeoutMs;
    while (!check()) {
      assert.ok(Date.now() < deadline, `timed out waiting: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /** Start the decoy and record it as the store's server; `isOwnGroup: false` makes it one the bot's kill cannot reach. */
  async function startDecoy(
    initial: DecoyState,
    { record: recordChange = {}, isPasswordSaved = true, isOwnGroup = true }: { record?: Partial<OpenCodeV2ServerRecord>; isPasswordSaved?: boolean; isOwnGroup?: boolean } = {},
  ) {
    const dataDirectory = makeFolder();
    const script = path.join(dataDirectory, 'decoy.mjs');
    fs.writeFileSync(script, decoyScript);
    const port = await reserveLoopbackPort();
    const child = fork(script, [port.toString(), JSON.stringify(initial)], { detached: isOwnGroup, execArgv: [], stdio: 'ignore' });
    cleanups.push(() => child.kill('SIGKILL'));
    const paths: string[] = [];
    const countRequests = (requestPath: string) => paths.filter((entry) => entry === requestPath).length;
    child.on('message', (message: { path: string }) => paths.push(message.path));
    await waitFor(() => paths.includes('started'), 'the decoy runs');
    const identity = getProcessIdentity(child.pid ?? 0);
    assert.ok(identity);
    const store = getOpenCodeV2Store(dataDirectory);
    fs.mkdirSync(store.root, { recursive: true });
    const record: OpenCodeV2ServerRecord = { ...identity, port, pin: pinnedOpenCodeV2Version, configHash: getCurrentConfigHash(dataDirectory), ...recordChange };
    fs.writeFileSync(store.recordFile, JSON.stringify(record));
    if (isPasswordSaved) fs.writeFileSync(store.passwordFile, 'pw');
    return {
      dataDirectory,
      port,
      child,
      setState: async (next: DecoyState) => {
        const toldBefore = countRequests('told');
        child.send(next);
        await waitFor(() => countRequests('told') > toldBefore, 'the decoy is told');
      },
      countRequests,
      checkIsAlive: () => checkIsProcessIdentityCurrent(record),
    };
  }

  /** The bot after its restart: no binary to start another server with, so a replacement ends as «not installed». */
  function createBot(dataDirectory: string, timings: OpenCodeV2ServerOptions['timings'] = {}, options: Partial<OpenCodeV2ServerOptions> = {}): OpenCodeV2Server {
    const bot = createOpenCodeV2Server({ dataDirectory, env: { HOME: makeFolder() }, checkAreBotSkillsEnabled: () => false, timings, ...options });
    cleanups.push(() => bot.close());
    return bot;
  }

  const answering: DecoyState = { isListening: true, info: pinnedOpenCodeV2Version, activeSessions: 0 };

  test('one that gives no answer at first (its port closed, then too busy) is waited for and adopted, the same process', async () => {
    const decoy = await startDecoy({ ...answering, isListening: false });
    const adopted = createBot(decoy.dataDirectory).ensure();
    adopted.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(decoy.checkIsAlive(), true, 'a closed port is no reason to stop it');
    await decoy.setState({ ...answering, info: 503 });
    await waitFor(() => decoy.countRequests('/api/info') > 0, 'a check met the busy server');
    await decoy.setState(answering);
    assert.equal((await adopted).baseUrl, `http://127.0.0.1:${decoy.port}`);
    assert.equal(decoy.checkIsAlive(), true, 'its running turns are not lost');
  });

  test('one that stays silent to the end of the budget is an unavailable server, and is left running', async () => {
    const decoy = await startDecoy({ ...answering, isListening: false });
    const bot = createBot(decoy.dataDirectory, { readyTimeoutMs: 500 });
    bot.setRestartRetryBudgetMs(1_000, [100, 100]);
    await assert.rejects(bot.ensure(), unavailable(/is running but gives no answer/));
    assert.equal(decoy.checkIsAlive(), true);
    // The next message finds it again.
    await decoy.setState(answering);
    assert.equal((await bot.ensure()).baseUrl, `http://127.0.0.1:${decoy.port}`);
  });

  test('one that will never do is stopped: another release, a refused password, another pin, no password', async () => {
    const cases: Array<[string, Parameters<typeof startDecoy>]> = [
      ['another release', [{ ...answering, info: '9.9.9' }]],
      ['a refused password', [{ ...answering, info: 401 }]],
      ['another pin', [answering, { record: { pin: '2.4.0' } }]],
      ['no password', [answering, { isPasswordSaved: false }]],
    ];
    for (const [label, decoyArguments] of cases) {
      const decoy = await startDecoy(...decoyArguments);
      await assert.rejects(createBot(decoy.dataDirectory).ensure(), unavailable(/is not installed/), label);
      assert.equal(decoy.checkIsAlive(), false, label);
    }
  });

  test('one that dies is reported once, also when a caller meets it before the watch does', async () => {
    const decoy = await startDecoy(answering);
    let crashCount = 0;
    const bot = createOpenCodeV2Server({
      dataDirectory: decoy.dataDirectory,
      env: { HOME: makeFolder() },
      checkAreBotSkillsEnabled: () => false,
      // Far off: the callers below find the death first, as the event stream's reconnect does.
      timings: { crashCheckIntervalMs: 60_000 },
      onCrash: () => {
        crashCount += 1;
      },
    });
    cleanups.push(() => bot.close());
    await bot.ensure();
    decoy.child.kill('SIGKILL');
    await waitFor(() => !decoy.checkIsAlive(), 'the server is gone');
    await Promise.allSettled([bot.ensure(), bot.ensure()]);
    await Promise.allSettled([bot.ensure()]);
    assert.equal(crashCount, 1);
  });

  test('one that dies while it is waited for is replaced at once', async () => {
    const decoy = await startDecoy({ ...answering, isListening: false });
    const started = createBot(decoy.dataDirectory).ensure();
    started.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    decoy.child.kill('SIGKILL');
    await assert.rejects(started, unavailable(/is not installed/));
  });

  test('other settings: kept while it cannot tell whether a session runs in it, and looked at again until it can', async () => {
    const busy: DecoyState = { ...answering, activeSessions: 'failing' };
    const decoy = await startDecoy(busy, { record: { configHash: 'other-settings' } });
    const bot = createBot(decoy.dataDirectory, { recheckDelayMs: 100 });
    bot.setRestartRetryBudgetMs(0);
    await bot.ensure();
    const looksBefore = decoy.countRequests('/api/session/active');
    await bot.replaceMislaunched();
    await waitFor(() => decoy.countRequests('/api/session/active') >= looksBefore + 3, 'looked again after a failed look');
    assert.equal(decoy.checkIsAlive(), true);

    await decoy.setState(answering);
    await waitFor(() => !decoy.checkIsAlive(), 'replaced once it is idle');
  });

  test('other settings: kept while a background command runs, of a conversation that sleeps too; one that runs for hours holds nothing up', async () => {
    const minuteMs = 60_000;
    const startedAt = Date.now() - pendingWorkHoldDefaultMs - 60 * minuteMs;
    const decoy = await startDecoy({ ...answering, commandAgesMs: [minuteMs] }, { record: { configHash: 'other-settings', startedAt } });
    const bot = createBot(decoy.dataDirectory, { recheckDelayMs: 100 });
    bot.setRestartRetryBudgetMs(0);
    await bot.ensure();
    assert.equal(await bot.checkIsIdle(), false);
    await decoy.setState({ ...answering, commandAgesMs: [pendingWorkHoldDefaultMs + 30 * minuteMs] });
    assert.equal(await bot.checkIsIdle(), true);
    await bot.replaceMislaunched();
    await waitFor(() => !decoy.checkIsAlive(), 'replaced');
  });

  test('a command that died with a former server counts as none, however short ago it began', async () => {
    const decoy = await startDecoy({ ...answering, commandAgesMs: [60_000] }, { record: { startedAt: Date.now() - 30_000 } });
    const bot = createBot(decoy.dataDirectory);
    await bot.ensure();
    assert.equal(await bot.checkIsIdle(), true);
  });

  test('other settings of a Claude Agent account while work runs: the server and the launcher it uses stay on the Claude account it was started on', async () => {
    const decoy = await startDecoy({ ...answering, activeSessions: 1 }, { record: { configHash: 'other-settings', claudeAccount: 'former' } });
    const chosen = { name: 'chosen', configDir: '/chosen', claudePath: '/bin/false' };
    const bot = createBot(decoy.dataDirectory, {}, { readClaudeAgentTarget: () => chosen });
    const { launcherPath } = planClaudeAgentLaunch(getOpenCodeV2Store(decoy.dataDirectory), chosen, {});
    fs.writeFileSync(launcherPath, 'of the former one');
    await bot.ensure();
    await bot.replaceMislaunched();
    assert.deepEqual([bot.getClaudeAccount(), await bot.checkIsIdle(), decoy.checkIsAlive()], ['former', false, true]);
    assert.equal(fs.readFileSync(launcherPath, 'utf8'), 'of the former one');
  });

  test('one that cannot be stopped: the boot step still ends, and a call made meanwhile is told the server is unavailable', async () => {
    const stale = { record: { configHash: 'other-settings' }, isOwnGroup: false };
    const decoy = await startDecoy({ ...answering, activeSessions: 1 }, stale);
    const bot = createBot(decoy.dataDirectory, { stopGraceMs: 300 });
    bot.setRestartRetryBudgetMs(0);
    await bot.ensure();
    await decoy.setState(answering);
    const replaced = bot.replaceMislaunched();
    let failure: unknown;
    await waitFor(() => {
      bot.ensure().catch((error: unknown) => { failure ??= error; });
      return failure !== undefined;
    }, 'a call that met the replacement');
    assert.ok(failure instanceof AgentBackendUnavailableError, String(failure));
    assert.match(failure.message, /did not stop/);
    await replaced;
  });
});
