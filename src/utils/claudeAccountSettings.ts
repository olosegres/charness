/**
 * @description Claude Code's settings FILES against an account's own sign-in (TGC-138; the environment's half is
 * `claudeSignInEnvironment.ts`). A file can set the same variables in its `env` block, and an `apiKeyHelper`: the user's `settings.json`
 * (a named account's folder links to it), a project's, its local one and the managed ones.
 *
 *   - A NAMED account: the settings of its launch (`--settings`) outrank every one of them but the managed ones, so they pin the address to
 *     Anthropic's own and empty what a file sets ({@link buildClaudeAccountSettings}): its sessions, its status probe, the workers an
 *     agent starts on it. The address is written out ALWAYS: Claude Code reads a changed settings file while it runs, and would send the
 *     account's token to an address added there.
 *   - The screens say ({@link findClaudeMachineSignIn}) what nothing of ours outranks: any of it for the main account, which keeps the
 *     machine's settings, the managed ones for a named account; and that a named account goes around a foreign address.
 *
 * All of it measured on 2.1.358 with made-up tokens and a local stand-in for a gateway.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isInside } from '../runnerUtility/homeFolders';
import { checkIsRecord } from './checkIsRecord';
import { buildClaudeApiKeyHelperSettings, claudeSettingsFlag } from './claudeApiKeyHelper';
import { readClaudeLoginStamp } from './claudeAuthRefusal';
import { getClaudeLocalSettingsRoot, getClaudeManagedSettingsDir, getClaudeSettingsFilePaths, getLocalSettingsRootProbe } from './claudeAutoCompactWindow';
import { checkHasClaudeProfileApiKey, claudeConfigDirVariableName, getClaudeAuthCommandEnvironment, resolveHomeClaudeDir } from './claudeProfiles';
import {
  checkIsClaudeSettingSet,
  checkIsClaudeThroughGateway,
  checkIsForeignClaudeAddress,
  checkIsMeteredKeyLeftOut,
  claudeApiKeyHelperName,
  claudeBaseUrlVariableName,
  claudeGatewayModelNames,
  claudeNamedAccountUnsetNames,
  claudeOwnAddress,
  findClaudeSignInOverride,
  getMainAccountEnvironment,
  meteredKeyVariableName,
  type ClaudeSettingValues,
} from './claudeSignInEnvironment';

/** Claude Code takes this one from the user's and the managed settings only, never from a project's. */
const nameIgnoredInProjectFiles = 'CLAUDE_CODE_OAUTH_TOKEN';

/** One settings file: the variables of its `env` block, with its `apiKeyHelper` beside them. */
export interface ClaudeSettingsSource {
  filePath: string;
  /** An organization's managed settings: they outrank the settings of a launch too. */
  isManaged: boolean;
  values: ClaudeSettingValues;
}

/** The part of a named account's launch settings that keeps it on its own sign-in; `''` takes away what a settings file sets. */
export interface ClaudeAccountSettings {
  env: Record<string, string>;
  apiKeyHelper?: string;
}

/** A named account's launch: the folder its settings file is written into, and what keeps it on its own sign-in. */
export interface ClaudeLaunchAccount {
  configDir: string;
  settings: ClaudeAccountSettings;
}

/** The setting that wins over an account's own sign-in, and the file it stands in; `null`: the environment. */
export interface ClaudeMachineSignIn {
  variable: string;
  filePath: string | null;
  /** The other way round: `variable` holds a foreign address and this account goes straight to Anthropic, wherever the address stands. */
  isAddressBypassed?: true;
}

/** What an agent starts a worker with, besides the account's folder. */
export interface ClaudeWorkerLaunch {
  /** Variables of the agent's own environment the worker must not get. */
  unsetEnv: readonly string[];
  /** Its `--settings`; `null`: none. */
  settings: ClaudeAccountSettings | null;
}

/** @description The folder of the user settings an account's processes read: its own (which links to the main one's), or the main account's. */
export function getClaudeUserSettingsDir(configDir: string | null): string {
  return configDir ?? process.env[claudeConfigDirVariableName] ?? resolveHomeClaudeDir();
}

/** What one settings file sets; nothing when it is missing or no JSON object. */
function readSettingValues(filePath: string): ClaudeSettingValues {
  let settings: unknown;
  try {
    settings = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
  if (!checkIsRecord(settings)) return {};
  const variables = checkIsRecord(settings.env) ? settings.env : {};
  const helper = settings[claudeApiKeyHelperName];
  return Object.fromEntries([
    ...Object.entries(variables).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)]),
    ...(typeof helper === 'string' ? [[claudeApiKeyHelperName, helper]] : []),
  ]);
}

/**
 * @description The settings files a Claude Code process reads, in its order (a later one wins): the user's in `userConfigDir` (`null`: it
 * loads none), those of the project it works in (`workDir`; `null`: not known), the managed ones.
 */
