/**
 * `/accounts` — every account the bot works with, on one screen (`utils/accountsScreenPlan.ts` draws it): the Claude accounts
 * (profiles) and every OpenCode account (OpenCode's own store login of each provider and the named logins), each a block with its
 * usage, one full-width button each. Scenarios:
 *   - in a topic, a tap moves the topic onto the account: a Claude account through the switch path, an OpenCode login of the provider
 *     the topic runs keeps the conversation (when the turn ends, if the agent works), another account opens its model page;
 *   - ⚙️ Manage → an account's own screen: sign in again, rename, remove (D21: the topics on a removed login move to the store login);
 *   - ➕ Add → the service menu: a Claude subscription or API account, or an OpenCode provider → its name → its sign-in;
 *   - in General a Claude account becomes the account for all topics, an OpenCode account opens its own screen.
 * The header and the ✓ say where the topic REALLY runs. `/account`, `/connect` and `/disconnect` stay as hidden aliases; the OpenCode
 * sign-in flows live in `modelProviders.ts` and are entered from here through ports. See README.md in this folder and
 * `utils/claudeProfiles.ts`.
 */
import { Markup, type Context } from 'telegraf';
import type { SessionKey } from '../../../sessionKey';
import { keyToString } from '../../../sessionKey';
import { t } from '../../../i18n';
import { claudeAgentProviderId } from '../../../opencodePlugin/claudeAgentProvider';
import type { InboundCommand } from '../../../platform/inbound';
import type { ClaudeConfigDirApplyResult } from '../../../adapters/claudeConfigDir';
import { appendLimitsListNote, type ClaudeLoginProfile } from '../../../agentLogin/agentLogin';
import { getRunningModelOfAccount, listOpenCodeModelsOfProvider, parseOpenCodeModelLabel, type FallbackChainEntry } from '../../../utils/fallbackChain';
import { formatOpenCodeChoiceName, getOpenCodeChoiceRung } from '../../../utils/openCodeChoiceName';
import type { BackendFamily } from '../../../utils/backendSwitchPlan';
import {
  createOpenCodeProfile,
  deriveOpenCodeProfileId,
  getOpenCodeAccountKey,
  getOpenCodeAccountName,
  getOpenCodeAccountNameEntries,
  openCodeStoreAccountId,
  listOpenCodeProfilesOnClaudeAccount,
  renameOpenCodeProfile,
  rereadOpenCodeProfile,
  type OpenCodeAccount,
  type OpenCodeProfile,
} from '../../../utils/openCodeProfiles';
import { modelPickerNoopCallback } from '../../../utils/modelPickerPlan';
import { checkIsValidProviderId, getOpenCodeProviderName, normalizeProviderId, type OpenCodeProviderCatalog } from '../../../utils/openCodeProviderCatalog';
import { checkIsProviderKeyShaped } from '../../../utils/openCodeAuthLogin';
import {
  accountAddMenuCallback,
  accountAddProviderPageCallbackRe,
  accountAddProviderPickCallbackRe,
  accountManageCallback,
  accountManageClaudeCallbackRe,
  accountOpenCodeManageCallbackRe,
  accountOpenCodeNameItCallbackRe,
  accountTypeProviderCallback,
  buildAccountOpenCodeNameItCallback,
  accountOpenCodeRemoveCallbackRe,
  accountOpenCodeRemoveConfirmCallbackRe,
  accountOpenCodeRenameCallbackRe,
  accountOpenCodeSignInCallbackRe,
  accountOpenCodeTapCallbackRe,
  accountRetiredCallbackRe,
  buildAccountsMainView,
  buildAccountsManageView,
  buildAddMenuView,
  buildAddProvidersPageView,
  buildClaudeAccountView,
  buildOpenCodeAccountView,
  buildOpenCodeRemoveView,
  formatClaudeMachineSignIn,
  listAddMenuProviders,
  type ClaudeScreenAccount,
  type OpenCodeButtonRef,
  type OpenCodeScreenAccount,
  type ScreenView,
} from '../../../utils/accountsScreenPlan';
import type { ClaudeMachineSignIn } from '../../../utils/claudeAccountSettings';
import type { OpenCodeLoginRemoval } from '../../../openCodeAccountRemoval';
import type { OperatorSwitchOutcome } from '../../../utils/operatorSwitchPlan';
import {
  checkClaudeProfileDirExists,
  checkIsAnthropicSecretLike,
  claudeConsoleLoginKeySource,
  claudeProfileNameMaxLength,
  createClaudeProfileLayout,
  defaultClaudeProfileName,
  normaliseClaudeProfileName,
  removeClaudeProfileApiKey,
  removeClaudeProfileLayout,
  signOutDefaultClaudeLogin,
  resolveClaudeProfileDir,
  writeClaudeProfileApiKey,
  type ClaudeAuthStatus,
  type ClaudeProfileBilling,
} from '../../../utils/claudeProfiles';
import type { AnthropicApiKeyCheck } from '../../../utils/anthropicApiKeyCheck';
import {
  buildClaudeProfileNameEntries,
  checkClaudeProfileLabel,
  claudeProfileLabelMaxLength,
  deriveClaudeProfileId,
  describeClaudeProfileIdProblem,
  findClaudeProfileByTypedName,
  normaliseClaudeProfileLabel,
  resolveClaudeProfileCommandName,
  resolveClaudeProfileLabel,
  shortenClaudeProfileLabel,
  type ClaudeProfileIdProblem,
  type ClaudeProfileLabelProblem,
  type ClaudeProfileNameEntry,
} from '../../../utils/claudeProfileLabels';
import { formatClaudeProfileUsageLines, formatOpenCodeAccountUsageLines, type ClaudeProfileUsageSource } from '../../../utils/claudeProfileUsageLines';
import { recordClaudeProfileStatus, type ClaudeProfileSyncResult } from '../../../utils/claudeProfileSync';
import { refreshUsageWithinBudget } from '../../../utils/usageRefreshBudget';
import type { ClaudeProfileUsageView } from '../../../utils/claudeUsage';
import {
  accountAddApiCallback,
  accountAddCallback,
  accountAutoSwitchOffCallback,
  accountAutoSwitchOnCallback,
  accountBackCallback,
  accountFollowDefaultCallback,
  accountFollowOpenCodeCallback,
  accountLoginCallbackRe,
  accountSignInCallbackRe,
  accountOpenCodeModelCallbackRe,
  accountOpenCodePageCallbackRe,
  accountRemoveCallbackRe,
  accountRemoveConfirmCallbackRe,
  accountRenameCallbackRe,
  accountUseCallbackRe,
  buildAccountOpenCodeModelCallback,
  buildAccountOpenCodePageCallback,
  buildAccountPickerRows,
  buildAccountRemoveConfirmCallback,
  countTopicsPerProfile,
  parseAccountCallbackName,
} from '../../../utils/claudeAccountPickerPlan';
import { buildButtonKeyboard, buildMessageSnapshotKey, createDrawingRevisions, getCallbackMessageId, rememberBoundedSnapshot } from './callbackMessage';
import type { BotCore } from './botCore';
import { answerCallbackQuerySafely, createWholeTextAnswerer } from './callbackToast';
import { buildOpenCodeProviderPage, handleModelPick, handleProviderTap } from './modelPage';

/**
 * How a profile change reached the topic's live session: the adapter's own answer, plus `restartRequired`
 * for a backend that cannot re-spawn a working session by itself (the tmux TUI mid-turn).
 */
export type ClaudeProfileApplyOutcome = ClaudeConfigDirApplyResult | 'restartRequired';

/**
 * What the account picker needs from the bot: the shared core, where profiles live, the CLI status probe,
 * the profile sign-in driver, and the hooks that move live sessions onto a changed pick.
 */
