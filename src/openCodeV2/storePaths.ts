/**
 * @description Where the bot's OpenCode 2 stores lie: `DATA_DIR/opencode2/stores/<name>`, one per account and `default` for
 * the login no account names. Each holds its own logins, conversations and config, and its own server runs on it.
 *
 * Paths only, and no imports of the bot: the account list and the server both ask.
 */

import * as path from 'node:path';

/** The store of the login that is no account. */
export const defaultOpenCodeV2StoreName = 'default';

/** The folder of a store that OpenCode takes as `XDG_DATA_HOME`. */
const dataFolderName = 'data';

/** The folders and files of one OpenCode 2 store. */
export interface OpenCodeV2Store {
  root: string;
  data: string;
  state: string;
  config: string;
  cache: string;
  tmp: string;
  databasePath: string;
  passwordFile: string;
  recordFile: string;
}

/** @description The folder that holds every store of `dataDirectory`. */
export function getOpenCodeV2StoresRoot(dataDirectory: string): string {
  return path.join(path.resolve(dataDirectory), 'opencode2', 'stores');
}

/** @description The `XDG_DATA_HOME` of a store. */
export function getOpenCodeV2StoreDataHome(dataDirectory: string, storeName = defaultOpenCodeV2StoreName): string {
  return path.join(getOpenCodeV2StoresRoot(dataDirectory), storeName, dataFolderName);
}

/** @description The data folder `dataHome` is a store of: `null` when it is not the data home of an OpenCode 2 store. */
export function findOpenCodeV2DataDirectory(dataHome: string): string | null {
  const resolved = path.resolve(dataHome);
  const dataDirectory = path.resolve(resolved, '..', '..', '..', '..');
  return getOpenCodeV2StoreDataHome(dataDirectory, path.basename(path.dirname(resolved))) === resolved ? dataDirectory : null;
}

/** @description The database a data home holds: OpenCode's, under its own folder. */
export function getOpenCodeV2DatabasePath(dataHome: string): string {
  return path.join(dataHome, 'opencode', 'opencode.db');
}

/** @description What the server of the store in `storeRoot` left of itself: its process and port. */
export function getOpenCodeV2StoreRecordFile(storeRoot: string): string {
  return path.join(storeRoot, 'server.json');
}

/** @description The default store of `dataDirectory` (an account's own store is another name). */
export function getOpenCodeV2Store(dataDirectory: string, storeName = defaultOpenCodeV2StoreName): OpenCodeV2Store {
  const root = path.join(getOpenCodeV2StoresRoot(dataDirectory), storeName);
  const data = getOpenCodeV2StoreDataHome(dataDirectory, storeName);
  return {
    root,
    data,
    state: path.join(root, 'state'),
    config: path.join(root, 'config'),
    cache: path.join(root, 'cache'),
    tmp: path.join(root, 'tmp'),
    databasePath: getOpenCodeV2DatabasePath(data),
    passwordFile: path.join(root, 'server-password'),
    recordFile: getOpenCodeV2StoreRecordFile(root),
  };
}
