/**
 * @description The file of `shownAnswers.ts`: how far each topic has been shown its agent's answer, and what it still waited for when the bot
 * went away, `DATA_DIR/shown-answers/<topic>.json`.
 * Written at once with every message that lands and every step the agent's log is read on, never debounced: a crash leaves no time for it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically } from '../configDirFile';
import { checkMayWriteAt, dataDirFs } from '../dataDirFs';
import { keyToString, tryKeyFromString, type SessionKey } from '../sessionKey';
import { compareVersionTexts } from '../selfUpdate/semver';
import { resolveDataDir } from '../state';
import type { JsonStreamTailOffset } from '../types';
import { checkIsRecord } from './checkIsRecord';
import type { AgentTextPosition, SavedShownAnswer, ShownAnswerMark, ShownAnswerMessage } from './shownAnswers';

/** It holds the agent's words. */
const markFileMode = 0o600;

/** @description Which version of the bot runs, and which one was noted last as run (a start notes its own only at its end); missing when not known. */
export interface BotVersions {
  running: string | null;
  lastRun: string | undefined;
}

/**
 * A bot of a version older than the file ran after it was written (the person had gone back to one): it knew nothing of the file, and the
 * topic went on without it, so its places are out of date and only its texts still hold. A file newer than the bot that reads it is no such case: this one knows it.
 */
function checkIsOutlived(writtenBy: unknown, { running, lastRun }: BotVersions): boolean {
  if (typeof writtenBy !== 'string' || running === null || lastRun === undefined) return false;
  const lastRunToFile = compareVersionTexts(lastRun, writtenBy);
  const fileToRunning = compareVersionTexts(writtenBy, running);
  return lastRunToFile !== null && lastRunToFile < 0 && fileToRunning !== null && fileToRunning <= 0;
}

const markFileEnding = '.json';

function getMarksDirectory(): string {
  return path.join(resolveDataDir(), 'shown-answers');
}

function getMarkPath(key: SessionKey): string {
  return path.join(getMarksDirectory(), `${encodeURIComponent(keyToString(key))}${markFileEnding}`);
}

/** The topic a file of the directory belongs to; `null`: a leftover of a save that was cut short, or somebody else's file. */
function getMarkTopic(fileName: string): SessionKey | null {
  if (!fileName.endsWith(markFileEnding)) return null;
  try {
    return tryKeyFromString(decodeURIComponent(fileName.slice(0, -markFileEnding.length)));
  } catch {
    return null;
  }
}

/** @description The topics something is saved of. Never throws. */
export function listShownAnswerTopics(): SessionKey[] {
  try {
    if (!fs.existsSync(getMarksDirectory())) return [];
    return fs.readdirSync(getMarksDirectory()).map(getMarkTopic).filter((key) => key !== null);
  } catch (error) {
    console.error('[shown] what was saved of the topics\' answers could not be listed:', error instanceof Error ? error.message : error);
    return [];
  }
}

function checkIsPosition(value: unknown): value is AgentTextPosition {
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.messageId === 'string'
    && (value.partId === null || typeof value.partId === 'string') && typeof value.length === 'number';
}

function checkIsMessage(value: unknown): value is ShownAnswerMessage {
  return checkIsRecord(value) && typeof value.id === 'number' && typeof value.text === 'string';
}

function checkIsLogTail(value: unknown): value is JsonStreamTailOffset {
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.offsetBytes === 'number';
}

function getMark(value: unknown): ShownAnswerMark | null {
  if (!checkIsRecord(value) || !checkIsPosition(value.position)) return null;
  return { position: value.position, message: checkIsMessage(value.message) ? value.message : null };
}

export function loadShownAnswer(key: SessionKey, versions: BotVersions): SavedShownAnswer {
  const nothing: SavedShownAnswer = { mark: null, unsentTexts: [] };
  const filePath = getMarkPath(key);
  try {
    if (!fs.existsSync(filePath)) return nothing;
    const saved: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!checkIsRecord(saved)) return nothing;
    const unsentTexts = Array.isArray(saved.unsentTexts) ? saved.unsentTexts.filter((text): text is string => typeof text === 'string') : [];
    if (checkIsOutlived(saved.version, versions)) {
      // The older bot went on from a place of its own, but it told none of these.
      const outlived: SavedShownAnswer = { ...nothing, unsentTexts };
      saveShownAnswer(key, outlived, versions);
      return outlived;
    }
    return { mark: getMark(saved.mark), unsentTexts, ...(checkIsLogTail(saved.logTail) ? { logTail: saved.logTail } : {}) };
  } catch (error) {
    console.error(`[shown] how far ${keyToString(key)} was shown its answer could not be read:`, error instanceof Error ? error.message : error);
    return nothing;
  }
}

/**
 * A topic with nothing to keep has no file. Never throws: an answer is shown also when that cannot be saved.
 * The file names the version noted by now, not the running one: a start cut short before its note is followed by one that finds the older
 * version noted still, and would take its own file for one an older bot ran after.
 */
export function saveShownAnswer(key: SessionKey, saved: SavedShownAnswer, { running, lastRun }: BotVersions): void {
  const filePath = getMarkPath(key);
  try {
    if (!checkMayWriteAt(filePath)) return;
    if (saved.mark === null && saved.unsentTexts.length === 0 && !saved.logTail) dataDirFs.rmSync(filePath, { force: true });
    else writeJsonFileAtomically(filePath, { version: lastRun ?? running, ...saved }, markFileMode);
  } catch (error) {
    console.error(`[shown] how far ${keyToString(key)} was shown its answer could not be saved:`, error instanceof Error ? error.message : error);
  }
}
