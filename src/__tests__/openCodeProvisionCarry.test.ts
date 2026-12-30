/**
 * @description Carrying OpenCode 1's named accounts and API keys over to OpenCode 2 (TGC-90 part 1, VERIFICATION 9 and 10):
 * the accounts on real folders, the keys against the stand-in OpenCode 2 server. `XDG_DATA_HOME` points into the test's own
 * folder, so no real sign-in is ever read.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { carryOpenCodeAccounts, listOpenCodeAccountConflicts } from '../opencodeProvision/carryAccounts';
import { carryOpenCodeKey, listOpenCodeKeysToCarry, listOpenCodeSignInFirstProviders } from '../opencodeProvision/carryKeys';
import { writeOpenCodeV2Activation } from '../opencodeProvision/activationFile';
import { OpenCodeV2Client } from '../openCodeV2/client';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { planOpenCodeV2UserConfig } from '../openCodeV2/userConfig';
import { getOpenCodeProfile, readOpenCodeV2Profiles } from '../utils/openCodeProfiles';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';

const password = 'fake-password';
const namedKey = 'sk-test-named-key';
const defaultKey = 'sk-test-default-key';

let root: string;
let dataDirectory: string;
let dataHome: string;
let previousDataHome: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-carry-'));
  dataDirectory = path.join(root, 'data');
  dataHome = path.join(root, 'xdg-data');
  fs.mkdirSync(dataDirectory);
  previousDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataHome;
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

function getV1Folder(id: string): string {
  return path.join(dataDirectory, 'opencode-profiles', id);
}

function writeV1Account(id: string, provider: string, label: string, auth?: Record<string, unknown>): void {
  writeFile(path.join(getV1Folder(id), 'provider'), provider);
  writeFile(path.join(getV1Folder(id), 'label'), label);
  if (auth) writeFile(path.join(getV1Folder(id), 'opencode', 'auth.json'), JSON.stringify(auth));
}

function writeDefaultAuth(content: string | Record<string, unknown>): void {
  writeFile(path.join(dataHome, 'opencode', 'auth.json'), typeof content === 'string' ? content : JSON.stringify(content));
}

function getV2DataHome(id: string): string {
  return path.join(dataDirectory, 'opencode2', 'stores', id, 'data');
}

function writeV2Account(id: string, provider: string, label: string): void {
  writeFile(path.join(getV2DataHome(id), 'provider'), provider);
  writeFile(path.join(getV2DataHome(id), 'label'), label);
}

function listV2Accounts(): Array<{ id: string; provider: string; label: string }> {
  return readOpenCodeV2Profiles(dataDirectory).profiles
    .map(({ id, provider, label }) => ({ id, provider, label }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

/** Every file of OpenCode 1 with its content and time: nothing of this may change. */
function readV1Files(): Array<[string, string, number]> {
  return [path.join(dataDirectory, 'opencode-profiles'), dataHome].flatMap((folder) => (fs.existsSync(folder)
    ? fs.readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry): [string, string, number] => {
        const file = path.join(entry.parentPath, entry.name);
        return [file, fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs];
      })
      .sort(([left], [right]) => left.localeCompare(right))
    : []));
}

