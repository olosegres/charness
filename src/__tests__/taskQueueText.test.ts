/**
 * @description The queue as an agent reads it (`trackers/taskQueueText.ts`, S4c): `task_queue`'s answer and the picture an offer carries
 * — issues by key, priority and age only, projects by key and count.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatTaskQueueAge, formatTaskQueuePicture } from '../trackers/taskQueueText';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';

const nowMs = Date.UTC(2026, 11, 22, 10, 30);
const minuteMs = 60 * 1000;

describe('formatTaskQueuePicture', () => {
  it('the cap, the running projects with the newest of a crowded one, a starved project at 0, the queue with this place, the offer', () => {
    const text = formatTaskQueuePicture({
      maxConcurrent: 20,
      runningCount: 20,
      isProjectBalanceOn: true,
      runningByProject: [
        { project: 'jira:ABC', space: 'ABC', count: 14, newest: { key: makeJiraKey('ABC-1302'), priorityLabel: 'Medium', sinceMs: nowMs - 9 * minuteMs } },
        { project: 'jira:DEF', space: 'DEF', count: 4, newest: null },
      ],
      starvedSpaces: ['XYZ'],
      waiting: [
        { key: makeJiraKey('MNO-88'), priorityLabel: 'High', sinceMs: nowMs - 12 * minuteMs, isThis: false, isPaused: false },
        { key: makeJiraKey('XYZ-15'), priorityLabel: 'Medium', sinceMs: nowMs - 3 * minuteMs, isThis: true, isPaused: false },
      ],
      offer: { offeredAt: nowMs - 28 * minuteMs, state: 'open', victim: { key: makeJiraKey('ABC-1302'), priorityLabel: 'Medium', sinceMs: nowMs - 9 * minuteMs } },
    }, nowMs);
    const lines = text.split('\n');
    assert.equal(lines[0], 'Slots: 20 of 20 in use (cap 20) · project balance on');
    assert.equal(lines[1], 'Running by project: ABC 14 (newest ABC-1302, Medium, 9 min) · DEF 4 · XYZ 0');
    assert.equal(lines[2], 'Queue (start order): 1. MNO-88, High, 12 min · 2. XYZ-15, Medium, 3 min ← this issue');
    assert.match(lines[3], /^Offer for this issue: open since \d\d:\d\d — pause ABC-1302, Medium, 9 min \(newest start of a project running several\); not answered\.$/);
  });

  it('ages read in minutes, then hours', () => {
    assert.equal(formatTaskQueueAge(nowMs - 59 * minuteMs, nowMs), '59 min');
    assert.equal(formatTaskQueueAge(nowMs - 120 * minuteMs, nowMs), '2 h');
    assert.equal(formatTaskQueueAge(nowMs - 125 * minuteMs, nowMs), '2 h 5 min');
  });
});
