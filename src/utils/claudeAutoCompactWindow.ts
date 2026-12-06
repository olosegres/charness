/**
 * @description Claude Code's OWN early compaction, held back for a conversation the bot compacts on idle (`/compact_on_idle`).
 *
 * WHY: Claude Code 2.1.x may compact a 1M-context model at about 400k tokens («Autocompact is on auto, near 400k, for your 1M
 * models»), well before the model's window is full. The bot already compacts a topic's conversation when it goes idle, inside the
 * prompt-cache window, so the CLI's early compaction only cuts a working session short. A json-stream / per-turn launch of a
 * conversation with idle compaction on therefore carries `autoCompactWindow` = {@link claudeFullAutoCompactWindowTokens} in the
 * bot's own launch `--settings` file (`utils/claudeCompactHook.ts`): the CLI then compacts by itself only as the context nears
 * the model's full window.
 *
 * How the CLI reads it (Claude Code 2.1.337, read from its code and measured with the `get_context_usage` control request):
 *
 *  - the window is decided in this order: the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` variable, then the settings value
 *    (`autoCompactWindow`, or `modelSettings.<model>.autoCompactWindow`, from the user, project, local, `--settings` and managed
 *    files), then the CLI's own default ("auto": a per-model default, an account-level value, an experiment); a launch with the
 *    `--settings` value reports `autocompactSource: "settings"`, one with the variable `"env"`;
 *  - the value is capped at the model's own window ("Auto-compact summarizes the conversation as the context nears this size, or
 *    your model's maximum context window if that is smaller"), so ONE value — the largest window the CLI knows — means "the
 *    model's full window" for every model, also after a `/model` change, and the bot needs no model → window table;
 *  - across settings files the order is user < project < local < `--settings` < managed, so the bot's value would beat the user's
 *    own: a user who set a window size anywhere keeps it ({@link checkShouldLaunchWithFullAutoCompactWindow} sets nothing then).
 *    A variable — the bot's environment or a settings file's `env` — beats any settings value by itself;
 *  - a file that sets a top-level value replaces the per-model values of the files before it, so the bot's top-level value also
 *    covers a user's per-model `"auto"`. `"auto"` is the CLI's own default — the one that compacts at ~400k — and the CLI's own
 *    notice («Autocompact is on auto…») writes it into the user settings when tapped, so it counts as NO window of the user's:
 *    only a number does (the manager's decision, 2026-12-06);
 *  - the local settings (`.claude/settings.local.json`) are read from the folder's canonical git root — the main checkout of a
 *    worktree — and, when the folder is another one, from the folder too ({@link getClaudeCanonicalGitRoot}).
 *
 * Why a settings value and not the variable: the variable is inherited by every process the agent starts — measured: a Bash tool
 * call of a session launched with it printed it — so a worker `claude` an orchestrating agent launches from its topic would lose
 * its own early compaction too. The `--settings` file reaches the launched CLI only.
 */
import fs from 'fs';
import path from 'path';
import type { SessionKey } from '../sessionKey';
import { checkIsRecord } from './checkIsRecord';
import { getMainCheckoutDirFromCommonDir, runGitInAgentFolder } from './folderGit';

/**
 * The window the bot hands the CLI: the largest model window Claude Code knows (1M). The CLI caps it at the model's own window,
 * so a smaller model gets its full window, never more.
 */
export const claudeFullAutoCompactWindowTokens = 1_000_000;

/** The settings key Claude Code reads the window from, at the top level of a settings file and per model under `modelSettings`. */
const autoCompactWindowSettingKey = 'autoCompactWindow';
const modelSettingsKey = 'modelSettings';

/** Where Claude Code keeps the managed (organization) settings on each platform (2.1.337): `managed-settings.json` and `managed-settings.d/`. */
const claudeManagedSettingsDirs: Partial<Record<NodeJS.Platform, string>> = {
  darwin: '/Library/Application Support/ClaudeCode',
  win32: 'C:\\Program Files\\ClaudeCode',
};
const linuxClaudeManagedSettingsDir = '/etc/claude-code';
const managedSettingsFileName = 'managed-settings.json';
const managedSettingsDropInDirName = 'managed-settings.d';
const jsonFileExtension = '.json';
const localSettingsFileName = 'settings.local.json';
/** `git rev-parse` answers at once; a launch never waits longer for it. */
const gitRootQueryTimeoutMs = 5000;

/**
 * @name IdleCompactionReader
 * @description Whether the bot compacts `key`'s conversation on idle (`/compact_on_idle`: the topic's choice, else General's).
 */
export type IdleCompactionReader = (key: SessionKey) => boolean;

/** Before the bot registers its reader nothing is known, and a launch keeps the CLI's own window. */
let idleCompactionReader: IdleCompactionReader = () => false;

/** @description Register where {@link checkIsIdleCompactionEnabled} reads from (the bot, once, at start-up). */
export function setIdleCompactionReader(reader: IdleCompactionReader): void {
  idleCompactionReader = reader;
}

