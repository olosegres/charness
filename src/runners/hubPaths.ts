import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dataDirFs } from '../dataDirFs';
import { getRunnersConfigPath } from '../remoteRun/runnersConfig';
import { getRemoteRunCacheDir } from '../remoteRun/ssh';

/**
 * @description Where the hub keeps what paired runners need. ONE folder per OS user — `~/.config/charness/runners/`, beside the
 * hand-made `runners.json` — and every `authorized_keys` line NAMES it (`gate --dir <dir>`), so nothing the gate does depends on
 * `$HOME`, `DATA_DIR` or which instance runs it: any charness instance of the user, the bot and the CLI alike, shares one registry.
 */

const runnersDirName = 'runners';
const sshDirName = '.ssh';
const authorizedKeysFileName = 'authorized_keys';
const cliFileName = 'cli.js';

/** @description Everything the hub side needs to know about the machine it runs on; tests build their own. */
export interface HubContext {
  /** The registry folder (0700). */
  dir: string;
  /** The `authorized_keys` file sshd reads for the account (a flow test points its sshd at a temp one). */
  authorizedKeysPath: string;
  /** The node binary and the charness `cli.js` the gate wrapper runs. */
  nodePath: string;
  cliPath: string;
  /** The folder with `package.json`, `dist/` and `runner-scripts/` — the package a runner installs. */
  packageRoot: string;
  /** Where the hub side says that something went wrong which did NOT stop what it was doing (a leftover file it could not clean up). */
  log: (line: string) => void;
  /**
   * The job commands' local cache (`getRemoteRunCacheDir`) — the ONE source of it for the machine verbs: each runner's last report (an offline one is shown as
   * it was), and the job records that keep a short name from going to a runner that could reissue their ids.
   */
  cacheDir: string;
}

export interface HubFilePaths {
  paired: string;
  pending: string;
  /** The trace of the codes that were closed unused (`hubRegistry.ts`). */
  closed: string;
  hubKey: string;
  hubPublicKey: string;
  knownHosts: string;
  gate: string;
  linkDir: string;
  packageDir: string;
}

/** @description The hand-made `runners.json` that sits beside the registry folder (see {@link createHubContext}). */
export function getHandMadeRunnersPath(dir: string): string {
  return path.join(path.dirname(dir), 'runners.json');
}

export interface RunnerLinkPaths {
  socket: string;
  state: string;
  /** What the runner last said of its lid (`linkControl.ts`); a file of its own because the gate rewrites `state` every few seconds and a report comes from another process. */
  lid: string;
}

/** @description `dist/cli.js` of the running charness: this file is `dist/runners/hubPaths.js`. */
function getOwnCliPath(): string {
  return path.resolve(__dirname, '..', cliFileName);
}

/** @description The context of the real machine for `homeDir` (and `env`, which places the cache; default: this process's); every field can be overridden. */
export function createHubContext(overrides: Partial<HubContext> & { homeDir?: string; env?: NodeJS.ProcessEnv } = {}): HubContext {
  const homeDir = overrides.homeDir ?? os.homedir();
  const cliPath = overrides.cliPath ?? getOwnCliPath();
  return {
    dir: overrides.dir ?? path.join(path.dirname(getRunnersConfigPath(homeDir)), runnersDirName),
    authorizedKeysPath: overrides.authorizedKeysPath ?? path.join(homeDir, sshDirName, authorizedKeysFileName),
    nodePath: overrides.nodePath ?? process.execPath,
    cliPath,
    packageRoot: overrides.packageRoot ?? path.resolve(path.dirname(cliPath), '..'),
    log: overrides.log ?? ((line) => { console.warn(`[runners] ${line}`); }),
    cacheDir: overrides.cacheDir ?? getRemoteRunCacheDir(overrides.env ?? process.env, homeDir),
  };
}

const cacheNoteFileName = 'cache-dir';
const cacheNoteFileMode = 0o600;

/**
 * @description Note in the registry folder `dir` where the job commands keep their cache (`cacheDir`): the gate, which sshd starts with ITS environment, reads
 * the job records there ({@link readNotedCacheDir}), not under an `XDG_CACHE_HOME` only a login shell sets. Written by the process that writes a job record,
 * only when the note changes and only into a registry folder that exists (nothing paired yet: no gate reads it). Best effort — a note that cannot be written
 * never stops a job; the gate then places the cache by its own environment.
 */
export function noteCacheDir(dir: string, cacheDir: string): void {
  const notePath = path.join(dir, cacheNoteFileName);
  const temporaryPath = `${notePath}.${process.pid}.tmp`;
  try {
    if (!fs.statSync(dir).isDirectory() || readNotedCacheDir(dir) === cacheDir) return;
    dataDirFs.writeFileSync(temporaryPath, `${cacheDir}\n`, { mode: cacheNoteFileMode });
    dataDirFs.renameSync(temporaryPath, notePath);
  } catch {
    // Best effort (see above) — but never a temp file left behind for each failed attempt.
    try {
      dataDirFs.rmSync(temporaryPath, { force: true });
    } catch {
      /* nothing more to do */
    }
  }
}

/** @description The job commands' cache folder as {@link noteCacheDir} last noted it in `dir`, or `null` (no note, or not an absolute path). */
export function readNotedCacheDir(dir: string): string | null {
  try {
    const noted = fs.readFileSync(path.join(dir, cacheNoteFileName), 'utf8').trim();
    return path.isAbsolute(noted) ? noted : null;
  } catch {
    return null;
  }
}

export function getHubFilePaths(dir: string): HubFilePaths {
  return {
    paired: path.join(dir, 'paired.json'),
    pending: path.join(dir, 'pending.json'),
    closed: path.join(dir, 'closed.json'),
    hubKey: path.join(dir, 'hub_ed25519'),
    hubPublicKey: path.join(dir, 'hub_ed25519.pub'),
    knownHosts: path.join(dir, 'known_hosts'),
    gate: path.join(dir, 'gate'),
    linkDir: path.join(dir, 'link'),
    packageDir: path.join(dir, 'package'),
  };
}

/** @description The socket the gate of runner `runnerId` listens on, and the file that says who holds it. */
export function getRunnerLinkPaths(dir: string, runnerId: string): RunnerLinkPaths {
  const linkDir = getHubFilePaths(dir).linkDir;
  return { socket: path.join(linkDir, `${runnerId}.sock`), state: path.join(linkDir, `${runnerId}.json`), lid: path.join(linkDir, `${runnerId}.lid`) };
}

/** @description The host alias of a runner in the hub's `known_hosts` (and the `HostKeyAlias` of the ssh calls to it). */
export function getRunnerHostAlias(runnerId: string): string {
  return `charness-runner-${runnerId}`;
}
