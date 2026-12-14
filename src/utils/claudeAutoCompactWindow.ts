/**
 * @description The `autoCompactWindow` a Claude launch of a bot conversation carries: Claude Code's OWN early compaction, moved for a
 * conversation the bot compacts on idle (`/compact_on_idle`), and the instance's context cap (`settings.json`
 * `compaction.contextCapTokens`).
 *
 * WHY: Claude Code 2.1.x may compact a 1M-context model at about 400k tokens («Autocompact is on auto, near 400k, for your 1M
 * models»), well before the model's window is full. The bot already compacts a topic's conversation when it goes idle, inside the
 * prompt-cache window, so the CLI's early compaction only cuts a working session short: a json-stream / per-turn launch of a
 * conversation with idle compaction on carries `autoCompactWindow` = {@link claudeFullAutoCompactWindowTokens} in the bot's own
 * launch `--settings` file (`utils/claudeCompactHook.ts`), and the CLI then compacts by itself only as the context nears the model's
 * full window. But contexts then grew to 600k, and every resume after a sleep re-read them whole; so an instance may CAP the window
 * (the owner, 2026-12-14, asked to limit the owner's main sessions to 400k tokens): with a cap EVERY launch carries it, idle compaction on or not
 * ({@link getLaunchAutoCompactWindow}).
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
 *    own: a user who set a window size anywhere keeps it — with no cap the bot sets nothing then, with a cap it sets the smaller of
 *    the two ({@link getLaunchAutoCompactWindow}). A variable — the bot's environment or a settings file's `env` — beats any settings
 *    value by itself;
 *  - a file that sets a top-level value replaces the per-model values of the files before it, so the bot's top-level value also
 *    covers a user's per-model `"auto"`. `"auto"` is the CLI's own default — the one that compacts at ~400k — and the CLI's own
 *    notice («Autocompact is on auto…») writes it into the user settings when tapped, so it counts as NO window of the user's:
 *    only a number does (the manager's decision, 2026-12-06);
 *  - the local settings (`.claude/settings.local.json`) are read from the folder's "local settings root" and, when that is
 *    another folder, from the folder too ({@link getClaudeLocalSettingsRoot}, which mirrors the CLI's own rules);
 *  - managed settings come after the `--settings` layer (the merge order `ps` = user, project, local, flag, policy; the resolver
 *    `Ag` takes `byModel[model]` before `default`): a managed `"auto"` (top level or per model) still selects the CLI's default
 *    window, and the bot does not try to get round the organization's policy.
 *
 * Why a settings value and not the variable: the variable is inherited by every process the agent starts — measured: a Bash tool
 * call of a session launched with it printed it — so a worker `claude` an orchestrating agent launches from its topic would lose
 * its own early compaction too (or take the cap). The `--settings` file reaches the launched CLI only.
 *
 * A process reads its launch file once, at its start: the window a LIVE process runs under is told by the name of the file its
 * wrapper passes ({@link getAutoCompactWindowOfSettingsArgument}), and one under another window than the one in force is brought to
 * it at its next user-idle mark (compacted, then stopped: `compactOnIdle.ts` `getUserIdleCompactionDecision`).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { SessionKey } from '../sessionKey';
import { checkIsRecord } from './checkIsRecord';
import { isInside } from '../runnerUtility/homeFolders';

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
const claudeDirName = '.claude';
const gitEntryName = '.git';
/** A linked worktree's metadata files (`.git`, `commondir`, `gitdir`) hold one path each; a longer file is no such pointer. */
const gitPointerFileMaxBytes = 4096;
const gitDirPointerPrefix = 'gitdir:';
const worktreesDirName = 'worktrees';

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

/** The instance's context cap (`settings.json` `compaction.contextCapTokens`); `null` = none. */
export type ContextCapReader = () => number | null;

/** Before the bot registers its reader there is no cap. */
let contextCapReader: ContextCapReader = () => null;

/** @description Register where {@link getContextCapTokens} reads from (the bot, once, at start-up). */
export function setContextCapReader(reader: ContextCapReader): void {
  contextCapReader = reader;
}

