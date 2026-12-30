/**
 * @description OpenCode ACCOUNTS — one sign-in of one provider each — the way `/accounts`, `/limits` and the agents see
 * them. Two kinds behind one face:
 *  - a login in OpenCode's OWN sign-in store (`<XDG_DATA_HOME>/opencode/auth.json`, what `/connect` and `opencode auth
 *    login` by hand write; at most one per provider; served by the shared OpenCode server), plus a provider OpenCode
 *    enables without a stored sign-in (an environment variable, `opencode.json`, OpenCode Zen's free models). Its id is
 *    {@link openCodeStoreAccountId}; it is named by its provider id until renamed — the rename is the bot's
 *    (`state.json` `openCodeDefaultLabels`), OpenCode's files are never rewritten;
 *  - a NAMED login (a "profile") in a folder of its own — any provider (its `provider` file; a folder without one is an OpenAI
 *    login from before), its name in the `label` file, served by its own OpenCode server. On OpenCode 1 the folder is
 *    `DATA_DIR/opencode-profiles/<id>/`, its sign-in in `opencode/auth.json`, and its server shares the transcript database. On
 *    OpenCode 2 it is the data folder of a store of its own (`DATA_DIR/opencode2/stores/<id>/data`, `openCodeV2/storePaths.ts`),
 *    its sign-ins and conversations in that store's database; `opencode-profiles/` is not read there. The store login of
 *    OpenCode 2 is in the `default` store. Sign-ins are read through `openCodeStoreCredentials.ts`.
 * Names follow the Claude account name rules and are unique across Claude and OpenCode accounts
 * ({@link getOpenCodeAccountNameEntries}).
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonFileAtomically, writeTextFileAtomically } from '../configDirFile';
import { getCaughtErrnoCode } from './errnoCode';
import { dataDirFs } from '../dataDirFs';
import { t } from '../i18n';
import { getOpenCodeV2ActivationOf } from '../openCodeV2/selectOpenCodeVersion';
import { getOpenCodeV2StoreDataHome, getOpenCodeV2StoresRoot } from '../openCodeV2/storePaths';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { getXdgCacheHome } from './xdgCacheHome';
import { getLinkedClaudeAccountState, readLinkedClaudeAccount } from './claudeAgentAccounts';
import { deriveClaudeProfileId, type ClaudeProfileNameEntry } from './claudeProfileLabels';
import { checkIsValidClaudeProfileName } from './claudeProfiles';
import type { ClaudeProfilesReport, ClaudeUsageSnapshot } from './claudeUsage';
import { getOpenCodeAuthFilePath, getOpenCodeDataHome, getOpenCodeStoreDataHome } from './openCodeAuthLogin';
import { readOpenCodeLogins, type OpenCodeLoginsRead } from './openCodeStoreCredentials';
import { readOpenCodeWorkerCredential } from './openCodeWorkerCredential';
import { parseOpenCodeModelLabel, type OpenCodeLoginLimit } from './fallbackChain';
import { checkIsValidProviderId, compareOpenCodeProviders, getOpenCodeProviderName, type OpenCodeProviderCatalog } from './openCodeProviderCatalog';
import {
  chatGptProviderId,
  createOpenCodeUsagePoller,
  getOpenCodeLoginKey,
  addOpenCodeRefusal,
  checkIsRefusalSeen,
  getOpenCodeRefusedUntil,
  getUsedUpWindowReset,
  getWorkerTokenHash,
  readChatGptTokenProfile,
  type OpenCodeAuthKind,
  type OpenCodeProviderCredential,
  type OpenCodeProviderUsageRecord,
  type OpenCodeUsageReader,
} from './openCodeUsage';

export interface OpenCodeProfile {
  id: string;
  provider: string;
  label: string;
  dataHome: string;
}

/** The id of an account in OpenCode's own sign-in store (one per provider: `(id, provider)` names an account). */
export const openCodeStoreAccountId = 'default';

/**
 * How an account is signed in: `store` — a credential in OpenCode's own store; `env` — a key in an environment variable;
 * `config` — `opencode.json`; `none` — nothing needed (OpenCode Zen's free models, a plugin's own loader); `named` — a
 * named login's own folder.
 */
export type OpenCodeAccountSource = 'store' | 'env' | 'config' | 'none' | 'named';

export interface OpenCodeAccount {
  /** {@link openCodeStoreAccountId} for OpenCode's own store and the providers it enables, else the named login's folder. */
  id: string;
  provider: string;
  /** The provider's display name (the catalog's; its id when the catalog is not known). */
  providerName: string;
  label: string;
  source: OpenCodeAccountSource;
  /** Whether the account can work as it is: a named login without its provider's sign-in cannot. */
  isSignedIn: boolean;
  authKind: OpenCodeAuthKind | null;
  /** The variable the key comes from (`source: 'env'`), when it is known. */
  envVar?: string;
  /** A ChatGPT sign-in's email and plan, off its token's claims; a Claude Agent account's are those of {@link claudeAccount}. */
  email?: string;
  plan?: string;
  /** A Claude Agent account only: the id of the Claude account it runs on. */
  claudeAccount?: string;
  /** The `XDG_DATA_HOME` its sign-in lives under. */
  dataHome: string;
}

/** What `state.json` keeps per named login (`openCodeAccountUsage`): the usage record, and the sign-in it was read for. */
export interface OpenCodeAccountUsageRecord extends OpenCodeProviderUsageRecord {
  /** {@link getOpenCodeLoginKey} of the sign-in the figures belong to: another sign-in in the folder never shows them. */
  loginKey: string;
}

/** The bot's own OpenCode variables no login's process may inherit (a sign-in passed as content, the shared transcript database). */
const openCodeProcessUnsetEnv = ['OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'] as const;
const labelFileName = 'label';
const providerFileName = 'provider';
const privateDirectoryMode = 0o700;
const privateFileMode = 0o600;

/**
 * An OpenCode account as `claude_profiles` and `charness claude-profiles` hand it to an agent that launches a detached worker on it:
 * `(id, provider)` names it (`id` {@link openCodeStoreAccountId} for OpenCode's own store login of `provider`). The worker runs with
 * `env` set and every `unsetEnv` variable removed.
 */
