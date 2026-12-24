import { keyToString, tryKeyFromString, type PlatformId, type SessionKey } from '../sessionKey';
import type { RequestLedger } from '../requests/requestLedger';
import type { ClosedRequestRecord, OpenRequestState, RequestOrigin } from '../requests/types';
import type { StateStore } from '../state';
import { checkIsTaskAgentLimitRaised, taskAgentsNoLimit } from './taskAgentLimit';
import { getTrackerPriorityRank, orderWaitPlaces } from './priority';
import { countRunningByProject, getTrackerProject, getTrackerProjectSpace, pickPauseVictim, taskPauseProtectionMs, type PauseHolder } from './priorityPause';
import { findOfferPlaces, getStarvedProjects, orderBalancedWaitPlaces, pickBalanceVictim, pickOfferedBalanceVictim } from './projectBalance';
import type { StoredTrackerPriority, TaskAgentOffer, TaskAgentWaitEntry, TaskPauseReason, TrackerPriority } from './types';

/**
 * @description The slots of the tracker task agents (decision D10): ONE cap for the whole bot on how many tracker
 * conversations are working on a hand-over at once, and ONE persisted wait list (ordered by priority, then FIFO) of those that
 * wait for a slot. The cap itself is `taskAgentLimit.ts`; this module is the bookkeeping behind it.
 *
 * A slot is a tracker CONVERSATION with an OPEN hand-over request (origin `trackerEvent`), or an open mention request that may
 * act ({@link actingMentionAttribute}: it may start a build like a hand-over) — one agent, however many people's requests it
 * holds at once; a mention request that answers only never takes one, and neither does a paused one. The slots in use are read off the request
 * ledger on every question, so nothing about them is stored: a request that closes — an answer, a cancel — frees its slot at
 * once, and a restart cannot get the count wrong. A request the wake-up engine gave up on (`isWakeStopped`: the alert is out
 * and the issue handed back) is not an agent at work and holds no slot either.
 *
 * A connector asks {@link TaskAgentSlots.checkIn} before it opens a hand-over request. `granted` — it may open it now, and the
 * slot is RESERVED until the connector says the request is open ({@link TaskAgentSlots.noteStarted}) or gave up
 * ({@link TaskAgentSlots.noteStartFailed}), so two connectors polling at once never share the last free slot. `queued` — no
 * slot is free (or someone waits ahead): the conversation joins the list and asks again at its next poll. It is granted only
 * when it is within the free slots counted from the HEAD of the list, so the order of the list is the order of the starts,
 * whatever order a poll happens to return the issues in.
 *
 * The list is ordered by PRIORITY, then oldest first (`priority.ts`): a connector tells the slots each issue's priority as its poll
 * reads it ({@link TaskAgentSlots.notePriorities}, before it decides the issues), and a new place goes behind every place of its
 * priority or a higher one, ahead of every lower one. A connector that tells none waits FIFO. A working conversation is not
 * stopped or moved for a higher priority — except by the TOP level: a top-priority place the free slots do not reach PAUSES one
 * working conversation in its own check-in and takes the slot that freed (`priorityPause.ts` picks it, `taskPause.ts` winds it down),
 * once per place. The paused conversation's requests hold no slot; it waits in a PAUSE place at the head of its rank (behind the
 * earlier pause places of that rank) and resumes when that place reaches a free slot.
 *
 * With the per-project BALANCER on (`settings.json` `taskAgents.projectBalance`, S4c, `projectBalance.ts`), within one rank the places
 * of a project that runs nothing start first; a starved project's first hand-over place may carry an OFFER its agent writes to the
 * requester ({@link TaskAgentSlots.listOfferPlaces}, {@link TaskAgentSlots.noteOffer}); a person's «take» ({@link TaskAgentSlots.decideOffer})
 * pauses the newest issue of a crowded project once, in the place's own check-in, and takes that slot.
 *
 * A place whose last start FAILED (the issue could not be fetched, the folder not bound) does not count as ahead of the places
 * behind it, so one broken issue never holds the others up; after {@link taskAgentStartFailureLimit} failed starts in a row it
 * moves to the end of the list — behind the other places of its priority.
 */

/**
 * The origin attribute that marks a tracker mention request (`trackerMention`) whose agent may act on the comment — set to
 * `'true'` by the connector — so it holds a slot like a hand-over (`trackerEvent`); without it a mention answers only.
 */
export const actingMentionAttribute = 'mayAct';

/** @description Whether a request of `origin` holds a task-agent slot: a hand-over, or a mention that may act. */
export function checkIsSlotHoldingOrigin(origin: Pick<RequestOrigin, 'kind' | 'attributes'>): boolean {
  return origin.kind === 'trackerEvent' || (origin.kind === 'trackerMention' && origin.attributes[actingMentionAttribute] === 'true');
}

/** @description Whether an open request holds a slot now: a slot-holding origin, not given up by the wake-up engine, not paused. */
export function checkIsSlotHoldingRequest(request: Pick<OpenRequestState, 'origin' | 'isWakeStopped' | 'isPriorityPaused'>): boolean {
  return checkIsSlotHoldingOrigin(request.origin) && !request.isWakeStopped && request.isPriorityPaused !== true;
}

/**
 * Where a new pause place of rank `rank` goes in the persisted list `entries`: ahead of the first place of that rank that is not a pause
 * place — so the order puts it at the head of its rank, behind the earlier pause places of the rank (the first paused resumes first).
 */
function getPausePlaceIndex(entries: readonly TaskAgentWaitEntry[], priorities: Readonly<Record<string, StoredTrackerPriority>>, rank: number): number {
  const index = entries.findIndex((entry) => !checkIsPausePlace(entry) && getTrackerPriorityRank(priorities[entry.conversationKey]) === rank);
  return index === -1 ? entries.length : index;
}

/** A waiting place's tracker project (`platform:space`); `''` for a key that no longer decodes. */
function getEntryProject(entry: Pick<TaskAgentWaitEntry, 'conversationKey'>): string {
  const key = tryKeyFromString(entry.conversationKey);
  return key === null ? '' : getTrackerProject(key);
}

/** How many starts of one waiting issue may fail in a row before it moves behind the other places of its priority. */
export const taskAgentStartFailureLimit = 3;

/** The trigger id a pause place waits on while no newer trigger of its issue does: `pause:<its first paused request>`. */
export const pausePlaceTriggerIdPrefix = 'pause:';

/** @description Whether `entry` is a pause place: it carries the ids of the requests its pause marked. */
export function checkIsPausePlace(entry: Pick<TaskAgentWaitEntry, 'pausedRequestIds'>): boolean {
  return (entry.pausedRequestIds?.length ?? 0) > 0;
}

/** The `pause:` trigger of a pause place. */
function getPausePlaceTriggerId(pausedRequestIds: readonly string[]): string {
  return `${pausePlaceTriggerIdPrefix}${pausedRequestIds[0]}`;
}

/** What a log line names when a conversation has no priority. */
const noPriorityLogLabel = 'none';

/**
 * A priority as the re-order log line names it: its label (or «none») and its rank — what orders the list, and all that changed
 * when the site's list is read at last (the label stays, the rank moves from 0).
 */
function formatPriorityForLog(priority: Pick<TrackerPriority, 'label' | 'rank'> | null | undefined): string {
  return `${priority?.label ?? noPriorityLogLabel} (rank ${getTrackerPriorityRank(priority)})`;
}

