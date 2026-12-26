/**
 * @description The one way to end what conversations of an OpenCode 2 server do, whether a topic has them awake or not: their
 * background commands, their sub-agents, the turn, and whatever a report of these starts again. Used where nothing may run on
 * afterwards: a provider is signed out, its account is removed, the conversation goes to another account, or its topic leaves it or puts
 * it to sleep. `/esc` stops the one conversation the adapter follows (`interruptWithSubagents`) and leaves its background commands.
 *
 * An ended command is reported to its session as any other end, and the report starts a turn (measured), even in a conversation put
 * away. The server lists the command until that report has arrived, so the wait goes by the list.
 *
 * It asks the server alone and waits in no queue of the adapter's: the caller sees to it that no new turn is asked for meanwhile.
 */

import { sleep } from '../utils';
import { checkIsOpenCodeV2Command } from './backgroundJobs';
import { checkIsOpenCodeV2Error, type OpenCodeV2Client, type OpenCodeV2Job, type OpenCodeV2SessionInfo } from './client';
import { stopOpenCodeV2Subagents } from './subagents';

/** How long the conversations have to end. */
const stopWaitMs = 10_000;
/** Longer than the report of an ended sub-agent takes to start its parent's turn (measured: 15–51 ms). */
const reportArrivalMs = 150;
const stopPollMs = 50;

/** What runs in the conversations goes on for all the calls to end it. */
export class OpenCodeV2StopFailedError extends Error {
  constructor(sessionIds: readonly string[]) {
    super(`what runs in ${sessionIds.join(', ')} could not be stopped`);
    this.name = 'OpenCodeV2StopFailedError';
  }
}

export interface OpenCodeV2RunningConversation {
  /** The session of the topic, the one with no parent. */
  rootId: string;
  /** A turn or a background command of it runs; `false`: only the report of an ended command is still to come. */
  isRunning: boolean;
  /** The background commands of its sessions: those that run, and those whose report is on its way. */
  jobs: OpenCodeV2Job[];
  /** Those that run or have such a command, and those above them, which a report would start: the deepest first, the conversation's own last. */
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
  // The commands first: one that ends between the two reads has its turn in the second.
  const jobs = (await client.listJobs()).filter(checkIsOpenCodeV2Command);
  const running = await client.getActiveSessions();
  const sessionIds = new Set([...Object.keys(running), ...jobs.map((job) => job.sessionID)]);
  const lineages = await Promise.all([...sessionIds].map((sessionId) => readLineage(client, sessionId)));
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
  return [...conversations].map(([rootId, sessions]) => {
    const ownJobs = jobs.filter((job) => sessions.has(job.sessionID));
    return {
      rootId,
      isRunning: [...sessions.keys()].some((sessionId) => sessionId in running) || ownJobs.some((job) => job.status === 'running'),
      jobs: ownJobs,
      sessions: [...sessions.values()].sort((first, second) => getDepth(second) - getDepth(first)),
    };
  });
}

/**
 * The commands first, or their reports would start again what was stopped. Then from the bottom up: each session is stopped once the
 * reports of those below it, which would start it, have arrived.
 */
async function interruptConversation(client: OpenCodeV2Client, { rootId, sessions, jobs }: OpenCodeV2RunningConversation): Promise<void> {
  await Promise.all(jobs.filter((job) => job.status === 'running').map((job) => client.cancelJob(job.id)));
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
    const isLate = Date.now() > deadline;
    const conversations = await listRunningConversations(client);
    // A report that has not come by then may never come, and holds nobody up.
    const running = conversations.filter((conversation) => checkIsToStop(conversation) && (conversation.isRunning || !isLate));
    if (running.length === 0) {
      quietLooks += 1;
      if (quietLooks < 2) await sleep(reportArrivalMs);
    } else {
      if (isLate) throw new OpenCodeV2StopFailedError(running.map(({ rootId }) => rootId));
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
