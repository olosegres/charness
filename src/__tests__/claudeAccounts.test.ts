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
import { callbackToastMaxLength } from '../connectors/telegram/commands/callbackToast';
import { createClaudeAccounts, type ClaudeProfileApplyOutcome } from '../connectors/telegram/commands/claudeAccounts';
import type { ClaudeLoginProfile } from '../agentLogin/agentLogin';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import { claudeProfileLabelMaxLength } from '../utils/claudeProfileLabels';
import { signOutDefaultClaudeLogin, type ClaudeAuthStatus } from '../utils/claudeProfiles';
import { createClaudeProfileSync } from '../utils/claudeProfileSync';
import { takeOpenCodeAccountsOffClaudeAccount } from '../adapters/createAdapter';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { readLinkedClaudeAccount, readWaitingClaudeAccount, writeLinkedClaudeAccount, writeWaitingClaudeAccount } from '../utils/claudeAgentAccounts';
import { createOpenCodeProfile, removeOpenCodeProfile, type OpenCodeAccount } from '../utils/openCodeProfiles';
import type { OpenCodeProviderCatalog } from '../utils/openCodeProviderCatalog';
import type { ClaudeProfileUsageSource } from '../utils/claudeProfileUsageLines';
import type { FallbackChainEntry } from '../utils/fallbackChain';
import type { BackendFamily } from '../utils/backendSwitchPlan';
import type { OperatorSwitchOutcome } from '../utils/operatorSwitchPlan';
import { localeCodes, runWithLocale, t } from '../i18n';
import { buildClaudeProfileUsageView, buildClaudeProfileUsageViews } from '../utils/claudeProfileUsageViews';
import { limitsUsageRefreshBudgetMs } from '../utils/usageRefreshBudget';
import type { AnthropicApiKeyCheck } from '../utils/anthropicApiKeyCheck';
import type { ClaudeMachineSignIn } from '../utils/claudeAccountSettings';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

/** Whether the named logins are of OpenCode 2, each with a store of its own. */
let hasOpenCodeOwnStore = false;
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
/** The accounts General's picks moved the waiting topics onto. */
const accountsMovedToWaits: string[] = [];
let accountsChangedCalls = 0;
/**
 * What the stand-in bot answers when a rung is picked on a topic: `null` = the topic runs Claude (the pick is recorded and
 * applied, `applyOutcome` says how), else the outcome of a pick that crosses to Claude from OpenCode (`asked` / `switched`).
 */
let operatorSwitchOutcome: OperatorSwitchOutcome | null = null;
const operatorSwitches: Array<{ key: SessionKey; to: FallbackChainEntry }> = [];
/** The OpenCode accounts the stand-in bot lists (store logins and named ones) and its provider catalog. */
let openCodeAccounts: OpenCodeAccount[] = [];
let openCodeCatalog: OpenCodeProviderCatalog | null = null;
let isOpenCodeUnreadable = false;
/** Whether each read of the OpenCode accounts let the server start (a screen never does). */
const openCodeReadModes: boolean[] = [];
/** The stand-in `/accounts` usage of an OpenCode account (a ChatGPT subscription's windows). */
const openCodeUsage = new Map<string, ClaudeProfileUsageSource>();
let isClaudeInstalled = true;
const removedOpenCodeLogins: string[] = [];
/** Why the removal of a named OpenCode login does not happen; `null`: it does. */
let openCodeRemovalFailure: string | null = null;
/** What the screen said last when the removal began. */
let screenDuringRemoval: string | undefined;
/** The providers whose store-login sign-in the stand-in bot says is under way. */
const storeSignInsRunning = new Set<string>();
const openCodeSignIns: Array<{ key: SessionKey; profileId: string }> = [];
const idsBeingRemoved = new Set<string>();
/** The named logins the stand-in tracker was told «➕ Add» created, and how often it was asked to release abandoned ones. */
const notedNewLogins: string[] = [];
/** The new logins whose sign-in the screen said had started (their method menu shown). */
const startedNewLogins: string[] = [];
let abandonedReleases = 0;
const openCodeMoves: Array<{ key: SessionKey; profileId: string | undefined }> = [];
/** The accounts the models were asked of (`undefined` = the store login). */
const modelsAskedOf: Array<string | undefined> = [];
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
/** The setting of the machine the stand-in bot says wins over an account's sign-in, per account id. */
const machineSignIns = new Map<string, ClaudeMachineSignIn>();
/** Every way a pick reaches the topic's session. */
const applyOutcomes: readonly ClaudeProfileApplyOutcome[] = ['inactive', 'unchanged', 'respawned', 'deferred', 'restartRequired'];
/** What the stand-in `claude auth status` answers per config dir (`null` key = the default profile). */
const statusByDir = new Map<string | null, ClaudeAuthStatus | null>();

/** A store login of OpenCode as the accounts reader lists it (an API key unless `extra` says otherwise). */
function buildStoreAccount(provider: string, extra: Partial<OpenCodeAccount> = {}): OpenCodeAccount {
  return { id: 'default', provider, providerName: provider, label: provider, source: 'store', isSignedIn: true, authKind: 'apiKey', dataHome: '/nowhere', ...extra };
}

/** A named OpenCode login on disk; a removed one's folder stays (by design), so an earlier test's folder of the id is cleared first. */
function createNamedOpenCodeLogin(id: string, label: string, provider: string) {
  fs.rmSync(path.join(dataDir, 'opencode-profiles', id), { recursive: true, force: true });
  return createOpenCodeProfile(dataDir, id, label, provider);
}

/**
 * The data of an OpenCode account's button on the message's latest drawing: its revision (the highest any drawing of the message
 * carried; `0` for a message with none) and the index.
 */
