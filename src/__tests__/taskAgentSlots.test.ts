/**
 * @description The slots of the tracker task agents (`trackers/taskAgentSlots.ts`, decision D10): what holds a slot, who gets
 * the next free one, what is persisted, and who is told when one frees. Driven over a scripted ledger and an in-memory wait
 * list (`taskAgentSlotsTestKit.ts`).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { keyToString } from '../sessionKey';
import type { ClosedRequestRecord, RequestCloseReason, RequestOriginKind } from '../requests/types';
import { actingMentionAttribute, checkIsSlotHoldingOrigin, taskAgentStartFailureLimit } from '../trackers/taskAgentSlots';
import { createJiraConversationKey, createStoredPriority, createTestSlots, createWaitEntry } from './taskAgentSlotsTestKit';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

const first = createJiraConversationKey('PROJ-1');
const second = createJiraConversationKey('PROJ-2');
const third = createJiraConversationKey('PROJ-3');
const fourth = createJiraConversationKey('PROJ-4');

/** Everything `console[method]` is told while `run` runs. */
async function collectConsoleLines(method: 'log' | 'warn', run: () => Promise<void> | void): Promise<string[]> {
  const original = console[method];
  const lines: string[] = [];
  console[method] = (line: string) => {
    lines.push(line);
  };
  try {
    await run();
  } finally {
    console[method] = original;
  }
  return lines;
}

function createClosedRecord(kind: RequestOriginKind, closeReason: RequestCloseReason): ClosedRequestRecord {
  return {
    id: 'req_closed',
    origin: { kind, attributes: {} },
    createdAt: 1,
    progressAnswerCount: 0,
    silentTurnCount: 0,
    wakeCount: 0,
    isWakeStopped: false,
    conversationKey: keyToString(first),
    closedAt: 2,
    closeReason,
  };
}

