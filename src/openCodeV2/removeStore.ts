/**
 * @description The store of a removed OpenCode 2 account goes, its logins and its server with it. It is moved aside in one step first
 * (`DATA_DIR/opencode2/removed/`), so the account is either there or gone, and its name is free again. What cannot be deleted then, or
 * whose server did not stop, goes at the next start of the bot. Links in it are removed, never what they point to.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dataDirFs } from '../dataDirFs';
import { stopRecordedOpenCodeV2Server } from './openCodeV2Server';
import { getOpenCodeV2Store, getOpenCodeV2StoreRecordFile } from './storePaths';

const removedFolderMode = 0o700;
const removedSuffixByteCount = 6;

function getRemovedStoresRoot(dataDirectory: string): string {
  return path.join(path.resolve(dataDirectory), 'opencode2', 'removed');
}

/** @description Take the store away from the accounts; resolves the folder it is in now. One that was never made is `null`. */
export function moveOpenCodeV2StoreAside(dataDirectory: string, storeName: string): string | null {
  const { root } = getOpenCodeV2Store(dataDirectory, storeName);
  if (!fs.existsSync(root)) return null;
  const removedRoot = getRemovedStoresRoot(dataDirectory);
  dataDirFs.mkdirSync(removedRoot, { recursive: true, mode: removedFolderMode });
  const aside = path.join(removedRoot, `${storeName}-${randomBytes(removedSuffixByteCount).toString('hex')}`);
  dataDirFs.renameSync(root, aside);
  return aside;
}

/** @description Delete a store that is aside, once no server runs on it. */
export async function deleteOpenCodeV2StoreAside(aside: string): Promise<void> {
  await stopRecordedOpenCodeV2Server(getOpenCodeV2StoreRecordFile(aside));
  dataDirFs.rmSync(aside, { recursive: true, force: true });
}

/** @description At a start of the bot: delete the stores a removal has left. Never throws. */
export async function deleteOpenCodeV2StoresLeftAside(dataDirectory: string): Promise<void> {
  const removedRoot = getRemovedStoresRoot(dataDirectory);
  const names = fs.existsSync(removedRoot) ? fs.readdirSync(removedRoot) : [];
  for (const name of names) {
    await deleteOpenCodeV2StoreAside(path.join(removedRoot, name)).catch((error: unknown) => {
      console.warn(`[OpenCode 2] the store ${name} of a removed account could not be deleted:`, error instanceof Error ? error.message : error);
    });
  }
}
