/**
 * The sign-ins of OpenCode 2 accounts as the screens and the agents get them: read from each store's database
 * (`utils/openCodeStoreCredentials.ts`), with three answers for «signed in», a login key that survives a renewed token,
 * and no store path in anything an agent is handed. The real pin's rows: `openCodeV2Harness/openCodeV2AccountStoreLive.test.ts`.
 *
 * Test case: N/A; Charness has no Jira tracker.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { formatOpenCodeAccountCliLine } from '../cli/claudeProfiles';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import {
  checkIsOpenCodeProfileSignedIn,
  createOpenCodeProfile,
  createOpenCodeWorkerAccounts,
  getOpenCodeDefaultDataHome,
  readOpenCodeAccountIdentity,
  readOpenCodeAccounts,
  type OpenCodeAccountUsageRecord,
} from '../utils/openCodeProfiles';
import { readOpenCodeLogins } from '../utils/openCodeStoreCredentials';
import type { OpenCodeProviderUsageRecord } from '../utils/openCodeUsage';

const sqlite = process.getBuiltinModule('node:sqlite');
const needsSqlite = { skip: sqlite ? false : 'store fixtures require node:sqlite' };
const hourMs = 3_600_000;

/** A data folder of an instance on OpenCode 2. */
function createDataDirectory(context: TestContext, activation: Record<string, unknown> = {}): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-v2-logins-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'opencode2'));
  fs.writeFileSync(path.join(directory, 'opencode2', 'ACTIVE.json'), JSON.stringify({ pin: pinnedOpenCodeV2Version, ...activation }));
  return directory;
}

interface FixtureRow {
  provider: string;
  value: object | string;
  isActive?: boolean;
}

/** Writes the `credential` table of a store the way OpenCode 2 keeps it, replacing what was there. */
function writeStoreLogins(directory: string, storeName: string, rows: readonly FixtureRow[]): void {
  assert.ok(sqlite);
  const { databasePath } = getOpenCodeV2Store(directory, storeName);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  fs.rmSync(databasePath, { force: true });
  const database = new sqlite.DatabaseSync(databasePath);
  try {
    database.exec('CREATE TABLE credential (integration_id TEXT, label TEXT, active INTEGER, value TEXT)');
    const insert = database.prepare('INSERT INTO credential VALUES (?, ?, ?, ?)');
    for (const { provider, value, isActive = true } of rows) {
      insert.run(provider, 'fixture', isActive ? 1 : 0, typeof value === 'string' ? value : JSON.stringify(value));
    }
  } finally {
    database.close();
  }
}

