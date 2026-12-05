/**
 * @description `/account` (`connectors/telegram/commands/claudeAccounts.ts`) wired to ports (`commandModuleHarness.ts`:
 * a real telegraf instance against the fake Bot API, the real state store, recording topic sends) with a
 * stand-in status probe, sign-in driver and session mover. Pinned:
 *
 *   • WIRING — the command (and its alias) and the buttons it registers, in order;
 *   • the picker: default first, ✓ on the active profile, one button per profile, the action row;
 *   • `add <name>`: the directory and its links, the registry record, the sign-in started under that directory;
 *   • «Add» without a name arms the name capture; the next message is the name, `/esc`-style cancel disarms it;
 *   • `use <name>` in a topic sets the pick and moves the live session (the apply port's outcome is reported);
 *     in General it sets the instance default and moves every session; a logged-out profile is refused;
 *   • `remove`: default refused, the instance default refused, otherwise the picks that named it are dropped;
 *   • the auto-switch-on-limit toggle (ON by default; its screen is /limits now): `autoswitch on|off` and the old buttons still work,
 *     General sets the instance default; a «switch to …» tap on a limit notice goes to its port and consumes the
 *     notice, a stale one only answers the callback.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createClaudeAccounts, type ClaudeProfileApplyOutcome } from '../connectors/telegram/commands/claudeAccounts';
import type { ClaudeLoginProfile } from '../agentLogin/agentLogin';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import { signOutDefaultClaudeLogin, type ClaudeAuthStatus } from '../utils/claudeProfiles';
import { createClaudeProfileSync } from '../utils/claudeProfileSync';
import type { FallbackChainEntry } from '../utils/fallbackChain';
import type { BackendFamily } from '../utils/backendSwitchPlan';
import type { OperatorSwitchOutcome } from '../utils/operatorSwitchPlan';
import { t } from '../i18n';
import { buildClaudeProfileUsageView, buildClaudeProfileUsageViews } from '../utils/claudeProfileUsageViews';
import { limitsUsageRefreshBudgetMs } from '../utils/usageRefreshBudget';
import type { AnthropicApiKeyCheck } from '../utils/anthropicApiKeyCheck';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

/** A test sets it to make the stand-in `applyAutoSwitch` word its answer differently (a long one). */
let autoSwitchWordingOverride: string | null = null;
/** What the stand-in usage refresh does, and what it was asked (a hung usage endpoint is a promise that never settles). */
let runUsageRefresh: () => Promise<void> = async () => {};
const usageRefreshes: Array<{ maxAgeMs?: number }> = [];
let harness: CommandHarness;
let accounts: ReturnType<typeof createClaudeAccounts>;
let dataDir: string;
let homeClaudeDir: string;
let isGeneralTopic = false;
let applyOutcome: ClaudeProfileApplyOutcome = 'inactive';
const appliedKeys: SessionKey[] = [];
let applyEverywhereCalls = 0;
let accountsChangedCalls = 0;
/**
 * What the stand-in bot answers when a rung is picked on a topic: `null` = the topic runs Claude (the pick is recorded and
 * applied, `applyOutcome` says how), else the outcome of a pick that crosses to Claude from OpenCode (`asked` / `switched`).
 */
let operatorSwitchOutcome: OperatorSwitchOutcome | null = null;
const operatorSwitches: Array<{ key: SessionKey; to: FallbackChainEntry }> = [];
let openCodeProviders: string[] = [];
/** The catalog behind a provider's model page (`provider/model` labels). */
let openCodeModels: string[] = [];
/** Where the stand-in bot says the topic runs: `family` null = no agent. */
let topicRun: { family: BackendFamily | null; rung: FallbackChainEntry | null } = { family: null, rung: null };
const disconnected: Array<{ key: SessionKey; providerId: string }> = [];
const startedConnects: Array<{ key: SessionKey; providerId: string }> = [];
const startedLogins: Array<{ key: SessionKey; profile: ClaudeLoginProfile }> = [];
/** What the stand-in API answers for a pasted key, and the keys it was asked about. */
let apiKeyCheck: AnthropicApiKeyCheck = 'valid';
/** Whether the stand-in `/limits_autoswitch` list names Claude accounts but not the one that was just signed in. */
let isMissingFromLimitsList = false;
const checkedApiKeys: string[] = [];
/** What the stand-in `claude auth status` answers per config dir (`null` key = the default profile). */
const statusByDir = new Map<string | null, ClaudeAuthStatus | null>();

function setStatus(configDir: string | null, status: ClaudeAuthStatus | null): void {
  statusByDir.set(configDir, status);
}

