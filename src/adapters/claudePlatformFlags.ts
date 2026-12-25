import type { SessionKey } from '../sessionKey';
import { checkIsTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { addAgentBinDirToPath, getAgentEnvironment } from '../utils/agentEnvironment';
import { getClaudeLocalSettingsRoot, getClaudeManagedSettingsDir, getClaudeSettingsFilePaths, getLocalSettingsRootProbe } from '../utils/claudeAutoCompactWindow';
import { resolveHomeClaudeDir } from '../utils/claudeProfiles';

/**
 * @description Claude Code flags a session needs because of its conversation's
 * platform. Outside Telegram (Jira connector plan J2b R1, J3b R7):
 *
 *  - `--setting-sources project,local` — the session does not load the
 *    operator's personal Claude setup as USER config: no user-level `CLAUDE.md`
 *    (personal instructions, which may point at the operator's own
 *    credentials), no user settings, no user hooks, no user skills. Probed on
 *    Claude Code 2.1.287: the user memory, the user `model` setting and the user
 *    skills are gone while the subscription login still works. Project memory
 *    still loads from the working folder AND every parent folder, as in any
 *    Claude Code session — the operator chooses the folder. For a folder under
 *    HOME that walk reads `~/.claude/CLAUDE.md` back in (probed: present under
 *    HOME, absent in /tmp).
 *  - `--disallowedTools AskUserQuestion` — a tracker has no surface for a native
 *    question, and a pending one holds every wake-up, so the request would hang
 *    with no alert; the agent asks through `answer_request` kind `question`.
 *
 * `--disallowedTools` takes SEVERAL values, so it comes last and a caller must
 * place these flags right before another option — a positional argument after
 * them would be read as a second tool name.
 */
export function getClaudePlatformFlags(key: SessionKey): string[] {
  if (checkLoadsUserClaudeSettings(key)) return [];
  return ['--setting-sources', 'project,local', '--disallowedTools', 'AskUserQuestion'];
}

/** @description Whether a session of `key`'s platform loads the user's own Claude settings: only a Telegram topic's (see above). */
export function checkLoadsUserClaudeSettings(key: SessionKey): boolean {
  return checkIsTelegramKey(key);
}

/** @description The settings files a launch of `key`'s conversation in `workDir` under `configDir` (`null`: the default account) reads, missing ones included. */
export function getClaudeLaunchSettingsFilePaths(key: SessionKey, workDir: string, configDir: string | null): string[] {
  return getClaudeSettingsFilePaths({
    userConfigDir: checkLoadsUserClaudeSettings(key) ? configDir ?? process.env.CLAUDE_CONFIG_DIR ?? resolveHomeClaudeDir() : null,
    workDir,
    localSettingsRoot: getClaudeLocalSettingsRoot(workDir, getLocalSettingsRootProbe()),
    managedSettingsDir: getClaudeManagedSettingsDir(),
  });
}

/**
 * @description The environment a session starts with because of its platform:
 * outside Telegram only the agent allowlist (R32 — never the instance's own
 * variables, its tracker token among them), with the tool folder of the connector's `agentBinaries` first on
 * its PATH; `null` — a Telegram topic's wrapper
 * keeps `env -u ANTHROPIC_API_KEY` (and the bot's own secrets) and inherits the
 * tmux session environment: the bot's own without its secrets on the default
 * server, the minimal server environment of `getTmuxExecEnv` on a private one
 * (every instance that serves Jira).
 */
export function getClaudePlatformEnvironment(key: SessionKey): Record<string, string> | null {
  return checkIsTelegramKey(key) ? null : addAgentBinDirToPath(getAgentEnvironment());
}
