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
  /** The balancer's offer on this place (S4c, `projectBalance.ts`): persisted with the list, gone with the place. */
  offer?: TaskAgentOffer;
}

/**
 * @name TaskAgentOffer
 * @description The balancer's offer on a waiting place of a starved project: since when (`offeredAt`, also its trigger id's tail),
 * the request its agent wrote it in and the comment it posted; `state` — `open` (written, or being written), `failed` (it never
 * opened or posted: the plain queued comment went instead, and the place gets no second one), `ended` (its project runs an issue
 * again, or the balancer went off: a «take» on it cleared, a «wait» kept). `decision` — a person's answer through the agent
 * (`take` / `wait`), when and by whom; `victimKey` — the issue the offer named (kept on a «wait»), replaced by the conversation a
 * «take» chose to pause; preferred over a fresh pick while it may still be paused (`pickOfferedBalanceVictim`); `isTakeSpent` — that
 * take paused once.
 */
export interface TaskAgentOffer {
  offeredAt: number;
  /** The waiting hand-over's requester (the tracker's account id): a reply of theirs counts wherever it stands. */
  requester?: string;
  requestId?: string;
  commentId?: string;
  /** When its comment was posted (epoch ms): a queue reply is a comment newer than it. */
  postedAt?: number;
  state: 'open' | 'failed' | 'ended';
  decision?: 'take' | 'wait';
  decidedAt?: number;
  decidedBy?: string;
  victimKey?: string;
  isTakeSpent?: true;
  /** The offer took the place of the plain queued comment when the issue joined the list: if it fails, that comment goes instead. */
  isInsteadOfQueuedNotice?: true;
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
