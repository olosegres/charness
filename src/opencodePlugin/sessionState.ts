/**
 * @description What the plugin keeps of a session in the server's storage: it lives over restarts and over updates of the
 * plugin, which may come in the middle of a turn. A session's keys go when the session is deleted.
 */

import type { JsonValue, PluginContext } from './openCodeApi';

/** How far up a sub-agent's parents are asked for a setting of the session. */
const maxSessionAncestors = 8;

export function getSessionPrefix(sessionId: string): string {
  return `${sessionId}/`;
}

/** The instructions waiting for their compactions; the keys ascend with the compactions' ids. */
export function getInstructionPrefix(sessionId: string): string {
  return `${getSessionPrefix(sessionId)}instruction/`;
}

export function getInstructionKey(sessionId: string, compactionId: string): string {
  return `${getInstructionPrefix(sessionId)}${compactionId}`;
}

/** What each compaction's summary was written with: the keys ascend with the compactions' ids. */
export function getSkillsPrefix(sessionId: string): string {
  return `${getSessionPrefix(sessionId)}skills/`;
}

export function getSkillsKey(sessionId: string, compactionId: string): string {
  return `${getSkillsPrefix(sessionId)}${compactionId}`;
}

export function getGivenTwiceKey(sessionId: string): string {
  return `${getSessionPrefix(sessionId)}givenTwice`;
}

/** What the conversation last asked its providers with (`formerLoginData.ts`). */
export function getLoginKey(sessionId: string): string {
  return `${getSessionPrefix(sessionId)}login`;
}

export function getFlagsKey(sessionId: string): string {
  return `${getSessionPrefix(sessionId)}flags`;
}

/** @description Every key under `prefix`, ascending. */
export async function getStorageKeys(context: PluginContext, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let after: string | undefined;
  do {
    const page = await context.storage.scan({ prefix, ...(after === undefined ? {} : { after }) });
    keys.push(...page.entries.map((entry) => entry.key));
    after = page.next;
  } while (after !== undefined);
  return keys;
}

export async function removeSessionState(context: PluginContext, sessionId: string): Promise<void> {
  const keys = await getStorageKeys(context, getSessionPrefix(sessionId));
  for (const key of keys) await context.storage.remove(key);
}

/** @description One of the settings `setSessionFlags` stored for the session. */
export async function getSessionFlag(context: PluginContext, sessionId: string, name: 'selfReviewOff' | 'effortLevels'): Promise<JsonValue | undefined> {
  const flags = await context.storage.get(getFlagsKey(sessionId));
  return typeof flags === 'object' && flags !== null && !Array.isArray(flags) ? flags[name] : undefined;
}

/**
 * @description Whether the session's compactions ask for the self-review section: its own setting, else its nearest parent's
 * (a sub-agent follows its topic's), else yes.
 */
export async function checkIsSelfReviewOn(context: PluginContext, sessionId: string): Promise<boolean> {
  let currentId: string | undefined = sessionId;
  for (let depth = 0; currentId !== undefined && depth <= maxSessionAncestors; depth += 1) {
    const isOff = await getSessionFlag(context, currentId, 'selfReviewOff');
    if (typeof isOff === 'boolean') return !isOff;
    const session: { parentID?: string } = await context.session.get({ sessionID: currentId });
    currentId = session.parentID;
  }
  return true;
}
