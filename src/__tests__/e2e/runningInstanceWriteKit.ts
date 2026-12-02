import * as fs from 'fs';
import * as path from 'path';
import { claimDataDirForInstanceJob, instanceLockFileName, type OwnInstanceLock } from '../../instanceLock';
import { clearHeldDataDirCache } from '../../dataDirFs';

/**
 * @description Run `write` — the product's own writer seeding the flow's RUNNING bot (an account signed in by hand, its API key) —
 * as a job that bot started: the bot's lock refuses every other process its data dir, the flow's test process included. The flow
 * claims `dataDir` with the lock it finds there (`claimDataDirForInstanceJob`, the speech-engine install's way) for this one write
 * and drops the claim after it. With no lock there (the bot not started yet, or stopped) nothing holds the folder: `write` runs as is.
 */
export function writeIntoRunningInstance<T>(dataDir: string, write: () => T): T {
  const lockPath = path.join(dataDir, instanceLockFileName);
  if (!fs.existsSync(lockPath)) return write();
  const lock: OwnInstanceLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (!claimDataDirForInstanceJob({ directory: dataDir, lock: { pid: lock.pid, startedAt: lock.startedAt, tokenHash: lock.tokenHash } })) {
    throw new Error(`the flow's bot does not hold ${dataDir} any more: nothing seeded`);
  }
  clearHeldDataDirCache();
  try {
    return write();
  } finally {
    claimDataDirForInstanceJob(null);
    clearHeldDataDirCache();
  }
}
