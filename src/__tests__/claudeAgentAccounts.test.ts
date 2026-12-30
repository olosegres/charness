/**
 * An OpenCode 2 account that runs on one of the bot's Claude accounts (`utils/claudeAgentAccounts.ts`): the file that names it, and
 * who is signed in, the email, the plan and the usage as the screens and the agents get them. A turn on the real pin:
 * `openCodeV2Harness/openCodeV2ClaudeAgentLive.test.ts`.
 *
 * Test case: N/A; Charness has no Jira tracker.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test, type TestContext } from 'node:test';
import { formatOpenCodeAccountCliLine } from '../cli/claudeProfiles';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import type { ClaudeProfileRecord } from '../state';
import { formatOpenCodeAccountDetail } from '../utils/accountsScreenPlan';
import { checkIsModelLeftBehind, getLinkedClaudeAccountState, listClaudeAccountsBack, readLinkedClaudeAccount, setClaudeAccountRecordReader, writeLinkedClaudeAccount } from '../utils/claudeAgentAccounts';
import {
  checkIsOpenCodeProfileSignedIn,
  createOpenCodeProfile,
  createOpenCodeWorkerAccounts,
  getOpenCodeDefaultDataHome,
  type OpenCodeProfile,
} from '../utils/openCodeProfiles';
import { getOpenCodeUsageReader } from '../utils/threadStatusReport';

const sqlite = process.getBuiltinModule('node:sqlite');
const needsSqlite = { skip: sqlite ? false : 'store fixtures require node:sqlite' };

const workRecord: ClaudeProfileRecord = {
  createdAt: '2026-12-01T00:00:00.000Z',
  loggedIn: true,
  billing: 'subscription',
  email: 'work@example.com',
  subscriptionType: 'max',
  usage: { buckets: [{ kind: 'session', percent: 12, resetsAt: null, scopeModel: null }], fetchedAt: '2026-12-26T10:00:00.000Z', source: 'api' },
};

afterEach(() => setClaudeAccountRecordReader(null));

function createClaudeAgentAccount(context: TestContext): { directory: string; profile: OpenCodeProfile } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agent-accounts-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'opencode2'));
  fs.writeFileSync(path.join(directory, 'opencode2', 'ACTIVE.json'), JSON.stringify({ pin: pinnedOpenCodeV2Version }));
  return { directory, profile: createOpenCodeProfile(directory, 'agent', 'Claude in OpenCode', claudeAgentProviderId) };
}

/** What OpenCode stores once it was allowed to use Claude Code: a mark, with no login in it. */
function connect(directory: string): void {
  assert.ok(sqlite);
  const { databasePath } = getOpenCodeV2Store(directory, 'agent');
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new sqlite.DatabaseSync(databasePath);
  database.exec('CREATE TABLE credential (integration_id TEXT, label TEXT, active INTEGER, value TEXT)');
  database.prepare('INSERT INTO credential VALUES (?, ?, ?, ?)').run(claudeAgentProviderId, 'fixture', 1, JSON.stringify({ type: 'external', methodID: 'claude-login' }));
  database.close();
}

function createWorkerAccounts(directory: string) {
  return createOpenCodeWorkerAccounts({
    getDataDir: () => directory,
    getDefaultEnv: () => ({ XDG_DATA_HOME: getOpenCodeDefaultDataHome(directory) }),
    getStoreUsage: () => undefined,
    saveStoreUsage: () => undefined,
    getStoreLabels: () => ({}),
    getEnv: () => ({}),
    usageStore: { getAll: () => ({}), save: () => assert.fail('the usage of a Claude account is not polled twice'), remove: () => undefined },
  });
}

test('the chosen Claude account is a file of the account: read back, changed, and never a path', (context) => {
  const { profile } = createClaudeAgentAccount(context);
  assert.equal(readLinkedClaudeAccount(profile.dataHome), null);
  writeLinkedClaudeAccount(profile.dataHome, 'work');
  assert.equal(readLinkedClaudeAccount(profile.dataHome), 'work');
  writeLinkedClaudeAccount(profile.dataHome, 'default');
  assert.equal(readLinkedClaudeAccount(profile.dataHome), 'default');
  assert.equal(fs.statSync(path.join(profile.dataHome, 'claude-account')).mode & 0o777, 0o600);

  assert.throws(() => writeLinkedClaudeAccount(profile.dataHome, '../work'));
  fs.writeFileSync(path.join(profile.dataHome, 'claude-account'), '../../work');
  assert.equal(readLinkedClaudeAccount(profile.dataHome), null, 'a file somebody else wrote');
});