describe('accounts carried to OpenCode 2', () => {
  it('gives every OpenCode 1 account one of the same id, name and provider, and writes nothing of OpenCode 1', () => {
    writeV1Account('work', 'openai', 'Work');
    writeV1Account('router', 'openrouter', 'Router key', { openrouter: { type: 'api', key: namedKey } });
    const before = readV1Files();

    assert.deepEqual(carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] }), { carriedAccounts: ['router', 'work'] });

    assert.deepEqual(listV2Accounts(), [
      { id: 'router', provider: 'openrouter', label: 'Router key' },
      { id: 'work', provider: 'openai', label: 'Work' },
    ]);
    assert.deepEqual(readV1Files(), before);
    // What every reader of the bot sees once OpenCode 2 runs.
    writeOpenCodeV2Activation(dataDirectory, { switchId: 'switch-1', signInFirst: [] });
    assert.equal(getOpenCodeProfile(dataDirectory, 'work')?.dataHome, getV2DataHome('work'));
  });

  it('finishes a half-made account and can be run again', () => {
    writeV1Account('work', 'openai', 'Work');
    writeV1Account('router', 'openrouter', 'Router');
    writeFile(path.join(getV2DataHome('work'), 'provider'), 'openai');
    fs.mkdirSync(path.join(dataDirectory, 'opencode2', 'stores', 'router'), { recursive: true });

    const first = carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] });
    const second = carryOpenCodeAccounts({ dataDirectory, carriedAccounts: first.carriedAccounts });

    assert.deepEqual(second, first);
    assert.deepEqual(listV2Accounts(), [
      { id: 'router', provider: 'openrouter', label: 'Router' },
      { id: 'work', provider: 'openai', label: 'Work' },
    ]);
  });

  it('on a later switch follows OpenCode 1 for what it carried and keeps what was made on OpenCode 2', () => {
    writeV1Account('renamed', 'openai', 'Old name');
    writeV1Account('removed', 'openai', 'Goes away');
    const { carriedAccounts } = carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] });
    writeFile(path.join(getV2DataHome('removed'), 'opencode', 'kept-store-file'), 'x');
    writeV2Account('only-new', 'anthropic', 'Made on OpenCode 2');
    // Back on OpenCode 1: one renamed, one removed (its folder stays without a name), one added.
    writeFile(path.join(getV1Folder('renamed'), 'label'), 'New name');
    fs.rmSync(path.join(getV1Folder('removed'), 'label'));
    writeV1Account('added', 'openrouter', 'Added later');

    assert.deepEqual(carryOpenCodeAccounts({ dataDirectory, carriedAccounts }), { carriedAccounts: ['added', 'renamed'] });

    assert.deepEqual(listV2Accounts(), [
      { id: 'added', provider: 'openrouter', label: 'Added later' },
      { id: 'only-new', provider: 'anthropic', label: 'Made on OpenCode 2' },
      { id: 'renamed', provider: 'openai', label: 'New name' },
    ]);
    assert.ok(fs.existsSync(path.join(getV2DataHome('removed'), 'opencode', 'kept-store-file')), 'the store of the removed account stays');
  });

  it('takes an account OpenCode 2 already has under the id and provider for the same one', () => {
    writeV1Account('work', 'openai', 'Name on OpenCode 1');
    writeV2Account('work', 'openai', 'Name on OpenCode 2');

    assert.deepEqual(listOpenCodeAccountConflicts(dataDirectory), []);
    carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] });

    assert.deepEqual(listV2Accounts(), [{ id: 'work', provider: 'openai', label: 'Name on OpenCode 1' }]);
  });

  it('names an id that means another provider on OpenCode 2, and changes nothing', () => {
    writeV1Account('aaa', 'openai', 'First');
    writeV1Account('work', 'openai', 'Work');
    writeV2Account('work', 'anthropic', 'Claude work');

    assert.deepEqual(listOpenCodeAccountConflicts(dataDirectory), [{ id: 'work', label: 'Work', provider: 'openai', openCodeV2Provider: 'anthropic' }]);
    assert.throws(() => carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] }), /«Work».*anthropic/);

    assert.deepEqual(listV2Accounts(), [{ id: 'work', provider: 'anthropic', label: 'Claude work' }]);
  });

  it('fails on a folder of OpenCode 1 that cannot be read, taking nothing for removed', () => {
    writeV1Account('work', 'openai', 'Work');
    writeV1Account('other', 'openai', 'Other');
    const { carriedAccounts } = carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] });
    fs.rmSync(path.join(getV1Folder('work'), 'label'));
    fs.mkdirSync(path.join(getV1Folder('work'), 'label'));
    writeFile(path.join(getV1Folder('other'), 'label'), 'Renamed');

    assert.throws(() => carryOpenCodeAccounts({ dataDirectory, carriedAccounts }), /work/);

    assert.deepEqual(listV2Accounts(), [
      { id: 'other', provider: 'openai', label: 'Other' },
      { id: 'work', provider: 'openai', label: 'Work' },
    ]);
  });

  it('fails when an account cannot be written', () => {
    writeV1Account('work', 'openai', 'Work');
    writeFile(path.join(dataDirectory, 'opencode2', 'stores', 'work'), 'a file where the folder goes');

    assert.throws(() => carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] }));
  });

  it('has nothing to do without accounts', () => {
    assert.deepEqual(carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] }), { carriedAccounts: [] });
  });
});

