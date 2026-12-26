/**
 * @description The variables of a machine that decide what Claude Code signs in with AHEAD of the sign-in kept in an account's folder —
 * the ONE list, for every process that must run on that account and nothing else — and which of them wins when they stay.
 *
 * Two rules (TGC-138):
 *   - a NAMED account (a folder of its own) runs on its own sign-in: its sessions, its sign-in and its status probe start without
 *     them ({@link listClaudeSignInUnsetNames});
 *   - the main account (`~/.claude`) keeps them: they are how a person sends Claude Code through a gateway or a cloud provider on
 *     purpose. There the machine's setting wins, and the bot says so ({@link findClaudeMachineSignIn}). `ANTHROPIC_API_KEY` alone is
 *     dropped for it too, as ever: the bot never lets a metered key pay in place of the subscription.
 *
 * The order is Claude Code's own (code.claude.com/docs/en/authentication, «Authentication precedence»), measured on 2.1.358.
 */

import * as fs from 'fs';
import * as path from 'path';

/** The switches that send Claude Code to a cloud provider (code.claude.com/docs/en/env-vars, `CLAUDE_CODE_USE_*`). */
const claudeCloudSwitchNames = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
] as const;

/** The metered key: dropped for every account, the main one included. */
export const claudeMeteredKeyVariableName = 'ANTHROPIC_API_KEY';

/** Extra request headers, one `Name: value` per line: an `Authorization` line there replaces the account's token. */
const customHeadersVariableName = 'ANTHROPIC_CUSTOM_HEADERS';
const federationRuleVariableName = 'ANTHROPIC_FEDERATION_RULE_ID';
const federationOrganizationVariableName = 'ANTHROPIC_ORGANIZATION_ID';

/**
 * Every variable Claude Code ranks above the sign-in in an account's folder, in its order. A process that must run on that sign-in
 * alone (a named account's session, a server that starts Claude Code itself) starts without all of them.
 */
export const claudeSignInOverrideNames: readonly string[] = [
  ...claudeCloudSwitchNames,
  'ANTHROPIC_AUTH_TOKEN',
  claudeMeteredKeyVariableName,
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_PROFILE',
  federationRuleVariableName,
];

/**
 * With it set, `claude auth login` signs in with this token at once instead of opening a sign-in page: a new account would get the
 * machine's login. It decides nothing after that.
 */
const signInTokenVariableName = 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN';

/** Where the API answers: a gateway's address, or a proxy's. */
export const claudeBaseUrlVariableName = 'ANTHROPIC_BASE_URL';

/**
 * What belongs to a gateway or a cloud provider beside its credential: where it answers and what its models are called. Left behind
 * without the credential, the address would be sent the account's OWN sign-in, and the names mean nothing to Anthropic.
 */
const gatewayCompanionNames = [
  claudeBaseUrlVariableName,
  customHeadersVariableName,
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
] as const;

const credentialHeaderNames: ReadonlySet<string> = new Set(['authorization', 'x-api-key']);
const enabledSwitchValues: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on']);

type Environment = Readonly<Record<string, string | undefined>>;

function checkIsSet(environment: Environment, name: string): boolean {
  return (environment[name] ?? '').trim() !== '';
}

function checkIsSwitchedOn(environment: Environment, name: string): boolean {
  return enabledSwitchValues.has((environment[name] ?? '').trim().toLowerCase());
}

function checkHasCredentialHeader(environment: Environment): boolean {
  return (environment[customHeadersVariableName] ?? '').split('\n').some((line) => credentialHeaderNames.has(line.split(':', 1)[0].trim().toLowerCase()));
}

/** Whether `name`, one of {@link claudeSignInOverrideNames}, is in force in `environment`: a switch that is on, a federation rule with its organization, any other one set. */
function checkIsOverrideInForce(environment: Environment, name: string): boolean {
  if ((claudeCloudSwitchNames as readonly string[]).includes(name)) return checkIsSwitchedOn(environment, name);
  if (name === federationRuleVariableName) return checkIsSet(environment, name) && checkIsSet(environment, federationOrganizationVariableName);
  return checkIsSet(environment, name);
}

