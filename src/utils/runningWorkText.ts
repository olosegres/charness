/** @description The work an agent runs beside its turn (commands, sub-agents), named in one line for the topic: a list of ids or a bare count says nothing. */

import type { ClaudeBackgroundTask } from './claudeStreamJson';
import { cutButtonLabel } from './cutButtonLabel';

/** The longest name of one work: a command may be a whole script. */
const workNameMaxLength = 60;
/** How many are named; the rest is counted. */
const namedWorkLimit = 3;

/** The work by name (`«npm run dev», «research the API», +2`); `null` with none. */
export function formatRunningWork(tasks: readonly ClaudeBackgroundTask[]): string | null {
  if (tasks.length === 0) return null;
  const names = tasks.slice(0, namedWorkLimit).map(({ taskId, description }) => (description ? `«${cutButtonLabel(description.replace(/\s+/g, ' ').trim(), workNameMaxLength)}»` : taskId));
  if (tasks.length > namedWorkLimit) names.push(`+${tasks.length - namedWorkLimit}`);
  return names.join(', ');
}
