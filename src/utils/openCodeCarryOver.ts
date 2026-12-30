/**
 * @description Which conversation each topic goes on with once the bot runs the other OpenCode version: the change of `state.json`
 * that takes every topic over in one save. A version does not know the other's conversations. So on the way to OpenCode 2 a topic lets
 * its conversation go, keeps it as its ORIGIN, and gets a HANDOVER: what the new conversation is told ahead of its first message. On
 * the way back it gets the origin again, with a handover of what was said meanwhile.
 *
 * Only the ids, the origins and the handovers change: what waits for a topic (lost work, kept messages, limits, pauses) stays.
 *
 * Pure but for the object it is given; the caller saves it, and puts it back with the returned function when it cannot.
 */

import { openCodeAdapterName } from '../adapters/adapterNames';
import type { AgentData, ParkedSession } from '../state';
import type { OpenCodeChoice, TopicChoices } from '../topicChoices';
import type { SeenWatermark } from '../types';

/** The OpenCode version the bot runs. */
export type OpenCodeVersionNumber = 1 | 2;

/** The last change of the version, kept after the way back too (`StateV1.openCodeSwitch`). */
export interface OpenCodeSwitchRecord {
  id: string;
  /** The version the topics' conversations belong to. */
  runs: OpenCodeVersionNumber;
  /** The named OpenCode 1 accounts that were taken over. */
  carriedAccounts: string[];
}

/** A topic's OpenCode picks: what runs the model and the effort, and the account and model chosen for the topic itself. */
export interface OpenCodePicks {
  model?: string;
  effort?: string;
  choice?: OpenCodeChoice;
}

/** The conversation a topic had on OpenCode 1, for the way back (`StateV1.openCodeOrigins`). */
export interface OpenCodeOriginRecord {
  sessionId: string;
  /** The named account it ran on; absent: the default login. */
  account?: string;
  picks: OpenCodePicks;
  /** The model it last ran: a new conversation starts on it as long as the topic has none, whoever was told of the old one. */
  model?: string;
  /** What it was itself still to be told when the version changed: it does not know that, and is told when it goes on. */
  untold?: UntoldOpenCodeConversations;
  seenWatermark?: SeenWatermark;
  startedAt?: string;
}

/** What was read of conversations an agent has not been told of yet. */
export interface UntoldOpenCodeConversations {
  /** What was read, oldest first, one file each (`openCodeHandover.ts`). */
  files: string[];
  /** A conversation, or a part of it, could not be read. */
  isPartMissing?: true;
}

/**
 * What the topic's agent is still to be told of a conversation it cannot see (`StateV1.openCodeHandovers`). With no file and nothing
 * missing, nothing was said there: such a topic still has a conversation to go on with, a new one.
 */
export interface OpenCodeHandoverRecord extends UntoldOpenCodeConversations {
  /** The way back: the topic goes on in the conversation it had, and is told what was said since. */
  isConversationKept?: true;
  /** The topic ran another agent: that one knows nothing of it, and the handover waits for OpenCode. */
  isParked?: true;
  /** The topic has its line about it. */
  isTold?: true;
  /** The model the conversation last ran. */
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
  topicChoices?: Record<string, TopicChoices>;
  openCodeOrigins?: Record<string, OpenCodeOriginRecord>;
  openCodeHandovers?: Record<string, OpenCodeHandoverRecord>;
  openCodeSwitch?: OpenCodeSwitchRecord;
}

export interface OpenCodeCarryOver {
  openCodeSwitch: OpenCodeSwitchRecord;
  /** By conversation key. A conversation not in it, or read under another id, counts as one that could not be read. */
  collected: Readonly<Record<string, CollectedOpenCodeConversation>>;
  /** The topic's picks as they are now. */
  getPicks: (keyString: string) => OpenCodePicks;
}

/** Where a topic's OpenCode conversation stands: with the agent it runs, or set aside behind another one. */
interface OpenCodePlace {
  sessionId: string;
  isParked: boolean;
  record: Pick<AgentData & ParkedSession, 'openCodeProfileId'>;
}

/** The OpenCode conversation of a topic, set aside or not; `null`: it has none. */
export function getOpenCodePlace(state: Pick<OpenCodeCarryOverState, 'agents' | 'parkedSessions'>, keyString: string): OpenCodePlace | null {
  const agent = state.agents[keyString];
  if (agent?.name === openCodeAdapterName && agent.opencodeSessionId) return { sessionId: agent.opencodeSessionId, isParked: false, record: agent };
  const parked = state.parkedSessions?.[keyString];
  return parked?.opencodeSessionId ? { sessionId: parked.opencodeSessionId, isParked: true, record: parked } : null;
}