export interface ClaudeAccountsPorts
  extends Pick<
    BotCore,
    'bot' | 'command' | 'getState' | 'replyToThread' | 'editThreadMessage' | 'deleteThreadMessage' | 'authoriseContext' | 'withThreadLocale' | 'checkIsGeneral' | 'endOtherTextWaits'
  > {
  getDataDir: () => string;
  /** The instance zone (`/timezone`) the reset instants are shown in. */
  getInstanceTimezone: () => string;
  /** Bring the per-profile usage snapshots up to date (`utils/claudeUsageRefresher.ts`); never throws. */
  refreshClaudeUsage: (options: { maxAgeMs?: number }) => Promise<void>;
  /** The shared profile scan (`utils/claudeProfileSync.ts`, the very one the usage poll runs): adopt folders signed in by hand, probe the profiles. */
  syncClaudeProfiles: (options: { isForced: boolean }) => Promise<ClaudeProfileSyncResult>;
  /** `claude auth status --json` under `configDir` (`null` = `~/.claude`); `null` when the probe fails. */
  readClaudeAuthStatus: (configDir: string | null) => Promise<ClaudeAuthStatus | null>;
  /** The setting that wins over the account's own sign-in in a session of the topic; `null` when they use that sign-in. */
  readClaudeMachineSignIn: (name: string, key: SessionKey) => Promise<ClaudeMachineSignIn | null>;
  /** Start the out-of-band sign-in of `profile`; the relay posts the link and the outcome into the topic. */
  startClaudeProfileLogin: (key: SessionKey, profile: ClaudeLoginProfile) => Promise<void>;
  /** Bring ONE topic's live Claude session onto the account it follows again («↩»); nothing is recorded as its own. */
  applyClaudeProfile: (key: SessionKey) => Promise<ClaudeProfileApplyOutcome>;
  /**
   * General is about to change the account for all topics: read which conversations follow it and wait for a usage limit, BEFORE the
   * change; the returned call, made after it, moves those waits onto the new account, so their work goes on there at once.
   */
  noteLimitWaitsBeforeAccountChange: () => (account: string) => void;
  /** No OpenCode account runs on the Claude account any more: it is removed, or its id goes to a new one (`adapters/createAdapter.ts`). Never throws. */
  takeOpenCodeAccountsOff: (name: string) => Promise<void>;
  /** Bring every served topic's live Claude session onto its resolved profile (after a General change / a removal). */
  applyClaudeProfileEverywhere: () => Promise<void>;
  /**
   * An account's sign-in changed here (a sign-in finished, a key stored): the round of the accounts' states runs at once (`bot.ts`
   * `noteClaudeProfileUsability`) — the log line, the operator's «signed in again» and the unpinned alert, the conversations waiting for
   * an account going on — not at the next usage poll, up to ten minutes later.
   */
  noteClaudeAccountsChanged: () => void;
  /**
   * The operator's own pick of a rung on a topic (`bot.ts`, `utils/operatorSwitchPlan.ts`): an account of the backend
   * the topic runs changes the account, an account picked on the other backend asks first when a conversation is to
   * be handed over (`asked`: the question is already in the topic, nothing more to say), a pick while a limit wait is
   * armed is the limit move. The outcome carries the line to show.
   */
  switchTopicByOperator: (key: SessionKey, to: FallbackChainEntry) => Promise<OperatorSwitchOutcome>;
  /** Every OpenCode account (`utils/openCodeProfiles.ts` `listOpenCodeAccounts`) and the provider catalog of the shared server (`null`: unknown). */
  /**
   * Every OpenCode account (`utils/openCodeProfiles.ts` `listOpenCodeAccounts`) and the shared server's provider catalog (`null`: unknown).
   * `isServerStartAllowed` false (drawing a screen): the server is never started for it — its catalog is then unknown while it is down.
   */
  readOpenCodeAccounts: (options: { isServerStartAllowed: boolean }) => Promise<OpenCodeAccountsRead>;
  /** Whether Claude Code is on this machine: an OpenCode account that runs it is not begun without it. */
  checkIsClaudeInstalled: () => boolean;
  /** The models an OpenCode account offers, as `provider/model` labels (`account` absent = the store login); `[]` when unknown. */
  listOpenCodeModelsOfAccount: (account: string | undefined) => Promise<string[]>;
  /** The limit marks of the OpenCode models, with those of the Claude accounts behind them (`utils/fallbackChain.ts` `addClaudeAccountLimits`). */
  readOpenCodeLimits: () => Readonly<Record<string, string>>;
  /** An OpenCode account's usage as the screens render it (a ChatGPT subscription's windows); `undefined` for none. */
  getOpenCodeAccountUsage: (account: OpenCodeAccount) => ClaudeProfileUsageSource | undefined;
  /**
   * Remove a named OpenCode login (D21): its sign-ins under way stop, the topics on it move to another login with their conversation
   * (`movedTo`; those that cannot keep it and meet the sign-in error: `stayed`), then its files go and its server stops. An OpenCode 2
   * account whose conversations cannot be brought over is not removed.
   */
  removeOpenCodeLogin: (profile: OpenCodeProfile) => Promise<OpenCodeLoginRemoval>;
  /** Whether the login keeps its conversations in a store of its own (OpenCode 2): what its removal does to its topics depends on it. */
  checkHasOpenCodeOwnStore: (profile: OpenCodeProfile) => boolean;
  /** Where the topic runs: the backend family of its agent (`null`: no agent / a shell) and, when known, its rung. */
  getTopicRun: (key: SessionKey) => { family: BackendFamily | null; rung: FallbackChainEntry | null };
  /** Drop a provider's stored credentials and post the outcome — the `/disconnect <provider>` flow, unchanged. */
  disconnectOpenCodeProvider: (key: SessionKey, providerId: string) => Promise<void>;
  /** Start the `/connect <provider>` flow (the method picker: OAuth or API key), unchanged. */
  startOpenCodeConnect: (key: SessionKey, providerId: string) => Promise<void>;
  /** The sign-in method menu of a named OpenCode login (its provider's methods; one method starts at once). */
  showOpenCodeSignInMethods: (key: SessionKey, profile: OpenCodeProfile) => Promise<void>;
  /** Whether a sign-in of `provider`'s login in OpenCode's own store is under way (its OAuth flow, or its API key awaited) in any topic. */
  checkIsOpenCodeStoreSignInRunning: (provider: string) => boolean;
  /** Whether the removal of the named OpenCode login is not over: a new one cannot have its id yet. */
  checkIsOpenCodeAccountBeingRemoved: (accountId: string) => boolean;
  /**
   * A named login this «➕ Add» just created: removed again when its first sign-in is cancelled, refused or fails, or never starts
   * (`utils/openCodeNewLogins.ts`), so its name is free again. Returns what to call once its sign-in started (its method menu posted).
   */
  noteNewOpenCodeLogin: (profile: OpenCodeProfile) => () => void;
  /** Remove the logins a «➕ Add» created whose first sign-in ended without signing in; called before a new name is checked. */
  releaseAbandonedOpenCodeLogins: () => Promise<void>;
  /** Move a topic that runs OpenCode onto another login of the same provider (`profile` absent = the store login); the line to show. */
  pickOpenCodeProfile: (key: SessionKey, profile: OpenCodeProfile | undefined) => Promise<string>;
  /**
   * The «auto switch to a fallback model» setting (`fallbackChain.ts` owns it and its confirmation): the legacy
   * `autoswitch on|off` verb and the old `acct_autosw_*` buttons write it through here.
   */
  applyAutoSwitch: (key: SessionKey, isGeneral: boolean, enabled: boolean) => Promise<string>;
  /** «As in General» in an OpenCode topic: it takes General's account and model again. */
  followGeneralOpenCode: (key: SessionKey) => Promise<void>;
  /** `~/.claude`, where the default login lives; injectable so a test signs out a temp directory, never the real one. */
  getHomeClaudeDir?: () => string;
  /** Whether the API accepts a pasted key (`utils/anthropicApiKeyCheck.ts`); injectable so a test never reaches the network. */
  verifyAnthropicApiKey: (apiKey: string) => Promise<AnthropicApiKeyCheck>;
  /** One profile as the usage screens render it: its record plus the operator's credit figure — the very view `/limits` renders (`bot.ts`). */
  getProfileUsageView: (name: string) => ClaudeProfileUsageView;
  /** Whether the `/limits_autoswitch` list names Claude accounts but not this one (`checkIsClaudeProfileMissingFromChain`): a stored API key then says to add it. */
  checkIsProfileMissingFromLimitsList: (profileName: string) => boolean;
}

/** The OpenCode accounts as read for the screen, the catalog they were read with, and whether the list is complete (`readOpenCodeAccounts`). */
export interface OpenCodeAccountsRead {
  accounts: OpenCodeAccount[];
  catalog: OpenCodeProviderCatalog | null;
  isComplete: boolean;
}

/** Screens whose snapshot is kept (the newest); an older keyboard is refused as expired. */
const screenSnapshotLimit = 50;

/**
 * What a topic's next plain message answers: «➕»'s name of a new Claude account (a subscription one, or one billed to the API) or
 * id of the OpenCode provider to connect, or ✏️'s new display name of `name` — with the screen the ✏️ sat on, re-rendered once
 * the name is set (`null`: none known).
 */
type ProfileNameCapture =
  | { kind: 'claudeName' }
  | { kind: 'claudeApiName' }
  | { kind: 'openCodeName'; provider: string; providerName: string }
  | { kind: 'providerId' }
  | { kind: 'rename'; name: string; pickerMessageId: number | null }
  | { kind: 'openCodeRename'; account: { id: string; provider: string }; pickerMessageId: number | null };

/** What a cancelled capture was: adding an account or a provider, or renaming an account. */
export type ProfileNameCaptureCancel = 'add' | 'rename';

/** The word of `/accounts add … id:<id>` that picks the new account's id by hand (`id:` and the id, one word). */
const explicitIdPrefix = 'id:';

/** The last word of `/accounts add <name> api`: the account is billed to API credits. */
const apiBillingWord = 'api';

/**
 * @description The words after `/accounts add`: the display name, whether the last word is `api` (an account billed to API credits)
 * and the id typed by hand (`id:<id>`, anywhere; `null` when none). A bare `add` / `add api` has an empty name: the name is asked.
 */
export function parseAccountAddWords(words: readonly string[]): { label: string; isApi: boolean; explicitId: string | null } {
  let explicitId: string | null = null;
  const rest: string[] = [];
  for (const word of words) {
    if (word.toLowerCase().startsWith(explicitIdPrefix)) explicitId = word.slice(explicitIdPrefix.length);
    else rest.push(word);
  }
  const isApi = rest.at(-1)?.toLowerCase() === apiBillingWord;
  return { label: (isApi ? rest.slice(0, -1) : rest).join(' ').trim(), isApi, explicitId };
}

/** A typed word this long with no space may be a key no shape check knows (a hex key): a refusal never posts it back. */
const echoedTypedWordMaxLength = 23;

/** «No account with that name»: the typed name is echoed unless it is one unbroken word long enough to be a key. */
function formatUnknownTypedAccount(typed: string): string {
  const isKeyLength = !/\s/.test(typed) && Array.from(typed).length > echoedTypedWordMaxLength;
  return isKeyLength ? t('account.unknownTyped') : t('account.unknown', { name: typed });
}

/**
 * @description Build the `/account` feature over its ports: the command, its buttons, the name capture the
 * «Add» button arms (the text handler asks `checkIsAwaitingProfileName` / `submitProfileName`), and the
 * auth-status sink the sign-in driver reports to.
 */
