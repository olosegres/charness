/**
 * @description OpenCode 1's accounts and API keys carried to OpenCode 2 on the REAL pinned binary (TGC-90 part 1,
 * VERIFICATION 9 and 10): each key is stored once on the server of its account's store, the bot reads the account as signed in,
 * and a turn pays with that key although the person's environment and config name another one of the same provider. No file of
 * OpenCode 1 changes.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createOpenCodeV2Server, type OpenCodeV2Connection, type OpenCodeV2Server } from '../../openCodeV2/openCodeV2Server';
import { defaultOpenCodeV2StoreName, getOpenCodeV2Store } from '../../openCodeV2/storePaths';
import { writeOpenCodeV2Activation } from '../../opencodeProvision/activationFile';
import { carryOpenCodeAccounts } from '../../opencodeProvision/carryAccounts';
import { carryOpenCodeKey, listOpenCodeKeysToCarry, listOpenCodeSignInFirstProviders } from '../../opencodeProvision/carryKeys';
import { createOpenCodeMessageId } from '../../utils/openCodeMessageId';
import { checkIsOpenCodeProfileSignedIn, getOpenCodeProfile } from '../../utils/openCodeProfiles';
import { readOpenCodeLogins } from '../../utils/openCodeStoreCredentials';
import { getTurnClearance } from '../turnClearance';
import { resolveOpenCodeV2Binary } from './binary';
import { installBotServerBinary } from './botServerBinary';
import { getEventSessionId, openEventStream } from './eventStream';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';
import { killUntilGone, listProcessesWithEnvironmentEntry, writeConfig } from './server';
import { getSummaryProviderConfig, summaryMainModelId, summaryProviderId } from './summaryProvider';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const defaultKey = 'sk-test-carried-default';
const workKey = 'sk-test-carried-work';
const environmentKey = 'sk-test-environment';

describe('accounts and keys carried to OpenCode 2, on the real binary', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let root: string;
  let dataDirectory: string;
  let project: string;
  let model: ScriptedModelServer;
  let previousDataHome: string | undefined;
  let v1Files: Record<string, string>;
  const storeNames = [defaultOpenCodeV2StoreName, 'work'];
  const servers = new Map<string, OpenCodeV2Server>();
  const connections = new Map<string, OpenCodeV2Connection>();

  const readContents = (): Record<string, string> => Object.fromEntries(Object.keys(v1Files).map((file) => [file, `${fs.readFileSync(file, 'utf8')} ${fs.statSync(file).mtimeMs}`]));

  /** The key a turn on `connection` paid with. */
  async function runTurn(connection: OpenCodeV2Connection): Promise<string | undefined> {
    const session = await connection.client.createSession({ directory: project, model: { providerID: summaryProviderId, id: summaryMainModelId } });
    const events = await openEventStream(connection.baseUrl, `Basic ${Buffer.from(`opencode:${connection.password}`).toString('base64')}`);
    const firstRequest = model.requests.length;
    try {
      model.enqueue({ kind: 'text', text: 'answer' });
      await connection.client.prompt(session.id, { id: createOpenCodeMessageId(null), text: 'hello', clearance: await getTurnClearance() });
      await events.waitFor((event) => event.type === 'session.execution.succeeded' && getEventSessionId(event) === session.id, { fromIndex: 0, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    } finally {
      events.close();
    }
    return model.requests.slice(firstRequest).find((request) => request.kind === 'primary')?.headers.authorization;
  }

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-carry-')));
    dataDirectory = path.join(root, 'bot-data');
    const home = path.join(root, 'home');
    project = path.join(root, 'project');
    fs.mkdirSync(project);
    const contents: Record<string, string> = {
      [path.join(home, '.local/share/opencode/auth.json')]: JSON.stringify({ openai: { type: 'api', key: defaultKey } }),
      [path.join(dataDirectory, 'opencode-profiles/work/provider')]: 'openai',
      [path.join(dataDirectory, 'opencode-profiles/work/label')]: 'Work',
      [path.join(dataDirectory, 'opencode-profiles/work/opencode/auth.json')]: JSON.stringify({ openai: { type: 'api', key: workKey } }),
    };
    for (const [file, content] of Object.entries(contents)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    v1Files = contents;
    previousDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = path.join(home, '.local/share');

    model = await startScriptedModel();
    // The person's config and environment both name another key of the same provider.
    writeConfig(path.join(home, '.config'), model.baseUrl, { config: { providers: getSummaryProviderConfig(model.baseUrl) } });
    const environment = { PATH: process.env.PATH, HOME: home, OPENAI_API_KEY: environmentKey };
    const signInFirst = listOpenCodeSignInFirstProviders();
    writeOpenCodeV2Activation(dataDirectory, { switchId: 'live-switch', signInFirst });
    carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] });
    installBotServerBinary(dataDirectory, binary.binaryPath);
    for (const storeName of storeNames) {
      const withheldProviders = storeName === defaultOpenCodeV2StoreName ? signInFirst : ['openai'];
      servers.set(storeName, createOpenCodeV2Server({ dataDirectory, storeName, env: environment, withheldProviders }));
    }
    await Promise.all([...servers].map(async ([storeName, server]) => connections.set(storeName, await server.ensure())));
  });

  after(async () => {
    for (const server of servers.values()) await server.stop();
    for (const storeName of storeNames) {
      await killUntilGone(() => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(dataDirectory, storeName).data}`), 5_000);
    }
    await model?.close();
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previousDataHome;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('each key is stored once, the account reads as signed in, and a turn pays with that key', async () => {
    const before = readContents();
    const keys = listOpenCodeKeysToCarry(dataDirectory);
    assert.deepEqual(keys, [{ account: null, provider: 'openai' }, { account: 'work', provider: 'openai' }]);

    for (const key of keys) {
      const connection = connections.get(key.account ?? defaultOpenCodeV2StoreName);
      assert.ok(connection);
      assert.equal(await carryOpenCodeKey({ dataDirectory, client: connection.client, key }), 'stored');
      assert.equal(await carryOpenCodeKey({ dataDirectory, client: connection.client, key }), 'hasLogin');
    }

    const work = getOpenCodeProfile(dataDirectory, 'work');
    assert.ok(work);
    assert.equal(work.label, 'Work');
    assert.equal(checkIsOpenCodeProfileSignedIn(work), true);
    for (const dataHome of [work.dataHome, getOpenCodeV2Store(dataDirectory).data]) {
      assert.equal(readOpenCodeLogins(dataHome).credentials?.openai?.kind, 'apiKey');
    }
    for (const [storeName, expected] of [[defaultOpenCodeV2StoreName, defaultKey], ['work', workKey]] as const) {
      const connection = connections.get(storeName);
      assert.ok(connection);
      assert.equal(await runTurn(connection), `Bearer ${expected}`, storeName);
    }
    assert.deepEqual(readContents(), before);
  });
});