/** Whether a stored priority and a read one say the same, the stored one's first-seen time aside; absent and `null` both mean none. */
function checkIsSamePriority(stored: StoredTrackerPriority | undefined, read: TrackerPriority | null): boolean {
  if (stored === undefined || read === null) return stored === undefined && read === null;
  return stored.rank === read.rank && stored.label === read.label && stored.isTop === read.isTop;
}

/**
 * @name TaskAgentSlotDecision
 * @description `granted` — open the request. `queued` — wait: `isNewlyQueued` is true the first time the conversation joins
 * the list (the moment to say so), `aheadCount` how many conversations were in front of it, `maxConcurrent` the cap that held it.
 */
export type TaskAgentSlotDecision =
  | { kind: 'granted' }
  | {
    kind: 'queued';
    isNewlyQueued: boolean;
    aheadCount: number;
    maxConcurrent: number;
    /** The name of the priority the conversation waits with, as its tracker gave it; `null` = none (it ranks with the middle level). */
    priorityLabel: string | null;
    /** The per-project balancer is on (S4c): a project with nothing running goes first, which the notice says. Absent = off. */
    isProjectBalanceOn?: true;
  };

/** @name WaitingPriorityCount @description How many waiting conversations have one priority (`label`; `null` = no priority). */
export interface WaitingPriorityCount {
  label: string | null;
  count: number;
}

/** What the screen and the logs say of the slots right now. */
export interface TaskAgentSlotStatus {
  /** The cap in force; `0` = no limit. */
  maxConcurrent: number;
  /** Tracker conversations working on a hand-over. */
  runningCount: number;
  /** Tracker conversations waiting for a slot. */
  waitingCount: number;
  /** The waiting conversations by priority, highest first (in the order they wait); empty when nobody waits. */
  waitingByLabel: WaitingPriorityCount[];
  /** Of the waiting ones, how many are paused (a working conversation paused to make room for another). */
  pausedCount: number;
  /** The conversations holding a slot, by tracker project (`platform:space`), most first. */
  runningByProject: Array<{ project: string; count: number }>;
  /** How many balancer offers are open (written, not answered «wait», not ended). */
  openOfferCount: number;
  /** Whether the per-project balancer is on. */
  isProjectBalanceOn: boolean;
}

/**
 * @name DecideOfferResult
 * @description What a person's answer to an offer did ({@link TaskAgentSlots.decideOffer}): `taken` — the «take» is recorded with the
 * victim chosen now (`victim`, which the agent names); `waiting` — «not urgent» recorded; `notNeeded` — a free slot reaches the place, or its
 * project runs an issue now (the offer is void); `noCandidate` — nothing may be paused now (a «take» stays and acts once a victim qualifies);
 * `off` — the balancer is off; `noPlace` — the conversation waits for nothing.
 */
export type DecideOfferResult =
  | { kind: 'taken'; victim: TaskQueueIssue }
  | { kind: 'waiting' | 'notNeeded' | 'noCandidate' | 'off' | 'noPlace' };

/** @name TaskQueueIssue @description An issue as the queue picture names it: its conversation, its priority's name (`null`: none), when its work started or it queued. */
export interface TaskQueueIssue {
  key: SessionKey;
  priorityLabel: string | null;
  sinceMs: number;
}

/**
 * @name TaskQueuePicture
 * @description What `task_queue` shows of the queue from one conversation (`key`): the cap and the slots in use, the running issues per
 * project (the newest of each crowded project named), the wait list in start order (`isThis` marks the asking conversation's place), and
 * that place's offer with the victim it names.
 */
export interface TaskQueuePicture {
  maxConcurrent: number;
  runningCount: number;
  isProjectBalanceOn: boolean;
  runningByProject: TaskQueueProjectRunning[];
  starvedSpaces: string[];
  waiting: TaskQueueWaitingIssue[];
  offer: TaskQueueOffer | null;
}

/** @name TaskQueueProjectRunning @description A project in the queue picture: its key, its space, how many it runs, the newest of a crowded one. */
export interface TaskQueueProjectRunning {
  project: string;
  space: string;
  count: number;
  newest: TaskQueueIssue | null;
}

/** @name TaskQueueWaitingIssue @description A waiting place in the queue picture: the asking conversation's own (`isThis`), a pause place (`isPaused`). */
export interface TaskQueueWaitingIssue extends TaskQueueIssue {
  isThis: boolean;
  isPaused: boolean;
}

/** @name TaskQueueOffer @description The asking place's offer in the queue picture, with the issue it names to pause (`null`: none may be). */
export interface TaskQueueOffer extends TaskAgentOffer {
  victim: TaskQueueIssue | null;
}

/**
 * @name TrackerPriorityReading
 * @description One conversation's priority as a connector's poll read it; `null` = it has none. `isHanded` — the poll found its issue
 * handed to the AI (a pause may take only a slot whose hand-over the poll under way, or the last complete one, still finds); `pollId` —
 * the poll's own number, the same for every reading of one poll.
 */
export interface TrackerPriorityReading {
  key: SessionKey;
  priority: TrackerPriority | null;
  isHanded?: boolean;
  pollId?: number;
}

/** @name TaskAgentCheckInOptions @description `mayPause` — a top-priority place of this kind pauses a working conversation when no slot reaches it (a hand-over's or a comment's; never an acting mention's). */
export interface TaskAgentCheckInOptions {
  mayPause?: boolean;
}

/** @name TaskPauseStart @description The pause that just landed: why, and the conversation it made room for. */
export interface TaskPauseStart {
  reason: TaskPauseReason;
  forKey: SessionKey;
}

/**
 * @name TaskPauseEnd
 * @description A pause place went without a resume: `isCancelled` — its issue is no longer handed (the prune, an unserved connector, a
 * resume pass that found it not handed): its paused requests are to be closed `cancelled`; else every paused request closed by itself.
 */
export interface TaskPauseEnd {
  pausedRequestIds: readonly string[];
  isCancelled: boolean;
}

export interface TaskAgentSlotsDeps {
  /** The cap in force, read at every question (`taskAgentLimit.ts`); `0` = no limit. */
  getMaxConcurrent: () => number;
  ledger: Pick<RequestLedger, 'listOpenRequests' | 'updateOpenRequestsOfSync'>;
  /**
   * A pause landed (its marks and places are written and flushed): the wind-down of the paused conversation — its timer, the notice
   * into its running turn, the comment. Absent: no conversation is ever paused. Must not throw; never awaited (the grant does not wait).
   */
  onConversationPaused?: (victimKey: SessionKey, pause: TaskPauseStart) => void;
  /** A pause place went without a resume ({@link TaskPauseEnd}): runs after the place is gone, outside the change that removed it. */
  onPauseEnded?: (key: SessionKey, end: TaskPauseEnd) => void;
  /** How long a person's word after an issue's start, and a resume, protect it from a pause (a test's shorter window); absent: 30 min. */
  pauseProtectionMs?: number;
  /** Whether the per-project balancer is on (`settings.json` `taskAgents.projectBalance`, read at every question); absent: off. */
  getIsProjectBalanceOn?: () => boolean;
  /** Where the wait list and the conversations' priorities live (`state.json`). */
  store: Pick<StateStore, 'getTaskAgentWaitList' | 'setTaskAgentWaitList' | 'getTrackerPriorities' | 'setTrackerPriorities' | 'flush'>;
  now?: () => number;
}

