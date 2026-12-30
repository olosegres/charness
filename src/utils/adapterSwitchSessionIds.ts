/**
 * @description Which session ids a thread keeps when its adapter changes (`bot.ts` `switchThreadAdapter`). The live
 * row holds the ids of the backend FAMILY the thread runs on (both Claude backends share one id; OpenCode has its
 * own), and one PARKED slot (`state.parkedSessions`) holds the id of the family the thread last LEFT, so a switch
 * back — a plain `/claude` ↔ `/opencode`, after a usage-limit fallback switch too — resumes the conversation it
 * left instead of starting a new one.
 *
 * Both halves happen in the same step: the family being left is parked AND the family being entered is restored from
 * the slot. (Doing one or the other loses a conversation: a round trip Claude → OpenCode → Claude parks the
 * OpenCode id over the parked Claude one, and the thread comes back to a fresh Claude conversation.)
 *
 * Pure: the caller reads the thread's row and slot and writes the result.
 */

import { checkIsClaudeBackend, openCodeAdapterName } from '../adapters/adapterNames';
import type { ParkedSession } from '../state';

/** The ids the thread's row holds, per family — and, with the OpenCode id, the named login that session runs on. */
export interface SessionIds {
  claudeSessionId?: string;
  opencodeSessionId?: string;
  /** The named OpenCode login (`DATA_DIR/opencode-profiles/<id>`); absent = OpenCode's own store login. */
  openCodeProfileId?: string;
}

/**
 * What the thread's row and the parked slot become: `parked` is `undefined` to leave the slot as it is. `isRestored` —
 * the parked conversation is the one the thread now runs (the slot may hold the side being left in the same step).
 */
export interface AdapterSwitchSessionIds {
  ids: SessionIds;
  parked: ParkedSession | null | undefined;
  isRestored: boolean;
}

export function getAdapterSwitchSessionIds(input: {
  previousName: string | undefined;
  nextName: string;
  agent: SessionIds;
  parked: ParkedSession | null;
  parkedAt: string;
  /** The thread's OpenCode conversation goes on in a new session that has not begun (`openCodeHandover.ts`): it has a login, but no id. */
  isOpenCodeGoingOnInNewSession: boolean;
}): AdapterSwitchSessionIds {
  const { previousName, nextName, agent, parked, parkedAt, isOpenCodeGoingOnInNewSession } = input;
  const ids: SessionIds = {};
  // Both Claude backends share the on-disk transcript, so the id stays across tmux-scrape ↔ json-stream.
  if (checkIsClaudeBackend(nextName) && agent.claudeSessionId) ids.claudeSessionId = agent.claudeSessionId;
  if (nextName === openCodeAdapterName && agent.opencodeSessionId) ids.opencodeSessionId = agent.opencodeSessionId;
  // A topic that stays on OpenCode stays on its login: a rebuild of the record (a start, a resume, `/opencode`) never moves it.
  if (previousName === openCodeAdapterName && nextName === openCodeAdapterName && agent.openCodeProfileId !== undefined) {
    ids.openCodeProfileId = agent.openCodeProfileId;
  }

  let leftBehind: ParkedSession | null = null;
  if (previousName && checkIsClaudeBackend(previousName) && !checkIsClaudeBackend(nextName) && agent.claudeSessionId) {
    leftBehind = { adapterName: previousName, claudeSessionId: agent.claudeSessionId, parkedAt };
  } else if (previousName === openCodeAdapterName && nextName !== openCodeAdapterName && (agent.opencodeSessionId || isOpenCodeGoingOnInNewSession)) {
    // The login is parked with the session: a round trip through Claude comes back to the same account.
    leftBehind = { adapterName: previousName, ...(agent.opencodeSessionId ? { opencodeSessionId: agent.opencodeSessionId } : {}), ...(agent.openCodeProfileId === undefined ? {} : { openCodeProfileId: agent.openCodeProfileId }), parkedAt };
  }

  let isRestored = false;
  if (parked && checkIsClaudeBackend(nextName) && !ids.claudeSessionId && parked.claudeSessionId) {
    ids.claudeSessionId = parked.claudeSessionId;
    isRestored = true;
  } else if (parked?.adapterName === openCodeAdapterName && nextName === openCodeAdapterName && !ids.opencodeSessionId) {
    // No id: the conversation set aside was left behind on the other OpenCode version, and goes on in a new session on its login.
    if (parked.opencodeSessionId) ids.opencodeSessionId = parked.opencodeSessionId;
    if (parked.openCodeProfileId !== undefined) ids.openCodeProfileId = parked.openCodeProfileId;
    isRestored = true;
  }

  return { ids, parked: leftBehind ?? (isRestored ? null : undefined), isRestored };
}

