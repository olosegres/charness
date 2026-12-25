/**
 * @description The compactions the bot has under way on OpenCode 1, one per conversation, kept in `DATA_DIR`: the bot asked for them and has
 * not told how they ended. OpenCode goes on with one while the bot restarts, and says nowhere who asked for it. (OpenCode 2 keeps its own
 * with the prompts, `openCodeV2/promptStore.ts`.)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically } from '../configDirFile';
import { checkMayWriteAt } from '../dataDirFs';
import { keyToString, type SessionKey } from '../sessionKey';
import { resolveDataDir } from '../state';
import { checkIsRecord } from './checkIsRecord';

export interface OpenCodeCompactionMark {
  sessionId: string;
  /** When the bot asked for it: a summary stored since then is the one it waits for. */
  startedAtMs: number;
}

const marksFileName = 'opencode-compactions.json';
const marksFileMode = 0o600;

function getMarksPath(): string {
  return path.join(resolveDataDir(), marksFileName);
}

function readMarks(): Record<string, unknown> {
  const filePath = getMarksPath();
  if (!fs.existsSync(filePath)) return {};
  const saved: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return checkIsRecord(saved) ? saved : {};
}

export function loadOpenCodeCompactionMark(key: SessionKey): OpenCodeCompactionMark | null {
  try {
    const mark = readMarks()[keyToString(key)];
    if (!checkIsRecord(mark) || typeof mark.sessionId !== 'string' || typeof mark.startedAtMs !== 'number') return null;
    return { sessionId: mark.sessionId, startedAtMs: mark.startedAtMs };
  } catch (error) {
    console.error('[OpenCode] the compactions under way could not be read:', error instanceof Error ? error.message : error);
    return null;
  }
}

/** `null` removes the conversation's mark. Never throws: a compaction runs also when it cannot be marked. */
export function saveOpenCodeCompactionMark(key: SessionKey, mark: OpenCodeCompactionMark | null): void {
  const filePath = getMarksPath();
  try {
    if (!checkMayWriteAt(filePath)) return;
    let marks: Record<string, unknown> = {};
    try {
      marks = readMarks();
    } catch (error) {
      console.error('[OpenCode] the file of the compactions under way is damaged, it is written anew:', error instanceof Error ? error.message : error);
    }
    const { [keyToString(key)]: previous, ...others } = marks;
    if (mark === null && previous === undefined) return;
    writeJsonFileAtomically(filePath, mark === null ? others : { ...others, [keyToString(key)]: mark }, marksFileMode);
  } catch (error) {
    console.error(`[OpenCode] the compaction of ${keyToString(key)} could not be marked:`, error instanceof Error ? error.message : error);
  }
}
