/**
 * @name TaskAgentWaitEntry
 * @description One tracker conversation waiting for a slot (`taskAgentSlots.ts`), as persisted in `state.json`
 * `taskAgentWaitList`: oldest first, one entry per conversation.
 */
export interface TaskAgentWaitEntry {
  /** The conversation's serialized `SessionKey`. */
  conversationKey: string;
  /** The tracker's id of the hand-over that is waiting (the connector's trigger id), for the logs. */
  triggerId: string;
  /** Epoch ms the conversation joined the list. */
  queuedAt: number;
  /**
   * A PAUSE place (`taskPause.ts`): the conversation was paused to make room for another issue, and these are its slot-holding
   * requests the pause marked. Non-empty for a pause place, absent for any other; a pause place is never known by its `triggerId`
   * (`pause:<first id>`, or a newer trigger of the issue that waits on it).
   */
  pausedRequestIds?: string[];
  /** Why it was paused: `top` — for a top-priority issue; `balance` — for a project with nothing running (S4c). */
  pauseReason?: TaskPauseReason;
  /** The pause's comment on the issue has not landed yet (tried again at the next polls). */
  isNoticePending?: true;
  /** This top-priority place already paused an issue for itself: it never pauses another, and waits by the list order. */
  isPauseSpent?: true;
}

/** @name TaskPauseReason @description Why a working conversation was paused: for a top-priority issue, or for a starved project (S4c). */
export type TaskPauseReason = 'top' | 'balance';

/**
 * @name TrackerPriority
 * @description A tracker conversation's priority as the wait list orders it (`priority.ts`): `rank` counts from the middle of the
 * tracker's ordered priority list — `0` there and for no priority, negative above it (sooner), positive below it — `label` is the
 * priority's own name for the screens and the comments, `isTop` marks the list's first entry.
 */
export interface TrackerPriority {
  rank: number;
  label: string;
  isTop: boolean;
}

/**
 * @name StoredTrackerPriority
 * @description A conversation's priority as persisted in `state.json` `trackerPriorities` (by conversation key): what the last read
 * said, and when it was first seen with this value (epoch ms). Absent = no priority (rank 0).
 */
export interface StoredTrackerPriority extends TrackerPriority {
  seenAt: number;
}
