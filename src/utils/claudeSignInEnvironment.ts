/**
 * @description What decides which sign-in Claude Code uses, and where that sign-in is sent, AHEAD of the sign-in kept in an account's
 * folder: the ONE list of these variables, for every process that must run on that account and nothing else.
 *
 * One rule (TGC-138): a NAMED account (a folder of its own) runs on its own sign-in, and that sign-in never goes to a foreign address.
 *   - its processes start without these variables ({@link claudeNamedAccountUnsetNames}), whatever the machine holds: the list is
 *     constant, so nothing depends on the bot having seen the variable;
 *   - Claude Code's settings files are outranked by the settings of its launch (`claudeAccountSettings.ts`).
 *
 * The main account (`~/.claude`) keeps them: they are how a person sends Claude Code through a gateway or a cloud provider on purpose.
 * There the machine's setting wins, and the bot says so. `ANTHROPIC_API_KEY` alone is dropped for it, so that a metered key never pays in
 * place of the subscription — unless a foreign address stands beside it ({@link checkIsForeignClaudeAddress}) and it is no key of
 * Anthropic's: it is then that address's own, and without it the account's token would be sent there.
 *
 * The order is Claude Code's own (code.claude.com/docs/en/authentication, «Authentication precedence»), measured on 2.1.358.
 *
 * No imports: the connector guards load this module before any env file is read.
 */

/** The switches that send Claude Code to a cloud provider (code.claude.com/docs/en/env-vars, `CLAUDE_CODE_USE_*`). */
const claudeCloudSwitchNames = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
] as const;

/** The metered key: the one variable the main account may lose too. */
export const meteredKeyVariableName = 'ANTHROPIC_API_KEY';

/** What every key of Anthropic's own begins with: beside a proxy's address it still pays by the request. */
const ownKeyPrefix = 'sk-ant-';

/** Extra request headers, one `Name: value` per line: an `Authorization` line there replaces the account's token. */
const customHeadersVariableName = 'ANTHROPIC_CUSTOM_HEADERS';
const federationRuleVariableName = 'ANTHROPIC_FEDERATION_RULE_ID';
const federationOrganizationVariableName = 'ANTHROPIC_ORGANIZATION_ID';

/** The setting (a settings file's own key, no variable) that names a command printing an API key. */
export const claudeApiKeyHelperName = 'apiKeyHelper';

/** Everything Claude Code ranks above the sign-in in an account's folder, in its order. */
const rankedOverrideNames: readonly string[] = [
  ...claudeCloudSwitchNames,
  'ANTHROPIC_AUTH_TOKEN',
  meteredKeyVariableName,
  claudeApiKeyHelperName,
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_PROFILE',
  federationRuleVariableName,
];

/**
 * Every VARIABLE Claude Code ranks above the sign-in in an account's folder. A process that must run on that sign-in alone (a named
 * account's session, a server that starts Claude Code itself) starts without all of them.
 */
export const claudeSignInOverrideNames: readonly string[] = rankedOverrideNames.filter((name) => name !== claudeApiKeyHelperName);

/**
 * With it set, `claude auth login` signs in with this token at once instead of opening a sign-in page: a new account would get the
 * machine's login. It decides nothing after that.
 */
const signInTokenVariableName = 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN';

/** Where the API answers: a gateway's address, or a proxy's. */
export const claudeBaseUrlVariableName = 'ANTHROPIC_BASE_URL';

/** Anthropic's own address, the only one a named account's sign-in is sent to. */
export const claudeOwnAddress = 'https://api.anthropic.com';

/** @description What every process of a named account starts without: what replaces its sign-in, where it would be sent, the headers meant for that address. */
export const claudeNamedAccountUnsetNames: readonly string[] = [
  ...claudeSignInOverrideNames,
  signInTokenVariableName,
  claudeBaseUrlVariableName,
  customHeadersVariableName,
];

/** What a gateway or a cloud provider calls its models: names that mean nothing to Anthropic. */
export const claudeGatewayModelNames: readonly string[] = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
];

const credentialHeaderNames: ReadonlySet<string> = new Set(['authorization', 'x-api-key']);
const enabledSwitchValues: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on']);

/** Variables by name; the settings files' share holds {@link claudeApiKeyHelperName} beside them. */
export type ClaudeSettingValues = Readonly<Record<string, string | undefined>>;

