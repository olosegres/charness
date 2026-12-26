/**
 * @description How the server of a Claude Agent account starts Claude Code: through a launcher of the bot's in the account's store
 * (`OPENCODE_CLAUDE_PATH`), which puts the process on that account's Claude folder and on nothing else.
 *
 * OpenCode hands its own environment on to Claude Code and adds what any config names, a project's `opencode.json` included: another
 * address, a key, another folder. The launcher runs last, so none of that can put another payer in front of the subscription. It is
 * read at every start of a process, so another Claude account chosen while the server works holds from the next process on.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { writeTextFileAtomically } from '../configDirFile';
import { readLinkedClaudeAccount } from '../utils/claudeAgentAccounts';
import { checkClaudeProfileDirExists, claudeConfigDirVariableName, defaultClaudeProfileName, repairClaudeProfileFolderForLaunch, resolveClaudeProfileDir } from '../utils/claudeProfiles';
import { checkIsClaudeThroughGateway, claudeGatewayModelNames, claudeNamedAccountUnsetNames } from '../utils/claudeSignInEnvironment';
import { getClaudeBinary } from '../utils/resolveBinary';
import { shellSingleQuote } from '../utils/tmuxExec';
import type { OpenCodeV2Store } from './storePaths';

/** Where the server looks for Claude Code instead of its `PATH`. */
export const openCodeClaudePathVariableName = 'OPENCODE_CLAUDE_PATH';
const launcherFileName = 'claude';
const launcherFileMode = 0o700;

/** The Claude account a Claude Agent account runs on, as a process is started on it. */
export interface ClaudeAgentTarget {
  /** Its folder; `null` = the main account, `~/.claude`. */
  configDir: string | null;
  claudePath: string;
}

export interface ClaudeAgentLaunch {
  launcherPath: string;
  launcher: string;
  /** The folder the server's config names for the provider. */
  configDir: string;
  /** What the server's own environment is left without. */
  unsetNames: readonly string[];
}

/**
 * @description The Claude account behind the Claude Agent login at `dataHome`, its folder put in order as before every launch under it;
 * `null` when none was chosen or it is gone.
 */
export function readClaudeAgentTarget(dataDirectory: string, dataHome: string): ClaudeAgentTarget | null {
  const name = readLinkedClaudeAccount(dataHome);
  if (name === null) return null;
  if (name === defaultClaudeProfileName) return { configDir: null, claudePath: getClaudeBinary() };
  const configDir = resolveClaudeProfileDir(dataDirectory, name);
  if (configDir === null || !checkClaudeProfileDirExists(dataDirectory, name)) return null;
  repairClaudeProfileFolderForLaunch({ dataDir: dataDirectory, configDir });
  return { configDir, claudePath: getClaudeBinary() };
}

/**
 * What a process on the account starts without: everything Claude Code ranks above the folder's sign-in or sends it elsewhere with, for
 * the main account too (only its subscription may pay here), and a gateway's names of the models when the machine uses one.
 */
function listUnsetNames(env: NodeJS.ProcessEnv): string[] {
  return [...claudeNamedAccountUnsetNames, ...(checkIsClaudeThroughGateway(env) ? claudeGatewayModelNames : [])];
}

function buildLauncher(target: ClaudeAgentTarget | null, unsetNames: readonly string[], mainConfigDir: string | undefined): string {
  if (target === null) return '#!/bin/sh\necho "No Claude account is chosen for this OpenCode account." >&2\nexit 1\n';
  const configDir = target.configDir ?? mainConfigDir;
  return [
    '#!/bin/sh',
    '# Written by the bot at every start of the server.',
    `unset ${unsetNames.join(' ')}`,
    configDir === undefined ? `unset ${claudeConfigDirVariableName}` : `export ${claudeConfigDirVariableName}=${shellSingleQuote(configDir)}`,
    `exec ${shellSingleQuote(target.claudePath)} "$@"`,
    '',
  ].join('\n');
}

/** @description What the server of `store` needs to run Claude Code on `target` alone; with none, no process starts. `env` is the bot's. */
export function planClaudeAgentLaunch(store: Pick<OpenCodeV2Store, 'root'>, target: ClaudeAgentTarget | null, env: NodeJS.ProcessEnv): ClaudeAgentLaunch {
  const mainConfigDir = env[claudeConfigDirVariableName] || undefined;
  const unsetNames = listUnsetNames(env);
  return {
    launcherPath: path.join(store.root, launcherFileName),
    launcher: buildLauncher(target, unsetNames, mainConfigDir),
    // Named for the main account too: a config of the person's or of a project may name another folder. OpenCode takes `~/.claude` for «none named».
    configDir: target?.configDir ?? mainConfigDir ?? path.join(env.HOME || os.homedir(), '.claude'),
    unsetNames: target?.configDir == null ? unsetNames : [...unsetNames, claudeConfigDirVariableName],
  };
}

/** @description Writes the launcher; the next process OpenCode starts goes through it. */
export function installClaudeAgentLauncher({ launcherPath, launcher }: ClaudeAgentLaunch): void {
  writeTextFileAtomically(launcherPath, launcher, launcherFileMode);
}