describe('the keys to carry', () => {
  it('are the API keys of the login that is no account and of each account, each for its own provider', () => {
    writeDefaultAuth({ openai: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 }, openrouter: { type: 'api', key: defaultKey } });
    writeV1Account('keyed', 'openrouter', 'Keyed', { openrouter: { type: 'api', key: namedKey }, fakeai: { type: 'api', key: 'sk-test-stray' } });
    writeV1Account('signed-in', 'openai', 'Browser', { openai: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 } });
    writeV1Account('empty', 'openai', 'Never signed in');
    writeV1Account('other-only', 'openai', 'Holds a key of another provider', { fakeai: { type: 'api', key: 'sk-test-stray' } });

    assert.deepEqual(listOpenCodeKeysToCarry(dataDirectory), [
      { account: null, provider: 'openrouter' },
      { account: 'keyed', provider: 'openrouter' },
    ]);
  });

  it('are none where nobody signed in', () => {
    assert.deepEqual(listOpenCodeKeysToCarry(dataDirectory), []);
    assert.deepEqual(listOpenCodeSignInFirstProviders(), []);
  });

  it('are not guessed from a sign-in file that cannot be read, and its text is not quoted', () => {
    writeDefaultAuth(`{"openrouter":{"type":"api","key":"${defaultKey}"`);

    for (const read of [() => listOpenCodeKeysToCarry(dataDirectory), () => listOpenCodeSignInFirstProviders()]) {
      assert.throws(read, (error: Error) => error.message.includes('auth.json') && !error.message.includes(defaultKey));
    }
  });

  it('name every provider with any login of its own as signed in first, so no other key pays meanwhile', () => {
    writeDefaultAuth({
      openai: { type: 'oauth', access: 'a', refresh: 'r', expires: 1 },
      openrouter: { type: 'api', key: defaultKey },
      'https://proxy.example.test': { type: 'wellknown', key: 'X', token: 'y' },
    });
    const personConfig = path.join(root, 'config');
    writeFile(path.join(personConfig, 'opencode.json'), JSON.stringify({ provider: { openai: { options: { apiKey: 'sk-test-config-key' } } } }));

    const signInFirst = listOpenCodeSignInFirstProviders();
    assert.deepEqual(signInFirst, ['openai', 'openrouter']);

    // What a server started with this list gets of the person's other keys.
    const plan = planOpenCodeV2UserConfig(
      getOpenCodeV2Store(dataDirectory),
      { OPENCODE_CONFIG_DIR: personConfig, OPENAI_API_KEY: 'sk-test-env-key', OPENROUTER_API_KEY: 'sk-test-env-key', HOME: root },
      signInFirst,
    );
    assert.deepEqual(plan.keyVariables, {});
    assert.ok(plan.files.some((file) => file.content !== null), 'the config is copied');
    assert.ok(plan.files.every((file) => file.content === null || !file.content.includes('sk-test-config-key')));
  });
});

