/**
 * @description What a picked OpenCode account waits for, in the words of the topic and of `/status`: the turn that runs, or, with no
 * turn, the work the agent left running (a dev server may run for hours, so it is named).
 */

import { t } from '../i18n';
import type { ClaudeBackgroundTask } from './claudeStreamJson';
import { cutButtonLabel } from './cutButtonLabel';

/** The longest name of one work: a command may be a whole script. */
const workNameMaxLength = 60;
/** How many are named; the rest is counted. */
const namedWorkLimit = 3;

/** The work left running, by name (`«npm run dev», «research the API», +2`); `null` with none. */
export function formatRunningWork(tasks: readonly ClaudeBackgroundTask[]): string | null {
  if (tasks.length === 0) return null;
  const names = tasks.slice(0, namedWorkLimit).map(({ taskId, description }) => (description ? `«${cutButtonLabel(description.replace(/\s+/g, ' ').trim(), workNameMaxLength)}»` : taskId));
  if (tasks.length > namedWorkLimit) names.push(`+${tasks.length - namedWorkLimit}`);
  return names.join(', ');
}

/** That the topic switches to the account `name` later, and when: after `work`, or after the current turn when there is none to name. */
export function formatOpenCodeMoveWait(name: string, work: string | null): string {
  return work === null ? t('accounts.openCodeMoveDeferred', { name }) : t('accounts.openCodeMoveWaitsForWork', { name, work });
}
