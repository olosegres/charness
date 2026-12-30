/**
 * `utils/openCodeProfiles.ts` — OpenCode accounts: named logins in their own folders (provider file, a folder from before
 * without one, rename, API-key sign-in, removal that keeps the workers' data, ids never reused), the listing of every
 * account (OpenCode's own store, providers enabled by the environment / config / nothing, named logins) in OpenCode's
 * order with ChatGPT email and plan, the name rules across Claude and OpenCode, and the usage of named logins kept in
 * the state store.
 */

/** Test case: N/A; Charness has no Jira tracker. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { getOpenCodeAuthFilePath } from '../utils/openCodeAuthLogin';
import { checkClaudeProfileLabel } from '../utils/claudeProfileLabels';
import {
  checkIsOpenCodeAccountMetered,
  checkIsOpenCodeProfileSignedIn,
  checkIsOpenCodeStoreLoginBeingAdded,
  createOpenCodeProfile,
  createOpenCodeWorkerAccounts,
  deriveOpenCodeProfileId,
  getOpenCodeAccountNameEntries,
  getOpenCodeProfile,
  getOpenCodeProfileEnv,
  listOpenCodeProviderKeyVariables,
  listOpenCodeAccounts,
  readOpenCodeAccounts,
  readOpenCodeStoreUsageCredentials,
  listOpenCodeProfiles,
  readOpenCodeProfiles,
  removeOpenCodeProfile,
  renameOpenCodeProfile,
  writeOpenCodeProfileApiKey,
  type OpenCodeAccountUsageRecord,
} from '../utils/openCodeProfiles';
import { parseOpenCodeProviderCatalog } from '../utils/openCodeProviderCatalog';
import { mergeClaudeUsageSnapshot } from '../utils/claudeUsage';
import { buildLimitNoteText } from '../limitNotes/plan';
import { buildClaudeProfilesCreditReport } from '../utils/claudeProfileUsageViews';
import { createBotFunctions } from './botSource';
import { checkIsRecord } from '../utils/checkIsRecord';
import { createOpenCodeUsagePoller, fetchChatGptUsage, getOpenCodeLoginKey, type OpenCodeProviderUsageRecord, type OpenCodeUsageReader } from '../utils/openCodeUsage';

function createTempDirectory(context: { after: (fn: () => void) => void }, prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeAuth(dataHome: string, auth: Record<string, unknown>): void {
  const authFile = getOpenCodeAuthFilePath({ XDG_DATA_HOME: dataHome });
  fs.mkdirSync(path.dirname(authFile), { recursive: true });
  fs.writeFileSync(authFile, JSON.stringify(auth));
}

function createFixtureChatGptToken(email: string, plan: string): string {
  const claims = { 'https://api.openai.com/profile': { email }, 'https://api.openai.com/auth': { chatgpt_plan_type: plan, chatgpt_account_id: `acc-${email}` } };
  return `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.secret-signature`;
}

const sqlite = process.getBuiltinModule('node:sqlite');
const needsSqlite = { skip: sqlite ? false : 'worker fixtures require node:sqlite' };

function writeWorkerLogin(root: string, id: string, value: object, active = 1): void {
  assert.ok(sqlite);
  const directory = path.join(root, id, 'data', 'opencode');
  fs.mkdirSync(directory, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(directory, 'opencode.db'));
  try {
    db.exec('CREATE TABLE credential (integration_id TEXT, active INTEGER, value TEXT)');
    db.prepare('INSERT INTO credential VALUES (?, ?, ?)').run('openai', active, JSON.stringify(value));
  } finally {
    db.close();
  }
}

function createWorkerPollers(directory: string, openai: OpenCodeUsageReader) {
  let store: OpenCodeProviderUsageRecord | undefined;
  const named: Record<string, OpenCodeAccountUsageRecord> = {};
  const accounts = createOpenCodeWorkerAccounts({
    getDataDir: () => directory, getDefaultEnv: () => ({ XDG_DATA_HOME: path.join(directory, 'store') }),
    getWorkerRoot: () => path.join(directory, 'workers'),
    getStoreUsage: () => store, saveStoreUsage: (_provider, record) => { store = record; }, getStoreLabels: () => ({}), getEnv: () => ({ XDG_CACHE_HOME: directory }),
    usageStore: { getAll: () => named, save: (id, record) => { named[id] = record; }, remove: id => { delete named[id]; } },
    readers: { openai },
  });
  const poller = createOpenCodeUsagePoller({
    readCredentials: accounts.readStoreUsageCredentials,
    getRecord: () => store, saveRecord: (_, record) => { store = record; }, readers: { openai },
  });
  async function refresh(signal?: AbortSignal) {
    await poller.refreshAll({ signal });
    await accounts.refreshAll({ signal });
    assert.doesNotMatch(JSON.stringify([accounts.getAccounts(), store, named]), /secret-signature/);
  }
  return { accounts, named, refresh };
}

test('OpenCode 2 worker logins replace expired Plus figures for the account list and worker report', needsSqlite, async (context) => {
  const directory = createTempDirectory(context, 'worker-limits-');
  const storeDataHome = path.join(directory, 'store');
  const work = createOpenCodeProfile(directory, 'work', 'Work', 'openai');
  const workerRoot = path.join(directory, 'workers');
  for (const [id, home] of [['default', storeDataHome], ['work', work.dataHome]]) {
    const email = `${id}@example.com`;
    writeAuth(home, { openai: { type: 'oauth', access: createFixtureChatGptToken(email, 'plus'), expires: 1 } });
    const plan = id === 'work' ? 'prolite' : 'pro';
    writeWorkerLogin(workerRoot, id, { type: 'oauth', access: createFixtureChatGptToken(email, plan), expires: Date.now() + 60000, metadata: { accountID: id } });
  }
  fs.writeFileSync(path.join(workerRoot, 'accounts.json'), JSON.stringify([{ id: 'default' }, { id: 'work' }]));
  const accountList = readOpenCodeAccounts({ dataDir: directory, storeDataHome, catalog: null, env: {}, storeLabels: {}, workerRoot });
  assert.deepEqual(accountList.accounts.map(account => account.plan), ['pro', 'Pro']);
  const openai: OpenCodeUsageReader = credential => fetchChatGptUsage(credential, {
    fetchImpl: async (_, { headers }) => {
      const id = headers['ChatGPT-Account-Id'];
      const valid = headers.Authorization === `Bearer ${createFixtureChatGptToken(`${id}@example.com`, id === 'work' ? 'prolite' : 'pro')}`;
      return { status: valid ? 200 : 401, json: async () => ({ rate_limit: {
        primary_window: { used_percent: 5 }, secondary_window: { used_percent: id === 'work' ? 23 : 42 },
      } }) };
    },
  });
  const { accounts, refresh } = createWorkerPollers(directory, openai);
  await refresh();
  assert.deepEqual(accounts.getAccounts().map(account => [account.plan, account.usage?.buckets.map(bucket => bucket.percent)]),
    [['pro', [5, 42]], ['Pro', [5, 23]]]);
  assert.equal(accounts.getNamedLoginUsage('work')?.buckets[1].percent, 23);
  assert.doesNotMatch(JSON.stringify(accountList), /secret-signature/);
});

test('a refused worker login retries V1 once and reports its identity, plan, usage and login key', needsSqlite, async context => {
  const directory = createTempDirectory(context, 'worker-refused-');
  const workerRoot = path.join(directory, 'workers');
  const storeDataHome = path.join(directory, 'store');
  const work = createOpenCodeProfile(directory, 'work', 'Work', 'openai');
  for (const [id, home] of [['default', storeDataHome], ['work', work.dataHome]]) {
    writeAuth(home, { openai: { type: 'oauth', access: createFixtureChatGptToken(`${id}@example.com`, 'plus'), accountId: id } });
    writeWorkerLogin(workerRoot, id, { type: 'oauth', access: createFixtureChatGptToken('other@example.com', 'prolite'), expires: Date.now() + 60000, metadata: { accountID: `worker-${id}` } });
  }
  fs.writeFileSync(path.join(workerRoot, 'accounts.json'), JSON.stringify([{ id: 'default' }, { id: 'work' }]));
  const calls: string[] = [];
  const controller = new AbortController();
  const openai: OpenCodeUsageReader = (credential, signal) => fetchChatGptUsage(credential, {
    signal, fetchImpl: async (_, { headers }) => {
      const id = headers['ChatGPT-Account-Id'];
      calls.push(signal === controller.signal ? id : 'wrong signal');
      const status = id === 'worker-default' ? 401 : id === 'worker-work' ? 403 : 200;
      return { status, json: async () => ({ rate_limit: { secondary_window: { used_percent: id === 'work' ? 11 : 22 } } }) };
    },
  });
  const { accounts, named, refresh } = createWorkerPollers(directory, openai);
  await refresh(controller.signal);
  assert.deepEqual(calls, ['worker-default', 'default', 'worker-work', 'work']);
  assert.deepEqual(accounts.getAccounts().map(account => [account.email, account.plan, account.usage?.buckets[0]?.percent]),
    [['default@example.com', 'plus', 22], ['work@example.com', 'plus', 11]]);
  assert.equal(named.work.loginKey, getOpenCodeLoginKey({ kind: 'subscription', accessToken: createFixtureChatGptToken('work@example.com', 'plus'), accountId: 'work', expiresAtMs: null }));
  assert.equal(accounts.getNamedLoginUsage('work')?.buckets[0].percent, 11);
  calls.length = 0;
  await refresh(controller.signal);
  assert.deepEqual(calls, ['default', 'work'], 'the refused token is bypassed');
  fs.renameSync(path.join(workerRoot, 'work'), path.join(workerRoot, 'old'));
  writeWorkerLogin(workerRoot, 'work', { type: 'oauth', access: createFixtureChatGptToken('renewed@example.com', 'prolite'), expires: Date.now() + 60000, metadata: { accountID: 'renewed' } });
  calls.length = 0;
  await refresh(controller.signal);
  assert.deepEqual(calls, ['default', 'renewed']);
  assert.deepEqual(accounts.readAccounts(null).accounts.map(account => account.plan), ['plus', 'Pro']);
});

test('a refusal for the usage limit marks a ChatGPT login used up until its reset while its figures cannot be read; a fresh reading ends it', async (context) => {
  const directory = createTempDirectory(context, 'open-code-refusal-');
  const team = createOpenCodeProfile(directory, 'team', 'Team', 'openai');
  const token = 'secret-signature-of-team';
  writeAuth(path.join(directory, 'store'), { openai: { type: 'oauth', access: 'secret-signature-of-store' } });
  writeAuth(team.dataHome, { openai: { type: 'oauth', access: token } });
  const now = Date.now();
  const inHours = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  let isReadable = false;
  const { accounts, refresh } = createWorkerPollers(directory, async () => (isReadable
    ? { ok: true, buckets: [{ kind: 'session', percent: 4, resetsAt: inHours(5), scopeModel: null }] }
    : { ok: false, error: 'http 500', isAuthError: false }));
  const readUntil = (id: string) => accounts.getAccounts().find((account) => account.id === id && account.provider === 'openai')?.limitedUntil;
  const topicsOnly = () => accounts.listRefusals(now).map(({ provider, account, until }) => ({ provider, account, until }));

  assert.equal(accounts.noteRefusal({ id: 'team', provider: 'openai' }, { resetAtMs: now + 3 * 3_600_000 }, now), true);
  assert.equal(accounts.noteRefusal({ id: 'default', provider: 'openai' }, { isReportedByAgent: true }, now), true);
  assert.equal(readUntil('team'), inHours(3));
  assert.equal(readUntil('default'), inHours(1), 'no reset named and none known: looked at again in an hour');
  assert.deepEqual(topicsOnly(), [{ provider: 'openai', account: 'team', until: inHours(3) }], 'an agent\'s word keeps agents off the account, it moves no topic');
  await refresh();
  assert.deepEqual([readUntil('team'), readUntil('default')], [inHours(3), inHours(1)], 'a failed reading does not end it');

  isReadable = true;
  await refresh();
  assert.deepEqual([readUntil('team'), readUntil('default')], [undefined, undefined], 'the figures tell now');
  assert.deepEqual(topicsOnly(), []);

  accounts.noteRefusal({ id: 'team', provider: 'openai' }, {}, now);
  assert.equal(readUntil('team'), inHours(5), 'no reset named: the one last read');
  writeAuth(team.dataHome, { openai: { type: 'oauth', access: 'secret-signature-of-another' } });
  assert.equal(readUntil('team'), undefined, 'another sign-in in the folder is another account');
  assert.equal(accounts.noteRefusal({ id: 'nobody', provider: 'openai' }, {}, now), false);
  assert.equal(accounts.noteRefusal({ id: 'team', provider: 'openrouter' }, {}, now), false, 'a provider without windows has its limits per model');
});

test('the note on the accounts\' limits calls ChatGPT used up only for the sign-in that was refused, not for the one signed in since (TGC-172)', async (context) => {
  const directory = createTempDirectory(context, 'open-code-note-');
  const signIn = (access: string): void => writeAuth(path.join(directory, 'store'), { openai: { type: 'oauth', access } });
  signIn('secret-signature-of-store');
  const { accounts } = createWorkerPollers(directory, async () => ({ ok: false, error: 'http 500', isAuthError: false }));
  accounts.noteRefusal({ id: 'default', provider: 'openai' }, {});
  const { getLimitNotes } = createBotFunctions(['getLimitNotes'], {
    limitNotes: undefined,
    createLimitNotes: (ports: unknown) => ports,
    openCodeWorkerAccounts: accounts,
  });
  const readNote = (atMs: number = Date.now()): string => {
    const ports: unknown = getLimitNotes();
    assert.ok(checkIsRecord(ports) && typeof ports.getOpenCodeUsage === 'function');
    return buildLimitNoteText('reminder', buildClaudeProfilesCreditReport([], null, atMs, { chainScope: null }), ports.getOpenCodeUsage(atMs), 'UTC', atMs);
  };
  assert.match(readNote(), /ChatGPT: at its limit, resets in /);
  assert.doesNotMatch(readNote(Date.now() + 2 * 3_600_000), /at its limit/, 'its reset has passed');
  signIn('secret-signature-of-another');
  assert.doesNotMatch(readNote(), /at its limit/);
});

test('a Node process without SQLite uses V1 even with an active registered worker', needsSqlite, context => {
  const directory = createTempDirectory(context, 'worker-no-sqlite-');
  writeAuth(directory, { openai: { type: 'oauth', access: 'original' } });
  writeWorkerLogin(directory, 'default', { type: 'oauth', access: 'worker', expires: Date.now() + 60000 });
  fs.writeFileSync(path.join(directory, 'accounts.json'), '[{"id":"default"}]');
  const result = spawnSync(process.execPath, ['--no-experimental-sqlite', '--import', 'tsx', '--import', './src/__tests__/globalTestSetup.ts', '-e', `
    const { readOpenCodeStoreUsageCredentials } = require('./src/utils/openCodeProfiles.ts');
    const root = process.argv[1];
    if (process.getBuiltinModule('node:sqlite') || readOpenCodeStoreUsageCredentials(root, root)?.openai.accessToken !== 'original') process.exitCode = 1;
  `, directory], { timeout: 30000 });
  assert.equal(result.status, 0, result.stderr.toString());
});

test('unusable or unregistered OpenCode 2 homes leave the V1 subscription in effect', needsSqlite, (context) => {
  const directory = createTempDirectory(context, 'worker-fallback-');
  const storeDataHome = path.join(directory, 'store');
  const original = createFixtureChatGptToken('user@example.com', 'plus');
  writeAuth(storeDataHome, { openai: { type: 'oauth', access: original } });
  const valid = { type: 'oauth', access: createFixtureChatGptToken('user@example.com', 'pro'), expires: Date.now() + 60000 };
  for (const [scenario, value] of Object.entries({
    expired: { ...valid, expires: 1 }, inactive: valid, key: { type: 'key' }, missing: valid, removed: valid, disabled: valid, malformed: {},
    linked: valid, corrupt: valid, invalidHeader: { ...valid, access: 'invalid\nvalue' },
  })) {
    const workerRoot = path.join(directory, scenario);
    fs.mkdirSync(workerRoot);
    if (scenario === 'linked') {
      writeWorkerLogin(workerRoot, 'another', value);
      fs.symlinkSync('another', path.join(workerRoot, 'default'), 'dir');
    } else if (scenario !== 'missing') {
      writeWorkerLogin(workerRoot, 'default', value, scenario === 'inactive' ? 0 : 1);
    }
    fs.writeFileSync(path.join(workerRoot, 'accounts.json'), JSON.stringify(scenario === 'removed' ? [] : [{ id: 'default' }]));
    if (scenario === 'disabled') fs.writeFileSync(path.join(workerRoot, 'disabled'), '');
    if (scenario === 'corrupt') fs.writeFileSync(path.join(workerRoot, 'accounts.json'), '{');
    const accounts = listOpenCodeAccounts({ dataDir: directory, storeDataHome, catalog: null, env: {}, storeLabels: {}, workerRoot });
    assert.equal(accounts[0].plan, 'plus', scenario);
    assert.ok(readOpenCodeStoreUsageCredentials(storeDataHome, workerRoot)?.openai.accessToken === original, scenario);
  }
});

test('named OpenCode profiles reject unsafe ids and providers and never reuse a credential directory', (context) => {
  const directory = createTempDirectory(context, 'open-code-profiles-');
  assert.deepEqual(listOpenCodeProfiles(directory), []);
  assert.throws(() => createOpenCodeProfile(directory, '../work', 'Work', 'openai'), /Invalid OpenCode profile id/);
  assert.throws(() => createOpenCodeProfile(directory, 'work', 'Work', '../openai'), /Invalid OpenCode provider id/);
  const work = createOpenCodeProfile(directory, 'work', 'Work', 'openai');
  const team = createOpenCodeProfile(directory, 'team', 'Team', 'openrouter');
  assert.throws(() => createOpenCodeProfile(directory, 'work', 'New name', 'openai'), { code: 'EEXIST' });
  assert.deepEqual(listOpenCodeProfiles(directory).sort((a, b) => a.id.localeCompare(b.id)), [team, work]);
  assert.equal(fs.statSync(path.join(team.dataHome, 'provider')).mode & 0o777, 0o600);

  writeAuth(work.dataHome, { openrouter: { type: 'api', key: 'fake' } });
  assert.equal(checkIsOpenCodeProfileSignedIn(work), false, 'a sign-in of another provider does not sign the login in');
  writeAuth(work.dataHome, { openai: { type: 'api', key: 'fake' } });
  assert.equal(checkIsOpenCodeProfileSignedIn(work), true, 'an API key signs it in, as a subscription does');
  writeAuth(work.dataHome, { openai: { type: 'oauth' } });
  assert.equal(checkIsOpenCodeProfileSignedIn(work), true);
  assert.equal(checkIsOpenCodeProfileSignedIn(team), false);
});

test('a folder from before the provider file is an OpenAI login; a folder with an unreadable provider is not listed', (context) => {
  const directory = createTempDirectory(context, 'open-code-legacy-');
  const legacy = createOpenCodeProfile(directory, 'second', 'Second', 'openai');
  fs.rmSync(path.join(legacy.dataHome, 'provider'));
  assert.deepEqual(getOpenCodeProfile(directory, 'second'), legacy);
  fs.writeFileSync(path.join(legacy.dataHome, 'provider'), 'Not A Provider');
  assert.equal(getOpenCodeProfile(directory, 'second'), undefined);
  assert.deepEqual(listOpenCodeProfiles(directory), []);
});

test('rename, API-key sign-in and removal of a named login; a removed folder keeps the workers\' data and its id is never given out again', (context) => {
  const directory = createTempDirectory(context, 'open-code-lifecycle-');
  const team = createOpenCodeProfile(directory, deriveOpenCodeProfileId(directory, 'Team'), 'Team', 'openrouter');
  assert.equal(team.id, 'team');

  const renamed = renameOpenCodeProfile(team, 'Team keys');
  assert.deepEqual(getOpenCodeProfile(directory, 'team'), renamed);

  writeOpenCodeProfileApiKey(renamed, 'sk-or-fixture');
  const authFile = getOpenCodeAuthFilePath({ XDG_DATA_HOME: team.dataHome });
  assert.deepEqual(JSON.parse(fs.readFileSync(authFile, 'utf8')), { openrouter: { type: 'api', key: 'sk-or-fixture' } });
  assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(authFile)).mode & 0o777, 0o700);
  assert.equal(checkIsOpenCodeProfileSignedIn(renamed), true);

  const workerTranscript = path.join(team.dataHome, 'opencode', 'storage', 'session.json');
  fs.mkdirSync(path.dirname(workerTranscript), { recursive: true });
  fs.writeFileSync(workerTranscript, '{}');
  removeOpenCodeProfile(renamed);
  assert.equal(fs.existsSync(authFile), false);
  assert.equal(fs.existsSync(path.join(team.dataHome, 'label')), false);
  assert.equal(fs.existsSync(path.join(team.dataHome, 'provider')), false);
  assert.equal(fs.existsSync(workerTranscript), true, 'transcripts of detached workers stay');
  assert.equal(getOpenCodeProfile(directory, 'team'), undefined);
  assert.deepEqual(listOpenCodeProfiles(directory), []);
  assert.equal(deriveOpenCodeProfileId(directory, 'Team'), 'team-2', 'the removed login\'s folder id is never reused');
  assert.equal(deriveOpenCodeProfileId(directory, 'Work', (id) => id === 'work'), 'work-2', 'nor the id of one whose removal is not over');
});

test('OpenCode profile env isolates auth, drops the inherited database override and keeps the config path', (context) => {
  const profile = { id: 'work', provider: 'openai', label: 'Work', dataHome: '/isolated/work' };
  const base = { HOME: '/home/user', XDG_CONFIG_HOME: '/config', XDG_CACHE_HOME: '/nowhere/cache', OPENCODE_DB: '/state/custom.db', OPENAI_API_KEY: 'fake', OPENCODE_AUTH_CONTENT: '{}' };
  process.env.CHARNESS_TEST_AMBIENT_MARKER = 'ambient';
  context.after(() => { delete process.env.CHARNESS_TEST_AMBIENT_MARKER; });
  const env = getOpenCodeProfileEnv(base, profile);
  assert.deepEqual(env, { HOME: '/home/user', XDG_CONFIG_HOME: '/config', XDG_CACHE_HOME: '/nowhere/cache', XDG_DATA_HOME: profile.dataHome }, 'exactly the given environment, stripped: nothing of the bot\'s own (process.env) leaks in');
  assert.equal(base.OPENAI_API_KEY, 'fake');
  const router = getOpenCodeProfileEnv({ XDG_CACHE_HOME: '/nowhere/cache', OPENROUTER_API_KEY: 'fake', OPENAI_API_KEY: 'kept' }, { id: 'team', provider: 'openrouter', label: 'Team', dataHome: '/isolated/team' });
  assert.deepEqual([router.OPENROUTER_API_KEY, router.OPENAI_API_KEY], [undefined, 'kept'], 'a login of another provider drops ITS provider\'s key');
  const gemini = getOpenCodeProfileEnv({ XDG_CACHE_HOME: '/nowhere/cache', GEMINI_API_KEY: 'fake', GOOGLE_GENERATIVE_AI_API_KEY: 'fake' }, { id: 'g', provider: 'google', label: 'G', dataHome: '/isolated/g' });
  assert.deepEqual([gemini.GEMINI_API_KEY, gemini.GOOGLE_GENERATIVE_AI_API_KEY], [undefined, undefined], 'Google\'s own variable names, not a guessed GOOGLE_API_KEY alone');
});

test('every OpenCode account is listed: stored sign-ins, providers enabled without one, named logins — in OpenCode\'s order', (context) => {
  const directory = createTempDirectory(context, 'open-code-accounts-');
  const storeDataHome = path.join(directory, 'store-xdg');
  writeAuth(storeDataHome, {
    openai: { type: 'oauth', access: createFixtureChatGptToken('me@example.com', 'pro'), accountId: 'acc-me' },
    openrouter: { type: 'api', key: 'sk-store-secret' },
    '../bad': { type: 'api', key: 'x' },
  });
  const second = createOpenCodeProfile(directory, 'second', 'Second', 'openai');
  writeAuth(second.dataHome, { openai: { type: 'oauth', access: createFixtureChatGptToken('second@example.com', 'plus') } });
  const team = createOpenCodeProfile(directory, 'team', 'Team', 'openrouter');
  writeOpenCodeProfileApiKey(team, 'sk-team-secret');
  createOpenCodeProfile(directory, 'alpha', 'Alpha', 'openrouter');
  const catalog = parseOpenCodeProviderCatalog({
    all: [
      { id: 'opencode', name: 'OpenCode Zen', source: 'custom', env: ['OPENCODE_API_KEY'] },
      { id: 'openai', name: 'OpenAI', source: 'api', env: ['OPENAI_API_KEY'] },
      { id: 'anthropic', name: 'Anthropic', source: 'env', env: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] },
      { id: 'openrouter', name: 'OpenRouter', source: 'api', env: ['OPENROUTER_API_KEY'] },
      { id: 'local', name: 'Local LLM', source: 'config', env: [] },
    ],
    connected: ['opencode', 'openai', 'anthropic', 'openrouter', 'local'],
  });

  const accounts = listOpenCodeAccounts({
    dataDir: directory,
    storeDataHome,
    catalog,
    env: { ANTHROPIC_API_KEY: ' ', ANTHROPIC_AUTH_TOKEN: 'fixture' },
    storeLabels: { openai: 'Personal' },
  });

  assert.deepEqual(accounts.map(({ id, provider, label, source, isSignedIn, authKind }) => [id, provider, label, source, isSignedIn, authKind]), [
    ['default', 'opencode', 'opencode', 'none', true, null],
    ['default', 'openai', 'Personal', 'store', true, 'subscription'],
    ['second', 'openai', 'Second', 'named', true, 'subscription'],
    ['default', 'anthropic', 'anthropic', 'env', true, null],
    ['default', 'openrouter', 'openrouter', 'store', true, 'apiKey'],
    ['alpha', 'openrouter', 'Alpha', 'named', false, null],
    ['team', 'openrouter', 'Team', 'named', true, 'apiKey'],
    ['default', 'local', 'local', 'config', true, null],
  ]);
  const byLabel = new Map(accounts.map((account) => [account.label, account]));
  assert.equal(byLabel.get('anthropic')?.envVar, 'ANTHROPIC_AUTH_TOKEN', 'the variable that really holds the key is named');
  assert.equal(byLabel.get('anthropic')?.providerName, 'Anthropic');
  assert.deepEqual([byLabel.get('Personal')?.email, byLabel.get('Personal')?.plan], ['me@example.com', 'pro']);
  assert.deepEqual([byLabel.get('Second')?.email, byLabel.get('Second')?.plan], ['second@example.com', 'plus']);
  assert.equal(byLabel.get('Team')?.email, undefined);
  assert.equal(byLabel.get('Second')?.dataHome, second.dataHome);
  assert.equal(byLabel.get('Personal')?.dataHome, storeDataHome);
  assert.doesNotMatch(JSON.stringify(accounts), /secret/, 'no token or key leaves the sign-in files');

  const withoutCatalog = listOpenCodeAccounts({ dataDir: directory, storeDataHome, catalog: null, env: {}, storeLabels: {} });
  assert.deepEqual(withoutCatalog.map(({ id, provider }) => `${id}/${provider}`), ['default/openai', 'second/openai', 'default/openrouter', 'alpha/openrouter', 'team/openrouter'],
    'with the server down the stored sign-ins and the named logins are still listed');
  assert.equal(withoutCatalog[0].providerName, 'openai');
});

test('names are unique across Claude and OpenCode accounts, case-insensitively; an account may keep its own name', (context) => {
  const directory = createTempDirectory(context, 'open-code-names-');
  const storeDataHome = path.join(directory, 'store-xdg');
  writeAuth(storeDataHome, { openai: { type: 'oauth' } });
  createOpenCodeProfile(directory, 'second', 'Second', 'openai');
  const accounts = listOpenCodeAccounts({ dataDir: directory, storeDataHome, catalog: null, env: {}, storeLabels: {} });
  const entries = [{ name: 'default', labels: ['Main'] }, { name: 'work', labels: ['Work'] }, ...getOpenCodeAccountNameEntries(accounts)];
  assert.deepEqual(getOpenCodeAccountNameEntries(accounts).map(({ name }) => name), ['opencode:default/openai', 'opencode:second/openai']);

  assert.deepEqual(checkClaudeProfileLabel({ label: 'second', selfName: null, accounts: entries }), { kind: 'taken', label: 'Second' });
  assert.deepEqual(checkClaudeProfileLabel({ label: 'OPENAI', selfName: null, accounts: entries }), { kind: 'taken', label: 'openai' }, 'a store login answers to its provider id');
  assert.deepEqual(checkClaudeProfileLabel({ label: 'work', selfName: 'opencode:second/openai', accounts: entries }), { kind: 'taken', label: 'Work' }, 'an OpenCode rename cannot take a Claude name');
  assert.equal(checkClaudeProfileLabel({ label: 'Second', selfName: 'opencode:second/openai', accounts: entries }), null);
  assert.equal(checkClaudeProfileLabel({ label: 'Team', selfName: null, accounts: entries }), null);
});

test('worker account output keeps the default, reports signed-out profiles, and attaches only their own usage windows, kept across a restart', async (context) => {
  const directory = createTempDirectory(context, 'open-code-worker-accounts-');
  const defaultDataHome = path.join(directory, 'default-xdg');
  const work = createOpenCodeProfile(directory, 'work', 'Work ChatGPT', 'openai');
  const personal = createOpenCodeProfile(directory, 'personal', 'Personal ChatGPT', 'openai');
  const team = createOpenCodeProfile(directory, 'team', 'Team', 'openrouter');
  writeOpenCodeProfileApiKey(team, 'sk-team-secret');
  writeAuth(defaultDataHome, { openai: { type: 'oauth', access: 'secret-default' } });
  writeAuth(work.dataHome, { openai: { type: 'oauth', access: 'secret-work' } });
  const defaultUsage = mergeClaudeUsageSnapshot(undefined, [{ kind: 'weekly_all', percent: 40, resetsAt: null, scopeModel: null }], 'api', Date.now());
  const stored: Record<string, OpenCodeAccountUsageRecord> = { gone: { authKind: 'subscription', loginKey: 'x' } };
  const polled: Array<string | null> = [];
  function createAccounts() {
    return createOpenCodeWorkerAccounts({
      getDataDir: () => directory,
      getDefaultEnv: () => ({ XDG_DATA_HOME: defaultDataHome }),
      getStoreUsage: (provider) => (provider === 'openai' ? { authKind: 'subscription', usage: defaultUsage } : undefined),
      saveStoreUsage: () => undefined,
      getStoreLabels: () => ({}),
      getEnv: () => ({ XDG_CACHE_HOME: path.join(directory, 'no-cache') }),
      usageStore: { getAll: () => stored, save: (id, record) => { stored[id] = record; }, remove: (id) => { delete stored[id]; } },
      readers: { openai: async (credential) => {
        polled.push(credential.accessToken);
        return { ok: true, buckets: [{ kind: 'weekly_all', percent: credential.accessToken === 'secret-work' ? 73 : 12, resetsAt: null, scopeModel: null }] };
      } },
    });
  }
  const accounts = createAccounts();
  await accounts.refreshAll({});
  assert.deepEqual(Object.keys(stored).sort(), ['team', 'work'], 'a removed login\'s record is dropped; each signed-in named login has its own');
  assert.deepEqual({ ...stored.team, loginKey: undefined }, { authKind: 'apiKey', loginKey: undefined });
  const [defaultAccount, personalAccount, teamAccount, workAccount] = accounts.getAccounts();
  assert.deepEqual(defaultAccount, { id: 'default', label: 'openai', isDefault: true, provider: 'openai', loggedIn: true, authKind: 'subscription', env: { XDG_DATA_HOME: defaultDataHome }, unsetEnv: ['OPENAI_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], usage: defaultUsage });
  assert.deepEqual(personalAccount, { id: 'personal', label: 'Personal ChatGPT', isDefault: false, provider: 'openai', loggedIn: false, authKind: null, env: { XDG_DATA_HOME: personal.dataHome }, unsetEnv: defaultAccount.unsetEnv, usage: null });
  assert.deepEqual(teamAccount.unsetEnv, ['OPENROUTER_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], 'a named OpenRouter login never runs on an OpenRouter key from the environment');
  assert.deepEqual([teamAccount.provider, teamAccount.loggedIn, teamAccount.authKind, teamAccount.usage], ['openrouter', true, 'apiKey', null]);
  assert.equal(workAccount.env?.XDG_DATA_HOME, work.dataHome);
  assert.equal(workAccount.usage?.buckets[0].percent, 73);
  assert.doesNotMatch(JSON.stringify([accounts.getAccounts(), stored]), /secret-/);

  const restarted = createAccounts();
  assert.equal(restarted.getAccounts()[3].usage?.buckets[0].percent, 73, 'the figures come back after a restart');
  assert.equal(restarted.getNamedLoginUsage('work')?.buckets[0].percent, 73, 'one login\'s usage alone, as a screen row reads it');
  assert.equal(restarted.getNamedLoginUsage('personal'), null, 'a login without a sign-in has none');
  assert.equal(restarted.getNamedLoginUsage('nobody'), null);
  await restarted.refreshAll({ maxAgeMs: 60_000 });
  assert.deepEqual(polled, ['secret-work'], 'the fresh snapshot is kept and only the named signed-in subscription was polled');

  writeAuth(work.dataHome, { openai: { type: 'oauth', access: 'secret-replacement' } });
  assert.equal(restarted.getAccounts()[3].usage, null, 'a different login never receives the prior account’s limits');
  await restarted.refreshAll({ maxAgeMs: 60_000 });
  restarted.markAllStale('poll timed out');
  assert.equal(restarted.getAccounts()[3].usage?.buckets[0].percent, 12);
  assert.equal(restarted.getAccounts()[3].usage?.isStale, true);
  removeOpenCodeProfile(work);
  assert.deepEqual(restarted.getAccounts().map(({ id }) => id), ['default', 'personal', 'team']);
});

test('an unreadable named login is left out alone: the others are listed and no stored usage is dropped on a partial listing', async (context) => {
  const directory = createTempDirectory(context, 'open-code-unreadable-');
  const storeDataHome = path.join(directory, 'store-xdg');
  const team = createOpenCodeProfile(directory, 'team', 'Team', 'openrouter');
  writeOpenCodeProfileApiKey(team, 'sk-team-secret');
  const broken = createOpenCodeProfile(directory, 'broken', 'Broken', 'openai');
  // A `label` that cannot be read as a file (EISDIR): not "removed", unreadable.
  fs.rmSync(path.join(broken.dataHome, 'label'));
  fs.mkdirSync(path.join(broken.dataHome, 'label'));

  assert.deepEqual(readOpenCodeProfiles(directory), { profiles: [team], isComplete: false, unreadIds: ['broken'] });
  assert.deepEqual(listOpenCodeAccounts({ dataDir: directory, storeDataHome, catalog: null, env: {}, storeLabels: {} }).map(({ id }) => id), ['team']);

  const stored: Record<string, OpenCodeAccountUsageRecord> = { broken: { authKind: 'subscription', loginKey: 'kept' } };
  const accounts = createOpenCodeWorkerAccounts({
    getDataDir: () => directory,
    getDefaultEnv: () => ({ XDG_DATA_HOME: storeDataHome }),
    getStoreUsage: () => undefined,
    saveStoreUsage: () => undefined,
    getStoreLabels: () => ({}),
    getEnv: () => ({ XDG_CACHE_HOME: path.join(directory, 'no-cache') }),
    usageStore: { getAll: () => stored, save: (id, record) => { stored[id] = record; }, remove: (id) => { delete stored[id]; } },
    readers: {},
  });
  await accounts.refreshAll({});
  accounts.markAllStale('poll timed out');
  assert.deepEqual(Object.keys(stored).sort(), ['broken', 'team'], 'the unreadable login keeps its figures');
  assert.deepEqual(accounts.getAccounts().map(({ id }) => id), ['default', 'team']);
});

test('an unchanged named login is not written to the state store again on a refresh or a stale mark', async (context) => {
  const directory = createTempDirectory(context, 'open-code-unchanged-');
  const team = createOpenCodeProfile(directory, 'team', 'Team', 'openrouter');
  writeOpenCodeProfileApiKey(team, 'sk-team-secret');
  const work = createOpenCodeProfile(directory, 'work', 'Work', 'openai');
  writeAuth(work.dataHome, { openai: { type: 'oauth', access: 'secret-work' } });
  const stored: Record<string, OpenCodeAccountUsageRecord> = {};
  const saves: string[] = [];
  const accounts = createOpenCodeWorkerAccounts({
    getDataDir: () => directory,
    getDefaultEnv: () => ({ XDG_DATA_HOME: path.join(directory, 'store-xdg') }),
    getStoreUsage: () => undefined,
    saveStoreUsage: () => undefined,
    getStoreLabels: () => ({}),
    getEnv: () => ({ XDG_CACHE_HOME: path.join(directory, 'no-cache') }),
    usageStore: { getAll: () => stored, save: (id, record) => { saves.push(id); stored[id] = record; }, remove: (id) => { delete stored[id]; } },
    readers: { openai: async () => ({ ok: false, error: 'unreachable', isAuthError: false }) },
  });
  await accounts.refreshAll({});
  assert.deepEqual(saves.sort(), ['team', 'work']);
  saves.length = 0;
  await accounts.refreshAll({});
  accounts.markAllStale('unreachable');
  assert.deepEqual(saves, [], 'no state.json write when nothing changed');
});

test('readOpenCodeAccounts says whether the list is complete: the catalog known, the store\'s sign-ins read (or none at all), every named login read', (context) => {
  const directory = createTempDirectory(context, 'open-code-complete-');
  const storeDataHome = path.join(directory, 'store-xdg');
  const catalog = { providers: [{ id: 'openrouter', name: 'OpenRouter', source: 'env' as const, env: ['OPENROUTER_API_KEY'] }], connected: ['openrouter'] };
  const read = (input: { catalog: typeof catalog | null }) => readOpenCodeAccounts({ dataDir: directory, storeDataHome, catalog: input.catalog, env: {}, storeLabels: {} });
  assert.equal(read({ catalog }).isComplete, true, 'no auth.json at all is a complete answer: no stored sign-in');
  assert.equal(read({ catalog: null }).isComplete, false, 'with the server down an environment-enabled login is missing');
  writeAuth(storeDataHome, { openai: { type: 'oauth' } });
  assert.equal(read({ catalog }).isComplete, true);
  fs.writeFileSync(path.join(storeDataHome, 'opencode', 'auth.json'), '{"openai": {"type": "oau');
  const halfWritten = read({ catalog });
  assert.equal(halfWritten.isComplete, false, 'a half-written auth.json is no proof that a sign-in is gone');
  assert.deepEqual(halfWritten.accounts.map(({ provider }) => provider), ['openrouter']);
});

test('a provider\'s first store login is being added only while the bot keeps a name for it and a complete list has no store login of it: an environment-key login with a name is not (mini-review 13, W1)', (context) => {
  const directory = createTempDirectory(context, 'open-code-being-added-');
  const storeDataHome = path.join(directory, 'store-xdg');
  const catalog = { providers: [{ id: 'google', name: 'Google', source: 'env' as const, env: ['GEMINI_API_KEY'] }, { id: 'acme', name: 'Acme', source: 'custom' as const, env: [] }], connected: ['google'] };
  const storeLabels = { google: 'Gemini Work', acme: 'Acme Main' };
  const read = (input: { catalog: typeof catalog | null }) => readOpenCodeAccounts({ dataDir: directory, storeDataHome, catalog: input.catalog, env: { GEMINI_API_KEY: 'fixture-key' }, storeLabels });
  assert.equal(checkIsOpenCodeStoreLoginBeingAdded({ provider: 'acme', storeLabels, read: read({ catalog }) }), true, 'named at ➕, nothing signed in: being added');
  assert.equal(checkIsOpenCodeStoreLoginBeingAdded({ provider: 'google', storeLabels, read: read({ catalog }) }), false, 'an environment-key login stays: it is listed, though its key is in no auth.json');
  assert.equal(checkIsOpenCodeStoreLoginBeingAdded({ provider: 'acme', storeLabels: {}, read: read({ catalog }) }), false, 'no name kept: no ➕ named it');
  assert.equal(checkIsOpenCodeStoreLoginBeingAdded({ provider: 'acme', storeLabels, read: read({ catalog: null }) }), false, 'an incomplete list proves nothing');
  writeAuth(storeDataHome, { acme: { type: 'api', key: 'sk-acme-secret' } });
  assert.equal(checkIsOpenCodeStoreLoginBeingAdded({ provider: 'acme', storeLabels, read: read({ catalog }) }), false, 'a stored sign-in: a sign-in again, not an add');
});

test('an OpenCode account is billed per use when it signed in with an API key or the store reads its key from the environment; a subscription, a config-enabled or a keyless provider is not', () => {
  assert.equal(checkIsOpenCodeAccountMetered({ authKind: 'apiKey', source: 'store' }), true);
  assert.equal(checkIsOpenCodeAccountMetered({ authKind: 'apiKey', source: 'named' }), true);
  assert.equal(checkIsOpenCodeAccountMetered({ authKind: null, source: 'env' }), true);
  assert.equal(checkIsOpenCodeAccountMetered({ authKind: 'subscription', source: 'store' }), false);
  assert.equal(checkIsOpenCodeAccountMetered({ authKind: 'subscription', source: 'named' }), false);
  assert.equal(checkIsOpenCodeAccountMetered({ authKind: null, source: 'config' }), false);
  assert.equal(checkIsOpenCodeAccountMetered({ authKind: null, source: 'none' }), false);
});

test('agents see every OpenCode account of every provider: ChatGPT\'s store login first (signed in or not), every other store login in OpenCode\'s order — one enabled by the environment keeps its key variable — then the named logins, each with its provider\'s key variables to unset', (context) => {
  const directory = createTempDirectory(context, 'open-code-every-account-');
  const storeDataHome = path.join(directory, 'store-xdg');
  writeAuth(storeDataHome, { openrouter: { type: 'api', key: 'sk-or-store-secret' } });
  const team = createOpenCodeProfile(directory, 'team', 'Team', 'openrouter');
  const off = createOpenCodeProfile(directory, 'off', 'Off', 'openrouter');
  writeOpenCodeProfileApiKey(team, 'sk-team-secret');
  writeAuth(path.join(directory, 'nowhere'), {});
  const catalog = {
    providers: [
      { id: 'openrouter', name: 'OpenRouter', source: 'api' as const, env: ['OPENROUTER_API_KEY'] },
      { id: 'google', name: 'Google', source: 'env' as const, env: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'] },
    ],
    connected: ['openrouter', 'google'],
  };
  const accounts = createOpenCodeWorkerAccounts({
    getDataDir: () => directory,
    getDefaultEnv: () => ({ XDG_DATA_HOME: storeDataHome }),
    getStoreUsage: () => undefined,
    saveStoreUsage: () => undefined,
    getStoreLabels: () => ({ openrouter: 'Router' }),
    getEnv: () => ({ GEMINI_API_KEY: 'from-env', XDG_CACHE_HOME: path.join(directory, 'no-cache') }),
    usageStore: { getAll: () => ({}), save: () => undefined, remove: () => undefined },
    readers: {},
  });
  const listed = accounts.getAccounts(catalog);
  assert.deepEqual(listed.map(({ id, provider, label, loggedIn, authKind }) => ({ id, provider, label, loggedIn, authKind })), [
    { id: 'default', provider: 'openai', label: 'openai', loggedIn: false, authKind: null },
    { id: 'default', provider: 'google', label: 'google', loggedIn: true, authKind: 'apiKey' },
    { id: 'default', provider: 'openrouter', label: 'Router', loggedIn: true, authKind: 'apiKey' },
    { id: 'off', provider: 'openrouter', label: 'Off', loggedIn: false, authKind: null },
    { id: 'team', provider: 'openrouter', label: 'Team', loggedIn: true, authKind: 'apiKey' },
  ]);
  const [, storeGoogle, storeRouter, offAccount, teamAccount] = listed;
  assert.deepEqual(storeRouter.unsetEnv, ['OPENROUTER_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], 'its stored key wins over one in the environment');
  assert.deepEqual(storeGoogle.unsetEnv, ['OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], 'a store login that lives on its variable keeps it');
  assert.deepEqual(offAccount.unsetEnv, ['OPENROUTER_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], 'a signed-out named login never runs on the environment\'s key');
  assert.deepEqual([storeRouter.env?.XDG_DATA_HOME, teamAccount.env?.XDG_DATA_HOME], [storeDataHome, team.dataHome]);
  assert.equal(off.provider, 'openrouter');
  assert.doesNotMatch(JSON.stringify(listed), /secret|from-env/, 'no key in the answer');
  assert.deepEqual(accounts.getAccounts().map(({ id, provider }) => `${id}/${provider}`), ['default/openai', 'default/openrouter', 'off/openrouter', 'team/openrouter'], 'without the catalog: stored sign-ins and named logins');
});

test('a provider\'s key variables without the live catalog: OpenCode\'s own models cache, else the featured providers\' known names, always with <PROVIDER>_API_KEY', (context) => {
  const directory = createTempDirectory(context, 'open-code-key-variables-');
  const cacheHome = path.join(directory, 'cache');
  fs.mkdirSync(path.join(cacheHome, 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(cacheHome, 'opencode', 'models.json'), JSON.stringify({
    togetherai: { id: 'togetherai', env: ['TOGETHER_API_KEY'] },
    'github-copilot': { id: 'github-copilot', env: ['COPILOT_GITHUB_TOKEN'] },
    odd: { id: 'odd', env: ['lower-case', 42, 'GOOD_NAME'] },
  }));
  const withCache = { XDG_CACHE_HOME: cacheHome };
  assert.deepEqual(listOpenCodeProviderKeyVariables('togetherai', null, withCache), ['TOGETHER_API_KEY', 'TOGETHERAI_API_KEY']);
  assert.deepEqual(listOpenCodeProviderKeyVariables('github-copilot', null, withCache), ['COPILOT_GITHUB_TOKEN', 'GITHUB_COPILOT_API_KEY']);
  assert.deepEqual(listOpenCodeProviderKeyVariables('odd', null, withCache), ['GOOD_NAME', 'ODD_API_KEY'], 'only names a variable can have');
  const noCache = { XDG_CACHE_HOME: path.join(directory, 'none') };
  assert.deepEqual(listOpenCodeProviderKeyVariables('vercel', null, noCache), ['AI_GATEWAY_API_KEY', 'VERCEL_API_KEY'], 'a featured provider by its known name');
  assert.deepEqual(listOpenCodeProviderKeyVariables('somewhere', null, noCache), ['SOMEWHERE_API_KEY']);
  const catalog = { providers: [{ id: 'togetherai', name: 'Together', source: 'api' as const, env: ['TOGETHER_LIVE_KEY'] }], connected: [] };
  assert.deepEqual(listOpenCodeProviderKeyVariables('togetherai', catalog, withCache), ['TOGETHER_LIVE_KEY', 'TOGETHERAI_API_KEY'], 'the live catalog first');
});

test('on OpenCode 2 a named login is a store of its own: the OpenCode 1 logins are not read, and a removal keeps the store', (context) => {
  const directory = createTempDirectory(context, 'open-code-v2-stores-');
  fs.mkdirSync(path.join(directory, 'opencode-profiles', 'old'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'opencode-profiles', 'old', 'label'), 'Old');
  fs.mkdirSync(path.join(directory, 'opencode2', 'stores', 'default', 'data'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'opencode2', 'ACTIVE.json'), JSON.stringify({ pin: pinnedOpenCodeV2Version }));
  assert.deepEqual(listOpenCodeProfiles(directory), [], 'neither the default store nor an OpenCode 1 folder is an account');
  assert.equal(getOpenCodeProfile(directory, 'old'), undefined);
  assert.throws(() => createOpenCodeProfile(directory, 'default', 'Default', 'openai'), /Invalid OpenCode profile id/);
  assert.notEqual(deriveOpenCodeProfileId(directory, 'default'), 'default');

  const work = createOpenCodeProfile(directory, 'work', 'Work', 'openai');
  assert.equal(work.dataHome, path.join(directory, 'opencode2', 'stores', 'work', 'data'));
  assert.equal(work.dataHome, getOpenCodeV2Store(directory, 'work').data);
  assert.deepEqual(listOpenCodeProfiles(directory), [work]);
  assert.deepEqual(getOpenCodeProfile(directory, 'work'), work);
  assert.throws(() => createOpenCodeProfile(directory, 'work', 'Again', 'openai'), { code: 'EEXIST' });

  const databasePath = getOpenCodeV2Store(directory, 'work').databasePath;
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  fs.writeFileSync(databasePath, 'conversations');
  removeOpenCodeProfile(work);
  assert.deepEqual(listOpenCodeProfiles(directory), []);
  assert.equal(fs.readFileSync(databasePath, 'utf8'), 'conversations');
  assert.notEqual(deriveOpenCodeProfileId(directory, 'Work'), 'work');
});
