/**
 * @description Asking the OpenCode 2 binary its version. It runs with folders of its own and no `OPENCODE_*` variable: it must open
 * neither the data of an OpenCode 1 beside it nor the store of a server that runs.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dataDirFs } from '../dataDirFs';
import { readCliVersionOnce, type CliVersionReading } from '../utils/cliVersionRead';
import { getOpenCodeV2BinaryPath } from './openCodeV2Server';
import { parseOpenCodeVersionOutput } from './pin';

const versionReadTimeoutMs = 5_000;

/** @description The environment of a `--version` that keeps to `root`. */
export function buildOpenCodeV2VersionEnvironment(root: string): NodeJS.ProcessEnv {
  const home = path.join(root, 'home');
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_STATE_HOME: path.join(home, 'state'),
    TMPDIR: path.join(root, 'tmp'),
  };
}

/** @description Is the release this build runs there, and may it be run? */
export function checkIsOpenCodeV2Installed(dataDirectory: string): boolean {
  try {
    fs.accessSync(getOpenCodeV2BinaryPath(dataDirectory), fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** @description The version of the binary the bot's OpenCode 2 servers run, for `/version` and `/doctor`; never rejects. */
export async function readInstalledOpenCodeV2Version(dataDirectory: string): Promise<CliVersionReading> {
  if (!checkIsOpenCodeV2Installed(dataDirectory)) return { version: null, failureReason: 'not installed', isBinaryMissing: true, isEndedByItself: false };
  let root: string | null = null;
  try {
    root = dataDirFs.mkdtempSync(path.join(os.tmpdir(), 'charness-opencode-version-'));
    const env = buildOpenCodeV2VersionEnvironment(root);
    const cwd = path.join(root, 'home');
    dataDirFs.mkdirSync(cwd);
    dataDirFs.mkdirSync(path.join(root, 'tmp'));
    const reading = await readCliVersionOnce({ command: getOpenCodeV2BinaryPath(dataDirectory), args: ['--version'], cwd, env }, versionReadTimeoutMs, parseOpenCodeVersionOutput);
    // It was found: whatever does not start is there, and silent.
    return reading.version === null ? { ...reading, isBinaryMissing: false } : reading;
  } catch (error) {
    console.warn('[OpenCode 2] the binary cannot be asked for its version:', error instanceof Error ? error.message : error);
    return { version: null, failureReason: 'cannot be started', isBinaryMissing: false, isEndedByItself: false };
  } finally {
    if (root !== null) dataDirFs.rmSync(root, { recursive: true, force: true });
  }
}
