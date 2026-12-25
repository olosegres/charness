/**
 * @description The file of `shownAnswers.ts`: how far each topic has been shown its agent's answer, `DATA_DIR/shown-answers/<topic>.json`.
 * Written at once with every message that lands, never debounced: a crash leaves no time for it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically } from '../configDirFile';
import { checkMayWriteAt, dataDirFs } from '../dataDirFs';
import { keyToString, type SessionKey } from '../sessionKey';
import { resolveDataDir } from '../state';
import { checkIsRecord } from './checkIsRecord';
import type { AgentTextPosition, ShownAnswerMark, ShownAnswerMessage } from './shownAnswers';

/** It holds the agent's words. */
const markFileMode = 0o600;

function getMarkPath(key: SessionKey): string {
  return path.join(resolveDataDir(), 'shown-answers', `${encodeURIComponent(keyToString(key))}.json`);
}

function checkIsPosition(value: unknown): value is AgentTextPosition {
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.messageId === 'string'
    && (value.partId === null || typeof value.partId === 'string') && typeof value.length === 'number';
}

function checkIsMessage(value: unknown): value is ShownAnswerMessage {
  return checkIsRecord(value) && typeof value.id === 'number' && typeof value.text === 'string';
}

export function loadShownAnswerMark(key: SessionKey): ShownAnswerMark | null {
  const filePath = getMarkPath(key);
  try {
    if (!fs.existsSync(filePath)) return null;
    const saved: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!checkIsRecord(saved) || !checkIsPosition(saved.position)) return null;
    return { position: saved.position, message: checkIsMessage(saved.message) ? saved.message : null };
  } catch (error) {
    console.error(`[shown] how far ${keyToString(key)} was shown its answer could not be read:`, error instanceof Error ? error.message : error);
    return null;
  }
}

/** `null` removes the topic's file. Never throws: an answer is shown also when that cannot be saved. */
export function saveShownAnswerMark(key: SessionKey, mark: ShownAnswerMark | null): void {
  const filePath = getMarkPath(key);
  try {
    if (!checkMayWriteAt(filePath)) return;
    if (mark === null) dataDirFs.rmSync(filePath, { force: true });
    else writeJsonFileAtomically(filePath, mark, markFileMode);
  } catch (error) {
    console.error(`[shown] how far ${keyToString(key)} was shown its answer could not be saved:`, error instanceof Error ? error.message : error);
  }
}