export interface OpenCodeWorkerAccount {
  id: string;
  label: string;
  isDefault: boolean;
  provider: string;
  /** Whether a worker on it can work: a store login always (OpenCode enables it), a named login with its sign-in. */
  loggedIn: boolean;
  /** `apiKey` also for a store login whose key OpenCode reads from the environment. */
  authKind: OpenCodeAuthKind | null;
  /** A ChatGPT sign-in's email and plan, or those of {@link claudeAccount}. */
  email?: string;
  plan?: string;
  /** A Claude Agent account only: the id of the Claude account it runs on (`name` of the report's Claude accounts). */
  claudeAccount?: string;
  /** Absent on OpenCode 2: there is no command to launch a detached worker on a store yet. */
  env?: { XDG_DATA_HOME: string };
  /**
   * The variables a worker must not inherit: the bot's own OpenCode ones and the provider's key variables — so a named login, signed
   * in or not, never runs on a key from the agent's environment. A store login that lives on its variable keeps that variable.
   */
  unsetEnv: readonly string[];
  usage: ClaudeUsageSnapshot | null;
  /** Until when the account is used up: refused for its usage limit, or a window of it is full. Absent: not known to be. */
  limitedUntil?: string;
}

/**
 * @description The provider of the OpenCode model a worker launched off a `claude_profiles` answer runs — the model asked by, else the
 * role's own — when every signed-in account of it is used up, with the first reset; `null`: one can take the worker, none is signed in, or
 * the answer is for a worker on Claude.
 */
export function getUsedUpWorkerProvider(answer: Pick<ClaudeProfilesReport, 'openCodeModel' | 'worker' | 'openCodeAccounts'>): { provider: string; untilIso: string } | null {
  const model = answer.openCodeModel ?? (answer.worker?.cli === 'opencode' ? answer.worker.model : undefined);
  const provider = model === undefined ? undefined : parseOpenCodeModelLabel(model)?.providerId;
  const signedIn = (answer.openCodeAccounts ?? []).filter((account) => account.provider === provider && account.loggedIn);
  const [untilIso] = signedIn.flatMap(({ limitedUntil }) => limitedUntil ?? []).sort((a, b) => Date.parse(a) - Date.parse(b));
  return provider === undefined || untilIso === undefined || signedIn.some(({ limitedUntil }) => limitedUntil === undefined) ? null : { provider, untilIso };
}

/** @description The folder of OpenCode 1's named logins, whichever version runs. */
export function getOpenCodeV1ProfilesRoot(dataDir: string): string {
  return path.join(dataDir, 'opencode-profiles');
}

/** The folder of all named logins: each has one folder in it, named by its id. */
function getProfilesRoot(dataDir: string): string {
  return getOpenCodeV2ActivationOf(dataDir) ? getOpenCodeV2StoresRoot(dataDir) : getOpenCodeV1ProfilesRoot(dataDir);
}

/** The `XDG_DATA_HOME` of a named login: its folder on OpenCode 1, the data folder of its store on OpenCode 2. */
function getProfileDataHome(dataDir: string, id: string): string {
  return getOpenCodeV2ActivationOf(dataDir) ? getOpenCodeV2StoreDataHome(dataDir, id) : path.join(getProfilesRoot(dataDir), id);
}

/** @description The `XDG_DATA_HOME` of the login that is no account: OpenCode's own on OpenCode 1, the default store's on OpenCode 2. */
export function getOpenCodeDefaultDataHome(dataDir: string): string {
  return getOpenCodeV2ActivationOf(dataDir) ? getOpenCodeV2StoreDataHome(dataDir) : getOpenCodeStoreDataHome();
}

/** @description Creates a named login's folder with its name and provider. Throws `EEXIST` on a folder that is already there. */
export function createOpenCodeProfile(dataDir: string, id: string, label: string, provider: string): OpenCodeProfile {
  if (!checkIsValidClaudeProfileName(id)) throw new Error('Invalid OpenCode profile id');
  if (!checkIsValidProviderId(provider)) throw new Error('Invalid OpenCode provider id');
  const folder = path.join(getProfilesRoot(dataDir), id);
  const dataHome = getProfileDataHome(dataDir, id);
  dataDirFs.mkdirSync(getProfilesRoot(dataDir), { recursive: true, mode: privateDirectoryMode });
  dataDirFs.mkdirSync(folder, { mode: privateDirectoryMode });
  if (dataHome !== folder) dataDirFs.mkdirSync(dataHome, { mode: privateDirectoryMode });
  dataDirFs.writeFileSync(path.join(dataHome, providerFileName), provider, { mode: privateFileMode });
  dataDirFs.writeFileSync(path.join(dataHome, labelFileName), label, { mode: privateFileMode });
  return { id, provider, label, dataHome };
}

/**
 * @description The folder id a new named login with the name `label` gets: the Claude id rules ({@link deriveClaudeProfileId}),
 * against every folder on disk. A removed login's folder of OpenCode 1 stays (its workers' transcripts), so its id is never given again;
 * an OpenCode 2 account's id is free once it is removed: nothing saved may name it then (`openCodeAccountRemoval.ts`). Until its
 * removal is over (`checkIsBeingRemoved`) everything asked of the id is refused, though its folder is gone already.
 */
export function deriveOpenCodeProfileId(dataDir: string, label: string, checkIsBeingRemoved: (id: string) => boolean = () => false): string {
  return deriveClaudeProfileId(label, (id) => checkIsBeingRemoved(id) || fs.existsSync(path.join(getProfilesRoot(dataDir), id)));
}

/** What is on disk of the named logins of one version ({@link readOpenCodeProfiles}). */
export interface OpenCodeProfilesRead {
  profiles: OpenCodeProfile[];
  isComplete: boolean;
  unreadIds: string[];
}

/**
 * @description Every named login on disk. A folder that cannot be read is logged and left out — the others are listed;
 * `isComplete` says whether every folder was read (a caller that prunes by the list must not prune after a partial one), `unreadIds`
 * which were not.
 * Throws only when the folder of all logins cannot be read.
 */
export function readOpenCodeProfiles(dataDir: string): OpenCodeProfilesRead {
  return readProfilesUnder(getProfilesRoot(dataDir), (id) => getProfileDataHome(dataDir, id));
}

/** @description {@link readOpenCodeProfiles} of OpenCode 1's folders, whichever version runs: a move between the versions reads both. */
export function readOpenCodeV1Profiles(dataDir: string): OpenCodeProfilesRead {
  const root = getOpenCodeV1ProfilesRoot(dataDir);
  return readProfilesUnder(root, (id) => path.join(root, id));
}

