import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getConfigDirectory } from './configDirectory';
import { dataDirFs, DataDirHeldError } from './dataDirFs';
import { checkHoldsDataDir, getOtherInstanceLockHolder, resolveOwnDataDirectory } from './instanceLock';
import { resolveDefaultDataDir, resolveGlobalConfigEnvPath } from './legacyNames';
import { parseEnvFile } from './utils/parseEnvFile';
import { getCaughtErrnoCode } from './utils/errnoCode';

/**
 * @description The mechanics every JSON file in the charness config directory shares (`stt.json`, `settings.json`):
 * where it lives, a load cached by the file's stamp, an atomic save, and the two checks that say why a save cannot
 * be kept. A file's own module adds its schema and its meaning; none of it is written twice.
 *
 * Location rules (owner decisions): the file sits beside the instance's REAL env file — a symlinked `.env` is
 * resolved, so a file next to secrets never lands in a directory that only holds the link; under Docker the
 * config DIRECTORY is mounted writable; there is no fallback location when it cannot be written.
 */

/**
 * @description Where the config-directory file `fileName` lives: in the instance's config directory, beside its REAL env file
 * ({@link getConfigDirectory}). With no env file at all, the canonical `~/.config/charness/`.
 */
export function getConfigDirFilePath(fileName: string, env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  return path.join(getConfigDirectory(env, homeDir), fileName);
}

/** @description `directory` with its symlinks resolved; as given when it is not there yet (a save would create it under that name). */
function getRealDirectory(directory: string): string {
  try {
    return fs.realpathSync(directory);
  } catch {
    return directory;
  }
}

/**
 * @description The data dirs whose live instance may use this process's config folder: this process's own data dir, the one the
 * env file it reads names (`ENV_FILE`, else the config dir's `.env` — the live bot's, for a test or a script that set a `DATA_DIR`
 * of its own), and the default one.
 */
function getConfigFolderInstanceDataDirectories(ownDataDirectory: string): string[] {
  const dataDirectories = new Set([ownDataDirectory, path.resolve(resolveDefaultDataDir())]);
  try {
    const envFileDataDirectory = parseEnvFile(fs.readFileSync(process.env.ENV_FILE || resolveGlobalConfigEnvPath(), 'utf8')).values.DATA_DIR;
    if (envFileDataDirectory) dataDirectories.add(path.resolve(envFileDataDirectory));
  } catch {
    // no env file to read: the other two remain
  }
  return [...dataDirectories];
}

/**
 * @description Throw {@link DataDirHeldError} when `filePath` is a file of another running instance's config folder. A test or a
 * script started from an agent's shell reaches the bot's config folder through its `.env`; a save there would change the live bot's
 * settings. The rule, with folders compared as real paths (a symlinked folder is the same folder):
 *   - a process that holds its own data dir (its lock, a claim) saves into its own config folder, whoever
 *     else shares that folder (two instances may: the base `.env` plus a local override);
 *   - any other process is refused when a live instance holding one of {@link getConfigFolderInstanceDataDirectories} records the
 *     target folder in its lock.
 * Nothing is written to find this out. The writers of the config directory's own files (`settings.json`, `stt.json`, the
 * migration marker) ask this first.
 */
export function assertMayWriteConfigDirFile(filePath: string): void {
  const resolvedPath = path.resolve(filePath);
  const realTargetDirectory = getRealDirectory(path.dirname(resolvedPath));
  const ownDataDirectory = resolveOwnDataDirectory();
  if (getRealDirectory(getConfigDirectory()) === realTargetDirectory && checkHoldsDataDir(ownDataDirectory)) return;
  for (const dataDirectory of getConfigFolderInstanceDataDirectories(ownDataDirectory)) {
    const holder = getOtherInstanceLockHolder(dataDirectory);
    if (holder?.configDirectory && getRealDirectory(holder.configDirectory) === realTargetDirectory) {
      throw new DataDirHeldError(resolvedPath, { dataDirectory: realTargetDirectory, holder });
    }
  }
}

/** @name ConfigValidation @description What a file's validator says about a parsed JSON object. */
export type ConfigValidation<TConfig> = { ok: true; config: TConfig } | { ok: false; errors: string[] };

/**
 * @name ConfigFileLoad
 * @description What the file holds right now. `invalid` carries the LAST GOOD config (`null` when the file was never
 * valid in this process); whether to keep serving it or to fall back to defaults is the file's own policy.
 */
