/**
 * @description What a topic's OpenCode 2 conversation has under way, saved in `DATA_DIR/opencode2/prompts/<topic>.json` so that a
 * bot restart keeps it: the records of what was sent and whose turn has not ended (`promptTracking.ts`), and the sub-agents that
 * run. Written at once (never debounced): a record is saved BEFORE its POST.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically } from '../configDirFile';
import { checkMayWriteAt, dataDirFs } from '../dataDirFs';
import { keyToString, type SessionKey } from '../sessionKey';
import { checkIsRecord } from '../utils/checkIsRecord';
import type { OpenCodePromptRecord } from './promptTracking';

/** The texts are the person's own words. */
const savedWorkFileMode = 0o600;

export interface OpenCodeV2SavedWork {
  records: OpenCodePromptRecord[];
  /** The sessions of the sub-agents that run, each with the conversation's session it belongs to. */
  runningChildren: Array<{ sessionId: string; parentSessionId: string }>;
}

function checkIsPromptRecord(value: unknown): value is OpenCodePromptRecord {
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.messageId === 'string' && typeof value.text === 'string'
    && typeof value.isParked === 'boolean' && typeof value.isNote === 'boolean' && typeof value.isFromPerson === 'boolean';
}

function checkIsSavedChild(value: unknown): value is OpenCodeV2SavedWork['runningChildren'][number] {
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.parentSessionId === 'string';
}

export class OpenCodeV2PromptStore {
  private readonly directory: string;

  constructor(dataDirectory: string) {
    this.directory = path.join(dataDirectory, 'opencode2', 'prompts');
  }

  private getFilePath(key: SessionKey): string {
    return path.join(this.directory, `${encodeURIComponent(keyToString(key))}.json`);
  }

  load(key: SessionKey): OpenCodeV2SavedWork {
    const work: OpenCodeV2SavedWork = { records: [], runningChildren: [] };
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(this.getFilePath(key), 'utf8'));
      if (!checkIsRecord(saved)) return work;
      if (Array.isArray(saved.records)) work.records = saved.records.filter(checkIsPromptRecord);
      if (Array.isArray(saved.runningChildren)) work.runningChildren = saved.runningChildren.filter(checkIsSavedChild);
    } catch (error) {
      const isMissing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
      if (!isMissing) console.error(`[OpenCode 2] what ${keyToString(key)} had under way could not be read:`, error instanceof Error ? error.message : error);
    }
    return work;
  }

  /** Never throws: a prompt goes out also when it cannot be saved. */
  save(key: SessionKey, work: OpenCodeV2SavedWork): void {
    const filePath = this.getFilePath(key);
    const isEmpty = work.records.length === 0 && work.runningChildren.length === 0;
    try {
      if (!checkMayWriteAt(filePath)) return;
      if (isEmpty) dataDirFs.rmSync(filePath, { force: true });
      else writeJsonFileAtomically(filePath, work, savedWorkFileMode);
    } catch (error) {
      console.error(`[OpenCode 2] what ${keyToString(key)} has under way could not be saved:`, error instanceof Error ? error.message : error);
    }
  }

  remove(key: SessionKey): void {
    this.save(key, { records: [], runningChildren: [] });
  }
}
