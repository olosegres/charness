/**
 * @description How a Claude process reads the API key pasted for an API account (`utils/claudeProfiles.ts`: the key
 * file in the profile's own directory): an `apiKeyHelper` that prints the file, riding that profile's `--settings`
 * only (`claudeAccountSettings.ts`: a launch, a `claude auth status` probe, an agent's worker).
 * The helper names the file, never the key. Apart from `claudeProfiles.ts` so the connector guards, which load that
 * module before any env file is read, never load the shell-quoting one.
 */

import { resolveClaudeProfileApiKeyFile } from './claudeProfiles';
import { shellSingleQuote } from './tmuxExec';

/**
 * The claude flag every settings the bot hands a Claude process ride on: an account's inline ones and the launch settings file
 * (`claudeCompactHook.ts`), whose name the adapter reads back at spawn and from a wrapper at adopt (`jsonStreamHost.ts`).
 */
export const claudeSettingsFlag = '--settings';

/** The `apiKeyHelper` command: print the key file (the CLI runs it through `/bin/sh` and trims the output). */
export function buildClaudeApiKeyHelperCommand(configDir: string): string {
  return `cat ${shellSingleQuote(resolveClaudeProfileApiKeyFile(configDir))}`;
}

/** The settings fragment that makes the CLI read the profile's pasted key: `{ apiKeyHelper }`. */
export function buildClaudeApiKeyHelperSettings(configDir: string): { apiKeyHelper: string } {
  return { apiKeyHelper: buildClaudeApiKeyHelperCommand(configDir) };
}