describe('TaskAgentSlots', () => {
  describe('the cap', () => {
    it('no limit (0): every hand-over is granted, however many run', async () => {
      const kit = createTestSlots({ maxConcurrent: 0 });
      kit.setOpenRequests([first, second, third].map((key) => ({ key, kind: 'trackerEvent' })));
      assert.deepEqual(await kit.slots.checkIn(fourth, 'trigger'), { kind: 'granted' });
      assert.deepEqual(kit.getWaitList(), []);
    });

    it('under the cap a hand-over is granted; at the cap it waits, naming the cap and how many are ahead', async () => {
      const kit = createTestSlots({ maxConcurrent: 2 });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
      kit.slots.noteStarted(second);
      kit.setOpenRequests([first, second].map((key) => ({ key, kind: 'trackerEvent' })));
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger-3'), { kind: 'queued', isNewlyQueued: true, aheadCount: 0, maxConcurrent: 2, priorityLabel: null });
      assert.deepEqual(await kit.slots.checkIn(fourth, 'trigger-4'), { kind: 'queued', isNewlyQueued: true, aheadCount: 1, maxConcurrent: 2, priorityLabel: null });
    });

    it('a conversation with several open hand-overs (two people handed one issue over) holds ONE slot', async () => {
      const kit = createTestSlots({ maxConcurrent: 2 });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }, { key: first, kind: 'trackerEvent' }]);
      assert.equal(kit.slots.getStatus().runningCount, 1);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
    });

    it('a mention request (answer only) holds no slot', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      kit.setOpenRequests([{ key: first, kind: 'trackerMention' }]);
      assert.equal(kit.slots.getStatus().runningCount, 0);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
    });

    it('a mention request that may ACT (mentionMode "act": it may start a build) holds a slot like a hand-over; the attribute is what tells', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      kit.setOpenRequests([{ key: first, kind: 'trackerMention', attributes: { [actingMentionAttribute]: 'true' } }]);
      assert.equal(kit.slots.getStatus().runningCount, 1);
      assert.equal((await kit.slots.checkIn(second, 'mention:10240')).kind, 'queued');
      assert.equal(actingMentionAttribute, 'mayAct');
      assert.equal(checkIsSlotHoldingOrigin({ kind: 'trackerMention', attributes: {} }), false);
      assert.equal(checkIsSlotHoldingOrigin({ kind: 'trackerMention', attributes: { mayAct: 'false' } }), false);
      assert.equal(checkIsSlotHoldingOrigin({ kind: 'trackerEvent', attributes: {} }), true);
      assert.equal(checkIsSlotHoldingOrigin({ kind: 'message', attributes: { mayAct: 'true' } }), false);
    });

    it('a request a message or a schedule opened in a Telegram topic holds no slot', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      kit.setOpenRequests([{ key: first, kind: 'message' }, { key: second, kind: 'scheduledRun' }]);
      assert.equal(kit.slots.getStatus().runningCount, 0);
    });

    it('a request the wake-up engine gave up on holds no slot: the alert is out and the issue handed back', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent', isWakeStopped: true }]);
      assert.equal(kit.slots.getStatus().runningCount, 0);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
    });

    it('a conversation that holds a slot needs no new one: a newer hand-over of it supersedes its request even at the cap', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      assert.deepEqual(await kit.slots.checkIn(first, 'newer-trigger'), { kind: 'granted' });
      assert.deepEqual(kit.getWaitList(), []);
    });

    it('the cap read at every question: lowered below the running count nobody new starts, and the running ones are not touched', async () => {
      const kit = createTestSlots({ maxConcurrent: 3 });
      kit.setOpenRequests([first, second, third].map((key) => ({ key, kind: 'trackerEvent' })));
      kit.setMaxConcurrent(2);
      assert.equal((await kit.slots.checkIn(fourth, 'trigger')).kind, 'queued');
      kit.setMaxConcurrent(4);
      assert.deepEqual(await kit.slots.checkIn(fourth, 'trigger'), { kind: 'granted' });
    });
  });

  describe('the wait list is FIFO and persisted', () => {
    it('the first queued answer saves and flushes the list; later check-ins of the same conversation change nothing', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, now: () => 1234 });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      await kit.slots.checkIn(second, 'trigger-2');
      assert.deepEqual(kit.getWaitList(), [{ conversationKey: keyToString(second), triggerId: 'trigger-2', queuedAt: 1234 }]);
      assert.equal(kit.getFlushCount(), 1);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger-2'), { kind: 'queued', isNewlyQueued: false, aheadCount: 0, maxConcurrent: 1, priorityLabel: null });
      assert.equal(kit.getFlushCount(), 1, 'nothing changed, nothing saved');
    });

    it('a newer hand-over of a waiting issue replaces its trigger and keeps its place', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      await kit.slots.checkIn(second, 'old');
      await kit.slots.checkIn(third, 'trigger-3');
      assert.deepEqual(await kit.slots.checkIn(second, 'new'), { kind: 'queued', isNewlyQueued: false, aheadCount: 0, maxConcurrent: 1, priorityLabel: null });
      assert.deepEqual(kit.getWaitList().map((entry) => [entry.conversationKey, entry.triggerId]), [[keyToString(second), 'new'], [keyToString(third), 'trigger-3']]);
    });

    it('a freed slot goes to the head of the list, whatever order the polls ask in — the second waits although it asks first', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      await kit.slots.checkIn(second, 'trigger-2');
      await kit.slots.checkIn(third, 'trigger-3');
      kit.setOpenRequests([]);
      assert.equal((await kit.slots.checkIn(third, 'trigger-3')).kind, 'queued', 'the third is behind the second');
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger-2'), { kind: 'granted' });
    });

    it('two free slots start the first two of the list, not the second and the third', async () => {
      const kit = createTestSlots({ maxConcurrent: 2, waitList: [createWaitEntry('PROJ-2', 1), createWaitEntry('PROJ-3', 2), createWaitEntry('PROJ-4', 3)] });
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'granted' });
      kit.slots.noteStarted(third);
      kit.setOpenRequests([{ key: third, kind: 'trackerEvent' }]);
      assert.equal((await kit.slots.checkIn(fourth, 'trigger')).kind, 'queued', 'the second is ahead of the fourth and takes the last slot');
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
    });

    it('a new hand-over queues BEHIND those already waiting even while a slot is free (the waiting one has not asked again yet)', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)] });
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'queued', isNewlyQueued: true, aheadCount: 1, maxConcurrent: 1, priorityLabel: null });
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
    });

    it('a restart keeps the order: a new slots object over the same persisted list decides as the old one did', async () => {
      const waitList = [createWaitEntry('PROJ-2', 1), createWaitEntry('PROJ-3', 2)];
      const kit = createTestSlots({ maxConcurrent: 1, waitList });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'queued', isNewlyQueued: false, aheadCount: 1, maxConcurrent: 1, priorityLabel: null });
      assert.equal(kit.slots.getStatus().waitingCount, 2);
    });

    it('a place whose conversation holds a slot already (a start whose entry was not dropped before a crash) does not count as waiting', async () => {
      const kit = createTestSlots({ maxConcurrent: 2, waitList: [createWaitEntry('PROJ-2', 1)] });
      kit.setOpenRequests([{ key: second, kind: 'trackerEvent' }]);
      assert.equal(kit.slots.getStatus().waitingCount, 0);
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'granted' });
    });
  });

  describe('a grant is a reservation until the request is open', () => {
    it('two grants never share the last slot: the second asks while the first has not opened its request yet', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' });
      assert.equal((await kit.slots.checkIn(second, 'trigger')).kind, 'queued');
    });

    it('a grant that could not open its request gives the slot back and keeps its place in the list', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1)] });
      assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' });
      kit.slots.noteStartFailed(first);
      assert.deepEqual(kit.getWaitList().map((entry) => entry.conversationKey), [keyToString(first)], 'its place stays');
      assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' }, 'and it is first in line again');
    });

    it('noteStarted drops the reservation and the place in the list', async () => {
      const kit = createTestSlots({ maxConcurrent: 2, waitList: [createWaitEntry('PROJ-1', 1)] });
      await kit.slots.checkIn(first, 'trigger');
      kit.slots.noteStarted(first);
      assert.deepEqual(kit.getWaitList(), []);
      assert.equal(kit.slots.getStatus().runningCount, 0, 'the ledger counts it from here, not the slots');
    });
  });

  describe('a waiting issue that fails to start does not hold up the ones behind it', () => {
    const collectWarnings = (run: () => Promise<void> | void): Promise<string[]> => collectConsoleLines('warn', run);

    it('B behind a failing A starts in the SAME poll when A is asked first: A\'s failure gives the slot back and A no longer stands ahead', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1), createWaitEntry('PROJ-2', 2)] });
      assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' });
      kit.slots.noteStartFailed(first);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
    });

    it('B asked before A in a poll waits for the next one; there A, whose last start failed, no longer holds it up', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1), createWaitEntry('PROJ-2', 2)] });
      assert.equal((await kit.slots.checkIn(second, 'trigger')).kind, 'queued', 'poll 1: A is ahead and has not failed yet');
      assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' });
      kit.slots.noteStartFailed(first);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' }, 'poll 2: B takes the free slot');
    });

    it('a newcomer is not held up by a place whose last start failed either', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1)] });
      await kit.slots.checkIn(first, 'trigger');
      kit.slots.noteStartFailed(first);
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'granted' });
    });

    it('A keeps its place and is retried while it is the only one waiting; a start that works clears the failures', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1)] });
      for (let attempt = 0; attempt < taskAgentStartFailureLimit - 1; attempt += 1) {
        assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' }, `attempt ${attempt + 1}`);
        kit.slots.noteStartFailed(first);
      }
      assert.deepEqual(kit.getWaitList().map((entry) => entry.conversationKey), [keyToString(first)], 'two failures: still its place');
      await kit.slots.checkIn(first, 'trigger');
      kit.slots.noteStarted(first);
      assert.deepEqual(kit.getWaitList(), []);
      // Back in the list, its failures start from zero: it takes the full number of failures again to move.
      await kit.slots.checkIn(third, 'trigger');
      kit.setOpenRequests([{ key: third, kind: 'trackerEvent' }]);
      await kit.slots.checkIn(first, 'trigger-2');
      await kit.slots.checkIn(second, 'trigger-3');
      kit.setOpenRequests([]);
      for (let attempt = 0; attempt < taskAgentStartFailureLimit - 1; attempt += 1) {
        await kit.slots.checkIn(first, 'trigger-2');
        kit.slots.noteStartFailed(first);
      }
      assert.deepEqual(kit.getWaitList().map((entry) => entry.conversationKey), [keyToString(first), keyToString(second)], 'the earlier failures were forgotten');
    });

    it('a start that keeps failing moves to the END of the list on its third failure in a row — logged once — and the others are ahead of it from then on', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1), createWaitEntry('PROJ-2', 2), createWaitEntry('PROJ-3', 3)] });
      const warnings = await collectWarnings(async () => {
        for (let attempt = 0; attempt < taskAgentStartFailureLimit; attempt += 1) {
          assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' }, `attempt ${attempt + 1}`);
          kit.slots.noteStartFailed(first);
          if (attempt < taskAgentStartFailureLimit - 1) {
            assert.deepEqual(kit.getWaitList().map((entry) => entry.conversationKey), [first, second, third].map((key) => keyToString(key)), `still first after ${attempt + 1} failures`);
          }
        }
      });
      assert.equal(taskAgentStartFailureLimit, 3);
      assert.deepEqual(kit.getWaitList().map((entry) => entry.conversationKey), [second, third, first].map((key) => keyToString(key)), 'moved behind the others');
      assert.deepEqual(warnings, [`[tasks] ${keyToString(first)} failed to start 3 times in a row; it moves behind the other places of its priority in the wait list`], 'said once');
      // The second starts now (and holds the slot); a newcomer queues behind the third AND the moved first.
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
      assert.deepEqual(await kit.slots.checkIn(fourth, 'trigger'), { kind: 'queued', isNewlyQueued: true, aheadCount: 2, maxConcurrent: 1, priorityLabel: null });
    });

    it('with several slots free, the failing A does not use one up: B and C start beside it', async () => {
      const kit = createTestSlots({ maxConcurrent: 2, waitList: [createWaitEntry('PROJ-1', 1), createWaitEntry('PROJ-2', 2), createWaitEntry('PROJ-3', 3)] });
      assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' });
      kit.slots.noteStartFailed(first);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger'), { kind: 'granted' });
      kit.slots.noteStarted(second);
      kit.setOpenRequests([{ key: second, kind: 'trackerEvent' }]);
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'granted' });
    });

    it('a place that leaves the list forgets its failures: joining again, it takes the full number of failures to move', async () => {
      const kit = createTestSlots({ maxConcurrent: 2 });
      const occupy = (): void => kit.setOpenRequests([third, fourth].map((key) => ({ key, kind: 'trackerEvent' })));
      occupy();
      await kit.slots.checkIn(first, 'trigger');
      kit.setOpenRequests([]);
      for (let attempt = 0; attempt < taskAgentStartFailureLimit - 1; attempt += 1) {
        await kit.slots.checkIn(first, 'trigger');
        kit.slots.noteStartFailed(first);
      }
      kit.slots.dropWaiting(first);
      occupy();
      assert.equal((await kit.slots.checkIn(first, 'trigger')).kind, 'queued', 'a new place');
      kit.setOpenRequests([]);
      const warnings = await collectWarnings(async () => {
        for (let attempt = 0; attempt < taskAgentStartFailureLimit - 1; attempt += 1) {
          await kit.slots.checkIn(first, 'trigger');
          kit.slots.noteStartFailed(first);
        }
      });
      assert.deepEqual(warnings, [], 'two failures since it joined again: not moved');
    });

    it('a failed start with no place has nothing to move: nothing is logged, and nothing is kept against it', async () => {
      const kit = createTestSlots({ maxConcurrent: 2 });
      const warnings = await collectWarnings(async () => {
        for (let attempt = 0; attempt < taskAgentStartFailureLimit + 1; attempt += 1) {
          assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' });
          kit.slots.noteStartFailed(first);
        }
      });
      assert.deepEqual(warnings, []);
      assert.deepEqual(kit.getWaitList(), []);
    });
  });

  describe('the wait list is ordered by priority, then oldest first', () => {
    const low = createStoredPriority('Low');
    const medium = createStoredPriority('Medium');
    const high = createStoredPriority('High');
    /** As a poll reads them, before it decides the issues: the stored form without its first-seen stamp. */
    const read = (priority: ReturnType<typeof createStoredPriority>) => ({ rank: priority.rank, label: priority.label, isTop: priority.isTop });

    it('Low at 10:00, High at 10:01, Low at 10:02 → the slots go to the High one, then the Lows in their order; each place says its priority', async () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      await kit.slots.notePriorities([{ key: second, priority: read(low) }, { key: third, priority: read(high) }, { key: fourth, priority: read(low) }]);
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger-2'), { kind: 'queued', isNewlyQueued: true, aheadCount: 0, maxConcurrent: 1, priorityLabel: 'Low' });
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger-3'), { kind: 'queued', isNewlyQueued: true, aheadCount: 0, maxConcurrent: 1, priorityLabel: 'High' }, 'a new High place goes ahead of the Low one');
      assert.deepEqual(await kit.slots.checkIn(fourth, 'trigger-4'), { kind: 'queued', isNewlyQueued: true, aheadCount: 2, maxConcurrent: 1, priorityLabel: 'Low' }, 'a new Low place goes behind both');
      assert.deepEqual(kit.getWaitList().map((entry) => entry.conversationKey), [second, third, fourth].map((key) => keyToString(key)), 'the list on disk keeps the order they came in');
      assert.deepEqual(kit.slots.getStatus().waitingByLabel, [{ label: 'High', count: 1 }, { label: 'Low', count: 2 }]);

      kit.setOpenRequests([]);
      assert.equal((await kit.slots.checkIn(second, 'trigger-2')).kind, 'queued', 'the older Low one waits behind the High one');
      assert.equal((await kit.slots.checkIn(fourth, 'trigger-4')).kind, 'queued');
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger-3'), { kind: 'granted' });
      kit.slots.noteStarted(third);
      kit.setOpenRequests([{ key: third, kind: 'trackerEvent' }]);
      assert.deepEqual(await kit.slots.checkIn(fourth, 'trigger-4'), { kind: 'queued', isNewlyQueued: false, aheadCount: 1, maxConcurrent: 1, priorityLabel: 'Low' });

      kit.setOpenRequests([]);
      assert.equal((await kit.slots.checkIn(fourth, 'trigger-4')).kind, 'queued', 'two of one priority keep their order');
      assert.deepEqual(await kit.slots.checkIn(second, 'trigger-2'), { kind: 'granted' });
    });

    it('a new place goes behind every place of its priority or a higher one: a High newcomer behind two Lows is next in line and takes the next slot', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1), createWaitEntry('PROJ-3', 2)], priorities: { [keyToString(second)]: low, [keyToString(third)]: low } });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      await kit.slots.notePriorities([{ key: fourth, priority: read(high) }]);
      assert.deepEqual(await kit.slots.checkIn(fourth, 'trigger-4'), { kind: 'queued', isNewlyQueued: true, aheadCount: 0, maxConcurrent: 1, priorityLabel: 'High' });
      kit.setOpenRequests([]);
      assert.equal((await kit.slots.checkIn(second, 'trigger-2')).kind, 'queued', 'the oldest Low place asks first and still waits');
      assert.deepEqual(await kit.slots.checkIn(fourth, 'trigger-4'), { kind: 'granted' });
    });

    it('no priority ranks with Medium (oldest first between them), behind High and ahead of Low', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1), createWaitEntry('PROJ-3', 2), createWaitEntry('PROJ-4', 3)], priorities: { [keyToString(second)]: low, [keyToString(fourth)]: medium } });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      assert.deepEqual(kit.slots.listWaiting('jira').map((entry) => entry.key.thread), ['PROJ-3', 'PROJ-4', 'PROJ-2']);
      assert.deepEqual(kit.slots.getStatus().waitingByLabel, [{ label: null, count: 1 }, { label: 'Medium', count: 1 }, { label: 'Low', count: 1 }]);
      const newcomer = createJiraConversationKey('PROJ-5');
      await kit.slots.notePriorities([{ key: newcomer, priority: read(high) }]);
      assert.deepEqual(await kit.slots.checkIn(newcomer, 'trigger-5'), { kind: 'queued', isNewlyQueued: true, aheadCount: 0, maxConcurrent: 1, priorityLabel: 'High' });
      const unprioritised = createJiraConversationKey('PROJ-6');
      assert.deepEqual(await kit.slots.checkIn(unprioritised, 'trigger-6'), { kind: 'queued', isNewlyQueued: true, aheadCount: 3, maxConcurrent: 1, priorityLabel: null }, 'behind the High, the no-priority and the Medium one, ahead of the Low one');
    });

    it('a priority raised while it waits re-orders the list at that poll — logged once, flushed — and lowered again before a slot frees, it waits again; nothing else is said', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1), createWaitEntry('PROJ-3', 2)], priorities: { [keyToString(second)]: low, [keyToString(third)]: medium } });
      kit.setOpenRequests([{ key: first, kind: 'trackerEvent' }]);
      const raisedLines = await collectConsoleLines('log', () => kit.slots.notePriorities([{ key: second, priority: read(high) }, { key: third, priority: read(medium) }]));
      assert.deepEqual(raisedLines, [`[tasks] ${keyToString(second)} priority Low (rank 1) → High (rank -1), re-ordered`]);
      assert.equal(kit.getFlushCount(), 1, 'a change is flushed');
      assert.deepEqual(kit.slots.listWaiting('jira').map((entry) => entry.key.thread), ['PROJ-2', 'PROJ-3']);
      const loweredLines = await collectConsoleLines('log', () => kit.slots.notePriorities([{ key: second, priority: read(low) }]));
      assert.deepEqual(loweredLines, [`[tasks] ${keyToString(second)} priority High (rank -1) → Low (rank 1), re-ordered`]);
      kit.setOpenRequests([]);
      assert.equal((await kit.slots.checkIn(second, 'trigger')).kind, 'queued', 'lowered again: the Medium one goes first');
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'granted' });
      assert.equal(kit.getFlushCount(), 2, 'the check-ins changed nothing on disk');
    });

    it('a change and a freed slot in the same poll: the priorities are noted first, so the slot goes by the NEW priority', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1), createWaitEntry('PROJ-3', 2)], priorities: { [keyToString(second)]: medium, [keyToString(third)]: low } });
      await kit.slots.notePriorities([{ key: second, priority: read(medium) }, { key: third, priority: read(high) }]);
      assert.equal((await kit.slots.checkIn(second, 'trigger')).kind, 'queued');
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'granted' });
    });

    it('notePriorities stores only a change: a reading that says the same writes nothing, none removes the record, and a conversation that waits for nothing is stored without a log line', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)], priorities: { [keyToString(second)]: low }, now: () => 500 });
      const lines = await collectConsoleLines('log', async () => {
        await kit.slots.notePriorities([{ key: second, priority: read(low) }]);
        assert.equal(kit.getFlushCount(), 0, 'nothing changed, nothing saved');
        await kit.slots.notePriorities([{ key: third, priority: read(high) }]);
        assert.deepEqual(kit.getPriorities()[keyToString(third)], { ...read(high), seenAt: 500 }, 'stored with the moment it was first seen');
        await kit.slots.notePriorities([{ key: second, priority: null }]);
      });
      assert.deepEqual(lines, [`[tasks] ${keyToString(second)} priority Low (rank 1) → none (rank 0), re-ordered`], 'only the waiting one is logged');
      assert.deepEqual(Object.keys(kit.getPriorities()), [keyToString(third)], 'no priority: no record');
      assert.equal(kit.getFlushCount(), 2);
    });

    it('a renamed priority of the same rank is stored without a log line: the order did not change', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)], priorities: { [keyToString(second)]: low } });
      const lines = await collectConsoleLines('log', () => kit.slots.notePriorities([{ key: second, priority: { ...read(low), label: 'Minor' } }]));
      assert.deepEqual(lines, []);
      assert.equal(kit.getPriorities()[keyToString(second)].label, 'Minor');
    });

    it('a rank-only change — the site\'s list read at last, the name unchanged — is logged with both ranks, so the line says what moved', async () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)], priorities: { [keyToString(second)]: { ...high, rank: 0 } } });
      const lines = await collectConsoleLines('log', () => kit.slots.notePriorities([{ key: second, priority: read(high) }]));
      assert.deepEqual(lines, [`[tasks] ${keyToString(second)} priority High (rank 0) → High (rank -1), re-ordered`]);
    });

    it('a High place that fails to start 3 times moves behind the other High places, still ahead of the Medium ones', async () => {
      const waitList = [createWaitEntry('PROJ-1', 1), createWaitEntry('PROJ-2', 2), createWaitEntry('PROJ-3', 3)];
      const kit = createTestSlots({ maxConcurrent: 1, waitList, priorities: { [keyToString(first)]: high, [keyToString(second)]: medium, [keyToString(third)]: high } });
      await collectConsoleLines('warn', async () => {
        for (let attempt = 0; attempt < taskAgentStartFailureLimit; attempt += 1) {
          assert.deepEqual(await kit.slots.checkIn(first, 'trigger'), { kind: 'granted' }, `attempt ${attempt + 1}`);
          kit.slots.noteStartFailed(first);
        }
      });
      assert.deepEqual(kit.slots.listWaiting('jira').map((entry) => entry.key.thread), ['PROJ-3', 'PROJ-1', 'PROJ-2']);
      assert.equal((await kit.slots.checkIn(second, 'trigger')).kind, 'queued', 'the Medium one is still behind it');
    });

    it('a restart keeps the order before the first poll: a new slots object over the persisted list and priorities decides as the old one did', async () => {
      const waitList = [createWaitEntry('PROJ-2', 1), createWaitEntry('PROJ-3', 2)];
      const kit = createTestSlots({ maxConcurrent: 1, waitList, priorities: { [keyToString(second)]: low, [keyToString(third)]: high } });
      assert.equal((await kit.slots.checkIn(second, 'trigger')).kind, 'queued');
      assert.deepEqual(await kit.slots.checkIn(third, 'trigger'), { kind: 'granted' });
    });

    it('getConversationPriorityRank: the stored rank, 0 with none and for a Telegram topic', () => {
      const kit = createTestSlots({ priorities: { [keyToString(second)]: high } });
      assert.equal(kit.slots.getConversationPriorityRank(second), -1);
      assert.equal(kit.slots.getConversationPriorityRank(third), 0);
      assert.equal(kit.slots.getConversationPriorityRank(makeTelegramKey(-1001111111111, 7)), 0);
    });

    it('prunePriorities keeps a waiting conversation\'s priority and the ones the caller keeps; it drops the rest', () => {
      const kit = createTestSlots({ waitList: [createWaitEntry('PROJ-2', 1)], priorities: { [keyToString(first)]: low, [keyToString(second)]: low, [keyToString(third)]: high } });
      kit.slots.prunePriorities((key) => key.thread === 'PROJ-3');
      assert.deepEqual(Object.keys(kit.getPriorities()), [keyToString(second), keyToString(third)]);
    });
  });

  describe('places leave the list', () => {
    it('dropWaiting removes one conversation\'s place', () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1), createWaitEntry('PROJ-2', 2)] });
      kit.slots.dropWaiting(first);
      assert.deepEqual(kit.getWaitList().map((entry) => entry.conversationKey), [keyToString(second)]);
    });

    it('dropWaiting with a trigger filter drops only a place waiting with such a trigger (a hand-over\'s decision never takes a comment\'s or a mention\'s place)', () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1, 'comment:10240'), createWaitEntry('PROJ-2', 2, '300')] });
      kit.slots.dropWaiting(first, (triggerId) => !triggerId.startsWith('comment:'));
      kit.slots.dropWaiting(second, (triggerId) => triggerId.startsWith('mention:'));
      assert.deepEqual(kit.getWaitList().map((entry) => entry.triggerId), ['comment:10240', '300'], 'nothing matched');
      kit.slots.dropWaiting(first, (triggerId) => triggerId.startsWith('comment:'));
      assert.deepEqual(kit.getWaitList().map((entry) => entry.triggerId), ['300']);
    });

    it('listWaiting names one connector\'s places in order, with their triggers', () => {
      const foreign = { conversationKey: '-1001111111111:7', triggerId: 'x', queuedAt: 1 };
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1, 'mention:10240'), foreign, createWaitEntry('PROJ-1', 2, '300')] });
      assert.deepEqual(kit.slots.listWaiting('jira').map((entry) => [keyToString(entry.key), entry.triggerId]), [[keyToString(second), 'mention:10240'], [keyToString(first), '300']]);
    });

    it('pruneWaiting drops the places a connector no longer vouches for, and only that connector\'s', () => {
      const foreign = { conversationKey: '-1001111111111:7', triggerId: 'x', queuedAt: 1 };
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1), foreign, createWaitEntry('PROJ-2', 2)] });
      kit.slots.pruneWaiting('jira', (key) => key.thread === 'PROJ-2');
      assert.deepEqual(kit.getWaitList().map((entry) => entry.conversationKey), [foreign.conversationKey, keyToString(second)]);
    });

    it('dropUnserved drops the places of a connector this process no longer serves (they could never start)', () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-1', 1), createWaitEntry('PROJ-2', 2)] });
      kit.slots.dropUnserved((key) => key.platform !== 'jira');
      assert.deepEqual(kit.getWaitList(), []);
    });
  });

  describe('a freed slot wakes the listeners', () => {
    it('a hand-over that closed (answer, question, cancel) wakes them while somebody waits', () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)] });
      let wakes = 0;
      kit.slots.onSlotFreed(() => {
        wakes += 1;
      });
      for (const closeReason of ['final', 'question', 'cancelled'] as const) kit.slots.noteRequestClosed(createClosedRecord('trackerEvent', closeReason));
      assert.equal(wakes, 3);
    });

    it('nobody waits: nobody is woken', () => {
      const kit = createTestSlots({ maxConcurrent: 1 });
      let wakes = 0;
      kit.slots.onSlotFreed(() => {
        wakes += 1;
      });
      kit.slots.noteRequestClosed(createClosedRecord('trackerEvent', 'final'));
      assert.equal(wakes, 0);
    });

    it('a request that was only replaced by a newer one of its conversation, a mention and a Telegram request free nothing', () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)] });
      let wakes = 0;
      kit.slots.onSlotFreed(() => {
        wakes += 1;
      });
      kit.slots.noteRequestClosed(createClosedRecord('trackerEvent', 'superseded'));
      kit.slots.noteRequestClosed(createClosedRecord('trackerMention', 'final'));
      kit.slots.noteRequestClosed(createClosedRecord('message', 'final'));
      assert.equal(wakes, 0);
    });

    it('an acting mention that closed frees its slot: it wakes them like a hand-over', () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)] });
      let wakes = 0;
      kit.slots.onSlotFreed(() => {
        wakes += 1;
      });
      kit.slots.noteRequestClosed({ ...createClosedRecord('trackerMention', 'final'), origin: { kind: 'trackerMention', attributes: { [actingMentionAttribute]: 'true' } } });
      kit.slots.noteRequestWakeStopped({ origin: { kind: 'trackerMention', attributes: { [actingMentionAttribute]: 'true' } } });
      assert.equal(wakes, 2);
    });

    it('the wake-up engine giving up on a hand-over wakes them while somebody waits — a mention, a Telegram request or nobody waiting does not', () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)] });
      let wakes = 0;
      kit.slots.onSlotFreed(() => {
        wakes += 1;
      });
      kit.slots.noteRequestWakeStopped(createClosedRecord('trackerEvent', 'final'));
      assert.equal(wakes, 1);
      kit.slots.noteRequestWakeStopped(createClosedRecord('trackerMention', 'final'));
      kit.slots.noteRequestWakeStopped(createClosedRecord('message', 'final'));
      assert.equal(wakes, 1);
      const idle = createTestSlots({ maxConcurrent: 1 });
      idle.slots.onSlotFreed(() => {
        wakes += 1;
      });
      idle.slots.noteRequestWakeStopped(createClosedRecord('trackerEvent', 'final'));
      assert.equal(wakes, 1);
    });

    it('a raised cap wakes them while somebody waits: found by a read outside a poll (the screen\'s status, the note after /task_agents) — not by a check-in, which is the poll itself', async () => {
      const kit = createTestSlots({ maxConcurrent: 2, waitList: [createWaitEntry('PROJ-2', 1)] });
      let wakes = 0;
      kit.slots.onSlotFreed(() => {
        wakes += 1;
      });
      kit.slots.getStatus();
      assert.equal(wakes, 0, 'the first read only learns the cap');
      kit.setMaxConcurrent(3);
      kit.slots.getStatus();
      assert.equal(wakes, 1, 'raised, seen by the screen');
      kit.slots.getStatus();
      assert.equal(wakes, 1, 'once: the raise is known now');
      kit.setMaxConcurrent(5);
      await kit.slots.checkIn(createJiraConversationKey('PROJ-8'), 'trigger');
      assert.equal(wakes, 1, 'a poll\'s own check-in reads the new cap without waking itself');
      kit.setMaxConcurrent(6);
      kit.slots.noteLimitMayHaveChanged();
      assert.equal(wakes, 2, 'raised again, told by the note');
    });

    it('a lowered cap, an unchanged one and a raise with nobody waiting wake nobody; «no limit» after a number is a raise', () => {
      const kit = createTestSlots({ maxConcurrent: 5, waitList: [createWaitEntry('PROJ-2', 1)] });
      let wakes = 0;
      kit.slots.onSlotFreed(() => {
        wakes += 1;
      });
      kit.slots.noteLimitMayHaveChanged();
      kit.setMaxConcurrent(3);
      kit.slots.noteLimitMayHaveChanged();
      kit.slots.noteLimitMayHaveChanged();
      assert.equal(wakes, 0);
      kit.setMaxConcurrent(0);
      kit.slots.noteLimitMayHaveChanged();
      assert.equal(wakes, 1, 'no limit is room');
      kit.setMaxConcurrent(7);
      kit.slots.noteLimitMayHaveChanged();
      assert.equal(wakes, 1, 'from no limit down is not a raise');
      const idle = createTestSlots({ maxConcurrent: 1 });
      idle.slots.onSlotFreed(() => {
        wakes += 1;
      });
      idle.slots.noteLimitMayHaveChanged();
      idle.setMaxConcurrent(9);
      idle.slots.noteLimitMayHaveChanged();
      assert.equal(wakes, 1, 'nobody waits: nobody is woken');
    });

    it('the function onSlotFreed returns stops the listening; a listener that throws does not stop the others', () => {
      const kit = createTestSlots({ maxConcurrent: 1, waitList: [createWaitEntry('PROJ-2', 1)] });
      const woken: string[] = [];
      kit.slots.onSlotFreed(() => {
        throw new Error('broken listener');
      });
      const stopSecond = kit.slots.onSlotFreed(() => woken.push('second'));
      kit.slots.onSlotFreed(() => woken.push('third'));
      const warn = console.warn;
      console.warn = () => {};
      try {
        kit.slots.noteRequestClosed(createClosedRecord('trackerEvent', 'final'));
        assert.deepEqual(woken, ['second', 'third']);
        stopSecond();
        kit.slots.noteRequestClosed(createClosedRecord('trackerEvent', 'final'));
        assert.deepEqual(woken, ['second', 'third', 'third']);
      } finally {
        console.warn = warn;
      }
    });
  });

  it('getStatus: the cap, the conversations working and the conversations waiting', () => {
    const kit = createTestSlots({ maxConcurrent: 2, waitList: [createWaitEntry('PROJ-3', 1), createWaitEntry('PROJ-4', 2)] });
    kit.setOpenRequests([first, second].map((key) => ({ key, kind: 'trackerEvent' })));
    assert.deepEqual(kit.slots.getStatus(), { maxConcurrent: 2, runningCount: 2, waitingCount: 2, waitingByLabel: [{ label: null, count: 2 }], pausedCount: 0, runningByProject: [{ project: 'jira:PROJ', count: 2 }], openOfferCount: 0, isProjectBalanceOn: false });
  });
});