describe('claudeAccounts: /accounts over its ports', () => {
  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-accounts-'));
    homeClaudeDir = path.join(dataDir, 'fake-home', '.claude');
    fs.mkdirSync(homeClaudeDir, { recursive: true });
    harness = await createCommandHarness();
    setStatus(null, { loggedIn: true, email: 'me@example.com', subscriptionType: 'max', orgName: null, authMethod: 'claude.ai', apiKeySource: null, billing: 'subscription' });
    accounts = createClaudeAccounts({
      ...harness.core,
      checkIsGeneral: () => isGeneralTopic,
      getDataDir: () => dataDir,
      getInstanceTimezone: () => 'UTC',
      getProfileUsageView: (name) => buildClaudeProfileUsageView({ dataDir, name, record: harness.state.getClaudeProfileInfo(name) }),
      refreshClaudeUsage: async (options) => {
        usageRefreshes.push(options);
        await runUsageRefresh();
      },
      syncClaudeProfiles: createClaudeProfileSync({ store: harness.state, getDataDir: () => dataDir, readStatus: async (configDir) => statusByDir.get(configDir) ?? null, log: () => {} }).sync,
      readClaudeAuthStatus: async (configDir) => statusByDir.get(configDir) ?? null,
      startClaudeProfileLogin: async (key, profile) => {
        startedLogins.push({ key, profile });
      },
      applyClaudeProfile: async (key) => {
        appliedKeys.push(key);
        return applyOutcome;
      },
      applyClaudeProfileEverywhere: async () => {
        applyEverywhereCalls += 1;
      },
      noteClaudeAccountsChanged: () => {
        accountsChangedCalls += 1;
      },
      switchTopicByOperator: async (key, to) => {
        operatorSwitches.push({ key, to });
        if (operatorSwitchOutcome) return operatorSwitchOutcome;
        if (to.backend !== 'claude') return { kind: 'switched', text: `Model: ${to.providerId}/${to.modelId} (the /model reply)`, label: `OpenCode ${to.providerId}/${to.modelId}` };
        await harness.state.setClaudeProfileOverride(key, to.profile);
        appliedKeys.push(key);
        return { kind: 'switched', text: t('account.setThisTopic', { name: to.profile, apply: t(`account.applied.${applyOutcome}`) }), label: `Claude «${to.profile}»` };
      },
      detectOpenCodeProviders: async () => openCodeProviders,
      listOpenCodeModels: async () => openCodeModels,
      getTopicRun: () => topicRun,
      disconnectOpenCodeProvider: async (key, providerId) => {
        disconnected.push({ key, providerId });
      },
      startOpenCodeConnect: async (key, providerId) => {
        startedConnects.push({ key, providerId });
      },
      // The setting is `/limits`'s (`fallbackChain.ts`); here a stand-in writes the same state and words it tersely.
      startOpenCodeProfileLogin: async () => {},
      pickOpenCodeProfile: async () => '',
      applyAutoSwitch: async (key, isGeneral, enabled) => {
        if (isGeneral) await harness.state.setClaudeAutoSwitchOnLimitGlobalDefault(enabled);
        else await harness.state.setClaudeAutoSwitchOnLimitOverride(key, enabled);
        return autoSwitchWordingOverride ?? `auto switch ${enabled ? 'ON' : 'OFF'} for ${isGeneral ? 'ALL topics' : 'this topic'}`;
      },
      // The default login lives in the fixture's `.claude`, never in the real one.
      getHomeClaudeDir: () => homeClaudeDir,
      verifyAnthropicApiKey: async (apiKey) => {
        checkedApiKeys.push(apiKey);
        return apiKeyCheck;
      },
      checkIsProfileMissingFromLimitsList: () => isMissingFromLimitsList,
    });
    accounts.registerClaudeAccountCommands();
    accounts.registerClaudeAccountCallbacks();
    // The layout helper links into the real `~/.claude` unless told otherwise; point HOME at the fixture.
    process.env.HOME = path.dirname(homeClaudeDir);
  });

  after(async () => {
    await harness.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('registers /account and /accounts (the hidden alias and the menu name) and the buttons', () => {
    assert.deepEqual(harness.registeredCommandNames, ['account', 'accounts']);
    assert.deepEqual(harness.registeredActionPatterns, [
      'acct_addchatgpt',
      String(/^acct_chatgpt_(use|login)_([a-z0-9_-]+)$/),
      'acct_chatgpt_default',
      String(/^acct_use_([a-z0-9][a-z0-9_-]{0,31})$/),
      'acct_follow',
      'acct_add',
      'acct_addapi',
      'acct_ocadd',
      String(/^acct_dc_(\d{1,2})$/),
      String(/^acct_dcok_(\d{1,2})$/),
      String(/^acct_dcre_(\d{1,2})$/),
      String(/^acct_ocuse_(\d{1,2})$/),
      String(/^acct_ocpg_(\d{1,3})$/),
      String(/^acct_ocm_(\d{1,3})$/),
      'acct_login_menu',
      'acct_rm_menu',
      'acct_back',
      String(/^acct_login_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^acct_signin_([a-z0-9][a-z0-9_-]{0,31})$/),
      'acct_renmenu',
      String(/^acct_ren_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^acct_rm_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^acct_rmok_([a-z0-9][a-z0-9_-]{0,31})$/),
      'acct_autosw_on',
      'acct_autosw_off',
    ]);
  });

  it('the bare command renders the picker: ~/.claude alone as «Main», active, with the action row', async () => {
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /✓ Main — me@example\.com, personal max/);
    assert.doesNotMatch(picker?.text ?? '', /default/, 'the word «default» names neither ~/.claude nor General\'s pick any more');
    assert.deepEqual(harness.getKeyboardData(picker), [
      ['acct_use_default', 'acct_login_default', 'acct_rm_default'],
      ['acct_renmenu'],
      ['acct_addchatgpt'],
      ['acct_add', 'acct_ocadd'],
      ['acct_addapi'],
    ], 'Claude rows keep pick, re-login and remove; the add controls include a separate ChatGPT login');
    assert.deepEqual(harness.getKeyboardLabels(picker).slice(0, 2), [['✓ Main · me@example.com', '🔑', '🗑'], ['✏️ Rename an account']]);
    assert.match(picker?.text ?? '', /OpenCode providers: none connected yet/);
    // The default's probe lands on its hidden record (the usage ranking and the CLI twin read it there), never on the registry.
    assert.equal(harness.state.getClaudeProfileInfo('default')?.email, 'me@example.com');
    assert.equal(harness.state.getClaudeProfileRecord('default'), undefined);
    assert.deepEqual(Object.keys(harness.state.getClaudeProfileRecords()), []);
    assert.match(picker?.text ?? '', /Usage: % of each window used/);
    assert.match(picker?.text ?? '', /Tap an account or a provider to switch this topic to it .*🔑 .*🗑 .*🔌 disconnects a provider/);
  });

  it('the usage refresh is bounded like /limits\'s: the picker is posted when the budget ends even if the usage endpoint never answers, and a normal refresh still asks for the minute\'s cache', async () => {
    usageRefreshes.length = 0;
    await harness.runCommand('account');
    assert.deepEqual(usageRefreshes, [{ maxAgeMs: 60_000 }]);

    runUsageRefresh = () => new Promise<void>(() => {});
    try {
      const repliesBefore = harness.replies.length;
      const startedAt = Date.now();
      const outcome = await Promise.race([
        harness.runCommand('account').then(() => 'posted' as const),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), limitsUsageRefreshBudgetMs + 3_000)),
      ]);
      const elapsedMs = Date.now() - startedAt;
      assert.equal(outcome, 'posted', 'a usage refresh that never settles must not hold the account screen');
      assert.equal(harness.replies.length, repliesBefore + 1);
      assert.match(harness.replies.at(-1)?.text ?? '', /✓ Main — me@example\.com/);
      assert.ok(elapsedMs >= limitsUsageRefreshBudgetMs - 50 && elapsedMs < limitsUsageRefreshBudgetMs + 1_500, `held for the budget only (${elapsedMs} ms)`);
    } finally {
      runUsageRefresh = async () => {};
    }
  });

  it('a polled profile\'s windows hang under its row (the renderer `/limits` shares): 5h / week with relative resets and no arrow, Fable left out when the account has no such window, the stale mark and the limit mark', async () => {
    const inHours = (hours: number): string => new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString();
    harness.state.setClaudeProfileUsage('default', {
      fetchedAt: new Date().toISOString(),
      source: 'api',
      isStale: true,
      buckets: [
        { kind: 'session', percent: 5, resetsAt: inHours(4), scopeModel: null },
        { kind: 'weekly_all', percent: 20, resetsAt: inHours(5 * 24 + 8), scopeModel: null },
      ],
    });
    harness.state.setClaudeProfileLimitedUntil('default', inHours(2));
    await harness.runCommand('account');
    const text = harness.replies.at(-1)?.text ?? '';
    assert.match(text, /✓ Main — me@example\.com, personal max\n {4}⏱ 5h 5% 🔄 in 4h · week 20% 🔄 in 5d 8h \(stale\)\n {4}⛔ at its limit until /);
    assert.doesNotMatch(text, /Fable \d|Fable —/, 'no Fable window → nothing about Fable on the line');
    assert.ok(text.indexOf('Usage: % of each window used') < text.indexOf('OpenCode providers'), 'the usage hint (the percentages are USED) sits right after the account list');
    harness.state.setClaudeProfileLimitedUntil('default', null);
    await harness.state.upsertClaudeProfileRecord('default', { usage: undefined });
  });

  it('`add <name>` lays the directory out, records the profile and starts its sign-in under that directory', async () => {
    await harness.runCommand('account', 'add work');
    const dir = path.join(dataDir, 'claude-profiles', 'work');
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.readlinkSync(path.join(dir, 'projects')), path.join(homeClaudeDir, 'projects'));
    assert.equal(harness.state.getClaudeProfileRecord('work')?.loggedIn, false);
    assert.deepEqual(startedLogins.at(-1), { key: harness.key, profile: { name: 'work', configDir: dir } });
    assert.equal(harness.state.getClaudeProfileRecord('work')?.label, undefined, 'a name that is its own id stores no display name');
    assert.match(harness.replies.at(-1)?.text ?? '', /Profile work created/);
  });

  it('a second `add` of the same name is refused, case ignored; a name over the cap and a bad typed id are refused, naming why', async () => {
    const before = startedLogins.length;
    await harness.runCommand('account', 'add WORK');
    assert.match(harness.replies.at(-1)?.text ?? '', /The account «work» already has that name/);
    await harness.runCommand('account', `add ${'x'.repeat(41)}`);
    assert.match(harness.replies.at(-1)?.text ?? '', /longer than 40 characters/);
    await harness.runCommand('account', 'add Some Name id:Sergei.Solo');
    assert.match(harness.replies.at(-1)?.text ?? '', /^❌ «\.» cannot be in an account id\. An id is Latin letters a–z, digits, - and _ \(a letter or a digit first\), up to 32 characters; capitals become lowercase\.$/);
    assert.doesNotMatch(harness.replies.at(-1)?.text ?? '', /lowercase letters/, 'capitals are never called forbidden: a typed id is lowercased');
    await harness.runCommand('account', 'add Some Name id:work');
    assert.match(harness.replies.at(-1)?.text ?? '', /A profile named work already exists/);
    assert.equal(startedLogins.length, before);
  });

  it('the sign-in driver\'s status report lands on the record and moves the sessions that already picked it', async () => {
    const dir = path.join(dataDir, 'claude-profiles', 'work');
    const status: ClaudeAuthStatus = { loggedIn: true, email: 'work@example.com', subscriptionType: 'team', orgName: 'Example Org', authMethod: 'claude.ai', apiKeySource: null, billing: 'subscription' };
    setStatus(dir, status);
    // The CLI had refused the account on a turn; a status check had ended an earlier bare 401 / 403 of it too.
    await harness.state.setClaudeProfileAuthRefusal('work', { at: '2026-11-20T08:00:00.000Z', reason: 'rejected', login: 'aaaa' });
    await harness.state.endClaudeProfileAuthRefusalByStatusCheck('work', '2026-11-20T09:00:00.000Z');
    await harness.state.setClaudeProfileAuthRefusal('work', { at: '2026-11-20T09:30:00.000Z', reason: 'rejected', login: 'aaaa', isHeldUntilNewLogin: true });
    const callsBefore = applyEverywhereCalls;
    const changedBefore = accountsChangedCalls;
    await accounts.onClaudeProfileAuthStatus(harness.key, { name: 'work', configDir: dir }, status);
    assert.equal(harness.state.getClaudeProfileRecord('work')?.email, 'work@example.com');
    assert.equal(harness.state.getClaudeProfileRecord('work')?.authRefusal, undefined, 'a sign-in ends the refusal');
    assert.equal(harness.state.getClaudeProfileRecord('work')?.authRefusalEndedByStatusCheck, undefined, 'and what a status check ended before');
    assert.equal(accountsChangedCalls, changedBefore + 1, 'the accounts\' round runs at once: the operator is told, the waiting conversations go on');
    assert.equal(applyEverywhereCalls, callsBefore + 1);
  });

  it('«Add» without a name arms the name capture; the next plain message is the name; a slash cancels it', async () => {
    await harness.runCommand('account', 'add');
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
    assert.equal(accounts.cancelProfileNameCapture(harness.key), 'add');
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false);
    assert.equal(accounts.cancelProfileNameCapture(harness.key), null, 'nothing armed: nothing to cancel');
    await harness.runCommand('account', 'add');
    await accounts.submitProfileName(harness.key, 'Nope'.repeat(11));
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true, 'a refused name keeps the prompt armed');
    await accounts.submitProfileName(harness.key, 'team');
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false);
    assert.equal(harness.state.getClaudeProfileRecord('team') !== undefined, true);
    assert.equal(startedLogins.at(-1)?.profile.name, 'team');
  });

  it('the picker now lists both, buttons bake the names, and a logged-out profile says so', async () => {
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /• work — work@example\.com, corporate team/);
    assert.match(picker?.text ?? '', /• team — not signed in/);
    assert.deepEqual(harness.getKeyboardData(picker)[0], ['acct_use_default', 'acct_login_default', 'acct_rm_default']);
    assert.deepEqual(harness.getKeyboardData(picker)[1], ['acct_use_work', 'acct_login_work', 'acct_rm_work']);
    assert.deepEqual(harness.getKeyboardData(picker)[2], ['acct_use_team', 'acct_login_team', 'acct_rm_team']);
    assert.deepEqual(harness.getKeyboardData(picker)[3], ['acct_renmenu'], '✏️ once, under the accounts');
  });

  it('the sign-in button of a message that is NOT the picker (`acct_signin_<name>`: the private sign-out message, a signed-out /limits row) starts the very sign-in 🔑 starts and leaves its message as it is; 🔑 of the picker turns its message into the picker', async () => {
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    const teamDir = path.join(dataDir, 'claude-profiles', 'team');
    const startedBefore = startedLogins.length;
    const editsBefore = harness.edits.length;

    await harness.tapButton(picker!.messageId!, 'acct_signin_team');
    assert.equal(startedLogins.length, startedBefore + 1);
    assert.deepEqual(startedLogins.at(-1), { key: harness.key, profile: { name: 'team', configDir: teamDir } });
    assert.equal(harness.edits.length, editsBefore, 'the message the button sits on is not edited');

    await harness.tapButton(picker!.messageId!, 'acct_login_team');
    assert.deepEqual(startedLogins.at(-1), { key: harness.key, profile: { name: 'team', configDir: teamDir } }, 'the same sign-in');
    assert.equal(harness.edits.length, editsBefore + 1, '🔑 of the picker re-renders its message as the picker');

    await harness.tapButton(picker!.messageId!, 'acct_signin_default');
    assert.deepEqual(startedLogins.at(-1), { key: harness.key, profile: { name: 'default', configDir: null } }, '`default` is the plain ~/.claude sign-in');
  });

  it('the sign-in button of an account that does not exist starts nothing and says so', async () => {
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    const startedBefore = startedLogins.length;
    await harness.tapButton(picker!.messageId!, 'acct_signin_nobody');
    assert.equal(startedLogins.length, startedBefore);
    assert.match(harness.replies.at(-1)?.text ?? '', /No profile named nobody/);
  });

  it('`use` of a logged-out profile is refused; `use work` in a topic sets the pick and reports the apply outcome', async () => {
    const teamDir = path.join(dataDir, 'claude-profiles', 'team');
    setStatus(teamDir, { loggedIn: false, email: null, subscriptionType: null, orgName: null, authMethod: 'none', apiKeySource: null, billing: null });
    await harness.runCommand('account', 'use team');
    assert.match(harness.replies.at(-1)?.text ?? '', /not signed in/);
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), undefined);

    applyOutcome = 'respawned';
    await harness.runCommand('account', 'use work');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'work');
    assert.deepEqual(appliedKeys.at(-1), harness.key);
    assert.match(harness.replies.at(-1)?.text ?? '', /account for this topic: work\. The running session was restarted/);
  });

  it('a tap on a profile button is the same switch, and the picker re-renders in place with ✓ moved', async () => {
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    assert.deepEqual(harness.getKeyboardData(picker).at(-1), ['acct_follow'], 'a topic with its own pick offers «follow the default»');
    applyOutcome = 'deferred';
    await harness.tapButton(picker!.messageId!, 'acct_use_default');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'default');
    const rerender = harness.edits.at(-1);
    assert.equal(rerender?.messageId, picker!.messageId);
    assert.match(rerender?.text ?? '', /✓ Main/);
    await harness.tapButton(picker!.messageId!, 'acct_follow');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), undefined);
  });

  it('a toast that comes too late (a slow pick: the default change re-spawns every live topic) never skips the picker\'s re-render: the ✓ moves and the confirmation is posted as a message instead', async () => {
    harness.fakeTelegram.isCallbackAnswerExpired = true;
    try {
      // A topic's pick and its «follow the default».
      await harness.runCommand('account');
      const picker = harness.replies.at(-1);
      applyOutcome = 'respawned';
      let repliesBefore = harness.replies.length;
      await harness.tapButton(picker!.messageId!, 'acct_use_work');
      assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'work');
      assert.match(harness.edits.at(-1)?.text ?? '', /✓ work/, 'the picker was re-rendered with the new pick');
      assert.match(harness.replies[repliesBefore]?.text ?? '', /account for this topic: work/, 'the toast could not be shown: the confirmation is a message');
      repliesBefore = harness.replies.length;
      const editsBefore = harness.edits.length;
      await harness.tapButton(picker!.messageId!, 'acct_follow');
      assert.equal(harness.state.getClaudeProfileOverride(harness.key), undefined);
      assert.equal(harness.edits.length, editsBefore + 1, 'the picker was re-rendered');
      assert.match(harness.replies[repliesBefore]?.text ?? '', /uses the account for all topics/);

      // General: the instance default changes, and the picker shows it.
      isGeneralTopic = true;
      try {
        await harness.runCommand('account');
        const generalPicker = harness.replies.at(-1);
        repliesBefore = harness.replies.length;
        await harness.tapButton(generalPicker!.messageId!, 'acct_use_work');
        assert.equal(harness.state.getClaudeProfileGlobalDefault(), 'work');
        assert.match(harness.edits.at(-1)?.text ?? '', /✓ work/);
        assert.match(harness.replies[repliesBefore]?.text ?? '', /Claude account for all topics: work/);
      } finally {
        isGeneralTopic = false;
        await harness.state.setClaudeProfileGlobalDefault('default');
      }
    } finally {
      harness.fakeTelegram.isCallbackAnswerExpired = false;
      applyOutcome = 'inactive';
    }
  });

  it('on a topic that runs OpenCode a pick is a switch to Claude: the bot decides (`switchTopicByOperator`), an «asked» pick records nothing and posts no confirmation line', async () => {
    await harness.state.setClaudeProfileOverride(harness.key, null);
    operatorSwitches.length = 0;
    operatorSwitchOutcome = { kind: 'asked' };
    try {
      const repliesBefore = harness.replies.length;
      await harness.runCommand('account', 'use work');
      assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'claude', profile: 'work', model: null } }]);
      assert.equal(harness.state.getClaudeProfileOverride(harness.key), undefined, 'the pick waits for the operator\'s answer');
      assert.equal(harness.replies.length, repliesBefore, 'the question is the port\'s own message — nothing else is posted');

      await harness.runCommand('account');
      const picker = harness.replies.at(-1);
      await harness.tapButton(picker!.messageId!, 'acct_use_work');
      assert.deepEqual(operatorSwitches.at(-1), { key: harness.key, to: { backend: 'claude', profile: 'work', model: null } });
      assert.equal(harness.state.getClaudeProfileOverride(harness.key), undefined, 'a tap is the same switch');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '', 'the tap is answered with no toast');
    } finally {
      operatorSwitchOutcome = null;
    }
  });

  it('a topic on OpenCode with nothing to hand over switches at once: the port\'s line is the confirmation, typed and tapped', async () => {
    operatorSwitches.length = 0;
    operatorSwitchOutcome = { kind: 'switched', text: '🔁 Switched this topic to Claude «work».', label: 'Claude «work»' };
    try {
      await harness.runCommand('account', 'use work');
      assert.equal(harness.replies.at(-1)?.text, '🔁 Switched this topic to Claude «work».');

      await harness.runCommand('account');
      const picker = harness.replies.at(-1);
      await harness.tapButton(picker!.messageId!, 'acct_use_work');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '🔁 Switched this topic to Claude «work».');
      assert.equal(operatorSwitches.length, 2);
    } finally {
      operatorSwitchOutcome = null;
    }
  });

  it('a profile that is not signed in is refused before the OpenCode port is asked, and General never asks it', async () => {
    operatorSwitches.length = 0;
    operatorSwitchOutcome = { kind: 'asked' };
    try {
      await harness.runCommand('account', 'use team');
      assert.match(harness.replies.at(-1)?.text ?? '', /not signed in/);
      isGeneralTopic = true;
      await harness.runCommand('account', 'use work');
      isGeneralTopic = false;
      assert.deepEqual(operatorSwitches, []);
    } finally {
      isGeneralTopic = false;
      operatorSwitchOutcome = null;
    }
  });

  it('in General, `use` sets the instance default and moves every session', async () => {
    isGeneralTopic = true;
    const callsBefore = applyEverywhereCalls;
    await harness.runCommand('account', 'use work');
    assert.equal(harness.state.getClaudeProfileGlobalDefault(), 'work');
    assert.equal(applyEverywhereCalls, callsBefore + 1);
    assert.match(harness.replies.at(-1)?.text ?? '', /Claude account for all topics: work/);
    isGeneralTopic = false;
  });

  it('`remove`: the instance default is refused', async () => {
    await harness.runCommand('account', 'remove work');
    assert.match(harness.replies.at(-1)?.text ?? '', /work is the account for all topics/);
    assert.ok(fs.existsSync(path.join(dataDir, 'claude-profiles', 'work')));
  });

  it('`remove` of a picked profile drops the picks (counted) and the directory, through the confirm button too', async () => {
    const teamDir = path.join(dataDir, 'claude-profiles', 'team');
    setStatus(teamDir, { loggedIn: true, email: 'team@example.com', subscriptionType: 'pro', orgName: null, authMethod: 'claude.ai', apiKeySource: null, billing: 'subscription' });
    await harness.runCommand('account', 'use team');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'team');
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    await harness.tapButton(picker!.messageId!, 'acct_rm_menu'); // the old sub-picker still answers
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['acct_rm_work'], ['acct_rm_team'], ['acct_back']]);
    await harness.tapButton(picker!.messageId!, 'acct_rm_team'); // the same data the row's 🗑 sends
    assert.match(harness.edits.at(-1)?.text ?? '', /Remove profile team \(team@example\.com\)\? .* 1 topic/);
    const callsBefore = applyEverywhereCalls;
    await harness.tapButton(picker!.messageId!, 'acct_rmok_team');
    assert.equal(harness.state.getClaudeProfileRecord('team'), undefined);
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), undefined, 'the pick that named it is dropped');
    assert.equal(fs.existsSync(teamDir), false);
    assert.equal(applyEverywhereCalls, callsBefore + 1);
    assert.doesNotMatch(harness.edits.at(-1)?.text ?? '', /team —/, 'the picker re-rendered without it');
    assert.equal(keyToString(appliedKeys[0]), keyToString(harness.key));
  });

  it('the auto-switch setting moved to /limits: the picker has no toggle button, only a pointer; the old buttons and the text verb still work', async () => {
    assert.equal(harness.state.checkIsClaudeAutoSwitchOnLimitEnabled(harness.key), true);
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /\/limits/);
    assert.equal(harness.getKeyboardData(picker).some((row) => row[0].startsWith('acct_autosw_')), false);
    await harness.tapButton(picker!.messageId!, 'acct_autosw_on'); // an old keyboard
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), true);
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), true, 'a topic tap never touches the instance default');
    await harness.runCommand('account', 'autoswitch off');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), false);
    assert.match(harness.replies.at(-1)?.text ?? '', /auto switch OFF for this topic/, 'the verb goes through the /limits port');
    await harness.runCommand('account', 'autoswitch maybe');
    assert.match(harness.replies.at(-1)?.text ?? '', /^Usage: /);
  });

  it('a tap\'s confirmation reaches the user whole: as the toast when it fits, else cut for the toast and posted in full as a message', async () => {
    await harness.runCommand('account');
    const picker = harness.replies.at(-1)?.messageId;
    assert.ok(picker);
    try {
      autoSwitchWordingOverride = 'The short confirmation.';
      let repliesBefore = harness.replies.length;
      await harness.tapButton(picker, 'acct_autosw_on');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'The short confirmation.');
      assert.equal(harness.replies.length, repliesBefore, 'a toast that fits needs no message');

      autoSwitchWordingOverride = `Switching on limit is on. ${'Every account that has room is tried before the wait. '.repeat(8)}`.trimEnd();
      assert.ok(autoSwitchWordingOverride.length > 200, 'precondition: longer than a toast holds');
      repliesBefore = harness.replies.length;
      await harness.tapButton(picker, 'acct_autosw_on');
      const toast = harness.fakeTelegram.callbackAnswers.at(-1) ?? '';
      assert.ok(toast.length <= 200 && toast.endsWith('…') && autoSwitchWordingOverride.startsWith(toast.slice(0, -1)), 'the toast is the start of the text, cut to fit');
      assert.equal(harness.replies[repliesBefore]?.text, autoSwitchWordingOverride, 'the whole text, as a message');
    } finally {
      autoSwitchWordingOverride = null;
    }
  });

  it('the OpenCode part: a topic\'s provider row is [pick] [🔑] [🔌]; the 🔌 asks first and only the confirmation disconnects', async () => {
    openCodeProviders = ['openai', 'openrouter'];
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    assert.match(screen.text ?? '', /OpenCode providers \(connected\):\n• openai\n• openrouter/);
    const rows = harness.getKeyboardData(screen);
    assert.deepEqual(rows.filter((row) => row[0].startsWith('acct_ocuse_')), [['acct_ocuse_0', 'acct_dcre_0', 'acct_dc_0'], ['acct_ocuse_1', 'acct_dcre_1', 'acct_dc_1']], 'a provider row mirrors an account row: pick, 🔑 connect again, 🔌 disconnect');
    assert.deepEqual(harness.getKeyboardLabels(screen).find((row) => row.some((label) => label.includes('openrouter'))), ['openrouter', '🔑', '🔌'], 'the pick names the provider; the two icons are the same as an account row\'s');
    assert.deepEqual(rows.at(-2)?.slice(-2), ['acct_add', 'acct_ocadd']);
    assert.deepEqual(rows.at(-1), ['acct_addapi']);
    await harness.tapButton(screen.messageId!, 'acct_dc_1');
    assert.match(harness.edits.at(-1)?.text ?? '', /Disconnect openrouter\?/);
    assert.deepEqual(disconnected, [], 'asking disconnects nothing');
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['acct_dcok_1'], ['acct_back']]);
    await harness.tapButton(screen.messageId!, 'acct_dcok_1');
    assert.deepEqual(disconnected, [{ key: harness.key, providerId: 'openrouter' }]);
    assert.equal(harness.getKeyboardData(harness.edits.at(-1)).some((row) => row[0] === 'acct_ocuse_0'), true, 'the screen is re-rendered in place');
  });

  it('in General a provider row stays connect / disconnect only: [🔌 Disconnect X] [🔑], no pick', async () => {
    openCodeProviders = ['openai', 'openrouter'];
    isGeneralTopic = true;
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      const rows = harness.getKeyboardData(screen);
      assert.deepEqual(rows.filter((row) => row[0].startsWith('acct_dc_')), [['acct_dc_0', 'acct_dcre_0'], ['acct_dc_1', 'acct_dcre_1']]);
      assert.equal(rows.flat().some((data) => data.startsWith('acct_ocuse_')), false);
      assert.deepEqual(harness.getKeyboardLabels(screen).find((row) => row.some((label) => label.includes('openrouter'))), ['🔌 Disconnect openrouter', '🔑']);
      assert.match(screen.text ?? '', /Tap an account to use it in all topics\. ✏️ renames an account, 🔑 signs an account or provider in again, 🗑 removes an account, 🔌 disconnects a provider\./);
      await harness.tapButton(screen.messageId!, 'acct_ocuse_0'); // an old keyboard from a topic
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'An OpenCode model is picked inside a topic.');
    } finally {
      isGeneralTopic = false;
    }
  });

  it('the title and the ✓ say where the topic REALLY runs: the account its session runs on (not the pick), OpenCode with its model, none while OpenCode\'s model is unknown', async () => {
    openCodeProviders = [];
    const savedOverride = harness.state.getClaudeProfileOverride(harness.key);
    await harness.state.setClaudeProfileOverride(harness.key, 'default');
    try {
      topicRun = { family: 'claude', rung: { backend: 'claude', profile: 'work', model: null } };
      await harness.runCommand('accounts');
      let screen = harness.replies.at(-1)!;
      assert.match(screen.text ?? '', /^👤 This topic runs on: Claude «work»\n\n• Main — .*\n✓ work — /, 'the session runs on «work» although the pick is «default» (a switch is deferred)');
      assert.deepEqual(harness.getKeyboardLabels(screen).slice(0, 2).map((row) => row[0].startsWith('✓')), [false, true]);

      topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' } };
      await harness.runCommand('accounts');
      screen = harness.replies.at(-1)!;
      assert.match(screen.text ?? '', /^👤 This topic runs on: OpenCode openai\/gpt-5\n\n• Main — /);
      assert.equal(harness.getKeyboardLabels(screen).flat().some((label) => label.startsWith('✓')), false, 'no Claude account carries the ✓ while OpenCode runs');

      topicRun = { family: 'opencode', rung: null };
      await harness.runCommand('accounts');
      assert.match(harness.replies.at(-1)?.text ?? '', /^👤 This topic runs on: OpenCode\n\n/, 'an unknown OpenCode model is just OpenCode');

      topicRun = { family: null, rung: null };
      await harness.runCommand('accounts');
      assert.match(harness.replies.at(-1)?.text ?? '', /^👤 This topic runs on: Claude «Main»\n\n✓ Main — /, 'with no agent the next start\'s account (the pick) is where it will run');
    } finally {
      await harness.state.setClaudeProfileOverride(harness.key, savedOverride ?? null);
      topicRun = { family: null, rung: null };
    }
  });

  it('a provider signed in through a ChatGPT subscription shows its usage like an account; an API-key provider says so; the provider the topic runs on carries the ✓ and its model', async () => {
    openCodeProviders = ['openai', 'openrouter', 'google'];
    const inHours = (hours: number): string => new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString();
    harness.state.setOpenCodeProviderUsage('openai', {
      authKind: 'subscription',
      usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets: [{ kind: 'session', percent: 12, resetsAt: inHours(3), scopeModel: null }, { kind: 'weekly_all', percent: 40, resetsAt: inHours(100), scopeModel: null }] },
    });
    harness.state.setOpenCodeProviderUsage('openrouter', { authKind: 'apiKey' });
    harness.state.setOpenCodeProviderUsage('google', { authKind: 'subscription' });
    topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' } };
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      assert.match(screen.text ?? '', /🔌 OpenCode providers \(connected\):\n✓ openai — ChatGPT subscription\n {4}⏱ 5h 12% 🔄 in 3h · week 40% 🔄 in 4d \d+h\n• openrouter — API key\n• google\n/);
      assert.deepEqual(harness.getKeyboardLabels(screen).filter((row) => row.length === 3 && row[1] === '🔑' && row[2] === '🔌').map((row) => row[0]), ['✓ openai · gpt-5', 'openrouter', 'google']);
      isGeneralTopic = true;
      await harness.runCommand('accounts');
      assert.match(harness.replies.at(-1)?.text ?? '', /\n• openai — ChatGPT subscription\n {4}⏱ 5h 12%/, 'General shows the usage too, with no ✓ on a provider');
    } finally {
      isGeneralTopic = false;
      topicRun = { family: null, rung: null };
      harness.state.setOpenCodeProviderUsage('openai', { authKind: 'unknown' });
      harness.state.setOpenCodeProviderUsage('openrouter', { authKind: 'unknown' });
      harness.state.setOpenCodeProviderUsage('google', { authKind: 'unknown' });
    }
  });

  it('a provider row opens its model page (the shared one: ✓ on the running model, ⛔ on a limited one, Back to /accounts); a pick goes through the switch path and the screen returns', async () => {
    openCodeProviders = ['openai', 'openrouter'];
    openCodeModels = ['openai/gpt-5', 'openai/gpt-5-mini', 'openrouter/deepseek-chat'];
    topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' } };
    await harness.state.setOpenCodeModelLimitedUntil('openai/gpt-5-mini', new Date(Date.now() + 3_600_000 * 2).toISOString());
    await harness.state.setBinding(harness.key, 'folder');
    operatorSwitches.length = 0;
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, 'acct_ocuse_0');
      const page = harness.edits.at(-1)!;
      assert.equal(page.text, 'OpenCode · openai — pick the model for this topic:');
      const labels = harness.getKeyboardLabels(page);
      assert.equal(labels[0][0], 'gpt-5 ✓');
      assert.match(labels[1][0], /^gpt-5-mini ⛔ /);
      assert.deepEqual(harness.getKeyboardData(page), [['acct_ocm_0'], ['acct_ocm_1'], ['acct_back']]);
      assert.equal(labels.at(-1)?.[0], '⬅️ Back');

      await harness.tapButton(screen.messageId!, 'acct_ocm_1');
      assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5-mini' } }]);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '✅ This topic runs on OpenCode openai/gpt-5-mini.');
      assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/, 'back on the screen');

      // «Back» returns to the screen too; a model button of a screen that shows no page is out of date.
      await harness.tapButton(screen.messageId!, 'acct_ocuse_0');
      await harness.tapButton(screen.messageId!, 'acct_back');
      assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/);
      const editsBefore = harness.edits.length;
      await harness.tapButton(screen.messageId!, 'acct_ocm_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
      assert.equal(operatorSwitches.length, 1, 'the stale model button switched nothing');
      assert.equal(harness.edits.length, editsBefore + 1);
    } finally {
      await harness.state.setOpenCodeModelLimitedUntil('openai/gpt-5-mini', null);
      await harness.state.removeBinding(harness.key);
      topicRun = { family: null, rung: null };
    }
  });

  it('a provider with ONE model is picked at once (unless the topic runs on it); a refusal keeps the page, an asked question has no toast', async () => {
    openCodeProviders = ['solo', 'openrouter'];
    openCodeModels = ['solo/only', 'openrouter/a', 'openrouter/b'];
    topicRun = { family: 'claude', rung: { backend: 'claude', profile: 'default', model: null } };
    await harness.state.setBinding(harness.key, 'folder');
    operatorSwitches.length = 0;
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, 'acct_ocuse_0');
      assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'solo', modelId: 'only' } }]);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '✅ This topic runs on OpenCode solo/only.');

      operatorSwitchOutcome = { kind: 'asked' };
      await harness.tapButton(screen.messageId!, 'acct_ocuse_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '', 'the hand-over question is the answer');

      operatorSwitchOutcome = { kind: 'refused', text: '⚠️ no luck' };
      await harness.tapButton(screen.messageId!, 'acct_ocuse_1');
      await harness.tapButton(screen.messageId!, 'acct_ocm_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '⚠️ no luck');
      assert.match(harness.edits.at(-1)?.text ?? '', /pick the model for this topic/, 'a refusal leaves the page');

      topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'solo', modelId: 'only' } };
      operatorSwitchOutcome = null;
      operatorSwitches.length = 0;
      await harness.runCommand('accounts');
      await harness.tapButton(harness.replies.at(-1)!.messageId!, 'acct_ocuse_0');
      assert.deepEqual(operatorSwitches, [], 'the topic runs on the provider already: its page opens instead');
      assert.equal(harness.getKeyboardLabels(harness.edits.at(-1))[0][0], 'only ✓');
    } finally {
      operatorSwitchOutcome = null;
      await harness.state.removeBinding(harness.key);
      topicRun = { family: null, rung: null };
    }
  });

  it('the open model pages are remembered for the newest 50 screens only: a page left far back in the history is out of date and switches nothing', async () => {
    openCodeProviders = ['openai'];
    openCodeModels = ['openai/gpt-5', 'openai/gpt-5-mini'];
    topicRun = { family: 'claude', rung: { backend: 'claude', profile: 'default', model: null } };
    await harness.state.setBinding(harness.key, 'folder');
    operatorSwitches.length = 0;
    try {
      await harness.runCommand('accounts');
      const oldest = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(oldest, 'acct_ocuse_0');
      assert.match(harness.edits.at(-1)?.text ?? '', /pick the model for this topic/, 'the page of the first screen is open');
      for (let newer = 0; newer < 50; newer += 1) {
        await harness.runCommand('accounts');
        await harness.tapButton(harness.replies.at(-1)!.messageId!, 'acct_ocuse_0');
      }
      await harness.tapButton(oldest, 'acct_ocm_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
      assert.deepEqual(operatorSwitches, [], 'the forgotten page switched nothing');
    } finally {
      await harness.state.removeBinding(harness.key);
      topicRun = { family: null, rung: null };
    }
  });

  it('an unbound topic is told to bind a folder before it picks a provider', async () => {
    openCodeProviders = ['openai'];
    openCodeModels = ['openai/gpt-5', 'openai/gpt-5-mini'];
    operatorSwitches.length = 0;
    await harness.runCommand('accounts');
    await harness.tapButton(harness.replies.at(-1)!.messageId!, 'acct_ocuse_0');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '📁 Bind a folder first: /bind <subdir>. The agent only ever runs inside the bound folder.');
    await harness.runCommand('accounts', 'use openai/gpt-5');
    assert.equal(harness.replies.at(-1)?.text, '📁 Bind a folder first: /bind <subdir>. The agent only ever runs inside the bound folder.');
    assert.deepEqual(operatorSwitches, []);
  });

  it('`/accounts use <provider>/<model>` is the typed form of a provider pick: the same switch path; never in General; a value that is no provider/model gets the usage', async () => {
    await harness.state.setBinding(harness.key, 'folder');
    operatorSwitches.length = 0;
    try {
      await harness.runCommand('accounts', 'use openrouter/anthropic/claude-sonnet-4.5');
      assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'openrouter', modelId: 'anthropic/claude-sonnet-4.5' } }]);
      assert.equal(harness.replies.at(-1)?.text, 'Model: openrouter/anthropic/claude-sonnet-4.5 (the /model reply)', 'a typed command is answered with the route\'s own line');

      const repliesBefore = harness.replies.length;
      operatorSwitchOutcome = { kind: 'asked' };
      await harness.runCommand('accounts', 'use openai/gpt-5');
      assert.equal(harness.replies.length, repliesBefore, 'the question is the answer: nothing more is posted');
      operatorSwitchOutcome = null;

      await harness.runCommand('accounts', 'use /gpt-5');
      assert.match(harness.replies.at(-1)?.text ?? '', /^Usage: \/accounts/);

      isGeneralTopic = true;
      operatorSwitches.length = 0;
      await harness.runCommand('accounts', 'use openai/gpt-5');
      assert.equal(harness.replies.at(-1)?.text, 'An OpenCode model is picked inside a topic.');
      assert.deepEqual(operatorSwitches, []);
    } finally {
      isGeneralTopic = false;
      operatorSwitchOutcome = null;
      await harness.state.removeBinding(harness.key);
    }
  });

  it('the provider snapshot belongs to its CHAT: a disconnect tap from another chat on the same message id resolves no provider', async () => {
    openCodeProviders = ['openai', 'openrouter'];
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    const editsBefore = harness.edits.length;
    await harness.asForeignChat(() => harness.tapButton(screen.messageId!, 'acct_dc_1'));
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
    assert.ok(!harness.edits.slice(editsBefore).some((edit) => /Disconnect openrouter\?/.test(edit.text)), 'no confirmation for a provider of another chat\'s screen');
    await harness.tapButton(screen.messageId!, 'acct_dc_1');
    assert.match(harness.edits.at(-1)?.text ?? '', /Disconnect openrouter\?/, 'this chat\'s own tap still resolves against its snapshot');
  });

  it('a disconnect tap on a message with no provider snapshot (or an index past it) only re-renders', async () => {
    const stray = (await harness.core.replyToThread(harness.key, 'an old screen'))!;
    const editsBefore = harness.edits.length;
    await harness.tapButton(stray, 'acct_dcok_0');
    assert.equal(disconnected.length, 1, 'nothing more was disconnected');
    assert.equal(harness.edits.length, editsBefore + 1);
  });

  it('«➕ OpenCode provider» arms a provider-id capture: the next plain message starts the /connect flow for it; a bad id keeps it armed; /esc-style cancel disarms', async () => {
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    await harness.tapButton(screen.messageId!, 'acct_ocadd');
    assert.match(harness.replies.at(-1)?.text ?? '', /Which OpenCode provider\?/);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
    await accounts.submitProfileName(harness.key, 'bad!id');
    assert.match(harness.replies.at(-1)?.text ?? '', /Invalid provider id/);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
    await accounts.submitProfileName(harness.key, ' OpenRouter ');
    assert.deepEqual(startedConnects, [{ key: harness.key, providerId: 'openrouter' }]);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false);
    await harness.tapButton(screen.messageId!, 'acct_ocadd');
    assert.equal(accounts.cancelProfileNameCapture(harness.key), 'add');
  });

  it('«➕ Claude account» still arms the profile-name capture, not the provider one', async () => {
    await harness.runCommand('accounts');
    await harness.tapButton(harness.replies.at(-1)!.messageId!, 'acct_add');
    assert.match(harness.replies.at(-1)?.text ?? '', /Name for the new Claude account — anything up to 40 characters/);
    const before = startedConnects.length;
    await accounts.submitProfileName(harness.key, '   ');
    assert.match(harness.replies.at(-1)?.text ?? '', /The name is empty/);
    assert.equal(startedConnects.length, before);
    accounts.cancelProfileNameCapture(harness.key);
  });

  it('`add <name> api` creates an API account: recorded as billed to the API, its sign-in is the Claude Console one', async () => {
    await harness.runCommand('accounts', 'add console api');
    const dir = path.join(dataDir, 'claude-profiles', 'console');
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'the same layout as any account');
    assert.equal(harness.state.getClaudeProfileRecord('console')?.billing, 'api');
    assert.deepEqual(startedLogins.at(-1), { key: harness.key, profile: { name: 'console', configDir: dir, billing: 'api' } });
    assert.match(harness.replies.at(-1)?.text ?? '', /API account console created \(billed to a Claude Console organization's API credits\)/);
  });

  it('«➕ Claude API account» asks for the name; the answer creates an API account', async () => {
    await harness.runCommand('accounts');
    await harness.tapButton(harness.replies.at(-1)!.messageId!, 'acct_addapi');
    assert.match(harness.replies.at(-1)?.text ?? '', /Name for the new API account/);
    // A key pasted where the name was asked is a secret: deleted, never echoed, the name asked again.
    const pastedKey = `sk-ant-api03-${'n'.repeat(40)}`;
    const keyMessageId = 9_001;
    const startedBefore = startedLogins.length;
    await accounts.submitProfileName(harness.key, pastedKey, keyMessageId);
    assert.ok(harness.deletedMessageIds.includes(keyMessageId), 'the key message is deleted');
    assert.match(harness.replies.at(-1)?.text ?? '', /looked like an Anthropic key/);
    assert.ok(harness.replies.every((reply) => !(reply.text ?? '').includes(pastedKey)), 'the key is never echoed');
    assert.equal(startedLogins.length, startedBefore, 'no account was created from it');
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true, 'the name is still asked');
    await accounts.submitProfileName(harness.key, 'credits');
    assert.equal(harness.state.getClaudeProfileRecord('credits')?.billing, 'api');
    assert.equal(startedLogins.at(-1)?.profile.billing, 'api');
    await harness.runCommand('accounts', 'remove credits');
  });

  it('a key typed on the /accounts command line is deleted with its message, never echoed and never taken', async () => {
    const typedKey = `sk-ant-api03-${'c'.repeat(40)}`;
    const commandMessageId = 9_002;
    const startedBefore = startedLogins.length;
    await harness.runCommand('accounts', `add inline api ${typedKey}`, commandMessageId);
    assert.ok(harness.deletedMessageIds.includes(commandMessageId), 'the command message is deleted');
    assert.match(harness.replies.at(-1)?.text ?? '', /That command carried an Anthropic key/);
    assert.ok(harness.replies.every((reply) => !(reply.text ?? '').includes(typedKey)), 'the key is never echoed');
    assert.equal(startedLogins.length, startedBefore, 'no sign-in was started');
    assert.equal(harness.state.getClaudeProfileRecord('inline'), undefined, 'no account was created');
  });

  it('a pasted key the API refuses is not stored; an accepted one is kept 0600 in that account\'s directory, the account probed, recorded and applied', async () => {
    const dir = path.join(dataDir, 'claude-profiles', 'console');
    const apiKey = `sk-ant-api03-${'z'.repeat(40)}`;
    apiKeyCheck = 'invalid';
    const refused = await accounts.onClaudeProfileApiKey(harness.key, { name: 'console', configDir: dir, billing: 'api' }, apiKey);
    assert.match(refused, /The API refused that key/);
    assert.equal(fs.existsSync(path.join(dir, 'charness-api-key')), false);

    apiKeyCheck = 'valid';
    setStatus(dir, { loggedIn: true, email: null, subscriptionType: null, orgName: null, authMethod: 'api_key_helper', apiKeySource: 'apiKeyHelper', billing: 'api' });
    const callsBefore = applyEverywhereCalls;
    const changedBefore = accountsChangedCalls;
    const stored = await accounts.onClaudeProfileApiKey(harness.key, { name: 'console', configDir: dir, billing: 'api' }, apiKey);
    assert.equal(accountsChangedCalls, changedBefore + 1, 'a stored key runs the accounts\' round at once');
    assert.match(stored, /API key stored for account console \(the API accepted it\)/);
    assert.ok(!stored.includes(apiKey), 'the key is never echoed');
    assert.equal(fs.readFileSync(path.join(dir, 'charness-api-key'), 'utf8').trim(), apiKey);
    assert.equal(fs.statSync(path.join(dir, 'charness-api-key')).mode & 0o777, 0o600);
    assert.deepEqual(checkedApiKeys, [apiKey, apiKey]);
    const record = harness.state.getClaudeProfileRecord('console');
    assert.equal(record?.loggedIn, true);
    assert.equal(record?.billing, 'api');
    assert.ok(!JSON.stringify(harness.state.getAllClaudeProfileInfos()).includes(apiKey), 'never in state');
    assert.equal(applyEverywhereCalls, callsBefore + 1);

    // The list names Claude accounts but not this one: the confirmation ends with the one step left (prose, no button) — also for an unverified key.
    assert.doesNotMatch(stored, /limits_autoswitch/, 'a list that holds the account (or names none) adds nothing');
    isMissingFromLimitsList = true;
    try {
      const storedOutsideList = await accounts.onClaudeProfileApiKey(harness.key, { name: 'console', configDir: dir, billing: 'api' }, apiKey);
      assert.match(storedOutsideList, /API key stored for account console \(the API accepted it\)[^\n]*\n💡 Account console is not in the \/limits_autoswitch list yet — add it there so topics and agents use it\.$/);
      apiKeyCheck = 'unknown';
      assert.match(await accounts.onClaudeProfileApiKey(harness.key, { name: 'console', configDir: dir, billing: 'api' }, apiKey), /could not be reached[^\n]*\n💡 Account console is not in the \/limits_autoswitch list/);
    } finally {
      isMissingFromLimitsList = false;
      apiKeyCheck = 'valid';
    }

    // A key for a name that is not an added account (here: `default`, which is ~/.claude) is refused.
    assert.match(await accounts.onClaudeProfileApiKey(harness.key, { name: 'default', configDir: null, billing: 'api' }, apiKey), /only for an added API account/);
  });

  it('an API account\'s row and button say it is billed per use; its re-login is the Console one; picking it says so', async () => {
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    assert.match(screen.text ?? '', /• console — 💳 API key · pay per use/, 'a pasted key: no email to show');
    assert.ok(harness.getKeyboardLabels(screen).flat().some((label) => label === 'console 💳'), 'no email to show: the name once');

    await harness.runCommand('accounts', 'login console');
    assert.equal(startedLogins.at(-1)?.profile.billing, 'api', 'the re-login is the Console one');

    applyOutcome = 'respawned';
    await harness.runCommand('accounts', 'use console');
    assert.match(harness.replies.at(-1)?.text ?? '', /account for this topic: console\.[^\n]*\n💳 This account is billed per request/);
    isGeneralTopic = true;
    try {
      await harness.runCommand('accounts', 'use console');
      assert.match(harness.replies.at(-1)?.text ?? '', /all topics: console\.[^\n]*\n💳 [^\n]*every topic that uses the account for all topics now costs money/);
      await harness.runCommand('accounts', 'use default');
    } finally {
      isGeneralTopic = false;
    }
    await harness.state.setClaudeProfileOverride(harness.key, null);
  });

  it('records whether the default\'s sessions run on the key a Console login stored — the one fact the daily credit recheck may ask on — from every auth probe, both ways', async () => {
    const original = statusByDir.get(null);
    try {
      setStatus(null, { loggedIn: true, email: 'me@example.com', subscriptionType: null, orgName: null, authMethod: 'api_key', apiKeySource: '/login managed key', billing: 'api' });
      await harness.runCommand('accounts');
      assert.equal(harness.state.getClaudeProfileInfo('default')?.isConsoleLoginKey, true);

      setStatus(null, { loggedIn: true, email: 'me@example.com', subscriptionType: null, orgName: null, authMethod: 'api_key_helper', apiKeySource: 'apiKeyHelper', billing: 'api' });
      await harness.runCommand('accounts');
      assert.equal(harness.state.getClaudeProfileInfo('default')?.isConsoleLoginKey, false, 'a helper replaced the login\'s key: the stored one is no longer the sessions\' key');
    } finally {
      statusByDir.set(null, original ?? null);
      await harness.runCommand('accounts');
    }
  });

  it('the operator\'s own act on an API account marked used up — a pasted key, a pick in General — lifts the mark but KEEPS the refusal as unconfirmed, so the first turn that goes through still renews it', async () => {
    const dir = path.join(dataDir, 'claude-profiles', 'console');
    const refusedAt = '2026-11-07T09:00:00.000Z';
    apiKeyCheck = 'valid';
    setStatus(dir, { loggedIn: true, email: null, subscriptionType: null, orgName: null, authMethod: 'api_key_helper', apiKeySource: 'apiKeyHelper', billing: 'api' });

    harness.state.setClaudeProfileCreditExhausted('console', refusedAt);
    await accounts.onClaudeProfileApiKey(harness.key, { name: 'console', configDir: dir, billing: 'api' }, `sk-ant-api03-${'y'.repeat(40)}`);
    const afterKey = harness.state.getClaudeProfileRecord('console');
    assert.deepEqual([afterKey?.creditExhaustedAt, afterKey?.creditUnconfirmedSince], [undefined, refusedAt], 'a pasted key');

    harness.state.setClaudeProfileCreditExhausted('console', '2026-11-08T09:00:00.000Z');
    isGeneralTopic = true;
    try {
      await harness.runCommand('accounts', 'use console');
      await harness.runCommand('accounts', 'use default');
    } finally {
      isGeneralTopic = false;
    }
    const afterPick = harness.state.getClaudeProfileRecord('console');
    assert.deepEqual([afterPick?.creditExhaustedAt, afterPick?.creditUnconfirmedSince], [undefined, '2026-11-08T09:00:00.000Z'], 'the pick in General');
  });

  it('a Console sign-in that created its key replaces an older pasted key; the record takes what the sessions see', async () => {
    const dir = path.join(dataDir, 'claude-profiles', 'console');
    assert.equal(fs.existsSync(path.join(dir, 'charness-api-key')), true);
    const consoleStatus: ClaudeAuthStatus = {
      loggedIn: true, email: 'ops@example.com', subscriptionType: null, orgName: 'Example Org',
      authMethod: 'api_key', apiKeySource: '/login managed key', billing: 'api',
    };
    setStatus(dir, consoleStatus);
    await accounts.onClaudeProfileAuthStatus(harness.key, { name: 'console', configDir: dir, billing: 'api' }, consoleStatus);
    assert.equal(fs.existsSync(path.join(dir, 'charness-api-key')), false, 'the latest sign-in wins');
    assert.equal(harness.state.getClaudeProfileRecord('console')?.email, 'ops@example.com');
    await harness.runCommand('accounts');
    assert.match(harness.replies.at(-1)?.text ?? '', /• console — ops@example\.com, 💳 API · pay per use/);
  });

  it('a FAILED Console sign-in over a working pasted key leaves the account signed in (the record takes the sessions\' probe)', async () => {
    const dir = path.join(dataDir, 'claude-profiles', 'console');
    fs.writeFileSync(path.join(dir, 'charness-api-key'), `sk-ant-api03-${'y'.repeat(40)}\n`, { mode: 0o600 });
    setStatus(dir, { loggedIn: true, email: null, subscriptionType: null, orgName: null, authMethod: 'api_key_helper', apiKeySource: 'apiKeyHelper', billing: 'api' });
    await accounts.onClaudeProfileAuthStatus(harness.key, { name: 'console', configDir: dir, billing: 'api' }, {
      loggedIn: false, email: null, subscriptionType: null, orgName: null, authMethod: 'none', apiKeySource: null, billing: null,
    });
    assert.equal(fs.existsSync(path.join(dir, 'charness-api-key')), true, 'a failed sign-in removes nothing');
    assert.equal(harness.state.getClaudeProfileRecord('console')?.loggedIn, true);
    await harness.runCommand('accounts', 'remove console');
    assert.equal(harness.state.getClaudeProfileRecord('console'), undefined);
    assert.equal(fs.existsSync(dir), false, 'the key goes with the account\'s directory');
  });

  it('a provider list that cannot be read leaves the Claude half of the screen intact', async () => {
    openCodeProviders = [];
    await harness.runCommand('accounts');
    assert.match(harness.replies.at(-1)?.text ?? '', /none connected yet/);
  });

  it('in General the toggle sets the instance default', async () => {
    isGeneralTopic = true;
    await harness.runCommand('account', 'autoswitch on');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), true);
    assert.match(harness.replies.at(-1)?.text ?? '', /ON for ALL topics/);
    await harness.runCommand('account', 'autoswitch off');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), false);
    isGeneralTopic = false;
  });

  it('a «connect again» tap on a provider row starts that provider\'s /connect flow', async () => {
    openCodeProviders = ['openai'];
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    const before = startedConnects.length;
    await harness.tapButton(screen.messageId!, 'acct_dcre_0');
    assert.deepEqual(startedConnects.at(-1), { key: harness.key, providerId: 'openai' });
    assert.equal(startedConnects.length, before + 1);
    openCodeProviders = [];
  });

  it('removing `default` signs ~/.claude out (only the stored login), asks first, hides the account until it is signed in again', async () => {
    // A decoy home: the login, an MCP token beside it, and the shared entries that must survive.
    fs.mkdirSync(path.join(homeClaudeDir, 'projects', 'p'), { recursive: true });
    fs.writeFileSync(path.join(homeClaudeDir, 'projects', 'p', 'chat.jsonl'), 'transcript');
    fs.writeFileSync(path.join(homeClaudeDir, 'settings.json'), '{"a":1}');
    fs.writeFileSync(path.join(homeClaudeDir, 'CLAUDE.md'), 'memory');
    const credentials = path.join(homeClaudeDir, '.credentials.json');
    fs.writeFileSync(credentials, JSON.stringify({ claudeAiOauth: { accessToken: 'decoy-token' }, mcpOAuth: { server: { token: 'keep' } } }), { mode: 0o600 });

    await harness.runCommand('account');
    const picker = harness.replies.at(-1)!;
    await harness.tapButton(picker.messageId!, 'acct_rm_default');
    const ask = harness.edits.at(-1);
    assert.match(ask?.text ?? '', /Sign out «Main» \(me@example\.com\)\?.*sessions running on it stop working/);
    assert.deepEqual(harness.getKeyboardData(ask), [['acct_rmok_default'], ['acct_back']]);
    assert.equal(fs.existsSync(credentials), true, 'asking removes nothing');

    setStatus(null, { loggedIn: false, email: null, subscriptionType: null, orgName: null, authMethod: 'none', apiKeySource: null, billing: null }); // what the CLI reports afterwards
    await harness.tapButton(picker.messageId!, 'acct_rmok_default');
    const left = JSON.parse(fs.readFileSync(credentials, 'utf8'));
    assert.deepEqual(left, { mcpOAuth: { server: { token: 'keep' } } }, 'only the subscription login is gone');
    assert.equal(fs.statSync(credentials).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(homeClaudeDir, 'projects', 'p', 'chat.jsonl'), 'utf8'), 'transcript');
    assert.equal(fs.readFileSync(path.join(homeClaudeDir, 'settings.json'), 'utf8'), '{"a":1}');
    assert.equal(fs.readFileSync(path.join(homeClaudeDir, 'CLAUDE.md'), 'utf8'), 'memory');
    assert.equal(harness.state.getClaudeProfileInfo('default')?.isRemoved, true);

    const rerendered = harness.edits.at(-1);
    assert.doesNotMatch(rerendered?.text ?? '', /Main — /, 'hidden from the list');
    assert.match(rerendered?.text ?? '', /The account «Main» \(~\/\.claude\) is signed out and hidden\. Sign it in again with \/accounts login Main\./);
    assert.equal(harness.getKeyboardData(rerendered).flat().some((data) => data.endsWith('_default')), false);
    const views = buildClaudeProfileUsageViews({ dataDir, records: harness.state.getAllClaudeProfileInfos() });
    assert.equal(views.some((view) => view.name === 'default'), false, 'and from the fallback ranking');

    // Signed in again (here: the status probe says so) — the account is back.
    setStatus(null, { loggedIn: true, email: 'me@example.com', subscriptionType: 'max', orgName: null, authMethod: 'claude.ai', apiKeySource: null, billing: 'subscription' });
    await harness.runCommand('account');
    assert.match(harness.replies.at(-1)?.text ?? '', /Main — me@example\.com/);
    assert.equal(harness.state.getClaudeProfileInfo('default')?.isRemoved, undefined);
  });

  // ── display names: ✏️ «Rename», ➕ with a free name, typed commands by name (the rules themselves: claudeProfileLabels.test.ts) ──

  it('✏️ under the accounts opens the account choice; a pick asks for the new name; the next plain message renames it — the id, its buttons and every pick stay — and the screen the ✏️ sat on shows the new name', async () => {
    await harness.state.setClaudeProfileOverride(harness.key, 'work');
    await harness.runCommand('accounts');
    const picker = harness.replies.at(-1)!;
    await harness.tapButton(picker.messageId!, 'acct_renmenu');
    const choice = harness.edits.at(-1)!;
    assert.equal(choice.messageId, picker.messageId, 'the choice opens in the screen\'s own message');
    assert.equal(choice.text, '✏️ Which account should be renamed?');
    const choiceData = harness.getKeyboardData(choice);
    assert.deepEqual([choiceData[0], choiceData[1], choiceData.at(-1)], [['acct_ren_default'], ['acct_ren_work'], ['acct_back']], 'every account, ~/.claude included, then Back');
    assert.deepEqual(harness.getKeyboardLabels(choice)[0], ['Main']);
    await harness.tapButton(picker.messageId!, 'acct_ren_work');
    assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/, 'the choice is consumed back into the screen');
    assert.match(harness.replies.at(-1)?.text ?? '', /^✏️ New name for «work» — anything up to 40 characters\. Only the name shown changes/);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
    const editsBefore = harness.edits.length;

    await accounts.submitProfileName(harness.key, '  Sergei.Solo@work  ');
    assert.equal(harness.state.getClaudeProfileRecord('work')?.label, 'Sergei.Solo@work');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'work', 'the topic\'s pick still names the id');
    assert.ok(fs.existsSync(path.join(dataDir, 'claude-profiles', 'work')), 'the folder keeps its name');
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false);
    assert.match(harness.replies.at(-1)?.text ?? '', /^✅ «work» is now called «Sergei\.Solo@work»\.$/);
    const rerendered = harness.edits.at(-1)!;
    assert.equal(harness.edits.length, editsBefore + 1);
    assert.equal(rerendered.messageId, picker.messageId, 'the screen is re-rendered in place');
    assert.match(rerendered.text ?? '', /^👤 This topic runs on: Claude «Sergei\.Solo@work»\n/);
    assert.match(rerendered.text ?? '', /\n✓ Sergei\.Solo@work — work@example\.com/);
    const workRow = harness.getKeyboardData(rerendered).find((row) => row[0] === 'acct_use_work');
    assert.deepEqual(workRow, ['acct_use_work', 'acct_login_work', 'acct_rm_work'], 'the buttons still carry the id');
    assert.match(harness.getKeyboardLabels(rerendered).find((row) => row[1] === '🔑' && row[0].includes('Sergei'))?.[0] ?? '', /^✓ Sergei\.Solo@work · work@example\.com$/);
  });

  it('a renamed name follows the same rules as a new one: another account\'s name or id is refused and the prompt stays armed; an account may go back to its id; a pasted key is deleted', async () => {
    await harness.runCommand('accounts', 'add spare');
    await harness.runCommand('accounts');
    const picker = harness.replies.at(-1)!;
    await harness.tapButton(picker.messageId!, 'acct_ren_spare');
    await accounts.submitProfileName(harness.key, 'SERGEI.SOLO@WORK');
    assert.match(harness.replies.at(-1)?.text ?? '', /^❌ The account «Sergei\.Solo@work» already has that name\. Send another one\./);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true, 'a refused name keeps the prompt armed');
    await accounts.submitProfileName(harness.key, 'Work');
    assert.match(harness.replies.at(-1)?.text ?? '', /^❌ That is the internal id of the account «Sergei\.Solo@work», so a typed command could not tell the two apart/);
    await accounts.submitProfileName(harness.key, 'main');
    assert.match(harness.replies.at(-1)?.text ?? '', /The account «Main» already has that name/, '~/.claude is «Main» until renamed: the name is taken');
    const keyMessageId = 9_101;
    await accounts.submitProfileName(harness.key, `sk-ant-api03-${'r'.repeat(40)}`, keyMessageId);
    assert.ok(harness.deletedMessageIds.includes(keyMessageId), 'the key message is deleted');
    assert.match(harness.replies.at(-1)?.text ?? '', /looked like an Anthropic key[^\n]*new name/);
    assert.equal(harness.state.getClaudeProfileRecord('spare')?.label, undefined);

    await accounts.submitProfileName(harness.key, 'Spare (team seat)');
    assert.equal(harness.state.getClaudeProfileRecord('spare')?.label, 'Spare (team seat)');
    await harness.tapButton(picker.messageId!, 'acct_ren_spare');
    await accounts.submitProfileName(harness.key, 'spare');
    assert.equal(harness.state.getClaudeProfileRecord('spare')?.label, undefined, 'back to its id: no display name of its own');
    assert.match(harness.replies.at(-1)?.text ?? '', /^✅ «Spare \(team seat\)» is now called «spare»\.$/);
    await harness.runCommand('accounts', 'remove spare');
  });

  it('/esc during ✏️ says the renaming is cancelled; a ✏️ of an account that is gone only answers the tap', async () => {
    await harness.runCommand('accounts');
    const picker = harness.replies.at(-1)!;
    await harness.tapButton(picker.messageId!, 'acct_ren_work');
    assert.equal(accounts.cancelProfileNameCapture(harness.key), 'rename', 'the bot words the cancel by what was armed (account.renameCancelled)');
    const repliesBefore = harness.replies.length;
    await harness.tapButton(picker.messageId!, 'acct_ren_nobody');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '❌ No profile named nobody. Run /accounts to see the list.');
    assert.equal(harness.replies.length, repliesBefore);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false);
  });

  it('~/.claude is renamed the same way: «Main» gives way to its own name everywhere on the screen, General\'s title included, and going back to «default» shows «Main» again', async () => {
    await harness.runCommand('accounts');
    await harness.tapButton(harness.replies.at(-1)!.messageId!, 'acct_ren_default');
    assert.match(harness.replies.at(-1)?.text ?? '', /New name for «Main»/);
    await accounts.submitProfileName(harness.key, 'Личный 🏠');
    assert.equal(harness.state.getClaudeProfileInfo('default')?.label, 'Личный 🏠');
    assert.equal(harness.state.getClaudeProfileRecord('default'), undefined, 'still no added profile');
    isGeneralTopic = true;
    try {
      await harness.runCommand('accounts', 'use личный 🏠');
      assert.match(harness.replies.at(-1)?.text ?? '', /^✅ Claude account for all topics: Личный 🏠\./);
      await harness.runCommand('accounts');
      const general = harness.replies.at(-1)?.text ?? '';
      assert.match(general, /^👤 Claude account for all topics: Личный 🏠\n\n✓ Личный 🏠 — me@example\.com/);
      assert.doesNotMatch(general, /Main|default/);
    } finally {
      isGeneralTopic = false;
    }
    await harness.tapButton(harness.replies.at(-1)!.messageId!, 'acct_ren_default');
    await accounts.submitProfileName(harness.key, 'default');
    assert.equal(harness.state.getClaudeProfileInfo('default')?.label, undefined);
    assert.match(harness.replies.at(-1)?.text ?? '', /^✅ «Личный 🏠» is now called «Main»\.$/);
  });

  it('typed commands take a display name or an id, case ignored; an unknown one says so with the name as typed', async () => {
    applyOutcome = 'inactive';
    await harness.runCommand('accounts', 'use SERGEI.SOLO@work');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'work');
    assert.match(harness.replies.at(-1)?.text ?? '', /account for this topic: work\./, 'the stand-in switch port words it by id; the bot\'s own words name it: fallback tests');
    await harness.runCommand('accounts', 'use Main');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'default');
    await harness.runCommand('accounts', 'use WORK');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'work');
    const startedBefore = startedLogins.length;
    await harness.runCommand('accounts', 'login sergei.solo@work');
    assert.equal(startedLogins.at(-1)?.profile.name, 'work');
    await harness.runCommand('accounts', 'login main');
    assert.deepEqual(startedLogins.at(-1)?.profile, { name: 'default', configDir: null });
    assert.equal(startedLogins.length, startedBefore + 2);
    await harness.runCommand('accounts', 'login Nobody Here');
    assert.equal(harness.replies.at(-1)?.text, '❌ No profile named Nobody Here. Run /accounts to see the list.');
    assert.equal(startedLogins.length, startedBefore + 2);
    await harness.runCommand('accounts', 'remove Nobody Here');
    assert.equal(harness.replies.at(-1)?.text, '❌ No profile named Nobody Here. Run /accounts to see the list.');
  });

  it('~/.claude\'s «Main» is taken in every language, whatever the topic\'s own: «Основной» or «Principal» in an English topic is refused', async () => {
    const startedBefore = startedLogins.length;
    for (const name of ['Основной', 'PRINCIPAL', 'メイン', 'მთავარი']) {
      await harness.runCommand('accounts', `add ${name}`);
      assert.match(harness.replies.at(-1)?.text ?? '', /^❌ The account «Main» already has that name\./, `${name}: ${harness.replies.at(-1)?.text}`);
    }
    assert.equal(startedLogins.length, startedBefore, 'no account was added');
  });

  it('an account added before display names with the id `main` never shares ~/.claude\'s name: ~/.claude reads «Main (~/.claude)», each typed name finds its own account, and a hint names a command that reaches the account it is about', async () => {
    // Before display names an operator could add a profile `main`; it has no display name, so it shows its id.
    fs.mkdirSync(path.join(dataDir, 'claude-profiles', 'main'), { recursive: true });
    await harness.state.upsertClaudeProfileRecord('main', { createdAt: '2026-01-01T00:00:00.000Z', loggedIn: true, email: 'old@example.com', subscriptionType: 'pro' });
    const mainDir = path.join(dataDir, 'claude-profiles', 'main');
    setStatus(mainDir, { loggedIn: true, email: 'old@example.com', subscriptionType: 'pro', orgName: null, authMethod: 'claude.ai', apiKeySource: null, billing: 'subscription' });
    try {
      await harness.runCommand('accounts');
      const text = harness.replies.at(-1)?.text ?? '';
      assert.match(text, /\n[✓•] Main \(~\/\.claude\) — me@example\.com/, `~/.claude is told apart: ${text}`);
      assert.match(text, /\n[✓•] main — old@example\.com/);
      const startedBefore = startedLogins.length;
      await harness.runCommand('accounts', 'login Main (~/.claude)');
      assert.deepEqual(startedLogins.at(-1)?.profile, { name: 'default', configDir: null }, 'the shown name finds ~/.claude');
      await harness.runCommand('accounts', 'login main');
      assert.equal(startedLogins.at(-1)?.profile.name, 'main', 'the id finds the added account');
      assert.equal(startedLogins.length, startedBefore + 2);

      // An account adopted from a folder by its id (`twin`) next to an account the operator called «Twin»: a hint about «Twin» types its id.
      await harness.state.upsertClaudeProfileRecord('twin', { createdAt: '2026-01-02T00:00:00.000Z', loggedIn: true });
      await harness.state.upsertClaudeProfileRecord('twin-2', { createdAt: '2026-01-03T00:00:00.000Z', loggedIn: false, label: 'Twin' });
      const twinDir = path.join(dataDir, 'claude-profiles', 'twin-2');
      setStatus(twinDir, { loggedIn: false, email: null, subscriptionType: null, orgName: null, authMethod: 'none', apiKeySource: null, billing: null });
      await harness.runCommand('accounts', 'use twin-2');
      assert.equal(harness.replies.at(-1)?.text, '⚠️ Profile Twin is not signed in. Run /accounts login twin-2 first.', '«Twin» typed would reach `twin`: the hint types the id');
      await harness.runCommand('accounts', 'use main');
      assert.ok(!(harness.replies.at(-1)?.text ?? '').includes('login main (~'), 'a name that finds its own account is typed as it is');
    } finally {
      for (const name of ['main', 'twin', 'twin-2']) await harness.state.removeClaudeProfileRecord(name);
      fs.rmSync(mainDir, { recursive: true, force: true });
    }
  });

  it('a pick button with no email to show names the account once — cut to fit, like any name on a button — and never repeats it as the detail', async () => {
    const long = 'Console billing for the whole team (EU)';
    assert.equal(Array.from(long).length, 39);
    await harness.state.upsertClaudeProfileRecord('teamapi', { createdAt: '2026-01-04T00:00:00.000Z', loggedIn: true, billing: 'api', label: long });
    setStatus(path.join(dataDir, 'claude-profiles', 'teamapi'), { loggedIn: true, email: null, subscriptionType: null, orgName: null, authMethod: 'api_key_helper', apiKeySource: 'apiKeyHelper', billing: 'api' });
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      const row = harness.getKeyboardLabels(screen)[harness.getKeyboardData(screen).findIndex((data) => data[0] === 'acct_use_teamapi')];
      assert.equal(row?.[0], 'Console billing for the… 💳');
      assert.match(screen.text ?? '', new RegExp(`\\n• ${long.replace(/[()]/g, '\\$&')} — 💳 API key · pay per use`), 'the text above still shows it whole');
    } finally {
      await harness.state.removeClaudeProfileRecord('teamapi');
    }
  });

  it('`id:menu` is refused with the reason — the picker\'s buttons use that word — and nothing is added', async () => {
    const startedBefore = startedLogins.length;
    await harness.runCommand('accounts', 'add Menu id:Menu');
    assert.equal(harness.replies.at(-1)?.text, '❌ «menu» is a word the account buttons use. An id is Latin letters a–z, digits, - and _ (a letter or a digit first), up to 32 characters; capitals become lowercase.');
    assert.equal(startedLogins.length, startedBefore);
    assert.equal(harness.state.getClaudeProfileRecord('menu'), undefined);
  });

  it('`id:<id>` naming a folder already on disk that is no account yet is refused like an id in use: the new account never starts on what that folder holds', async () => {
    const strayDir = path.join(dataDir, 'claude-profiles', 'stray');
    fs.mkdirSync(strayDir, { recursive: true });
    fs.writeFileSync(path.join(strayDir, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"someone-else"}}');
    const startedBefore = startedLogins.length;
    try {
      await harness.runCommand('accounts', 'add New one id:stray');
      assert.equal(harness.replies.at(-1)?.text, 'A profile named stray already exists.');
      assert.equal(startedLogins.length, startedBefore, 'no sign-in started');
      assert.equal(harness.state.getClaudeProfileRecord('stray'), undefined, 'no record made');
      assert.equal(fs.readFileSync(path.join(strayDir, '.credentials.json'), 'utf8'), '{"claudeAiOauth":{"accessToken":"someone-else"}}', 'the folder is left as it was');
    } finally {
      fs.rmSync(strayDir, { recursive: true, force: true });
    }
  });

  it('➕ takes any name: the id is derived from it (a number on a clash), the name is shown and kept, the sign-in runs under the id; `id:<id>` picks the id by hand', async () => {
    await harness.runCommand('accounts');
    await harness.tapButton(harness.replies.at(-1)!.messageId!, 'acct_add');
    await accounts.submitProfileName(harness.key, 'Работа');
    const rabotaDir = path.join(dataDir, 'claude-profiles', 'rabota');
    assert.ok(fs.existsSync(rabotaDir));
    assert.equal(harness.state.getClaudeProfileRecord('rabota')?.label, 'Работа');
    assert.deepEqual(startedLogins.at(-1), { key: harness.key, profile: { name: 'rabota', configDir: rabotaDir } });
    assert.match(harness.replies.at(-1)?.text ?? '', /Profile Работа created/);

    // A folder already on disk (left by hand, no record) is never reused for a derived id.
    fs.mkdirSync(path.join(dataDir, 'claude-profiles', 'sergei-solo-home'), { recursive: true });
    await harness.runCommand('accounts', 'add Sergei.Solo@home');
    assert.equal(harness.state.getClaudeProfileRecord('sergei-solo-home-2')?.label, 'Sergei.Solo@home');
    fs.rmSync(path.join(dataDir, 'claude-profiles', 'sergei-solo-home'), { recursive: true, force: true });

    await harness.runCommand('accounts', 'add Ada (worker) id:ADA');
    assert.equal(harness.state.getClaudeProfileRecord('ada')?.label, 'Ada (worker)');
    assert.equal(startedLogins.at(-1)?.profile.name, 'ada', 'a typed id is lowercased');

    const longName = 'Sergei Solomatkin — corporate team seat 2';
    assert.equal(Array.from(longName).length, 41);
    await harness.runCommand('accounts', `add ${longName.slice(0, -2)}`);
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    assert.match(screen.text ?? '', /\n• Sergei Solomatkin — corporate team seat — not signed in/, 'the text shows a long name whole');
    assert.ok(harness.getKeyboardLabels(screen).some((row) => row[0] === 'Sergei Solomatkin — cor… · not signed in'), 'a button cuts it with an ellipsis');

    for (const name of ['rabota', 'sergei-solo-home-2', 'ada', 'sergei-solomatkin-corporate-team']) await harness.state.removeClaudeProfileRecord(name);
  });

  it('a credentials file that holds only the login is deleted with it; a missing one is a no-op', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-signout-'));
    try {
      assert.equal(signOutDefaultClaudeLogin(dir), false);
      fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x' } }));
      assert.equal(signOutDefaultClaudeLogin(dir), true);
      assert.equal(fs.existsSync(path.join(dir, '.credentials.json')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
