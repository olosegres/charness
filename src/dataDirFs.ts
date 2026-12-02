/**
 * @description The ONE way the bot's code changes files: `dataDirFs` wraps every write of `node:fs` (create, append, replace,
 * rename, link, delete, mode change) and refuses one inside a data dir another running instance holds — a folder with an
 * `instance.lock` whose holder is not this process ({@link getOtherInstanceLockHolder}: not the lock this process took, nor,
 * for a hot supervisor, its worker's). A test or a script started from an agent's shell carries the running bot's `DATA_DIR`;
 * without this its writes — a request record, a run ledger line, a session folder it deletes, a todo list — would land in the
 * bot's files. A refused write throws {@link DataDirHeldError}, the way a permission error would, so a caller's own error
 * handling applies (a best-effort writer swallows it, the rest fail).
 *
 * The data dir is found from the path itself: the nearest folder, from the target up, that holds an `instance.lock` or a hot
 * supervisor's `instance.hold` (the folder stays held while a reload replaces its worker). A path in no such folder (a project
 * folder, the temp folder, a fresh install before its lock) is anyone's. A refusal sticks: once a data dir refused this process,
 * it stays refused there — through a moment its holder has no lock (a restart in place) — until this process holds it itself.
 *
 * A child process (a shell redirect, `mkfifo`, `tar -C`, `rsync`, an installer) writes past this guard. So a child that writes into
 * a data dir runs only after a guarded write of its target folder here (its `mkdir`, a file in it): a held data dir refuses that
 * write, and the child never starts.
 *
 * `liveDataDirAccess.test.ts` fails when a source file outside its exemption list writes with `node:fs` directly.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkHoldsDataDir,
  getOtherInstanceLockHolder,
  instanceHoldFileName,
  instanceLockFileName,
  resolveOwnDataDirectory,
  type InstanceLockHolder,
} from './instanceLock';

/** How long the holder of a folder's data dir is trusted once read: a log line or a trace record must not re-read the lock. */
export const heldDataDirCacheMs = 1000;
/** When the per-folder cache holds this many entries, the expired ones are dropped. */
const heldDataDirCachePruneSize = 1000;

/** The data dir a write would land in and the other instance that holds it. */
export interface HeldDataDir {
  dataDirectory: string;
  holder: InstanceLockHolder;
}

/** @description A write refused because its target is in a data dir another running instance holds. */
export class DataDirHeldError extends Error {
  readonly code = 'EDATADIRHELD';

  constructor(readonly targetPath: string, readonly heldDataDir: HeldDataDir) {
    const { dataDirectory, holder } = heldDataDir;
    super(
      `refusing to write ${targetPath}: ${dataDirectory} belongs to the running instance ` +
        `${holder.isOnThisHost ? `pid ${holder.pid}` : 'on another host'} (its ${holder.recordFileName}), not to this process (pid ${process.pid})`,
    );
    this.name = 'DataDirHeldError';
  }
}

const heldDataDirCache = new Map<string, { heldDataDir: HeldDataDir | null; readAtMs: number }>();
/**
 * Every data dir that refused this process, with the holder that refused it. Kept for the process's life: a reader that saw the
 * folder held (a store that loaded `state.json` from it) must not write there a moment later only because its holder is between
 * two locks — a hot worker's reload, a restart in place.
 */
const refusedDataDirs = new Map<string, InstanceLockHolder>();

/** @description Does `directory` carry an instance's lock or a hot supervisor's hold record? */
function checkIsMarkedDataDirectory(directory: string): boolean {
  return fs.existsSync(path.join(directory, instanceLockFileName)) || fs.existsSync(path.join(directory, instanceHoldFileName));
}