export function readClaudeSettingsSources(
  { userConfigDir, workDir }: { userConfigDir: string | null; workDir: string | null },
  managedSettingsDir: string = getClaudeManagedSettingsDir(),
): ClaudeSettingsSource[] {
  const localSettingsRoot = workDir === null ? null : getClaudeLocalSettingsRoot(workDir, getLocalSettingsRootProbe());
  return getClaudeSettingsFilePaths({ userConfigDir, workDir, localSettingsRoot, managedSettingsDir }).map((filePath) => {
    const isManaged = isInside(managedSettingsDir, filePath);
    const { [nameIgnoredInProjectFiles]: userOnlyValue, ...values } = readSettingValues(filePath);
    const isProjects = !isManaged && path.dirname(filePath) !== userConfigDir;
    return { filePath, isManaged, values: isProjects || userOnlyValue === undefined ? values : { ...values, [nameIgnoredInProjectFiles]: userOnlyValue } };
  });
}

function mergeSettingValues(sources: readonly ClaudeSettingsSource[]): ClaudeSettingValues {
  return Object.assign({}, ...sources.map(({ values }) => values));
}

/** @description The `ANTHROPIC_BASE_URL` the settings files set, `null` when none does. */
export function readClaudeSettingsAddress(sources: readonly ClaudeSettingsSource[]): string | null {
  return mergeSettingValues(sources)[claudeBaseUrlVariableName] ?? null;
}

/**
 * @description Whether a session of the account in `configDir` (`null`: the main one) talks to another address than Anthropic's own, so what
 * Claude Code says of the models is not what runs there. A named account goes around every address but an administrator's.
 */
export function checkIsClaudeAtOtherAddress(input: { configDir: string | null; sources: readonly ClaudeSettingsSource[]; environment: ClaudeSettingValues }): boolean {
  if (input.configDir !== null) return checkIsForeignClaudeAddress(readClaudeSettingsAddress(input.sources.filter(({ isManaged }) => isManaged)));
  return checkIsForeignClaudeAddress(readClaudeSettingsAddress(input.sources) ?? input.environment[claudeBaseUrlVariableName]);
}

/**
 * @description What a process of the account in `configDir` (`null`: the main one) that must run on its own sign-in is started with in its
 * `--settings`: Anthropic's own address, and emptied whatever else a settings file sets over that sign-in; the key helper of an account
 * that holds a pasted key. Only what is really set is emptied, since the agent's own commands inherit it: an empty `ANTHROPIC_API_KEY`
 * hides the one of a project's own `.env`.
 * `environment` is the machine's: the bot takes these variables out of it, except for a worker an agent starts by itself
 * (`isEnvironmentInherited`), whose settings empty those too. The names of a gateway's models go with the gateway, wherever each stands.
 */
export function buildClaudeAccountSettings(input: {
  configDir: string | null;
  sources: readonly ClaudeSettingsSource[];
  environment: ClaudeSettingValues;
  isEnvironmentInherited: boolean;
}): ClaudeAccountSettings {
  const inFiles = mergeSettingValues(input.sources);
  const everywhere = { ...input.environment, ...inFiles };
  const signInValues = input.isEnvironmentInherited ? everywhere : inFiles;
  const emptiedNames = [
    ...claudeNamedAccountUnsetNames.filter((name) => name !== claudeBaseUrlVariableName && checkIsClaudeSettingSet(signInValues, name)),
    ...(checkIsClaudeThroughGateway(everywhere) ? claudeGatewayModelNames.filter((name) => checkIsClaudeSettingSet(everywhere, name)) : []),
  ];
  const env = { [claudeBaseUrlVariableName]: claudeOwnAddress, ...Object.fromEntries(emptiedNames.map((name) => [name, ''])) };
  if (input.configDir !== null && checkHasClaudeProfileApiKey(input.configDir)) return { env, ...buildClaudeApiKeyHelperSettings(input.configDir) };
  return checkIsClaudeSettingSet(inFiles, claudeApiKeyHelperName) ? { env, [claudeApiKeyHelperName]: '' } : { env };
}

/** @description The account a session is launched on, with its settings ({@link buildClaudeAccountSettings}); `null` for the main one, which keeps the machine's. */
export function buildClaudeLaunchAccount(configDir: string | null, sources: readonly ClaudeSettingsSource[], environment: ClaudeSettingValues): ClaudeLaunchAccount | null {
  return configDir === null ? null : { configDir, settings: buildClaudeAccountSettings({ configDir, sources, environment, isEnvironmentInherited: false }) };
}

/**
 * @description The setting that wins over the account's own sign-in, `null` when its sessions use that sign-in. The main account
 * (`configDir` is `null`): any of the environment's or of the settings files'. A named one: a managed setting alone, its address too, for
 * the account's sign-in would be sent there; without one, a foreign address it goes around. `environment` is what a session inherits.
 */