export function createClaudeAccounts(ports: ClaudeAccountsPorts) {
  const {
    bot, command, getState, replyToThread, editThreadMessage, deleteThreadMessage, authoriseContext, withThreadLocale, checkIsGeneral,
    getDataDir, getInstanceTimezone, refreshClaudeUsage, syncClaudeProfiles, readClaudeAuthStatus, readClaudeMachineSignIn, startClaudeProfileLogin, applyClaudeProfile,
    applyClaudeProfileEverywhere, takeOpenCodeAccountsOff, noteLimitWaitsBeforeAccountChange, switchTopicByOperator, readOpenCodeAccounts, checkIsClaudeInstalled, listOpenCodeModelsOfAccount, readOpenCodeLimits, getOpenCodeAccountUsage, removeOpenCodeLogin, checkHasOpenCodeOwnStore,
    getTopicRun, disconnectOpenCodeProvider, startOpenCodeConnect, showOpenCodeSignInMethods, pickOpenCodeProfile, checkIsOpenCodeStoreSignInRunning, checkIsOpenCodeAccountBeingRemoved, noteNewOpenCodeLogin, releaseAbandonedOpenCodeLogins, applyAutoSwitch, followGeneralOpenCode, getHomeClaudeDir,
    verifyAnthropicApiKey, getProfileUsageView, checkIsProfileMissingFromLimitsList, noteClaudeAccountsChanged, endOtherTextWaits,
  } = ports;
  const answerWithWholeText = createWholeTextAnswerer(replyToThread);

  /**
   * Topics whose next plain message answers «➕» or ✏️ ({@link ProfileNameCapture}). One capture per topic; armed by the buttons /
   * `add`, disarmed by a slash command or `/esc`.
   */
  const awaitingProfileName = new Map<string, ProfileNameCapture>();
  /**
   * What each screen MESSAGE's buttons index, keyed by chat + message id (`buildMessageSnapshotKey`: a message id is unique only within
   * one chat): the OpenCode accounts it was drawn with, and the providers of its ➕ menu.
   */
  const screenSnapshots = new Map<string, {
    openCode?: { revision: number; accounts: { id: string; provider: string }[] };
    providers?: { id: string; name: string; isFeatured: boolean }[];
  }>();
  /** The revisions of the drawings of a message's OpenCode list (see {@link resolveOpenCodeAccount}). */
  const openCodeRevisions = createDrawingRevisions();
  /** The account whose model page a screen MESSAGE shows, with the models its buttons index (dropped when the screen is re-rendered). */
  const pageSnapshots = new Map<string, { providerId: string; account?: string; models: string[] }>();

  /** The Claude account a topic's next Claude session takes: its own pick, else the instance default. */
  function resolveClaudeAccountName(key: SessionKey, isGeneral: boolean): string {
    return isGeneral ? getState().getClaudeProfileGlobalDefault() : getState().resolveClaudeProfileName(key);
  }

  /**
   * The account the ✓ sits on. General: the instance default. A topic: the account its Claude session RUNS on (which is
   * not the pick while a switch is deferred), no account while it runs OpenCode, and — with no agent — the pick the next
   * start takes.
   */
  function resolveActiveName(key: SessionKey, isGeneral: boolean): string | null {
    if (isGeneral) return getState().getClaudeProfileGlobalDefault();
    const run = getTopicRun(key);
    if (run.family === 'opencode') return null;
    return run.rung?.backend === 'claude' ? run.rung.profile : resolveClaudeAccountName(key, false);
  }

  /** The config directory of a profile; `null` for `default`. */
  function resolveDir(name: string): string | null {
    return resolveClaudeProfileDir(getDataDir(), name);
  }

  function checkIsKnownProfile(name: string): boolean {
    return name === defaultClaudeProfileName || getState().getClaudeProfileRecord(name) !== undefined;
  }

  /** What an account is called on this screen: its display name, `default`'s «Main», else its id (`utils/claudeProfileLabels.ts`). */
  function formatLabel(name: string): string {
    return resolveClaudeProfileLabel(name, getState().getAllClaudeProfileInfos());
  }

  /** What a message tells the operator to type for an account: its name when that finds it, else its id (`resolveClaudeProfileCommandName`). */
  function formatCommandName(name: string): string {
    return resolveClaudeProfileCommandName(name, getState().getAllClaudeProfileInfos());
  }

  /** Every account the name rules look at — `default` (signed out or not: its id and «Main» in every language stay taken) and the added ones. */
  function listNameEntries(): ClaudeProfileNameEntry[] {
    return buildClaudeProfileNameEntries(getState().getAllClaudeProfileInfos());
  }

  /**
   * Drop the name kept for a store login that is not there — its sign-in at ➕ ended without a credential, or it was disconnected — unless
   * a sign-in of that provider's store login is under way (its method menu open included). Only a COMPLETE listing may say a login is not
   * there (the catalog known, the store's sign-ins read, every named login read): a login an environment variable, `opencode.json` or
   * nothing enables is missing from a list read while the server is down, and its name the operator gave it must never go with it.
   */
  async function releaseUnusedStoreNames(read: OpenCodeAccountsRead): Promise<void> {
    if (!read.isComplete) return;
    const listedStores = new Set(read.accounts.filter(({ id }) => id === openCodeStoreAccountId).map(({ provider }) => provider));
    for (const provider of Object.keys(getState().getOpenCodeDefaultLabels())) {
      if (listedStores.has(provider) || checkIsOpenCodeStoreSignInRunning(provider)) continue;
      await getState().setOpenCodeDefaultLabel(provider, null);
      console.log(`[accounts] the name kept for the ${provider} store login was released: no such login, no sign-in under way`);
    }
  }

  /**
   * The name rules' view of every account, OpenCode's included (D5: a name is unique across all of them, so a typed verb finds either
   * kind). A store login named at ➕ whose sign-in is still under way keeps its name taken; unused names are released first.
   */
  async function readAllNameEntries(read: OpenCodeAccountsRead): Promise<ClaudeProfileNameEntry[]> {
    await releaseUnusedStoreNames(read);
    const openCodeAccounts = read.accounts;
    const listedStores = new Set(openCodeAccounts.filter(({ id }) => id === openCodeStoreAccountId).map(({ provider }) => provider));
    const namedStores = Object.entries(getState().getOpenCodeDefaultLabels())
      .filter(([provider]) => !listedStores.has(provider))
      .map(([provider, label]) => ({ name: getOpenCodeAccountKey({ id: openCodeStoreAccountId, provider }), labels: [label] }));
    return [...listNameEntries(), ...getOpenCodeAccountNameEntries(openCodeAccounts), ...namedStores];
  }

  /** The account a typed name means — an id or a display name, case ignored — or `null`. */
  function findTypedProfile(typed: string): string | null {
    return findClaudeProfileByTypedName(typed, listNameEntries());
  }

  /** The OpenCode account a typed name means (its name, case ignored), when no Claude account answers to it; `null` for none. */
  async function findTypedOpenCodeAccount(typed: string): Promise<OpenCodeAccount | null> {
    const { accounts } = await readOpenCode();
    const found = findClaudeProfileByTypedName(typed, getOpenCodeAccountNameEntries(accounts));
    return accounts.find((account) => getOpenCodeAccountKey(account) === found) ?? null;
  }

  /** The refusal of a display name, in the active locale. */
  function describeLabelProblem(problem: ClaudeProfileLabelProblem): string {
    switch (problem.kind) {
      case 'empty': return t('account.labelEmpty', { max: claudeProfileLabelMaxLength });
      case 'tooLong': return t('account.labelTooLong', { max: problem.max });
      case 'taken': return t('account.labelTaken', { name: problem.label });
      case 'isId': return t('account.labelIsId', { name: problem.label });
    }
  }

  /** The refusal of an id typed by hand (`id:<id>`): which character it cannot hold, never that capitals are refused (they are lowercased). */
  function describeIdProblem(problem: ClaudeProfileIdProblem): string {
    const reason = problem.kind === 'character' || problem.kind === 'firstCharacter'
      ? t(`account.idProblem.${problem.kind}`, { character: problem.character })
      : problem.kind === 'tooLong'
        ? t('account.idProblem.tooLong', { max: problem.max })
        : problem.kind === 'buttonWord'
          ? t('account.idProblem.buttonWord', { id: problem.id })
          : t(`account.idProblem.${problem.kind}`);
    return t('account.invalidName', { problem: reason, max: claudeProfileNameMaxLength });
  }

  /** How a known profile pays, as last recorded (`default` from its hidden record); `null` when never recorded. */
  function readBilling(name: string): ClaudeProfileBilling | null {
    return getState().getClaudeProfileInfo(name)?.billing ?? null;
  }

  /**
   * @description Re-read every profile's auth status (the default's too) and persist what changed, so the picker shows the CLI's
   * truth, not the state of the last sign-in — and adopt a profile folder signed in by hand that has no record yet. The shared scan
   * (`utils/claudeProfileSync.ts`), forced: one short `claude auth status` per profile, in parallel; a failed probe leaves the
   * record as it was.
   */
  async function refreshProfileStatuses(): Promise<ClaudeAuthStatus | null> {
    return (await syncClaudeProfiles({ isForced: true })).defaultStatus;
  }

  /** Persist a probe's answer on the profile's record (nothing for a failed probe) — the shared `recordClaudeProfileStatus`. */
  function recordProfileStatus(name: string, status: ClaudeAuthStatus | null): Promise<void> {
    return recordClaudeProfileStatus(getState(), name, status);
  }

  /**
   * The sign-in driver's report at the end of a profile sign-in: record it, then move live sessions onto it. A Console
   * sign-in that created its key replaces an older pasted key of the same account (the latest sign-in wins); the record
   * then takes the probe the sessions see — a failed Console sign-in over a working pasted key leaves the account
   * signed in.
   */
  async function onClaudeProfileAuthStatus(_key: SessionKey, profile: ClaudeLoginProfile, status: ClaudeAuthStatus | null): Promise<void> {
    let recorded = status;
    if (profile.billing === 'api' && profile.configDir !== null) {
      if (status?.loggedIn && status.apiKeySource === claudeConsoleLoginKeySource) removeClaudeProfileApiKey(profile.configDir);
      recorded = await readClaudeAuthStatus(profile.configDir) ?? status;
    }
    await recordProfileStatus(profile.name, recorded);
    // A sign-in is the operator acting on the account: a used-up-credits mark ends with it, and so does the CLI's refusal of it.
    if (recorded?.loggedIn) {
      getState().liftClaudeProfileCreditExhaustion(profile.name);
      await getState().setClaudeProfileAuthRefusal(profile.name, null);
    }
    // At once, not at the next poll: the operator hears it is back, and the conversations waiting for an account go on.
    noteClaudeAccountsChanged();
    // A topic may already have picked the profile before its sign-in: its sleeping session resumes under it by
    // itself, and a live one is re-spawned now that the account exists.
    if (recorded?.loggedIn) await applyClaudeProfileEverywhere();
  }

  /**
   * @description An API key pasted into an API account's sign-in (the driver already deleted the message and stopped
   * the Console login): asked of the API first — a key it refuses is not stored — then kept in the profile's own
   * directory (`0600`, read by the `apiKeyHelper` of that profile's launches only), the account probed and recorded,
   * and live topics moved onto it. Returns the line to post; the key itself is never logged or echoed.
   */
  async function onClaudeProfileApiKey(_key: SessionKey, profile: ClaudeLoginProfile, apiKey: string): Promise<string> {
    const label = formatLabel(profile.name);
    if (profile.configDir === null || !checkIsKnownProfile(profile.name)) return t('account.apiKeyNoDirectory', { name: label });
    const check = await verifyAnthropicApiKey(apiKey);
    if (check === 'invalid') return t('account.apiKeyRejected', { name: label, login: formatCommandName(profile.name) });
    try {
      createClaudeProfileLayout({ dataDir: getDataDir(), name: profile.name });
      writeClaudeProfileApiKey(profile.configDir, apiKey);
    } catch (e) {
      console.error(`[account] storing the API key of ${profile.name} failed:`, e instanceof Error ? e.message : e);
      return t('account.createFailed', { name: label });
    }
    const status = await readClaudeAuthStatus(profile.configDir);
    await getState().upsertClaudeProfileRecord(profile.name, { billing: 'api' });
    await recordProfileStatus(profile.name, status);
    getState().liftClaudeProfileCreditExhaustion(profile.name);
    await getState().setClaudeProfileAuthRefusal(profile.name, null);
    noteClaudeAccountsChanged();
    if (status?.loggedIn) await applyClaudeProfileEverywhere();
    console.log(`[account] ${profile.name}: an API key was stored (${check === 'valid' ? 'accepted by the API' : 'not verified'})`);
    return appendLimitsListNote(
      t(check === 'valid' ? 'account.apiKeySaved' : 'account.apiKeySavedUnverified', { name: label }),
      label,
      checkIsProfileMissingFromLimitsList(profile.name),
    );
  }

  /**
   * The profile's usage under its row (`utils/claudeProfileUsageLines.ts`, the renderer `/limits` shares), each
   * line on its own row. Nothing for a profile never polled.
   */
  function readUsageLines(source: ClaudeProfileUsageSource | undefined): string[] {
    return formatClaudeProfileUsageLines(source, getInstanceTimezone(), Date.now());
  }

  /**
   * The Claude rows. `isProbed`: every account's sign-in is probed first and the usage poll runs beside (the main screen);
   * otherwise the last recorded state is drawn at once (⚙️'s pages, which only name the accounts).
   */
  async function buildClaudeScreenAccounts(key: SessionKey, isGeneral: boolean, isProbed: boolean): Promise<ClaudeScreenAccount[]> {
    // The usage poll runs beside the status probes; a snapshot younger than a minute is kept, and a slow usage endpoint never holds the screen.
    const defaultStatus = isProbed
      ? (await Promise.all([refreshProfileStatuses(), refreshUsageWithinBudget(refreshClaudeUsage)]))[0]
      : null;
    // Read after the probes: a sign-in found there lifts `default`'s «removed» mark.
    const state = getState();
    const recordedDefault = state.getClaudeProfileInfo(defaultClaudeProfileName);
    // A topic is counted under the account it runs on: one that runs OpenCode counts under its OpenCode login only (decision (agent),
    // final review nit 3), not also under the Claude account it would resolve to.
    const topicCounts = countTopicsPerProfile(state.listBindings()
      .filter(({ key: boundKey }) => getTopicRun(boundKey).family !== 'opencode')
      .map(({ key: boundKey }) => state.resolveClaudeProfileName(boundKey)));
    const rows = buildAccountPickerRows({
      isDefaultRemoved: recordedDefault?.isRemoved === true,
      getLabel: formatLabel,
      records: state.getClaudeProfileRecords(),
      defaultStatus: {
        // The CLI's refusal of `default` on a turn outweighs a probe that still finds a login there (a revoked one, a switch of the organization's).
        loggedIn: recordedDefault?.authRefusal !== undefined ? false : (defaultStatus?.loggedIn ?? recordedDefault?.loggedIn),
        email: defaultStatus?.email ?? recordedDefault?.email ?? null,
        subscriptionType: defaultStatus?.subscriptionType ?? recordedDefault?.subscriptionType ?? null,
        billing: defaultStatus?.billing ?? readBilling(defaultClaudeProfileName),
      },
      activeName: resolveActiveName(key, isGeneral),
      topicCounts,
    });
    const machineSignIns = await Promise.all(rows.map((row) => readClaudeMachineSignIn(row.name, key)));
    return rows.map((row, index) => ({ row, machineSignIn: machineSignIns[index], usageLines: readUsageLines(getProfileUsageView(row.name)) }));
  }

  /**
   * The OpenCode accounts and catalog; none when they cannot be read. A screen reads them without starting the server; ➕'s name step,
   * which decides between the store login and a named one, may start it (the sign-in that follows needs it anyway).
   */
  async function readOpenCode(options: { isServerStartAllowed: boolean } = { isServerStartAllowed: false }): Promise<OpenCodeAccountsRead> {
    try {
      return await readOpenCodeAccounts(options);
    } catch (e) {
      console.warn('[accounts] the OpenCode accounts are unavailable:', e instanceof Error ? e.message : e);
      return { accounts: [], catalog: null, isComplete: false };
    }
  }

  /** Where each bound topic that runs OpenCode runs, counted per account (`<id>/<provider>`). */
  function countOpenCodeTopics(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const { key: boundKey } of getState().listBindings()) {
      const run = getTopicRun(boundKey);
      if (run.family !== 'opencode' || run.rung?.backend !== 'opencode') continue;
      const accountKey = `${run.rung.account ?? openCodeStoreAccountId}/${run.rung.providerId}`;
      counts.set(accountKey, (counts.get(accountKey) ?? 0) + 1);
    }
    return counts;
  }

  /** The OpenCode accounts as the screen shows them: the ✓ (where the topic runs; in General the one for all topics), the topics on each, the usage under it. */
  function buildOpenCodeScreenAccounts(key: SessionKey, isGeneral: boolean, accounts: readonly OpenCodeAccount[]): OpenCodeScreenAccount[] {
    const rung = isGeneral ? getOpenCodeChoiceRung(getState().getTopicDefaults().openCode) : getTopicRun(key).rung;
    const topicCounts = countOpenCodeTopics();
    return accounts.map((account) => {
      const accountId = account.id === openCodeStoreAccountId ? undefined : account.id;
      return {
        account,
        isActive: getRunningModelOfAccount(rung, account.provider, accountId) !== null,
        topicCount: topicCounts.get(`${account.id}/${account.provider}`) ?? 0,
        usageLines: account.isSignedIn ? formatOpenCodeAccountUsageLines(getOpenCodeAccountUsage(account), getInstanceTimezone(), Date.now()) : [],
      };
    });
  }

  /** Where the topic runs, for the header: `Claude «Work»`, `OpenCode «Second» · openai/gpt-5.5`, or `OpenCode` while its model is unknown. */
  function formatRunLabel(key: SessionKey, openCode: readonly OpenCodeScreenAccount[]): string {
    const run = getTopicRun(key);
    if (run.family === 'opencode') {
      if (run.rung?.backend !== 'opencode') return t('fallback.backendOpenCode');
      const active = openCode.find(({ isActive }) => isActive)?.account.label ?? run.rung.account ?? run.rung.providerId;
      return t('accounts.runOpenCode', { name: active, model: `${run.rung.providerId}/${run.rung.modelId}` });
    }
    return `${t('fallback.backendClaude')} «${formatLabel(resolveActiveName(key, false) ?? resolveClaudeAccountName(key, false))}»`;
  }

  /** Every account of the screen: the Claude rows (probed or as recorded), the OpenCode accounts and the catalog they came with. */
  async function buildScreenAccounts(key: SessionKey, isGeneral: boolean, isProbed: boolean) {
    const [claude, openCode] = await Promise.all([buildClaudeScreenAccounts(key, isGeneral, isProbed), readOpenCode()]);
    return { claude, openCode: buildOpenCodeScreenAccounts(key, isGeneral, openCode.accounts), catalog: openCode.catalog };
  }

  /** The main screen of a topic (or General), with the OpenCode accounts its buttons index. */
  async function buildMainView(key: SessionKey, isGeneral: boolean, openCodeRevision: number): Promise<{ view: ScreenView; openCode: OpenCodeScreenAccount[] }> {
    const { claude, openCode } = await buildScreenAccounts(key, isGeneral, true);
    const isDefaultRemoved = getState().getClaudeProfileInfo(defaultClaudeProfileName)?.isRemoved === true;
    const view = buildAccountsMainView({
      isGeneral,
      current: isGeneral ? formatLabel(resolveClaudeAccountName(key, true)) : formatRunLabel(key, openCode),
      claude,
      openCode,
      openCodeRevision,
      removedDefaultNote: isDefaultRemoved
        ? t('accounts.defaultRemovedNote', { name: formatLabel(defaultClaudeProfileName), login: formatCommandName(defaultClaudeProfileName) })
        : null,
      // Offered by what a person chose here: an account the bot moved the topic to is left by General's next pick.
      followDefaultName: !isGeneral && getState().getTopicChoices(key).claudeAccount !== undefined ? formatLabel(getState().getClaudeProfileGlobalDefault()) : null,
      followOpenCodeName: getFollowOpenCodeName(key, isGeneral),
      generalOpenCodeName: getGeneralOpenCodeName(isGeneral),
    });
    return { view, openCode };
  }

  /** General's header line: OpenCode's account and model for all topics. */
  function getGeneralOpenCodeName(isGeneral: boolean): string | null {
    const choice = getState().getTopicDefaults().openCode;
    return !isGeneral || choice === undefined ? null : formatOpenCodeChoiceName(getDataDir(), getState().getOpenCodeDefaultLabels(), choice);
  }

  function checkIsOpenCodeAccountForAllTopics(account: OpenCodeAccount): boolean {
    const choice = getState().getTopicDefaults().openCode;
    if (account.id !== openCodeStoreAccountId) return choice?.account === account.id;
    return choice?.account === undefined && getOpenCodeChoiceRung(choice)?.providerId === account.provider;
  }

  /** The account for all topics an OpenCode topic with a choice of its own may go back to. */
  function getFollowOpenCodeName(key: SessionKey, isGeneral: boolean): string | null {
    const choice = getState().getTopicDefaults().openCode;
    if (isGeneral || choice === undefined || getTopicRun(key).family !== 'opencode' || getState().getTopicChoices(key).openCode === undefined) return null;
    const target = getOpenCodeChoiceRung(choice);
    return target === null ? null : getOpenCodeAccountName(getState().getOpenCodeDefaultLabels(), { provider: target.providerId, account: target.account });
  }

  function toKeyboard(view: ScreenView) {
    return buildButtonKeyboard(view.rows);
  }

  /** Remember the OpenCode accounts a message's buttons point at, under the drawing's revision (its model page, if one was open, is gone). */
  function rememberOpenCodeAccounts(key: SessionKey, messageId: number, openCode: readonly OpenCodeScreenAccount[], revision: number): void {
    const snapshotKey = buildMessageSnapshotKey(key, messageId);
    pageSnapshots.delete(snapshotKey);
    const accounts = openCode.map(({ account }) => ({ id: account.id, provider: account.provider }));
    rememberBoundedSnapshot(screenSnapshots, snapshotKey, { ...screenSnapshots.get(snapshotKey), openCode: { revision, accounts } }, screenSnapshotLimit);
  }

  /** Post the screen as a new message and remember the accounts its buttons point at. */
  async function postPicker(key: SessionKey, isGeneral: boolean): Promise<void> {
    const revision = openCodeRevisions.allocate();
    const { view, openCode } = await buildMainView(key, isGeneral, revision);
    const messageId = await replyToThread(key, view.text, toKeyboard(view));
    if (messageId !== null) rememberOpenCodeAccounts(key, messageId, openCode, revision);
  }

  /** Re-render the main screen IN PLACE (it is meant for repeated use, like `/model`); best-effort. */
  async function rerenderPicker(key: SessionKey, messageId: number | null, isGeneral: boolean): Promise<void> {
    if (messageId === null) return;
    const revision = openCodeRevisions.allocate();
    const { view, openCode } = await buildMainView(key, isGeneral, revision);
    rememberOpenCodeAccounts(key, messageId, openCode, revision);
    await editThreadMessage(key, messageId, view.text, toKeyboard(view));
  }

  /** ⚙️: «Which account?» in the screen's message (drawn from the recorded state, no probes). */
  async function showManageList(key: SessionKey, isGeneral: boolean, messageId: number): Promise<void> {
    const { claude, openCode } = await buildScreenAccounts(key, isGeneral, false);
    const revision = openCodeRevisions.allocate();
    rememberOpenCodeAccounts(key, messageId, openCode, revision);
    const view = buildAccountsManageView({ claude, openCode, openCodeRevision: revision });
    await editThreadMessage(key, messageId, view.text, toKeyboard(view));
  }

  /**
   * The OpenCode account a button of `messageId` points at (`ref`: the drawing's revision and the index in its list), read anew —
   * `null` when the message has no such list, the button is of an older drawing of the message, or the account is gone.
   */
  async function resolveOpenCodeAccount(key: SessionKey, isGeneral: boolean, messageId: number | null, buttonRef: OpenCodeButtonRef): Promise<{ entry: OpenCodeScreenAccount; storeLabel: string | null } | null> {
    const drawn = messageId === null ? undefined : screenSnapshots.get(buildMessageSnapshotKey(key, messageId))?.openCode;
    const ref = drawn?.revision === buttonRef.revision ? drawn.accounts[buttonRef.index] : undefined;
    if (ref === undefined) return null;
    const { accounts } = await readOpenCode();
    const entry = buildOpenCodeScreenAccounts(key, isGeneral, accounts).find(({ account }) => account.id === ref.id && account.provider === ref.provider);
    if (entry === undefined) return null;
    const store = accounts.find((account) => account.id === openCodeStoreAccountId && account.provider === ref.provider);
    return { entry, storeLabel: store?.label ?? null };
  }

  /** The named login of an OpenCode account as it is on disk now; `undefined` for a store login or one removed since. */
  function getNamedLogin(account: OpenCodeAccount): OpenCodeProfile | undefined {
    if (account.id === openCodeStoreAccountId) return undefined;
    return rereadOpenCodeProfile({ id: account.id, provider: account.provider, label: account.label, dataHome: account.dataHome });
  }

  function describeApplyOutcome(outcome: ClaudeProfileApplyOutcome): string {
    return t(`account.applied.${outcome}`);
  }

  /**
   * @description Apply a pick and RETURN the confirmation — the one write path behind the command and the
   * button. A regular topic sets its own pick and its live session follows at once (idle: re-spawned, same
   * conversation; working: at turn end; sleeping: at the next resume). General sets the instance default and
   * every topic that follows the default is moved the same way. A profile that is not signed in is refused:
   * a session started under it would only fail with a logged-out error. On a topic that runs OpenCode the pick is
   * a switch to Claude (`switchTopicByOperator`, which also makes the limit move while a usage-limit wait is armed): the answer
   * is then the question already posted (`null`: nothing to say) or the line that the topic switched.
   * `isTyped`: the command, which has no screen to read. A tap's answer is a toast, so it leaves out what `/accounts` says and is no
   * warning: that the account goes around the machine's address.
   */
  async function applyPick(key: SessionKey, isGeneral: boolean, name: string, isTyped = false): Promise<string | null> {
    if (!checkIsKnownProfile(name)) return t('account.unknown', { name });
    if (name !== defaultClaudeProfileName) {
      const status = await readClaudeAuthStatus(resolveDir(name));
      await recordProfileStatus(name, status);
      if (status !== null && !status.loggedIn) return t('account.notLoggedIn', { name: formatLabel(name), login: formatCommandName(name) });
    }
    // An account billed to the API says so whenever it is picked: from now on that topic (or every topic following General) costs money per request.
    const meteredNote = readBilling(name) === 'api' ? `\n${t(isGeneral ? 'account.pickedApiGeneral' : 'account.pickedApi')}` : '';
    // So does one whose sign-in a setting of the machine replaces: the pick alone does not put the topic on that account.
    const machineSignIn = await readClaudeMachineSignIn(name, key);
    const machineNote = machineSignIn === null || (machineSignIn.isAddressBypassed && !isTyped) ? '' : `\n${formatClaudeMachineSignIn(machineSignIn)}`;
    if (isGeneral) {
      // The operator's pick is the act that ends a used-up-credits mark (in a topic the switch path clears it).
      getState().liftClaudeProfileCreditExhaustion(name);
      const moveLimitWaits = noteLimitWaitsBeforeAccountChange();
      // General's agent and every topic with no account chosen follow the pick: an account a limit move gave one of them would keep
      // it off it. A topic where a person chose an account keeps it.
      await getState().setClaudeAccountForAllTopics(key, name);
      await applyClaudeProfileEverywhere();
      moveLimitWaits(name);
      return `${t('account.setGlobal', { name: formatLabel(name) })}${meteredNote}${machineNote}`;
    }
    const outcome = await switchTopicByOperator(key, { backend: 'claude', profile: name, model: null });
    if (outcome.kind === 'asked') return null;
    return outcome.kind === 'switched' ? `${outcome.text}${meteredNote}${machineNote}` : outcome.text;
  }

  /** A topic drops its own account; its session follows the one for all topics from now on. */
  async function applyFollowDefault(key: SessionKey): Promise<string> {
    await getState().followGeneralClaudeAccount(key);
    const name = getState().getClaudeProfileGlobalDefault();
    const outcome = await applyClaudeProfile(key);
    return t('account.followSet', { name: formatLabel(name), apply: describeApplyOutcome(outcome) });
  }

  /**
   * @description The id a new account with the display name `label` gets: the one typed by hand (`id:<id>`, lowercased), refused when it
   * is no valid id or is taken; else derived from the name, a number added on a clash. Taken, both ways: a known id, `default`, another
   * account's display name, or a folder already on disk — one the profile scan has not adopted yet holds whatever login it holds, and a
   * new account must never start on it.
   */
  function pickNewProfileId(label: string, explicitId: string | null, entries: readonly ClaudeProfileNameEntry[]): { ok: true; id: string } | { ok: false; refusal: string } {
    const takenIds = new Set(entries.flatMap((entry) => [entry.name, ...entry.labels.map((known) => known.toLowerCase())]));
    const checkIsTaken = (id: string): boolean => takenIds.has(id) || checkClaudeProfileDirExists(getDataDir(), id);
    if (explicitId !== null) {
      const id = normaliseClaudeProfileName(explicitId);
      const problem = describeClaudeProfileIdProblem(id);
      if (problem !== null) return { ok: false, refusal: describeIdProblem(problem) };
      const owner = findClaudeProfileByTypedName(id, entries);
      if (owner !== null || checkIsTaken(id)) return { ok: false, refusal: t('account.exists', { name: owner === null ? id : formatLabel(owner) }) };
      return { ok: true, id };
    }
    return { ok: true, id: deriveClaudeProfileId(label, checkIsTaken) };
  }

  /**
   * @description Create an account and start its sign-in: `rawLabel` is its display name (free text, {@link checkClaudeProfileLabel}),
   * its fixed id derived from it unless typed by hand ({@link pickNewProfileId}); then the directory with its shared links, the registry
   * record with the display name (flushed before the sign-in, so a crash never leaves a signed-in directory the picker cannot see), then
   * the relay posts the link. An API account (`billing: 'api'`) is recorded as such and signs in to the Claude Console (`--console`), or
   * takes a pasted API key. Returns the message to post BEFORE the link, or the refusal.
   */
  async function addProfile(key: SessionKey, rawLabel: string, billing: ClaudeProfileBilling = 'subscription', explicitId: string | null = null): Promise<string> {
    const label = normaliseClaudeProfileLabel(rawLabel);
    const entries = await readAllNameEntries(await readOpenCode());
    const problem = checkClaudeProfileLabel({ label, selfName: null, accounts: entries });
    if (problem !== null) return describeLabelProblem(problem);
    const picked = pickNewProfileId(label, explicitId, entries);
    if (!picked.ok) return picked.refusal;
    const name = picked.id;
    // Left by one of the same id whose folder was deleted by hand.
    await takeOpenCodeAccountsOff(name);
    let configDir: string;
    try {
      configDir = createClaudeProfileLayout({ dataDir: getDataDir(), name });
    } catch (e) {
      console.error(`[account] profile layout for ${name} failed:`, e instanceof Error ? e.message : e);
      return t('account.createFailed', { name: label });
    }
    await getState().upsertClaudeProfileRecord(name, {
      createdAt: new Date().toISOString(),
      loggedIn: false,
      ...(label === name ? {} : { label }),
      ...(billing === 'api' ? { billing } : {}),
    });
    console.log(`[account] added the account ${name}${label === name ? '' : ` («${label}»)`}`);
    await replyToThread(key, t(billing === 'api' ? 'account.createdApi' : 'account.created', { name: label }));
    await startClaudeProfileLogin(key, { name, configDir, ...(billing === 'api' ? { billing } : {}) });
    return '';
  }

  /** Sign a known profile in (again); `default` is the plain `~/.claude` login. */
  async function loginProfile(key: SessionKey, name: string): Promise<string> {
    if (!checkIsKnownProfile(name)) return t('account.unknown', { name });
    if (name !== defaultClaudeProfileName) {
      // The directory may be gone (a hand-cleaned DATA_DIR): recreate the layout so the login has a home.
      createClaudeProfileLayout({ dataDir: getDataDir(), name });
    }
    // An API account signs in to the Claude Console again (or takes a pasted key), never the subscription.
    const billing = readBilling(name);
    await startClaudeProfileLogin(key, { name, configDir: resolveDir(name), ...(billing === 'api' ? { billing } : {}) });
    return '';
  }

  /**
   * @description Remove a profile — the SAFE way: `default` is `~/.claude` and is never removed; the instance
   * default is refused until General picks another (otherwise every following topic would silently change
   * account); topics that picked the profile explicitly return to the instance default and are moved at once,
   * and the confirmation says how many. The OpenCode accounts that run on it are taken off it: its id may go to a new account. The directory (its login with it) goes first, before the registry, so the profile scan never finds a record-less folder to adopt.
   */
  async function removeProfile(name: string): Promise<string> {
    if (name === defaultClaudeProfileName) return signOutDefault();
    if (!checkIsKnownProfile(name)) return t('account.unknown', { name });
    // Read before the record goes: it carries the display name.
    const label = formatLabel(name);
    if (getState().getClaudeProfileGlobalDefault() === name) return t('account.removeInstanceDefaultRefused', { name: label });
    await takeOpenCodeAccountsOff(name);
    // The directory goes FIRST, before the record: a folder with no record is what the profile scan adopts (`utils/claudeProfileSync.ts`), so a scan
    // landing between the two steps — or a crash between them — would bring the profile back.
    try {
      removeClaudeProfileLayout(getDataDir(), name);
    } catch (e) {
      console.error(`[account] removing the directory of ${name} failed (the scan adopts it again until it is deleted by hand):`, e instanceof Error ? e.message : e);
    }
    const dropped = await getState().removeClaudeProfileRecord(name);
    await applyClaudeProfileEverywhere();
    // The count is the topics moved back to the default — said only when there were any (final review 3, W2).
    const removed = t('account.removed', { name: label });
    return dropped.length === 0 ? removed : `${removed} ${t('account.removedTopicsMoved', { count: dropped.length })}`;
  }

  /**
   * @description «Remove» for `default`: sign `~/.claude` out (delete just its stored subscription login, see
   * `signOutDefaultClaudeLogin`) and hide it from the list and the rankings until it is signed in again. The
   * transcripts, settings, skills and memory stay. Running sessions on it stop working at their next request.
   */
  async function signOutDefault(): Promise<string> {
    let isSignedOut = false;
    try {
      isSignedOut = signOutDefaultClaudeLogin(getHomeClaudeDir?.());
    } catch (e) {
      console.error('[account] signing the default account out failed:', e instanceof Error ? e.message : e);
      return t('account.removeDefaultFailed', { name: formatLabel(defaultClaudeProfileName) });
    }
    await getState().upsertClaudeProfileRecord(defaultClaudeProfileName, { isRemoved: true, loggedIn: false });
    console.log(`[account] the default account was signed out (${isSignedOut ? 'login deleted' : 'no stored login found'})`);
    return t('account.removedDefault', { name: formatLabel(defaultClaudeProfileName), login: formatCommandName(defaultClaudeProfileName) });
  }

  /** The text of a removal confirmation and its Yes / Back keyboard. */
  function buildRemoveConfirmation(name: string): { text: string; keyboard: ReturnType<typeof Markup.inlineKeyboard> } {
    const record = getState().getClaudeProfileRecord(name);
    const count = getState().listClaudeProfileOverrideKeys(name).length;
    const label = formatLabel(name);
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.callback(t('account.confirmRemoveButton', { name: shortenClaudeProfileLabel(label) }), buildAccountRemoveConfirmCallback(name))],
      [Markup.button.callback(t('account.backButton'), accountBackCallback)],
    ]);
    const openCodeAccounts = listOpenCodeProfilesOnClaudeAccount(getDataDir(), name);
    const openCodeNote = openCodeAccounts.length === 0 ? [] : [t('account.removeOpenCodeAccountsOnIt', { names: openCodeAccounts.map((account) => `«${account.label}»`).join(', ') })];
    if (name === defaultClaudeProfileName) {
      const email = getState().getClaudeProfileInfo(name)?.email ?? t('account.row.loggedOut');
      const question = [t('account.confirmRemoveDefault', { name: label, email }), ...openCodeNote].join('\n\n');
      const isForAllTopics = getState().getClaudeProfileGlobalDefault() === name;
      return { text: isForAllTopics ? `${question}\n\n${t('account.removeDefaultChosenForAll')}` : question, keyboard };
    }
    const topics = count === 0 ? t('account.removeNoTopicsPicked') : t('account.removeTopicsPicked', { count });
    return { text: [t('account.confirmRemove', { name: label, email: record?.email ?? t('account.row.loggedOut'), topics }), ...openCodeNote].join('\n\n'), keyboard };
  }

  // ── the «Add» name capture and the ✏️ rename ──

  /** Whether the topic's next plain message is a new account's name, a provider id or an account's new name (the text handler asks before forwarding). */
  function checkIsAwaitingProfileName(key: SessionKey): boolean {
    return awaitingProfileName.has(keyToString(key));
  }

  /** Take the topic's next plain message for `capture`; whatever else waited for one, an earlier name too, is over. */
  function awaitName(key: SessionKey, capture: ProfileNameCapture): void {
    endOtherTextWaits(key);
    awaitingProfileName.set(keyToString(key), capture);
  }

  /** Disarm the capture (a slash command, `/esc`, a teardown). Returns what was armed — adding or renaming —, `null` for nothing. */
  function cancelProfileNameCapture(key: SessionKey): ProfileNameCaptureCancel | null {
    const capture = awaitingProfileName.get(keyToString(key));
    if (capture === undefined) return null;
    awaitingProfileName.delete(keyToString(key));
    return capture.kind === 'rename' || capture.kind === 'openCodeRename' ? 'rename' : 'add';
  }

  /** An account picked in the ✏️ choice: ask for its new display name; the next plain message is it. */
  async function askRename(key: SessionKey, name: string, pickerMessageId: number | null): Promise<void> {
    awaitName(key, { kind: 'rename', name, pickerMessageId });
    await replyToThread(key, `${t('account.askRename', { name: formatLabel(name), max: claudeProfileLabelMaxLength })}\n${t('login.esc_hint')}`);
  }

  /**
   * @description The captured answer of ✏️: the account's new display name, checked by the same rules as a new account's (its own name
   * and its own id are allowed; going back to its id drops the display name, `default` then shows «Main» again). A refused name keeps the
   * capture armed; an API key is deleted and the name asked again. Only the display name changes — the id, the folder, every topic's pick,
   * the `/limits` list and what agents recorded stay as they are. The screen the ✏️ sat on is re-rendered with the new name.
   */
  async function submitRename(key: SessionKey, capture: Extract<ProfileNameCapture, { kind: 'rename' }>, text: string, messageId?: number): Promise<void> {
    if (checkIsAnthropicSecretLike(text)) {
      if (messageId !== undefined) await deleteThreadMessage(key, messageId);
      await replyToThread(key, `${t('account.apiKeyAsLabel')}\n${t('login.esc_hint')}`);
      return;
    }
    const { name } = capture;
    if (!checkIsKnownProfile(name)) {
      awaitingProfileName.delete(keyToString(key));
      await replyToThread(key, t('account.unknown', { name }));
      return;
    }
    const label = normaliseClaudeProfileLabel(text);
    const problem = checkClaudeProfileLabel({ label, selfName: name, accounts: await readAllNameEntries(await readOpenCode()) });
    if (problem !== null) {
      await replyToThread(key, `${describeLabelProblem(problem)}\n${t('login.esc_hint')}`);
      return;
    }
    awaitingProfileName.delete(keyToString(key));
    const previous = formatLabel(name);
    await getState().setClaudeProfileLabel(name, label === name ? null : label);
    console.log(`[account] the account ${name} is now called ${label === name ? 'by its id' : `«${label}»`}`);
    await replyToThread(key, t('account.renamed', { old: previous, name: formatLabel(name) }));
    await rerenderPicker(key, capture.pickerMessageId, checkIsGeneral(key));
  }

  /** The captured provider id (➕ «✍️ Type a provider id»): the name step of a new account of it; a bad id keeps the capture armed. */
  async function submitProviderId(key: SessionKey, text: string): Promise<void> {
    const providerId = normalizeProviderId(text);
    if (!checkIsValidProviderId(providerId)) {
      await replyToThread(key, `${t('connect.invalid_provider', { provider: providerId })}\n${t('login.esc_hint')}`);
      return;
    }
    const { catalog } = await readOpenCode({ isServerStartAllowed: true });
    // Answered: the name of the same new account is asked next, which replaces nothing.
    awaitingProfileName.delete(keyToString(key));
    await askOpenCodeAccountName(key, providerId, getOpenCodeProviderName(catalog, providerId));
  }

  /**
   * ➕'s name step of a new OpenCode account of `provider` (D12): the prompt, with a one-tap «Name it «<provider id>»» while no account
   * has that name. The next plain message is the name. An account that runs Claude Code is refused here, not after its name, when that
   * is not installed.
   */
  async function askOpenCodeAccountName(key: SessionKey, provider: string, providerName: string): Promise<void> {
    if (provider === claudeAgentProviderId && !checkIsClaudeInstalled()) {
      awaitingProfileName.delete(keyToString(key));
      await replyToThread(key, t('connect.claudeAccount_notInstalled'));
      return;
    }
    awaitName(key, { kind: 'openCodeName', provider, providerName });
    const read = await readOpenCode({ isServerStartAllowed: true });
    const nameIt = buildAccountOpenCodeNameItCallback(provider);
    const isProviderIdFree = nameIt !== null && checkClaudeProfileLabel({ label: provider, selfName: null, accounts: await readAllNameEntries(read) }) === null;
    const prompt = `${t('accounts.askOpenCodeName', { provider: providerName, max: claudeProfileLabelMaxLength })}\n${t('login.esc_hint')}`;
    await replyToThread(key, prompt, isProviderIdFree
      ? Markup.inlineKeyboard([[Markup.button.callback(t('accounts.nameItButton', { name: provider }), nameIt)]])
      : undefined);
  }

  /**
   * The name of a new OpenCode account (D12): checked against every account's name; then the provider's login in OpenCode's own store
   * when it has none yet (its name kept in `state.json` unless it is the provider id; never for Claude Agent), else a named login — and its sign-in starts
   * (the method menu, `modelProviders.ts`); a named login whose first sign-in is cancelled or never starts is removed again
   * (`noteNewOpenCodeLogin`). A refused name keeps the prompt armed.
   */
  async function submitOpenCodeName(key: SessionKey, capture: Extract<ProfileNameCapture, { kind: 'openCodeName' }>, text: string): Promise<boolean> {
    const label = normaliseClaudeProfileLabel(text);
    // A login an earlier «➕ Add» left without a sign-in gives its name back first (a retry with the same name).
    await releaseAbandonedOpenCodeLogins();
    const read = await readOpenCode({ isServerStartAllowed: true });
    const { accounts } = read;
    const problem = checkClaudeProfileLabel({ label, selfName: null, accounts: await readAllNameEntries(read) });
    if (problem !== null) {
      await replyToThread(key, `${describeLabelProblem(problem)}\n${t('login.esc_hint')}`);
      return false;
    }
    awaitingProfileName.delete(keyToString(key));
    const { provider } = capture;
    // One that runs Claude Code always has a login of its own: the Claude account it is on is kept beside it.
    const isNamedOnly = provider === claudeAgentProviderId;
    if (!isNamedOnly && !accounts.some((account) => account.id === openCodeStoreAccountId && account.provider === provider)) {
      await getState().setOpenCodeDefaultLabel(provider, label);
      await startOpenCodeConnect(key, provider);
      return true;
    }
    let profile: OpenCodeProfile;
    try {
      profile = createOpenCodeProfile(getDataDir(), deriveOpenCodeProfileId(getDataDir(), label, checkIsOpenCodeAccountBeingRemoved), label, provider);
    } catch (error) {
      console.warn('[accounts] Could not create OpenCode account:', error instanceof Error ? error.message : error);
      await replyToThread(key, t('account.createFailed', { name: label }));
      return true;
    }
    console.log(`[accounts] added the OpenCode login ${profile.id} of ${provider}`);
    const markSignInStarted = noteNewOpenCodeLogin(profile);
    try {
      await showOpenCodeSignInMethods(key, profile);
    } finally {
      markSignInStarted();
      // A sign-in that already ended inside the menu step (its one method failed or was refused, or no menu could be shown) frees the
      // login now: the release it triggered then still counted it as starting (final review 3, nit 1).
      await releaseAbandonedOpenCodeLogins();
    }
    return true;
  }

  /**
   * ✏️ of an OpenCode account: its new name, by the same rules as every account's. A named login's `label` file is rewritten, a store
   * login's name kept in `state.json` (its provider id drops it); topics, the `/limits_autoswitch` list and agents keep the account.
   */
  async function submitOpenCodeRename(key: SessionKey, capture: Extract<ProfileNameCapture, { kind: 'openCodeRename' }>, text: string): Promise<void> {
    const read = await readOpenCode();
    const account = read.accounts.find(({ id, provider }) => id === capture.account.id && provider === capture.account.provider);
    if (account === undefined) {
      awaitingProfileName.delete(keyToString(key));
      await replyToThread(key, t('account.unknown', { name: capture.account.id }));
      return;
    }
    const label = normaliseClaudeProfileLabel(text);
    const problem = checkClaudeProfileLabel({ label, selfName: getOpenCodeAccountKey(account), accounts: await readAllNameEntries(read) });
    if (problem !== null) {
      await replyToThread(key, `${describeLabelProblem(problem)}\n${t('login.esc_hint')}`);
      return;
    }
    awaitingProfileName.delete(keyToString(key));
    const profile = getNamedLogin(account);
    if (account.id !== openCodeStoreAccountId && profile === undefined) {
      await replyToThread(key, t('connect.accountGone', { name: account.label }));
      return;
    }
    if (profile !== undefined) renameOpenCodeProfile(profile, label);
    else await getState().setOpenCodeDefaultLabel(account.provider, label);
    console.log(`[accounts] the OpenCode account ${account.id}/${account.provider} was renamed`);
    await replyToThread(key, t('account.renamed', { old: account.label, name: label }));
    await rerenderPicker(key, capture.pickerMessageId, checkIsGeneral(key));
  }

  /**
   * The captured answer of «➕» / ✏️: a Claude profile name (a subscription or an API account), an OpenCode provider id or account name,
   * or an account's new name, by what was asked. An API key pasted where the name was asked is a secret: deleted at once (`messageId`),
   * never echoed, and the name is asked again — the key belongs to the sign-in that follows.
   */
  async function submitProfileName(key: SessionKey, text: string, messageId?: number): Promise<void> {
    const asked = awaitingProfileName.get(keyToString(key));
    if (asked === undefined) return;
    // A provider's key pasted a step early is a secret, whatever its length: deleted, never shown or kept as a name or a provider id.
    // An Anthropic key keeps its own words below (the Claude steps name the sign-in it belongs to), except where a provider id was asked.
    if (checkIsProviderKeyShaped(text) && (asked.kind === 'providerId' || !checkIsAnthropicSecretLike(text))) {
      if (messageId !== undefined) await deleteThreadMessage(key, messageId);
      await replyToThread(key, `${t('accounts.keyAsName')}\n${t('login.esc_hint')}`);
      return;
    }
    if (asked.kind === 'providerId') {
      await submitProviderId(key, text);
      return;
    }
    if (asked.kind === 'rename') {
      await submitRename(key, asked, text, messageId);
      return;
    }
    if (checkIsAnthropicSecretLike(text)) {
      if (messageId !== undefined) await deleteThreadMessage(key, messageId);
      // A new name was asked at ✏️ (the rename wording); an account's first name at ➕ (the sign-in follows it).
      const refusal = asked.kind === 'openCodeRename' ? t('account.apiKeyAsLabel') : t('account.apiKeyAsName', { max: claudeProfileLabelMaxLength });
      await replyToThread(key, `${refusal}\n${t('login.esc_hint')}`);
      return;
    }
    if (asked.kind === 'openCodeRename') {
      await submitOpenCodeRename(key, asked, text);
      return;
    }
    if (asked.kind === 'openCodeName') {
      await submitOpenCodeName(key, asked, text);
      return;
    }
    // The name is checked first (in `addProfile`): a refused one keeps the prompt armed for the next try.
    const label = normaliseClaudeProfileLabel(text);
    const problem = checkClaudeProfileLabel({ label, selfName: null, accounts: await readAllNameEntries(await readOpenCode()) });
    if (problem !== null) {
      await replyToThread(key, `${describeLabelProblem(problem)}\n${t('login.esc_hint')}`);
      return;
    }
    awaitingProfileName.delete(keyToString(key));
    const message = await addProfile(key, label, asked.kind === 'claudeApiName' ? 'api' : 'subscription');
    if (message) await replyToThread(key, message);
  }

  /** Remove an OpenCode account, resolving how it ended: a named login by {@link removeOpenCodeLogin}, a store login by `/disconnect` (its own line). */
  async function removeOpenCodeAccount(key: SessionKey, account: OpenCodeAccount): Promise<string | null> {
    if (account.id === openCodeStoreAccountId) {
      await disconnectOpenCodeProvider(key, account.provider);
      // Gone from the store (not one an environment variable keeps enabled): its name goes too, so it comes back under its provider id.
      await releaseUnusedStoreNames(await readOpenCode());
      return null;
    }
    const profile = getNamedLogin(account);
    if (profile === undefined) return t('connect.accountGone', { name: account.label });
    const removal = await removeOpenCodeLogin(profile);
    if (removal.kind === 'failed') return removal.text;
    const { movedTo, stayed } = removal;
    console.log(`[accounts] removed the OpenCode login ${profile.id}: ${movedTo.reduce((sum, { count }) => sum + count, 0)} topic(s) moved, ${stayed} kept`);
    return [
      t('accounts.openCodeRemoved', { name: account.label }),
      ...movedTo.map(({ name, count }) => t('accounts.openCodeRemovedMoved', { count, store: name })),
      ...(stayed > 0 ? [t('accounts.openCodeRemovedStayed', { count: stayed, provider: account.providerName })] : []),
    ].join('\n');
  }

  /** Sign an OpenCode account in again: a named login by its provider's method menu, a store login by `/connect`. */
  async function signInOpenCodeAccount(key: SessionKey, account: OpenCodeAccount): Promise<void> {
    if (account.id === openCodeStoreAccountId) {
      await startOpenCodeConnect(key, account.provider);
      return;
    }
    const profile = getNamedLogin(account);
    if (profile === undefined) await replyToThread(key, t('connect.accountGone', { name: account.label }));
    else await showOpenCodeSignInMethods(key, profile);
  }

  // ── an OpenCode account as a pick: its model page ──

  /** The model page of an OpenCode account in the screen's message (the shared page builder), and the snapshot its buttons index. */
  async function showProviderModelPage(key: SessionKey, messageId: number, target: { providerId: string; account?: string }, models: string[], page: number): Promise<void> {
    const shown = buildOpenCodeProviderPage({
      ...target,
      models,
      page,
      rung: getTopicRun(key).rung,
      limits: readOpenCodeLimits(),
      timezone: getInstanceTimezone(),
      nowMs: Date.now(),
      callbacks: {
        buildPage: buildAccountOpenCodePageCallback,
        buildPick: buildAccountOpenCodeModelCallback,
        noop: modelPickerNoopCallback,
        back: { label: t('fallback.backButton'), data: accountBackCallback },
      },
    });
    rememberBoundedSnapshot(pageSnapshots, buildMessageSnapshotKey(key, messageId), { ...target, models }, screenSnapshotLimit);
    await editThreadMessage(key, messageId, shown.text, shown.keyboard);
  }

  /** What the shared provider-pick handlers need from this screen: the switch path, the toast and the way back to the screen. */
  function buildPickDeps(ctx: Context, key: SessionKey, messageId: number, isGeneral: boolean) {
    return { ctx, key, switchTopicByOperator, answerWholeText: answerWithWholeText, rerender: () => rerenderPicker(key, messageId, isGeneral) };
  }

  /** `/accounts use <provider>/<model>`: the model a topic runs, through the same path as a tap; General's is chosen in `/limits`. */
  async function applyTypedOpenCodePick(key: SessionKey, isGeneral: boolean, label: string): Promise<void> {
    const parsed = parseOpenCodeModelLabel(label);
    if (parsed === null) { await replyToThread(key, t('account.usage')); return; }
    if (isGeneral) { await replyToThread(key, t('model.general.openCodeInLimits')); return; }
    if (getState().getBinding(key) === null) { await replyToThread(key, t('thread.bind_required')); return; }
    const outcome = await switchTopicByOperator(key, { backend: 'opencode', providerId: parsed.providerId, modelId: parsed.modelId });
    if (outcome.kind !== 'asked') await replyToThread(key, outcome.text);
  }

  /** `/accounts use <OpenCode account>`: the topic that runs OpenCode moves onto it (its model kept where the account offers it). */
  async function applyTypedOpenCodeAccount(key: SessionKey, isGeneral: boolean, account: OpenCodeAccount): Promise<string> {
    if (isGeneral) return t('model.general.openCodeInLimits');
    if (getState().getBinding(key) === null) return t('thread.bind_required');
    const profile = getNamedLogin(account);
    if (account.id !== openCodeStoreAccountId && profile === undefined) return t('connect.accountGone', { name: account.label });
    return pickOpenCodeProfile(key, profile);
  }

  /**
   * @description A tap on an OpenCode account's row (D17, D19, D20). General: the account's own screen. A named login without its sign-in:
   * the sign-in. A topic that runs OpenCode on the same provider elsewhere: the conversation moves onto it, model kept (busy: when the
   * turn ends). Otherwise — another provider, a topic on Claude, or the ✓ row — the account's model page; a pick there moves the topic
   * (from Claude after the hand-over question).
   */
  async function handleOpenCodeTap(ctx: Context, key: SessionKey, isGeneral: boolean, messageId: number, entry: OpenCodeScreenAccount, ref: OpenCodeButtonRef): Promise<void> {
    const { account } = entry;
    if (isGeneral) {
      await answerCallbackQuerySafely(ctx);
      await editView(key, messageId, buildOpenCodeAccountView(entry, ref));
      return;
    }
    if (!account.isSignedIn) {
      await answerCallbackQuerySafely(ctx);
      await signInOpenCodeAccount(key, account);
      return;
    }
    if (getState().getBinding(key) === null) { await answerWithWholeText(ctx, key, t('thread.bind_required')); return; }
    const accountId = account.id === openCodeStoreAccountId ? undefined : account.id;
    const run = getTopicRun(key);
    if (!entry.isActive && run.family === 'opencode' && run.rung?.backend === 'opencode' && run.rung.providerId === account.provider) {
      await answerWithWholeText(ctx, key, await applyTypedOpenCodeAccount(key, false, account));
      await rerenderPicker(key, messageId, isGeneral);
      return;
    }
    const models = listOpenCodeModelsOfProvider(await listOpenCodeModelsOfAccount(accountId), account.provider);
    const target = { providerId: account.provider, ...(accountId === undefined ? {} : { account: accountId }) };
    await handleProviderTap({
      ...buildPickDeps(ctx, key, messageId, isGeneral),
      ...target,
      models,
      rung: run.rung,
      showPage: () => showProviderModelPage(key, messageId, target, models, 0),
      answerStale: async () => {
        await answerCallbackQuerySafely(ctx, t('accounts.stale'));
        await rerenderPicker(key, messageId, isGeneral);
      },
    });
  }

  async function editView(key: SessionKey, messageId: number, view: ScreenView): Promise<void> {
    await editThreadMessage(key, messageId, view.text, toKeyboard(view));
  }

  // ── the command ──

  function registerClaudeAccountCommands(): void {
    // `/accounts` (hidden alias `/account`) — bare: the screen. `add <name>` creates an account under that display name and signs it in
    // (`add <name> api`: an account billed to a Claude Console organization's API balance; `id:<id>` picks its fixed id by hand); `use <name>`
    // switches this topic (General: the account for all topics); `login <name>` signs an account in again; `remove <name>` deletes one —
    // `<name>` is a display name or an id, case ignored. Not gated on a session: the pick is read at the next spawn, so it must be settable first.
    command(['account', 'accounts'], async (ctx, key, parsed: InboundCommand) => {
      // A key typed on the command line (`/accounts add console api sk-ant-…`) is a secret like a pasted one: the message
      // is deleted, the key never echoed nor taken — it belongs to the sign-in that follows.
      if (checkIsAnthropicSecretLike(parsed.argsText)) {
        await deleteThreadMessage(key, ctx.message.message_id);
        await replyToThread(key, t('account.apiKeyInCommand'));
        return;
      }
      // Another provider's key (`/accounts add AIza…`, `/accounts use sk-…`) is a secret too: never a name, never echoed in a refusal.
      if (parsed.args.some(checkIsProviderKeyShaped)) {
        await deleteThreadMessage(key, ctx.message.message_id);
        await replyToThread(key, t('accounts.keyInCommand'));
        return;
      }
      const isGeneral = checkIsGeneral(key);
      const [verb = '', ...rest] = parsed.args;
      // A display name or an id, as typed (the lookup ignores case and spacing).
      const typed = rest.join(' ').trim();
      switch (verb.toLowerCase()) {
        case '': {
          await postPicker(key, isGeneral);
          return;
        }
        case 'add': {
          const request = parseAccountAddWords(rest);
          if (request.label === '' && request.explicitId === null) {
            awaitName(key, { kind: request.isApi ? 'claudeApiName' : 'claudeName' });
            await replyToThread(key, `${t(request.isApi ? 'account.askNameApi' : 'account.askName', { max: claudeProfileLabelMaxLength })}\n${t('login.esc_hint')}`);
            return;
          }
          // `add id:<id>` alone: the id is the name too.
          const message = await addProfile(key, request.label || (request.explicitId ?? ''), request.isApi ? 'api' : 'subscription', request.explicitId);
          if (message) await replyToThread(key, message);
          return;
        }
        case 'use': {
          if (!typed) { await replyToThread(key, t('account.usage')); return; }
          // An account first (Claude, then OpenCode): a display name may hold a `/` too.
          const profile = findTypedProfile(typed);
          if (profile !== null) {
            const confirmation = await applyPick(key, isGeneral, profile, true);
            if (confirmation !== null) await replyToThread(key, confirmation);
            return;
          }
          const openCodeAccount = await findTypedOpenCodeAccount(typed);
          if (openCodeAccount !== null) { await replyToThread(key, await applyTypedOpenCodeAccount(key, isGeneral, openCodeAccount)); return; }
          if (typed.includes('/')) { await applyTypedOpenCodePick(key, isGeneral, typed); return; }
          await replyToThread(key, formatUnknownTypedAccount(typed));
          return;
        }
        case 'login': {
          const profile = typed === '' ? defaultClaudeProfileName : findTypedProfile(typed);
          if (profile === null) {
            const openCodeAccount = await findTypedOpenCodeAccount(typed);
            if (openCodeAccount === null) await replyToThread(key, formatUnknownTypedAccount(typed));
            else await signInOpenCodeAccount(key, openCodeAccount);
            return;
          }
          const message = await loginProfile(key, profile);
          if (message) await replyToThread(key, message);
          return;
        }
        case 'remove':
        case 'rm': {
          if (!typed) { await replyToThread(key, t('account.usage')); return; }
          const profile = findTypedProfile(typed);
          if (profile !== null) { await replyToThread(key, await removeProfile(profile)); return; }
          const openCodeAccount = await findTypedOpenCodeAccount(typed);
          if (openCodeAccount === null) { await replyToThread(key, formatUnknownTypedAccount(typed)); return; }
          if (openCodeAccount.id !== openCodeStoreAccountId) await replyToThread(key, t('accounts.openCodeRemoving', { name: openCodeAccount.label }));
          const result = await removeOpenCodeAccount(key, openCodeAccount);
          if (result !== null) await replyToThread(key, result);
          return;
        }
        case 'autoswitch': {
          const value = typed.toLowerCase();
          if (value !== 'on' && value !== 'off') { await replyToThread(key, t('account.usage')); return; }
          await replyToThread(key, await applyAutoSwitch(key, isGeneral, value === 'on'));
          return;
        }
        default:
          await replyToThread(key, t('account.usage'));
      }
    });
  }

  /** The shared tap prologue: authorise, resolve the topic, run under its locale. */
  async function handleTap(ctx: Context, run: (key: SessionKey, isGeneral: boolean, messageId: number | null) => Promise<void>): Promise<void> {
    const key = await authoriseContext(ctx);
    if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    await withThreadLocale(key, () => run(key, checkIsGeneral(key), getCallbackMessageId(ctx)));
  }

  /** «This screen is out of date»: the toast, and the screen drawn anew in the same message. */
  async function answerStale(ctx: Context, key: SessionKey, isGeneral: boolean, messageId: number | null): Promise<void> {
    await answerCallbackQuerySafely(ctx, t('accounts.stale'));
    await rerenderPicker(key, messageId, isGeneral);
  }

  /** A tap on a button naming an OpenCode account by its index: resolved anew against the message's list, else «out of date». */
  function handleOpenCodeAccountTap(run: (ctx: Context, key: SessionKey, isGeneral: boolean, messageId: number, resolved: { entry: OpenCodeScreenAccount; storeLabel: string | null; ref: OpenCodeButtonRef }) => Promise<void>) {
    return (ctx: Context & { match: RegExpExecArray }) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const ref = { revision: Number(ctx.match[1]), index: Number(ctx.match[2]) };
      const resolved = await resolveOpenCodeAccount(key, isGeneral, messageId, ref);
      if (messageId === null || resolved === null) { await answerStale(ctx, key, isGeneral, messageId); return; }
      await run(ctx, key, isGeneral, messageId, { ...resolved, ref });
    });
  }

  /** The providers of a message's ➕ menu (read anew when it is drawn). */
  function getAddMenuProviders(key: SessionKey, messageId: number | null) {
    return messageId === null ? undefined : screenSnapshots.get(buildMessageSnapshotKey(key, messageId))?.providers;
  }

  function registerClaudeAccountCallbacks(): void {
    // A button of the screen before the redo: its message is drawn anew (exact old words are matched before the account-id patterns).
    bot.action(accountRetiredCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => answerStale(ctx, key, isGeneral, messageId)));

    bot.action(accountUseCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const name = parseAccountCallbackName(ctx.match[0], accountUseCallbackRe, { allowDefault: true });
      if (name === null) { await answerCallbackQuerySafely(ctx); return; }
      const confirmation = await applyPick(key, isGeneral, name);
      if (confirmation === null) await answerCallbackQuerySafely(ctx);
      else await answerWithWholeText(ctx, key, confirmation);
      await rerenderPicker(key, messageId, isGeneral);
    }));

    bot.action(accountFollowDefaultCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      if (isGeneral) { await answerCallbackQuerySafely(ctx); return; }
      await answerWithWholeText(ctx, key, await applyFollowDefault(key));
      await rerenderPicker(key, messageId, isGeneral);
    }));

    bot.action(accountFollowOpenCodeCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      if (isGeneral) { await answerCallbackQuerySafely(ctx); return; }
      await answerCallbackQuerySafely(ctx, t('cb.topic_setting_same'));
      await followGeneralOpenCode(key);
      await rerenderPicker(key, messageId, isGeneral);
    }));

    bot.action(accountOpenCodeTapCallbackRe, handleOpenCodeAccountTap((ctx, key, isGeneral, messageId, { entry, ref }) =>
      handleOpenCodeTap(ctx, key, isGeneral, messageId, entry, ref)));

    // ⚙️ → «Which account?» → an account's own screen; ⬅️ on that screen returns here.
    bot.action(accountManageCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      await answerCallbackQuerySafely(ctx);
      if (messageId !== null) await showManageList(key, isGeneral, messageId);
    }));

    bot.action(accountManageClaudeCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const name = parseAccountCallbackName(ctx.match[0], accountManageClaudeCallbackRe, { allowDefault: true });
      const account = name === null ? undefined : (await buildClaudeScreenAccounts(key, isGeneral, false)).find(({ row }) => row.name === name);
      if (messageId === null || account === undefined) { await answerStale(ctx, key, isGeneral, messageId); return; }
      await answerCallbackQuerySafely(ctx);
      await editView(key, messageId, buildClaudeAccountView(account));
    }));

    bot.action(accountOpenCodeManageCallbackRe, handleOpenCodeAccountTap(async (ctx, key, _isGeneral, messageId, { entry, ref }) => {
      await answerCallbackQuerySafely(ctx);
      await editView(key, messageId, buildOpenCodeAccountView(entry, ref));
    }));

    bot.action(accountOpenCodeSignInCallbackRe, handleOpenCodeAccountTap(async (ctx, key, isGeneral, messageId, { entry }) => {
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral);
      await signInOpenCodeAccount(key, entry.account);
    }));

    bot.action(accountOpenCodeRenameCallbackRe, handleOpenCodeAccountTap(async (ctx, key, isGeneral, messageId, { entry }) => {
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral);
      const { account } = entry;
      awaitName(key, { kind: 'openCodeRename', account: { id: account.id, provider: account.provider }, pickerMessageId: messageId });
      await replyToThread(key, `${t('account.askRename', { name: account.label, max: claudeProfileLabelMaxLength })}\n${t('login.esc_hint')}`);
    }));

    bot.action(accountOpenCodeRemoveCallbackRe, handleOpenCodeAccountTap(async (ctx, key, _isGeneral, messageId, { entry, storeLabel, ref }) => {
      await answerCallbackQuerySafely(ctx);
      const profile = getNamedLogin(entry.account);
      await editView(key, messageId, buildOpenCodeRemoveView({
        account: entry, ref, storeLabel, isForAllTopics: checkIsOpenCodeAccountForAllTopics(entry.account), hasOwnStore: profile !== undefined && checkHasOpenCodeOwnStore(profile),
      }));
    }));

    bot.action(accountOpenCodeRemoveConfirmCallbackRe, handleOpenCodeAccountTap(async (ctx, key, isGeneral, messageId, { entry: { account } }) => {
      // It takes as long as the account has conversations to bring over, longer than a tap waits: how it ended is a message.
      await answerCallbackQuerySafely(ctx);
      if (account.id !== openCodeStoreAccountId) await editView(key, messageId, { text: t('accounts.openCodeRemoving', { name: account.label }), rows: [] });
      try {
        const result = await removeOpenCodeAccount(key, account);
        if (result !== null) await replyToThread(key, result);
      } finally {
        await rerenderPicker(key, messageId, isGeneral);
      }
    }));

    // ➕ → the service menu in the screen's message; its providers are read anew and kept for its buttons.
    bot.action(accountAddMenuCallback, (ctx) => handleTap(ctx, async (key, _isGeneral, messageId) => {
      await answerCallbackQuerySafely(ctx);
      if (messageId === null) return;
      const providers = listAddMenuProviders((await readOpenCode()).catalog);
      const snapshotKey = buildMessageSnapshotKey(key, messageId);
      rememberBoundedSnapshot(screenSnapshots, snapshotKey, { ...screenSnapshots.get(snapshotKey), providers }, screenSnapshotLimit);
      await editView(key, messageId, buildAddMenuView(providers));
    }));

    bot.action(accountAddProviderPageCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const providers = getAddMenuProviders(key, messageId);
      if (messageId === null || providers === undefined) { await answerStale(ctx, key, isGeneral, messageId); return; }
      await answerCallbackQuerySafely(ctx);
      await editView(key, messageId, buildAddProvidersPageView(providers, Number(ctx.match[1])));
    }));

    // A provider of ➕: the name step of its new account (a new message); the screen returns to the main page.
    bot.action(accountAddProviderPickCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const provider = getAddMenuProviders(key, messageId)?.[Number(ctx.match[1])];
      if (provider === undefined) { await answerStale(ctx, key, isGeneral, messageId); return; }
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral);
      await askOpenCodeAccountName(key, provider.id, provider.name);
    }));

    // «Name it «<provider id>»» under the name prompt: the provider id is the name — only while the topic still waits for the name of
    // THAT provider's account (an older prompt's button never names the account of a newer ➕).
    bot.action(accountOpenCodeNameItCallbackRe, (ctx) => handleTap(ctx, async (key) => {
      const capture = awaitingProfileName.get(keyToString(key));
      if (capture?.kind !== 'openCodeName' || capture.provider !== ctx.match[1]) { await answerCallbackQuerySafely(ctx, t('accounts.stale')); return; }
      await answerCallbackQuerySafely(ctx);
      await submitOpenCodeName(key, capture, capture.provider);
    }));

    bot.action(accountAddCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      awaitName(key, { kind: 'claudeName' });
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral);
      await replyToThread(key, `${t('account.askName', { max: claudeProfileLabelMaxLength })}\n${t('login.esc_hint')}`);
    }));

    bot.action(accountAddApiCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      awaitName(key, { kind: 'claudeApiName' });
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral);
      await replyToThread(key, `${t('account.askNameApi', { max: claudeProfileLabelMaxLength })}\n${t('login.esc_hint')}`);
    }));

    bot.action(accountTypeProviderCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      awaitName(key, { kind: 'providerId' });
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral);
      await replyToThread(key, `${t('accounts.askProvider')}\n${t('login.esc_hint')}`);
    }));

    bot.action(accountOpenCodePageCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const page = messageId === null ? undefined : pageSnapshots.get(buildMessageSnapshotKey(key, messageId));
      if (messageId === null || page === undefined) { await answerStale(ctx, key, isGeneral, messageId); return; }
      await answerCallbackQuerySafely(ctx);
      const { models, ...target } = page;
      await showProviderModelPage(key, messageId, target, models, Number(ctx.match[1]));
    }));

    // A model on the open page: the switch. A refusal stays on the page; anything else returns to the screen, its ✓ moved.
    bot.action(accountOpenCodeModelCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const page = messageId === null ? undefined : pageSnapshots.get(buildMessageSnapshotKey(key, messageId));
      const modelId = page?.models[Number(ctx.match[1])];
      if (messageId === null || page === undefined || modelId === undefined) { await answerStale(ctx, key, isGeneral, messageId); return; }
      await handleModelPick(buildPickDeps(ctx, key, messageId, isGeneral), {
        backend: 'opencode',
        providerId: page.providerId,
        modelId,
        ...(page.account === undefined ? {} : { account: page.account }),
      });
    }));

    bot.action(accountBackCallback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral);
    }));

    bot.action(accountLoginCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const name = parseAccountCallbackName(ctx.match[0], accountLoginCallbackRe, { allowDefault: true });
      if (name === null) { await answerCallbackQuerySafely(ctx); return; }
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral); // an account's own screen returns to the main screen
      const message = await loginProfile(key, name);
      if (message) await replyToThread(key, message);
    }));

    // The sign-in tap of a message that is not the picker (the private sign-out message, a signed-out `/limits` row): the same
    // flow, the message stays as it is.
    bot.action(accountSignInCallbackRe, (ctx) => handleTap(ctx, async (key) => {
      const name = parseAccountCallbackName(ctx.match[0], accountSignInCallbackRe, { allowDefault: true });
      await answerCallbackQuerySafely(ctx);
      if (name === null) return;
      const message = await loginProfile(key, name);
      if (message) await replyToThread(key, message);
    }));

    // ✏️ of a Claude account's screen → the screen turns back into the main one and the account's new display name is asked; once it is
    // set the screen is re-rendered with it.
    bot.action(accountRenameCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const name = parseAccountCallbackName(ctx.match[0], accountRenameCallbackRe, { allowDefault: true });
      if (name === null || !checkIsKnownProfile(name)) { await answerCallbackQuerySafely(ctx, t('account.unknown', { name: name ?? '?' })); return; }
      await answerCallbackQuerySafely(ctx);
      await rerenderPicker(key, messageId, isGeneral);
      await askRename(key, name, messageId);
    }));

    bot.action(accountRemoveCallbackRe, (ctx) => handleTap(ctx, async (key, _isGeneral, messageId) => {
      const name = parseAccountCallbackName(ctx.match[0], accountRemoveCallbackRe, { allowDefault: true });
      if (name === null || !checkIsKnownProfile(name)) { await answerCallbackQuerySafely(ctx, t('account.unknown', { name: name ?? '?' })); return; }
      await answerCallbackQuerySafely(ctx);
      const confirmation = buildRemoveConfirmation(name);
      if (messageId !== null) await editThreadMessage(key, messageId, confirmation.text, confirmation.keyboard);
    }));

    bot.action(accountRemoveConfirmCallbackRe, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
      const name = parseAccountCallbackName(ctx.match[0], accountRemoveConfirmCallbackRe, { allowDefault: true });
      if (name === null) { await answerCallbackQuerySafely(ctx); return; }
      const result = await removeProfile(name);
      await answerWithWholeText(ctx, key, result);
      await rerenderPicker(key, messageId, isGeneral);
    }));

    for (const [callback, enabled] of [[accountAutoSwitchOnCallback, true], [accountAutoSwitchOffCallback, false]] as const) {
      bot.action(callback, (ctx) => handleTap(ctx, async (key, isGeneral, messageId) => {
        await answerWithWholeText(ctx, key, await applyAutoSwitch(key, isGeneral, enabled));
        await rerenderPicker(key, messageId, isGeneral);
      }));
    }
  }

  return {
    registerClaudeAccountCommands,
    registerClaudeAccountCallbacks,
    checkIsAwaitingProfileName,
    cancelProfileNameCapture,
    submitProfileName,
    pickClaudeAccount: applyPick,
    askOpenCodeAccountName,
    onClaudeProfileAuthStatus,
    onClaudeProfileApiKey,
  };
}