/** @description The variable of `environment` Claude Code signs in with instead of the account's own sign-in; `null` when that sign-in is used. */
export function findClaudeSignInOverride(environment: Environment): string | null {
  const override = claudeSignInOverrideNames.find((name) => checkIsOverrideInForce(environment, name));
  if (override !== undefined) return override;
  return checkHasCredentialHeader(environment) ? customHeadersVariableName : null;
}

/** Whether `environment` sends Claude Code to another service than Anthropic's own, with a credential for it. */
function checkIsThroughGateway(environment: Environment): boolean {
  if (claudeCloudSwitchNames.some((name) => checkIsSwitchedOn(environment, name))) return true;
  return checkIsSet(environment, claudeBaseUrlVariableName) && findClaudeSignInOverride(environment) !== null;
}

/**
 * A named account's: everything that replaces its sign-in, and the rest of a gateway's or a cloud provider's settings when
 * `environment` holds a credential for one. A proxy that only passes the sign-in on (an address and no credential), plain headers and
 * a chosen model stay.
 */
function listNamedAccountUnsetNames(environment: Environment): string[] {
  const names = [...claudeSignInOverrideNames, signInTokenVariableName];
  if (checkIsThroughGateway(environment)) names.push(...gatewayCompanionNames);
  else if (checkHasCredentialHeader(environment)) names.push(customHeadersVariableName);
  return names;
}

/**
 * @description The variables a Claude Code process of the account starts without: the metered key for the main account (`configDir` is
 * `null`), everything that replaces its own sign-in for a named one. `environment` is what the process would inherit.
 */
export function listClaudeSignInUnsetNames(configDir: string | null, environment: Environment): string[] {
  return configDir === null ? [claudeMeteredKeyVariableName] : listNamedAccountUnsetNames(environment);
}

/** @description What an agent that starts a worker on a named account leaves out of its environment: the names above that `environment` really holds. */
export function listClaudeSignInNamesToUnset(environment: Environment): string[] {
  return listNamedAccountUnsetNames(environment).filter((name) => environment[name] !== undefined);
}

/** The setting that signs an account in instead of its own sign-in, and where it stands. */
export interface ClaudeMachineSignIn {
  variable: string;
  place: 'environment' | 'settings';
}

/** The `env` block of the `settings.json` Claude Code reads in `claudeDir`; empty when there is none or it cannot be read. */
function readClaudeSettingsEnvironment(claudeDir: string): Environment {
  let settings: unknown;
  try {
    settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
  if (settings === null || typeof settings !== 'object' || !('env' in settings)) return {};
  const { env } = settings;
  if (env === null || typeof env !== 'object') return {};
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, typeof value === 'string' ? value : JSON.stringify(value)]));
}

/**
 * @description The machine's setting an account's sessions sign in with instead of the account's own sign-in, `null` when they use that
 * sign-in. Claude Code's `settings.json` (a named account's folder links to the one of `homeClaudeDir`, `~/.claude`) wins over the
 * environment, for a named account too: nothing the bot starts a process with takes it away. `environment` is what a session inherits.
 */
export function findClaudeMachineSignIn(input: { configDir: string | null; homeClaudeDir: string; environment: Environment }): ClaudeMachineSignIn | null {
  const inSettings = findClaudeSignInOverride(readClaudeSettingsEnvironment(input.configDir ?? input.homeClaudeDir));
  if (inSettings !== null) return { variable: inSettings, place: 'settings' };
  const inherited = { ...input.environment };
  for (const name of listClaudeSignInUnsetNames(input.configDir, inherited)) delete inherited[name];
  const inEnvironment = findClaudeSignInOverride(inherited);
  return inEnvironment === null ? null : { variable: inEnvironment, place: 'environment' };
}