export function findClaudeMachineSignIn(input: { configDir: string | null; sources: readonly ClaudeSettingsSource[]; environment: ClaudeSettingValues }): ClaudeMachineSignIn | null {
  const isMain = input.configDir === null;
  const sources = isMain ? input.sources : input.sources.filter(({ isManaged }) => isManaged);
  const inFiles = mergeSettingValues(sources);
  const environment = isMain ? getMainAccountEnvironment(input.environment, readClaudeSettingsAddress(sources)) : {};
  const isSignInSentAway = !isMain && checkIsForeignClaudeAddress(inFiles[claudeBaseUrlVariableName]);
  const variable = findClaudeSignInOverride({ ...environment, ...inFiles }) ?? (isSignInSentAway ? claudeBaseUrlVariableName : null);
  if (variable === null) {
    const isAddressBypassed = !isMain && [input.environment, ...input.sources.map(({ values }) => values)].some((values) => checkIsForeignClaudeAddress(values[claudeBaseUrlVariableName]));
    return isAddressBypassed ? { variable: claudeBaseUrlVariableName, filePath: null, isAddressBypassed } : null;
  }
  return { variable, filePath: sources.filter(({ values }) => values[variable] !== undefined).at(-1)?.filePath ?? null };
}

/**
 * @description What an agent starts a worker with on the account in `configDir` (`null`: the main one). `askerConfigDir` is the folder of
 * the named account the agent itself runs on (`null`: the main one, or not on Claude), `workDir` its folder (`null`: not known),
 * `environment` what the worker inherits.
 *
 * The metered key is named whenever it must not pay for the worker, also when `environment` holds none: the agent may have one the bot
 * does not see. It stays for a main account that goes to the gateway the key belongs to ({@link checkIsMeteredKeyLeftOut}).
 *
 * The main account from an agent on the main one: as the machine is set up. From an agent on a named account the worker inherits that
 * account's folder, which is taken out, and an environment without a gateway's token: the main account's own sign-in is used, and it goes
 * to Anthropic. Settings files that sign the main account in themselves stay in force.
 *
 * The agent passes the settings inline, never as a file in the data dir: a process with such a file is taken for a conversation of the
 * bot's own (`accountLoad/`).
 */
export function buildClaudeWorkerLaunch(
  { configDir, askerConfigDir, workDir, environment }: { configDir: string | null; askerConfigDir: string | null; workDir: string | null; environment: ClaudeSettingValues },
  homeClaudeDir: string = resolveHomeClaudeDir(),
): ClaudeWorkerLaunch {
  const sources = readClaudeSettingsSources({ userConfigDir: configDir ?? homeClaudeDir, workDir });
  const isAsMachineIsSetUp = configDir === null && (askerConfigDir === null || findClaudeSignInOverride(mergeSettingValues(sources)) !== null);
  const isKeyLeftOut = !isAsMachineIsSetUp || checkIsMeteredKeyLeftOut(environment, readClaudeSettingsAddress(sources));
  return {
    unsetEnv: [
      ...(configDir === null && askerConfigDir !== null ? [claudeConfigDirVariableName] : []),
      ...(isKeyLeftOut ? [meteredKeyVariableName] : []),
    ],
    settings: isAsMachineIsSetUp ? null : buildClaudeAccountSettings({ configDir, sources, environment, isEnvironmentInherited: true }),
  };
}

/**
 * @description Whether a worker started on the main account by an agent on the named one in `askerConfigDir` (`null`: on the main one, or
 * not on Claude) would find no sign-in: the main account holds none of its own and no settings file gives it one. The environment's, which
 * signs in the main account's own sessions, is not in that agent's processes. macOS keeps a sign-in in the Keychain, where it is not seen
 * from here: never said there.
 */
export function checkIsMainAccountOutOfReach({ askerConfigDir, workDir }: { askerConfigDir: string | null; workDir: string | null }, homeDir: string = os.homedir()): boolean {
  if (askerConfigDir === null || process.platform === 'darwin' || readClaudeLoginStamp(null, homeDir) !== null) return false;
  return findClaudeSignInOverride(mergeSettingValues(readClaudeSettingsSources({ userConfigDir: resolveHomeClaudeDir(homeDir), workDir }))) === null;
}

/**
 * @description `claude auth status --json` of the account in `configDir` (`null`: the main one), seeing what its sessions see: the
 * arguments and the environment.
 */
export function getClaudeAuthStatusCommand(configDir: string | null): { args: string[]; environment: NodeJS.ProcessEnv } {
  const sources = readClaudeSettingsSources({ userConfigDir: getClaudeUserSettingsDir(configDir), workDir: null });
  const account = buildClaudeLaunchAccount(configDir, sources, {});
  const settingsArguments = account === null ? [] : [claudeSettingsFlag, JSON.stringify(account.settings)];
  return {
    args: [...settingsArguments, 'auth', 'status', '--json'],
    environment: getClaudeAuthCommandEnvironment(configDir, readClaudeSettingsAddress(sources)),
  };
}
