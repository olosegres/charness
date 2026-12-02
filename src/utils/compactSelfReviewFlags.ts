/**
 * @description How the `/compact_self_review` switch reaches the compactions the bot does not issue: the CLI's own overflow
 * compaction (Claude's `PreCompact` hook, `claudeCompactHook.ts`) and OpenCode's (the bot's compaction plugin,
 * `openCodeCompactPlugin.ts`). Both run inside the agent's process and add the self-review request to the compaction
 * prompt there, long after the bot started that process, so a setting changed in between must reach them at compaction time:
 * the bot keeps ONE EMPTY FILE per agent session whose topic has the section OFF — named by the session id the hook and the
 * plugin are handed — and both look for it right before they add the request. No file ⇒ ON, today's behaviour, so a process
 * the bot did not start (or started before this switch) keeps asking for the section.
 *
 * The files are the bot's copy of the setting, never its source: `state.json` stays the one place the setting lives, and
 * {@link applyCompactSelfReviewOffFlag} is only ever called with what the bot resolved from it.
 */
import fs from 'fs';
import path from 'path';
import { dataDirFs } from '../dataDirFs';

/** Folder of the Claude hook's flags, inside `DATA_DIR`. */
const claudeCompactSelfReviewOffDirName = 'compact-self-review-off';

/**
 * Folder of the OpenCode plugin's flags: next to OpenCode's global plugin folder, because the plugin is shared by every
 * OpenCode of the account, knows its own file only (`import.meta.url`) and so cannot know a `DATA_DIR`.
 */
export const openCodeCompactSelfReviewOffDirName = 'charness-compact-self-review-off';

/** What a session id may hold to name a flag: the ids of both backends (a UUID, `ses_…`) fit; anything else never reaches a path. */
export const flagSessionIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/** @description Whether `sessionId` can name a flag file. */
export function checkIsFlagSessionId(sessionId: string): boolean {
  return flagSessionIdPattern.test(sessionId);
}

/** @description The folder of the Claude sessions' flags under `dataDir`. */
export function getClaudeCompactSelfReviewOffDir(dataDir: string): string {
  return path.join(dataDir, claudeCompactSelfReviewOffDirName);
}

/** @description The folder of the OpenCode sessions' flags, beside the plugin folder `pluginDir` (the plugin finds it the same way). */
export function getOpenCodeCompactSelfReviewOffDir(pluginDir: string): string {
  return path.join(path.dirname(pluginDir), openCodeCompactSelfReviewOffDirName);
}

/**
 * @description Make the flag of `sessionId` in `flagDir` say what the setting says: present while the section is OFF,
 * absent while it is ON. Idempotent. Best-effort: a failure is logged and the compaction is then asked for the section as
 * before, which the bot's own posting gate still keeps out of the topic.
 */
export function applyCompactSelfReviewOffFlag(flagDir: string, sessionId: string, isEnabled: boolean): void {
  if (!checkIsFlagSessionId(sessionId)) return;
  const flagPath = path.join(flagDir, sessionId);
  try {
    if (isEnabled) {
      dataDirFs.rmSync(flagPath, { force: true });
      return;
    }
    dataDirFs.mkdirSync(flagDir, { recursive: true });
    dataDirFs.writeFileSync(flagPath, '');
  } catch (e) {
    console.warn(`[compact-self-review] cannot ${isEnabled ? 'remove' : 'write'} the flag ${flagPath}:`, e instanceof Error ? e.message : e);
  }
}

/** The two folders of flags a bot instance keeps: the Claude hook's (in `DATA_DIR`) and the OpenCode plugin's (beside the plugin folder). */
export interface CompactSelfReviewFlagDirs {
  claudeOffDir: string;
  openCodeOffDir: string;
}

/**
 * @description Where an instance keeps its flags: the Claude ones in `dataDir`, the OpenCode ones beside OpenCode's global
 * plugin folder `pluginDir` (`resolveOpenCodeGlobalPluginDir`).
 */
export function getCompactSelfReviewFlagDirs(dataDir: string, pluginDir: string): CompactSelfReviewFlagDirs {
  return { claudeOffDir: getClaudeCompactSelfReviewOffDir(dataDir), openCodeOffDir: getOpenCodeCompactSelfReviewOffDir(pluginDir) };
}

/** A thread's agent sessions — the current ones and the parked ones — with the setting its topic resolves to. */
export interface CompactSelfReviewFlagSession {
  claudeSessionIds: readonly string[];
  opencodeSessionIds: readonly string[];
  isEnabled: boolean;
}

/**
 * @description Bring the flags of `sessions` in step with their topics' settings — each backend's ids into its own folder.
 * Only these sessions' flags are touched: the plugin's folder is shared by every instance of the account, and a flag of a
 * session this instance does not know is somebody else's.
 */
export function syncCompactSelfReviewFlags(sessions: readonly CompactSelfReviewFlagSession[], dirs: CompactSelfReviewFlagDirs): void {
  for (const session of sessions) {
    for (const sessionId of session.claudeSessionIds) applyCompactSelfReviewOffFlag(dirs.claudeOffDir, sessionId, session.isEnabled);
    for (const sessionId of session.opencodeSessionIds) applyCompactSelfReviewOffFlag(dirs.openCodeOffDir, sessionId, session.isEnabled);
  }
}

/**
 * @description Remove the Claude flags that no OFF topic owns any more: the id of a session a topic left (`/new`, `/quit`,
 * `/sessions`), of a topic that is gone, or of one that is ON again. Safe because the Claude folder is this instance's alone
 * (it sits in its `DATA_DIR`) and `sessions` is every session the instance knows; the OpenCode folder is shared by the
 * account's instances and its plugin, so it is never pruned. Only plain files named like a session id go: anything else in
 * the folder is not the bot's.
 */
export function pruneStaleClaudeCompactSelfReviewFlags(sessions: readonly CompactSelfReviewFlagSession[], claudeOffDir: string): void {
  const keptSessionIds = new Set(sessions.filter((session) => !session.isEnabled).flatMap((session) => session.claudeSessionIds));
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(claudeOffDir, { withFileTypes: true });
  } catch (e) {
    if (typeof e === 'object' && e !== null && 'code' in e && e.code === 'ENOENT') return;
    console.warn(`[compact-self-review] cannot read the flag folder ${claudeOffDir}:`, e instanceof Error ? e.message : e);
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !checkIsFlagSessionId(entry.name) || keptSessionIds.has(entry.name)) continue;
    try {
      dataDirFs.rmSync(path.join(claudeOffDir, entry.name), { force: true });
    } catch (e) {
      console.warn(`[compact-self-review] cannot remove the stale flag ${entry.name}:`, e instanceof Error ? e.message : e);
    }
  }
}