/** @description {@link readOpenCodeProfiles} of OpenCode 2's stores, whichever version runs. */
export function readOpenCodeV2Profiles(dataDir: string): OpenCodeProfilesRead {
  return readProfilesUnder(getOpenCodeV2StoresRoot(dataDir), (id) => getOpenCodeV2StoreDataHome(dataDir, id));
}

/**
 * @description Gives the OpenCode 2 account `id` this name and provider, making what is missing of its folder, so it can be run
 * again after a try that stopped half-way.
 */
export function writeOpenCodeV2Profile(dataDir: string, account: Pick<OpenCodeProfile, 'id' | 'label' | 'provider'>): void {
  const { id, label, provider } = account;
  if (!checkIsValidClaudeProfileName(id)) throw new Error('Invalid OpenCode profile id');
  if (!checkIsValidProviderId(provider)) throw new Error('Invalid OpenCode provider id');
  const dataHome = getOpenCodeV2StoreDataHome(dataDir, id);
  dataDirFs.mkdirSync(dataHome, { recursive: true, mode: privateDirectoryMode });
  writeTextFileAtomically(path.join(dataHome, providerFileName), provider, privateFileMode);
  // Last: the name is what makes the folder an account.
  writeTextFileAtomically(path.join(dataHome, labelFileName), label, privateFileMode);
}

function readProfilesUnder(root: string, getDataHome: (id: string) => string): OpenCodeProfilesRead {
  if (!fs.existsSync(root)) return { profiles: [], isComplete: true, unreadIds: [] };
  const unreadIds: string[] = [];
  const profiles = fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || !checkIsValidClaudeProfileName(entry.name)) return [];
    try {
      const profile = readOpenCodeProfileAt(entry.name, getDataHome(entry.name));
      return profile ? [profile] : [];
    } catch (error) {
      unreadIds.push(entry.name);
      console.warn(`[accounts] Could not read the OpenCode login ${entry.name}:`, getCaughtErrnoCode(error));
      return [];
    }
  });
  return { profiles, isComplete: unreadIds.length === 0, unreadIds };
}

/** @description Every named login that can be read ({@link readOpenCodeProfiles}). */
export function listOpenCodeProfiles(dataDir: string): OpenCodeProfile[] {
  return readOpenCodeProfiles(dataDir).profiles;
}

/** @description The Claude Agent accounts (OpenCode 2) that run on the Claude account `claudeAccount`: without it they stop. */
export function listOpenCodeProfilesOnClaudeAccount(dataDir: string, claudeAccount: string): OpenCodeProfile[] {
  return listOpenCodeProfiles(dataDir).filter(({ provider, dataHome }) => provider === claudeAgentProviderId && readLinkedClaudeAccount(dataHome) === claudeAccount);
}

/** @description A named login by its folder id; `undefined` for an unsafe id, a missing folder, a removed login (no `label`) or an unreadable provider. */
export function getOpenCodeProfile(dataDir: string, id: string | undefined): OpenCodeProfile | undefined {
  if (!id || !checkIsValidClaudeProfileName(id)) return undefined;
  return readOpenCodeProfileAt(id, getProfileDataHome(dataDir, id));
}

/**
 * @description The named login `profile` as it is on disk now — `undefined` once it was removed or its provider changed. For a
 * holder of an older copy (a sign-in that ran meanwhile) that must not write into a login the operator removed.
 */
export function rereadOpenCodeProfile(profile: OpenCodeProfile): OpenCodeProfile | undefined {
  const current = readOpenCodeProfileAt(profile.id, profile.dataHome);
  return current?.provider === profile.provider ? current : undefined;
}