/** @description Whether the bot compacts `key`'s conversation on idle; `false` until the bot registers its reader. */
export function checkIsIdleCompactionEnabled(key: SessionKey): boolean {
  return idleCompactionReader(key);
}

/**
 * @description Whether a parsed Claude Code settings file sets a window size of the user's own: a number as `autoCompactWindow`
 * at its top level or under any model of `modelSettings`. `"auto"` is the CLI's own default, not a size (see the module).
 */
export function checkHasOwnAutoCompactWindowSize(settings: unknown): boolean {
  if (!checkIsRecord(settings)) return false;
  if (typeof settings[autoCompactWindowSettingKey] === 'number') return true;
  const modelSettings = settings[modelSettingsKey];
  if (!checkIsRecord(modelSettings)) return false;
  return Object.values(modelSettings).some((perModel) => checkIsRecord(perModel) && typeof perModel[autoCompactWindowSettingKey] === 'number');
}

/**
 * @description The folder's canonical git root as `git rev-parse --show-toplevel --git-common-dir` prints it (two lines, the
 * common dir relative to the folder or absolute): the main checkout for a worktree (the common dir's parent when it is a
 * `.git` folder), else the folder's own top level (a submodule, a bare layout). `null` for an output that is not two lines.
 */
export function getCanonicalGitRootFromRevParse(workDir: string, revParseOutput: string): string | null {
  const [topLevel, commonDir] = revParseOutput.split('\n').map((line) => line.trim());
  if (!topLevel || !commonDir) return null;
  return getMainCheckoutDirFromCommonDir(path.resolve(workDir, commonDir)) ?? topLevel;
}

/** @description The canonical git root of `workDir` ({@link getCanonicalGitRootFromRevParse}); `null` outside a checkout or when git fails. */
export async function getClaudeCanonicalGitRoot(workDir: string): Promise<string | null> {
  const output = await runGitInAgentFolder(workDir, ['rev-parse', '--show-toplevel', '--git-common-dir'], gitRootQueryTimeoutMs);
  return output === null ? null : getCanonicalGitRootFromRevParse(workDir, output);
}

/** @description The folder of Claude Code's managed settings on `platform`. */
export function getClaudeManagedSettingsDir(platform: NodeJS.Platform = process.platform): string {
  return claudeManagedSettingsDirs[platform] ?? linuxClaudeManagedSettingsDir;
}

/**
 * @description The Claude Code settings files a launch in `workDir` reads, besides the bot's own `--settings`: the user's
 * (`userConfigDir/settings.json`; `null` for a launch that loads no user settings), the project's and the local one in the
 * folder, the local one of the folder's canonical git root (`canonicalGitRoot`, {@link getClaudeCanonicalGitRoot}; `null`
 * outside a checkout) when that is another folder, and the managed ones (`managed-settings.json` and every `*.json` of
 * `managed-settings.d/`). Missing files included.
 */
export function getClaudeSettingsFilePaths(input: { userConfigDir: string | null; workDir: string; canonicalGitRoot: string | null; managedSettingsDir: string }): string[] {
  const projectSettingsDir = path.join(input.workDir, '.claude');
  const { canonicalGitRoot } = input;
  const gitRootLocalSettingsPaths = canonicalGitRoot !== null && path.resolve(canonicalGitRoot) !== path.resolve(input.workDir)
    ? [path.join(canonicalGitRoot, '.claude', localSettingsFileName)]
    : [];
  const dropInDir = path.join(input.managedSettingsDir, managedSettingsDropInDirName);
  let dropInFileNames: string[] = [];
  try {
    dropInFileNames = fs.readdirSync(dropInDir).filter((name) => name.endsWith(jsonFileExtension)).sort();
  } catch {
    // No drop-in folder: nothing there to read.
  }
  return [
    ...(input.userConfigDir === null ? [] : [path.join(input.userConfigDir, 'settings.json')]),
    path.join(projectSettingsDir, 'settings.json'),
    path.join(projectSettingsDir, localSettingsFileName),
    ...gitRootLocalSettingsPaths,
    path.join(input.managedSettingsDir, managedSettingsFileName),
    ...dropInFileNames.map((name) => path.join(dropInDir, name)),
  ];
}

/** Whether the settings file at `filePath` sets the window; a missing, unreadable or invalid file sets nothing. */
function checkDoesSettingsFileSetAutoCompactWindow(filePath: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }
  try {
    return checkHasOwnAutoCompactWindowSize(JSON.parse(text));
  } catch {
    console.warn(`[auto-compact-window] ${filePath} is not valid JSON: read as setting no window`);
    return false;
  }
}

/**
 * @description Whether a Claude launch carries {@link claudeFullAutoCompactWindowTokens}: the bot compacts the conversation on
 * idle, and none of `settingsFilePaths` ({@link getClaudeSettingsFilePaths}) sets a window size of its own.
 */
export function checkShouldLaunchWithFullAutoCompactWindow(input: { isIdleCompactionEnabled: boolean; settingsFilePaths: readonly string[] }): boolean {
  if (!input.isIdleCompactionEnabled) return false;
  return !input.settingsFilePaths.some(checkDoesSettingsFileSetAutoCompactWindow);
}
