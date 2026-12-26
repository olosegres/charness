/**
 * @description The one way to end what conversations of an OpenCode 2 server do, whether a topic has them awake or not: their
 * sub-agents, the turn, and whatever a sub-agent's report starts again. Used where nothing may run on afterwards: a provider is
 * signed out, its account is removed. `/esc` stops the one conversation the adapter follows (`interruptWithSubagents`).
 *
 * It asks the server alone and waits in no queue of the adapter's: the caller sees to it that no new turn is asked for meanwhile.
 */

import { sleep } from '../utils';
import { checkIsOpenCodeV2Error, type OpenCodeV2Client, type OpenCodeV2SessionInfo } from './client';
import { stopOpenCodeV2Subagents } from './subagents';

/** How long the conversations have to end. */
const stopWaitMs = 10_000;
/** Longer than the report of an ended sub-agent takes to start its parent's turn (measured: 15–51 ms). */
const reportArrivalMs = 150;
const stopPollMs = 50;

export interface OpenCodeV2RunningConversation {
  /** The session of the topic, the one with no parent. */
  rootId: string;
  /** Those that run and those above them, which a report would start: the deepest first, the conversation's own last. */
  sessions: OpenCodeV2SessionInfo[];
}

/** The session and those above it, itself first; empty for one that is gone. */
async function readLineage(client: OpenCodeV2Client, sessionId: string): Promise<OpenCodeV2SessionInfo[]> {
  const lineage: OpenCodeV2SessionInfo[] = [];
  let nextId: string | null = sessionId;
  while (nextId !== null && !lineage.some((session) => session.id === nextId)) {
    try {
      const session: OpenCodeV2SessionInfo = await client.getSession(nextId);
      lineage.push(session);
      nextId = session.parentID ?? null;
    } catch (error) {
      if (!checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError')) throw error;
      nextId = null;
    }
  }
  return lineage;
}

async function listRunningConversations(client: OpenCodeV2Client): Promise<OpenCodeV2RunningConversation[]> {
  const running = await client.getActiveSessions();
  const lineages = await Promise.all(Object.keys(running).map((sessionId) => readLineage(client, sessionId)));
  const depths = new Map<string, number>();
  const conversations = new Map<string, Map<string, OpenCodeV2SessionInfo>>();
  for (const lineage of lineages) {
    const root = lineage.at(-1);
    if (!root) continue;
    const sessions = conversations.get(root.id) ?? new Map<string, OpenCodeV2SessionInfo>();
    conversations.set(root.id, sessions);
    lineage.forEach((session, index) => {
      sessions.set(session.id, session);
      depths.set(session.id, lineage.length - index);
    });
  }
  const getDepth = (session: OpenCodeV2SessionInfo) => depths.get(session.id) ?? 0;
  return [...conversations].map(([rootId, sessions]) => ({
    rootId,
    sessions: [...sessions.values()].sort((first, second) => getDepth(second) - getDepth(first)),
  }));
}

/** From the bottom up: each session is stopped once the reports of those below it, which would start it, have arrived. */
async function interruptConversation(client: OpenCodeV2Client, { rootId, sessions }: OpenCodeV2RunningConversation): Promise<void> {
  for (const parent of sessions) {
    const childIds = sessions.filter((session) => session.parentID === parent.id).map((session) => session.id);
    if (childIds.length > 0) await stopOpenCodeV2Subagents(client, parent.id, childIds, new Set(childIds));
  }
  await client.interrupt(rootId);
}

export interface StopOpenCodeV2ConversationsOptions {
  /** Gets the ids of the conversations whose work was stopped, or was begun to be, as it goes: they are there after a failure too. */
  stoppedIds?: Set<string>;
  waitMs?: number;
}

/**
 * @description Stop the running conversations `checkIsToStop` picks and wait until none of them runs. What waits in their inboxes
 * stays there and starts nothing. Throws when one cannot be stopped, or goes on for longer than `waitMs`; the others are stopped by then.
 */
export async function stopOpenCodeV2Conversations(
  client: OpenCodeV2Client,
  checkIsToStop: (conversation: OpenCodeV2RunningConversation) => boolean,
  { stoppedIds, waitMs = stopWaitMs }: StopOpenCodeV2ConversationsOptions = {},
): Promise<void> {
  const deadline = Date.now() + waitMs;
  // Twice in a row: a report on its way starts a turn a moment after the last one ended.
  let quietLooks = 0;
  while (quietLooks < 2) {
    const running = (await listRunningConversations(client)).filter(checkIsToStop);
    if (running.length === 0) {
      quietLooks += 1;
      if (quietLooks < 2) await sleep(reportArrivalMs);
    } else {
      if (Date.now() > deadline) throw new Error(`what runs in ${running.map(({ rootId }) => rootId).join(', ')} could not be stopped`);
      quietLooks = 0;
      for (const { rootId } of running) stoppedIds?.add(rootId);
      // To the end of all of them: who asked has to know what is stopped once it failed.
      const stops = await Promise.allSettled(running.map((conversation) => interruptConversation(client, conversation)));
      const failed = stops.find((stop) => stop.status === 'rejected');
      if (failed) throw failed.reason;
      await sleep(stopPollMs);
    }
  }
}