/** @description The nearest folder, from `directory` up, that holds an instance lock or hold record, or null. */
function findLockedDataDirectory(directory: string): string | null {
  let current = directory;
  while (!checkIsMarkedDataDirectory(current)) {
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return current;
}

/** @description The held data dir a write into `directory` would land in, read at most {@link heldDataDirCacheMs} ago. */
function getHeldDataDirOfDirectory(directory: string): HeldDataDir | null {
  const nowMs = Date.now();
  const cached = heldDataDirCache.get(directory);
  if (cached && nowMs - cached.readAtMs < heldDataDirCacheMs) return cached.heldDataDir;
  const dataDirectory = findLockedDataDirectory(directory);
  const holder = dataDirectory === null ? null : getOtherInstanceLockHolder(dataDirectory);
  const heldDataDir = dataDirectory !== null && holder !== null ? { dataDirectory, holder } : null;
  if (heldDataDirCache.size >= heldDataDirCachePruneSize) {
    for (const [cachedDirectory, entry] of heldDataDirCache) {
      if (nowMs - entry.readAtMs >= heldDataDirCacheMs) heldDataDirCache.delete(cachedDirectory);
    }
  }
  heldDataDirCache.set(directory, { heldDataDir, readAtMs: nowMs });
  return heldDataDir;
}

/** @description A path argument of `node:fs` as an absolute path string. */
function getAbsolutePath(target: fs.PathLike): string {
  if (typeof target === 'string') return path.resolve(target);
  if (target instanceof URL) return fileURLToPath(target);
  return path.resolve(target.toString());
}

/** @description Is the absolute path `candidate` the folder `directory` itself or inside it? */
function checkIsPathWithin(directory: string, candidate: string): boolean {
  const relativePath = path.relative(directory, candidate);
  return relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`) && !path.isAbsolute(relativePath);
}

/**
 * @description The data dir another running instance holds that a write to `target` would land in, or null when this process
 * may write there. A target that is itself a locked data dir (its creation, its recursive delete) counts as inside it.
 */
export function getHeldDataDirOfPath(target: fs.PathLike): HeldDataDir | null {
  const absolutePath = getAbsolutePath(target);
  const heldDataDir = getCurrentlyHeldDataDirOfPath(absolutePath);
  if (heldDataDir) {
    refusedDataDirs.set(heldDataDir.dataDirectory, heldDataDir.holder);
    return heldDataDir;
  }
  return getRefusedDataDirOfPath(absolutePath);
}

/** @description The held data dir `absolutePath` is in as its lock or hold record says now. */
function getCurrentlyHeldDataDirOfPath(absolutePath: string): HeldDataDir | null {
  if (checkIsMarkedDataDirectory(absolutePath)) {
    const holder = getOtherInstanceLockHolder(absolutePath);
    return holder ? { dataDirectory: absolutePath, holder } : null;
  }
  return getHeldDataDirOfDirectory(path.dirname(absolutePath));
}

/**
 * @description A data dir that refused this process earlier and holds `absolutePath`, unless this process holds that data dir
 * itself now (it took its lock) — then the refusal is forgotten.
 */
function getRefusedDataDirOfPath(absolutePath: string): HeldDataDir | null {
  for (const [dataDirectory, holder] of refusedDataDirs) {
    if (!checkIsPathWithin(dataDirectory, absolutePath)) continue;
    if (checkHoldsDataDir(dataDirectory)) {
      refusedDataDirs.delete(dataDirectory);
      continue;
    }
    return { dataDirectory, holder };
  }
  return null;
}

/** @description May this process write to `target`? For a writer that skips quietly instead of failing (a log line). */
export function checkMayWriteAt(target: fs.PathLike): boolean {
  return getHeldDataDirOfPath(target) === null;
}

/** @description Throw {@link DataDirHeldError} unless this process may write to `target`. A file descriptor is not checked. */
export function assertMayWriteAt(target: fs.PathLike | number): void {
  if (typeof target === 'number') return;
  const heldDataDir = getHeldDataDirOfPath(target);
  if (heldDataDir) throw new DataDirHeldError(getAbsolutePath(target), heldDataDir);
}

/**
 * @description {@link assertMayWriteAt} for a write that takes a whole folder away (a recursive delete, the old path of a rename):
 * also refused when the folder CONTAINS this process's data dir and another running instance holds it — the write would take
 * that data dir away with it, and its lock is below the folder, where the walk up from the target never looks.
 */
export function assertMayRemoveTree(target: fs.PathLike): void {
  assertMayWriteAt(target);
  const ownDataDirectory = resolveOwnDataDirectory();
  if (!checkIsPathWithin(getAbsolutePath(target), ownDataDirectory)) return;
  const holder = getOtherInstanceLockHolder(ownDataDirectory);
  if (holder) throw new DataDirHeldError(getAbsolutePath(target), { dataDirectory: ownDataDirectory, holder });
}

/** @description Forget every cached answer and every earlier refusal: a test that locks and frees a folder within a second. */
export function clearHeldDataDirCache(): void {
  heldDataDirCache.clear();
  refusedDataDirs.clear();
}

/** @description The callback of a callback-style write. */
type WriteCallback = (error: NodeJS.ErrnoException | null) => void;

/** @description `node:fs`'s writes, each refused in a data dir another running instance holds ({@link assertMayWriteAt}). */
export const dataDirFs = {
  writeFileSync(file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions): void {
    assertMayWriteAt(file);
    fs.writeFileSync(file, data, options);
  },
  appendFileSync(file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions): void {
    assertMayWriteAt(file);
    fs.appendFileSync(file, data, options);
  },
  mkdirSync(directory: fs.PathLike, options?: fs.Mode | fs.MakeDirectoryOptions | null): string | undefined {
    assertMayWriteAt(directory);
    return fs.mkdirSync(directory, options);
  },
  rmSync(target: fs.PathLike, options?: fs.RmOptions): void {
    assertMayRemoveTree(target);
    fs.rmSync(target, options);
  },
  rmdirSync(target: fs.PathLike): void {
    assertMayRemoveTree(target);
    fs.rmdirSync(target);
  },
  unlinkSync(target: fs.PathLike): void {
    assertMayWriteAt(target);
    fs.unlinkSync(target);
  },
  renameSync(oldPath: fs.PathLike, newPath: fs.PathLike): void {
    assertMayRemoveTree(oldPath);
    assertMayWriteAt(newPath);
    fs.renameSync(oldPath, newPath);
  },
  copyFileSync(source: fs.PathLike, destination: fs.PathLike, mode?: number): void {
    assertMayWriteAt(destination);
    fs.copyFileSync(source, destination, mode);
  },
  cpSync(source: string, destination: string, options?: fs.CopySyncOptions): void {
    assertMayWriteAt(destination);
    fs.cpSync(source, destination, options);
  },
  symlinkSync(target: fs.PathLike, linkPath: fs.PathLike, type?: fs.symlink.Type | null): void {
    assertMayWriteAt(linkPath);
    fs.symlinkSync(target, linkPath, type);
  },
  linkSync(existingPath: fs.PathLike, newPath: fs.PathLike): void {
    assertMayWriteAt(newPath);
    fs.linkSync(existingPath, newPath);
  },
  chmodSync(target: fs.PathLike, mode: fs.Mode): void {
    assertMayWriteAt(target);
    fs.chmodSync(target, mode);
  },
  truncateSync(target: fs.PathLike, length?: number): void {
    assertMayWriteAt(target);
    fs.truncateSync(target, length);
  },
  /** Opens for writing (any `flags` but a read): the descriptor's later writes go where the open was allowed. */
  openSync(target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null): number {
    assertMayWriteAt(target);
    return fs.openSync(target, flags, mode);
  },
  utimesSync(target: fs.PathLike, accessTime: fs.TimeLike, modificationTime: fs.TimeLike): void {
    assertMayWriteAt(target);
    fs.utimesSync(target, accessTime, modificationTime);
  },
  mkdtempSync(prefix: string): string {
    assertMayWriteAt(prefix);
    return fs.mkdtempSync(prefix);
  },
  /** A write to a descriptor: not checked — the guarded open that returned it was the check ({@link dataDirFs.openSync}). */
  writeSync: fs.writeSync,
  createWriteStream(target: fs.PathLike, options?: Parameters<typeof fs.createWriteStream>[1]): fs.WriteStream {
    assertMayWriteAt(target);
    return fs.createWriteStream(target, options);
  },
  unlink(target: fs.PathLike, callback: WriteCallback): void {
    try {
      assertMayWriteAt(target);
    } catch (error) {
      if (error instanceof DataDirHeldError) {
        callback(error);
        return;
      }
      throw error;
    }
    fs.unlink(target, callback);
  },
  promises: {
    async writeFile(file: fs.PathLike, data: string | Uint8Array, options?: fs.WriteFileOptions): Promise<void> {
      assertMayWriteAt(file);
      await fs.promises.writeFile(file, data, options);
    },
    async appendFile(file: fs.PathLike, data: string | Uint8Array, options?: fs.WriteFileOptions): Promise<void> {
      assertMayWriteAt(file);
      await fs.promises.appendFile(file, data, options);
    },
    async mkdir(directory: fs.PathLike, options?: fs.Mode | fs.MakeDirectoryOptions | null): Promise<string | undefined> {
      assertMayWriteAt(directory);
      return fs.promises.mkdir(directory, options);
    },
    async rm(target: fs.PathLike, options?: fs.RmOptions): Promise<void> {
      assertMayRemoveTree(target);
      await fs.promises.rm(target, options);
    },
    async unlink(target: fs.PathLike): Promise<void> {
      assertMayWriteAt(target);
      await fs.promises.unlink(target);
    },
    async rename(oldPath: fs.PathLike, newPath: fs.PathLike): Promise<void> {
      assertMayRemoveTree(oldPath);
      assertMayWriteAt(newPath);
      await fs.promises.rename(oldPath, newPath);
    },
    async copyFile(source: fs.PathLike, destination: fs.PathLike, mode?: number): Promise<void> {
      assertMayWriteAt(destination);
      await fs.promises.copyFile(source, destination, mode);
    },
    async symlink(target: fs.PathLike, linkPath: fs.PathLike, type?: string | null): Promise<void> {
      assertMayWriteAt(linkPath);
      await fs.promises.symlink(target, linkPath, type);
    },
    async chmod(target: fs.PathLike, mode: fs.Mode): Promise<void> {
      assertMayWriteAt(target);
      await fs.promises.chmod(target, mode);
    },
    async rmdir(target: fs.PathLike): Promise<void> {
      assertMayRemoveTree(target);
      await fs.promises.rmdir(target);
    },
    async utimes(target: fs.PathLike, accessTime: fs.TimeLike, modificationTime: fs.TimeLike): Promise<void> {
      assertMayWriteAt(target);
      await fs.promises.utimes(target, accessTime, modificationTime);
    },
    async mkdtemp(prefix: string): Promise<string> {
      assertMayWriteAt(prefix);
      return fs.promises.mkdtemp(prefix);
    },
    async open(target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): Promise<fs.promises.FileHandle> {
      assertMayWriteAt(target);
      return fs.promises.open(target, flags, mode);
    },
  },
};