/** @description The conversations that have an OpenCode conversation now: the ones to read before the version changes. */
export function listOpenCodePlaces(state: Pick<OpenCodeCarryOverState, 'agents' | 'parkedSessions'>): Array<OpenCodePlace & { keyString: string }> {
  return [...new Set([...Object.keys(state.agents), ...Object.keys(state.parkedSessions ?? {})])].flatMap((keyString) => {
    const place = getOpenCodePlace(state, keyString);
    return place === null ? [] : [{ keyString, ...place }];
  });
}

/**
 * @description Take every topic over to the version `openCodeSwitch.runs`. Returns the picks the way back restores, for the caller to
 * write, and `undo`, which puts the state back as it was.
 */
export function carryOpenCodeConversationsOver(
  state: OpenCodeCarryOverState,
  { openCodeSwitch, collected, getPicks }: OpenCodeCarryOver,
): { restoredPicks: Array<{ keyString: string; picks: OpenCodePicks }>; undo: () => void } {
  const places = new Map(listOpenCodePlaces(state).map((place) => [place.keyString, place]));
  const formerOrigins = state.openCodeOrigins ?? {};
  const formerHandovers = state.openCodeHandovers ?? {};
  const origins: Record<string, OpenCodeOriginRecord> = {};
  const handovers: Record<string, OpenCodeHandoverRecord> = {};
  const restoredPicks: Array<{ keyString: string; picks: OpenCodePicks }> = [];
  const undos = [buildFieldsUndo(state, ['openCodeOrigins', 'openCodeHandovers', 'openCodeSwitch'])];
  const isWayBack = openCodeSwitch.runs === 1;

  for (const keyString of new Set([...places.keys(), ...Object.keys(formerOrigins), ...Object.keys(formerHandovers)])) {
    const place = places.get(keyString);
    const agent = state.agents[keyString];
    const pending = formerHandovers[keyString];
    const origin = isWayBack ? formerOrigins[keyString] : undefined;
    const handover = place === undefined ? null : buildHandover(place, collected[keyString]);
    undos.push(buildRecordUndo(state, keyString));

    if (origin !== undefined) {
      const isBack = putOriginBack(state, keyString, origin);
      restoredPicks.push({ keyString, picks: origin.picks });
      // `pending` tells of this very conversation, which knows itself. What it was not told before it was left, it does not know.
      const untold = joinUntold(origin.untold, handover);
      if (isBack && checkIsAnythingUntold(untold)) {
        handovers[keyString] = {
          ...untold,
          isConversationKept: true,
          ...(agent?.name === openCodeAdapterName ? {} : { isParked: true }),
          ...(handover?.model === undefined ? {} : { model: handover.model }),
        };
      }
      continue;
    }
    if (place === undefined) {
      // Not begun since the last change: what is still to be told waits for the new conversation, whichever version it runs on.
      if (pending !== undefined && !(isWayBack && pending.isConversationKept)) handovers[keyString] = pending;
      continue;
    }
    if (!isWayBack) {
      origins[keyString] = {
        sessionId: place.sessionId,
        ...(place.record.openCodeProfileId === undefined ? {} : { account: place.record.openCodeProfileId }),
        picks: getPicks(keyString),
        ...(handover?.model === undefined ? {} : { model: handover.model }),
        ...(pending !== undefined && checkIsAnythingUntold(pending) ? { untold: joinUntold(pending) } : {}),
        ...(agent?.seenWatermark?.sessionId === place.sessionId ? { seenWatermark: agent.seenWatermark } : {}),
        ...(!place.isParked && agent?.startedAt !== undefined ? { startedAt: agent.startedAt } : {}),
      };
    }
    delete (place.isParked ? state.parkedSessions?.[keyString] : agent)?.opencodeSessionId;
    // What the conversation itself was still to be told is told to the one that takes its place, after what the conversation knew.
    if (handover !== null) handovers[keyString] = { ...handover, ...joinUntold(handover, pending) };
  }

  setOptionalMap(state, 'openCodeOrigins', origins);
  setOptionalMap(state, 'openCodeHandovers', handovers);
  state.openCodeSwitch = openCodeSwitch;
  return { restoredPicks, undo: () => undos.forEach((undo) => undo()) };
}

function buildHandover(place: OpenCodePlace, read: CollectedOpenCodeConversation | undefined): OpenCodeHandoverRecord {
  const isRead = read?.sessionId === place.sessionId;
  return {
    files: isRead && read.file !== null ? [read.file] : [],
    ...(isRead ? {} : { isPartMissing: true }),
    ...(place.isParked ? { isParked: true } : {}),
    ...(isRead && read.model !== null ? { model: read.model } : {}),
  };
}

