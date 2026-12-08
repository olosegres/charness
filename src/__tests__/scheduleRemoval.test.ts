/**
 * @description The ONE schedule removal (`scheduler/scheduleRemoval.ts`) every remover shares — `schedule_cancel`, `/sleep`, the end of a
 * quiet worker watch: the job goes with its timer, the alert pins an earlier version recorded on it and its status line. Its wording in
 * `schedule_cancel`'s answer: `schedulerMcp.test.ts` › "schedule_cancel of a check unpins the alerts…".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { removeScheduleCompletely, type ScheduleRemovalPorts } from '../scheduler/scheduleRemoval';
import type { ScheduleRecord } from '../scheduler/types';

const threadKey = '-1001111111111:42';
const createdAt = '2026-12-08T10:00:00.000Z';

function createWatch(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'watch-1',
    threadKey,
    name: 'watch builder',
    spec: { kind: 'cron', cronExpr: '*/5 * * * *' },
    prompt: 'Read the result.',
    createdBy: 'agent',
    createdAt,
    updatedAt: createdAt,
    nextRunAt: null,
    deliveryKind: 'check',
    checkCommand: 'kill -0 4242',
    ...overrides,
  };
}

/** Ports over an in-memory store; every call is logged in order, the store's state included. */
function createPorts(records: ScheduleRecord[], stillPinned: readonly number[] = []) {
  const schedules: Record<string, ScheduleRecord> = Object.fromEntries(records.map((record) => [record.id, record]));
  const calls: string[] = [];
  const ports: ScheduleRemovalPorts = {
    store: {
      getSchedules: () => ({ ...schedules }),
      removeSchedule: async (id) => {
        delete schedules[id];
        calls.push(`remove ${id}`);
      },
      flush: async () => {
        calls.push('flush');
      },
    },
    disarmJob: (jobId) => calls.push(`disarm ${jobId}`),
    unpinMessages: async (key, messageIds) => {
      calls.push(`unpin ${key} ${messageIds.join(',')} (job ${schedules['watch-1'] ? 'still there' : 'gone'})`);
      return messageIds.filter((messageId) => stillPinned.includes(messageId));
    },
    deleteMessage: async (key, messageId) => {
      calls.push(`delete ${key} ${messageId} (job ${schedules['watch-1'] ? 'still there' : 'gone'})`);
    },
  };
  return { ports, calls, schedules };
}

describe('removing a schedule with what it left in the topic', () => {
  it('the job, its timer, the alert pins an earlier version recorded and its status line go — the record first, flushed, then the topic', async () => {
    const { ports, calls, schedules } = createPorts([createWatch({ alertPinMessageIds: [501, 502], statusMessageId: 733 })]);
    const removal = await removeScheduleCompletely(ports, 'watch-1');
    assert.deepEqual(removal, { unpinnedAlertCount: 2, stillPinnedAlertCount: 0, isStatusLineDeleted: true });
    assert.equal(schedules['watch-1'], undefined);
    assert.deepEqual(calls, ['remove watch-1', 'disarm watch-1', 'flush', `unpin ${threadKey} 501,502 (job gone)`, `delete ${threadKey} 733 (job gone)`]);
  });

  it('reads the record at the removal, not the caller\'s copy: a status line posted since is the one deleted', async () => {
    const { ports, calls } = createPorts([createWatch({ statusMessageId: 900 })]);
    await removeScheduleCompletely(ports, 'watch-1');
    assert.ok(calls.includes(`delete ${threadKey} 900 (job gone)`));
  });

  it('counts the alerts Telegram did not unpin apart: they stay pinned', async () => {
    const { ports } = createPorts([createWatch({ alertPinMessageIds: [701, 702, 703] })], [702]);
    assert.deepEqual(await removeScheduleCompletely(ports, 'watch-1'), { unpinnedAlertCount: 2, stillPinnedAlertCount: 1, isStatusLineDeleted: false });
  });

  it('a job with nothing in the topic unpins and deletes nothing; a job already gone is `null` and touches nothing', async () => {
    const { ports, calls } = createPorts([createWatch()]);
    assert.deepEqual(await removeScheduleCompletely(ports, 'watch-1'), { unpinnedAlertCount: 0, stillPinnedAlertCount: 0, isStatusLineDeleted: false });
    assert.deepEqual(calls, ['remove watch-1', 'disarm watch-1', 'flush']);
    assert.equal(await removeScheduleCompletely(ports, 'watch-1'), null);
    assert.equal(calls.length, 3, 'nothing more');
  });
});
