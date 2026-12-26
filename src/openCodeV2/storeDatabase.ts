/**
 * @description The database of an OpenCode 2 store, read by the bot beside its server and never written: with the server up,
 * stopped or killed (measured on 2.5.1, 1–2 ms). It answers what no single server can say: who is signed in where, and which
 * store a conversation lies in.
 */

import * as fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { checkIsRecord } from '../utils/checkIsRecord';
import { getCaughtErrnoCode } from '../utils/errnoCode';

/** `node:sqlite` blocks the whole bot while it waits for a lock. */
const busyTimeoutMs = 200;

export type OpenCodeV2DatabaseRead<TValue> =
  | { kind: 'read'; value: TValue }
  /** An account that was only created: its server never started, its store holds nothing. */
  | { kind: 'missing' }
  /** `isUnknownFormat`: no later try reads it either, only its server does; anything else may pass, as a lock does. */
  | { kind: 'failed'; error: unknown; isUnknownFormat: boolean };

/** SQLite's `SQLITE_ERROR`: the query names a table or a column the database does not have. A lock has codes of its own. */
const unknownNameCode = 1;

/** Another version of OpenCode may name its tables otherwise, and an older Node has no SQLite. */
function checkIsUnknownFormat(error: unknown): boolean {
  return getCaughtErrnoCode(error) === 'ERR_UNKNOWN_BUILTIN_MODULE' || (checkIsRecord(error) && error.errcode === unknownNameCode);
}

/** @description What `read` finds in the database. Never throws. */
export function readOpenCodeV2Database<TValue>(databasePath: string, read: (database: DatabaseSync) => TValue): OpenCodeV2DatabaseRead<TValue> {
  try {
    fs.statSync(databasePath);
  } catch (error) {
    return getCaughtErrnoCode(error) === 'ENOENT' ? { kind: 'missing' } : { kind: 'failed', error, isUnknownFormat: false };
  }
  try {
    // Lazy: an instance on OpenCode 1 never needs SQLite, and Node below 22.13 has it behind a flag.
    const sqlite: typeof import('node:sqlite') = require('node:sqlite');
    const database = new sqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      return { kind: 'read', value: read(database) };
    } finally {
      database.close();
    }
  } catch (error) {
    return { kind: 'failed', error, isUnknownFormat: checkIsUnknownFormat(error) };
  }
}

/** A store's copy of a conversation: `archivedAt` is `null` for the one that goes on. */
export interface OpenCodeV2ConversationCopy {
  archivedAt: number | null;
}

function getNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

/** @description The store's copy of the conversation; the value `null`: it has none. */
export function readOpenCodeV2ConversationCopy(databasePath: string, sessionId: string): OpenCodeV2DatabaseRead<OpenCodeV2ConversationCopy | null> {
  return readOpenCodeV2Database(databasePath, (database) => {
    const row = database.prepare('SELECT time_archived FROM session_v2 WHERE id = ?').get(sessionId);
    return row === undefined ? null : { archivedAt: getNumber(row.time_archived) };
  });
}

/** A store's copy of a conversation, with what a list shows of it. */
export interface OpenCodeV2ConversationEntry extends OpenCodeV2ConversationCopy {
  id: string;
  title: string | null;
  createdAt: number;
  usedAt: number;
}

/**
 * @description When a conversation was last used: the end of its last turn. Its update time says less, a move to another account
 * renews it; it counts while a turn runs and when none ever ended.
 */
export function getOpenCodeV2UsedAt(time: { updated: number; idle: number | null; busy: number | null }): number {
  return time.idle !== null && (time.busy === null || time.busy <= time.idle) ? time.idle : time.updated;
}

/** @description The store's conversations, of one folder or of all, archived ones too; a sub-agent's session is part of its parent's. */
export function readOpenCodeV2Conversations(databasePath: string, directory?: string): OpenCodeV2DatabaseRead<OpenCodeV2ConversationEntry[]> {
  return readOpenCodeV2Database(databasePath, (database) => {
    const columns = 'id, title, time_created, time_updated, time_idle, time_busy, time_archived';
    const query = `SELECT ${columns} FROM session_v2 WHERE parent_id IS NULL`;
    const rows = directory === undefined ? database.prepare(query).all() : database.prepare(`${query} AND directory = ?`).all(directory);
    return rows.map((row) => ({
      id: String(row.id),
      title: typeof row.title === 'string' ? row.title : null,
      createdAt: getNumber(row.time_created) ?? 0,
      usedAt: getOpenCodeV2UsedAt({ updated: getNumber(row.time_updated) ?? 0, idle: getNumber(row.time_idle), busy: getNumber(row.time_busy) }),
      archivedAt: getNumber(row.time_archived),
    }));
  });
}