/** A token as ChatGPT issues it: the plan in its claims; `serial` stands for a renewal. */
function createToken(serial: number, claims: object = {}): string {
  const payload = { 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' }, serial, ...claims };
  return `fixture.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.secret-signature`;
}

function createChatGptRow(email: string, serial = 1, expires = Date.now() + hourMs): FixtureRow {
  return {
    provider: 'openai',
    value: { type: 'oauth', methodID: 'chatgpt-token-sharing', access: createToken(serial), refresh: 'secret-refresh', expires, metadata: { email } },
  };
}

/** The accounts of `directory` as the bot holds them, over `records` — a second call with the same map is the bot after a restart. */
function createAccounts(directory: string, records: Record<string, OpenCodeAccountUsageRecord>, percent: () => number) {
  let store: OpenCodeProviderUsageRecord | undefined;
  return createOpenCodeWorkerAccounts({
    saveStoreUsage: () => undefined,
    getDataDir: () => directory,
    getDefaultEnv: () => ({ XDG_DATA_HOME: getOpenCodeDefaultDataHome(directory) }),
    getStoreUsage: () => store,
    getStoreLabels: () => ({}),
    getEnv: () => ({}),
    usageStore: {
      getAll: () => records,
      save: (id, record) => { records[id] = record; },
      remove: (id) => { delete records[id]; },
    },
    readers: {
      openai: async () => ({ ok: true, buckets: [{ kind: 'session', percent: percent(), resetsAt: null, scopeModel: null }] }),
    },
  });
}

test('signed in has three answers on OpenCode 2: a store with no database is empty, a broken or locked one is never a no', needsSqlite, (context) => {
  const directory = createDataDirectory(context);
  const work = createOpenCodeProfile(directory, 'work', 'Work', 'openai');
  const list = () => readOpenCodeAccounts({ dataDir: directory, storeDataHome: getOpenCodeDefaultDataHome(directory), catalog: { providers: [], connected: [] }, env: {}, storeLabels: {} });

  assert.equal(checkIsOpenCodeProfileSignedIn(work), false, 'only created: nobody is signed in');
  assert.deepEqual([list().accounts.map((account) => account.isSignedIn), list().isComplete], [[false], true]);

  writeStoreLogins(directory, 'work', [{ ...createChatGptRow('old@example.com'), isActive: false }]);
  assert.equal(checkIsOpenCodeProfileSignedIn(work), false, 'a login that is not the active one does not count');
  writeStoreLogins(directory, 'work', [{ provider: 'openrouter', value: { type: 'key', key: 'secret-key' } }]);
  assert.equal(checkIsOpenCodeProfileSignedIn(work), false, 'a login of another provider does not count');
  writeStoreLogins(directory, 'work', [{ provider: 'openai', value: { type: 'key', key: 'secret-key' } }]);
  assert.equal(checkIsOpenCodeProfileSignedIn(work), true);
  assert.equal(list().accounts[0].authKind, 'apiKey');
  writeStoreLogins(directory, 'work', [{ provider: 'openai', value: 'secret-not-json' }]);
  assert.equal(checkIsOpenCodeProfileSignedIn(work), true, 'a row the bot cannot read is still a sign-in');

  const { databasePath } = getOpenCodeV2Store(directory, 'work');
  fs.writeFileSync(databasePath, 'secret, and not a database');
  assert.equal(checkIsOpenCodeProfileSignedIn(work), true, 'a broken store is unknown');
  assert.deepEqual([list().accounts[0].isSignedIn, list().isComplete], [true, true], 'the account is still there, and listed as signed in');
  const defaultStore = getOpenCodeV2Store(directory).databasePath;
  fs.mkdirSync(path.dirname(defaultStore), { recursive: true });
  fs.writeFileSync(defaultStore, 'not a database either');
  assert.equal(list().isComplete, false, 'a default store that cannot be asked leaves the list open: nothing may be dropped on it');
  fs.rmSync(defaultStore);

  writeStoreLogins(directory, 'work', []);
  assert.equal(checkIsOpenCodeProfileSignedIn(work), false);
  assert.ok(sqlite);
  const writer = new sqlite.DatabaseSync(databasePath);
  writer.exec('BEGIN EXCLUSIVE');
  try {
    assert.equal(checkIsOpenCodeProfileSignedIn(work), true, 'a locked store is unknown');
  } finally {
    writer.close();
  }
});

test('the store of an external OpenCode 2 server is not read: nothing is known of it', needsSqlite, (context) => {
  const directory = createDataDirectory(context, { externalUrl: 'http://127.0.0.1:9' });
  writeStoreLogins(directory, 'default', [createChatGptRow('left@example.com')]);
  const logins = readOpenCodeLogins(getOpenCodeDefaultDataHome(directory));
  assert.deepEqual(logins, { credentials: null, isComplete: false, isUnknown: true });
});

test('a store login and a named one come from their stores, with no launch environment and no store path for an agent', needsSqlite, (context) => {
  const directory = createDataDirectory(context);
  assert.equal(getOpenCodeDefaultDataHome(directory), getOpenCodeV2Store(directory).data);
  writeStoreLogins(directory, 'default', [createChatGptRow('main@example.com')]);
  const work = createOpenCodeProfile(directory, 'work', 'Work', 'openai');
  writeStoreLogins(directory, 'work', [createChatGptRow('work@example.com')]);

  assert.deepEqual(readOpenCodeAccountIdentity(work.dataHome, 'openai'), { email: 'work@example.com', plan: 'plus' });
  const accounts = createAccounts(directory, {}, () => 5).getAccounts();
  assert.deepEqual(accounts.map(({ id, loggedIn, authKind, email, plan }) => ({ id, loggedIn, authKind, email, plan })), [
    { id: 'default', loggedIn: true, authKind: 'subscription', email: 'main@example.com', plan: 'plus' },
    { id: 'work', loggedIn: true, authKind: 'subscription', email: 'work@example.com', plan: 'plus' },
  ]);
  const handedOut = `${JSON.stringify(accounts)}\n${accounts.map((account) => formatOpenCodeAccountCliLine(account, Date.now())).join('\n')}`;
  assert.ok(!handedOut.includes(directory), handedOut);
  assert.doesNotMatch(handedOut, /secret|XDG_DATA_HOME|unset |"env"/);
});

test('usage of a named login: kept over a renewed token and a restart, stale once the token expires, gone for another person', needsSqlite, async (context) => {
  const directory = createDataDirectory(context);
  const work = createOpenCodeProfile(directory, 'work', 'Work', 'openai');
  writeStoreLogins(directory, 'work', [createChatGptRow('work@example.com', 1)]);
  const records: Record<string, OpenCodeAccountUsageRecord> = {};
  let percent = 40;
  const accounts = createAccounts(directory, records, () => percent);
  await accounts.refreshAll({});
  assert.equal(accounts.getNamedLoginUsage(work.id)?.buckets[0].percent, 40);

  writeStoreLogins(directory, 'work', [createChatGptRow('work@example.com', 2)]);
  const restarted = createAccounts(directory, records, () => percent);
  assert.equal(restarted.getNamedLoginUsage(work.id)?.buckets[0].percent, 40, 'the renewed token is the same login');

  writeStoreLogins(directory, 'work', [createChatGptRow('work@example.com', 3, Date.now() - 1)]);
  percent = 90;
  await restarted.refreshAll({});
  const stale = restarted.getNamedLoginUsage(work.id);
  assert.deepEqual([stale?.buckets[0].percent, stale?.isStale], [40, true], 'an expired token is not sent: the old reading is marked stale');

  writeStoreLogins(directory, 'work', [createChatGptRow('someone-else@example.com', 4)]);
  assert.equal(restarted.getNamedLoginUsage(work.id), null, 'another person never sees these figures');
});