describe('TaskAgentSlots — the top-priority pause (S4b)', () => {
  const nowMs = 10 * 60 * 60 * 1000;
  const minuteMs = 60 * 1000;
  const top = createJiraConversationKey('PROJ-9');
  const topConversationKey = keyToString(top);

  /** Two Low issues working (PROJ-1 since 09:00, PROJ-2 since 09:10), both seen handed by the poll under way; cap 2; a Highest place may come. */
  function createFullKit(options: { pauseProtectionMs?: number } = {}) {
    const paused: Array<{ victim: string; reason: string; forKey: string }> = [];
    const ended: Array<{ key: string; isCancelled: boolean; ids: readonly string[] }> = [];
    const kit = createTestSlots({
      maxConcurrent: 2,
      now: () => nowMs,
      priorities: {
        [keyToString(first)]: createStoredPriority('Low'),
        [keyToString(second)]: createStoredPriority('Low'),
        [topConversationKey]: createStoredPriority('Highest'),
      },
      onConversationPaused: (victimKey, pause) => paused.push({ victim: keyToString(victimKey), reason: pause.reason, forKey: keyToString(pause.forKey) }),
      onPauseEnded: (key, end) => ended.push({ key: keyToString(key), isCancelled: end.isCancelled, ids: end.pausedRequestIds }),
      ...options,
    });
    kit.setOpenRequests([
      { key: first, kind: 'trackerEvent', id: 'req_first', createdAt: nowMs - 60 * minuteMs },
      { key: second, kind: 'trackerEvent', id: 'req_second', createdAt: nowMs - 50 * minuteMs },
    ]);
    return { kit, paused, ended };
  }

  async function noteHanded(kit: ReturnType<typeof createTestSlots>, pollId: number, keys = [first, second]): Promise<void> {
    await kit.slots.notePriorities(keys.map((key) => ({ key, priority: kit.getPriorities()[keyToString(key)] ?? null, isHanded: true, pollId })));
  }

  it('no stop below the top: a High hand-over with every slot in use waits, nothing is paused', async () => {
    const { kit, paused } = createFullKit();
    await noteHanded(kit, 1);
    const high = createJiraConversationKey('PROJ-5');
    await kit.slots.notePriorities([{ key: high, priority: createStoredPriority('High'), pollId: 1 }]);
    const decision = await kit.slots.checkIn(high, 'trigger', { mayPause: true });
    assert.equal(decision.kind, 'queued');
    assert.deepEqual(paused, []);
  });

  it('room: one slot free → the Highest hand-over simply starts; nothing is paused', async () => {
    const { kit, paused } = createFullKit();
    kit.setOpenRequests([{ key: first, kind: 'trackerEvent', id: 'req_first' }]);
    await noteHanded(kit, 1, [first]);
    assert.equal((await kit.slots.checkIn(top, 'trigger', { mayPause: true })).kind, 'granted');
    assert.deepEqual(paused, []);
  });

  it('pause: every slot in use → the later-started Low issue is paused in one step, flushed, and the Highest one granted at once', async () => {
    const { kit, paused } = createFullKit();
    await noteHanded(kit, 1);
    const flushesBefore = kit.getFlushCount();
    const decision = await kit.slots.checkIn(top, 'trigger', { mayPause: true });
    assert.equal(decision.kind, 'granted');
    assert.deepEqual(paused, [{ victim: keyToString(second), reason: 'top', forKey: topConversationKey }]);
    assert.equal(kit.getFlushCount(), flushesBefore + 1, 'the marks and the places are flushed once');
    assert.equal(kit.getOpenRequests().find((request) => request.id === 'req_second')?.isPriorityPaused, true);
    const waitList = kit.getWaitList();
    const pausePlace = waitList.find((entry) => entry.conversationKey === keyToString(second));
    assert.deepEqual(pausePlace?.pausedRequestIds, ['req_second']);
    assert.equal(pausePlace?.triggerId, 'pause:req_second');
    assert.equal(pausePlace?.pauseReason, 'top');
    assert.equal(pausePlace?.isNoticePending, true);
    assert.equal(waitList.find((entry) => entry.conversationKey === topConversationKey)?.isPauseSpent, true, 'the taker\'s new place is written spent');
    const status = kit.slots.getStatus();
    assert.equal(status.runningCount, 2, 'the paused request holds no slot; the taker\'s reservation does');
    assert.equal(status.pausedCount, 1);
    kit.slots.noteStarted(top);
    assert.equal(kit.getWaitList().some((entry) => entry.conversationKey === topConversationKey), false);
  });

  it('a slot whose hand-over no poll found handed (an acting mention\'s, or none seen yet) is no victim: the top place waits first in line', async () => {
    const { kit, paused } = createFullKit();
    assert.equal((await kit.slots.checkIn(top, 'trigger', { mayPause: true })).kind, 'queued', 'no poll told the slots who is handed');
    kit.setOpenRequests([
      { key: first, kind: 'trackerMention', id: 'req_first', attributes: { [actingMentionAttribute]: 'true' } },
      { key: second, kind: 'trackerMention', id: 'req_second', attributes: { [actingMentionAttribute]: 'true' } },
    ]);
    await noteHanded(kit, 1);
    assert.equal((await kit.slots.checkIn(top, 'trigger', { mayPause: true })).kind, 'queued');
    assert.deepEqual(paused, []);
  });

  it('a handed issue seen by the last complete poll still counts while the next poll runs; one seen by neither does not', async () => {
    const { kit } = createFullKit();
    await noteHanded(kit, 1);
    kit.slots.pruneWaiting('jira', () => true);
    // Poll 2 starts and has not read PROJ-1/2 yet: poll 1 was complete.
    await kit.slots.notePriorities([{ key: createJiraConversationKey('PROJ-7'), priority: null, isHanded: false, pollId: 2 }]);
    assert.equal((await kit.slots.checkIn(top, 'trigger', { mayPause: true })).kind, 'granted');
  });

  it('an acting mention\'s place (mayPause off) and a place of a lower level pause nobody', async () => {
    const { kit, paused } = createFullKit();
    await noteHanded(kit, 1);
    assert.equal((await kit.slots.checkIn(top, 'mention:5', { mayPause: false })).kind, 'queued');
    assert.deepEqual(paused, []);
  });

  it('once per place: a top place whose start failed pauses nobody again and waits by the list order', async () => {
    const { kit, paused } = createFullKit();
    await noteHanded(kit, 1);
    assert.equal((await kit.slots.checkIn(top, 'trigger', { mayPause: true })).kind, 'granted');
    kit.slots.noteStartFailed(top);
    // PROJ-2's request stays paused; PROJ-1 still works; the top place's next check-ins find one slot free (the freed one).
    assert.equal((await kit.slots.checkIn(top, 'trigger', { mayPause: true })).kind, 'granted', 'the slot its pause freed is still free');
    kit.slots.noteStartFailed(top);
    kit.setOpenRequests([...kit.getOpenRequests(), { key: createJiraConversationKey('PROJ-6'), kind: 'trackerEvent', id: 'req_six' }]);
    for (let attempt = 0; attempt < 3; attempt += 1) await kit.slots.checkIn(top, 'trigger', { mayPause: true });
    assert.equal(paused.length, 1, 'still exactly one issue paused');
  });

  it('two top places out of order, no slot free: each pauses one victim, never a third', async () => {
    const { kit, paused } = createFullKit();
    const third3 = createJiraConversationKey('PROJ-3');
    kit.setOpenRequests([
      { key: first, kind: 'trackerEvent', id: 'req_first', createdAt: nowMs - 60 * minuteMs },
      { key: second, kind: 'trackerEvent', id: 'req_second', createdAt: nowMs - 50 * minuteMs },
      { key: third3, kind: 'trackerEvent', id: 'req_third', createdAt: nowMs - 40 * minuteMs },
    ]);
    kit.setMaxConcurrent(3);
    const topA = createJiraConversationKey('PROJ-8');
    const priorities = kit.getPriorities();
    await kit.slots.notePriorities([
      ...[first, second, third3].map((key) => ({ key, priority: priorities[keyToString(key)] ?? createStoredPriority('Low'), isHanded: true, pollId: 1 })),
      { key: topA, priority: createStoredPriority('Highest'), isHanded: true, pollId: 1 },
    ]);
    assert.equal((await kit.slots.checkIn(top, 'trigger', { mayPause: true })).kind, 'granted');
    assert.equal((await kit.slots.checkIn(topA, 'trigger', { mayPause: true })).kind, 'granted');
    assert.deepEqual(paused.map((pause) => pause.victim), [keyToString(third3), keyToString(second)], 'one pause per top place, each the newest start left');
  });

  it('of two pause places in one rank, the first paused resumes first; a pause place goes ahead of the rank\'s other places', async () => {
    const { kit } = createFullKit();
    await noteHanded(kit, 1);
    // A Low place waits already.
    const lowWaiting = createJiraConversationKey('PROJ-4');
    await kit.slots.notePriorities([{ key: lowWaiting, priority: createStoredPriority('Low'), pollId: 1 }]);
    assert.equal((await kit.slots.checkIn(lowWaiting, 'trigger')).kind, 'queued');
    await kit.slots.checkIn(top, 'trigger', { mayPause: true });
    kit.slots.noteStarted(top);
    const secondTop = createJiraConversationKey('PROJ-11');
    await kit.slots.notePriorities([{ key: secondTop, priority: createStoredPriority('Highest'), pollId: 1 }]);
    kit.setOpenRequests([...kit.getOpenRequests(), { key: top, kind: 'trackerEvent', id: 'req_top' }]);
    await kit.slots.checkIn(secondTop, 'trigger', { mayPause: true });
    kit.slots.noteStarted(secondTop);
    assert.deepEqual(kit.slots.listWaiting('jira').map((place) => place.key.thread), ['PROJ-2', 'PROJ-1', 'PROJ-4'], 'PROJ-2 paused first, then PROJ-1, then the Low place that waited');
    assert.deepEqual(kit.slots.listPaused('jira').map((place) => place.key.thread), ['PROJ-2', 'PROJ-1']);
  });

  it('the pause place keeps its place over wait-ending decisions: a newer trigger rides it, a decision that ends that trigger puts `pause:` back', async () => {
    const { kit } = createFullKit();
    await noteHanded(kit, 1);
    await kit.slots.checkIn(top, 'trigger', { mayPause: true });
    assert.equal((await kit.slots.checkIn(second, 'comment:7')).kind, 'queued');
    assert.equal(kit.slots.getPausePlace(second)?.triggerId, 'comment:7');
    assert.deepEqual(kit.slots.getPausePlace(second)?.pausedRequestIds, ['req_second'], 'a newer trigger keeps the ids');
    kit.slots.dropWaiting(second, (triggerId) => triggerId.startsWith('comment:'));
    assert.equal(kit.slots.getPausePlace(second)?.triggerId, 'pause:req_second');
    kit.slots.dropWaiting(second);
    assert.equal(kit.slots.getPausePlace(second)?.triggerId, 'pause:req_second', 'never removed by a wait-ending decision');
  });

  it('the prune, an unserved connector and a cancel remove it — the cancel path, told after the change', async () => {
    const { kit, ended } = createFullKit();
    await noteHanded(kit, 1);
    await kit.slots.checkIn(top, 'trigger', { mayPause: true });
    kit.slots.pruneWaiting('jira', (key) => key.thread !== 'PROJ-2');
    assert.equal(kit.slots.getPausePlace(second), undefined);
    assert.deepEqual(ended, [], 'told after the change, never inside it');
    await Promise.resolve();
    assert.deepEqual(ended, [{ key: keyToString(second), isCancelled: true, ids: ['req_second'] }]);
  });

  it('a paused request that closes by itself leaves its place; the last one gone, the place goes (not a cancel); a superseded one does not count', async () => {
    const { kit, ended } = createFullKit();
    await noteHanded(kit, 1);
    await kit.slots.checkIn(top, 'trigger', { mayPause: true });
    const record = { ...createClosedRecord('trackerEvent', 'superseded'), id: 'req_second', conversationKey: keyToString(second), isPriorityPaused: true as const };
    kit.slots.noteRequestClosed(record);
    assert.notEqual(kit.slots.getPausePlace(second), undefined);
    kit.slots.noteRequestClosed({ ...record, closeReason: 'final' });
    assert.equal(kit.slots.getPausePlace(second), undefined);
    await Promise.resolve();
    assert.deepEqual(ended, [{ key: keyToString(second), isCancelled: false, ids: ['req_second'] }]);
  });

  it('a resume\'s start (noteStarted) removes the place and ends nothing', async () => {
    const { kit, ended } = createFullKit();
    await noteHanded(kit, 1);
    await kit.slots.checkIn(top, 'trigger', { mayPause: true });
    kit.slots.noteStarted(second);
    await Promise.resolve();
    assert.equal(kit.slots.getPausePlace(second), undefined);
    assert.deepEqual(ended, []);
  });

  it('getProjectRunningCount: the slots\' own count of a project\'s running issues, a reservation included — what the balance comment names', async () => {
    const { kit } = createFullKit();
    assert.equal(kit.slots.getProjectRunningCount(first), 2, 'PROJ-1 and PROJ-2');
    kit.setMaxConcurrent(3);
    assert.equal((await kit.slots.checkIn(createJiraConversationKey('PROJ-5'), 'trigger')).kind, 'granted');
    assert.equal(kit.slots.getProjectRunningCount(first), 3, 'the reservation counts');
    assert.equal(kit.slots.getProjectRunningCount(createJiraConversationKey('OPS-1')), 0);
  });

  it('the protection window comes from the deps (a flow\'s shorter one)', async () => {
    const { kit, paused } = createFullKit({ pauseProtectionMs: minuteMs });
    kit.setOpenRequests([
      { key: first, kind: 'trackerEvent', id: 'req_first', createdAt: nowMs - 60 * minuteMs, lastPersonWordAt: nowMs - 2 * minuteMs },
      { key: second, kind: 'trackerEvent', id: 'req_second', createdAt: nowMs - 50 * minuteMs, lastPersonWordAt: nowMs - 2 * minuteMs },
    ]);
    await noteHanded(kit, 1);
    assert.equal((await kit.slots.checkIn(top, 'trigger', { mayPause: true })).kind, 'granted', 'the words are older than the shorter window');
    assert.equal(paused.length, 1);
  });

  it('restorePausePlace writes a place back at the head of its rank; cancelPause(…, false) drops it as a closed one', async () => {
    const { kit, ended } = createFullKit();
    kit.slots.restorePausePlace(second, ['req_second'], 'top');
    assert.deepEqual(kit.slots.getPausePlace(second)?.pausedRequestIds, ['req_second']);
    kit.slots.cancelPause(second, false);
    await Promise.resolve();
    assert.deepEqual(ended, [{ key: keyToString(second), isCancelled: false, ids: ['req_second'] }]);
  });
});

