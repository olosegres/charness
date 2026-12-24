/**
 * @description What the bot's OpenCode 2 server side decides before and without the binary (`openCodeV2/openCodeV2Server.ts`):
 * the environment the server is started with, the refusals (a store inside an OpenCode 1 folder, another instance's data dir, no
 * binary), and an operator's own server (`externalUrl`): only checked, never started, each wrong one told apart. With the real
 * binary: `openCodeV2Harness/openCodeV2ServerLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentBackendUnavailableError } from '../adapters/backendUnavailableError';
import { clearHeldDataDirCache } from '../dataDirFs';
import {
  assertStoreOutsideOpenCodeV1Homes,
  buildOpenCodeV2ServerEnvironment,
  createOpenCodeV2Server,
  getOpenCodeV2Store,
  OpenCodeV2ServerRefusedError,
} from '../openCodeV2/openCodeV2Server';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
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
  }, store, 'pw', '{"update":"disable"}');

  test('keeps what the agent\'s tools need; every OpenCode, XDG home and provider key of the bot is gone', () => {
    assert.equal(environment.PATH, '/usr/bin');
    assert.equal(environment.HOME, '/home/user');
    assert.equal(environment.GH_TOKEN, 'kept');
    assert.equal(environment.XDG_RUNTIME_DIR, '/run/user/1');
    for (const name of ['OPENCODE_CONFIG_DIR', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_URL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'TELEGRAM_BOT_TOKEN']) {
      assert.equal(environment[name], undefined, name);
    }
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

  test('no binary at the managed path', async () => {
    const server = createOpenCodeV2Server({ dataDirectory: makeFolder(), env: { HOME: makeFolder() } });
    await assert.rejects(server.ensure(), unavailable(new RegExp(`OpenCode ${pinnedOpenCodeV2Version} is not installed`)));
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
