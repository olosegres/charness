/**
 * @description Whether a topic's Claude may be talking to something with model names of its own — an LLM gateway, a cloud provider —, so
 * that `/model` takes a name the bot does not know (`team-prod`). Claude Code hands such a name on as it is.
 *
 * What names the endpoint, measured on Claude Code 2.1.358 with `ANTHROPIC_BASE_URL` on a loopback server: the process's environment, and
 * over it the `env` block of the user, project and local settings and of `.claude.json`. Documented besides: managed settings (files, a
 * macOS profile, the ones claude.ai serves, a `policyHelper`'s output) and a gateway sign-in (`forceLoginGatewayUrl`).
 *
 * A name that works is never refused for what the bot cannot see: a source that is there and cannot be read counts as an endpoint.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { checkIsRecord } from './checkIsRecord';

/** The variables that send Claude Code's requests elsewhere (code.claude.com/docs/en/env-vars); a profile may name a base URL. */
const endpointVariableNames = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AWS_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_GOOGLE_CLOUD_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_UNIX_SOCKET',
  'ANTHROPIC_PROFILE',
] as const;
/** The switches onto a cloud provider or a gateway; off for an empty value and the ones of {@link offValues}. */
const endpointSwitchNames = [
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
] as const;
const offValues: ReadonlySet<string> = new Set(['', '0', 'false', 'no', 'off']);
const anthropicApiHost = 'api.anthropic.com';
/** Settings that lead to a gateway sign-in, or to settings a program computes at the start. */
const endpointSettingKeys = ['forceLoginGatewayUrl', 'policyHelper'] as const;
/** The settings claude.ai serves an organization, as Claude Code keeps them in its config folder. */
const servedSettingsFileName = 'remote-settings.json';
const globalConfigFileName = '.claude.json';
const macManagedPreferencesDir = '/Library/Managed Preferences';
const macManagedPreferencesFileName = 'com.anthropic.claudecode.plist';

function checkIsAnthropicApi(url: string): boolean {
  try {
    return new URL(url).hostname === anthropicApiHost;
  } catch {
    return false;
  }
}

/** Whether these variables — a process's, or a settings file's `env` — send Claude Code's requests past Anthropic's own API. */
export function checkNamesClaudeEndpoint(variables: Readonly<Record<string, unknown>>): boolean {
  const read = (name: string): string => String(variables[name] ?? '').trim();
  return endpointVariableNames.some((name) => read(name) !== '' && !checkIsAnthropicApi(read(name)))
    || endpointSwitchNames.some((name) => !offValues.has(read(name).toLowerCase()));
}

/** Whether a settings file leads past Anthropic's own API; one that is there and cannot be read may. */
function checkMayFileNameEndpoint(filePath: string): boolean {
  let settings: unknown;
  try {
    settings = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    return !(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'));
  }
  if (!checkIsRecord(settings)) return false;
  // The served settings may come wrapped in what the server says of them.
  return [settings, settings.settings].filter(checkIsRecord).some((layer) =>
    (checkIsRecord(layer.env) && checkNamesClaudeEndpoint(layer.env)) || endpointSettingKeys.some((name) => layer[name] !== undefined));
}

/** The files besides the settings layers: the ones in Claude Code's config folder (`null`: the default one) and a macOS profile. */
function getOtherConfigFilePaths(configDir: string | null, homeClaudeDir: string): string[] {
  return [
    configDir === null ? path.join(path.dirname(homeClaudeDir), globalConfigFileName) : path.join(configDir, globalConfigFileName),
    path.join(configDir ?? homeClaudeDir, servedSettingsFileName),
    ...(process.platform === 'darwin'
      ? [path.join(macManagedPreferencesDir, macManagedPreferencesFileName), path.join(macManagedPreferencesDir, os.userInfo().username, macManagedPreferencesFileName)]
      : []),
  ];
}

/**
 * @description Whether the Claude started with `environment` (`null`: it could not be read), these settings files and this config folder
 * (`null`: `homeClaudeDir`) may talk to an endpoint with model names of its own.
 */
export function checkMayClaudeTakeAnyModelName(input: {
  environment: Readonly<Record<string, string>> | null;
  settingsFilePaths: readonly string[];
  configDir: string | null;
  homeClaudeDir: string;
}): boolean {
  return input.environment === null
    || checkNamesClaudeEndpoint(input.environment)
    || [...input.settingsFilePaths, ...getOtherConfigFilePaths(input.configDir, input.homeClaudeDir)].some(checkMayFileNameEndpoint);
}
