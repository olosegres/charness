import type { JiraClient, JiraIssue, JiraPriority } from './client';
import { createTrackerPriority, defaultTrackerPriorityRank } from '../../trackers/priority';
import type { TrackerPriority } from '../../trackers/types';

/**
 * @description The site's priorities in its own order (`GET /priority/search`: highest first — inferred, Jira's docs are silent), kept in
 * memory, and what an issue's `priority` field ranks as in the task-agent wait list (`trackers/priority.ts`). Ranked by the
 * priority's PLACE in that list, never by its name: a site that renamed or added levels orders the same way its admin does. The
 * middle level stands in for the default (Medium of Highest … Lowest is rank 0), since under priority schemes no priority of the
 * list is marked default. The list is read in the setup check, again every hour and when an issue names a priority it does not
 * hold (at most once per {@link jiraPriorityUnknownRereadMinMs}). A list that cannot be read is not the setup's fault: one warning,
 * and every issue ranks 0 — the wait list is FIFO — until a read works.
 */

/** How old the list may get before a poll reads it again: an admin may add, rename or re-order the priorities. */
export const jiraPriorityListRefreshMs = 60 * 60 * 1000;
/** The soonest the list is read again because an issue names a priority it does not hold. */
export const jiraPriorityUnknownRereadMinMs = 10 * 60 * 1000;

/** An issue's `priority` field: `null` (or absent) when the issue has none. */
export type JiraIssuePriority = JiraIssue['fields']['priority'];

export interface JiraPriorityOrderDeps {
  client: Pick<JiraClient, 'getPriorities'>;
  now: () => number;
}

export class JiraPriorityOrder {
  /** The site's priorities, highest first; empty before the first read that worked. */
  private priorities: readonly JiraPriority[] = [];
  /** When the list was last read, whether it worked or not; `null` before the first try. */
  private lastReadAt: number | null = null;
  /** The last read failed: its warning is out, and the next failure says nothing until a read works. */
  private isReadFailing = false;

  constructor(private readonly deps: JiraPriorityOrderDeps) {}

  /**
   * @description Read the site's list now. A list that differs from the one held is logged (`[jira] priorities: …`, the first read
   * included); a read that fails keeps the list held — none: every issue ranks 0 — with one warning until a read works again.
   * Never rejects.
   */
  async read(): Promise<void> {
    this.lastReadAt = this.deps.now();
    let priorities: JiraPriority[];
    try {
      priorities = await this.deps.client.getPriorities();
    } catch (error) {
      if (!this.isReadFailing) {
        console.warn(`[jira] the site's priority list could not be read, so issues wait for a task-agent slot in the order they came: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.isReadFailing = true;
      return;
    }
    this.isReadFailing = false;
    if (!checkIsSameList(this.priorities, priorities)) console.log(`[jira] priorities: ${priorities.map((priority) => priority.name).join(', ')}`);
    this.priorities = priorities;
  }

  /**
   * @description Before a poll ranks the issues it read, whose `priority` fields are `issuePriorities`: read the list again when it is
   * {@link jiraPriorityListRefreshMs} old, or when one of them is not in it and the last read is {@link jiraPriorityUnknownRereadMinMs}
   * old. Never rejects.
   */
  async refreshFor(issuePriorities: readonly JiraIssuePriority[]): Promise<void> {
    const sinceReadMs = this.lastReadAt === null ? Number.POSITIVE_INFINITY : this.deps.now() - this.lastReadAt;
    const isUnknownNamed = issuePriorities.some((priority) => priority && !this.priorities.some((listed) => listed.id === priority.id));
    if (sinceReadMs >= jiraPriorityListRefreshMs || (isUnknownNamed && sinceReadMs >= jiraPriorityUnknownRereadMinMs)) await this.read();
  }

  /**
   * @description What `priority` ranks as: its place in the site's list (`trackers/priority.ts` `createTrackerPriority`); a priority
   * the list does not hold ranks 0 under its own name; `null` for an issue without one.
   */
  toTrackerPriority(priority: JiraIssuePriority): TrackerPriority | null {
    if (!priority) return null;
    const index = this.priorities.findIndex((listed) => listed.id === priority.id);
    if (index === -1) return { rank: defaultTrackerPriorityRank, label: priority.name, isTop: false };
    return createTrackerPriority(index, this.priorities.length, priority.name);
  }
}

/** Two lists name the same priorities, by id and name, in the same order. */
function checkIsSameList(left: readonly JiraPriority[], right: readonly JiraPriority[]): boolean {
  return left.length === right.length && left.every((priority, index) => priority.id === right[index].id && priority.name === right[index].name);
}
