/**
 * @description What a picked OpenCode account waits for, in the words of the topic and of `/status`: the turn that runs, or, with no
 * turn, the work the agent left running (a dev server may run for hours, so it is named).
 */

import { t } from '../i18n';

/** That the topic switches to the account `name` later, and when: after `work`, or after the current turn when there is none to name. */
export function formatOpenCodeMoveWait(name: string, work: string | null): string {
  return work === null ? t('accounts.openCodeMoveDeferred', { name }) : t('accounts.openCodeMoveWaitsForWork', { name, work });
}