export class TaskAgentSlots {
  private readonly now: () => number;
  /** Conversations a `granted` answer was given to and whose request is not open yet; memory only. */
  private readonly reservedConversationKeys = new Set<string>();
  /** Per waiting conversation, how many starts failed in a row (absent = none); memory only, so a restart gives every place a fresh start. */
  private readonly failedStartCounts = new Map<string, number>();
  /** The cap as the last read saw it; `null` before the first read. */
  private lastReadMaxConcurrent: number | null = null;
  private readonly slotFreedListeners = new Set<() => void>();
  /** Per conversation, the poll that last found its issue handed; memory only (a restart waits for the first poll). */
  private readonly handedPollByConversation = new Map<string, number>();
  /** Per platform, the poll under way and the last complete one (`pruneWaiting` completes a poll). */
  private readonly pollsByPlatform = new Map<PlatformId, { currentPollId: number; lastCompletePollId: number | null }>();

  constructor(private readonly deps: TaskAgentSlotsDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The conversations that hold a slot now: an open, not given-up, not paused hand-over request, or a reservation. */
  private getOccupiedConversationKeys(): Set<string> {
    const occupied = new Set(this.reservedConversationKeys);
    for (const { key, request } of this.deps.ledger.listOpenRequests()) {
      if (checkIsSlotHoldingRequest(request)) occupied.add(keyToString(key));
    }
    return occupied;
  }

  /** Whether the poll under way, or the last complete one, of `key`'s platform found its issue handed. */
  private checkIsSeenHanded(key: SessionKey): boolean {
    const handedPollId = this.handedPollByConversation.get(keyToString(key));
    const polls = this.pollsByPlatform.get(key.platform);
    return handedPollId !== undefined && polls !== undefined && (handedPollId === polls.currentPollId || handedPollId === polls.lastCompletePollId);
  }

  /** Every conversation that holds a slot, as the pause's pick sees it (a reservation too: it counts for its project, never as a victim). */
  private getPauseHolders(priorities: Readonly<Record<string, StoredTrackerPriority>>): PauseHolder[] {
    const byConversation = new Map<string, { key: SessionKey; requests: OpenRequestState[] }>();
    for (const { key, request } of this.deps.ledger.listOpenRequests()) {
      if (!checkIsSlotHoldingRequest(request)) continue;
      const conversationKey = keyToString(key);
      const holder = byConversation.get(conversationKey) ?? { key, requests: [] };
      holder.requests.push(request);
      byConversation.set(conversationKey, holder);
    }
    const holders = [...byConversation].map(([conversationKey, { key, requests }]): PauseHolder => {
      const priority = priorities[conversationKey];
      const wordTimes = requests.flatMap((request) => request.lastPersonWordAt ?? []);
      const resumeTimes = requests.flatMap((request) => request.resumedAt ?? []);
      return {
        conversationKey,
        project: getTrackerProject(key),
        rank: getTrackerPriorityRank(priority),
        isTop: priority?.isTop === true,
        startedAt: Math.min(...requests.map((request) => request.startedAt ?? request.createdAt)),
        lastPersonWordAt: wordTimes.length > 0 ? Math.max(...wordTimes) : null,
        resumedAt: resumeTimes.length > 0 ? Math.max(...resumeTimes) : null,
        isHandOverHeld: requests.some((request) => request.origin.kind === 'trackerEvent') && this.checkIsSeenHanded(key),
      };
    });
    for (const conversationKey of this.reservedConversationKeys) {
      const key = tryKeyFromString(conversationKey);
      if (key === null || byConversation.has(conversationKey)) continue;
      holders.push({ conversationKey, project: getTrackerProject(key), rank: getTrackerPriorityRank(priorities[conversationKey]), isTop: false, startedAt: this.now(), lastPersonWordAt: null, resumedAt: null, isHandOverHeld: false });
    }
    return holders;
  }

  /** The wait list without the conversations that hold a slot already (a start whose entry was not dropped yet), in its persisted order. */
  private getWaitingEntries(occupied: ReadonlySet<string>): TaskAgentWaitEntry[] {
    return this.deps.store.getTaskAgentWaitList().filter((entry) => !occupied.has(entry.conversationKey));
  }

  /**
   * `entries` (in their persisted order) in the order they start: by priority, then their place in the list — with the balancer on, a
   * starved project's places first within a rank (`projectBalance.ts`).
   */
  private orderWaitingEntries(entries: readonly TaskAgentWaitEntry[], priorities: Readonly<Record<string, StoredTrackerPriority>>): TaskAgentWaitEntry[] {
    const getRank = (entry: TaskAgentWaitEntry): number => getTrackerPriorityRank(priorities[entry.conversationKey]);
    if (!this.checkIsProjectBalanceOn()) return orderWaitPlaces(entries, getRank);
    return orderBalancedWaitPlaces(entries, getRank, getEntryProject, this.getStarvedProjects(entries, priorities), true);
  }

  private checkIsProjectBalanceOn(): boolean {
    return this.deps.getIsProjectBalanceOn?.() === true;
  }

  /** The projects of `entries` that run nothing now (a slot held, a reservation counted). */
  private getStarvedProjects(entries: readonly TaskAgentWaitEntry[], priorities: Readonly<Record<string, StoredTrackerPriority>>): Set<string> {
    return getStarvedProjects(entries.map(getEntryProject), countRunningByProject(this.getPauseHolders(priorities)));
  }

  /**
   * An open offer, or a «take», of a place whose project runs an issue again — or every one with the balancer off — ends (a «take» is
   * cleared, a «wait» kept), logged; written when anything changed. It ends without a start: the place keeps waiting in the fair order.
   */
  private endStaleOffers(): void {
    const waitList = this.deps.store.getTaskAgentWaitList();
    const isOn = this.checkIsProjectBalanceOn();
    const runningByProject = isOn ? countRunningByProject(this.getPauseHolders(this.deps.store.getTrackerPriorities())) : new Map<string, number>();
    let isChanged = false;
    const updated = waitList.map((entry) => {
      const { offer } = entry;
      if (offer === undefined || offer.state !== 'open') return entry;
      if (isOn && (runningByProject.get(getEntryProject(entry)) ?? 0) === 0) return entry;
      isChanged = true;
      console.log(`[tasks] ${entry.conversationKey} offer: ended (${isOn ? 'its project runs an issue again' : 'the balancer is off'})`);
      const { victimKey: _victimKey, isTakeSpent: _isTakeSpent, ...rest } = offer;
      const ended: TaskAgentOffer = { ...rest, state: 'ended', ...(offer.decision === 'take' ? { decision: undefined, decidedAt: undefined, decidedBy: undefined } : {}) };
      return { ...entry, offer: ended };
    });
    if (isChanged) this.deps.store.setTaskAgentWaitList(updated);
  }

  /**
   * @description May `key`'s conversation open a hand-over request now? `triggerId` names the hand-over for the logs. A
   * conversation that holds a slot already — a newer hand-over of the same issue supersedes its open request — needs no new one.
   * A new place joins at the END of the list, so the priority order puts it behind every place of its priority or a higher one and
   * ahead of every lower one; its position, the grant and `aheadCount` count from there.
   * A `queued` answer that changes the list (a new place, a newer trigger) saves it, flushed: a restart right after keeps the place.
   */
  async checkIn(key: SessionKey, triggerId: string, options: TaskAgentCheckInOptions = {}): Promise<TaskAgentSlotDecision> {
    const conversationKey = keyToString(key);
    this.endStaleOffers();
    // A check-in is made by the poll that deals with every waiting issue, so a raised cap needs no wake-up here.
    const maxConcurrent = this.readMaxConcurrent(false);
    const occupied = this.getOccupiedConversationKeys();
    const waiting = this.getWaitingEntries(occupied);
    const ownIndex = waiting.findIndex((entry) => entry.conversationKey === conversationKey);
    const isNewlyQueued = ownIndex === -1;
    if (isNewlyQueued) waiting.push({ conversationKey, triggerId, queuedAt: this.now() });
    const ownEntry = isNewlyQueued ? waiting[waiting.length - 1] : waiting[ownIndex];
    const priorities = this.deps.store.getTrackerPriorities();
    const ordered = this.orderWaitingEntries(waiting, priorities);
    const position = this.getWaitPosition(ordered, conversationKey);
    const freeCount = maxConcurrent === taskAgentsNoLimit ? Number.POSITIVE_INFINITY : maxConcurrent - occupied.size;
    if (occupied.has(conversationKey) || position < freeCount) {
      this.reservedConversationKeys.add(conversationKey);
      return { kind: 'granted' };
    }
    // A person's «take» on this place's offer (S4c): ONE pause of a crowded project's issue, and the slot it frees is this place's own —
    // even with places of a higher priority ahead (they keep their turn for the free slots).
    const takeVictimKey = this.getTakeVictim(ownEntry, priorities);
    if (takeVictimKey !== null && this.deps.onConversationPaused && ownEntry.offer !== undefined) {
      console.log(`[tasks] ${conversationKey} offer: take → pause ${keyToString(takeVictimKey)}`);
      await this.pauseFor(takeVictimKey, { reason: 'balance', forKey: key }, waiting, { ...ownEntry, triggerId, offer: { ...ownEntry.offer, isTakeSpent: true } });
      return { kind: 'granted' };
    }
    if (options.mayPause === true && priorities[conversationKey]?.isTop === true && !ownEntry.isPauseSpent && !checkIsPausePlace(ownEntry)) {
      const victimConversationKey = pickPauseVictim(this.getVictimInput(conversationKey, priorities, this.getPauseHolders(priorities)));
      const victimKey = victimConversationKey === null ? null : tryKeyFromString(victimConversationKey);
      if (victimKey !== null && this.deps.onConversationPaused) {
        await this.pauseFor(victimKey, { reason: 'top', forKey: key }, waiting, { ...ownEntry, triggerId, isPauseSpent: true });
        return { kind: 'granted' };
      }
    }
    let isListChanged = isNewlyQueued;
    if (!isNewlyQueued && ownEntry.triggerId !== triggerId) {
      // A newer hand-over of the issue replaces the waiting one and keeps its place.
      waiting[ownIndex] = { ...ownEntry, triggerId };
      isListChanged = true;
    }
    // Every poll asks again for a waiting issue: only a change is written.
    if (isListChanged) {
      this.deps.store.setTaskAgentWaitList(waiting);
      await this.deps.store.flush();
    }
    return {
      kind: 'queued',
      isNewlyQueued,
      aheadCount: position,
      maxConcurrent,
      priorityLabel: priorities[conversationKey]?.label ?? null,
      ...(this.checkIsProjectBalanceOn() ? { isProjectBalanceOn: true as const } : {}),
    };
  }

  /**
   * The victim a place's unspent «take» pauses now — the one its offer names while still eligible, else a new pick
   * ({@link pickOfferedBalanceVictim}) — or `null` (no take, the balancer off, its project runs an issue again, nothing eligible: the take
   * stays and acts once a victim qualifies).
   */
  private getTakeVictim(entry: TaskAgentWaitEntry, priorities: Readonly<Record<string, StoredTrackerPriority>>): SessionKey | null {
    const { offer } = entry;
    if (offer?.decision !== 'take' || offer.isTakeSpent === true || offer.state !== 'open' || !this.checkIsProjectBalanceOn()) return null;
    const holders = this.getPauseHolders(priorities);
    if ((countRunningByProject(holders).get(getEntryProject(entry)) ?? 0) > 0) return null;
    const victimConversationKey = pickOfferedBalanceVictim(this.getVictimInput(entry.conversationKey, priorities, holders), offer.victimKey);
    return victimConversationKey === null ? null : tryKeyFromString(victimConversationKey);
  }

  /**
   * @description A person's answer to `key`'s offer, read by its agent (`task_queue_decide`): see {@link DecideOfferResult}. A «take»
   * keeps the victim chosen now — the issue the offer named while it may still be paused, else a fresh pick — and wakes the poll at once:
   * the next check-in of the place pauses it and starts the issue. A «wait» keeps the offered issue. Flushed.
   */
  async decideOffer(key: SessionKey, decision: 'take' | 'wait', by: string): Promise<DecideOfferResult> {
    if (!this.checkIsProjectBalanceOn()) return { kind: 'off' };
    this.endStaleOffers();
    const conversationKey = keyToString(key);
    const waitList = this.deps.store.getTaskAgentWaitList();
    const entry = waitList.find((candidate) => candidate.conversationKey === conversationKey);
    if (entry === undefined) return { kind: 'noPlace' };
    const priorities = this.deps.store.getTrackerPriorities();
    const holders = this.getPauseHolders(priorities);
    if ((countRunningByProject(holders).get(getEntryProject(entry)) ?? 0) > 0 || this.checkIsReachedByFreeSlot(entry, priorities)) return { kind: 'notNeeded' };
    const nowMs = this.now();
    const currentOffer: TaskAgentOffer = entry.offer ?? { offeredAt: nowMs, state: 'open' };
    const victimConversationKey = decision === 'take' ? pickOfferedBalanceVictim(this.getVictimInput(conversationKey, priorities, holders), currentOffer.victimKey) : null;
    const offer: TaskAgentOffer = {
      ...currentOffer,
      state: 'open',
      decision,
      decidedAt: nowMs,
      decidedBy: by,
      // A «wait» keeps the issue the offer named: the picture and a later «take» prefer it while it may still be paused.
      victimKey: decision === 'take' ? (victimConversationKey ?? undefined) : currentOffer.victimKey,
      isTakeSpent: undefined,
    };
    this.deps.store.setTaskAgentWaitList(waitList.map((candidate) => (candidate === entry ? { ...candidate, offer } : candidate)));
    await this.deps.store.flush();
    console.log(`[tasks] ${conversationKey} offer: ${decision}${victimConversationKey === null ? '' : ` (pause ${victimConversationKey})`}`);
    if (decision === 'wait') return { kind: 'waiting' };
    const victimKey = victimConversationKey === null ? null : tryKeyFromString(victimConversationKey);
    if (victimKey === null) return { kind: 'noCandidate' };
    this.wakeListenersWhileWaiting();
    const victimHolder = holders.find((holder) => holder.conversationKey === victimConversationKey);
    return { kind: 'taken', victim: { key: victimKey, priorityLabel: priorities[victimConversationKey ?? '']?.label ?? null, sinceMs: victimHolder?.startedAt ?? nowMs } };
  }

  /** Whether a free slot reaches `entry` now: its position in the wait order is within the free slots. */
  private checkIsReachedByFreeSlot(entry: TaskAgentWaitEntry, priorities: Readonly<Record<string, StoredTrackerPriority>>): boolean {
    const maxConcurrent = this.readMaxConcurrent(false);
    if (maxConcurrent === taskAgentsNoLimit) return true;
    const occupied = this.getOccupiedConversationKeys();
    const ordered = this.orderWaitingEntries(this.getWaitingEntries(occupied), priorities);
    return this.getWaitPosition(ordered, entry.conversationKey) < maxConcurrent - occupied.size;
  }

  /**
   * @description The places of `platform` that get an offer now (`projectBalance.ts` `findOfferPlaces`): with the balancer on, per starved
   * project its first hand-over place (`checkIsHandOverPlace` over its trigger) of an issue a poll found handed, with no offer and no
   * «wait» — none while another of the project has one pending. Stale offers end first.
   */
  listOfferPlaces(platform: PlatformId, checkIsHandOverPlace: (triggerId: string) => boolean): SessionKey[] {
    if (!this.checkIsProjectBalanceOn()) {
      this.endStaleOffers();
      return [];
    }
    this.endStaleOffers();
    const priorities = this.deps.store.getTrackerPriorities();
    const occupied = this.getOccupiedConversationKeys();
    const ordered = this.orderWaitingEntries(this.getWaitingEntries(occupied), priorities).filter((entry) => tryKeyFromString(entry.conversationKey)?.platform === platform);
    const candidates = ordered.map((entry) => {
      const key = tryKeyFromString(entry.conversationKey);
      return {
        conversationKey: entry.conversationKey,
        project: getEntryProject(entry),
        isHandOverPlace: !checkIsPausePlace(entry) && checkIsHandOverPlace(entry.triggerId),
        isHanded: key !== null && this.checkIsSeenHanded(key),
        ...(entry.offer === undefined ? {} : { offer: entry.offer }),
      };
    });
    // A top-level issue is the automatic pause's (A1), and an offer needs an issue it could pause.
    return findOfferPlaces(candidates, this.getStarvedProjects(ordered, priorities)).flatMap((conversationKey) => {
      const key = tryKeyFromString(conversationKey);
      return key === null || priorities[conversationKey]?.isTop === true || this.getOfferVictim(key) === null ? [] : [key];
    });
  }

  /** @description The issue an offer of `key`'s place names to pause now (`pickBalanceVictim`), or `null` when none may be. */
  getOfferVictim(key: SessionKey): TaskQueueIssue | null {
    const conversationKey = keyToString(key);
    const priorities = this.deps.store.getTrackerPriorities();
    const holders = this.getPauseHolders(priorities);
    const victimConversationKey = pickBalanceVictim(this.getVictimInput(conversationKey, priorities, holders));
    return victimConversationKey === null ? null : this.createQueueIssue(victimConversationKey, priorities, holders.find((holder) => holder.conversationKey === victimConversationKey)?.startedAt ?? this.now());
  }

  /**
   * @description What a queued answer for `key`'s place would say now — its place in the order, the cap, its priority — without asking
   * for a slot (nothing reserved, nothing written); `null` when it has no place. The plain queued comment of a place whose offer failed.
   */
  describeWaiting(key: SessionKey): Extract<TaskAgentSlotDecision, { kind: 'queued' }> | null {
    const conversationKey = keyToString(key);
    const maxConcurrent = this.readMaxConcurrent(false);
    const priorities = this.deps.store.getTrackerPriorities();
    const ordered = this.orderWaitingEntries(this.getWaitingEntries(this.getOccupiedConversationKeys()), priorities);
    if (!ordered.some((entry) => entry.conversationKey === conversationKey)) return null;
    return {
      kind: 'queued',
      isNewlyQueued: false,
      aheadCount: this.getWaitPosition(ordered, conversationKey),
      maxConcurrent,
      priorityLabel: priorities[conversationKey]?.label ?? null,
      ...(this.checkIsProjectBalanceOn() ? { isProjectBalanceOn: true as const } : {}),
    };
  }

  /** @description `key`'s place's offer, or `undefined` (no place, or none). */
  getOffer(key: SessionKey): TaskAgentOffer | undefined {
    const conversationKey = keyToString(key);
    return this.deps.store.getTaskAgentWaitList().find((entry) => entry.conversationKey === conversationKey)?.offer;
  }

  /**
   * @description Record `key`'s offer: `offer` replaces it whole, or `update` changes the one there; nothing when the place is gone (it
   * started meanwhile). Logged by the caller. Flushed.
   */
  async noteOffer(key: SessionKey, offer: TaskAgentOffer | ((current: TaskAgentOffer | undefined) => TaskAgentOffer)): Promise<void> {
    const conversationKey = keyToString(key);
    const waitList = this.deps.store.getTaskAgentWaitList();
    if (!waitList.some((entry) => entry.conversationKey === conversationKey)) return;
    this.deps.store.setTaskAgentWaitList(waitList.map((entry) => (entry.conversationKey === conversationKey
      ? { ...entry, offer: typeof offer === 'function' ? offer(entry.offer) : offer }
      : entry)));
    // Persisted with the list, flushed: a restart keeps an open offer, a «take» and a «wait».
    await this.deps.store.flush();
  }

  /** @description The queue as `task_queue` shows it from `key`'s conversation ({@link TaskQueuePicture}). */
  getQueuePicture(key: SessionKey): TaskQueuePicture {
    this.endStaleOffers();
    const conversationKey = keyToString(key);
    const maxConcurrent = this.readMaxConcurrent(true);
    const priorities = this.deps.store.getTrackerPriorities();
    const holders = this.getPauseHolders(priorities);
    const runningByProject = countRunningByProject(holders);
    const occupied = this.getOccupiedConversationKeys();
    const waiting = this.orderWaitingEntries(this.getWaitingEntries(occupied), priorities);
    const projects = [...runningByProject].sort((left, right) => right[1] - left[1]).map(([project, count]): TaskQueueProjectRunning => {
      const newestHolder = count >= 2 ? [...holders].filter((holder) => holder.project === project && holder.isHandOverHeld).sort((left, right) => right.startedAt - left.startedAt)[0] : undefined;
      return { project, space: getTrackerProjectSpace(project), count, newest: newestHolder === undefined ? null : this.createQueueIssue(newestHolder.conversationKey, priorities, newestHolder.startedAt) };
    });
    const ownEntry = waiting.find((entry) => entry.conversationKey === conversationKey);
    const offer = ownEntry?.offer;
    // The issue a «take» would pause now (the next reply reads it): the one the offer named while it may still be paused, else a fresh pick.
    const victimConversationKey = offer === undefined ? null : pickOfferedBalanceVictim(this.getVictimInput(conversationKey, priorities, holders), offer.victimKey);
    return {
      maxConcurrent,
      runningCount: occupied.size,
      isProjectBalanceOn: this.checkIsProjectBalanceOn(),
      runningByProject: projects,
      starvedSpaces: [...getStarvedProjects(waiting.map(getEntryProject), runningByProject)].map(getTrackerProjectSpace),
      waiting: waiting.flatMap((entry): TaskQueueWaitingIssue[] => {
        const issue = this.createQueueIssue(entry.conversationKey, priorities, entry.queuedAt);
        return issue === null ? [] : [{ ...issue, isThis: entry.conversationKey === conversationKey, isPaused: checkIsPausePlace(entry) }];
      }),
      offer: offer === undefined ? null : {
        ...offer,
        victim: victimConversationKey === null ? null : this.createQueueIssue(victimConversationKey, priorities, holders.find((holder) => holder.conversationKey === victimConversationKey)?.startedAt ?? 0),
      },
    };
  }

  /** An issue as the queue picture names it: its conversation, its priority's name, since when; `null` for a key that no longer decodes. */
  private createQueueIssue(conversationKey: string, priorities: Readonly<Record<string, StoredTrackerPriority>>, sinceMs: number): TaskQueueIssue | null {
    const issueKey = tryKeyFromString(conversationKey);
    return issueKey === null ? null : { key: issueKey, priorityLabel: priorities[conversationKey]?.label ?? null, sinceMs };
  }

  /** How many places stand ahead of `conversationKey` in `ordered` (the start order), a place whose last start failed not counted. */
  private getWaitPosition(ordered: readonly TaskAgentWaitEntry[], conversationKey: string): number {
    const index = ordered.findIndex((entry) => entry.conversationKey === conversationKey);
    return ordered.slice(0, Math.max(index, 0)).filter((entry) => !this.failedStartCounts.has(entry.conversationKey)).length;
  }

  /** What a pick of a victim for `conversationKey`'s place is given: the holders, its rank, the clock, the protection window in force. */
  private getVictimInput(conversationKey: string, priorities: Readonly<Record<string, StoredTrackerPriority>>, holders: readonly PauseHolder[]): { holders: readonly PauseHolder[]; takerRank: number; nowMs: number; protectionMs: number } {
    return { holders, takerRank: getTrackerPriorityRank(priorities[conversationKey]), nowMs: this.now(), protectionMs: this.deps.pauseProtectionMs ?? taskPauseProtectionMs };
  }

  /**
   * The pause of `victimKey` for `taker` (the taker's place as it is to be written: marked spent), in ONE step with no await inside: every
   * open request of the victim marked paused (the slot-holding ones are its pause place's ids), the victim's pause place at the head of
   * its rank behind that rank's earlier pause places, the taker's place, the taker's reservation — then one flush (a failed one is
   * logged: the step stands in memory and the next save writes it), then the wind-down ({@link TaskAgentSlotsDeps.onConversationPaused}).
   */
  private async pauseFor(victimKey: SessionKey, pause: TaskPauseStart, waiting: readonly TaskAgentWaitEntry[], takerEntry: TaskAgentWaitEntry): Promise<void> {
    const victimConversationKey = keyToString(victimKey);
    const takerConversationKey = takerEntry.conversationKey;
    const pausedAt = this.now();
    const marked = this.deps.ledger.updateOpenRequestsOfSync(victimKey, (request) => (request.isPriorityPaused === true ? null : { isPriorityPaused: true, pausedAt }));
    const pausedRequestIds = marked.filter((request) => checkIsSlotHoldingOrigin(request.origin) && !request.isWakeStopped).map((request) => request.id);
    const priorities = this.deps.store.getTrackerPriorities();
    const kept = waiting
      .filter((entry) => entry.conversationKey !== victimConversationKey)
      .map((entry) => (entry.conversationKey === takerConversationKey ? takerEntry : entry));
    if (!kept.some((entry) => entry.conversationKey === takerConversationKey)) kept.push(takerEntry);
    if (pausedRequestIds.length > 0) {
      const pausePlace: TaskAgentWaitEntry = {
        conversationKey: victimConversationKey,
        triggerId: getPausePlaceTriggerId(pausedRequestIds),
        queuedAt: pausedAt,
        pausedRequestIds,
        pauseReason: pause.reason,
        isNoticePending: true,
      };
      kept.splice(getPausePlaceIndex(kept, priorities, getTrackerPriorityRank(priorities[victimConversationKey])), 0, pausePlace);
    }
    this.deps.store.setTaskAgentWaitList(kept);
    this.reservedConversationKeys.add(takerConversationKey);
    try {
      await this.deps.store.flush();
    } catch (error) {
      console.warn(`[tasks] the pause of ${victimConversationKey} could not be saved at once (the next save writes it): ${error instanceof Error ? error.message : String(error)}`);
    }
    console.log(`[tasks] ${victimConversationKey} paused for ${takerConversationKey} (${pause.reason}): ${pausedRequestIds.join(', ') || 'no slot-holding request'}`);
    try {
      this.deps.onConversationPaused?.(victimKey, pause);
    } catch (error) {
      console.warn(`[tasks] the wind-down of ${victimConversationKey} failed to start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * @description A connector's poll read these conversations' priorities: each that changed is stored (flushed, so a restart orders
   * the list as it was), and a WAITING conversation whose rank changed is re-ordered from here on — logged. Called BEFORE the poll
   * decides the same issues, so a change and a freed slot in one poll are decided with the new priority. A conversation the poll does
   * not read keeps its last-read priority. A reading's `isHanded` and `pollId` are remembered for the pause's pick (memory only).
   */
  async notePriorities(readings: readonly TrackerPriorityReading[]): Promise<void> {
    const priorities = this.deps.store.getTrackerPriorities();
    const waitingKeys = new Set(this.deps.store.getTaskAgentWaitList().map((entry) => entry.conversationKey));
    let isChanged = false;
    for (const { key, priority, isHanded, pollId } of readings) {
      const conversationKey = keyToString(key);
      if (pollId !== undefined) this.notePollReading(key.platform, pollId);
      if (pollId !== undefined && isHanded === true) this.handedPollByConversation.set(conversationKey, pollId);
      const previous = priorities[conversationKey];
      if (checkIsSamePriority(previous, priority)) continue;
      if (priority === null) delete priorities[conversationKey];
      else priorities[conversationKey] = { ...priority, seenAt: this.now() };
      isChanged = true;
      if (waitingKeys.has(conversationKey) && getTrackerPriorityRank(previous) !== getTrackerPriorityRank(priority)) {
        console.log(`[tasks] ${conversationKey} priority ${formatPriorityForLog(previous)} → ${formatPriorityForLog(priority)}, re-ordered`);
      }
    }
    if (!isChanged) return;
    this.deps.store.setTrackerPriorities(priorities);
    await this.deps.store.flush();
  }

  /** A reading of poll `pollId` of `platform`: a new number starts a poll, the last one being complete only if `pruneWaiting` said so. */
  private notePollReading(platform: PlatformId, pollId: number): void {
    const polls = this.pollsByPlatform.get(platform);
    if (polls === undefined) this.pollsByPlatform.set(platform, { currentPollId: pollId, lastCompletePollId: null });
    else if (polls.currentPollId !== pollId) polls.currentPollId = pollId;
  }

  /**
   * @description The rank `key`'s conversation waits with (`priority.ts`: negative = higher), as its tracker last gave it; `0` for a
   * conversation with no priority and for a Telegram topic (no tracker gives one a priority).
   */
  getConversationPriorityRank(key: SessionKey): number {
    return getTrackerPriorityRank(this.deps.store.getTrackerPriorities()[keyToString(key)]);
  }

  /**
   * @description Drop the stored priorities of the conversations that no longer need one — no place in the wait list and not kept by
   * `checkIsKept` (the boot keeps those with an open request or a session record) — so the record does not grow with every issue
   * a poll ever read.
   */
  prunePriorities(checkIsKept: (key: SessionKey) => boolean): void {
    const priorities = this.deps.store.getTrackerPriorities();
    const waitingKeys = new Set(this.deps.store.getTaskAgentWaitList().map((entry) => entry.conversationKey));
    const kept = Object.fromEntries(Object.entries(priorities).filter(([conversationKey]) => {
      const key = tryKeyFromString(conversationKey);
      return key !== null && (waitingKeys.has(conversationKey) || checkIsKept(key));
    }));
    if (Object.keys(kept).length !== Object.keys(priorities).length) this.deps.store.setTrackerPriorities(kept);
  }

  /** @description The granted conversation's request is open (and counted by the ledger now): drop the reservation and its place in the list. */
  noteStarted(key: SessionKey): void {
    const conversationKey = keyToString(key);
    this.reservedConversationKeys.delete(conversationKey);
    // A pause place's pause was lifted for this start (its resume, or a newer request of its issue): nothing ends here.
    this.removeWaiting((entry) => entry.conversationKey === conversationKey, null);
  }

  /**
   * @description The granted conversation could not open its request: the slot goes back and a place in the list (if any) stays, but
   * the place no longer holds up the ones behind it. The {@link taskAgentStartFailureLimit}th failure in a row moves it to the end
   * of the list — so the priority order puts it behind the other places of its priority — (logged once) and gives it a fresh start
   * there. A conversation with no place has nothing to move: it asks again at its next poll.
   */
  noteStartFailed(key: SessionKey): void {
    const conversationKey = keyToString(key);
    this.reservedConversationKeys.delete(conversationKey);
    const waitList = this.deps.store.getTaskAgentWaitList();
    const place = waitList.find((entry) => entry.conversationKey === conversationKey);
    if (!place) return;
    const failedCount = (this.failedStartCounts.get(conversationKey) ?? 0) + 1;
    if (failedCount < taskAgentStartFailureLimit) {
      this.failedStartCounts.set(conversationKey, failedCount);
      return;
    }
    this.failedStartCounts.delete(conversationKey);
    this.deps.store.setTaskAgentWaitList([...waitList.filter((entry) => entry !== place), place]);
    console.warn(`[tasks] ${conversationKey} failed to start ${taskAgentStartFailureLimit} times in a row; it moves behind the other places of its priority in the wait list`);
  }

  /**
   * @description The conversation no longer waits (its hand-over was withdrawn, refused or handled another way): drop its place.
   * `checkIsDropped` narrows it to the waiting trigger it is about (a connector that waits for a slot on more than one kind of
   * trigger drops only the kind it decided on); absent — whatever waits.
   */
  dropWaiting(key: SessionKey, checkIsDropped: (triggerId: string) => boolean = () => true): void {
    const conversationKey = keyToString(key);
    // A pause place is no trigger's: a decision that ends its newer trigger's wait only puts its own `pause:` trigger back.
    this.restorePausePlaceTrigger((entry) => entry.conversationKey === conversationKey && checkIsDropped(entry.triggerId));
    this.removeWaiting((entry) => entry.conversationKey === conversationKey && !checkIsPausePlace(entry) && checkIsDropped(entry.triggerId));
  }

  /** The pause places `checkIsRestored` names wait on their own `pause:` trigger again. */
  private restorePausePlaceTrigger(checkIsRestored: (entry: TaskAgentWaitEntry) => boolean): void {
    const waitList = this.deps.store.getTaskAgentWaitList();
    let isChanged = false;
    const restored = waitList.map((entry) => {
      if (!checkIsPausePlace(entry) || !checkIsRestored(entry)) return entry;
      const triggerId = getPausePlaceTriggerId(entry.pausedRequestIds ?? []);
      if (entry.triggerId === triggerId) return entry;
      isChanged = true;
      return { ...entry, triggerId };
    });
    if (isChanged) this.deps.store.setTaskAgentWaitList(restored);
  }

  /** @description The pause places of `platform`'s conversations, in the order they start: each conversation's key and its waiting trigger. */
  listPaused(platform: PlatformId): Array<{ key: SessionKey; triggerId: string }> {
    const pausedKeys = new Set(this.deps.store.getTaskAgentWaitList().filter(checkIsPausePlace).map((entry) => entry.conversationKey));
    return this.listWaiting(platform).filter((place) => pausedKeys.has(keyToString(place.key)));
  }

  /** @description How many conversations of `key`'s tracker project hold a slot now, reservations included (the count a pause decides on). */
  getProjectRunningCount(key: SessionKey): number {
    return countRunningByProject(this.getPauseHolders(this.deps.store.getTrackerPriorities())).get(getTrackerProject(key)) ?? 0;
  }

  /** @description Every pause place in the list, in its persisted order (copies). */
  listPausePlaces(): TaskAgentWaitEntry[] {
    return this.deps.store.getTaskAgentWaitList().filter(checkIsPausePlace);
  }

  /** @description `key`'s pause place, or `undefined` when it has none (a copy). */
  getPausePlace(key: SessionKey): TaskAgentWaitEntry | undefined {
    const conversationKey = keyToString(key);
    return this.deps.store.getTaskAgentWaitList().find((entry) => entry.conversationKey === conversationKey && checkIsPausePlace(entry));
  }

  /** @description Change `key`'s pause place (its comment landed, say); nothing when it has none. Debounced. */
  updatePausePlace(key: SessionKey, update: Partial<Pick<TaskAgentWaitEntry, 'isNoticePending'>>): void {
    const conversationKey = keyToString(key);
    const waitList = this.deps.store.getTaskAgentWaitList();
    if (!waitList.some((entry) => entry.conversationKey === conversationKey && checkIsPausePlace(entry))) return;
    this.deps.store.setTaskAgentWaitList(waitList.map((entry) => (entry.conversationKey === conversationKey && checkIsPausePlace(entry) ? { ...entry, ...update } : entry)));
  }

  /**
   * @description Write a pause place back for `key` (the boot found its requests marked paused and no place naming them): at the head of
   * its rank, behind the earlier pause places of that rank, its comment taken as posted. Logged by the caller. Debounced.
   */
  restorePausePlace(key: SessionKey, pausedRequestIds: readonly string[], reason: TaskPauseReason): void {
    const conversationKey = keyToString(key);
    const priorities = this.deps.store.getTrackerPriorities();
    const kept = this.deps.store.getTaskAgentWaitList().filter((entry) => entry.conversationKey !== conversationKey);
    kept.splice(getPausePlaceIndex(kept, priorities, getTrackerPriorityRank(priorities[conversationKey])), 0, {
      conversationKey,
      triggerId: getPausePlaceTriggerId(pausedRequestIds),
      queuedAt: this.now(),
      pausedRequestIds: [...pausedRequestIds],
      pauseReason: reason,
    });
    this.deps.store.setTaskAgentWaitList(kept);
  }

  /**
   * @description Remove `key`'s pause place without a resume (its issue no longer handed, a dropped place found at boot): `isCancelled`
   * — its paused requests are to close `cancelled` ({@link TaskAgentSlotsDeps.onPauseEnded} runs after). Nothing when it has none.
   */
  cancelPause(key: SessionKey, isCancelled = true): void {
    const conversationKey = keyToString(key);
    this.removeWaiting((entry) => entry.conversationKey === conversationKey && checkIsPausePlace(entry), isCancelled);
  }

  /** @description The places of `platform`'s conversations in the list, in the order they start: each conversation's key and its waiting trigger. */
  listWaiting(platform: PlatformId): Array<{ key: SessionKey; triggerId: string }> {
    return this.orderWaitingEntries(this.deps.store.getTaskAgentWaitList(), this.deps.store.getTrackerPriorities()).flatMap((entry) => {
      const key = tryKeyFromString(entry.conversationKey);
      return key !== null && key.platform === platform ? [{ key, triggerId: entry.triggerId }] : [];
    });
  }

  /**
   * @description Drop the places of `platform`'s conversations that `checkIsStillWaiting` no longer vouches for — a connector's
   * poll calls it after a complete poll with what it found (an issue that left the hand-over statuses is no longer waiting).
   */
  pruneWaiting(platform: PlatformId, checkIsStillWaiting: (key: SessionKey) => boolean): void {
    // A complete poll: what it found handed counts for the pause's pick until the next one completes.
    const polls = this.pollsByPlatform.get(platform);
    if (polls !== undefined) polls.lastCompletePollId = polls.currentPollId;
    this.removeWaiting((entry) => {
      const key = tryKeyFromString(entry.conversationKey);
      return key !== null && key.platform === platform && !checkIsStillWaiting(key);
    });
  }

  /** @description Drop the places of conversations nobody in this process serves any more (a connector taken out of `CONNECTORS`): they could never start and would hold up the others. */
  dropUnserved(checkIsServed: (key: SessionKey) => boolean): void {
    this.removeWaiting((entry) => {
      const key = tryKeyFromString(entry.conversationKey);
      return key === null || !checkIsServed(key);
    });
  }

  /**
   * Remove the places `checkIsRemoved` names. A PAUSE place removed here goes without a resume (`isPauseCancelled`: the cancel path; a
   * start — {@link noteStarted} — passes `null`: its pause was lifted for the start): {@link TaskAgentSlotsDeps.onPauseEnded} is told
   * after the change.
   */
  private removeWaiting(checkIsRemoved: (entry: TaskAgentWaitEntry) => boolean, isPauseCancelled: boolean | null = true): void {
    const waitList = this.deps.store.getTaskAgentWaitList();
    const kept = waitList.filter((entry) => !checkIsRemoved(entry));
    if (kept.length === waitList.length) return;
    const removedPausePlaces: TaskAgentWaitEntry[] = [];
    for (const entry of waitList) {
      if (!checkIsRemoved(entry)) continue;
      this.failedStartCounts.delete(entry.conversationKey);
      if (checkIsPausePlace(entry)) removedPausePlaces.push(entry);
    }
    this.deps.store.setTaskAgentWaitList(kept);
    if (isPauseCancelled === null) return;
    for (const place of removedPausePlaces) this.notePauseEnded(place, isPauseCancelled);
  }

  /** Tell the owner of the pauses that `place` went without a resume — after the change that removed it, never inside it. */
  private notePauseEnded(place: TaskAgentWaitEntry, isCancelled: boolean): void {
    const key = tryKeyFromString(place.conversationKey);
    if (key === null) return;
    console.log(`[tasks] ${place.conversationKey} pause ended without a resume (${isCancelled ? 'its issue is no longer handed' : 'its paused requests closed'})`);
    const end: TaskPauseEnd = { pausedRequestIds: place.pausedRequestIds ?? [], isCancelled };
    queueMicrotask(() => {
      try {
        this.deps.onPauseEnded?.(key, end);
      } catch (error) {
        console.warn(`[tasks] the end of the pause of ${place.conversationKey} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  /**
   * @description The cap, the conversations working and the conversations waiting, those by priority. Reading the cap here notices a
   * raise like any read outside a poll (see {@link TaskAgentSlots.noteLimitMayHaveChanged}).
   */
  getStatus(): TaskAgentSlotStatus {
    const maxConcurrent = this.readMaxConcurrent(true);
    const occupied = this.getOccupiedConversationKeys();
    const priorities = this.deps.store.getTrackerPriorities();
    const waiting = this.orderWaitingEntries(this.getWaitingEntries(occupied), priorities);
    const pausedCount = waiting.filter(checkIsPausePlace).length;
    const runningByProject = [...countRunningByProject(this.getPauseHolders(priorities))]
      .sort((left, right) => right[1] - left[1])
      .map(([project, count]) => ({ project, count }));
    const openOfferCount = waiting.filter((entry) => entry.offer?.state === 'open' && entry.offer.decision !== 'wait').length;
    const waitingByLabel: WaitingPriorityCount[] = [];
    for (const entry of waiting) {
      const label = priorities[entry.conversationKey]?.label ?? null;
      const group = waitingByLabel.find((candidate) => candidate.label === label);
      if (group) group.count += 1;
      else waitingByLabel.push({ label, count: 1 });
    }
    return { maxConcurrent, runningCount: occupied.size, waitingCount: waiting.length, waitingByLabel, pausedCount, runningByProject, openOfferCount, isProjectBalanceOn: this.checkIsProjectBalanceOn() };
  }

  /**
   * The cap in force. `isWakingOnRaise`: when it went up since the last read and somebody waits, the listeners are woken — a raise
   * is room for the waiting issues, found by whoever reads it first (the `/task_agents` screen, a hand edit of `settings.json`).
   */
  private readMaxConcurrent(isWakingOnRaise: boolean): number {
    const maxConcurrent = this.deps.getMaxConcurrent();
    const previous = this.lastReadMaxConcurrent;
    this.lastReadMaxConcurrent = maxConcurrent;
    if (isWakingOnRaise && previous !== null && checkIsTaskAgentLimitRaised(previous, maxConcurrent)) this.wakeListenersWhileWaiting();
    return maxConcurrent;
  }

  /**
   * @description The cap may have changed — General's value was just written: read it, and wake the listeners when it went up while
   * somebody waits. A hand edit of `settings.json` is noticed the same way, by the first read that is not a poll's own check-in.
   */
  noteLimitMayHaveChanged(): void {
    this.readMaxConcurrent(true);
  }

  /**
   * @description The balancer may have been turned on or off (General's row): the listeners look again while somebody waits — the fair
   * order and the offers apply at once; an off ends the open offers at the next question.
   */
  noteProjectBalanceMayHaveChanged(): void {
    this.wakeListenersWhileWaiting();
  }

  /**
   * @description Be told when a slot may have freed while someone waits for one (a connector polls again at once, instead of at
   * its next interval). Returns the function that stops the listening.
   */
  onSlotFreed(listener: () => void): () => void {
    this.slotFreedListeners.add(listener);
    return () => {
      this.slotFreedListeners.delete(listener);
    };
  }

  /**
   * @description The request ledger's word that a request closed: a hand-over that is not merely replaced by a newer one of its
   * conversation may have freed a slot, which wakes the listeners — only while somebody waits. It runs inside the ledger's own
   * close, so the listeners get the news, not the state: they act after the close completed.
   */
  noteRequestClosed(closed: ClosedRequestRecord): void {
    if (!checkIsSlotHoldingOrigin(closed.origin) || closed.closeReason === 'superseded') return;
    if (closed.isPriorityPaused === true) {
      this.removePausedRequestId(closed.conversationKey, closed.id);
      return;
    }
    this.wakeListenersWhileWaiting();
  }

  /** A paused request closed by itself: its id leaves its pause place; the last one gone, the place goes without a resume. */
  private removePausedRequestId(conversationKey: string, requestId: string): void {
    const waitList = this.deps.store.getTaskAgentWaitList();
    const place = waitList.find((entry) => entry.conversationKey === conversationKey && entry.pausedRequestIds?.includes(requestId) === true);
    if (place === undefined) return;
    const pausedRequestIds = (place.pausedRequestIds ?? []).filter((id) => id !== requestId);
    if (pausedRequestIds.length > 0) {
      const triggerId = place.triggerId === getPausePlaceTriggerId(place.pausedRequestIds ?? []) ? getPausePlaceTriggerId(pausedRequestIds) : place.triggerId;
      this.deps.store.setTaskAgentWaitList(waitList.map((entry) => (entry === place ? { ...entry, pausedRequestIds, triggerId } : entry)));
      return;
    }
    this.removeWaiting((entry) => entry.conversationKey === conversationKey && checkIsPausePlace(entry), false);
  }

  /**
   * @description The request ledger's word that the wake-up engine gave up on a request (it stays open, but holds no slot any more):
   * the same wake-up as a close.
   */
  noteRequestWakeStopped(request: Pick<OpenRequestState, 'origin'>): void {
    if (!checkIsSlotHoldingOrigin(request.origin)) return;
    this.wakeListenersWhileWaiting();
  }

  private wakeListenersWhileWaiting(): void {
    if (this.deps.store.getTaskAgentWaitList().length === 0) return;
    for (const listener of this.slotFreedListeners) {
      try {
        listener();
      } catch (error) {
        console.warn(`[tasks] a slot listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
