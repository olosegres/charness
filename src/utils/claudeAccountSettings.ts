/**
 * @description Claude Code's settings FILES against an account's own sign-in (TGC-138; the environment's half is
 * `claudeSignInEnvironment.ts`). A file can set the same variables in its `env` block, and an `apiKeyHelper`: the user's `settings.json`
 * (a named account's folder links to it), a project's, its local one and the managed ones.
 *
 *   - A NAMED account: the settings of its launch (`--settings`) outrank every one of them but the managed ones, so they pin the address to
 *     Anthropic's own and empty what a file sets ({@link buildClaudeAccountSettings}): its sessions, its status probe, the workers an
 *     agent starts on it. The address is written out ALWAYS: Claude Code reads a changed settings file while it runs, and would send the
 *     account's token to an address added there.
 *   - What nothing of ours outranks is said on the account's screens ({@link findClaudeMachineSignIn}): any of it for the main account,
 *     which keeps the machine's settings, the managed ones for a named account.
 *
 * All of it measured on 2.1.358 with made-up tokens and a local stand-in for a gateway.
 */

import * as fs from 'fs';
import * as path from 'path';
import { isInside } from '../runnerUtility/homeFolders';
import { checkIsRecord } from './checkIsRecord';
import { buildClaudeApiKeyHelperSettings, claudeSettingsFlag } from './claudeApiKeyHelper';
import { getClaudeLocalSettingsRoot, getClaudeManagedSettingsDir, getClaudeSettingsFilePaths, getLocalSettingsRootProbe } from './claudeAutoCompactWindow';
import { checkHasClaudeProfileApiKey, claudeConfigDirVariableName, getClaudeAuthCommandEnvironment, resolveHomeClaudeDir } from './claudeProfiles';
import {
  checkIsClaudeSettingSet,
  checkIsClaudeThroughGateway,
  checkIsForeignClaudeAddress,
  claudeApiKeyHelperName,
  claudeBaseUrlVariableName,
  claudeGatewayModelNames,
  claudeNamedAccountUnsetNames,
  claudeOwnAddress,
  findClaudeSignInOverride,
  getMainAccountEnvironment,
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
 * @description What a process of the named account in `configDir` is started with in its `--settings`: Anthropic's own address, and emptied
 * whatever else a settings file sets over the account's sign-in; the key helper of an account that holds a pasted key. Only what is really
 * set is emptied, since the agent's own commands inherit it: an empty `ANTHROPIC_API_KEY` hides the one of a project's own `.env`.
 * `environment` is the machine's: the bot takes these variables out of it, except for a worker an agent starts by itself
 * (`isEnvironmentInherited`), whose settings empty those too. The names of a gateway's models go with the gateway, wherever each stands.
 */
export function buildClaudeAccountSettings(input: {
  configDir: string;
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
  if (checkHasClaudeProfileApiKey(input.configDir)) return { env, ...buildClaudeApiKeyHelperSettings(input.configDir) };
  return checkIsClaudeSettingSet(inFiles, claudeApiKeyHelperName) ? { env, [claudeApiKeyHelperName]: '' } : { env };
}

/** @description The account a session is launched on, with its settings ({@link buildClaudeAccountSettings}); `null` for the main one, which keeps the machine's. */
export function buildClaudeLaunchAccount(configDir: string | null, sources: readonly ClaudeSettingsSource[], environment: ClaudeSettingValues): ClaudeLaunchAccount | null {
  return configDir === null ? null : { configDir, settings: buildClaudeAccountSettings({ configDir, sources, environment, isEnvironmentInherited: false }) };
}

/**
 * @description The setting that wins over the account's own sign-in, `null` when its sessions use that sign-in. The main account
 * (`configDir` is `null`): any of the environment's or of the settings files'. A named one: a managed setting alone, its address too, for
 * the account's sign-in would be sent there. `environment` is what a session inherits.
 */
export function findClaudeMachineSignIn(input: { configDir: string | null; sources: readonly ClaudeSettingsSource[]; environment: ClaudeSettingValues }): ClaudeMachineSignIn | null {
  const isMain = input.configDir === null;
  const sources = isMain ? input.sources : input.sources.filter(({ isManaged }) => isManaged);
  const inFiles = mergeSettingValues(sources);
  const environment = isMain ? getMainAccountEnvironment(input.environment, readClaudeSettingsAddress(sources)) : {};
  const isSignInSentAway = !isMain && checkIsForeignClaudeAddress(inFiles[claudeBaseUrlVariableName]);
  const variable = findClaudeSignInOverride({ ...environment, ...inFiles }) ?? (isSignInSentAway ? claudeBaseUrlVariableName : null);
  if (variable === null) return null;
  return { variable, filePath: sources.filter(({ values }) => values[variable] !== undefined).at(-1)?.filePath ?? null };
}

/**
 * @description The settings an agent starts a worker with on the account in `configDir`; `null` for the main one, whose worker runs as the
 * machine is set up. `workDir` is the agent's folder (`null`: not known), `environment` what the worker inherits. The agent passes them
 * inline, never as a file in the data dir: a process with such a file is taken for a conversation of the bot's own (`accountLoad/`).
 */
export function buildClaudeWorkerSettings(configDir: string | null, input: { workDir: string | null; environment: ClaudeSettingValues }): ClaudeAccountSettings | null {
  if (configDir === null) return null;
  const sources = readClaudeSettingsSources({ userConfigDir: configDir, workDir: input.workDir });
  return buildClaudeAccountSettings({ configDir, sources, environment: input.environment, isEnvironmentInherited: true });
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