describe('storing a key on OpenCode 2', () => {
  let fake: FakeOpenCodeV2Server;

  beforeEach(async () => {
    // The folder of each store a call names: a started server has made it.
    for (const store of ['default', 'keyed', 'gone']) fs.mkdirSync(path.join(getOpenCodeV2Store(dataDirectory, store).config, 'opencode'), { recursive: true });
    fake = await startFakeOpenCodeV2Server({ password, isSigningIn: true, models: [{ providerID: 'opencode', id: 'free' }] });
  });

  afterEach(async () => {
    await fake.close();
  });

  const getClient = () => new OpenCodeV2Client({ baseUrl: fake.url, password });
  const listKeyCalls = () => fake.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/connect/key'));

  it('stores the key OpenCode 1 holds at that moment under the account name, once', async () => {
    writeV1Account('keyed', 'fakeai', 'Keyed', { fakeai: { type: 'api', key: 'sk-test-before' } });
    carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] });
    writeFile(path.join(getV1Folder('keyed'), 'opencode', 'auth.json'), JSON.stringify({ fakeai: { type: 'api', key: namedKey } }));
    const before = readV1Files();
    const key = { account: 'keyed', provider: 'fakeai' };

    assert.equal(await carryOpenCodeKey({ dataDirectory, client: getClient(), key }), 'stored');
    assert.equal(await carryOpenCodeKey({ dataDirectory, client: getClient(), key }), 'hasLogin');

    assert.deepEqual(listKeyCalls().map((request) => [request.path, request.body]), [
      ['/api/integration/fakeai/connect/key', { key: namedKey, label: 'Keyed' }],
    ]);
    assert.deepEqual(readV1Files(), before);
  });

  it('stores the key of the login that is no account under its provider name', async () => {
    writeDefaultAuth({ fakeai: { type: 'api', key: defaultKey } });

    assert.equal(await carryOpenCodeKey({ dataDirectory, client: getClient(), key: { account: null, provider: 'fakeai' } }), 'stored');

    assert.deepEqual(listKeyCalls().map((request) => request.body), [{ key: defaultKey, label: 'fakeai' }]);
  });

  it('leaves the sign-in a person made on OpenCode 2 in use', async () => {
    writeDefaultAuth({ fakeai: { type: 'api', key: defaultKey } });
    fake.signIns.addLogin('', 'fakeai', 'fake-oauth');

    assert.equal(await carryOpenCodeKey({ dataDirectory, client: getClient(), key: { account: null, provider: 'fakeai' } }), 'hasLogin');

    assert.deepEqual(listKeyCalls(), []);
  });

  it('is over with a provider that takes no key, a key that is gone and an account that is gone', async () => {
    writeDefaultAuth({ 'claude-agent': { type: 'api', key: defaultKey } });
    writeV1Account('gone', 'fakeai', 'Gone', { fakeai: { type: 'api', key: namedKey } });

    assert.equal(await carryOpenCodeKey({ dataDirectory, client: getClient(), key: { account: null, provider: 'claude-agent' } }), 'noKeyWay');
    assert.equal(await carryOpenCodeKey({ dataDirectory, client: getClient(), key: { account: null, provider: 'fakeai' } }), 'noKey');
    // Removed on OpenCode 2 before its key was tried.
    assert.equal(await carryOpenCodeKey({ dataDirectory, client: getClient(), key: { account: 'gone', provider: 'fakeai' } }), 'noKey');

    assert.deepEqual(listKeyCalls(), []);
  });

  it('keeps the key for later when its account folder cannot be read', async () => {
    writeV1Account('keyed', 'fakeai', 'Keyed', { fakeai: { type: 'api', key: namedKey } });
    carryOpenCodeAccounts({ dataDirectory, carriedAccounts: [] });
    fs.rmSync(path.join(getV1Folder('keyed'), 'label'));
    fs.mkdirSync(path.join(getV1Folder('keyed'), 'label'));

    await assert.rejects(carryOpenCodeKey({ dataDirectory, client: getClient(), key: { account: 'keyed', provider: 'fakeai' } }), /keyed/);

    assert.deepEqual(listKeyCalls(), []);
  });

  it('keeps the key for later when the server does not answer, without quoting it', async () => {
    writeDefaultAuth({ fakeai: { type: 'api', key: defaultKey } });
    const client = new OpenCodeV2Client({
      baseUrl: fake.url,
      password,
      fetch: (input, init) => (init?.method === 'POST' ? Promise.reject(new Error(`refused: ${String(init.body)}`)) : fetch(input, init)),
    });

    await assert.rejects(carryOpenCodeKey({ dataDirectory, client, key: { account: null, provider: 'fakeai' } }), (error: Error) =>
      !error.message.includes(defaultKey));
  });
});
