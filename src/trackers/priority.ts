import type { TrackerPriority } from './types';

/**
 * @description The priority order of the task-agent wait list, tracker-neutral: a connector maps its tracker's priority to a
 * {@link TrackerPriority} (Jira: `connectors/jira/priorityOrder.ts`), and the slots order the waiting places by it
 * (`taskAgentSlots.ts`). Nothing here knows a tracker's names or ids: the rank is the priority's place in the tracker's own
 * ordered list, counted from the list's middle, so a site with five levels (Highest … Lowest) and one with three rank alike
 * around the default. No aging: a low priority waits as long as higher ones keep coming.
 */

/** The rank of a conversation with no priority, of a priority its tracker's list does not name, and of a Telegram topic. */
export const defaultTrackerPriorityRank = 0;

/** @description The rank a conversation waits with: its priority's, or {@link defaultTrackerPriorityRank} when it has none. */
export function getTrackerPriorityRank(priority: Pick<TrackerPriority, 'rank'> | null | undefined): number {
  return priority?.rank ?? defaultTrackerPriorityRank;
}

/**
 * @description The priority at `index` of a tracker's ordered list of `count` priorities, highest first. The rank counts from the
 * list's middle entry — of an even list the lower of the two middle ones, so an issue without a priority never ranks above an
 * explicit upper-half one —: Medium of Highest … Lowest is `0`, High `-1`, Highest `-2`, Low `1`, Lowest `2`. The first entry is
 * the top level.
 */
export function createTrackerPriority(index: number, count: number, label: string): TrackerPriority {
  return { rank: index - Math.floor(count / 2), label, isTop: index === 0 };
}

/** @name RankedWaitPlace @description A waiting place as the order sees it: its rank and its index in the persisted list. */
export interface RankedWaitPlace {
  rank: number;
  listIndex: number;
}

/**
 * @description The wait list's order: rank first (a higher priority — a lower rank — goes first), then the place in the list, so
 * the list's own order (oldest first, a place moved to the end after its failed starts last) holds within a rank.
 */
export function compareWaitPlaces(left: RankedWaitPlace, right: RankedWaitPlace): number {
  return left.rank - right.rank || left.listIndex - right.listIndex;
}

/**
 * @description `places`, given in their list order, ordered by {@link compareWaitPlaces}. A place appended to the end of the list
 * lands behind every place of its rank or a higher one and ahead of every lower one.
 */
export function orderWaitPlaces<TPlace>(places: readonly TPlace[], getRank: (place: TPlace) => number): TPlace[] {
  return places
    .map((place, listIndex) => ({ place, rank: getRank(place), listIndex }))
    .sort(compareWaitPlaces)
    .map(({ place }) => place);
}
