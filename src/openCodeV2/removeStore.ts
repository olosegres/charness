/**
 * @description The store of a removed OpenCode 2 account goes, its logins and its server with it. It is moved aside in one step first
 * (`DATA_DIR/opencode2/removed/`), so the account is either there or gone, and its name is free again. What cannot be deleted then, or
 * whose server did not stop, goes at the next start of the bot. Links in it are removed, never what they point to.
 *
 * One thing outlives it: the full outputs too long for the history, which names their files by path. They go to the default login's
 * store, where OpenCode clears them away as its own after 7 days, and a link at the old path leads there. The id of the account is not
 * given again while the link is there (`deriveOpenCodeProfileId`), or a new account of it would write through it.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dataDirFs } from '../dataDirFs';
import { getOpenCodeProfile } from '../utils/openCodeProfiles';
import { stopRecordedOpenCodeV2Server } from './openCodeV2Server';
import { getOpenCodeV2Store, getOpenCodeV2StoreRecordFile } from './storePaths';

const removedFolderMode = 0o700;
const removedSuffixByteCount = 6;
/** The folders of OpenCode's own data with full outputs: of tools, and by project of shell commands. */
const outputFolderNames = ['tool-output', 'shell'];
const outputFolderMode = 0o700;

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

const getOutputFolder = (storeRoot: string, name: string): string => path.join(storeRoot, 'data', 'opencode', name);

/** The files keep their names, which hold an id, and their age. */
async function moveFiles(from: string, to: string): Promise<void> {
  await dataDirFs.promises.mkdir(to, { recursive: true, mode: outputFolderMode });
  const entries = await fs.promises.readdir(from, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) await moveFiles(path.join(from, entry.name), path.join(to, entry.name));
    else if (entry.isFile()) await dataDirFs.promises.rename(path.join(from, entry.name), path.join(to, entry.name));
  }
}

/** The link first: whatever breaks this off, the next try finds the rest of the files aside. */
async function keepOutputs(dataDirectory: string, aside: string): Promise<void> {
  const accountId = path.basename(aside).slice(0, -(2 * removedSuffixByteCount + 1));
  const { root } = getOpenCodeV2Store(dataDirectory, accountId);
  const defaultRoot = getOpenCodeV2Store(dataDirectory).root;
  // An account made again under the id meanwhile holds them itself.
  const isAccountAgain = getOpenCodeProfile(dataDirectory, accountId) !== undefined;
  for (const name of outputFolderNames) {
    const from = getOutputFolder(aside, name);
    if (!fs.existsSync(from)) continue;
    const oldPath = getOutputFolder(root, name);
    const target = getOutputFolder(isAccountAgain ? root : defaultRoot, name);
    if (!isAccountAgain && !fs.existsSync(oldPath)) {
      await dataDirFs.promises.mkdir(target, { recursive: true, mode: outputFolderMode });
      await dataDirFs.promises.mkdir(path.dirname(oldPath), { recursive: true, mode: outputFolderMode });
      await dataDirFs.promises.symlink(path.relative(path.dirname(oldPath), target), oldPath);
    }
    await moveFiles(from, target);
  }
}

/** @description Delete a store that is aside, once no server runs on it. */
export async function deleteOpenCodeV2StoreAside(dataDirectory: string, aside: string): Promise<void> {
  await stopRecordedOpenCodeV2Server(getOpenCodeV2StoreRecordFile(aside));
  await keepOutputs(dataDirectory, aside);
  await dataDirFs.promises.rm(aside, { recursive: true, force: true });
}

/** @description At a start of the bot: delete the stores a removal has left; one that cannot be deleted stays for the next start. Throws when their folder cannot be read. */
export async function deleteOpenCodeV2StoresLeftAside(dataDirectory: string): Promise<void> {
  const removedRoot = getRemovedStoresRoot(dataDirectory);
  const names = fs.existsSync(removedRoot) ? fs.readdirSync(removedRoot) : [];
  for (const name of names) {
    await deleteOpenCodeV2StoreAside(dataDirectory, path.join(removedRoot, name)).catch((error: unknown) => {
      console.warn(`[OpenCode 2] the store ${name} of a removed account could not be deleted:`, error instanceof Error ? error.message : error);
    });
  }
}