function oc(messageId: number, verb: string, index: number): string {
  const revisions = [...harness.replies, ...harness.edits]
    .filter((sent) => sent.messageId === messageId)
    .flatMap((sent) => harness.getKeyboardData(sent).flat())
    .map((data) => Number(/^acct_oc[a-z]*_(\d+)_\d+$/.exec(data)?.[1] ?? 0));
  return `acct_${verb}_${Math.max(0, ...revisions)}_${index}`;
}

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
      readClaudeMachineSignIn: async (name) => machineSignIns.get(name) ?? null,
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
      noteLimitWaitsBeforeAccountChange: () => (account) => {
        accountsMovedToWaits.push(account);
      },
      noteClaudeAccountsChanged: () => {
        accountsChangedCalls += 1;
      },
      switchTopicByOperator: async (key, to) => {
        operatorSwitches.push({ key, to });
        if (operatorSwitchOutcome) return operatorSwitchOutcome;
        if (to.backend !== 'claude') return { kind: 'switched', text: `Model: ${to.providerId}/${to.modelId} (the /model reply)`, label: `OpenCode ${to.providerId}/${to.modelId}` };
        // As the bot records a person's pick.
        await harness.state.setClaudeProfileOverride(key, to.profile, 'operator');
        appliedKeys.push(key);
        return { kind: 'switched', text: t('account.setThisTopic', { name: to.profile, apply: t(`account.applied.${applyOutcome}`) }), label: `Claude «${to.profile}»` };
      },
      readOpenCodeAccounts: async (options) => {
        openCodeReadModes.push(options.isServerStartAllowed);
        if (isOpenCodeUnreadable) throw new Error('the OpenCode server is down');
        return { accounts: openCodeAccounts, catalog: openCodeCatalog, isComplete: openCodeCatalog !== null };
      },
      listOpenCodeModelsOfAccount: async (account) => {
        modelsAskedOf.push(account);
        return openCodeModels;
      },
      readOpenCodeLimits: () => harness.state.getOpenCodeModelLimits(),
      checkIsClaudeInstalled: () => isClaudeInstalled,
      getOpenCodeAccountUsage: (account) => openCodeUsage.get(`${account.id}/${account.provider}`),
      takeOpenCodeAccountsOff: (name) => takeOpenCodeAccountsOffClaudeAccount(dataDir, name),
      removeOpenCodeLogin: async (profile) => {
        screenDuringRemoval = harness.edits.at(-1)?.text;
        if (openCodeRemovalFailure !== null) return { kind: 'failed', text: openCodeRemovalFailure };
        removedOpenCodeLogins.push(profile.id);
        removeOpenCodeProfile(profile);
        openCodeAccounts = openCodeAccounts.filter((account) => account.id !== profile.id);
        return { kind: 'removed', movedTo: [{ name: 'Home', count: 1 }, { name: 'Private', count: 2 }], stayed: 1 };
      },
      getTopicRun: () => topicRun,
      disconnectOpenCodeProvider: async (key, providerId) => {
        disconnected.push({ key, providerId });
        openCodeAccounts = openCodeAccounts.filter((account) => account.id !== 'default' || account.provider !== providerId);
      },
      startOpenCodeConnect: async (key, providerId) => {
        startedConnects.push({ key, providerId });
      },
      // The setting is `/limits`'s (`fallbackChain.ts`); here a stand-in writes the same state and words it tersely.
      showOpenCodeSignInMethods: async (key, profile) => {
        openCodeSignIns.push({ key, profileId: profile.id });
      },
      checkHasOpenCodeOwnStore: () => hasOpenCodeOwnStore,
      checkIsOpenCodeAccountBeingRemoved: (id) => idsBeingRemoved.has(id),
      checkIsOpenCodeStoreSignInRunning: (provider) => storeSignInsRunning.has(provider),
      noteNewOpenCodeLogin: (profile) => {
        notedNewLogins.push(profile.id);
        return () => { startedNewLogins.push(profile.id); };
      },
      releaseAbandonedOpenCodeLogins: async () => { abandonedReleases += 1; },
      pickOpenCodeProfile: async (key, profile) => {
        openCodeMoves.push({ key, profileId: profile?.id });
        return `moved to ${profile?.label ?? 'the store login'}`;
      },
      followGeneralOpenCode: async () => {},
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
      String(/^acct_(?:addchatgpt|chatgpt_(?:use|login)_[a-z0-9_-]+|chatgpt_default|dc_\d{1,2}|dcok_\d{1,2}|dcre_\d{1,2}|ocuse_\d{1,2}|ocadd|renmenu|login_menu|rm_menu)$/),
      String(/^acct_use_([a-z0-9][a-z0-9_-]{0,31})$/),
      'acct_follow',
      'acct_followoc',
      String(/^acct_oc_(\d{1,9})_(\d{1,3})$/),
      'acct_mgl',
      String(/^acct_mg_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^acct_ocmg_(\d{1,9})_(\d{1,3})$/),
      String(/^acct_ocsi_(\d{1,9})_(\d{1,3})$/),
      String(/^acct_ocrn_(\d{1,9})_(\d{1,3})$/),
      String(/^acct_ocrm_(\d{1,9})_(\d{1,3})$/),
      String(/^acct_ocrmok_(\d{1,9})_(\d{1,3})$/),
      'acct_addmenu',
      String(/^acct_addpg_(\d{1,3})$/),
      String(/^acct_addp_(\d{1,3})$/),
      String(/^acct_ocname_([a-z0-9][a-z0-9._-]*)$/),
      'acct_add',
      'acct_addapi',
      'acct_octype',
      String(/^acct_ocpg_(\d{1,3})$/),
      String(/^acct_ocm_(\d{1,3})$/),
      'acct_back',
      String(/^acct_login_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^acct_signin_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^acct_ren_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^acct_rm_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^acct_rmok_([a-z0-9][a-z0-9_-]{0,31})$/),
      'acct_autosw_on',
      'acct_autosw_off',
    ], 'the retired buttons first: their exact words must win over the account-id patterns');
  });

  it('the bare command renders the screen: «Claude Code» with ~/.claude alone as «Main», active; OpenCode empty; the hints; one full-width row, then ⚙️ Manage and ➕ Add', async () => {
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    assert.equal(picker?.text, [
      '👤 This topic runs on: Claude «Main»',
      'Claude Code\n\n✓ Main — me@example.com, personal max',
      'OpenCode — none yet. ➕ Add connects a provider.',
      'Usage: % of each window used, then when it resets (🔄 in 2h = in two hours).\nTap an account to move this topic to it; ⚙️ signs one in again, renames or removes it.\nWhat happens on a usage limit is set in /limits_autoswitch.',
      'Choose active account:',
    ].join('\n\n'));
    assert.deepEqual(harness.getKeyboardData(picker), [['acct_use_default'], ['acct_mgl', 'acct_addmenu']]);
    assert.deepEqual(harness.getKeyboardLabels(picker), [['✓ Claude · Main · me@example.com'], ['⚙️ Manage', '➕ Add']]);
    // The default's probe lands on its hidden record (the usage ranking and the CLI twin read it there), never on the registry.
    assert.equal(harness.state.getClaudeProfileInfo('default')?.email, 'me@example.com');
    assert.equal(harness.state.getClaudeProfileRecord('default'), undefined);
    assert.deepEqual(Object.keys(harness.state.getClaudeProfileRecords()), []);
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
    assert.ok(text.indexOf('Usage: % of each window used') > text.indexOf('⛔ at its limit'), 'the usage hint (the percentages are USED) closes the screen, under every account');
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
    await harness.runCommand('account', 'add Some Name id:Alex.Example');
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

  it('the screen lists every account as a block, one blank line apart; a row bakes the id; a signed-out account is its sign-in, 🔑', async () => {
    await harness.runCommand('account');
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /\n\n• work — work@example\.com, corporate team\n\n• team — not signed in\n\n/);
    assert.deepEqual(harness.getKeyboardData(picker).slice(0, 4), [['acct_use_default'], ['acct_use_work'], ['acct_login_team'], ['acct_mgl', 'acct_addmenu']]);
    assert.deepEqual(harness.getKeyboardLabels(picker).slice(1, 3), [['Claude · work · work@example.com'], ['🔑 Claude · team']]);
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

  it('in General, a pick takes General\'s own agent off the account a limit moved it to', async () => {
    // General talks to an agent: a limit move leaves General a pick of its own, which would outrank the account for all topics.
    await harness.state.setClaudeProfileOverride(harness.key, 'work');
    isGeneralTopic = true;
    try {
      await harness.runCommand('account', 'use default');
      assert.equal(harness.state.getClaudeProfileOverride(harness.key), undefined);
      assert.equal(harness.state.getClaudeProfileGlobalDefault(), 'default');
    } finally {
      isGeneralTopic = false;
      await harness.state.setClaudeProfileGlobalDefault('work');
    }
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
    await harness.tapButton(picker!.messageId!, 'acct_mgl');
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['acct_mg_default'], ['acct_mg_work'], ['acct_mg_team'], ['acct_back']]);
    await harness.tapButton(picker!.messageId!, 'acct_mg_team');
    // Bound topics are counted; the harness topic picked it but is bound to no folder.
    assert.match(harness.edits.at(-1)?.text ?? '', /^👤 Claude account «team»\nteam@example\.com, personal pro\nNo topic runs on it\.$/);
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['acct_login_team'], ['acct_ren_team'], ['acct_rm_team'], ['acct_mgl']]);
    await harness.tapButton(picker!.messageId!, 'acct_rm_team');
    assert.equal(harness.edits.at(-1)?.text, '🗑 Remove the Claude account «team» (team@example.com)? Its login is deleted. Topics that picked it: 1 — they go back to the account for all topics.');
    const callsBefore = applyEverywhereCalls;
    await harness.tapButton(picker!.messageId!, 'acct_rmok_team');
    const removedLine = '✅ Claude account «team» removed. Topics moved back to the account for all topics: 1.';
    assert.ok([harness.fakeTelegram.callbackAnswers.at(-1), ...harness.replies.map((reply) => reply.text)].includes(removedLine), 'the result counts the topics moved back (final review 3, W2)');
    assert.equal(harness.state.getClaudeProfileRecord('team'), undefined);
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), undefined, 'the pick that named it is dropped');
    assert.equal(fs.existsSync(teamDir), false);
    assert.equal(applyEverywhereCalls, callsBefore + 1);
    assert.doesNotMatch(harness.edits.at(-1)?.text ?? '', /team —/, 'the picker re-rendered without it');
    assert.equal(keyToString(appliedKeys[0]), keyToString(harness.key));
    // An account no topic picked: the question says so, as the OpenCode one does — no «0» (final review 3, W2).
    await harness.tapButton(picker!.messageId!, 'acct_mgl');
    await harness.tapButton(picker!.messageId!, 'acct_mg_work');
    await harness.tapButton(picker!.messageId!, 'acct_rm_work');
    assert.match(harness.edits.at(-1)?.text ?? '', /^🗑 Remove the Claude account «work» \(.*\)\? Its login is deleted\. No topic picked it\.$/);
  });

  it('a Claude account OpenCode accounts run on: the question names them, and with it gone nobody who gets its id is put behind them', async () => {
    const createOnClaude = (id: string, label: string, claudeAccount: string) => {
      const profile = createNamedOpenCodeLogin(id, label, claudeAgentProviderId);
      writeLinkedClaudeAccount(profile.dataHome, claudeAccount);
      return profile;
    };
    const profiles = [createOnClaude('agent1', 'First', 'lent'), createOnClaude('agent2', 'Second', 'default'), createOnClaude('agent3', 'Third', 'default')];
    const [first, second, third] = profiles;
    writeWaitingClaudeAccount(second.dataHome, { claudeAccount: 'lent', topic: keyToString(harness.key) });
    const getLinks = () => profiles.map(({ dataHome }) => [readLinkedClaudeAccount(dataHome), readWaitingClaudeAccount(dataHome)?.claudeAccount ?? null]);
    try {
      await harness.runCommand('accounts', 'add lent');
      assert.deepEqual(getLinks(), [[null, null], ['default', null], ['default', null]], 'a new account takes over nothing that still names its id');
      writeLinkedClaudeAccount(first.dataHome, 'lent');
      writeWaitingClaudeAccount(second.dataHome, { claudeAccount: 'lent', topic: keyToString(harness.key) });

      await harness.runCommand('account');
      const messageId = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(messageId, 'acct_rm_lent');
      assert.equal(harness.edits.at(-1)?.text.split('\n\n')[1], '⚠️ OpenCode accounts that run on it: «First». They stop working until they have a signed-in Claude account again.', 'one that only waits to move to it goes on where it is');
      await harness.tapButton(messageId, 'acct_rm_default');
      assert.match(harness.edits.at(-1)?.text ?? '', /OpenCode accounts that run on it: «Second», «Third»\./);
      assert.deepEqual(getLinks(), [['lent', null], ['default', 'lent'], ['default', null]], 'asking takes nothing off');
      await harness.tapButton(messageId, 'acct_rmok_lent');
      assert.equal(harness.state.getClaudeProfileRecord('lent'), undefined);
      assert.deepEqual(getLinks(), [[null, null], ['default', null], ['default', null]]);
    } finally {
      for (const profile of [first, second, third]) fs.rmSync(path.dirname(profile.dataHome), { recursive: true, force: true });
    }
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

  it('the OpenCode section: every account a block, one blank line apart, the provider and how it is signed in; one full-width row each, the provider id only where the name differs', async () => {
    const second = createNamedOpenCodeLogin('second', 'Second', 'openai');
    openCodeAccounts = [
      buildStoreAccount('openai', { providerName: 'OpenAI', authKind: 'subscription', plan: 'pro', email: 'me@example.com' }),
      { ...buildStoreAccount('openai', { providerName: 'OpenAI', authKind: null, isSignedIn: false }), id: 'second', label: 'Second', source: 'named', dataHome: second.dataHome },
      buildStoreAccount('openrouter', { providerName: 'OpenRouter', source: 'env', authKind: null, envVar: 'OPENROUTER_API_KEY' }),
      buildStoreAccount('opencode', { providerName: 'OpenCode Zen', source: 'none', authKind: null }),
    ];
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      assert.match(screen.text ?? '', /\n\nOpenCode\n\n• openai — OpenAI · ChatGPT pro, me@example\.com\n\n• Second — OpenAI · 🔑 not signed in\n\n• openrouter — OpenRouter · key from OPENROUTER_API_KEY\n\n• opencode — OpenCode Zen · no sign-in needed\n\nUsage: /);
      const rows = harness.getKeyboardData(screen);
      assert.deepEqual(rows.filter((row) => row[0].startsWith('acct_oc_')), [[oc(screen.messageId!, 'oc', 0)], [oc(screen.messageId!, 'oc', 1)], [oc(screen.messageId!, 'oc', 2)], [oc(screen.messageId!, 'oc', 3)]]);
      assert.deepEqual(harness.getKeyboardLabels(screen).filter((row) => row[0].includes('OpenCode')).map((row) => row[0]), ['OpenCode · openai', '🔑 OpenCode · Second · openai', 'OpenCode · openrouter', 'OpenCode · opencode']);

      // A named login without its sign-in: the tap is its sign-in (the provider's method menu).
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 1));
      assert.deepEqual(openCodeSignIns.at(-1), { key: harness.key, profileId: 'second' });
    } finally {
      removeOpenCodeProfile(second);
      openCodeAccounts = [];
    }
  });

  it('⚙️ Manage lists every account; an OpenCode account\'s screen offers 🔑 · ✏️ · 🗑 (a store login too) and ⬅️ to the list; 🗑 asks first and only the confirmation removes its sign-in', async () => {
    openCodeAccounts = ['openai', 'openrouter'].map((provider) => buildStoreAccount(provider, { providerName: provider === 'openai' ? 'OpenAI' : 'OpenRouter' }));
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    await harness.tapButton(screen.messageId!, 'acct_mgl');
    const list = harness.edits.at(-1)!;
    assert.equal(list.text, '⚙️ Which account?');
    assert.deepEqual(harness.getKeyboardData(list).slice(-3), [[oc(screen.messageId!, 'ocmg', 0)], [oc(screen.messageId!, 'ocmg', 1)], ['acct_back']]);
    await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocmg', 1));
    assert.equal(harness.edits.at(-1)?.text, '🔌 OpenCode account «openrouter»\nOpenRouter · API key\nNo topic runs on it.');
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [[oc(screen.messageId!, 'ocsi', 1)], [oc(screen.messageId!, 'ocrn', 1)], [oc(screen.messageId!, 'ocrm', 1)], ['acct_mgl']]);
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)).map((row) => row[0]), ['🔑 Sign in again', '✏️ Rename', '🗑 Remove', '⬅️ Back']);
    await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrm', 1));
    assert.match(harness.edits.at(-1)?.text ?? '', /^🗑 Remove «openrouter» \(OpenRouter\)\? Its sign-in is removed from OpenCode's own store/);
    assert.doesNotMatch(harness.edits.at(-1)?.text ?? '', /chosen for all topics/);
    assert.deepEqual(disconnected, [], 'asking disconnects nothing');
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [[oc(screen.messageId!, 'ocrmok', 1)], [oc(screen.messageId!, 'ocmg', 1)]]);
    // Once it is the one chosen in General, the question says so — a login of the same provider with a folder of its own is another account.
    for (const [choice, isNamed] of [[{ model: 'openrouter/some-model' }, true], [{ account: 'second', model: 'openrouter/some-model' }, false], [{ model: 'openai/gpt-5' }, false]] as const) {
      await harness.state.setOpenCodeForAllTopics(harness.generalKey, choice, []);
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrm', 1));
      assert.equal(/chosen for all topics/.test(harness.edits.at(-1)?.text ?? ''), isNamed, JSON.stringify(choice));
    }
    await harness.state.setOpenCodeForAllTopics(harness.generalKey, null, []);
    await harness.state.setOpenCodeDefaultLabel('openrouter', 'Router');
    openCodeCatalog = { providers: [], connected: [] };
    await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrmok', 1));
    openCodeCatalog = null;
    assert.deepEqual(disconnected, [{ key: harness.key, providerId: 'openrouter' }]);
    assert.equal(harness.state.getOpenCodeDefaultLabels().openrouter, undefined, 'a disconnected store login\'s name is released (a complete listing no longer has it)');
    assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/, 'the screen is re-rendered in place');

    const signInsBefore = startedConnects.length;
    await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocsi', 0));
    assert.deepEqual(startedConnects.slice(signInsBefore), [{ key: harness.key, providerId: 'openai' }], 'a store login signs in again by /connect');
  });

  it('in General a Claude row sets the account for all topics and an OpenCode row opens that account\'s own screen — a topic picks its OpenCode account itself', async () => {
    openCodeAccounts = ['openai'].map((provider) => buildStoreAccount(provider));
    isGeneralTopic = true;
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      assert.match(screen.text ?? '', /^👤 Claude account for all topics: \S+\n\nClaude Code\n\n/);
      assert.match(screen.text ?? '', /Tap a Claude account to use it in all topics \(topics with their own pick keep it\)\.\nTap an OpenCode account to manage it/);
      operatorSwitches.length = 0;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 0));
      assert.match(harness.edits.at(-1)?.text ?? '', /^🔌 OpenCode account «openai»/);
      assert.deepEqual(operatorSwitches, [], 'nothing moves');
    } finally {
      isGeneralTopic = false;
    }
  });

  it('the header and the ✓ say where the topic REALLY runs: the account its session runs on (not the pick), the OpenCode account with its model, none while OpenCode\'s model is unknown', async () => {
    openCodeAccounts = [];
    const savedOverride = harness.state.getClaudeProfileOverride(harness.key);
    await harness.state.setClaudeProfileOverride(harness.key, 'default');
    try {
      topicRun = { family: 'claude', rung: { backend: 'claude', profile: 'work', model: null } };
      await harness.runCommand('accounts');
      let screen = harness.replies.at(-1)!;
      assert.match(screen.text ?? '', /^👤 This topic runs on: Claude «work»\n\nClaude Code\n\n• Main — .*\n\n✓ work — /, 'the session runs on «work» although the pick is «default» (a switch is deferred)');
      assert.deepEqual(harness.getKeyboardLabels(screen).slice(0, 2).map((row) => row[0].startsWith('✓')), [false, true]);

      openCodeAccounts = [{ ...buildStoreAccount('openai'), id: 'second', label: 'Second', source: 'named' }];
      topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'second' } };
      await harness.runCommand('accounts');
      screen = harness.replies.at(-1)!;
      assert.match(screen.text ?? '', /^👤 This topic runs on: OpenCode «Second» · openai\/gpt-5\n\nClaude Code\n\n• Main — /);
      assert.deepEqual(harness.getKeyboardLabels(screen).flat().filter((label) => label.startsWith('✓')), ['✓ OpenCode · Second · openai'], 'only the OpenCode account carries the ✓');
      // Bound, the topic is counted: under its OpenCode login only, not also under the Claude account it would resolve to (nit 3, agent).
      await harness.state.setBinding(harness.key, 'folder');
      try {
        await harness.runCommand('accounts');
        const lines = (harness.replies.at(-1)?.text ?? '').split('\n');
        assert.ok(lines.some((line) => /^✓ Second — .* · topics: 1$/.test(line)), `the topic counts under its OpenCode login: ${lines.join('\n')}`);
        assert.ok(lines.filter((line) => line.startsWith('• Main — ') || line.startsWith('• work — ')).every((line) => !line.includes('topics:')), 'and not also under a Claude account');
      } finally {
        await harness.state.removeBinding(harness.key);
      }

      topicRun = { family: 'opencode', rung: null };
      await harness.runCommand('accounts');
      assert.match(harness.replies.at(-1)?.text ?? '', /^👤 This topic runs on: OpenCode\n\n/, 'an unknown OpenCode model is just OpenCode');

      topicRun = { family: null, rung: null };
      await harness.runCommand('accounts');
      assert.match(harness.replies.at(-1)?.text ?? '', /^👤 This topic runs on: Claude «Main»\n\nClaude Code\n\n✓ Main — /, 'with no agent the next start\'s account (the pick) is where it will run');
    } finally {
      await harness.state.setClaudeProfileOverride(harness.key, savedOverride ?? null);
      topicRun = { family: null, rung: null };
      openCodeAccounts = [];
    }
  });

  it('an OpenCode account\'s usage hangs under its block like a Claude account\'s; the account the topic runs on carries the ✓', async () => {
    const inHours = (hours: number): string => new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString();
    openCodeAccounts = [
      buildStoreAccount('openai', { providerName: 'OpenAI', authKind: 'subscription' }),
      buildStoreAccount('openrouter', { providerName: 'OpenRouter' }),
    ];
    openCodeUsage.set('default/openai', {
      usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets: [{ kind: 'session', percent: 12, resetsAt: inHours(3), scopeModel: null }, { kind: 'weekly_all', percent: 40, resetsAt: inHours(100), scopeModel: null }] },
    });
    topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' } };
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      assert.match(screen.text ?? '', /\n\nOpenCode\n\n✓ openai — OpenAI · ChatGPT subscription\n {4}⏱ 5h 12% 🔄 in 3h · week 40% 🔄 in 4d \d+h\n\n• openrouter — OpenRouter · API key\n\n/);
      assert.deepEqual(harness.getKeyboardLabels(screen).filter((row) => row[0].includes('OpenCode')).map((row) => row[0]), ['✓ OpenCode · openai', 'OpenCode · openrouter']);
    } finally {
      openCodeUsage.clear();
      topicRun = { family: null, rung: null };
    }
  });

  it('the ✓ account opens its model page (the shared one: ✓ on the running model, ⛔ on a limited one, Back to /accounts); a pick goes through the switch path and the screen returns', async () => {
    openCodeAccounts = ['openai', 'openrouter'].map((provider) => buildStoreAccount(provider));
    openCodeModels = ['openai/gpt-5', 'openai/gpt-5-mini', 'openrouter/deepseek-chat'];
    topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' } };
    await harness.state.setOpenCodeModelLimitedUntil('openai/gpt-5-mini', new Date(Date.now() + 3_600_000 * 2).toISOString());
    await harness.state.setBinding(harness.key, 'folder');
    operatorSwitches.length = 0;
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 0));
      const page = harness.edits.at(-1)!;
      assert.equal(page.text, 'OpenCode · openai — pick the model for this topic:');
      const labels = harness.getKeyboardLabels(page);
      assert.equal(labels[0][0], 'gpt-5 ✓');
      assert.match(labels[1][0], /^gpt-5-mini ⛔ /);
      assert.deepEqual(harness.getKeyboardData(page), [['acct_ocm_0'], ['acct_ocm_1'], ['acct_back']]);

      await harness.tapButton(screen.messageId!, 'acct_ocm_1');
      assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5-mini' } }]);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '✅ This topic runs on OpenCode openai/gpt-5-mini.');
      assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/, 'back on the screen');

      // «Back» returns to the screen too; a model button of a screen that shows no page is out of date.
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 0));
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

  it('a tap on another login of the provider the topic runs moves the conversation onto it; a login of another provider opens ITS model page and the pick carries the account', async () => {
    const second = createNamedOpenCodeLogin('second', 'Second', 'openai');
    const team = createNamedOpenCodeLogin('team', 'Team', 'openrouter');
    openCodeAccounts = [
      buildStoreAccount('openai'),
      { ...buildStoreAccount('openai'), id: 'second', label: 'Second', source: 'named', dataHome: second.dataHome },
      { ...buildStoreAccount('openrouter'), id: 'team', label: 'Team', source: 'named', dataHome: team.dataHome },
    ];
    openCodeModels = ['openrouter/a', 'openrouter/b'];
    topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' } };
    await harness.state.setBinding(harness.key, 'folder');
    operatorSwitches.length = 0;
    modelsAskedOf.length = 0;
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 1));
      assert.deepEqual(openCodeMoves.at(-1), { key: harness.key, profileId: 'second' });
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'moved to Second');
      assert.deepEqual(operatorSwitches, [], 'the same provider: no model page, no switch path');

      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 2));
      assert.deepEqual(modelsAskedOf, ['team'], 'the models are the login\'s own');
      assert.equal(harness.edits.at(-1)?.text, 'OpenCode · openrouter — pick the model for this topic:');
      await harness.tapButton(screen.messageId!, 'acct_ocm_1');
      assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'openrouter', modelId: 'b', account: 'team' } }]);
    } finally {
      removeOpenCodeProfile(second);
      removeOpenCodeProfile(team);
      openCodeAccounts = [];
      await harness.state.removeBinding(harness.key);
      topicRun = { family: null, rung: null };
    }
  });

  it('an account with ONE model is picked at once (unless the topic runs on it); a refusal keeps the page, an asked question has no toast', async () => {
    openCodeAccounts = ['solo', 'openrouter'].map((provider) => buildStoreAccount(provider));
    openCodeModels = ['solo/only', 'openrouter/a', 'openrouter/b'];
    topicRun = { family: 'claude', rung: { backend: 'claude', profile: 'default', model: null } };
    await harness.state.setBinding(harness.key, 'folder');
    operatorSwitches.length = 0;
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 0));
      assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'solo', modelId: 'only' } }]);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '✅ This topic runs on OpenCode solo/only.');

      operatorSwitchOutcome = { kind: 'asked' };
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 0));
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '', 'the hand-over question is the answer');

      operatorSwitchOutcome = { kind: 'refused', text: '⚠️ no luck' };
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'oc', 1));
      await harness.tapButton(screen.messageId!, 'acct_ocm_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '⚠️ no luck');
      assert.match(harness.edits.at(-1)?.text ?? '', /pick the model for this topic/, 'a refusal leaves the page');

      topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'solo', modelId: 'only' } };
      operatorSwitchOutcome = null;
      operatorSwitches.length = 0;
      await harness.runCommand('accounts');
      await harness.tapButton(harness.replies.at(-1)!.messageId!, oc(harness.replies.at(-1)!.messageId!, 'oc', 0));
      assert.deepEqual(operatorSwitches, [], 'the topic runs on the account already: its page opens instead');
      assert.equal(harness.getKeyboardLabels(harness.edits.at(-1))[0][0], 'only ✓');
    } finally {
      operatorSwitchOutcome = null;
      await harness.state.removeBinding(harness.key);
      topicRun = { family: null, rung: null };
    }
  });

  it('the open model pages are remembered for the newest 50 screens only: a page left far back in the history is out of date and switches nothing', async () => {
    openCodeAccounts = ['openai'].map((provider) => buildStoreAccount(provider));
    openCodeModels = ['openai/gpt-5', 'openai/gpt-5-mini'];
    topicRun = { family: 'claude', rung: { backend: 'claude', profile: 'default', model: null } };
    await harness.state.setBinding(harness.key, 'folder');
    operatorSwitches.length = 0;
    try {
      await harness.runCommand('accounts');
      const oldest = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(oldest, oc(oldest, 'oc', 0));
      assert.match(harness.edits.at(-1)?.text ?? '', /pick the model for this topic/, 'the page of the first screen is open');
      for (let newer = 0; newer < 50; newer += 1) {
        await harness.runCommand('accounts');
        await harness.tapButton(harness.replies.at(-1)!.messageId!, oc(harness.replies.at(-1)!.messageId!, 'oc', 0));
      }
      await harness.tapButton(oldest, 'acct_ocm_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
      assert.deepEqual(operatorSwitches, [], 'the forgotten page switched nothing');
    } finally {
      await harness.state.removeBinding(harness.key);
      topicRun = { family: null, rung: null };
    }
  });

  it('an unbound topic is told to bind a folder before it picks an OpenCode account', async () => {
    openCodeAccounts = ['openai'].map((provider) => buildStoreAccount(provider));
    openCodeModels = ['openai/gpt-5', 'openai/gpt-5-mini'];
    operatorSwitches.length = 0;
    await harness.runCommand('accounts');
    await harness.tapButton(harness.replies.at(-1)!.messageId!, oc(harness.replies.at(-1)!.messageId!, 'oc', 0));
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
      assert.equal(harness.replies.at(-1)?.text, 'OpenCode for all topics is chosen in /limits.');
      assert.deepEqual(operatorSwitches, []);
    } finally {
      isGeneralTopic = false;
      operatorSwitchOutcome = null;
      await harness.state.removeBinding(harness.key);
    }
  });

  it('the account snapshot belongs to its CHAT: a tap from another chat on the same message id resolves no account', async () => {
    openCodeAccounts = ['openai', 'openrouter'].map((provider) => buildStoreAccount(provider));
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    const editsBefore = harness.edits.length;
    // Read before the foreign tap: its redraw lands in the other chat, yet the harness records it under the same message id.
    const ownRemove = oc(screen.messageId!, 'ocrm', 1);
    await harness.asForeignChat(() => harness.tapButton(screen.messageId!, ownRemove));
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
    assert.ok(!harness.edits.slice(editsBefore).some((edit) => /Remove «openrouter»/.test(edit.text)), 'no question about an account of another chat\'s screen');
    await harness.tapButton(screen.messageId!, ownRemove);
    assert.match(harness.edits.at(-1)?.text ?? '', /Remove «openrouter»/, 'this chat\'s own tap still resolves against its snapshot');
  });

  it('a tap on a message with no account snapshot, an index past it or an account gone since only re-renders; a button of the screen before the redo too', async () => {
    const stray = (await harness.core.replyToThread(harness.key, 'an old screen'))!;
    const disconnectedBefore = disconnected.length;
    let editsBefore = harness.edits.length;
    await harness.tapButton(stray, oc(stray, 'ocrmok', 0));
    assert.equal(disconnected.length, disconnectedBefore, 'nothing was disconnected');
    assert.equal(harness.edits.length, editsBefore + 1);

    openCodeAccounts = ['openai'].map((provider) => buildStoreAccount(provider));
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    openCodeAccounts = [];
    await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrmok', 0));
    assert.equal(disconnected.length, disconnectedBefore, 'an account gone since is not acted on');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');

    for (const retired of ['acct_chatgpt_default', 'acct_chatgpt_use_second', 'acct_dc_0', 'acct_ocuse_0', 'acct_rm_menu', 'acct_renmenu', 'acct_addchatgpt']) {
      editsBefore = harness.edits.length;
      await harness.tapButton(screen.messageId!, retired);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.', retired);
      assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/, `${retired}: the screen is drawn anew`);
      assert.equal(harness.edits.length, editsBefore + 1);
    }
  });

  it('➕ opens the service menu in place: Claude\'s two kinds, OpenCode\'s featured providers in its order, More providers… (10 a page, by name), ✍️ Type a provider id, ⬅️', async () => {
    const extra = Array.from({ length: 12 }, (_, index) => ({ id: `p${String(index).padStart(2, '0')}`, name: `Provider ${String(index).padStart(2, '0')}`, source: null, env: [] }));
    openCodeCatalog = {
      providers: [
        { id: 'openrouter', name: 'OpenRouter', source: null, env: [] },
        ...extra,
        { id: 'openai', name: 'OpenAI', source: null, env: [] },
        { id: 'opencode', name: 'OpenCode Zen', source: null, env: [] },
      ],
      connected: [],
    };
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, 'acct_addmenu');
      const menu = harness.edits.at(-1)!;
      assert.match(menu.text, /^➕ Add an account — which service\?\nClaude Code: /);
      assert.deepEqual(harness.getKeyboardLabels(menu).map((row) => row[0]), [
        'Claude Code · subscription', 'Claude Code · API credits 💳', 'OpenCode · OpenCode Zen', 'OpenCode · OpenAI', 'OpenCode · OpenRouter', 'OpenCode · More providers…', '✍️ Type a provider id', '⬅️ Back',
      ]);
      assert.deepEqual(harness.getKeyboardData(menu).map((row) => row[0]), ['acct_add', 'acct_addapi', 'acct_addp_0', 'acct_addp_1', 'acct_addp_2', 'acct_addpg_0', 'acct_octype', 'acct_back']);

      await harness.tapButton(screen.messageId!, 'acct_addpg_0');
      const page = harness.edits.at(-1)!;
      assert.equal(page.text, '➕ OpenCode providers');
      assert.deepEqual(harness.getKeyboardLabels(page).slice(0, 10).map((row) => row[0]), ['OpenAI', 'OpenCode Zen', 'OpenRouter', 'Provider 00', 'Provider 01', 'Provider 02', 'Provider 03', 'Provider 04', 'Provider 05', 'Provider 06']);
      assert.deepEqual(harness.getKeyboardLabels(page).at(-3), ['◀', '1 / 2', '▶']);
      assert.deepEqual(harness.getKeyboardData(page).slice(-2), [['acct_octype'], ['acct_addmenu']]);
      await harness.tapButton(screen.messageId!, 'acct_addpg_1');
      assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)).slice(0, 5).map((row) => row[0]), ['Provider 07', 'Provider 08', 'Provider 09', 'Provider 10', 'Provider 11']);
    } finally {
      openCodeCatalog = null;
    }
  });

  it('➕ with OpenCode\'s server down (no catalog known) still offers OpenCode\'s featured providers; the screen never starts the server, the name step may', async () => {
    openCodeCatalog = null;
    openCodeAccounts = [];
    openCodeReadModes.length = 0;
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    await harness.tapButton(screen.messageId!, 'acct_addmenu');
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)).map((row) => row[0]), [
      'Claude Code · subscription', 'Claude Code · API credits 💳', 'OpenCode · OpenCode Zen', 'OpenCode · OpenAI', 'OpenCode · GitHub Copilot',
      'OpenCode · Google', 'OpenCode · Anthropic', 'OpenCode · OpenRouter', 'OpenCode · Vercel AI Gateway', '✍️ Type a provider id', '⬅️ Back',
    ]);
    assert.deepEqual([...new Set(openCodeReadModes)], [false], 'drawing the screen and the menu never starts the server');
    openCodeReadModes.length = 0;
    await harness.tapButton(screen.messageId!, 'acct_addp_5');
    assert.match(harness.replies.at(-1)?.text ?? '', /^➕ Name for the new OpenRouter account/);
    await accounts.submitProfileName(harness.key, 'Router');
    assert.ok(openCodeReadModes.includes(true), 'the store-or-named choice reads the accounts with the server up');
    await harness.state.setOpenCodeDefaultLabel('openrouter', null);
  });

  it('the first account that runs Claude Code is a login of its own, never the store login: the Claude account it is on is kept beside it', async () => {
    const connectsBefore = startedConnects.length;
    try {
      await accounts.askOpenCodeAccountName(harness.key, 'claude-agent', 'Claude Agent');
      await accounts.submitProfileName(harness.key, 'Claude in OpenCode');
      assert.deepEqual(openCodeSignIns.at(-1), { key: harness.key, profileId: 'claude-in-opencode' });
      assert.equal(fs.readFileSync(path.join(dataDir, 'opencode-profiles', 'claude-in-opencode', 'provider'), 'utf8'), 'claude-agent');
      assert.equal(startedConnects.length, connectsBefore);
      assert.equal(harness.state.getOpenCodeDefaultLabels()['claude-agent'], undefined);
    } finally {
      fs.rmSync(path.join(dataDir, 'opencode-profiles', 'claude-in-opencode'), { recursive: true, force: true });
    }
  });

  it('no Claude Code on the machine: an account that would run it is refused at once, from its button and from its typed id, and no name is asked', async () => {
    openCodeCatalog = { providers: [{ id: 'claude-agent', name: 'Claude Agent', source: null, env: [] }], connected: [] };
    isClaudeInstalled = false;
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, 'acct_addmenu');
      await harness.tapButton(screen.messageId!, 'acct_addp_0');
      assert.equal(harness.replies.at(-1)?.text, 'Claude Code is not installed on this machine.');
      assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false);

      await harness.tapButton(screen.messageId!, 'acct_addmenu');
      const typeId = harness.edits.at(-1);
      const typeIdRow = harness.getKeyboardLabels(typeId).findIndex(([label]) => label === '✍️ Type a provider id');
      await harness.tapButton(screen.messageId!, harness.getKeyboardData(typeId)[typeIdRow][0]);
      assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true, 'precondition: the next message is the id');
      await accounts.submitProfileName(harness.key, 'claude-agent');
      assert.equal(harness.replies.at(-1)?.text, 'Claude Code is not installed on this machine.');
      assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false, 'the next message is for the agent again');
    } finally {
      isClaudeInstalled = true;
      openCodeCatalog = null;
    }
  });

  it('a provider of ➕: its name step (Name it «<provider id>» while that name is free); the provider\'s first account is its store login, a further one a named login with the method menu; a taken name is refused; a pasted key is deleted', async () => {
    openCodeCatalog = { providers: [{ id: 'openrouter', name: 'OpenRouter', source: null, env: [] }], connected: [] };
    openCodeAccounts = [];
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, 'acct_addmenu');
      await harness.tapButton(screen.messageId!, 'acct_addp_0');
      const prompt = harness.replies.at(-1)!;
      assert.match(prompt.text ?? '', /^➕ Name for the new OpenRouter account — up to 40 characters: any language, spaces, @ \(e\.g\. Work or me@company\)\.\nSend it as the next message\.\n/);
      assert.deepEqual(harness.getKeyboardData(prompt), [['acct_ocname_openrouter']]);
      assert.deepEqual(harness.getKeyboardLabels(prompt), [['Name it «openrouter»']]);
      assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/, 'the screen returned to its main page');
      const connectsBefore = startedConnects.length;
      await harness.tapButton(prompt.messageId!, 'acct_ocname_openai');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.', 'a «Name it» of another provider\'s prompt never names this one');
      assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
      await harness.tapButton(prompt.messageId!, 'acct_ocname_openrouter');
      assert.deepEqual(startedConnects.slice(connectsBefore), [{ key: harness.key, providerId: 'openrouter' }], 'no store login yet: the store one signs in');
      assert.equal(harness.state.getOpenCodeDefaultLabels().openrouter, undefined, 'named by its provider id: no name kept');

      // The store login exists now: a further account is a named login of its own.
      openCodeAccounts = [buildStoreAccount('openrouter', { providerName: 'OpenRouter' })];
      await harness.tapButton(screen.messageId!, 'acct_addmenu');
      await harness.tapButton(screen.messageId!, 'acct_addp_0');
      assert.equal(harness.getKeyboardData(harness.replies.at(-1)).length, 0, '«openrouter» is taken: no one-tap name');
      await accounts.submitProfileName(harness.key, 'OPENROUTER');
      assert.match(harness.replies.at(-1)?.text ?? '', /^❌ The account «openrouter» already has that name\./);
      await accounts.submitProfileName(harness.key, 'work');
      assert.match(harness.replies.at(-1)?.text ?? '', /^❌ The account «work» already has that name\./, 'a Claude account\'s name is taken too');
      const key = `sk-or-v1-${'a'.repeat(48)}`;
      const pasted = (await harness.core.replyToThread(harness.key, 'the pasted message'))!;
      await accounts.submitProfileName(harness.key, key, pasted);
      assert.equal(harness.deletedMessageIds.at(-1), pasted);
      assert.match(harness.replies.at(-1)?.text ?? '', /^🔐 That looked like a key, so the message was deleted and not used\./);
      assert.ok(!harness.replies.some((reply) => (reply.text ?? '').includes(key)), 'the key is never echoed');
      // A key as short as a name (Google's: 39 characters) is a key too.
      const googleKey = `AIza${'Sy0aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV'.slice(0, 35)}`;
      assert.equal(googleKey.length, 39);
      const pastedGoogle = (await harness.core.replyToThread(harness.key, 'the pasted message'))!;
      await accounts.submitProfileName(harness.key, googleKey, pastedGoogle);
      assert.equal(harness.deletedMessageIds.at(-1), pastedGoogle);
      assert.ok(!harness.replies.some((reply) => (reply.text ?? '').includes(googleKey)), 'never echoed');
      assert.equal(fs.existsSync(path.join(dataDir, 'opencode-profiles', googleKey.toLowerCase().slice(0, 32))), false, 'never a folder');
      const releasesBefore = abandonedReleases;
      // An account «Team Router» whose removal is not over: its id is not given yet.
      idsBeingRemoved.add('team-router');
      await accounts.submitProfileName(harness.key, 'Team Router');
      idsBeingRemoved.clear();
      assert.deepEqual(openCodeSignIns.at(-1), { key: harness.key, profileId: 'team-router-2' });
      assert.equal(abandonedReleases, releasesBefore + 2, 'a login an earlier ➕ left unsigned gives its name back before the name is checked, and once the menu step is over the new one is looked at (a sign-in that ended inside it)');
      assert.equal(notedNewLogins.at(-1), 'team-router-2', 'the new named login is remembered until its first sign-in signs it in');
      assert.equal(startedNewLogins.at(-1), 'team-router-2', 'and told once its method menu is shown: until then it counts as under way');
      assert.equal(fs.readFileSync(path.join(dataDir, 'opencode-profiles', 'team-router-2', 'provider'), 'utf8'), 'openrouter');
      assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false);
    } finally {
      openCodeCatalog = null;
      openCodeAccounts = [];
      await harness.state.setOpenCodeDefaultLabel('openrouter', null);
    }
  });

  it('every question for a name ends whatever else waits for a typed text; the name after a typed provider id belongs to the same question', async () => {
    openCodeAccounts = [];
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    for (const tap of ['acct_ren_default', 'acct_add', 'acct_addapi', 'acct_octype']) {
      harness.endedTextWaitKeys.length = 0;
      await harness.tapButton(screen.messageId!, tap);
      assert.deepEqual(harness.endedTextWaitKeys, [harness.key], tap);
      assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true, tap);
    }
    harness.endedTextWaitKeys.length = 0;
    await accounts.submitProfileName(harness.key, 'myproxy');
    assert.match(harness.replies.at(-1)?.text ?? '', /^➕ Name for the new myproxy account/);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
    accounts.cancelProfileNameCapture(harness.key);
  });

  it('«✍️ Type a provider id» arms a provider-id capture: a bad id keeps it armed, a good one leads to the name step; /esc-style cancel disarms', async () => {
    openCodeAccounts = [];
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    await harness.tapButton(screen.messageId!, 'acct_octype');
    assert.match(harness.replies.at(-1)?.text ?? '', /Which OpenCode provider\?/);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
    await accounts.submitProfileName(harness.key, 'bad!id');
    assert.match(harness.replies.at(-1)?.text ?? '', /Invalid provider id/);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
    await accounts.submitProfileName(harness.key, ' MyProxy ');
    assert.match(harness.replies.at(-1)?.text ?? '', /^➕ Name for the new myproxy account/);
    const connectsBefore = startedConnects.length;
    await accounts.submitProfileName(harness.key, 'Proxy');
    assert.deepEqual(startedConnects.slice(connectsBefore), [{ key: harness.key, providerId: 'myproxy' }]);
    assert.equal(harness.state.getOpenCodeDefaultLabels().myproxy, 'Proxy', 'the store login keeps the name it was given');
    storeSignInsRunning.add('myproxy');
    await harness.runCommand('accounts', 'add proxy');
    assert.match(harness.replies.at(-1)?.text ?? '', /^❌ The account «Proxy» already has that name\./, 'taken while its sign-in is under way');
    // The sign-in ended without a credential: on a COMPLETE listing (the catalog known) the name of an account nobody sees is released.
    storeSignInsRunning.delete('myproxy');
    openCodeCatalog = { providers: [], connected: [] };
    await harness.runCommand('accounts', 'add proxy');
    assert.match(harness.replies.at(-1)?.text ?? '', /^✅ Profile proxy created/);
    assert.equal(harness.state.getOpenCodeDefaultLabels().myproxy, undefined);
    openCodeCatalog = null;
    await harness.runCommand('accounts', 'remove proxy');
    await harness.tapButton(screen.messageId!, 'acct_octype');
    assert.equal(accounts.cancelProfileNameCapture(harness.key), 'add');
  });

  it('a name the operator gave a store login is never released on an INCOMPLETE listing: with the server down an environment-enabled login is missing from the list, and a read that fails lists nothing', async () => {
    await harness.state.setOpenCodeDefaultLabel('openrouter', 'Team');
    openCodeCatalog = null;
    openCodeAccounts = [];
    try {
      await harness.runCommand('accounts', 'add spare2');
      assert.match(harness.replies.at(-1)?.text ?? '', /^✅ Profile spare2 created/);
      assert.equal(harness.state.getOpenCodeDefaultLabels().openrouter, 'Team', 'the catalog is unknown: the name stays');
      await harness.runCommand('accounts', 'add team');
      assert.match(harness.replies.at(-1)?.text ?? '', /^❌ The account «Team» already has that name\./, 'and stays taken');

      isOpenCodeUnreadable = true;
      openCodeCatalog = { providers: [], connected: [] };
      await harness.runCommand('accounts', 'remove spare2');
      await harness.runCommand('accounts', 'add spare3');
      assert.equal(harness.state.getOpenCodeDefaultLabels().openrouter, 'Team', 'a failed read releases nothing');
      await harness.runCommand('accounts', 'remove spare3');
    } finally {
      isOpenCodeUnreadable = false;
      openCodeCatalog = null;
      await harness.state.setOpenCodeDefaultLabel('openrouter', null);
    }
  });

  it('✏️ of an OpenCode account: a named login\'s label file, a store login\'s name in state.json; the rules of every name', async () => {
    const second = createNamedOpenCodeLogin('second', 'Second', 'openai');
    openCodeAccounts = [buildStoreAccount('openai'), { ...buildStoreAccount('openai'), id: 'second', label: 'Second', source: 'named', dataHome: second.dataHome }];
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrn', 1));
      assert.match(harness.replies.at(-1)?.text ?? '', /^✏️ New name for «Second»/);
      const pasted = (await harness.core.replyToThread(harness.key, 'the pasted message'))!;
      await accounts.submitProfileName(harness.key, `sk-ant-api03-${'r'.repeat(40)}`, pasted);
      assert.match(harness.replies.at(-1)?.text ?? '', /looked like an Anthropic key[^\n]*new name/, 'the rename wording, not the add one');
      await accounts.submitProfileName(harness.key, 'gsk_0123456789abcdefghij', pasted);
      assert.equal(harness.deletedMessageIds.at(-1), pasted, 'a key pasted as the new name is deleted');
      assert.equal(fs.readFileSync(path.join(second.dataHome, 'label'), 'utf8'), 'Second', 'and never becomes the name');
      await accounts.submitProfileName(harness.key, 'Main');
      assert.match(harness.replies.at(-1)?.text ?? '', /^❌ The account «Main» already has that name\./);
      await accounts.submitProfileName(harness.key, 'Personal');
      assert.equal(harness.replies.at(-1)?.text, '✅ «Second» is now called «Personal».');
      assert.equal(fs.readFileSync(path.join(second.dataHome, 'label'), 'utf8'), 'Personal');

      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrn', 0));
      await accounts.submitProfileName(harness.key, 'ChatGPT Home');
      assert.equal(harness.state.getOpenCodeDefaultLabels().openai, 'ChatGPT Home');

      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrn', 0));
      assert.equal(accounts.cancelProfileNameCapture(harness.key), 'rename', '/esc words it as a cancelled renaming');
    } finally {
      await harness.state.setOpenCodeDefaultLabel('openai', null);
      removeOpenCodeProfile(second);
      openCodeAccounts = [];
    }
  });

  it('🗑 of a named OpenCode login names the topics on it and where they go; the confirmation removes it through its port (sign-ins stopped, topics moved, files gone)', async () => {
    const second = createNamedOpenCodeLogin('second', 'Second', 'openai');
    openCodeAccounts = [
      buildStoreAccount('openai', { label: 'Home' }),
      { ...buildStoreAccount('openai', { providerName: 'OpenAI', email: 'second@example.com' }), id: 'second', label: 'Second', source: 'named', dataHome: second.dataHome },
    ];
    await harness.state.setBinding(harness.key, 'folder');
    topicRun = { family: 'opencode', rung: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'second' } };
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrm', 1));
      assert.equal(harness.edits.at(-1)?.text, '🗑 Remove the OpenCode account «Second» (OpenAI · second@example.com)? Its sign-in is deleted. Topics on it: 1 — they move to «Home» with their conversation.');
      assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [[oc(screen.messageId!, 'ocrmok', 1)], [oc(screen.messageId!, 'ocmg', 1)]]);
      hasOpenCodeOwnStore = true;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrm', 1));
      assert.match(harness.edits.at(-1)?.text ?? '', /Topics on it: 1 — with their conversation they go to the account chosen for them or for all topics, else to «Home»\.$/, 'on OpenCode 2');
      hasOpenCodeOwnStore = false;
      assert.deepEqual(removedOpenCodeLogins, [], 'asking removes nothing');
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrmok', 1));
      assert.deepEqual(removedOpenCodeLogins, ['second']);
      assert.equal(fs.existsSync(path.join(second.dataHome, 'label')), false);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '', 'the tap is answered at once, without a word');
      assert.equal(screenDuringRemoval, '⏳ Removing «Second»: its conversations are being moved…');
      assert.equal(harness.replies.at(-1)?.text, '✅ OpenCode account «Second» removed.\nTopics moved to «Home»: 1.\nTopics moved to «Private»: 2.\nTopics that could not move: 1 — their next prompt gets the OpenAI sign-in error until you move them.');
      assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/, 'the list again');
    } finally {
      removedOpenCodeLogins.length = 0;
      openCodeAccounts = [];
      await harness.state.removeBinding(harness.key);
      topicRun = { family: null, rung: null };
    }
  });

  it('🗑 of an OpenCode account that cannot be removed: the topic gets the reason and the list shows the account again', async () => {
    const second = createNamedOpenCodeLogin('second', 'Second', 'openai');
    openCodeAccounts = [{ ...buildStoreAccount('openai'), id: 'second', label: 'Second', source: 'named', dataHome: second.dataHome }];
    openCodeRemovalFailure = '⚠️ «Second» was not removed.';
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrm', 0));
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrmok', 0));
      assert.equal(harness.replies.at(-1)?.text, '⚠️ «Second» was not removed.');
      assert.equal(harness.getKeyboardLabels(harness.edits.at(-1)).flat().some((label) => label.includes('Second')), true);
      await harness.runCommand('accounts', 'remove Second');
      assert.deepEqual(harness.replies.slice(-2).map(({ text }) => text), ['⏳ Removing «Second»: its conversations are being moved…', '⚠️ «Second» was not removed.']);
    } finally {
      openCodeRemovalFailure = null;
      openCodeAccounts = [];
      removeOpenCodeProfile(second);
    }
  });

  it('a second tap on «Yes, remove» after the first redrew the screen is out of date: only the account asked about is removed, never the one that took its place', async () => {
    const second = createNamedOpenCodeLogin('second', 'Second', 'openai');
    openCodeAccounts = [
      buildStoreAccount('openai'),
      { ...buildStoreAccount('openai'), id: 'second', label: 'Second', source: 'named', dataHome: second.dataHome },
      buildStoreAccount('openrouter'),
    ];
    try {
      await harness.runCommand('accounts');
      const screen = harness.replies.at(-1)!;
      await harness.tapButton(screen.messageId!, oc(screen.messageId!, 'ocrm', 1));
      const confirm = harness.getKeyboardData(harness.edits.at(-1))[0][0];
      const disconnectedBefore = disconnected.length;
      await harness.tapButton(screen.messageId!, confirm);
      assert.deepEqual(removedOpenCodeLogins, ['second']);
      assert.equal(harness.getKeyboardLabels(harness.edits.at(-1)).flat().includes('OpenCode · openrouter'), true, 'openrouter moved into the removed one\'s place');
      await harness.tapButton(screen.messageId!, confirm);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
      assert.deepEqual(removedOpenCodeLogins, ['second'], 'nothing more removed');
      assert.equal(disconnected.length, disconnectedBefore, 'and nothing disconnected');
    } finally {
      removedOpenCodeLogins.length = 0;
      openCodeAccounts = [];
    }
  });

  it('typed verbs find an OpenCode account by its name, after the Claude accounts: use moves the topic, login signs it in, remove removes it', async () => {
    const second = createNamedOpenCodeLogin('second', 'Second', 'openai');
    openCodeAccounts = [buildStoreAccount('openrouter'), { ...buildStoreAccount('openai'), id: 'second', label: 'Second', source: 'named', dataHome: second.dataHome }];
    await harness.state.setBinding(harness.key, 'folder');
    try {
      await harness.runCommand('accounts', 'use second');
      assert.deepEqual(openCodeMoves.at(-1), { key: harness.key, profileId: 'second' });
      assert.equal(harness.replies.at(-1)?.text, 'moved to Second');
      await harness.runCommand('accounts', 'login SECOND');
      assert.deepEqual(openCodeSignIns.at(-1), { key: harness.key, profileId: 'second' });
      const connectsBefore = startedConnects.length;
      await harness.runCommand('accounts', 'login openrouter');
      assert.deepEqual(startedConnects.slice(connectsBefore), [{ key: harness.key, providerId: 'openrouter' }]);
      await harness.runCommand('accounts', 'remove Second');
      assert.deepEqual(removedOpenCodeLogins, ['second']);
      assert.match(harness.replies.at(-1)?.text ?? '', /^✅ OpenCode account «Second» removed\./);
    } finally {
      removedOpenCodeLogins.length = 0;
      openCodeAccounts = [];
      await harness.state.removeBinding(harness.key);
    }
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

  it('another provider\'s key typed on the command line — as a new account\'s name, or as the account to use — is deleted with its message, never echoed and never a name', async () => {
    const googleKey = `AIza${'Sy0aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV'.slice(0, 35)}`;
    for (const [verbIndex, args] of [`add ${googleKey}`, `use ${googleKey}`].entries()) {
      const commandMessageId = 9_010 + verbIndex;
      await harness.runCommand('accounts', args, commandMessageId);
      assert.ok(harness.deletedMessageIds.includes(commandMessageId), `${args.split(' ')[0]}: the command message is deleted`);
      assert.match(harness.replies.at(-1)?.text ?? '', /^🔐 That command carried a key, so the message was deleted and not used\./);
    }
    assert.ok(harness.replies.every((reply) => !(reply.text ?? '').includes(googleKey)), 'the key is never echoed');
    assert.equal(Object.keys(harness.state.getClaudeProfileRecords()).some((name) => name.startsWith('aiza')), false, 'no account was created');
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
    assert.ok(harness.getKeyboardLabels(screen).flat().some((label) => label === 'Claude · console 💳'), 'no email to show: the name once');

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

  it('a tap on an API account beside a gateway: the answer is one whole toast in every language, however the pick reaches the session; the screen says the rest', async () => {
    machineSignIns.set('console', { variable: 'ANTHROPIC_BASE_URL', filePath: null, isAddressBypassed: true });
    try {
      for (const locale of localeCodes) {
        await runWithLocale(locale, async () => {
          const billed = t('account.pickedApi');
          for (const outcome of applyOutcomes) {
            const apply = t(`account.applied.${outcome}`);
            const longest = `${t('account.setThisTopic', { name: 'x'.repeat(claudeProfileLabelMaxLength), apply })}\n${billed}`;
            assert.ok(longest.length <= callbackToastMaxLength, `${locale}, ${outcome}: ${longest.length} characters with the longest name: ${longest}`);

            await harness.runCommand('accounts');
            const screen = harness.replies.at(-1)!;
            const repliesBefore = harness.replies.length;
            applyOutcome = outcome;
            await harness.tapButton(screen.messageId!, 'acct_use_console');
            assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), `${t('account.setThisTopic', { name: 'console', apply })}\n${billed}`, `${locale}, ${outcome}`);
            assert.equal(harness.replies.length, repliesBefore, `${locale}, ${outcome}: nothing had to be posted beside it`);
            assert.match(harness.edits.at(-1)?.text ?? '', /ℹ️ [^\n]*ANTHROPIC_BASE_URL/, 'the redrawn screen says it');
          }

          // The typed command has no screen: its message says it.
          await harness.runCommand('accounts', 'use console');
          assert.match(harness.replies.at(-1)?.text ?? '', /\nℹ️ [^\n]*ANTHROPIC_BASE_URL[^\n]*$/, locale);
        });
      }
    } finally {
      machineSignIns.clear();
      applyOutcome = 'inactive';
      await harness.state.setClaudeProfileOverride(harness.key, null);
    }
  });

  it('a tap whose answer is longer than a toast, in every language: the toast is its first line, whole, and the message has all of it', async () => {
    machineSignIns.set('default', { variable: 'CLAUDE_CODE_OAUTH_TOKEN', filePath: null });
    try {
      for (const locale of localeCodes) {
        await runWithLocale(locale, async () => {
          // General's answers are the longest: each of them fits on its own, with the longest name too.
          const longestName = 'x'.repeat(claudeProfileLabelMaxLength);
          for (const line of [t('account.setGlobal', { name: longestName }), ...applyOutcomes.map((outcome) => t('account.followSet', { name: longestName, apply: t(`account.applied.${outcome}`) }))]) {
            assert.ok(line.length <= callbackToastMaxLength, `${locale}: ${line.length} characters: ${line}`);
          }
          isGeneralTopic = true;
          for (const [account, label, note] of [
            ['console', 'console', t('account.pickedApiGeneral')],
            ['default', t('account.mainLabel'), t('account.machineSignIn.environment', { variable: 'CLAUDE_CODE_OAUTH_TOKEN' })],
          ]) {
            await harness.runCommand('accounts');
            const screen = harness.replies.at(-1)!;
            const repliesBefore = harness.replies.length;
            await harness.tapButton(screen.messageId!, `acct_use_${account}`);
            const result = t('account.setGlobal', { name: label });
            const whole = `${result}\n${note}`;
            const isFitting = whole.length <= callbackToastMaxLength;
            assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), isFitting ? whole : result, locale);
            assert.deepEqual(harness.replies.slice(repliesBefore).map(({ text }) => text), isFitting ? [] : [whole], locale);
          }
        });
      }
    } finally {
      machineSignIns.clear();
      isGeneralTopic = false;
      await harness.state.setClaudeProfileGlobalDefault('default');
    }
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

  it('OpenCode accounts that cannot be read leave the Claude half of the screen intact', async () => {
    isOpenCodeUnreadable = true;
    try {
      await harness.runCommand('accounts');
      assert.match(harness.replies.at(-1)?.text ?? '', /\n\nClaude Code\n\n. Main — me@example\.com, personal max[\s\S]*\n\nOpenCode — none yet\. ➕ Add connects a provider\.\n\n/);
    } finally {
      isOpenCodeUnreadable = false;
    }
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
    assert.equal(harness.state.getClaudeProfileGlobalDefault(), 'default', 'precondition: it is the account for all topics');
    assert.match(ask?.text ?? '', /\n\n⚠️ It is chosen for all topics\. Topics without a choice of their own go on with another working account; with none, they cannot work until you sign in again\.$/);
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

  it('✏️ of an account\'s own screen (⚙️ Manage) asks for the new name; the next plain message renames it — the id, its buttons and every pick stay — and the screen shows the new name', async () => {
    await harness.state.setClaudeProfileOverride(harness.key, 'work');
    await harness.runCommand('accounts');
    const picker = harness.replies.at(-1)!;
    await harness.tapButton(picker.messageId!, 'acct_mgl');
    const choice = harness.edits.at(-1)!;
    assert.equal(choice.messageId, picker.messageId, 'the choice opens in the screen\'s own message');
    const choiceData = harness.getKeyboardData(choice);
    assert.deepEqual([choiceData[0], choiceData[1], choiceData.at(-1)], [['acct_mg_default'], ['acct_mg_work'], ['acct_back']], 'every account, ~/.claude included, then Back');
    assert.deepEqual(harness.getKeyboardLabels(choice)[0], ['Claude · Main']);
    await harness.tapButton(picker.messageId!, 'acct_mg_work');
    assert.equal(harness.getKeyboardData(harness.edits.at(-1))[1][0], 'acct_ren_work');
    await harness.tapButton(picker.messageId!, 'acct_ren_work');
    assert.match(harness.edits.at(-1)?.text ?? '', /^👤 This topic runs on:/, 'the choice is consumed back into the screen');
    assert.match(harness.replies.at(-1)?.text ?? '', /^✏️ New name for «work» — anything up to 40 characters\. Only the name shown changes/);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true);
    const editsBefore = harness.edits.length;

    await accounts.submitProfileName(harness.key, '  Alex.Example@work  ');
    assert.equal(harness.state.getClaudeProfileRecord('work')?.label, 'Alex.Example@work');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'work', 'the topic\'s pick still names the id');
    assert.ok(fs.existsSync(path.join(dataDir, 'claude-profiles', 'work')), 'the folder keeps its name');
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), false);
    assert.match(harness.replies.at(-1)?.text ?? '', /^✅ «work» is now called «Alex\.Example@work»\.$/);
    const rerendered = harness.edits.at(-1)!;
    assert.equal(harness.edits.length, editsBefore + 1);
    assert.equal(rerendered.messageId, picker.messageId, 'the screen is re-rendered in place');
    assert.match(rerendered.text ?? '', /^👤 This topic runs on: Claude «Alex\.Example@work»\n/);
    assert.match(rerendered.text ?? '', /\n✓ Alex\.Example@work — work@example\.com/);
    const rows = harness.getKeyboardData(rerendered);
    const workIndex = rows.findIndex((row) => row[0] === 'acct_use_work');
    assert.ok(workIndex >= 0, 'the button still carries the id');
    assert.equal(harness.getKeyboardLabels(rerendered)[workIndex][0], '✓ Claude · Alex.Example@work · work@example.com');
  });

  it('a renamed name follows the same rules as a new one: another account\'s name or id is refused and the prompt stays armed; an account may go back to its id; a pasted key is deleted', async () => {
    await harness.runCommand('accounts', 'add spare');
    await harness.runCommand('accounts');
    const picker = harness.replies.at(-1)!;
    await harness.tapButton(picker.messageId!, 'acct_ren_spare');
    await accounts.submitProfileName(harness.key, 'ALEX.EXAMPLE@WORK');
    assert.match(harness.replies.at(-1)?.text ?? '', /^❌ The account «Alex\.Example@work» already has that name\. Send another one\./);
    assert.equal(accounts.checkIsAwaitingProfileName(harness.key), true, 'a refused name keeps the prompt armed');
    await accounts.submitProfileName(harness.key, 'Work');
    assert.match(harness.replies.at(-1)?.text ?? '', /^❌ That is the internal id of the account «Alex\.Example@work», so a typed command could not tell the two apart/);
    await accounts.submitProfileName(harness.key, 'main');
    assert.match(harness.replies.at(-1)?.text ?? '', /The account «Main» already has that name/, '~/.claude is «Main» until renamed: the name is taken');
    const keyMessageId = (await harness.core.replyToThread(harness.key, 'the pasted message'))!;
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
      assert.match(general, /^👤 Claude account for all topics: Личный 🏠\n\nClaude Code\n\n✓ Личный 🏠 — me@example\.com/);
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
    await harness.runCommand('accounts', 'use ALEX.EXAMPLE@work');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'work');
    assert.match(harness.replies.at(-1)?.text ?? '', /account for this topic: work\./, 'the stand-in switch port words it by id; the bot\'s own words name it: fallback tests');
    await harness.runCommand('accounts', 'use Main');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'default');
    await harness.runCommand('accounts', 'use WORK');
    assert.equal(harness.state.getClaudeProfileOverride(harness.key), 'work');
    const startedBefore = startedLogins.length;
    await harness.runCommand('accounts', 'login alex.example@work');
    assert.equal(startedLogins.at(-1)?.profile.name, 'work');
    await harness.runCommand('accounts', 'login main');
    assert.deepEqual(startedLogins.at(-1)?.profile, { name: 'default', configDir: null });
    assert.equal(startedLogins.length, startedBefore + 2);
    await harness.runCommand('accounts', 'login Nobody Here');
    assert.equal(harness.replies.at(-1)?.text, '❌ No profile named Nobody Here. Run /accounts to see the list.');
    assert.equal(startedLogins.length, startedBefore + 2);
    await harness.runCommand('accounts', 'remove Nobody Here');
    assert.equal(harness.replies.at(-1)?.text, '❌ No profile named Nobody Here. Run /accounts to see the list.');
    // A key no shape check knows (lower-case hex) is never posted back: one unbroken word of 24+ characters is not echoed.
    const hexKey = '0123456789abcdef0123456789abcdef';
    for (const verb of ['use', 'login', 'remove']) {
      await harness.runCommand('accounts', `${verb} ${hexKey}`);
      assert.equal(harness.replies.at(-1)?.text, '❌ No account with that name. Run /accounts to see the list.', verb);
    }
    await harness.runCommand('accounts', 'use abcdefghijklmnopqrstuvw');
    assert.equal(harness.replies.at(-1)?.text, '❌ No profile named abcdefghijklmnopqrstuvw. Run /accounts to see the list.', 'a 23-character word is still a name');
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
      assert.equal(row?.[0], 'Claude · Console billing for the… 💳');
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
    fs.mkdirSync(path.join(dataDir, 'claude-profiles', 'alex-example-home'), { recursive: true });
    await harness.runCommand('accounts', 'add Alex.Example@home');
    assert.equal(harness.state.getClaudeProfileRecord('alex-example-home-2')?.label, 'Alex.Example@home');
    fs.rmSync(path.join(dataDir, 'claude-profiles', 'alex-example-home'), { recursive: true, force: true });

    await harness.runCommand('accounts', 'add Ada (worker) id:ADA');
    assert.equal(harness.state.getClaudeProfileRecord('ada')?.label, 'Ada (worker)');
    assert.equal(startedLogins.at(-1)?.profile.name, 'ada', 'a typed id is lowercased');

    const longName = 'Alexandra Example — corporate team seat 2';
    assert.equal(Array.from(longName).length, 41);
    await harness.runCommand('accounts', `add ${longName.slice(0, -2)}`);
    await harness.runCommand('accounts');
    const screen = harness.replies.at(-1)!;
    assert.match(screen.text ?? '', /\n• Alexandra Example — corporate team seat — not signed in/, 'the text shows a long name whole');
    assert.ok(harness.getKeyboardLabels(screen).some((row) => row[0] === '🔑 Claude · Alexandra Example — cor…'), 'a button cuts it with an ellipsis');

    for (const name of ['rabota', 'alex-example-home-2', 'ada', 'alexandra-example-corporate-team']) await harness.state.removeClaudeProfileRecord(name);
  });

  it('an account a setting of the machine signs in instead of says so: under its row, and with the pick in a topic and in General', async () => {
    const note = "⚠️ This machine sets ANTHROPIC_AUTH_TOKEN: Claude runs on it, not on this account's sign-in.";
    machineSignIns.set('default', { variable: 'ANTHROPIC_AUTH_TOKEN', filePath: null });
    try {
      await harness.runCommand('accounts');
      assert.ok(harness.replies.at(-1)?.text?.includes(`\n    ${note}`), harness.replies.at(-1)?.text);
      await harness.runCommand('accounts', 'use default');
      assert.ok(harness.replies.at(-1)?.text?.endsWith(`\n${note}`), harness.replies.at(-1)?.text);
      isGeneralTopic = true;
      await harness.runCommand('accounts', 'use default');
      assert.ok(harness.replies.at(-1)?.text?.endsWith(`\n${note}`), harness.replies.at(-1)?.text);
      machineSignIns.clear();
      await harness.runCommand('accounts', 'use default');
      assert.doesNotMatch(harness.replies.at(-1)?.text ?? '', /ANTHROPIC_AUTH_TOKEN/);
    } finally {
      machineSignIns.clear();
      isGeneralTopic = false;
    }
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
