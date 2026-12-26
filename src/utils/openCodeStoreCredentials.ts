/**
 * @description Who is signed in under a data home, whichever OpenCode keeps it: `auth.json` on OpenCode 1, the `credential`
 * table of the store's database on OpenCode 2, read only and never written. The database is read with the server up,
 * stopped or killed; `opencode auth export` would start a server and print every secret. Tokens and keys stay in the
 * returned credentials and are never logged.
 */

import { getOpenCodeV2ActivationOf } from '../openCodeV2/selectOpenCodeVersion';
import { readOpenCodeV2Database } from '../openCodeV2/storeDatabase';
import { findOpenCodeV2DataDirectory, getOpenCodeV2DatabasePath } from '../openCodeV2/storePaths';
import { checkIsRecord } from './checkIsRecord';
import { getOpenCodeAuthFilePath } from './openCodeAuthLogin';
import { readOpenCodeCredentialsFile, type OpenCodeAuthKind, type OpenCodeProviderCredential } from './openCodeUsage';

/** The logins of one data home, by provider. */
export interface OpenCodeLoginsRead {
  credentials: Record<string, OpenCodeProviderCredential> | null;
  /** This is all there is: what it does not list is not signed in. */
  isComplete: boolean;
  /** An OpenCode 2 store that could not be asked: none of its logins may be taken as missing. */
  isUnknown: boolean;
}

/** Stores whose database already failed to be read: every screen asks, one line in the log is enough. */
const unreadableDatabases = new Set<string>();

function readStoreAuthKind(type: unknown): OpenCodeAuthKind {
  if (type === 'oauth') return 'subscription';
  return type === 'key' ? 'apiKey' : 'unknown';
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** @description The value of one `credential` row of an OpenCode 2 store; a row the bot cannot read is still a sign-in. */
export function parseOpenCodeStoreCredential(json: string): OpenCodeProviderCredential {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // The parser's message quotes the text, which holds the secret.
    value = null;
  }
  const record = checkIsRecord(value) ? value : {};
  const metadata = checkIsRecord(record.metadata) ? record.metadata : {};
  return {
    kind: readStoreAuthKind(record.type),
    accessToken: record.type === 'oauth' ? readNonEmptyString(record.access) : null,
    expiresAtMs: typeof record.expires === 'number' ? record.expires : null,
    accountId: readNonEmptyString(metadata.accountID),
    storedEmail: readNonEmptyString(metadata.email),
  };
}

function readOpenCodeStoreDatabase(databasePath: string): OpenCodeLoginsRead {
  const read = readOpenCodeV2Database(databasePath, (database) => {
    const rows = database.prepare('SELECT integration_id, value FROM credential WHERE active = 1').all();
    return Object.fromEntries(rows.flatMap((row) => typeof row.integration_id === 'string' && typeof row.value === 'string'
      ? [[row.integration_id, parseOpenCodeStoreCredential(row.value)] as const]
      : []));
  });
  if (read.kind === 'failed') {
    if (!unreadableDatabases.has(databasePath)) {
      unreadableDatabases.add(databasePath);
      console.warn(`[accounts] the logins in ${databasePath} cannot be read:`, read.error instanceof Error ? read.error.message : read.error);
    }
    return { credentials: null, isComplete: false, isUnknown: true };
  }
  unreadableDatabases.delete(databasePath);
  // An account that was only created: nobody is signed in.
  return { credentials: read.kind === 'missing' ? {} : read.value, isComplete: true, isUnknown: false };
}

/**
 * @description The logins under `dataHome`. The store of an external OpenCode 2 server is on a machine the bot does not
 * read, so nothing is known of it.
 */
export function readOpenCodeLogins(dataHome: string): OpenCodeLoginsRead {
  const dataDirectory = findOpenCodeV2DataDirectory(dataHome);
  const activation = dataDirectory === null ? null : getOpenCodeV2ActivationOf(dataDirectory);
  if (activation === null) return { ...readOpenCodeCredentialsFile(getOpenCodeAuthFilePath({ XDG_DATA_HOME: dataHome })), isUnknown: false };
  if (activation.externalUrl !== undefined) return { credentials: null, isComplete: false, isUnknown: true };
  return readOpenCodeStoreDatabase(getOpenCodeV2DatabasePath(dataHome));
}
