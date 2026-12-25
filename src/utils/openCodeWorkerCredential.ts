import fs from 'node:fs';
import path from 'node:path';
import { checkIsRecord } from './checkIsRecord';
import { parseOpenCodeStoreCredential } from './openCodeStoreCredentials';
import { chatGptProviderId, checkIsValidChatGptToken, type OpenCodeProviderCredential } from './openCodeUsage';

/**
 * OpenCode 2 stores the active OAuth value in the worker's own SQLite store. Read only that
 * row: launching the CLI for `auth export` could migrate the store and returns every secret.
 * Removed accounts keep their homes, so the launcher's registry is authoritative.
 */
export function readOpenCodeWorkerCredential(root: string, id: string): OpenCodeProviderCredential | undefined {
  if (!/^[a-z0-9-]+$/.test(id) || id === 'disabled') return undefined;
  try {
    if (fs.existsSync(path.join(root, 'disabled'))) return undefined;
    const accounts = JSON.parse(fs.readFileSync(path.join(root, 'accounts.json'), 'utf8'));
    if (!Array.isArray(accounts) || !accounts.some(account => checkIsRecord(account) && account.id === id)) return undefined;
    const file = path.join(fs.realpathSync(root), id, 'data', 'opencode', 'opencode.db');
    if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) return undefined;
    // Lazy: Node 22.12 needs a flag for SQLite. An unavailable reader falls back to V1.
    const sqlite: typeof import('node:sqlite') = require('node:sqlite');
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM credential WHERE integration_id = ? AND active = 1 LIMIT 1').get(chatGptProviderId);
      if (typeof row?.value !== 'string') return undefined;
      const { kind, accessToken, expiresAtMs, accountId } = parseOpenCodeStoreCredential(row.value);
      if (kind !== 'subscription' || !checkIsValidChatGptToken(accessToken) || expiresAtMs === null || expiresAtMs <= Date.now()) return undefined;
      return { kind, accessToken, expiresAtMs, accountId };
    } finally {
      db.close();
    }
  } catch {
    // A missing, locked or incompatible home is optional. Parse errors may contain secrets.
    return undefined;
  }
}
