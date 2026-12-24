/**
 * @description What a topic's OpenCode 2 conversation has under way, saved in `DATA_DIR/opencode2/prompts/<topic>.json` so that a
 * bot restart keeps it: the records of what was sent and whose turn has not ended (`promptTracking.ts`), and the sub-agents that
 * run. Written at once (never debounced): a record is saved BEFORE its POST.
 *
 * In `DATA_DIR/opencode2/compactions/<topic>.json` the compaction the bot asked for and whose end it does not know yet
 * (`compaction.ts`), saved before its call too.
 *
 * Beside them `DATA_DIR/opencode2/left-behind.json`: by session, the ids of given-up messages until the server took them back. By
 * session, as any topic may come back to it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically } from '../configDirFile';
import { checkMayWriteAt, dataDirFs } from '../dataDirFs';
import { keyToString, tryKeyFromString, type SessionKey } from '../sessionKey';
import { checkIsRecord } from '../utils/checkIsRecord';
import type { OpenCodeV2SavedCompaction } from './compaction';
import type { OpenCodePromptRecord } from './promptTracking';

/** The texts are the person's own words. */
const savedWorkFileMode = 0o600;
const savedWorkFileExtension = '.json';

export interface OpenCodeV2SavedWork {
  records: OpenCodePromptRecord[];
  /** The sessions of the sub-agents that run, each with the conversation's session it belongs to. */
  runningChildren: Array<{ sessionId: string; parentSessionId: string }>;
}

function checkIsMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function checkIsPromptRecord(value: unknown): value is OpenCodePromptRecord {
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.messageId === 'string' && typeof value.text === 'string'
    && typeof value.isParked === 'boolean' && typeof value.isNote === 'boolean' && typeof value.isFromPerson === 'boolean';
}

function checkIsSavedChild(value: unknown): value is OpenCodeV2SavedWork['runningChildren'][number] {
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.parentSessionId === 'string';
}

function checkIsSavedCompaction(value: unknown): value is OpenCodeV2SavedCompaction {
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.id === 'string' && typeof value.admittedAt === 'number'
    && typeof value.attempt === 'number' && (value.instruction === undefined || typeof value.instruction === 'string')
    && (value.isStopAsked === undefined || typeof value.isStopAsked === 'boolean');
}

export class OpenCodeV2PromptStore {
  private readonly directory: string;
  private readonly compactionDirectory: string;
  private readonly leftBehindPath: string;

  constructor(dataDirectory: string) {
    this.directory = path.join(dataDirectory, 'opencode2', 'prompts');
    this.compactionDirectory = path.join(dataDirectory, 'opencode2', 'compactions');
    this.leftBehindPath = path.join(dataDirectory, 'opencode2', 'left-behind.json');
  }

  private getFilePath(key: SessionKey, directory = this.directory): string {
    return path.join(directory, `${encodeURIComponent(keyToString(key))}${savedWorkFileExtension}`);
  }

  loadCompaction(key: SessionKey): OpenCodeV2SavedCompaction | null {
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(this.getFilePath(key, this.compactionDirectory), 'utf8'));
      return checkIsSavedCompaction(saved) ? saved : null;
    } catch (error) {
      if (!checkIsMissingFile(error)) console.error(`[OpenCode 2] the compaction of ${keyToString(key)} could not be read:`, error instanceof Error ? error.message : error);
      return null;
    }
  }

  /** Never throws. */
  saveCompaction(key: SessionKey, compaction: OpenCodeV2SavedCompaction | null): void {
    const filePath = this.getFilePath(key, this.compactionDirectory);
    try {
      if (!checkMayWriteAt(filePath)) return;
      if (compaction === null) dataDirFs.rmSync(filePath, { force: true });
      else writeJsonFileAtomically(filePath, compaction, savedWorkFileMode);
    } catch (error) {
      console.error(`[OpenCode 2] the compaction of ${keyToString(key)} could not be saved:`, error instanceof Error ? error.message : error);
    }
  }

  load(key: SessionKey): OpenCodeV2SavedWork {
    const work: OpenCodeV2SavedWork = { records: [], runningChildren: [] };
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(this.getFilePath(key), 'utf8'));
      if (!checkIsRecord(saved)) return work;
      if (Array.isArray(saved.records)) work.records = saved.records.filter(checkIsPromptRecord);
      if (Array.isArray(saved.runningChildren)) work.runningChildren = saved.runningChildren.filter(checkIsSavedChild);
    } catch (error) {
      if (!checkIsMissingFile(error)) console.error(`[OpenCode 2] what ${keyToString(key)} had under way could not be read:`, error instanceof Error ? error.message : error);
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

  private listFileNames(directory: string): string[] {
    try {
      return fs.readdirSync(directory).filter((name) => name.endsWith(savedWorkFileExtension));
    } catch (error) {
      if (!checkIsMissingFile(error)) console.error('[OpenCode 2] the saved work could not be listed:', error instanceof Error ? error.message : error);
      return [];
    }
  }

  /** @description The topics that have something of this conversation saved. */
  listTopicsWith(sessionId: string): SessionKey[] {
    const fileNames = new Set([...this.listFileNames(this.directory), ...this.listFileNames(this.compactionDirectory)]);
    return [...fileNames]
      .map((name) => tryKeyFromString(decodeURIComponent(name.slice(0, -savedWorkFileExtension.length))))
      .filter((key): key is SessionKey => key !== null && (
        this.load(key).records.some((record) => record.sessionId === sessionId) || this.loadCompaction(key)?.sessionId === sessionId));
  }

  private loadAllLeftBehind(): Record<string, string[]> {
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(this.leftBehindPath, 'utf8'));
      if (!checkIsRecord(saved)) return {};
      return Object.fromEntries(Object.entries(saved).map(([sessionId, ids]) => [
        sessionId,
        Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
      ]));
    } catch (error) {
      if (!checkIsMissingFile(error)) console.error('[OpenCode 2] what was left on the server could not be read:', error instanceof Error ? error.message : error);
      return {};
    }
  }

  /** @description The given-up messages the server may still hold for the session. */
  loadLeftBehind(sessionId: string): string[] {
    return this.loadAllLeftBehind()[sessionId] ?? [];
  }

  private saveLeftBehind(sessionId: string, messageIds: string[]): void {
    const { [sessionId]: _replaced, ...others } = this.loadAllLeftBehind();
    const all = messageIds.length > 0 ? { ...others, [sessionId]: messageIds } : others;
    try {
      if (!checkMayWriteAt(this.leftBehindPath)) return;
      if (Object.keys(all).length === 0) dataDirFs.rmSync(this.leftBehindPath, { force: true });
      else writeJsonFileAtomically(this.leftBehindPath, all, savedWorkFileMode);
    } catch (error) {
      console.error('[OpenCode 2] what was left on the server could not be saved:', error instanceof Error ? error.message : error);
    }
  }

  addLeftBehind(sessionId: string, messageId: string): void {
    const known = this.loadLeftBehind(sessionId);
    if (!known.includes(messageId)) this.saveLeftBehind(sessionId, [...known, messageId]);
  }

  deleteLeftBehind(sessionId: string, messageId: string): void {
    this.saveLeftBehind(sessionId, this.loadLeftBehind(sessionId).filter((id) => id !== messageId));
  }
}