test('signed in needs both: OpenCode may use Claude Code, and the Claude account is signed in with a subscription', needsSqlite, (context) => {
  const { directory, profile } = createClaudeAgentAccount(context);
  let records: Record<string, ClaudeProfileRecord> = { work: workRecord };
  setClaudeAccountRecordReader((name) => records[name]);
  writeLinkedClaudeAccount(profile.dataHome, 'work');
  assert.equal(checkIsOpenCodeProfileSignedIn(profile), false, 'not connected yet');
  connect(directory);
  assert.equal(checkIsOpenCodeProfileSignedIn(profile), true);

  const refusal = { at: '2026-12-26T10:00:00.000Z', reason: 'signedOut' as const };
  const noes: Array<[string, Record<string, ClaudeProfileRecord>]> = [
    ['signed out', { work: { ...workRecord, loggedIn: false } }],
    ['refused by the CLI', { work: { ...workRecord, authRefusal: refusal } }],
    ['pays per use now', { work: { ...workRecord, billing: 'api' } }],
    ['removed', {}],
  ];
  for (const [title, next] of noes) {
    records = next;
    assert.equal(checkIsOpenCodeProfileSignedIn(profile), false, title);
    assert.deepEqual(getLinkedClaudeAccountState(profile.dataHome), { isSignedIn: false }, `${title}: nothing of the login is shown`);
  }

  writeLinkedClaudeAccount(profile.dataHome, 'default');
  records = {};
  assert.equal(checkIsOpenCodeProfileSignedIn(profile), true, 'the main account never probed: unknown is no «no»');
  records = { default: { ...workRecord, isRemoved: true } };
  assert.equal(checkIsOpenCodeProfileSignedIn(profile), false, 'signed out through the accounts screen');
  setClaudeAccountRecordReader(null);
  assert.equal(checkIsOpenCodeProfileSignedIn(profile), true, 'nobody to ask');

  fs.rmSync(path.join(profile.dataHome, 'claude-account'));
  assert.equal(checkIsOpenCodeProfileSignedIn(profile), false, 'no Claude account was chosen');
});

test('the screens and the agents get the Claude account behind it: its name, email, plan and usage', needsSqlite, (context) => {
  const { directory, profile } = createClaudeAgentAccount(context);
  setClaudeAccountRecordReader((name) => (name === 'work' ? workRecord : undefined));
  writeLinkedClaudeAccount(profile.dataHome, 'work');
  connect(directory);
  const workerAccounts = createWorkerAccounts(directory);

  const account = workerAccounts.readAccounts(null).accounts.find(({ id }) => id === 'agent');
  assert.ok(account);
  assert.match(formatOpenCodeAccountDetail(account), / · work, work@example\.com, personal max$/);
  assert.equal(getOpenCodeUsageReader(account), 'polled');
  assert.equal(workerAccounts.getNamedLoginUsage('agent')?.buckets[0].percent, 12);

  const handedOut = workerAccounts.getAccounts().find(({ id }) => id === 'agent');
  assert.ok(handedOut);
  assert.deepEqual([handedOut.loggedIn, handedOut.authKind, handedOut.claudeAccount, handedOut.usage?.buckets[0].percent], [true, 'subscription', 'work', 12]);
  const line = formatOpenCodeAccountCliLine(handedOut, Date.now());
  assert.match(line, /Claude account work, max {2}work@example\.com {2}5h 12%/);
  assert.ok(!line.includes(directory), line);
});

test('an account is back once it was unusable and is usable: not when it is seen for the first time, nor while it was usable all along', () => {
  const previous = new Map([['work', 'signedOut'], ['home', 'usable'], ['old', 'notSignedIn'], ['off', 'orgDisabled']] as const);
  const current = new Map([['work', 'usable'], ['home', 'usable'], ['old', 'notSignedIn'], ['new', 'usable'], ['off', 'usable']] as const);
  assert.deepEqual(listClaudeAccountsBack(previous, current), ['work', 'off']);
  assert.deepEqual(listClaudeAccountsBack(new Map(), current), []);
});

test('a model of Claude Agent is left behind on every account but one of its own', () => {
  assert.equal(checkIsModelLeftBehind(claudeAgentProviderId, undefined), true);
  assert.equal(checkIsModelLeftBehind(claudeAgentProviderId, 'openai'), true);
  assert.equal(checkIsModelLeftBehind(claudeAgentProviderId, claudeAgentProviderId), false);
  assert.equal(checkIsModelLeftBehind('openai', undefined), false);
});
