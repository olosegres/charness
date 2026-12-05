/** Test case: N/A; Charness has no Jira tracker. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getOpenCodeAuthFilePath } from '../utils/openCodeAuthLogin';
import { checkIsOpenCodeProfileSignedIn, createOpenCodeProfile, createOpenCodeWorkerAccounts, getOpenCodeProfileEnv, listOpenCodeProfiles } from '../utils/openCodeProfiles';
import { mergeClaudeUsageSnapshot } from '../utils/claudeUsage';

test('named OpenCode profiles reject unsafe ids and never reuse a credential directory', (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-profiles-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.deepEqual(listOpenCodeProfiles(directory), []);
  assert.throws(() => createOpenCodeProfile(directory, '../work', 'Work'), /Invalid/);
  const work = createOpenCodeProfile(directory, 'work', 'Work');
  const personal = createOpenCodeProfile(directory, 'personal', 'Personal');
  assert.throws(() => createOpenCodeProfile(directory, 'work', 'New name'), { code: 'EEXIST' });
  assert.deepEqual(listOpenCodeProfiles(directory).sort((a, b) => a.id.localeCompare(b.id)), [personal, work]);

  const workAuth = getOpenCodeAuthFilePath({ XDG_DATA_HOME: work.dataHome });
  fs.mkdirSync(path.dirname(workAuth));
  fs.writeFileSync(workAuth, JSON.stringify({ openai: { type: 'api', key: 'fake' } }));
  assert.equal(checkIsOpenCodeProfileSignedIn(work), false);
  fs.writeFileSync(workAuth, JSON.stringify({ openai: { type: 'oauth' } }));
  assert.equal(checkIsOpenCodeProfileSignedIn(work), true);
  assert.equal(checkIsOpenCodeProfileSignedIn(personal), false);
});

test('OpenCode profile env isolates auth, drops the inherited database override and keeps the config path', () => {
  const profile = { id: 'work', label: 'Work', dataHome: '/isolated/work' };
  const base = { HOME: '/home/user', XDG_CONFIG_HOME: '/config', OPENCODE_DB: '/state/custom.db', OPENAI_API_KEY: 'fake', OPENCODE_AUTH_CONTENT: '{}' };
  const env = getOpenCodeProfileEnv(base, profile);
  assert.equal(env.OPENCODE_DB, undefined);
  assert.equal(env.XDG_CONFIG_HOME, '/config');
  assert.equal(env.XDG_DATA_HOME, profile.dataHome);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.OPENCODE_AUTH_CONTENT, undefined);
  assert.equal(base.OPENAI_API_KEY, 'fake');
});

test('worker account output keeps the default, reports signed-out profiles, and attaches only their own usage windows', async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-worker-accounts-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const defaultDataHome = path.join(directory, 'default-xdg');
  const work = createOpenCodeProfile(directory, 'work', 'Work ChatGPT');
  const personal = createOpenCodeProfile(directory, 'personal', 'Personal ChatGPT');
  function writeLogin(dataHome: string, access: string): void {
    const authFile = getOpenCodeAuthFilePath({ XDG_DATA_HOME: dataHome });
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ openai: { type: 'oauth', access } }));
  }
  writeLogin(defaultDataHome, 'secret-default');
  writeLogin(work.dataHome, 'secret-work');
  const defaultUsage = mergeClaudeUsageSnapshot(undefined, [{ kind: 'weekly_all', percent: 40, resetsAt: null, scopeModel: null }], 'api', Date.now());
  const polled: Array<string | null> = [];
  const accounts = createOpenCodeWorkerAccounts({
    getDataDir: () => directory,
    getDefaultEnv: () => ({ XDG_DATA_HOME: defaultDataHome }),
    getDefaultUsage: () => ({ authKind: 'subscription', usage: defaultUsage }),
    readers: { openai: async (credential) => {
      polled.push(credential.accessToken);
      return { ok: true, buckets: [{ kind: 'weekly_all', percent: credential.accessToken === 'secret-work' ? 73 : 12, resetsAt: null, scopeModel: null }] };
    } },
  });
  await accounts.refreshAll({});
  const [defaultAccount, personalAccount, workAccount] = accounts.getAccounts();
  assert.deepEqual(defaultAccount, { id: 'default', label: 'Default', isDefault: true, provider: 'openai', loggedIn: true, authKind: 'subscription', env: { XDG_DATA_HOME: defaultDataHome }, unsetEnv: ['OPENAI_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], usage: defaultUsage });
  assert.deepEqual(personalAccount, { id: 'personal', label: 'Personal ChatGPT', isDefault: false, provider: 'openai', loggedIn: false, authKind: null, env: { XDG_DATA_HOME: personal.dataHome }, unsetEnv: defaultAccount.unsetEnv, usage: null });
  assert.equal(workAccount.env.XDG_DATA_HOME, work.dataHome);
  assert.equal(workAccount.usage?.buckets[0].percent, 73);
  assert.doesNotMatch(JSON.stringify(accounts.getAccounts()), /secret-/);
  await accounts.refreshAll({ maxAgeMs: 60_000 });
  assert.deepEqual(polled, ['secret-work'], 'the fresh snapshot is cached and only the named signed-in account was polled');
  writeLogin(work.dataHome, 'secret-replacement');
  assert.equal(accounts.getAccounts()[2].usage, null, 'a different login never receives the prior account’s limits');
  await accounts.refreshAll({ maxAgeMs: 60_000 });
  accounts.markAllStale('poll timed out');
  assert.equal(accounts.getAccounts()[2].usage?.buckets[0].percent, 12);
  assert.equal(accounts.getAccounts()[2].usage?.isStale, true);
  fs.rmSync(work.dataHome, { recursive: true });
  assert.deepEqual(accounts.getAccounts().map(({ id }) => id), ['default', 'personal']);
});
