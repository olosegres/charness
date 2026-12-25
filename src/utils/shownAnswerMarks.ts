/**
 * @description The file of `shownAnswers.ts`: how far each topic has been shown its agent's answer, and what it still waited for when the bot
 * went away, `DATA_DIR/shown-answers/<topic>.json`.
 * Written at once with every message that lands, never debounced: a crash leaves no time for it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically } from '../configDirFile';
import { checkMayWriteAt, dataDirFs } from '../dataDirFs';
import { keyToString, type SessionKey } from '../sessionKey';
import { resolveDataDir } from '../state';
import { checkIsRecord } from './checkIsRecord';
import type { AgentTextPosition, SavedShownAnswer, ShownAnswerMark, ShownAnswerMessage } from './shownAnswers';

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

function getMark(value: unknown): ShownAnswerMark | null {
  if (!checkIsRecord(value) || !checkIsPosition(value.position)) return null;
  return { position: value.position, message: checkIsMessage(value.message) ? value.message : null };
}

export function loadShownAnswer(key: SessionKey): SavedShownAnswer {
  const nothing: SavedShownAnswer = { mark: null, unsentTexts: [] };
  const filePath = getMarkPath(key);
  try {
    if (!fs.existsSync(filePath)) return nothing;
    const saved: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!checkIsRecord(saved)) return nothing;
    const unsentTexts = Array.isArray(saved.unsentTexts) ? saved.unsentTexts.filter((text): text is string => typeof text === 'string') : [];
    return { mark: getMark(saved.mark), unsentTexts };
  } catch (error) {
    console.error(`[shown] how far ${keyToString(key)} was shown its answer could not be read:`, error instanceof Error ? error.message : error);
    return nothing;
  }
}

/** A topic with nothing to keep has no file. Never throws: an answer is shown also when that cannot be saved. */
export function saveShownAnswer(key: SessionKey, saved: SavedShownAnswer): void {
  const filePath = getMarkPath(key);
  try {
    if (!checkMayWriteAt(filePath)) return;
    if (saved.mark === null && saved.unsentTexts.length === 0) dataDirFs.rmSync(filePath, { force: true });
    else writeJsonFileAtomically(filePath, saved, markFileMode);
  } catch (error) {
    console.error(`[shown] how far ${keyToString(key)} was shown its answer could not be saved:`, error instanceof Error ? error.message : error);
  }
}
