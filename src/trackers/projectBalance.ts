import type { RequestOrigin } from '../requests/types';
import { compareWaitPlaces, orderWaitPlaces } from './priority';
import { checkIsCrowdedProject, checkIsPauseProtected, countRunningByProject, type PauseHolder } from './priorityPause';
import type { TaskAgentOffer } from './types';

/**
 * @description The per-project balancer of the task-agent wait list (S4c), pure and tracker-neutral (a project is `platform:space`,
 * `priorityPause.ts` `getTrackerProject`). With `settings.json` `taskAgents.projectBalance` on:
 *
 *  - the fair ORDER: within one priority rank, the places of STARVED projects (a place in the list, no running issue) start first,
 *    then the list order as before — priority stays first;
 *  - the OFFER: for each starved project, its first hand-over place of an issue the poll finds handed, with no offer yet (open or
 *    failed) and no «wait» answer, gets an offer written by its own agent to its requester — pause the newest issue of a crowded
 *    project (two or more running) and let this one in, or wait in the queue; one unanswered offer per project at a time;
 *  - a person's «take» pauses that victim (`pickBalanceVictim`) once; no answer, or «wait», pauses nothing.
 */

/** The origin attribute that marks a tracker request of the queue (S4c): the balancer's offer, or a person's reply to it. */
export const queueRequestAttribute = 'queue';

/** An origin attribute of a queue request: its requester's display name, for the mention its answer opens and the «take» it records. */
export const queueRequesterNameAttribute = 'queueRequesterName';

/** @name QueueRequestKind @description A queue request: the agent writes the offer (`offer`), or answers a person's reply to it (`reply`). */
export type QueueRequestKind = 'offer' | 'reply';

/** @description The queue kind of a request's origin, or `null` for any other request. */
export function getQueueRequestKind(origin: Pick<RequestOrigin, 'attributes'>): QueueRequestKind | null {
  const kind = origin.attributes[queueRequestAttribute];
  return kind === 'offer' || kind === 'reply' ? kind : null;
}

/** @description The projects that wait and run nothing: a place in the list (`waitingProjects`), no running issue. */
export function getStarvedProjects(waitingProjects: Iterable<string>, runningByProject: ReadonlyMap<string, number>): Set<string> {
  return new Set([...waitingProjects].filter((project) => (runningByProject.get(project) ?? 0) === 0));
}

/** @name BalancedWaitPlace @description A waiting place as the fair order sees it: its rank, its project and its index in the list. */
export interface BalancedWaitPlace {
  rank: number;
  project: string;
  listIndex: number;
}

/** @description The fair order: rank, then a starved project's place first, then the place in the list. */
export function compareBalancedWaitPlaces(left: BalancedWaitPlace, right: BalancedWaitPlace, starvedProjects: ReadonlySet<string>): number {
  return left.rank - right.rank
    || Number(starvedProjects.has(right.project)) - Number(starvedProjects.has(left.project))
    || left.listIndex - right.listIndex;
}

/**
 * @description `places` (in their list order) in the order they start: with the balancer on the fair order
 * ({@link compareBalancedWaitPlaces}); off — today's order exactly (`priority.ts` `orderWaitPlaces`).
 */
export function orderBalancedWaitPlaces<TPlace>(
  places: readonly TPlace[],
  getRank: (place: TPlace) => number,
  getProject: (place: TPlace) => string,
  starvedProjects: ReadonlySet<string>,
  isOn: boolean,
): TPlace[] {
  if (!isOn) return orderWaitPlaces(places, getRank);
  return places
    .map((place, listIndex) => ({ place, rank: getRank(place), project: getProject(place), listIndex }))
    .sort((left, right) => compareBalancedWaitPlaces(left, right, starvedProjects) || compareWaitPlaces(left, right))
    .map(({ place }) => place);
}

/**
 * @name OfferCandidatePlace
 * @description A waiting place as the offer's choice sees it: `isHandOverPlace` — it waits on a hand-over (a comment's, a mention's and
 * a pause place never get an offer: their issue's comments are read by another scan); `isHanded` — the poll found its issue handed.
 */
export interface OfferCandidatePlace {
  conversationKey: string;
  project: string;
  isHandOverPlace: boolean;
  isHanded: boolean;
  offer?: TaskAgentOffer;
}

/** A place whose offer still waits for an answer (or for its «take» to act): no second offer in its project meanwhile. */
function checkIsOfferPending(offer: TaskAgentOffer | undefined): boolean {
  return offer?.state === 'open' && offer.decision !== 'wait';
}

/**
 * @description The places that get an offer now (`orderedPlaces` in the wait order): per starved project, its FIRST hand-over place of a
 * handed issue with no offer (open or failed) and no «wait» answer — none while another place of the project has an offer pending (one
 * unanswered offer per project at a time); a «wait» passes the offer on to the project's next such place.
 */
export function findOfferPlaces(orderedPlaces: readonly OfferCandidatePlace[], starvedProjects: ReadonlySet<string>): string[] {
  const chosen: string[] = [];
  for (const project of starvedProjects) {
    const ofProject = orderedPlaces.filter((place) => place.project === project);
    if (ofProject.some((place) => checkIsOfferPending(place.offer))) continue;
    const next = ofProject.find((place) => place.isHandOverPlace && place.isHanded
      && place.offer?.state !== 'open' && place.offer?.state !== 'failed' && place.offer?.decision !== 'wait');
    if (next !== undefined) chosen.push(next.conversationKey);
  }
  return chosen;
}

/**
 * @name BalanceVictimInput
 * @description `takerRank` — the waiting issue's rank: a victim is NOT of a higher priority (a lower-priority issue never stops a more
 * urgent one).
 */
export interface BalanceVictimInput {
  holders: readonly PauseHolder[];
  takerRank: number;
  nowMs: number;
  protectionMs: number;
}

/** @description The holders a balance pause may take: of a crowded project, a hand-over's slot, not top, not above the taker, not protected. */
export function listBalanceVictims(input: BalanceVictimInput): PauseHolder[] {
  const { holders, takerRank, nowMs, protectionMs } = input;
  const runningByProject = countRunningByProject(holders);
  return holders.filter((holder) => holder.isHandOverHeld && !holder.isTop && holder.rank >= takerRank
    && checkIsCrowdedProject(holder, runningByProject) && !checkIsPauseProtected(holder, nowMs, protectionMs));
}

/**
 * @description The conversation the balancer offers to pause (owner: «the most recent, it has worked very little»): among
 * {@link listBalanceVictims} the NEWEST start; `null` — none, no offer.
 */
export function pickBalanceVictim(input: BalanceVictimInput): string | null {
  const ordered = [...listBalanceVictims(input)].sort((left, right) => right.startedAt - left.startedAt || left.conversationKey.localeCompare(right.conversationKey));
  return ordered[0]?.conversationKey ?? null;
}

/**
 * @description The conversation an offer's place would pause now: the one its offer named (`offeredVictimKey`, the issue the person read
 * in the offer comment) while it may still be paused ({@link listBalanceVictims}), else a fresh {@link pickBalanceVictim}. The issue the
 * person was told about stays the one shown and paused — after a «wait» too — until it no longer qualifies.
 */
export function pickOfferedBalanceVictim(input: BalanceVictimInput, offeredVictimKey: string | undefined): string | null {
  if (offeredVictimKey !== undefined && listBalanceVictims(input).some((holder) => holder.conversationKey === offeredVictimKey)) return offeredVictimKey;
  return pickBalanceVictim(input);
}
