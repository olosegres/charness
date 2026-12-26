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

/** @description The store's copy of the conversation; the value `null`: it has none. */
export function readOpenCodeV2ConversationCopy(databasePath: string, sessionId: string): OpenCodeV2DatabaseRead<OpenCodeV2ConversationCopy | null> {
  return readOpenCodeV2Database(databasePath, (database) => {
    const row = database.prepare('SELECT time_archived FROM session_v2 WHERE id = ?').get(sessionId);
    if (row === undefined) return null;
    return { archivedAt: typeof row.time_archived === 'number' ? row.time_archived : null };
  });
}
