import * as path from 'path';
import { claimDataDirForInstanceJob, readInstanceLockHolder } from '../../instanceLock';
import { clearHeldDataDirCache } from '../../dataDirFs';
import { checkIsInsideTempFolder } from '../testOwnedDirectory';
import { readIsolatedInstanceOwner, type IsolatedInstanceLayout } from './isolatedCharness';

/** @description Why `layout` is not an instance this test process made, or null when it is: its folders, its owner file naming this pid. */
function getForeignLayoutReason(layout: IsolatedInstanceLayout): string | null {
  if (!checkIsInsideTempFolder(layout.testRoot)) return 'its folder is not inside the temp folder';
  const dataDirPath = path.relative(layout.testRoot, layout.dataDir);
  if (dataDirPath === '' || dataDirPath.startsWith('..') || path.isAbsolute(dataDirPath)) return 'its data dir is not inside its folder';
  if (readIsolatedInstanceOwner(layout.testRoot)?.pid !== process.pid) return 'its owner file does not name this test process';
  return null;
}

/**
 * @description Run `write` — the product's own writer seeding the flow's RUNNING bot (an account signed in by hand, its API key) —
 * as a job that bot started: the bot's lock refuses every other process its data dir, the flow's test process included. Only for
 * an instance this test process made itself (`createIsolatedInstanceLayout`: its folder in the temp folder, its owner file naming
 * this pid) — any other folder, a running bot's above all, throws before anything is read or written.
 * The flow claims the data dir with the live lock it finds there (`claimDataDirForInstanceJob`, the speech-engine install's way)
 * for this one write and drops the claim after it. With no live lock there (the bot not started yet, or stopped; a corrupt lock
 * counts as none, as it does for the write guard) nothing holds the folder and there is no bot token to claim it with: `write`
 * runs as is.
 */
export function writeIntoRunningInstance<T>(layout: IsolatedInstanceLayout, write: () => T): T {
  const foreignLayoutReason = getForeignLayoutReason(layout);
  if (foreignLayoutReason !== null) throw new Error(`refusing to seed ${layout.dataDir}: ${foreignLayoutReason}`);
  const holder = readInstanceLockHolder(layout.dataDir);
  if (holder === null) return write();
  if (!claimDataDirForInstanceJob({ directory: layout.dataDir, lock: { pid: holder.pid, startedAt: holder.startedAt, tokenHash: holder.tokenHash } })) {
    throw new Error(`the flow's bot does not hold ${layout.dataDir} any more: nothing seeded`);
  }
  clearHeldDataDirCache();
  try {
    return write();
  } finally {
    claimDataDirForInstanceJob(null);
    clearHeldDataDirCache();
  }
}
