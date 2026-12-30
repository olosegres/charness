/**
 * @description Which conversation each topic goes on with once the bot runs OpenCode 2: the change of `state.json` that takes every
 * topic over in one save. OpenCode 2 does not know the conversations of OpenCode 1, so a topic lets its conversation go and gets a
 * HANDOVER: what the new one is told ahead of its first message. A bot does this once, and there is no way back.
 *
 * Only the ids and the handovers change: what waits for a topic (lost work, kept messages, limits, pauses) stays.
 *
 * Pure but for the object it is given; the caller saves it, and puts it back with the returned function when it cannot.
 */

import { openCodeAdapterName } from '../adapters/adapterNames';
import type { AgentData, ParkedSession } from '../state';

/** The change to OpenCode 2 (`StateV1.openCodeSwitch`): once it is saved, the topics' conversations are those of OpenCode 2. */
export interface OpenCodeSwitchRecord {
  id: string;
  /** What `opencode2/ACTIVE.json` said with it (`opencodeProvision/activationFile.ts`): a lost one is written anew from here. */
  signInFirst: string[];
}

/**
 * What the topic's agent is still to be told of the conversation it cannot see (`StateV1.openCodeHandovers`), until its OpenCode 2
 * conversation has begun. With no file and nothing unread there is nothing to tell: such a topic still has a conversation to go on
 * with, a new one.
 */
export interface OpenCodeHandoverRecord {
  /** What was read of it (`openCodeHandover.ts`). */
  file?: string;
  /** It could not be read. */
  isUnread?: true;
  /** The handover waits for OpenCode: the agent the topic runs knows nothing of the conversation, or was told of it already. */
  isParked?: true;
  /** The topic has its line about it. */
  isTold?: true;
  /** The model the conversation last ran: the new one starts on it. */
  model?: string;
}

/** What was read of one conversation before the version changed: `file` with what was said, `null` when nothing was. */
export interface CollectedOpenCodeConversation {
  sessionId: string;
  file: string | null;
  model: string | null;
}

/** The part of `state.json` the change is about. */
export interface OpenCodeCarryOverState {
  agents: Record<string, AgentData>;
  parkedSessions?: Record<string, ParkedSession>;
  openCodeHandovers?: Record<string, OpenCodeHandoverRecord>;
  openCodeSwitch?: OpenCodeSwitchRecord;
}

export interface OpenCodeCarryOver {
  openCodeSwitch: OpenCodeSwitchRecord;
  /** By conversation key. A conversation not in it, or read under another id, counts as one that could not be read. */
  collected: Readonly<Record<string, CollectedOpenCodeConversation>>;
}

/** Where a topic's OpenCode conversation stands: with the agent it runs, or set aside behind another one. */
interface OpenCodePlace {
  keyString: string;
  sessionId: string;
  isParked: boolean;
  record: Pick<AgentData & ParkedSession, 'openCodeProfileId'>;
}

/** @description The topics that have an OpenCode conversation now: the ones to read before the version changes. */
export function listOpenCodePlaces(state: Pick<OpenCodeCarryOverState, 'agents' | 'parkedSessions'>): OpenCodePlace[] {
  return [...new Set([...Object.keys(state.agents), ...Object.keys(state.parkedSessions ?? {})])].flatMap((keyString): OpenCodePlace[] => {
    const agent = state.agents[keyString];
    if (agent?.name === openCodeAdapterName && agent.opencodeSessionId) return [{ keyString, sessionId: agent.opencodeSessionId, isParked: false, record: agent }];
    const parked = state.parkedSessions?.[keyString];
    return parked?.opencodeSessionId ? [{ keyString, sessionId: parked.opencodeSessionId, isParked: true, record: parked }] : [];
  });
}

/** @description Take every topic over to OpenCode 2. Returns what puts the state back as it was. */
export function carryOpenCodeConversationsOver(state: OpenCodeCarryOverState, { openCodeSwitch, collected }: OpenCodeCarryOver): () => void {
  const places = listOpenCodePlaces(state);
  const getHolder = ({ isParked, keyString }: OpenCodePlace) => (isParked ? state.parkedSessions?.[keyString] : state.agents[keyString]);
  for (const place of places) delete getHolder(place)?.opencodeSessionId;
  if (places.length > 0) state.openCodeHandovers = Object.fromEntries(places.map((place) => [place.keyString, buildHandover(place, collected[place.keyString])]));
  state.openCodeSwitch = openCodeSwitch;
  return () => {
    for (const place of places) {
      const holder = getHolder(place);
      if (holder !== undefined) holder.opencodeSessionId = place.sessionId;
    }
    delete state.openCodeHandovers;
    delete state.openCodeSwitch;
  };
}

function buildHandover(place: OpenCodePlace, read: CollectedOpenCodeConversation | undefined): OpenCodeHandoverRecord {
  const parkedMark = place.isParked ? { isParked: true as const } : {};
  if (read?.sessionId !== place.sessionId) return { isUnread: true, ...parkedMark };
  return {
    ...(read.file === null ? {} : { file: read.file }),
    ...(read.model === null ? {} : { model: read.model }),
    ...parkedMark,
  };
}
