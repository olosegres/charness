/**
 * @description The place Claude's log is read up to is saved twice: in `state.json`, and for a Telegram topic in the topic's own file too, in
 * one write with the words that still wait to be sent (`shownAnswers.ts`). The two differ after a kill, and the file is right then:
 * `state.json` is saved later, or already stands behind words that were still held on their way to the topic.
 *
 * A bot of an older version knows only `state.json` and moves that place on alone; back on this version, the file's place is the stale
 * one. So the record in `state.json` carries a seal of its own content. The older bot writes its record without one, or takes it over
 * into a record it changed: either way it no longer fits, and `state.json` is right.
 *
 * Pure.
 */

import { createHash } from 'node:crypto';
import type { JsonStreamTailOffset } from '../types';

export interface SavedLogTails {
  /** From `state.json`. */
  stateTail: JsonStreamTailOffset | null;
  /** From the topic's own file. */
  shownAnswerTail: JsonStreamTailOffset | null;
  /** The conversation the topic is in: a place in the log of another one says nothing. */
  claudeSessionId: string | null;
}

/** @description `tail` as it goes into `state.json`. */
export function getSealedLogTail(tail: JsonStreamTailOffset): JsonStreamTailOffset {
  const { seal: _seal, ...record } = tail;
  return { ...record, seal: createHash('sha256').update(JSON.stringify(record)).digest('hex') };
}

/** Whether a bot that knows of the seal wrote this record, and nobody changed it since. */
function checkIsLogTailSealed(tail: JsonStreamTailOffset): boolean {
  return tail.seal === getSealedLogTail(tail).seal;
}

/** @description The place to read on from at a start; `null` when neither is known. */
export function getLogTailToReadOnFrom({ stateTail, shownAnswerTail, claudeSessionId }: SavedLogTails): JsonStreamTailOffset | null {
  if (shownAnswerTail === null || shownAnswerTail.sessionId !== claudeSessionId) return stateTail;
  const isStateTailNewer = stateTail?.sessionId === claudeSessionId && !checkIsLogTailSealed(stateTail);
  return isStateTailNewer ? stateTail : shownAnswerTail;
}
