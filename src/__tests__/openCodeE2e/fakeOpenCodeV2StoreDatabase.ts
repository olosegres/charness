/**
 * @description The database the stand-in OpenCode 2 server keeps for each store (`fakeOpenCodeV2Server.ts`), as far as the bot
 * reads it: who is signed in (`credential`) and which conversations lie there (`session_v2`). Written as the real one is, with a
 * write-ahead log and in one transaction, so a read of the bot never waits. A store without a data home, an operator's own server,
 * has none.
 *
 * Imported by the fake only; matches neither runner glob.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getOpenCodeV2DatabasePath } from '../../openCodeV2/storePaths';

const tables = `
  CREATE TABLE IF NOT EXISTS credential (integration_id TEXT, label TEXT, active INTEGER, value TEXT);
  CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER, time_archived INTEGER);
`;

export function writeFakeStoreDatabase(store: string, write: (database: DatabaseSync) => void): void {
  if (store === '') return;
  const databasePath = getOpenCodeV2DatabasePath(store);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const sqlite: typeof import('node:sqlite') = require('node:sqlite');
  const database = new sqlite.DatabaseSync(databasePath);
  try {
    database.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;');
    database.exec(tables);
    write(database);
    database.exec('COMMIT');
  } finally {
    database.close();
  }
}