export type ConfigFileLoad<TConfig> =
  | { status: 'missing'; config: TConfig }
  | { status: 'ok'; config: TConfig }
  | { status: 'invalid'; config: TConfig | null; errors: string[] };

export interface ConfigFileLoaderOptions<TConfig> {
  /** The file's name as errors write it (`stt.json`). */
  fileName: string;
  /** The config of a file that does not exist. */
  createEmpty: () => TConfig;
  /** Validates a parsed JSON object; every error names its field and carries no value (the file may hold keys). */
  validate: (parsedJson: object) => ConfigValidation<TConfig>;
}

export interface ConfigFileLoader<TConfig> {
  /**
   * Read and validate the file, cached by its stamp (mtime, size, inode) so a repeated call costs one `stat`.
   * A missing file is the empty config; an unreadable or invalid one reports its errors.
   */
  load: (filePath: string) => ConfigFileLoad<TConfig>;
  /** Forget every cached load — for tests, which swap files under one path. */
  resetCache: () => void;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

interface CacheEntry<TConfig> {
  stamp: string;
  load: ConfigFileLoad<TConfig>;
  lastGood: TConfig | null;
}

/** Position of a JSON syntax error, without the quoted source text Node puts in its message. */
function getJsonErrorPosition(error: Error): string {
  const position = /position (\d+)/.exec(error.message);
  return position ? ` (at position ${position[1]})` : '';
}

/** @description A loader for one config-directory file: its own cache, the shared parse and error wording. */
export function createConfigFileLoader<TConfig>(options: ConfigFileLoaderOptions<TConfig>): ConfigFileLoader<TConfig> {
  const { fileName, createEmpty, validate } = options;
  const cacheByPath = new Map<string, CacheEntry<TConfig>>();

  function parseText(text: string): ConfigValidation<TConfig> {
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      // Node quotes a slice of the text in the message, and the text may hold keys: name only the position.
      return { ok: false, errors: [`${fileName} is not valid JSON${e instanceof Error ? getJsonErrorPosition(e) : ''}`] };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, errors: [`${fileName} must hold a JSON object`] };
    }
    return validate(parsed);
  }

  return {
    load(filePath) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        cacheByPath.delete(filePath);
        return { status: 'missing', config: createEmpty() };
      }
      const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      const cached = cacheByPath.get(filePath);
      if (cached?.stamp === stamp) return cached.load;

      const lastGood = cached?.lastGood ?? null;
      let result: ConfigValidation<TConfig>;
      try {
        result = parseText(fs.readFileSync(filePath, 'utf8'));
      } catch (e) {
        result = { ok: false, errors: [`${fileName} could not be read (${getCaughtErrnoCode(e)})`] };
      }
      const load: ConfigFileLoad<TConfig> = result.ok
        ? { status: 'ok', config: result.config }
        : { status: 'invalid', config: lastGood, errors: result.errors };
      cacheByPath.set(filePath, { stamp, load, lastGood: result.ok ? result.config : lastGood });
      return load;
    },
    resetCache() {
      cacheByPath.clear();
    },
  };
}

/**
 * The file operations of an atomic save. `dataDirFs` by default: a save into a data dir another running instance holds is
 * refused. A writer that records into a running bot's data dir ON PURPOSE (an agent's `charness claude-profiles credit`) hands
 * `node:fs` itself, and is an exemption of the writer scan (`liveDataDirAccess.test.ts`).
 */
export type AtomicFileWriteOps = Pick<typeof dataDirFs, 'mkdirSync' | 'writeFileSync' | 'renameSync' | 'rmSync'>;

/**
 * @description Write `text` to `filePath` with `fileMode`, creating missing directories, through a temp file and a
 * rename so a reader never sees half a file.
 */
export function writeTextFileAtomically(filePath: string, text: string, fileMode: number, writeOps: AtomicFileWriteOps = dataDirFs): void {
  writeOps.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  try {
    writeOps.writeFileSync(tempPath, text, { mode: fileMode });
    writeOps.renameSync(tempPath, filePath);
  } catch (e) {
    writeOps.rmSync(tempPath, { force: true });
    throw e;
  }
}

/**
 * @description Write `value` as JSON to `filePath` with `fileMode` (see {@link writeTextFileAtomically}). The caller
 * validates first: a caller that builds an invalid file has a bug.
 */
