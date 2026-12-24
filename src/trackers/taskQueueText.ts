import type { TaskQueueIssue, TaskQueuePicture } from './taskAgentSlots';

/**
 * @description The queue as an agent reads it (S4c): `task_queue`'s answer and the picture an offer's prompt carries. Agent-facing,
 * English, tracker-neutral: an issue is named by its conversation's thread (a Jira issue key), a project by its space — never another
 * issue's title or text (the issue's watchers may not see those projects).
 */

const msPerMinute = 60 * 1000;
const minutesPerHour = 60;

/** @description How long ago `sinceMs` was, short: `9 min`, `3 h 5 min`. */
export function formatTaskQueueAge(sinceMs: number, nowMs: number): string {
  const minutes = Math.max(0, Math.floor((nowMs - sinceMs) / msPerMinute));
  if (minutes < minutesPerHour) return `${minutes} min`;
  const rest = minutes % minutesPerHour;
  return `${Math.floor(minutes / minutesPerHour)} h${rest === 0 ? '' : ` ${rest} min`}`;
}

/** @description An issue as the queue names it: `ABC-1302, Medium, 9 min` (no priority → none named). */
export function formatTaskQueueIssue(issue: TaskQueueIssue, nowMs: number): string {
  return [issue.key.thread, issue.priorityLabel, formatTaskQueueAge(issue.sinceMs, nowMs)].filter((part) => part !== null).join(', ');
}

/** A wall time of the instance's zone, `HH:MM`. */
function formatWallTime(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

/** @description The queue picture's lines (the offer line only for a place with an offer), as `task_queue` answers. */
export function formatTaskQueuePicture(picture: TaskQueuePicture, nowMs: number): string {
  const running = picture.runningByProject.map(({ space, count, newest }) => (newest === null ? `${space} ${count}` : `${space} ${count} (newest ${formatTaskQueueIssue(newest, nowMs)})`));
  const starved = picture.starvedSpaces.filter((space) => !picture.runningByProject.some((project) => project.space === space)).map((space) => `${space} 0`);
  const queue = picture.waiting.map((issue, index) => `${index + 1}. ${formatTaskQueueIssue(issue, nowMs)}${issue.isPaused ? ' (paused)' : ''}${issue.isThis ? ' ← this issue' : ''}`);
  const lines = [
    `Slots: ${picture.runningCount} of ${picture.maxConcurrent === 0 ? 'no limit' : picture.maxConcurrent} in use${picture.maxConcurrent === 0 ? '' : ` (cap ${picture.maxConcurrent})`} · project balance ${picture.isProjectBalanceOn ? 'on' : 'off'}`,
    `Running by project: ${[...running, ...starved].join(' · ') || 'nothing'}`,
    `Queue (start order): ${queue.join(' · ') || 'empty'}`,
  ];
  const { offer } = picture;
  if (offer !== null) {
    const answered = offer.decision === undefined ? 'not answered' : `answered «${offer.decision}»`;
    const victim = offer.victim === null ? 'no issue may be paused now' : `pause ${formatTaskQueueIssue(offer.victim, nowMs)} (newest start of a project running several)`;
    lines.push(`Offer for this issue: ${offer.state} since ${formatWallTime(offer.offeredAt)} — ${victim}; ${answered}.`);
  }
  return lines.join('\n');
}