describe('TaskAgentSlots — the per-project balancer (S4c)', () => {
  const nowMs = 10 * 60 * 60 * 1000;
  const minuteMs = 60 * 1000;
  const abc1 = createJiraConversationKey('ABC-1');
  const abc2 = createJiraConversationKey('ABC-2');
  const abc9 = createJiraConversationKey('ABC-9');
  const xyz1 = createJiraConversationKey('XYZ-1');
  const mno1 = createJiraConversationKey('MNO-1');
  const mno88 = createJiraConversationKey('MNO-88');

  /** ABC-1 (09:00) and ABC-2 (09:50) working on Medium hand-overs both found handed; the balancer on unless told otherwise. */
  function createBalanceKit(options: { maxConcurrent?: number; isOn?: boolean } = {}) {
    let isOn = options.isOn ?? true;
    const paused: string[] = [];
    const kit = createTestSlots({
      maxConcurrent: options.maxConcurrent ?? 2,
      now: () => nowMs,
      getIsProjectBalanceOn: () => isOn,
      onConversationPaused: (victimKey, pause) => paused.push(`${keyToString(victimKey)} ${pause.reason}`),
      priorities: Object.fromEntries([abc1, abc2, abc9, xyz1, mno1].map((key) => [keyToString(key), createStoredPriority('Medium')])),
    });
    kit.setOpenRequests([
      { key: abc1, kind: 'trackerEvent', id: 'req_f1', createdAt: nowMs - 60 * minuteMs },
      { key: abc2, kind: 'trackerEvent', id: 'req_f2', createdAt: nowMs - 10 * minuteMs },
    ]);
    return { kit, paused, setOn: (next: boolean) => { isOn = next; } };
  }

  async function noteHanded(kit: ReturnType<typeof createTestSlots>, keys: SessionKeyList): Promise<void> {
    await kit.slots.notePriorities(keys.map((key) => ({ key, priority: kit.getPriorities()[keyToString(key)] ?? null, isHanded: true, pollId: 1 })));
  }
  type SessionKeyList = Array<ReturnType<typeof createJiraConversationKey>>;

  it('the fair order: a starved project\'s place starts before an older place of a project that runs something; off — the list order', async () => {
    for (const isOn of [true, false]) {
      const { kit } = createBalanceKit({ isOn });
      await kit.slots.checkIn(abc9, 'trigger');
      await kit.slots.checkIn(xyz1, 'trigger');
      kit.setOpenRequests([{ key: abc1, kind: 'trackerEvent', id: 'req_f1' }]);
      const [first] = kit.slots.listWaiting('jira');
      assert.equal(first.key.thread, isOn ? 'XYZ-1' : 'ABC-9');
      assert.equal((await kit.slots.checkIn(isOn ? xyz1 : abc9, 'trigger')).kind, 'granted');
      assert.equal((await kit.slots.checkIn(isOn ? abc9 : xyz1, 'trigger')).kind, 'queued');
    }
  });

  it('a queued answer says the balancer is on (the queued comment\'s clause); off says nothing', async () => {
    const on = createBalanceKit();
    assert.deepEqual(await on.kit.slots.checkIn(xyz1, 'trigger'), { kind: 'queued', isNewlyQueued: true, aheadCount: 0, maxConcurrent: 2, priorityLabel: 'Medium', isProjectBalanceOn: true });
    const off = createBalanceKit({ isOn: false });
    assert.deepEqual(await off.kit.slots.checkIn(xyz1, 'trigger'), { kind: 'queued', isNewlyQueued: true, aheadCount: 0, maxConcurrent: 2, priorityLabel: 'Medium' });
  });

  it('listOfferPlaces names the starved project\'s handed hand-over place, never a top one or one with no issue to pause', async () => {
    const { kit } = createBalanceKit();
    await noteHanded(kit, [abc1, abc2, xyz1]);
    await kit.slots.checkIn(xyz1, 'trigger');
    assert.deepEqual(kit.slots.listOfferPlaces('jira', () => true).map((key) => key.thread), ['XYZ-1']);
    assert.deepEqual(kit.slots.listOfferPlaces('jira', () => false), [], 'not a hand-over place');
    assert.equal(kit.slots.getOfferVictim(xyz1)?.key.thread, 'ABC-2', 'the newest start of the crowded project');
    kit.setOpenRequests([{ key: abc1, kind: 'trackerEvent', id: 'req_f1' }, { key: mno1, kind: 'trackerEvent', id: 'req_i1' }]);
    await noteHanded(kit, [abc1, mno1]);
    assert.deepEqual(kit.slots.listOfferPlaces('jira', () => true), [], 'one running each: no victim, no offer');
  });

  it('a «take» pauses ONE crowded issue in the place\'s own check-in and takes that slot, even behind a higher place — never a second', async () => {
    const { kit, paused } = createBalanceKit({ maxConcurrent: 3 });
    kit.setOpenRequests([...kit.getOpenRequests(), { key: mno1, kind: 'trackerEvent', id: 'req_i1', createdAt: nowMs - 30 * minuteMs }]);
    await kit.slots.notePriorities([{ key: mno88, priority: createStoredPriority('High'), pollId: 1 }]);
    await noteHanded(kit, [abc1, abc2, mno1, xyz1]);
    await kit.slots.checkIn(mno88, 'trigger');
    await kit.slots.checkIn(xyz1, 'trigger');
    await kit.slots.noteOffer(xyz1, { offeredAt: nowMs, state: 'open', requester: 'anna', requestId: 'req_offer', commentId: '100' });
    const decided = await kit.slots.decideOffer(xyz1, 'take', 'Anna');
    assert.equal(decided.kind, 'taken');
    assert.equal(decided.kind === 'taken' ? decided.victim.key.thread : null, 'ABC-2');
    assert.equal((await kit.slots.checkIn(xyz1, 'trigger')).kind, 'granted');
    assert.deepEqual(paused, [`${keyToString(abc2)} balance`]);
    assert.equal((await kit.slots.checkIn(mno88, 'trigger')).kind, 'queued', 'the High place keeps waiting for a free slot');
    kit.slots.noteStartFailed(xyz1);
    kit.setOpenRequests([...kit.getOpenRequests(), { key: createJiraConversationKey('MNO-2'), kind: 'trackerEvent', id: 'req_i2' }]);
    await kit.slots.checkIn(xyz1, 'trigger');
    assert.equal(paused.length, 1, 'the take is spent');
  });

  it('decideOffer: off, no place, a free slot or a running project (notNeeded), «wait», a «take» with nothing to pause (noCandidate)', async () => {
    const { kit, setOn } = createBalanceKit();
    setOn(false);
    assert.equal((await kit.slots.decideOffer(xyz1, 'take', 'Anna')).kind, 'off');
    setOn(true);
    assert.equal((await kit.slots.decideOffer(xyz1, 'take', 'Anna')).kind, 'noPlace');
    await noteHanded(kit, [abc1, abc2]);
    await kit.slots.checkIn(xyz1, 'trigger');
    assert.equal((await kit.slots.decideOffer(xyz1, 'wait', 'Anna')).kind, 'waiting');
    assert.equal(kit.slots.getOffer(xyz1)?.decision, 'wait');
    kit.setOpenRequests([{ key: abc1, kind: 'trackerEvent', id: 'req_f1', lastPersonWordAt: nowMs - minuteMs }, { key: abc2, kind: 'trackerEvent', id: 'req_f2', createdAt: nowMs - 10 * minuteMs, lastPersonWordAt: nowMs - minuteMs }]);
    assert.equal((await kit.slots.decideOffer(xyz1, 'take', 'Anna')).kind, 'noCandidate', 'both protected');
    kit.setOpenRequests([{ key: abc1, kind: 'trackerEvent', id: 'req_f1' }]);
    assert.equal((await kit.slots.decideOffer(xyz1, 'take', 'Anna')).kind, 'notNeeded', 'a free slot reaches it');
  });

  it('the issue the offer named stays the one shown and paused while it may still be paused: after a «wait», in the picture and on the «take»; then a fresh pick', async () => {
    const { kit } = createBalanceKit();
    await noteHanded(kit, [abc1, abc2]);
    await kit.slots.checkIn(xyz1, 'trigger');
    // The offer named ABC-1 (a fresh pick would name ABC-2, the newest start): the person read ABC-1 in the comment.
    await kit.slots.noteOffer(xyz1, { offeredAt: nowMs, state: 'open', requester: 'anna', victimKey: keyToString(abc1) });
    assert.equal(kit.slots.getQueuePicture(xyz1).offer?.victim?.key.thread, 'ABC-1', 'the picture names the offered issue, not the fresh pick');
    assert.equal((await kit.slots.decideOffer(xyz1, 'wait', 'Anna')).kind, 'waiting');
    assert.equal(kit.slots.getOffer(xyz1)?.victimKey, keyToString(abc1), 'the «wait» keeps the offered issue');
    assert.equal(kit.slots.getQueuePicture(xyz1).offer?.victim?.key.thread, 'ABC-1', 'still shown after the «wait»');
    const taken = await kit.slots.decideOffer(xyz1, 'take', 'Anna');
    assert.equal(taken.kind === 'taken' ? taken.victim.key.thread : null, 'ABC-1', 'a later «take» pauses the offered issue');
    assert.equal(kit.slots.getOffer(xyz1)?.victimKey, keyToString(abc1));
    // ABC-1 got a person's word since: it may no longer be paused, so a fresh pick stands in for it.
    kit.setOpenRequests([{ key: abc1, kind: 'trackerEvent', id: 'req_f1', createdAt: nowMs - 60 * minuteMs, lastPersonWordAt: nowMs - minuteMs }, { key: abc2, kind: 'trackerEvent', id: 'req_f2', createdAt: nowMs - 10 * minuteMs }]);
    assert.equal(kit.slots.getQueuePicture(xyz1).offer?.victim?.key.thread, 'ABC-2');
  });

  it('an open offer and its «take» end when the project runs an issue again; turned off, every offer ends — a «wait» kept', async () => {
    const { kit } = createBalanceKit();
    await kit.slots.checkIn(xyz1, 'trigger');
    await kit.slots.noteOffer(xyz1, { offeredAt: nowMs, state: 'open', decision: 'take', victimKey: keyToString(abc2) });
    kit.setOpenRequests([...kit.getOpenRequests(), { key: createJiraConversationKey('XYZ-7'), kind: 'trackerEvent', id: 'req_g7' }]);
    await kit.slots.checkIn(xyz1, 'trigger');
    assert.deepEqual({ state: kit.slots.getOffer(xyz1)?.state, decision: kit.slots.getOffer(xyz1)?.decision }, { state: 'ended', decision: undefined });
    const second = createBalanceKit();
    await second.kit.slots.checkIn(xyz1, 'trigger');
    await second.kit.slots.noteOffer(xyz1, { offeredAt: nowMs, state: 'open', decision: 'wait' });
    second.setOn(false);
    await second.kit.slots.checkIn(xyz1, 'trigger');
    assert.deepEqual({ state: second.kit.slots.getOffer(xyz1)?.state, decision: second.kit.slots.getOffer(xyz1)?.decision }, { state: 'ended', decision: 'wait' });
  });

  it('the queue picture: running by project with the newest of a crowded one, the queue with this place, its offer; the status counts', async () => {
    const { kit } = createBalanceKit();
    await noteHanded(kit, [abc1, abc2]);
    await kit.slots.checkIn(abc9, 'trigger');
    await kit.slots.checkIn(xyz1, 'trigger');
    await kit.slots.noteOffer(xyz1, { offeredAt: nowMs, state: 'open', victimKey: keyToString(abc2) });
    const picture = kit.slots.getQueuePicture(xyz1);
    assert.deepEqual(picture.runningByProject.map(({ space, count, newest }) => [space, count, newest?.key.thread ?? null]), [['ABC', 2, 'ABC-2']]);
    assert.deepEqual(picture.waiting.map((issue) => [issue.key.thread, issue.isThis]), [['XYZ-1', true], ['ABC-9', false]]);
    assert.deepEqual(picture.starvedSpaces, ['XYZ']);
    assert.equal(picture.offer?.victim?.key.thread, 'ABC-2');
    const status = kit.slots.getStatus();
    assert.deepEqual([status.runningByProject, status.openOfferCount, status.isProjectBalanceOn], [[{ project: 'jira:ABC', count: 2 }], 1, true]);
  });
});
