/**
 * @description What the tests of the task-agent slots share (`trackers/taskAgentSlots.ts`): a real `TaskAgentSlots` over an
 * in-memory wait list and a scripted set of open requests, so a test states the situation (who holds a slot, who waits) and
 * reads what the slots decided. Matches neither runner glob.
 */

import { TaskAgentSlots, type TaskAgentSlotsDeps } from '../trackers/taskAgentSlots';
import type { StoredTrackerPriority, TaskAgentWaitEntry } from '../trackers/types';
import type { OpenRequestState, RequestOriginKind } from '../requests/types';
import { emptyRequester } from '../requests/requestGroup';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';

/** An open request as the slots read it off the ledger. */
export interface TestOpenRequest {
  key: SessionKey;
  kind: RequestOriginKind;
  isWakeStopped?: boolean;
  /** The origin's attributes (an acting mention's `mayAct`); none by default. */
  attributes?: Record<string, string>;
  /** Its id (`req_test` by default) and the pause's stamps on it (`requests/types.ts`); `createdAt` 0 by default. */
  id?: string;
  createdAt?: number;
  startedAt?: number;
  lastPersonWordAt?: number;
  resumedAt?: number;
  isPriorityPaused?: true;
}

export interface TestSlots {
  slots: TaskAgentSlots;
  /** The cap in force; change it between calls like an operator would. */
  setMaxConcurrent: (maxConcurrent: number) => void;
  /** The requests the ledger holds open; replace it to open or close requests. */
  setOpenRequests: (requests: readonly TestOpenRequest[]) => void;
  /** The persisted wait list (what `state.json` would hold). */
  getWaitList: () => TaskAgentWaitEntry[];
  /** The persisted priorities by conversation key (what `state.json` would hold). */
  getPriorities: () => Record<string, StoredTrackerPriority>;
  /** How many times the wait list was flushed to disk. */
  getFlushCount: () => number;
  /** The open requests as the slots left them (a pause marks them). */
  getOpenRequests: () => TestOpenRequest[];
}

/** A tracker conversation of the Jira connector, as the tests name them. */
export function createJiraConversationKey(issueKey: string): SessionKey {
  return makeJiraKey(issueKey);
}

function createOpenRequestState(request: TestOpenRequest): OpenRequestState {
  const { kind, isWakeStopped, attributes = {}, id = 'req_test', createdAt = 0, startedAt, lastPersonWordAt, resumedAt, isPriorityPaused } = request;
  return {
    id,
    origin: { kind, attributes },
    createdAt,
    progressAnswerCount: 0,
    silentTurnCount: 0,
    wakeCount: 0,
    isWakeStopped: isWakeStopped === true,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(lastPersonWordAt === undefined ? {} : { lastPersonWordAt }),
    ...(resumedAt === undefined ? {} : { resumedAt }),
    ...(isPriorityPaused === undefined ? {} : { isPriorityPaused }),
  };
}

export function createTestSlots(
  options: {
    maxConcurrent?: number;
    waitList?: TaskAgentWaitEntry[];
    priorities?: Record<string, StoredTrackerPriority>;
    now?: () => number;
  } & Pick<TaskAgentSlotsDeps, 'onConversationPaused' | 'onPauseEnded' | 'pauseProtectionMs' | 'getIsProjectBalanceOn'> = {},
): TestSlots {
  let maxConcurrent = options.maxConcurrent ?? 0;
  let openRequests: readonly TestOpenRequest[] = [];
  let waitList: TaskAgentWaitEntry[] = options.waitList ?? [];
  let priorities: Record<string, StoredTrackerPriority> = { ...options.priorities };
  let flushCount = 0;
  const slots = new TaskAgentSlots({
    getMaxConcurrent: () => maxConcurrent,
    ledger: {
      listOpenRequests: () => openRequests.map((request) => ({
        key: request.key,
        group: { conversation: request.key, requester: emptyRequester },
        request: createOpenRequestState(request),
      })),
      updateOpenRequestsOfSync: (key, update) => {
        const changed: OpenRequestState[] = [];
        openRequests = openRequests.map((request) => {
          if (keyToString(request.key) !== keyToString(key)) return request;
          const patch = update(createOpenRequestState(request));
          if (patch === null) return request;
          const next: TestOpenRequest = { ...request, ...(patch.isPriorityPaused === undefined ? {} : { isPriorityPaused: patch.isPriorityPaused }) };
          changed.push(createOpenRequestState(next));
          return next;
        });
        return changed;
      },
    },
    ...(options.onConversationPaused ? { onConversationPaused: options.onConversationPaused } : {}),
    ...(options.onPauseEnded ? { onPauseEnded: options.onPauseEnded } : {}),
    ...(options.pauseProtectionMs === undefined ? {} : { pauseProtectionMs: options.pauseProtectionMs }),
    ...(options.getIsProjectBalanceOn ? { getIsProjectBalanceOn: options.getIsProjectBalanceOn } : {}),
    store: {
      getTaskAgentWaitList: () => waitList.map((entry) => ({ ...entry })),
      setTaskAgentWaitList: (list) => {
        waitList = list.map((entry) => ({ ...entry }));
      },
      getTrackerPriorities: () => structuredClone(priorities),
      setTrackerPriorities: (next) => {
        priorities = structuredClone(next);
      },
      flush: async () => {
        flushCount += 1;
      },
    },
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    slots,
    setMaxConcurrent: (next) => {
      maxConcurrent = next;
    },
    setOpenRequests: (requests) => {
      openRequests = requests;
    },
    getWaitList: () => waitList.map((entry) => ({ ...entry })),
    getPriorities: () => structuredClone(priorities),
    getFlushCount: () => flushCount,
    getOpenRequests: () => openRequests.map((request) => ({ ...request })),
  };
}

/** The slots of an instance without a cap: every check-in is granted. */
export function createUnlimitedSlots(): TaskAgentSlots {
  return createTestSlots({ maxConcurrent: 0 }).slots;
}

/** A wait-list entry of a Jira issue, for tests that start from a list. */
export function createWaitEntry(issueKey: string, queuedAt: number, triggerId = 'trigger'): TaskAgentWaitEntry {
  return { conversationKey: keyToString(createJiraConversationKey(issueKey)), triggerId, queuedAt };
}

/** A tracker priority of a five-level list (Highest … Lowest) as the Jira connector maps it, stored as first seen at `seenAt`. */
export function createStoredPriority(label: 'Highest' | 'High' | 'Medium' | 'Low' | 'Lowest', seenAt = 1): StoredTrackerPriority {
  const rank = { Highest: -2, High: -1, Medium: 0, Low: 1, Lowest: 2 }[label];
  return { rank, label, isTop: label === 'Highest', seenAt };
}