export function writeJsonFileAtomically(filePath: string, value: object, fileMode: number, writeOps: AtomicFileWriteOps = dataDirFs): void {
  writeTextFileAtomically(filePath, `${JSON.stringify(value, null, 2)}\n`, fileMode, writeOps);
}

/** Not every file system syncs a folder: it says so with one of these. */
const folderSyncUnsupportedCodes: ReadonlySet<string> = new Set(['EISDIR', 'EPERM', 'ENOTSUP', 'EINVAL']);

function syncToDisk(target: string): void {
  const descriptor = fs.openSync(target, 'r');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * @description {@link writeJsonFileAtomically} for a file the next start goes by: once it returns, a power cut leaves neither the former
 * file nor an empty one.
 */
export function writeJsonFileDurably(filePath: string, value: object, fileMode: number): void {
  writeJsonFileAtomically(filePath, value, fileMode, {
    ...dataDirFs,
    renameSync: (tempPath, finalPath) => {
      syncToDisk(tempPath.toString());
      dataDirFs.renameSync(tempPath, finalPath);
    },
  });
  try {
    syncToDisk(path.dirname(filePath));
  } catch (e) {
    if (!folderSyncUnsupportedCodes.has(getCaughtErrnoCode(e))) throw e;
  }
}

/** The nearest directory of `filePath`'s ancestors that exists (the save creates the rest), or the errno code that stops the walk. */
function findNearestExistingDirectory(filePath: string): { directory: string } | { errorCode: string } {
  let directory = path.dirname(filePath);
  for (;;) {
    try {
      fs.statSync(directory);
      return { directory };
    } catch (e) {
      const code = getCaughtErrnoCode(e);
      const parent = path.dirname(directory);
      if (code !== 'ENOENT' || parent === directory) return { errorCode: code };
      directory = parent;
    }
  }
}

/**
 * @description Why {@link writeJsonFileAtomically} could not write beside `filePath` — an errno code (`EACCES`,
 * `EROFS`, `ENOTDIR`, …) — or `null` when it can. The directory may not exist yet (the save creates it): the
 * nearest existing ancestor must be a directory that accepts a new file.
 */
export function getConfigFileWriteBlock(filePath: string): string | null {
  const nearest = findNearestExistingDirectory(filePath);
  if ('errorCode' in nearest) return nearest.errorCode;
  try {
    fs.accessSync(nearest.directory, fs.constants.W_OK);
    return fs.statSync(nearest.directory).isDirectory() ? null : 'ENOTDIR';
  } catch (e) {
    return getCaughtErrnoCode(e);
  }
}

/** @name ContainerRuntime @description The container runtime this process runs under, by the marker file it creates. */
export type ContainerRuntime = 'Docker' | 'Podman';

/** Files a container runtime creates inside every container it starts. */
const containerMarkerFiles: ReadonlyArray<{ filePath: string; runtime: ContainerRuntime }> = [
  { filePath: '/.dockerenv', runtime: 'Docker' },
  { filePath: '/run/.containerenv', runtime: 'Podman' },
];
const rootDirectory = '/';

/** @description The container runtime whose marker file is present, or `null` on a host. */
export function getContainerRuntime(checkIsPresent: (candidate: string) => boolean = fs.existsSync): ContainerRuntime | null {
  return containerMarkerFiles.find((marker) => checkIsPresent(marker.filePath))?.runtime ?? null;
}

/**
 * @description Is the config file kept on a container's OWN disk — the bot runs in a container and the directory
 * that holds the file is not a mount (it shares the device of `/`)? Then every change the bot saves is lost when
 * the container is re-created. The write check cannot see it: the container's disk is writable. Typical cause:
 * only the env FILE was mounted, not its directory. A host, or a path that cannot be read, is never reported.
 */
export function checkIsConfigFileOnContainerDisk(
  filePath: string,
  checkIsPresent: (candidate: string) => boolean = fs.existsSync,
  readDeviceId: (directory: string) => number = (directory) => fs.statSync(directory).dev,
): boolean {
  if (getContainerRuntime(checkIsPresent) === null) return false;
  const nearest = findNearestExistingDirectory(filePath);
  if ('errorCode' in nearest) return false;
  try {
    return readDeviceId(nearest.directory) === readDeviceId(rootDirectory);
  } catch {
    return false;
  }
}