export function checkIsClaudeSettingSet(values: ClaudeSettingValues, name: string): boolean {
  return (values[name] ?? '').trim() !== '';
}

function checkIsSwitchedOn(values: ClaudeSettingValues, name: string): boolean {
  return enabledSwitchValues.has((values[name] ?? '').trim().toLowerCase());
}

function checkHasCredentialHeader(values: ClaudeSettingValues): boolean {
  return (values[customHeadersVariableName] ?? '').split('\n').some((line) => credentialHeaderNames.has(line.split(':', 1)[0].trim().toLowerCase()));
}

/** Whether `name`, one of {@link rankedOverrideNames}, is in force in `values`: a switch that is on, a federation rule with its organization, any other one set. */
function checkIsOverrideInForce(values: ClaudeSettingValues, name: string): boolean {
  if ((claudeCloudSwitchNames as readonly string[]).includes(name)) return checkIsSwitchedOn(values, name);
  if (name === federationRuleVariableName) return checkIsClaudeSettingSet(values, name) && checkIsClaudeSettingSet(values, federationOrganizationVariableName);
  return checkIsClaudeSettingSet(values, name);
}

/** @description The variable of `values` Claude Code signs in with instead of the account's own sign-in; `null` when that sign-in is used. */
export function findClaudeSignInOverride(values: ClaudeSettingValues): string | null {
  const override = rankedOverrideNames.find((name) => checkIsOverrideInForce(values, name));
  if (override !== undefined) return override;
  return checkHasCredentialHeader(values) ? customHeadersVariableName : null;
}

/** @description Whether `values` send Claude Code to another service than Anthropic's own, with a credential for it (a proxy that only passes the sign-in on is none). */
export function checkIsClaudeThroughGateway(values: ClaudeSettingValues): boolean {
  if (claudeCloudSwitchNames.some((name) => checkIsSwitchedOn(values, name))) return true;
  return checkIsForeignClaudeAddress(values[claudeBaseUrlVariableName]) && findClaudeSignInOverride(values) !== null;
}

/** @description Whether `address`, an `ANTHROPIC_BASE_URL`, is set and is not Anthropic's own. */
export function checkIsForeignClaudeAddress(address: string | null | undefined): boolean {
  const trimmed = (address ?? '').trim();
  return trimmed !== '' && trimmed !== claudeOwnAddress && !trimmed.startsWith(`${claudeOwnAddress}/`);
}

/**
 * @description Whether the main account starts without the metered key of `environment`: a key of Anthropic's own, no key in sight (the agent
 * that starts a worker may hold one the bot does not see), or no foreign address the key could belong to. `settingsAddress` is the `ANTHROPIC_BASE_URL` of Claude Code's settings files (`null`: none sets it), which
 * outranks the environment's.
 */
export function checkIsMeteredKeyLeftOut(environment: ClaudeSettingValues, settingsAddress: string | null): boolean {
  const key = (environment[meteredKeyVariableName] ?? '').trim();
  if (key === '' || key.startsWith(ownKeyPrefix)) return true;
  return !checkIsForeignClaudeAddress(settingsAddress ?? environment[claudeBaseUrlVariableName]);
}

/** @description `environment` without the metered key the main account must not pay with ({@link checkIsMeteredKeyLeftOut}). */
export function getMainAccountEnvironment(environment: ClaudeSettingValues, settingsAddress: string | null): Record<string, string | undefined> {
  if (!checkIsMeteredKeyLeftOut(environment, settingsAddress)) return { ...environment };
  const { [meteredKeyVariableName]: _meteredKey, ...rest } = environment;
  return rest;
}

/**
 * @description {@link getMainAccountEnvironment} as a line of the shell script that starts Claude Code: decided there, on the environment
 * the process really has. `quote` is the script's own quoting.
 */
export function buildMainAccountKeyLine(settingsAddress: string | null, quote: (text: string) => string): string {
  const address = settingsAddress === null ? `"\${${claudeBaseUrlVariableName}:-}"` : quote(settingsAddress);
  const unsetForOwnAddress = `case ${address} in ''|${quote(claudeOwnAddress)}|${quote(`${claudeOwnAddress}/`)}*) unset ${meteredKeyVariableName};; esac`;
  return `${unsetForOwnAddress}; case "\${${meteredKeyVariableName}:-}" in ${ownKeyPrefix}*) unset ${meteredKeyVariableName};; esac`;
}
