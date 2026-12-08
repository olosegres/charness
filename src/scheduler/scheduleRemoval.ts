/**
 * @description Removing a schedule for good — the ONE way every remover does it: `schedule_cancel` (the agent), `/sleep` (the operator)
 * and the end of a quiet worker watch (`delivery.ts`). The job goes with everything it left in the topic: its record, its timer, the
 * alert pins an earlier version recorded on it (`ScheduleRecord.alertPinMessageIds` — nothing else would ever unpin them once the job
 * is gone) and its status line (a «⏳ works …» line under a job that no longer exists would be false). Lives apart from `bot.ts` (a
 * test cannot import it) over ports.
 */

import type { StateStore } from '../state';
import type { ScheduleDeliveryDeps } from './delivery';

/** @name ScheduleRemovalPorts @description What removing a schedule needs: the store, the engine's disarm, the topic's unpin and delete. */
export interface ScheduleRemovalPorts extends Pick<ScheduleDeliveryDeps, 'unpinMessages' | 'deleteMessage'> {
  store: Pick<StateStore, 'getSchedules' | 'removeSchedule' | 'flush'>;
  /** Stop the job's timer. */
  disarmJob: (jobId: string) => void;
}

/**
 * @name ScheduleRemoval
 * @description What a removal cleaned up besides the job: the legacy alert pins it unpinned and those Telegram did not unpin (they stay
 * pinned — the caller may say so), and whether a status line was deleted.
 */
export interface ScheduleRemoval {
  unpinnedAlertCount: number;
  stillPinnedAlertCount: number;
  isStatusLineDeleted: boolean;
}

/**
 * @description Remove the job `jobId` with what it left in the topic; `null` when there is no such job (removed meanwhile). The record
 * is read at the removal, never taken from the caller: a run that posted a status line since the caller looked recorded it there. It
 * goes first and is flushed at once — a crash after leaves an orphan message in the topic, never a record pointing at a message that
 * was already deleted; a run still posting a line has it refused for the removed job and deletes it itself (`recordCheckStatusLine`).
 */
export async function removeScheduleCompletely(ports: ScheduleRemovalPorts, jobId: string): Promise<ScheduleRemoval | null> {
  const record = ports.store.getSchedules()[jobId];
  if (!record) return null;
  await ports.store.removeSchedule(jobId);
  ports.disarmJob(jobId);
  await ports.store.flush();
  const alertPins = record.alertPinMessageIds ?? [];
  const stillPinned = alertPins.length > 0 ? await ports.unpinMessages(record.threadKey, alertPins) : [];
  if (record.statusMessageId !== undefined) await ports.deleteMessage(record.threadKey, record.statusMessageId);
  return {
    unpinnedAlertCount: alertPins.length - stillPinned.length,
    stillPinnedAlertCount: stillPinned.length,
    isStatusLineDeleted: record.statusMessageId !== undefined,
  };
}