/** What `parts` tell, in their order. */
function joinUntold(...parts: ReadonlyArray<UntoldOpenCodeConversations | null | undefined>): UntoldOpenCodeConversations {
  return {
    files: parts.flatMap((part) => part?.files ?? []),
    ...(parts.some((part) => part?.isPartMissing) ? { isPartMissing: true } : {}),
  };
}

function checkIsAnythingUntold({ files, isPartMissing }: UntoldOpenCodeConversations): boolean {
  return files.length > 0 || isPartMissing === true;
}

/**
 * The topic's former conversation again, where the topic is now: with its OpenCode agent, else behind the agent it runs. `false`: there
 * is no place for it.
 */
function putOriginBack(state: OpenCodeCarryOverState, keyString: string, origin: OpenCodeOriginRecord): boolean {
  const agent = state.agents[keyString];
  if (agent?.name === openCodeAdapterName) {
    const { openCodeProfileId: _account, startedAt: _startedAt, seenWatermark: _seenWatermark, ...kept } = agent;
    state.agents[keyString] = {
      ...kept,
      opencodeSessionId: origin.sessionId,
      ...(origin.account === undefined ? {} : { openCodeProfileId: origin.account }),
      ...(origin.startedAt === undefined ? {} : { startedAt: origin.startedAt }),
      ...(origin.seenWatermark === undefined ? {} : { seenWatermark: origin.seenWatermark }),
    };
  } else {
    const parked = state.parkedSessions?.[keyString];
    // The slot of a shell's topic may hold the conversation of the agent it left last, and that is not OpenCode's.
    if (parked !== undefined && parked.adapterName !== openCodeAdapterName) return false;
    const { openCodeProfileId: _account, ...kept } = parked ?? { adapterName: openCodeAdapterName, parkedAt: new Date().toISOString() };
    (state.parkedSessions ??= {})[keyString] = { ...kept, opencodeSessionId: origin.sessionId, ...(origin.account === undefined ? {} : { openCodeProfileId: origin.account }) };
  }
  const { openCode: _choice, ...choices } = state.topicChoices?.[keyString] ?? {};
  const restored: TopicChoices = origin.picks.choice === undefined ? choices : { ...choices, openCode: origin.picks.choice };
  if (Object.keys(restored).length > 0) (state.topicChoices ??= {})[keyString] = restored;
  else delete state.topicChoices?.[keyString];
  return true;
}

/** What puts a topic's records back; only what the change writes, as the rest may have moved on until then. */
function buildRecordUndo(state: OpenCodeCarryOverState, keyString: string): () => void {
  const agent = state.agents[keyString];
  const { opencodeSessionId, openCodeProfileId, startedAt, seenWatermark } = agent ?? {};
  const parked = state.parkedSessions?.[keyString];
  const formerParked = parked && { ...parked };
  const choices = state.topicChoices?.[keyString];
  return () => {
    const current = state.agents[keyString];
    if (agent !== undefined && current !== undefined) {
      const { opencodeSessionId: _id, openCodeProfileId: _account, startedAt: _startedAt, seenWatermark: _seenWatermark, ...kept } = current;
      state.agents[keyString] = {
        ...kept,
        ...(opencodeSessionId === undefined ? {} : { opencodeSessionId }),
        ...(openCodeProfileId === undefined ? {} : { openCodeProfileId }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(seenWatermark === undefined ? {} : { seenWatermark }),
      };
    }
    if (formerParked !== undefined) (state.parkedSessions ??= {})[keyString] = formerParked;
    else delete state.parkedSessions?.[keyString];
    if (choices !== undefined) (state.topicChoices ??= {})[keyString] = choices;
    else delete state.topicChoices?.[keyString];
  };
}

function buildFieldsUndo<TField extends keyof OpenCodeCarryOverState>(state: OpenCodeCarryOverState, fields: readonly TField[]): () => void {
  const former = fields.map((field) => ({ field, value: state[field] }));
  return () => {
    for (const { field, value } of former) {
      if (value === undefined) delete state[field];
      else state[field] = value;
    }
  };
}

/** An optional map of `state.json` is absent when it is empty. */
function setOptionalMap<TField extends 'openCodeOrigins' | 'openCodeHandovers'>(state: OpenCodeCarryOverState, field: TField, value: NonNullable<OpenCodeCarryOverState[TField]>): void {
  if (Object.keys(value).length > 0) state[field] = value;
  else delete state[field];
}
