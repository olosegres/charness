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
}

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