function readOpenCodeProfileAt(id: string, dataHome: string): OpenCodeProfile | undefined {
  try {
    if (!fs.lstatSync(dataHome).isDirectory()) return undefined;
    const label = fs.readFileSync(path.join(dataHome, labelFileName), 'utf8');
    const provider = readProfileProvider(dataHome);
    return provider === null ? undefined : { id, provider, label, dataHome };
  } catch (error) {
    if (getCaughtErrnoCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

let storeLabelsReader: () => Readonly<Record<string, string>> = () => ({});

/** @description Register where {@link getOpenCodeStoreAccountName} reads the store logins' names from (the bot, once, at start-up). */
export function setOpenCodeStoreLabelsReader(reader: () => Readonly<Record<string, string>>): void {
  storeLabelsReader = reader;
}

/** @description {@link getOpenCodeStoreAccountLabel} for a module that has no `state.json` at hand. */
export function getOpenCodeStoreAccountName(provider: string): string {
  return getOpenCodeStoreAccountLabel(storeLabelsReader(), provider);
}

let accountLabelReader: (id: string) => string | undefined = () => undefined;

/** @description Register where {@link getOpenCodeAccountLabel} reads a named login's name from (the bot, once, at start-up). Until then a login shows its id. */
export function setOpenCodeAccountLabelReader(reader: (id: string) => string | undefined): void {
  accountLabelReader = reader;
}

/** @description What a named OpenCode login is called on screens (its `label`); its id when it is gone or cannot be read. */
export function getOpenCodeAccountLabel(id: string): string {
  try {
    return accountLabelReader(id) ?? id;
  } catch (error) {
    console.warn(`[accounts] the name of the OpenCode login ${id} cannot be read:`, error instanceof Error ? error.message : error);
    return id;
  }
}

/** The folder's `provider` file; a folder without one is an OpenAI login made before any other provider could be added. `null` when invalid. */
function readProfileProvider(dataHome: string): string | null {
  try {
    const provider = fs.readFileSync(path.join(dataHome, providerFileName), 'utf8').trim();
    return checkIsValidProviderId(provider) ? provider : null;
  } catch (error) {
    if (getCaughtErrnoCode(error) === 'ENOENT') return chatGptProviderId;
    throw error;
  }
}

/** @description Renames a named login: its `label` file, written atomically. */
export function renameOpenCodeProfile(profile: OpenCodeProfile, label: string): OpenCodeProfile {
  writeTextFileAtomically(path.join(profile.dataHome, labelFileName), label, privateFileMode);
  return { ...profile, label };
}

/**
 * @description Signs a named login in with an API key: its own `auth.json` becomes `{ <provider>: { type: 'api', key } }`
 * (atomic, `0600`; any earlier sign-in of the folder is replaced). The caller reloads the login's server
 * (`reloadProviderAuth`). The key is never logged.
 */
export function writeOpenCodeProfileApiKey(profile: OpenCodeProfile, apiKey: string): void {
  const authFile = getOpenCodeAuthFilePath({ XDG_DATA_HOME: profile.dataHome });
  dataDirFs.mkdirSync(path.dirname(authFile), { recursive: true, mode: privateDirectoryMode });
  writeJsonFileAtomically(authFile, { [profile.provider]: { type: 'api', key: apiKey } }, privateFileMode);
}

/**
 * @description Removes a named login's files: its sign-in (`auth.json`), its name and its provider. The rest of the folder
 * stays — transcripts of detached workers launched on it, and the server's `.server` record, which stops the server
 * afterwards — and the folder id is not given out again while it does ({@link deriveOpenCodeProfileId}). Called through
 * `removeOpenCodeAccount` (`adapters/createAdapter.ts`), which stops the server right after: with the files gone no
 * adapter can start a new one in between. An OpenCode 2 account goes with its whole folder instead (`openCodeV2/removeStore.ts`).
 */
export function removeOpenCodeProfile(profile: OpenCodeProfile): void {
  for (const file of [getOpenCodeAuthFilePath({ XDG_DATA_HOME: profile.dataHome }), path.join(profile.dataHome, labelFileName), path.join(profile.dataHome, providerFileName)]) {
    dataDirFs.rmSync(file, { force: true });
  }
}

function getOpenCodeCredential(dataHome: string, provider: string): OpenCodeProviderCredential | undefined {
  return readOpenCodeLogins(dataHome).credentials?.[provider];
}

/** Only the usage and plan of an existing ChatGPT subscription use the worker login. */
function getUsageCredential(id: string, provider: string, credential: OpenCodeProviderCredential | undefined, workerRoot?: string | null, rejectedHash?: string) {
  if (!workerRoot || provider !== chatGptProviderId || credential?.kind !== 'subscription') return credential;
  const worker = readOpenCodeWorkerCredential(workerRoot, id);
  if (!worker?.accessToken || (rejectedHash && getWorkerTokenHash(worker.accessToken) === rejectedHash)) return credential;
  return { ...worker, fallback: credential };
}

function getNamedUsageCredential(profile: OpenCodeProfile, logins: OpenCodeLoginsRead, workerRoot?: string | null, rejectedHash?: string) {
  return getUsageCredential(profile.id, profile.provider, logins.credentials?.[profile.provider], workerRoot, rejectedHash);
}

export function readOpenCodeStoreUsageCredentials(storeDataHome: string, workerRoot: string | null, rejectedHash?: string) {
  const { credentials } = readOpenCodeLogins(storeDataHome);
  const subscription = getUsageCredential(openCodeStoreAccountId, chatGptProviderId, credentials?.[chatGptProviderId], workerRoot, rejectedHash);
  if (credentials && subscription) credentials[chatGptProviderId] = subscription;
  return credentials;
}

/** Whether `logins`, what the folder of `profile` holds, are a sign-in the account can work on. */
function checkIsSignedInWith(profile: OpenCodeProfile, logins: OpenCodeLoginsRead): boolean {
  if (!logins.isUnknown && logins.credentials?.[profile.provider] === undefined) return false;
  return profile.provider !== claudeAgentProviderId || getLinkedClaudeAccountState(profile.dataHome).isSignedIn !== false;
}

/**
 * @description Whether a named login holds a sign-in of its provider (a subscription, an API key or any other record); a Claude Agent
 * account also needs its Claude account signed in (`claudeAgentAccounts.ts`). What cannot be asked is never a no.
 */
export function checkIsOpenCodeProfileSignedIn(profile: OpenCodeProfile): boolean {
  return checkIsSignedInWith(profile, readOpenCodeLogins(profile.dataHome));
}

/**
 * The key variables of OpenCode's featured providers (its models list's `env`), for when neither the live catalog nor OpenCode's models
 * cache can be read: a guessed `<PROVIDER>_API_KEY` misses most of them (`GEMINI_API_KEY`, `AI_GATEWAY_API_KEY`, `COPILOT_GITHUB_TOKEN`).
 */
const featuredProviderKeyVariables: Readonly<Record<string, readonly string[]>> = {
  opencode: ['OPENCODE_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  'github-copilot': ['COPILOT_GITHUB_TOKEN'],
  google: ['GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  vercel: ['AI_GATEWAY_API_KEY'],
};

/** OpenCode's models cache read once per file change: provider id → the variables it reads the key from. */
let modelsCacheKeyVariables: { file: string; mtimeMs: number; byProvider: ReadonlyMap<string, readonly string[]> } | null = null;

/**
 * @description The `env` lists of OpenCode's own models cache (`<XDG_CACHE_HOME or ~/.cache>/opencode/models.json`, the models.dev list every
 * `opencode` process reads), kept per file change; an empty map when it cannot be read. Never throws.
 */
function readModelsCacheKeyVariables(env: NodeJS.ProcessEnv): ReadonlyMap<string, readonly string[]> {
  const file = path.join(getXdgCacheHome(env), 'opencode', 'models.json');
  try {
    const { mtimeMs } = fs.statSync(file);
    if (modelsCacheKeyVariables?.file === file && modelsCacheKeyVariables.mtimeMs === mtimeMs) return modelsCacheKeyVariables.byProvider;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const byProvider = new Map<string, readonly string[]>();
    if (typeof parsed === 'object' && parsed !== null) {
      for (const [id, entry] of Object.entries(parsed)) {
        const variables: unknown = typeof entry === 'object' && entry !== null && 'env' in entry ? entry.env : undefined;
        if (Array.isArray(variables)) byProvider.set(id, variables.filter((name): name is string => typeof name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(name)));
      }
    }
    modelsCacheKeyVariables = { file, mtimeMs, byProvider };
    return byProvider;
  } catch {
    return new Map();
  }
}

/**
 * @description The variables OpenCode may read `provider`'s key from: the live catalog's list (`GET /provider` `env`) when known, else
 * OpenCode's own models cache, else the featured providers' known list — plus the usual `<PROVIDER>_API_KEY` name (`openrouter` →
 * `OPENROUTER_API_KEY`) in every case.
 */
export function listOpenCodeProviderKeyVariables(provider: string, catalog: OpenCodeProviderCatalog | null, env: NodeJS.ProcessEnv = process.env): string[] {
  const conventional = `${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
  const known = catalog?.providers.find((entry) => entry.id === provider)?.env
    ?? readModelsCacheKeyVariables(env).get(provider)
    ?? featuredProviderKeyVariables[provider]
    ?? [];
  return [...new Set([...known, conventional])];
}

/**
 * @description Every variable any provider's key may be read from: of the featured providers and of those in OpenCode's own models
 * cache ({@link listOpenCodeProviderKeyVariables} per provider). For a server that takes its logins from its own store only.
 */
export function listAllOpenCodeProviderKeyVariables(env: NodeJS.ProcessEnv = process.env): string[] {
  const providers = new Set([...Object.keys(featuredProviderKeyVariables), ...readModelsCacheKeyVariables(env).keys()]);
  return [...new Set([...providers].flatMap((provider) => listOpenCodeProviderKeyVariables(provider, null, env)))];
}

/**
 * @description What a process on an OpenCode account must not inherit ({@link OpenCodeWorkerAccount.unsetEnv}): the bot's own OpenCode
 * variables and, unless the account is a store login that lives on its variable (`isKeyFromEnv`), its provider's key variables.
 */
export function listOpenCodeAccountUnsetEnv(provider: string, catalog: OpenCodeProviderCatalog | null, isKeyFromEnv = false, env: NodeJS.ProcessEnv = process.env): string[] {
  return [...(isKeyFromEnv ? [] : listOpenCodeProviderKeyVariables(provider, catalog, env)), ...openCodeProcessUnsetEnv];
}

/** @description The environment of a named login's own OpenCode process: its data home, and no key of its provider from `env`. */
export function getOpenCodeProfileEnv(env: NodeJS.ProcessEnv, profile: OpenCodeProfile): NodeJS.ProcessEnv {
  const profileEnv: NodeJS.ProcessEnv = {
    ...env,
    XDG_DATA_HOME: profile.dataHome,
  };
  for (const name of listOpenCodeAccountUnsetEnv(profile.provider, null, false, env)) delete profileEnv[name];
  return profileEnv;
}

/** The sign-in of a Claude Agent account as the screens show it: always a subscription, its person and plan those of the Claude account. */
function getClaudeAgentSignIn(profile: OpenCodeProfile): Pick<OpenCodeAccount, 'authKind' | 'email' | 'plan' | 'claudeAccount'> {
  const { email, plan } = getLinkedClaudeAccountState(profile.dataHome);
  const claudeAccount = readLinkedClaudeAccount(profile.dataHome);
  return {
    authKind: 'subscription',
    ...(email === undefined ? {} : { email }),
    ...(plan === undefined ? {} : { plan }),
    ...(claudeAccount === null ? {} : { claudeAccount }),
  };
}

/** A ChatGPT subscription's email and plan, read off its token; nothing for any other sign-in. */
function getAccountIdentity(provider: string, credential: OpenCodeProviderCredential | undefined): Pick<OpenCodeAccount, 'email' | 'plan'> {
  if (provider !== chatGptProviderId || credential?.kind !== 'subscription' || credential.accessToken === null) return {};
  const identity = { ...(credential.storedEmail ? { email: credential.storedEmail } : {}), ...readChatGptTokenProfile(credential.accessToken) };
  // The weekly-only Pro tier uses the internal plan code `prolite`.
  if (identity.plan === 'prolite') return { ...identity, plan: 'Pro' };
  return identity;
}

/**
 * @description The email and plan of the ChatGPT subscription signed in under `dataHome` for `provider`, off its token's claims;
 * nothing for any other sign-in or an unreadable file. Never logs the token.
 */
export function readOpenCodeAccountIdentity(dataHome: string, provider: string): Pick<OpenCodeAccount, 'email' | 'plan'> {
  return getAccountIdentity(provider, getOpenCodeCredential(dataHome, provider));
}

/**
 * @description A ChatGPT login as the screens and the sign-in confirmation word it: `ChatGPT plus, second@example.com`. With no plan read
 * off the token, `planFallback` stands in its place (none: just the email); `''` when there is nothing to say.
 */
export function formatChatGptIdentity(identity: Pick<OpenCodeAccount, 'email' | 'plan'>, planFallback?: string): string {
  const plan = identity.plan === undefined ? planFallback : t('connect.chatGptPlan', { plan: identity.plan });
  return [plan, identity.email].filter((part): part is string => part !== undefined).join(', ');
}

function getStoreAccountSource(catalog: OpenCodeProviderCatalog | null, provider: string): OpenCodeAccountSource {
  const source = catalog?.providers.find((entry) => entry.id === provider)?.source;
  if (source === 'env' || source === 'config') return source;
  return 'none';
}

/** The variable of a provider enabled by the environment that holds its key in `env`; the first in OpenCode's order. */
function getProviderEnvVar(catalog: OpenCodeProviderCatalog | null, provider: string, env: NodeJS.ProcessEnv): string | undefined {
  return catalog?.providers.find((entry) => entry.id === provider)?.env.find((name) => (env[name] ?? '').trim() !== '');
}

export interface ListOpenCodeAccountsInput {
  dataDir: string;
  workerRoot?: string | null;
  getRejectedWorkerTokenHash?: (id: string) => string | undefined;
  /** The `XDG_DATA_HOME` of OpenCode's own store (the shared server's). */
  storeDataHome: string;
  /** `GET /provider` of the shared server; `null` when it is not known — then only stored sign-ins and named logins are listed. */
  catalog: OpenCodeProviderCatalog | null;
  /** The shared server's environment: tells which variable enables a provider. */
  env: NodeJS.ProcessEnv;
  /** The bot's names for store accounts by provider (`state.json` `openCodeDefaultLabels`). */
  storeLabels: Readonly<Record<string, string>>;
}

/**
 * @description The name of an OpenCode account by its rung's terms (`account` absent = `provider`'s store login): a named login's name, or
 * the one kept for the store login ({@link getOpenCodeStoreAccountLabel}).
 */
export function getOpenCodeAccountName(storeLabels: Readonly<Record<string, string>>, target: { provider: string; account?: string }): string {
  return target.account === undefined ? getOpenCodeStoreAccountLabel(storeLabels, target.provider) : getOpenCodeAccountLabel(target.account);
}

/** @description The name of OpenCode's own store login of `provider`: the one the operator gave it, else the provider id. */
export function getOpenCodeStoreAccountLabel(storeLabels: Readonly<Record<string, string>>, provider: string): string {
  return storeLabels[provider] ?? provider;
}

/**
 * @description Whether a ➕ Add is giving `provider` its FIRST account — OpenCode's own store login: the bot keeps the name the operator gave
 * it, and a COMPLETE list ({@link readOpenCodeAccounts}) has no store login of the provider — none stored and none OpenCode enables by
 * itself (an environment variable, `opencode.json`). A renamed environment-key login has a kept name and nothing in `auth.json` too, but it
 * is listed: its sign-in again is not an add. An incomplete list (the server down) proves nothing, so it is never taken as an add.
 */
export function checkIsOpenCodeStoreLoginBeingAdded(input: {
  provider: string;
  storeLabels: Readonly<Record<string, string>>;
  read: { accounts: readonly Pick<OpenCodeAccount, 'id' | 'provider'>[]; isComplete: boolean };
}): boolean {
  const { provider, storeLabels, read } = input;
  return storeLabels[provider] !== undefined
    && read.isComplete
    && !read.accounts.some((account) => account.id === openCodeStoreAccountId && account.provider === provider);
}

/**
 * @description Whether every request on an OpenCode account is billed per use: it signed in with an API key (OpenRouter included), or the
 * store reads the provider's key from an environment variable. A subscription login (ChatGPT) is not; nor is a provider OpenCode enables
 * without a key (a local or a free one).
 */
export function checkIsOpenCodeAccountMetered(account: Pick<OpenCodeAccount, 'authKind' | 'source'>): boolean {
  return account.authKind === 'apiKey' || account.source === 'env';
}

/**
 * @description Every OpenCode account: OpenCode's own store (each stored sign-in, then each provider the catalog counts as
 * connected without one) and every named login. Sorted the way OpenCode lists providers ({@link compareOpenCodeProviders});
 * within a provider the store account first, then named logins by name. An unreadable store lists no stored sign-in; an
 * unreadable named login is left out ({@link readOpenCodeProfiles}).
 */
export function listOpenCodeAccounts(input: ListOpenCodeAccountsInput): OpenCodeAccount[] {
  return readOpenCodeAccounts(input).accounts;
}

/**
 * @description {@link listOpenCodeAccounts} with whether the list is COMPLETE: the provider catalog is known (it lists the providers an
 * environment variable, `opencode.json` or nothing at all enables), the store's sign-ins were read (or there are none) and every named
 * login could be read. Only a complete list may be taken as «this account is not there» (the rule S1 set for dropping records).
 */
export function readOpenCodeAccounts(input: ListOpenCodeAccountsInput): { accounts: OpenCodeAccount[]; isComplete: boolean } {
  const { catalog } = input;
  const store = readOpenCodeLogins(input.storeDataHome);
  const storeCredentials = store.credentials ?? {};
  const storeProviders = new Set([...Object.keys(storeCredentials).filter(checkIsValidProviderId), ...(catalog?.connected ?? [])]);
  const storeAccounts = [...storeProviders].map((provider): OpenCodeAccount => {
    const credential = getUsageCredential(openCodeStoreAccountId, provider, storeCredentials[provider], input.workerRoot, input.getRejectedWorkerTokenHash?.(openCodeStoreAccountId));
    const source = credential === undefined ? getStoreAccountSource(catalog, provider) : 'store';
    const envVar = source === 'env' ? getProviderEnvVar(catalog, provider, input.env) : undefined;
    return {
      id: openCodeStoreAccountId,
      provider,
      providerName: getOpenCodeProviderName(catalog, provider),
      label: getOpenCodeStoreAccountLabel(input.storeLabels, provider),
      source,
      isSignedIn: true,
      authKind: credential?.kind ?? null,
      ...(envVar === undefined ? {} : { envVar }),
      ...getAccountIdentity(provider, credential),
      dataHome: input.storeDataHome,
    };
  });
  const named = readOpenCodeProfiles(input.dataDir);
  const namedAccounts = named.profiles.map((profile): OpenCodeAccount => {
    const logins = readOpenCodeLogins(profile.dataHome);
    const credential = getNamedUsageCredential(profile, logins, input.workerRoot, input.getRejectedWorkerTokenHash?.(profile.id));
    return {
      id: profile.id,
      provider: profile.provider,
      providerName: getOpenCodeProviderName(catalog, profile.provider),
      label: profile.label,
      source: 'named',
      isSignedIn: checkIsSignedInWith(profile, logins),
      ...(profile.provider === claudeAgentProviderId
        ? getClaudeAgentSignIn(profile)
        : { authKind: credential?.kind ?? null, ...getAccountIdentity(profile.provider, credential) }),
      dataHome: profile.dataHome,
    };
  });
  const accounts = [...storeAccounts, ...namedAccounts].sort((a, b) => compareOpenCodeAccounts(
    { provider: a.provider, providerName: a.providerName, isNamed: a.source === 'named', label: a.label, id: a.id },
    { provider: b.provider, providerName: b.providerName, isNamed: b.source === 'named', label: b.label, id: b.id },
  ));
  return { accounts, isComplete: catalog !== null && store.isComplete && named.isComplete };
}

/** What orders OpenCode accounts: the provider (and its display name), whether it is a named login, the account's name and id. */
export interface OpenCodeAccountOrderKey {
  provider: string;
  providerName: string;
  isNamed: boolean;
  label: string;
  id: string;
}

/**
 * @description The order every screen lists OpenCode accounts in (`/accounts`, the `/limits` board): OpenCode's provider order; within a
 * provider the store login first, then the named logins by name.
 */
export function compareOpenCodeAccounts(a: OpenCodeAccountOrderKey, b: OpenCodeAccountOrderKey): number {
  return compareOpenCodeProviders({ id: a.provider, name: a.providerName }, { id: b.provider, name: b.providerName })
    || Number(a.isNamed) - Number(b.isNamed)
    || a.label.localeCompare(b.label)
    || a.id.localeCompare(b.id);
}

/** @description The key one account is known by among all accounts, Claude's included: `(id, provider)` names it. */
export function getOpenCodeAccountKey(account: Pick<OpenCodeAccount, 'id' | 'provider'>): string {
  return `opencode:${account.id}/${account.provider}`;
}

/**
 * @description The OpenCode accounts as the name rules see them ({@link checkClaudeProfileLabel}, beside the Claude
 * accounts' entries): each under {@link getOpenCodeAccountKey} — never a Claude id — with its name.
 */
export function getOpenCodeAccountNameEntries(accounts: readonly OpenCodeAccount[]): ClaudeProfileNameEntry[] {
  return accounts.map((account) => ({ name: getOpenCodeAccountKey(account), labels: [account.label] }));
}

/**
 * @description Every OpenCode account as agents see it ({@link OpenCodeWorkerAccount}): OpenCode's own store login of each provider
 * (OpenAI's always first, signed in or not, so `find(id === 'default')` still means ChatGPT to an older agent), then the named logins.
 * Usage of every named login is polled with the existing poller and kept in `state.json` through `usageStore`
 * (`openCodeAccountUsage`), so the screens show it after a restart. A record read for another sign-in of the folder is
 * never shown or merged; a removed login's record is dropped on the next refresh.
 */
export function createOpenCodeWorkerAccounts(options: {
  getDataDir: () => string;
  getWorkerRoot?: () => string | null;
  getDefaultEnv: () => { XDG_DATA_HOME?: string; HOME?: string };
  /** What the pollers recorded for a provider's STORE login (`state.json` `openCodeProviderUsage`). */
  getStoreUsage: (provider: string) => OpenCodeProviderUsageRecord | undefined;
  saveStoreUsage: (provider: string, record: OpenCodeProviderUsageRecord) => void;
  /** The bot's names for store logins (`openCodeDefaultLabels`). */
  getStoreLabels: () => Readonly<Record<string, string>>;
  /** The shared server's environment: which variable enables a provider (the store login that lives on it keeps it). */
  getEnv: () => NodeJS.ProcessEnv;
  usageStore: {
    getAll: () => Readonly<Record<string, OpenCodeAccountUsageRecord>>;
    save: (id: string, record: OpenCodeAccountUsageRecord) => void;
    remove: (id: string) => void;
  };
  readers?: Readonly<Record<string, OpenCodeUsageReader>>;
}) {
  /** The named logins that can be read; `isComplete` false when a folder (or all of them) could not be. */
  function readNamedProfiles(): { profiles: OpenCodeProfile[]; isComplete: boolean } {
    try {
      const read = readOpenCodeProfiles(options.getDataDir());
      return { profiles: read.profiles.sort((a, b) => a.id.localeCompare(b.id)), isComplete: read.isComplete };
    } catch (error) {
      console.warn('[accounts] Could not list named OpenCode logins:', getCaughtErrnoCode(error));
      return { profiles: [], isComplete: false };
    }
  }

  function getRejectedWorkerTokenHash(id: string) {
    const record = id === openCodeStoreAccountId ? options.getStoreUsage(chatGptProviderId) : options.usageStore.getAll()[id];
    return record?.rejectedWorkerTokenHash;
  }

  function readAccounts(catalog: OpenCodeProviderCatalog | null) {
    return readOpenCodeAccounts({
      dataDir: options.getDataDir(), storeDataHome: getOpenCodeDataHome(options.getDefaultEnv()),
      workerRoot: options.getWorkerRoot?.(), getRejectedWorkerTokenHash, catalog, env: options.getEnv(), storeLabels: options.getStoreLabels(),
    });
  }

  function getNamedLogins(profiles: readonly OpenCodeProfile[]) {
    const workerRoot = options.getWorkerRoot?.();
    return profiles.map((profile) => {
      const credential = getNamedUsageCredential(profile, readOpenCodeLogins(profile.dataHome), workerRoot, getRejectedWorkerTokenHash(profile.id));
      const loginKey = credential === undefined ? null : getOpenCodeLoginKey(credential);
      const stored = options.usageStore.getAll()[profile.id];
      // The poller compares records by their JSON: it gets the record without the key, so an unchanged one is not saved again.
      const { loginKey: storedKey, ...usageRecord } = stored ?? {};
      const record = storedKey === loginKey ? usageRecord : undefined;
      return { profile, credential, loginKey, record };
    });
  }

  /** The pollers of the signed-in named logins. A record of a login no longer on disk is dropped — only after a complete listing. */
  function getNamedPollers() {
    const { profiles, isComplete } = readNamedProfiles();
    if (isComplete) {
      const listedIds = new Set(profiles.map(({ id }) => id));
      for (const id of Object.keys(options.usageStore.getAll())) if (!listedIds.has(id)) options.usageStore.remove(id);
    }
    return getNamedLogins(profiles).flatMap(({ profile, credential, loginKey }) => credential === undefined || loginKey === null ? [] : [createOpenCodeUsagePoller({
      readCredentials: () => ({ [profile.provider]: credential }),
      // Not `record`: a refusal may be noted while the endpoint is asked.
      getRecord: () => getNamedLogins([profile])[0].record,
      saveRecord: (_provider, next, fallbackLoginKey) => {
        options.usageStore.save(profile.id, { ...next, loginKey: fallbackLoginKey ?? loginKey });
      },
      readers: options.readers,
    })]);
  }

  /** The usage of a named login: polled for its own sign-in; a Claude Agent account's is its Claude account's. */
  function getNamedUsage({ profile, record }: ReturnType<typeof getNamedLogins>[number]): ClaudeUsageSnapshot | null {
    const usage = profile.provider === claudeAgentProviderId ? getLinkedClaudeAccountState(profile.dataHome).usage : record?.usage;
    return usage ?? null;
  }

  /** The usage record of a ChatGPT login and the key of the sign-in it holds; `null` for an account whose windows are not read. */
  function getChatGptLogin(account: { id: string; provider: string }): { loginKey: string; record: OpenCodeProviderUsageRecord | undefined } | null {
    if (account.provider !== chatGptProviderId) return null;
    if (account.id === openCodeStoreAccountId) {
      const credential = readStoreUsageCredentials()?.[chatGptProviderId];
      return credential?.kind === 'subscription' ? { loginKey: getOpenCodeLoginKey(credential), record: options.getStoreUsage(chatGptProviderId) } : null;
    }
    const profile = getOpenCodeProfile(options.getDataDir(), account.id);
    if (profile?.provider !== chatGptProviderId) return null;
    const { credential, loginKey, record } = getNamedLogins([profile])[0];
    return credential?.kind === 'subscription' && loginKey !== null ? { loginKey, record } : null;
  }

  /**
   * The provider refused `account` for its usage limit: it counts as used up until the reset (`resolveOpenCodeRefusedUntil`) or until its
   * figures can be read again, which the next poll tries at once. `false`: no such ChatGPT login, nothing noted.
   */
  function noteRefusal(account: { id: string; provider: string }, refusal: { resetAtMs?: number; isReportedByAgent?: boolean }, nowMs: number = Date.now()): boolean {
    const login = getChatGptLogin(account);
    if (login === null) return false;
    const { loginKey, record } = login;
    // What the bot saw itself is not weakened by an agent's word.
    if (refusal.isReportedByAgent === true && checkIsRefusalSeen(record, loginKey, nowMs)) return true;
    const next = addOpenCodeRefusal(record, { ...refusal, loginKey }, nowMs);
    if (account.id === openCodeStoreAccountId) options.saveStoreUsage(chatGptProviderId, next);
    else options.usageStore.save(account.id, { ...next, loginKey });
    return true;
  }

  /** The usage record of OpenCode's own ChatGPT login for the accounts note: its refusal only while it holds for the sign-in there now. */
  function getStoreChatGptUsage(nowMs: number): Readonly<Record<string, OpenCodeProviderUsageRecord>> {
    const record = options.getStoreUsage(chatGptProviderId);
    if (record === undefined) return {};
    const loginKey = getChatGptLogin({ id: openCodeStoreAccountId, provider: chatGptProviderId })?.loginKey ?? null;
    const { refusal, ...usage } = record;
    return { [chatGptProviderId]: getOpenCodeRefusedUntil(refusal, loginKey, nowMs) === undefined ? usage : record };
  }

  /** The ChatGPT logins the bot saw refused for their usage limit and that still are: the topics' limit marks of the whole login. */
  function listRefusals(nowMs: number = Date.now()): OpenCodeLoginLimit[] {
    const refusedIds = [
      ...(options.getStoreUsage(chatGptProviderId)?.refusal === undefined ? [] : [openCodeStoreAccountId]),
      ...Object.entries(options.usageStore.getAll()).filter(([, record]) => record.refusal !== undefined).map(([id]) => id),
    ];
    return refusedIds.flatMap((id) => {
      const login = getChatGptLogin({ id, provider: chatGptProviderId });
      const refusal = login?.record?.refusal;
      const until = login === null || refusal?.isReportedByAgent === true ? undefined : getOpenCodeRefusedUntil(refusal, login.loginKey, nowMs);
      return until === undefined ? [] : [{ provider: chatGptProviderId, ...(id === openCodeStoreAccountId ? {} : { account: id }), until }];
    });
  }

  /** Until when an account cannot take a worker ({@link OpenCodeWorkerAccount.limitedUntil}). */
  function getUsedUpUntil(account: Pick<OpenCodeAccount, 'id' | 'provider'>, usage: ClaudeUsageSnapshot | null, nowMs: number): string | undefined {
    const login = getChatGptLogin(account);
    const refusedUntil = login === null ? undefined : getOpenCodeRefusedUntil(login.record?.refusal, login.loginKey, nowMs);
    return refusedUntil ?? getUsedUpWindowReset(usage ?? undefined, nowMs);
  }

  function readStoreUsageCredentials() {
    return readOpenCodeStoreUsageCredentials(getOpenCodeDataHome(options.getDefaultEnv()), options.getWorkerRoot?.() ?? null, getRejectedWorkerTokenHash(openCodeStoreAccountId));
  }

  /**
   * Every account; `catalog` (`GET /provider`, `null` when not known) adds the providers OpenCode enables without a stored sign-in and
   * each provider's own key variables.
   */
  function getAccounts(catalog: OpenCodeProviderCatalog | null = null): OpenCodeWorkerAccount[] {
    const nowMs = Date.now();
    const storeDataHome = getOpenCodeDataHome(options.getDefaultEnv());
    const env = options.getEnv();
    const isOpenCodeV2 = getOpenCodeV2ActivationOf(options.getDataDir()) !== null;
    const { accounts } = readAccounts(catalog);
    const named = new Map(getNamedLogins(readNamedProfiles().profiles).map((login) => [login.profile.id, login]));
    const toWorkerAccount = (account: OpenCodeAccount): OpenCodeWorkerAccount => {
      const isStore = account.source !== 'named';
      const authKind = account.authKind ?? (account.source === 'env' ? 'apiKey' : null);
      const namedLogin = isStore ? undefined : named.get(account.id);
      const storeUsage = isStore && account.authKind === 'subscription' ? options.getStoreUsage(account.provider)?.usage : undefined;
      const usage = (namedLogin === undefined ? storeUsage : getNamedUsage(namedLogin)) ?? null;
      const limitedUntil = account.isSignedIn ? getUsedUpUntil(account, usage, nowMs) : undefined;
      return {
        id: account.id,
        label: account.label,
        isDefault: isStore,
        provider: account.provider,
        loggedIn: account.isSignedIn,
        authKind,
        ...(account.email === undefined ? {} : { email: account.email }),
        ...(account.plan === undefined ? {} : { plan: account.plan }),
        ...(account.claudeAccount === undefined ? {} : { claudeAccount: account.claudeAccount }),
        ...(isOpenCodeV2 ? {} : { env: { XDG_DATA_HOME: account.dataHome } }),
        unsetEnv: listOpenCodeAccountUnsetEnv(account.provider, catalog, isStore && account.source === 'env', env),
        usage,
        ...(limitedUntil === undefined ? {} : { limitedUntil }),
      };
    };
    const store = accounts.filter((account) => account.source !== 'named');
    const chatGpt = store.find((account) => account.provider === chatGptProviderId) ?? {
      id: openCodeStoreAccountId, provider: chatGptProviderId, providerName: getOpenCodeProviderName(catalog, chatGptProviderId),
      label: getOpenCodeStoreAccountLabel(options.getStoreLabels(), chatGptProviderId), source: 'none', isSignedIn: false, authKind: null, dataHome: storeDataHome,
    } satisfies OpenCodeAccount;
    const otherStore = store.filter((account) => account.provider !== chatGptProviderId);
    const namedAccounts = accounts.filter((account) => account.source === 'named').sort((a, b) => a.id.localeCompare(b.id));
    return [chatGpt, ...otherStore, ...namedAccounts].map(toWorkerAccount);
  }

  /**
   * The usage of ONE named login, read for the sign-in it holds now (`null`: none, or no such login) — what a screen row
   * needs, without reading every login's folder for each row.
   */
  function getNamedLoginUsage(id: string): ClaudeUsageSnapshot | null {
    const profile = getOpenCodeProfile(options.getDataDir(), id);
    return profile === undefined ? null : getNamedUsage(getNamedLogins([profile])[0]);
  }

  return {
    getAccounts,
    readAccounts,
    readStoreUsageCredentials,
    noteRefusal,
    getStoreChatGptUsage,
    listRefusals,
    getNamedLoginUsage,
    refreshAll: async (refreshOptions: { maxAgeMs?: number; signal?: AbortSignal }) => {
      await Promise.all(getNamedPollers().map((poller) => poller.refreshAll(refreshOptions)));
    },
    markAllStale: (reason: string) => {
      for (const poller of getNamedPollers()) poller.markAllStale(reason);
    },
  };
}