/** @description The instance's context cap in tokens, `null` for none; read at every launch, so a change reaches the next one. */
export function getContextCapTokens(): number | null {
  return contextCapReader();
}

/**
 * @description The window sizes a parsed Claude Code settings file sets of the user's own: every number given as `autoCompactWindow`
 * at its top level or under a model of `modelSettings`. `"auto"` is the CLI's own default, not a size (see the module).
 */
export function getOwnAutoCompactWindowSizes(settings: unknown): number[] {
  if (!checkIsRecord(settings)) return [];
  const topLevel = settings[autoCompactWindowSettingKey];
  const sizes = typeof topLevel === 'number' ? [topLevel] : [];
  const modelSettings = settings[modelSettingsKey];
  if (!checkIsRecord(modelSettings)) return sizes;
  for (const perModel of Object.values(modelSettings)) {
    if (checkIsRecord(perModel) && typeof perModel[autoCompactWindowSettingKey] === 'number') sizes.push(perModel[autoCompactWindowSettingKey]);
  }
  return sizes;
}

/** The text of a small pointer file, trimmed; `null` when it is missing, not a regular file or too big to be a pointer. */
function readGitPointerFile(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size > gitPointerFileMaxBytes) return null;
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function getRealPath(filePath: string): string | null {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

/**
 * @description The git root of `workDir` as Claude Code 2.1.337 finds it (its `Je`, which the settings loader reaches through
 * `u0t` → `ro` / `Lr`; the entry test is `G3t`): the nearest folder, from `workDir` up, whose `.git` entry is a folder or a
 * file — a symlinked `.git` counts when the link leads to a folder or a file, and a broken one is passed over like a missing
 * entry. `null` outside a checkout.
 */
export function getClaudeGitRoot(workDir: string): string | null {
  for (let dir = path.resolve(workDir); ; dir = path.dirname(dir)) {
    try {
      const entry = fs.statSync(path.join(dir, gitEntryName)); // follows a link, as G3t does for a symlinked `.git`
      if (entry.isDirectory() || entry.isFile()) return dir;
    } catch {
      // No `.git` here, or a broken link: look one folder up.
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * @description A git root's canonical root as Claude Code 2.1.337 decides it (its `te` / `ee`): the main repository ONLY for a
 * real linked worktree — `.git` is a `gitdir: <dir>` file, `<dir>/commondir` names the common dir `<common>`, `<dir>` sits
 * in `<common>/worktrees/`, and `<dir>/gitdir` points back at this root's `.git`; then `<common>`'s parent when `<common>` is a
 * `.git` folder, else `<common>` itself unless it holds a `.git`. Anything else is the root itself: a plain checkout, a
 * checkout made with `--separate-git-dir` (its `.git` file points at a git dir with no `commondir`), a submodule.
 */
export function getClaudeCanonicalGitRoot(gitRoot: string): string {
  const gitPointer = readGitPointerFile(path.join(gitRoot, gitEntryName));
  if (gitPointer === null || !gitPointer.startsWith(gitDirPointerPrefix)) return gitRoot;
  const worktreeGitDir = path.resolve(gitRoot, gitPointer.slice(gitDirPointerPrefix.length).trim());
  const commonDirText = readGitPointerFile(path.join(worktreeGitDir, 'commondir'));
  if (!commonDirText) return gitRoot;
  const commonDir = path.resolve(worktreeGitDir, commonDirText);
  if (path.dirname(worktreeGitDir) !== path.join(commonDir, worktreesDirName)) return gitRoot;
  const backPointer = readGitPointerFile(path.join(worktreeGitDir, 'gitdir'));
  const realGitRoot = getRealPath(gitRoot);
  if (!backPointer || realGitRoot === null || getRealPath(path.resolve(worktreeGitDir, backPointer)) !== path.join(realGitRoot, gitEntryName)) return gitRoot;
  if (path.basename(commonDir) === gitEntryName) return path.dirname(commonDir);
  return fs.existsSync(path.join(commonDir, gitEntryName)) ? gitRoot : commonDir;
}

/** @name LocalSettingsRootProbe @description What the CLI checks a local settings root against: the user's real home, the process's uid. */
export interface LocalSettingsRootProbe {
  /** The real path of the home folder; `null` when it cannot be resolved (the CLI then keeps the folder). */
  realHomeDir: string | null;
  /** The effective uid; `null` on a platform without one (the CLI then keeps the folder). */
  effectiveUid: number | null;
}

/** @description The probe of this process: its real home folder and effective uid. */
export function getLocalSettingsRootProbe(): LocalSettingsRootProbe {
  return {
    realHomeDir: getRealPath(os.homedir()),
    effectiveUid: typeof process.geteuid === 'function' ? process.geteuid() : null,
  };
}

/** Whether the root, its `.git` entry and an existing `.claude` entry are all owned by `uid` (the CLI's `gvc` / `Fs`). */
function checkIsOwnedRoot(root: string, uid: number): boolean {
  try {
    if (fs.statSync(root).uid !== uid || fs.lstatSync(path.join(root, gitEntryName)).uid !== uid) return false;
  } catch {
    return false;
  }
  try {
    return fs.lstatSync(path.join(root, claudeDirName)).uid === uid;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT'; // no `.claude` entry: nothing to own
  }
}

/**
 * @description The folder whose `.claude/settings.local.json` a launch in `workDir` reads besides the folder's own one — the
 * other "local settings root" of Claude Code 2.1.337 (its `V2` / `zNi`, with `vo` naming the folder's own file as well) — or
 * `null` when the CLI keeps only the folder's: the canonical git root ({@link getClaudeGitRoot}, {@link getClaudeCanonicalGitRoot}),
 * real path — the git root instead when the canonical root lies inside it (`tn`) — when it is another folder, is not the real home folder, and it, its `.git` entry and an existing `.claude` entry
 * are owned by the effective uid (POSIX only; elsewhere the CLI keeps the folder).
 */
export function getClaudeLocalSettingsRoot(workDir: string, probe: LocalSettingsRootProbe): string | null {
  const gitRoot = getClaudeGitRoot(workDir);
  if (gitRoot === null) return null;
  const realGitRoot = getRealPath(gitRoot);
  const realCanonicalRoot = getRealPath(getClaudeCanonicalGitRoot(gitRoot));
  if (realGitRoot === null || realCanonicalRoot === null) return null;
  // The CLI's `tn(canonical, gitRoot)`: a canonical root that lies inside the git root (a main checkout placed in one of its own
  // linked worktrees) gives way to the git root.
  const root = isInside(realGitRoot, realCanonicalRoot) ? realGitRoot : realCanonicalRoot;
  if (root === getRealPath(workDir) || probe.realHomeDir === null || root === probe.realHomeDir) return null;
  if (probe.effectiveUid === null || !checkIsOwnedRoot(root, probe.effectiveUid)) return null;
  return root;
}

/** @description The folder of Claude Code's managed settings on `platform`. */
export function getClaudeManagedSettingsDir(platform: NodeJS.Platform = process.platform): string {
  return claudeManagedSettingsDirs[platform] ?? linuxClaudeManagedSettingsDir;
}

/**
 * @description The Claude Code settings files a launch in `workDir` reads, besides the bot's own `--settings`: the user's
 * (`userConfigDir/settings.json`; `null` for a launch that loads no user settings), the project's and the local one in the
 * folder, the local one of the folder's other local settings root (`localSettingsRoot`, {@link getClaudeLocalSettingsRoot};
 * `null` for none), and the managed ones (`managed-settings.json` and every `*.json` of
 * `managed-settings.d/`). Missing files included.
 */
export function getClaudeSettingsFilePaths(input: { userConfigDir: string | null; workDir: string; localSettingsRoot: string | null; managedSettingsDir: string }): string[] {
  const projectSettingsDir = path.join(input.workDir, claudeDirName);
  const rootLocalSettingsPaths = input.localSettingsRoot === null ? [] : [path.join(input.localSettingsRoot, claudeDirName, localSettingsFileName)];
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
    ...rootLocalSettingsPaths,
    path.join(input.managedSettingsDir, managedSettingsFileName),
    ...dropInFileNames.map((name) => path.join(dropInDir, name)),
  ];
}

/** The window sizes the settings file at `filePath` sets; a missing, unreadable or invalid file sets none. */
function readSettingsFileAutoCompactWindowSizes(filePath: string): number[] {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  try {
    return getOwnAutoCompactWindowSizes(JSON.parse(text));
  } catch {
    console.warn(`[auto-compact-window] ${filePath} is not valid JSON: read as setting no window`);
    return [];
  }
}

/** @description Every window size of the user's own that `settingsFilePaths` ({@link getClaudeSettingsFilePaths}) set. */
export function readOwnAutoCompactWindowSizes(settingsFilePaths: readonly string[]): number[] {
  return settingsFilePaths.flatMap(readSettingsFileAutoCompactWindowSizes);
}

/**
 * @description The `autoCompactWindow` a Claude launch of a bot conversation carries in its `--settings`, `null` for none (the
 * CLI's own default, or the user's own size):
 *  - with a context cap (`capTokens`), the cap — or a smaller size of the user's own (the smaller wins), whether idle compaction
 *    is on or not;
 *  - without one, {@link claudeFullAutoCompactWindowTokens} for a conversation the bot compacts on idle when none of the user's
 *    files sets a size of its own, else nothing.
 * A managed setting still wins over either: it comes after the `--settings` layer.
 */
export function getLaunchAutoCompactWindow(input: { isIdleCompactionEnabled: boolean; capTokens: number | null; ownWindowSizes: readonly number[] }): number | null {
  if (input.capTokens !== null) return Math.min(input.capTokens, ...input.ownWindowSizes);
  if (!input.isIdleCompactionEnabled || input.ownWindowSizes.length > 0) return null;
  return claudeFullAutoCompactWindowTokens;
}

/**
 * @name LaunchAutoCompactWindow
 * @description The window a process was launched under: `tokens` (`null` = the CLI's own default) when its launch file's name tells,
 * else unknown — never taken for stale.
 */
export type LaunchAutoCompactWindow = { isKnown: true; tokens: number | null } | { isKnown: false };

/** The part of a launch file's name that carries its window: `-window-<tokens>.json` (`utils/claudeCompactHook.ts`). */
const launchWindowFileNameRe = /-window-(\d+)\.json$/;
/** The part of the name the files written before the cap had for the full window. */
const fullCompactWindowFileNameMarker = '-full-compact-window';

/**
 * @description The window a launch's `--settings` value tells, by the file's NAME (the bot writes the window into it): `-window-<n>`
 * is `n`; the older `…-full-compact-window…` names are {@link claudeFullAutoCompactWindowTokens}; any other bot launch file carries
 * no window (the CLI's default). No `--settings` at all, or settings passed inline (a write that failed) — unknown.
 */
export function getAutoCompactWindowOfSettingsArgument(settingsArgument: string | null): LaunchAutoCompactWindow {
  if (settingsArgument === null || !settingsArgument.endsWith('.json')) return { isKnown: false };
  const fileName = path.basename(settingsArgument);
  const windowMatch = launchWindowFileNameRe.exec(fileName);
  if (windowMatch) return { isKnown: true, tokens: Number(windowMatch[1]) };
  if (fileName.includes(fullCompactWindowFileNameMarker)) return { isKnown: true, tokens: claudeFullAutoCompactWindowTokens };
  return { isKnown: true, tokens: null };
}

/** @description Whether a process launched under `launched` runs under another window than `current`, the one a launch carries now. */
export function checkIsLaunchAutoCompactWindowStale(launched: LaunchAutoCompactWindow, current: number | null): boolean {
  return launched.isKnown && launched.tokens !== current;
}
