/**
 * The pick of the Claude account behind an OpenCode account that runs Claude Code (`commands/claudeAgentPicker.ts`), over its ports
 * (`commandModuleHarness.ts`): what is offered, each way the pick ends, and what becomes of an account a ➕ just created. How the
 * adapter connects it: `openCodeV2SignIn.test.ts`; the way through the topic: `openCodeV2AccountsE2e.test.ts`.
 *
 * Test case: N/A; Charness has no Jira tracker.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { getOpenCodeProfileAdapter } from '../adapters/createAdapter';
import { createClaudeAgentPicker } from '../connectors/telegram/commands/claudeAgentPicker';
import { checkIsConnectMenuWaiting, endWaitingConnectMenus, type ConnectMethodSnapshot } from '../connectors/telegram/commands/modelProviders';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { keyToString, type SessionKey } from '../sessionKey';
import type { ClaudeAccountConnectResult } from '../types';
import { readLinkedClaudeAccount, writeLinkedClaudeAccount, writeWaitingClaudeAccount } from '../utils/claudeAgentAccounts';
import type { ClaudeProfileUsageView } from '../utils/claudeUsage';
import { createOpenCodeProfile, removeOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

function getView(name: string, change: Partial<ClaudeProfileUsageView> = {}): ClaudeProfileUsageView {
  return { name, configDir: null, loggedIn: true, email: `${name}@example.com`, subscriptionType: 'max', usage: undefined, limitedUntil: null, billing: 'subscription', creditExhaustedAt: null, ...change };
}

describe('the Claude account of an OpenCode account', () => {
  let harness: CommandHarness;
  let picker: ReturnType<typeof createClaudeAgentPicker>;
  let dataDir: string;
  let profile: OpenCodeProfile;
  let accounts: ClaudeProfileUsageView[];
  let isClaudeInstalled: boolean;
  /** What connecting ends in; it runs what a person does meanwhile first. */
  let connect: (key: SessionKey, claudeAccount: string) => Promise<ClaudeAccountConnectResult>;
  const menus = new Map<string, ConnectMethodSnapshot>();
  const newAccounts = new Set<string>();
  const calls: string[] = [];

  before(async () => {
    harness = await createCommandHarness();
    picker = createClaudeAgentPicker({
      ...harness.core,
      getDataDir: () => dataDir,
      connectMethodLists: menus,
      readClaudeAccounts: async () => accounts,
      checkIsClaudeInstalled: () => isClaudeInstalled,
      askOpenCodeAccountName: async (_key, provider, providerName) => { calls.push(`name asked for ${provider}, ${providerName}`); },
      getOpenCodeAccountTitle: async (_provider, asked) => ({ name: asked?.label ?? claudeAgentProviderId, providerName: 'Claude Agent' }),
      checkIsNewOpenCodeLogin: (id) => newAccounts.has(id),
      releaseAbandonedOpenCodeLogins: async () => { calls.push('released'); },
      onOpenCodeAccountSignedIn: async ({ provider, account }) => { calls.push(`signed in ${provider} ${account}`); },
      checkIsOpenCodeAccountMissingFromLimitsList: () => false,
    });
    picker.registerClaudeAgentCallbacks();
  });

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agent-picker-'));
    profile = createOpenCodeProfile(dataDir, 'agent', 'Claude in OpenCode', claudeAgentProviderId);
    getOpenCodeProfileAdapter(profile).connectClaudeAccount = (key, claudeAccount) => connect(key, claudeAccount);
    connect = async () => ({ kind: 'connected' });
    accounts = [getView('work'), getView('second', { subscriptionType: 'pro' })];
    isClaudeInstalled = true;
    menus.clear();
    newAccounts.clear();
    calls.length = 0;
  });

  afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  after(() => harness.stop());

  const getLastText = () => harness.replies.at(-1)?.text;
  async function ask(): Promise<number> {
    await picker.showClaudeAccountPicker(harness.key, profile);
    const messageId = harness.replies.at(-1)?.messageId;
    assert.ok(messageId);
    return messageId;
  }

  it('offers the accounts a subscription pays for, by name, email and plan; one that is signed out or pays per use is left out', async () => {
    accounts.push(getView('gone', { loggedIn: false }), getView('credits', { billing: 'api' }), getView('unread', { loggedIn: undefined, email: null, subscriptionType: null }));
    await ask();
    assert.equal(getLastText(), '🤖 Which Claude account should «Claude in OpenCode» use?\nIts subscription pays. Accounts that pay per use are not listed.');
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)), [['work · work@example.com · Max'], ['second · second@example.com · Pro'], ['unread'], ['⬅️ Back']]);
  });

  it('a long email is cut, so that the plan behind it fits a phone; with no room for it the email is left out', async () => {
    accounts = [
      getView('work', { email: 'a.rather.long.address@mail.example.com' }),
      getView('subscription-two', { email: 'a.rather.long.address@mail.example.com' }),
      getView('a-name-of-24-characters-', { email: 'a.rather.long.address@mail.example.com' }),
    ];
    await ask();
    const rows = harness.getKeyboardLabels(harness.replies.at(-1)).flat().slice(0, -1);
    assert.deepEqual(rows, ['work · a.rather.long.address@mail… · Max', 'subscription-two · a.rather.long.… · Max', 'a-name-of-24-characters- · Max']);
  });

  it('a pick puts the account on that Claude account, says so and tells the topics; the question goes', async () => {
    const picks: Array<[string, string]> = [];
    connect = async (key, claudeAccount) => {
      picks.push([keyToString(key), claudeAccount]);
      return { kind: 'connected' };
    };
    const messageId = await ask();
    await harness.tapButton(messageId, 'connca_1');
    assert.equal(harness.edits.at(-1)?.text, '⏳ Connecting «Claude in OpenCode» to the Claude account «second» (Pro)…');
    assert.equal(getLastText(), '✅ «Claude in OpenCode» is ready: Claude account «second» (Pro).');
    assert.deepEqual(calls, ['signed in claude-agent agent']);
    assert.equal(harness.deletedMessageIds.at(-1), messageId);
    const repliesBefore = harness.replies.length;
    await harness.tapButton(messageId, 'connca_0');
    assert.equal(harness.replies.length, repliesBefore, 'a question is answered once');
    assert.deepEqual(picks, [[keyToString(harness.key), 'second']]);
  });

  it('work runs on it: the topic is told that the change waits, and when it is made is told that too', async () => {
    connect = async () => ({ kind: 'waiting' });
    await harness.tapButton(await ask(), 'connca_1');
    assert.equal(getLastText(), '⏳ «Claude in OpenCode» moves to the Claude account «second» (Pro) once its current work ends. Until then the Claude account it is on now pays. You will be told here.');
    assert.deepEqual(calls, [], 'nothing has changed yet');
    await picker.tellClaudeAccountChange(harness.key, { openCodeAccount: 'agent', claudeAccount: 'second', result: { kind: 'connected' } });
    assert.equal(getLastText(), '✅ «Claude in OpenCode» is ready: Claude account «second» (Pro).');
    assert.deepEqual(calls, ['signed in claude-agent agent']);
    const repliesBefore = harness.replies.length;
    removeOpenCodeProfile(profile);
    await picker.tellClaudeAccountChange(harness.key, { openCodeAccount: 'agent', claudeAccount: 'second', result: { kind: 'connected' } });
    assert.equal(harness.replies.length, repliesBefore, 'an account removed meanwhile is not spoken of');
  });

  it('the picked Claude account is signed out: said in the bot\'s own words, with the button that signs it in again', async () => {
    connect = async () => ({ kind: 'failed', reason: null, isSignedOut: true });
    await harness.tapButton(await ask(), 'connca_1');
    assert.equal(getLastText(), '❌ «Claude in OpenCode» was not connected: the Claude account «second» (Pro) is signed out.');
    assert.deepEqual([harness.getKeyboardLabels(harness.replies.at(-1)), harness.getKeyboardData(harness.replies.at(-1))], [[['🔑 Sign in to «second» again']], [['acct_signin_second']]]);
  });

  it('an account that works on another Claude account stays there when the change fails, and the line says so', async () => {
    writeLinkedClaudeAccount(profile.dataHome, 'work');
    connect = async () => ({ kind: 'failed', reason: null, isSignedOut: true });
    await harness.tapButton(await ask(), 'connca_1');
    assert.equal(getLastText(), '❌ «Claude in OpenCode» was not connected: the Claude account «second» (Pro) is signed out.\nIt stays on the Claude account it is on now.');
    await harness.tapButton(await ask(), 'connca_0');
    assert.equal(getLastText(), '❌ «Claude in OpenCode» was not connected: the Claude account «work» (Max) is signed out.', 'the one it is on is the one that is signed out');
    connect = async () => ({ kind: 'failed', reason: 'the server does not start' });
    await harness.tapButton(await ask(), 'connca_1');
    assert.equal(getLastText(), '❌ «Claude in OpenCode» (Claude Agent) was not signed in: the server does not start\nIt stays on the Claude account it is on now.');
  });

  it('an earlier pick still waits when a newer one fails: the line does not say that the account stays where it is', async () => {
    writeLinkedClaudeAccount(profile.dataHome, 'work');
    writeWaitingClaudeAccount(profile.dataHome, { claudeAccount: 'third', topic: keyToString(harness.key) });
    connect = async () => ({ kind: 'failed', reason: null, isSignedOut: true });
    await harness.tapButton(await ask(), 'connca_1');
    assert.equal(getLastText(), '❌ «Claude in OpenCode» was not connected: the Claude account «second» (Pro) is signed out.');
  });

  it('the Claude account a change waited for was removed: said by its name, with no button to sign it in', async () => {
    writeLinkedClaudeAccount(profile.dataHome, 'work');
    // Its record goes while the line is made ready.
    const told = picker.tellClaudeAccountChange(harness.key, { openCodeAccount: 'agent', claudeAccount: 'second', result: { kind: 'failed', reason: null, isRemoved: true } });
    accounts = [accounts[0]];
    await told;
    assert.equal(getLastText(), '❌ «Claude in OpenCode» was not connected: the Claude account «second» was removed.\nIt stays on the Claude account it is on now.');
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)), []);
  });

  it('any other failure says why, and a new account is not kept', async () => {
    connect = async () => ({ kind: 'failed', reason: 'the server does not start' });
    await harness.tapButton(await ask(), 'connca_1');
    assert.equal(getLastText(), '❌ «Claude in OpenCode» (Claude Agent) was not signed in: the server does not start');

    newAccounts.add(profile.id);
    connect = async () => ({ kind: 'failed', reason: null });
    calls.length = 0;
    await harness.tapButton(await ask(), 'connca_1');
    assert.equal(getLastText(), '❌ «Claude in OpenCode» (Claude Agent) was not signed in: Claude Code did not answer\nThe new account was not kept — add it again with ➕ in /accounts.');
    assert.deepEqual(calls, ['released']);
    assert.equal(checkIsConnectMenuWaiting(menus.values(), { provider: claudeAgentProviderId, profileId: profile.id }, Date.now()), false, 'nothing holds the account any more');
  });

  it('while it connects the new account is held; `/esc` meanwhile ends it without a second answer', async () => {
    newAccounts.add(profile.id);
    let isHeld = false;
    let repliesAtEscape = 0;
    connect = async () => {
      isHeld = checkIsConnectMenuWaiting(menus.values(), { provider: claudeAgentProviderId, profileId: profile.id }, Date.now());
      endWaitingConnectMenus(menus.values(), keyToString(harness.key), () => true);
      removeOpenCodeProfile(profile);
      repliesAtEscape = harness.replies.length;
      return { kind: 'failed', reason: 'the server was stopped' };
    };
    await harness.tapButton(await ask(), 'connca_0');
    assert.equal(isHeld, true);
    assert.equal(harness.replies.length, repliesAtEscape);
  });

  it('an account removed from elsewhere before the pick gets nothing', async () => {
    const messageId = await ask();
    removeOpenCodeProfile(profile);
    await harness.tapButton(messageId, 'connca_0');
    assert.equal(getLastText(), '⚠️ The account «Claude in OpenCode» was removed — its sign-in is stopped and nothing was saved.');
    assert.equal(fs.existsSync(path.join(profile.dataHome, 'claude-account')), false);
  });

  it('a Claude account signed out since the question is not taken: it is asked again with those left', async () => {
    const messageId = await ask();
    accounts[0].loggedIn = false;
    await harness.tapButton(messageId, 'connca_0');
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)), [['second · second@example.com · Pro'], ['⬅️ Back']]);
    assert.equal(readLinkedClaudeAccount(profile.dataHome), null);
  });

  it('⬅️ drops an account a ➕ just created; another one stays as it is, with no word', async () => {
    const repliesBefore = harness.replies.length;
    await harness.tapButton(await ask(), 'connca_back');
    assert.equal(harness.replies.length, repliesBefore + 1);
    assert.deepEqual(calls, []);
    newAccounts.add(profile.id);
    await harness.tapButton(await ask(), 'connca_back');
    assert.equal(getLastText(), '✖ Sign-in cancelled — the new account «Claude in OpenCode» (Claude Agent) was not kept.');
    assert.deepEqual(calls, ['released']);
    assert.equal(menus.size, 0);
  });

  it('an account whose Claude account is signed out can sign that one in again from here', async () => {
    writeLinkedClaudeAccount(profile.dataHome, 'work');
    accounts[0].loggedIn = false;
    await ask();
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)), [['second · second@example.com · Pro'], ['🔑 Sign in to «work» again'], ['⬅️ Back']]);
    assert.equal(harness.getKeyboardData(harness.replies.at(-1))[1][0], 'acct_signin_work');
    accounts = [accounts[0]];
    await ask();
    assert.match(getLastText() ?? '', /^No Claude account with a subscription/);
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)), [['🔑 Sign in to «work» again']]);
  });

  it('nothing to pick from, or no Claude Code: one line, and a new account is not kept', async () => {
    newAccounts.add(profile.id);
    accounts = [getView('credits', { billing: 'api' })];
    await picker.showClaudeAccountPicker(harness.key, profile);
    assert.equal(getLastText(), 'No Claude account with a subscription is signed in here. Add one: /accounts → ➕ → Claude Code.\nThe new account was not kept — add it again with ➕ in /accounts.');
    isClaudeInstalled = false;
    await picker.showClaudeAccountPicker(harness.key, profile);
    assert.equal(getLastText(), 'Claude Code is not installed on this machine.\nThe new account was not kept — add it again with ➕ in /accounts.');
    await picker.showClaudeAccountPicker(harness.key, undefined);
    assert.equal(getLastText(), 'Claude Code is not installed on this machine.');
    assert.equal(menus.size, 0);
  });

  it('`/connect claude-agent`, and an account of another provider: the name of a new account is asked first', async () => {
    await picker.showClaudeAccountPicker(harness.key, undefined);
    await picker.showClaudeAccountPicker(harness.key, { ...profile, provider: 'openai' });
    assert.deepEqual(calls, Array(2).fill('name asked for claude-agent, Claude Agent'));
  });
});
