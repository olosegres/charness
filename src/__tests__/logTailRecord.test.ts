/**
 * @description Which of the two saved places Claude's log is read on from at a start (TGC-130, `utils/logTailRecord.ts`): the one in the topic's
 * own file, saved with the words that wait, or the one in `state.json`. A bot of an older version, run in between, moves only the
 * second one on.
 *
 * The same with a real bot: `adoptReplayE2e.test.ts`, «a bot of an older version».
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { JsonStreamTailOffset } from '../types';
import { getLogTailToReadOnFrom, getSealedLogTail } from '../utils/logTailRecord';
import { getTailRecordWithoutPendingWork } from '../utils/lostWork';

const claudeSessionId = 'ses_1';

function createTail(offsetBytes: number, more: Partial<JsonStreamTailOffset> = {}): JsonStreamTailOffset {
  return { sessionId: claudeSessionId, offsetBytes, backgroundTaskIds: [], isTurnInFlight: false, outstandingToolUseIds: [], ...more };
}

const readBack = (tail: JsonStreamTailOffset): JsonStreamTailOffset => JSON.parse(JSON.stringify(tail));

describe('where Claude\'s log is read on from', () => {
  it('a kill left state.json behind the topic\'s file, or ahead of it over words that were still held: the file\'s place', () => {
    for (const stateOffset of [100, 200, 300]) {
      const taken = getLogTailToReadOnFrom({ stateTail: readBack(getSealedLogTail(createTail(stateOffset))), shownAnswerTail: createTail(200), claudeSessionId });
      assert.equal(taken?.offsetBytes, 200, `state.json at ${stateOffset}`);
    }
  });

  it('a kill before state.json had any place of this conversation: the file\'s place', () => {
    for (const stateTail of [null, getSealedLogTail(createTail(900, { sessionId: 'ses_before' })), createTail(900, { sessionId: 'ses_before' })]) {
      assert.equal(getLogTailToReadOnFrom({ stateTail, shownAnswerTail: createTail(200), claudeSessionId })?.offsetBytes, 200);
    }
  });

  it('a bot of an older version read on in between, its place only in state.json: that one', () => {
    assert.equal(getLogTailToReadOnFrom({ stateTail: createTail(600), shownAnswerTail: createTail(100), claudeSessionId })?.offsetBytes, 600);
  });

  it('a bot of an older version told the agent of the work that was lost, and took it off the record it found: not told again', () => {
    const work = { backgroundTaskIds: ['task_1'], backgroundTasks: [{ taskId: 'task_1', description: 'build' }], lastTurnEndedAtMs: 1 };
    const stateTail = getTailRecordWithoutPendingWork(readBack(getSealedLogTail(createTail(100, work))));
    assert.deepEqual(getLogTailToReadOnFrom({ stateTail, shownAnswerTail: createTail(100, work), claudeSessionId })?.backgroundTasks, undefined);
  });

  it('a topic whose file has no place, or one of another conversation: state.json\'s', () => {
    for (const shownAnswerTail of [null, createTail(900, { sessionId: 'ses_before' })]) {
      assert.equal(getLogTailToReadOnFrom({ stateTail: getSealedLogTail(createTail(100)), shownAnswerTail, claudeSessionId })?.offsetBytes, 100);
    }
    assert.equal(getLogTailToReadOnFrom({ stateTail: null, shownAnswerTail: null, claudeSessionId }), null);
  });
});
