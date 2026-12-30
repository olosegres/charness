/**
 * @description What a topic's OpenCode 2 conversation has under way, saved in `DATA_DIR/opencode2/prompts/<topic>.json` so that a
 * bot restart keeps it: the records of what was sent and whose turn has not ended (`promptTracking.ts`), and the sub-agents that
 * run. Written at once (never debounced): a record is saved BEFORE its POST.
 *
 * In `DATA_DIR/opencode2/compactions/<topic>.json` the compaction the bot asked for and whose end it does not know yet
 * (`compaction.ts`), saved before its call too.
 *
 * Beside them `DATA_DIR/opencode2/left-behind.json`: by session, the ids of given-up messages until the server took them back. By
 * session, as any topic may come back to it. `kept-reports.json`: by session, what its sub-agents reported and no turn has read, of a
 * conversation whose account was removed; the topic that comes back to it takes them over. `told-missing-models.json`: by topic,
 * the picked model it was told is gone. And `unknown-former-models/<session>.json`: a conversation that took the place of one on
 * OpenCode 1 whose model nobody knows, until the server has a model for it. That the file is there says it all: a damaged one counts.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically } from '../configDirFile';
import { checkMayWriteAt, dataDirFs } from '../dataDirFs';
import { keyToString, tryKeyFromString, type SessionKey } from '../sessionKey';
import { checkIsRecord } from '../utils/checkIsRecord';
import { getCaughtErrnoCode } from '../utils/errnoCode';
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
  return checkIsRecord(value) && typeof value.sessionId === 'string' && typeof value.id === 'string'
    && typeof value.attempt === 'number' && (value.instruction === undefined || typeof value.instruction === 'string')
    && (value.isStopAsked === undefined || typeof value.isStopAsked === 'boolean');
}

export class OpenCodeV2PromptStore {
  private readonly directory: string;
  private readonly compactionDirectory: string;
  private readonly leftBehindPath: string;
  private readonly keptReportsPath: string;
  private readonly toldMissingModelsPath: string;
  private readonly unknownModelDirectory: string;

  constructor(dataDirectory: string) {
    this.directory = path.join(dataDirectory, 'opencode2', 'prompts');
    this.compactionDirectory = path.join(dataDirectory, 'opencode2', 'compactions');
    this.leftBehindPath = path.join(dataDirectory, 'opencode2', 'left-behind.json');
    this.keptReportsPath = path.join(dataDirectory, 'opencode2', 'kept-reports.json');
    this.toldMissingModelsPath = path.join(dataDirectory, 'opencode2', 'told-missing-models.json');
    this.unknownModelDirectory = path.join(dataDirectory, 'opencode2', 'unknown-former-models');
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

  /** Add to the topic's records those it does not have yet; whether they are on the disk. */
  addRecords(key: SessionKey, added: readonly OpenCodePromptRecord[]): boolean {
    const work = this.load(key);
    const knownIds = new Set(work.records.map((record) => record.messageId));
    this.save(key, { ...work, records: [...work.records, ...added.filter((record) => !knownIds.has(record.messageId))] });
    const savedIds = new Set(this.load(key).records.map((record) => record.messageId));
    return added.every((record) => savedIds.has(record.messageId));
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

  /** The entries of a file that holds a JSON object; none when there is no such file or it cannot be read. */
  private loadEntries(filePath: string): Record<string, unknown> {
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return checkIsRecord(saved) ? saved : {};
    } catch (error) {
      if (!checkIsMissingFile(error)) console.error(`[OpenCode 2] ${path.basename(filePath)} could not be read:`, error instanceof Error ? error.message : error);
      return {};
    }
  }

  /** Never throws. `null` drops the entry, the last one its file. */
  private saveEntry(filePath: string, name: string, value: string | string[] | OpenCodePromptRecord[] | null): void {
    const { [name]: _replaced, ...others } = this.loadEntries(filePath);
    const entries = value === null ? others : { ...others, [name]: value };
    try {
      if (!checkMayWriteAt(filePath)) return;
      if (Object.keys(entries).length === 0) dataDirFs.rmSync(filePath, { force: true });
      else writeJsonFileAtomically(filePath, entries, savedWorkFileMode);
    } catch (error) {
      console.error(`[OpenCode 2] ${path.basename(filePath)} could not be saved:`, error instanceof Error ? error.message : error);
    }
  }

  /** @description The given-up messages the server may still hold for the session. */
  loadLeftBehind(sessionId: string): string[] {
    const ids = this.loadEntries(this.leftBehindPath)[sessionId];
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  }

  private saveLeftBehind(sessionId: string, messageIds: string[]): void {
    this.saveEntry(this.leftBehindPath, sessionId, messageIds.length > 0 ? messageIds : null);
  }

  addLeftBehind(sessionId: string, messageId: string): void {
    const known = this.loadLeftBehind(sessionId);
    if (!known.includes(messageId)) this.saveLeftBehind(sessionId, [...known, messageId]);
  }

  deleteLeftBehind(sessionId: string, messageId: string): void {
    this.saveLeftBehind(sessionId, this.loadLeftBehind(sessionId).filter((id) => id !== messageId));
  }

  private loadKeptReports(sessionId: string): OpenCodePromptRecord[] {
    const reports = this.loadEntries(this.keptReportsPath)[sessionId];
    return Array.isArray(reports) ? reports.filter(checkIsPromptRecord) : [];
  }

  /** Keep the reports until a topic comes back to the conversation; whether they are on the disk. */
  addKeptReports(sessionId: string, reports: readonly OpenCodePromptRecord[]): boolean {
    const known = this.loadKeptReports(sessionId);
    const knownIds = new Set(known.map((record) => record.messageId));
    this.saveEntry(this.keptReportsPath, sessionId, [...known, ...reports.filter((record) => !knownIds.has(record.messageId))]);
    const savedIds = new Set(this.loadKeptReports(sessionId).map((record) => record.messageId));
    return reports.every((record) => savedIds.has(record.messageId));
  }

  /** The topic has come back to the conversation: its kept reports are the topic's. */
  handOverKeptReports(key: SessionKey, sessionId: string): void {
    const reports = this.loadKeptReports(sessionId);
    if (reports.length > 0 && this.addRecords(key, reports)) this.saveEntry(this.keptReportsPath, sessionId, null);
  }

  /** @description The picked model (`provider/model`) the topic was told is gone; the pick stays saved, so only this tells it knows. */
  loadToldMissingModel(key: SessionKey): string | null {
    const label = this.loadEntries(this.toldMissingModelsPath)[keyToString(key)];
    return typeof label === 'string' ? label : null;
  }

  saveToldMissingModel(key: SessionKey, label: string | null): void {
    if (this.loadToldMissingModel(key) !== label) this.saveEntry(this.toldMissingModelsPath, keyToString(key), label);
  }

  private getUnknownModelPath(sessionId: string): string {
    return path.join(this.unknownModelDirectory, `${encodeURIComponent(sessionId)}${savedWorkFileExtension}`);
  }

  /** @description Has the conversation yet to get a model in place of one nobody knows? */
  checkIsModelUnknown(sessionId: string): boolean {
    return fs.existsSync(this.getUnknownModelPath(sessionId));
  }

  /** Throws when it cannot be saved: with it forgotten, a key somebody pays for could answer. */
  addUnknownModel(sessionId: string): void {
    const filePath = this.getUnknownModelPath(sessionId);
    let reason = 'the data folder belongs to another instance';
    try {
      if (checkMayWriteAt(filePath)) {
        writeJsonFileAtomically(filePath, {}, savedWorkFileMode);
        return;
      }
    } catch (error) {
      reason = getCaughtErrnoCode(error) ?? 'unknown error';
    }
    throw new Error(`the new conversation could not be saved (${reason})`);
  }

  /** Never throws: one that stays is asked about only while the conversation has no model. */
  deleteUnknownModel(sessionId: string): void {
    const filePath = this.getUnknownModelPath(sessionId);
    try {
      if (fs.existsSync(filePath) && checkMayWriteAt(filePath)) dataDirFs.rmSync(filePath, { force: true });
    } catch (error) {
      console.error(`[OpenCode 2] ${path.basename(filePath)} could not be deleted:`, error instanceof Error ? error.message : error);
    }
  }
}
