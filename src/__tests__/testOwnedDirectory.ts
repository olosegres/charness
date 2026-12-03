/**
 * @description Whether a test may write and delete files in a directory it got from the environment (`DATA_DIR`, the OpenCode
 * credential's folder): only a folder inside the temp folder that no instance has locked (`instance.lock`). Run without the
 * global setup from an agent's shell, such a path names the RUNNING bot's data dir, whose credential, lock and state a test's
 * set-up and clean-up would otherwise overwrite or delete.
 *
 * Matches neither runner glob; imported by the tests that write into such a directory.
 */

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { instanceLockFileName } from '../instanceLock';

const globalSetupHint = 'run the file with --import ./src/__tests__/globalTestSetup.ts';

/**
 * @description `target` with every symlink resolved: the real path of its nearest existing folder, the rest as written. A folder
 * not made yet still compares with real paths.
 */
function resolveRealPath(target: string): string {
  const absolutePath = path.resolve(target);
  const parent = path.dirname(absolutePath);
  try {
    return fs.realpathSync(absolutePath);
  } catch {
    return parent === absolutePath ? absolutePath : path.join(resolveRealPath(parent), path.basename(absolutePath));
  }
}

/**
 * @description Is `directory` inside the temp folder — where a test's own folders are made (the global setup points it at a test one)?
 * Real paths on both sides: the temp folder may go through a symlink (macOS: `/var` → `/private/var`), and a folder may be named by
 * its real path (`fs.realpathSync(mkdtemp(…))`) or by the temp folder's own (`mkdtemp(…)`).
 */
export function checkIsInsideTempFolder(directory: string): boolean {
  return !path.relative(resolveRealPath(os.tmpdir()), resolveRealPath(directory)).startsWith('..');
}

/** @description Why the test may not write in `directory`, or null when it may. */
function getRefusalReason(directory: string): string | null {
  if (!checkIsInsideTempFolder(directory)) return 'it is not inside the temp folder';
  if (fs.existsSync(path.join(directory, instanceLockFileName))) return 'an instance has locked it (instance.lock)';
  return null;
}

/** @description May a test write and delete files in `directory`? For a clean-up, which must stay silent where the set-up refused. */
export function checkIsTestOwnedDirectory(directory: string): boolean {
  return getRefusalReason(directory) === null;
}

/** @description Fail the test, before it touches anything, unless it may write and delete files in `directory`. */
export function assertIsTestOwnedDirectory(directory: string): void {
  const refusalReason = getRefusalReason(directory);
  assert.equal(refusalReason, null, `refusing to write in ${directory}: ${refusalReason} — ${globalSetupHint}`);
}

/**
 * @description The data dir the environment gives this test (`DATA_DIR`; a relative one resolved against the working folder, as the bot
 * resolves it), refused — before the test touches anything — unless the test owns it. The ONE place a test reads that variable or
 * calls `resolveDataDir()`: run without the global setup from an agent's shell, it names the RUNNING bot's data dir
 * (`liveDataDirAccess.test.ts` fails on a read anywhere else).
 */
export function getTestDataDir(): string {
  const dataDir = process.env.DATA_DIR;
  assert.ok(dataDir, `DATA_DIR is not set — ${globalSetupHint}`);
  const resolvedDataDir = path.resolve(dataDir);
  assertIsTestOwnedDirectory(resolvedDataDir);
  return resolvedDataDir;
}

/**
 * @description Lock `directory` the way a running instance with pid `holderPid` on this host writes its lock: a test's stand-in for
 * the live bot (another live pid) or for this process being the instance (`process.pid`). `configDirectory` is the config folder
 * the lock names (left out: a lock written before it was recorded).
 */
export function writeLiveInstanceLock(directory: string, holderPid: number, tokenHash = 'dddddddddddd', configDirectory?: string): void {
  const pidNamespace = fs.existsSync('/proc/self/ns/pid') ? fs.readlinkSync('/proc/self/ns/pid') : undefined;
  fs.writeFileSync(
    path.join(directory, instanceLockFileName),
    JSON.stringify({
      pid: holderPid, cwd: directory, startedAt: new Date().toISOString(), tokenHash, hostname: os.hostname(), pidNamespace, configDirectory,
    }),
  );
}
