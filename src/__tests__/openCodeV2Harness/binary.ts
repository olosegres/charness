/**
 * @description Which OpenCode 2 binary the real-binary tests (`*Live.test.ts`) run: the PINNED release, named by
 * `CHARNESS_OPENCODE2_BIN` (a path outside the repo — the binary is never committed). The variable unset fails the test file
 * with a message saying what to set; only on CI (`CI` set) is the file skipped instead. A binary of another version is refused:
 * every contract these tests prove is the pin's.
 *
 * Matches neither runner glob; imported by the live tests and `server.ts`.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { parseOpenCodeVersionOutput, pinnedOpenCodeV2Version } from '../../openCodeV2/pin';

export { pinnedOpenCodeV2Version };

/** The variable that names the pinned binary. Only the tests read it: the bot runs the binary it installed. */
export const openCodeV2BinaryVariable = 'CHARNESS_OPENCODE2_BIN';

const versionReadTimeoutMs = 60_000;

/**
 * @description What keeps a server of the pinned binary on this machine. It has a provider of its own, `opencode/…`: a real remote
 * model that needs no sign-in and is a folder's default until the config is loaded, so a test that goes wrong would send it the
 * prompt and the project's files. Every outside call goes to a proxy nobody listens on and is refused at once; the scripted model
 * and the other loopback stand-ins are reached directly.
 */
export const offlineEnvironment: Readonly<Record<string, string>> = {
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: '127.0.0.1,localhost,::1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
};

/** The pinned binary to run, or why the live tests are skipped. */
export type OpenCodeV2BinaryPick = { binaryPath: string; skipReason?: undefined } | { binaryPath?: undefined; skipReason: string };

/**
 * @description The binary the live tests run, or the reason to skip them. Throws (so the test file fails by name) when the
 * variable is unset outside CI, names no executable file, or names a binary of another version.
 */
export function resolveOpenCodeV2Binary(environment: NodeJS.ProcessEnv = process.env): OpenCodeV2BinaryPick {
  const binaryPath = environment[openCodeV2BinaryVariable];
  if (!binaryPath) {
    if (environment.CI) return { skipReason: `${openCodeV2BinaryVariable} is not set (skipped on CI only)` };
    throw new Error(
      `${openCodeV2BinaryVariable} is not set: point it at the OpenCode ${pinnedOpenCodeV2Version} binary (checked against the release's SHA256SUMS) to run the live tests`,
    );
  }
  try {
    fs.accessSync(binaryPath, fs.constants.X_OK);
  } catch {
    throw new Error(`${openCodeV2BinaryVariable} names no executable file: ${binaryPath}`);
  }
  const version = readBinaryVersion(binaryPath);
  if (version !== pinnedOpenCodeV2Version) {
    throw new Error(`${openCodeV2BinaryVariable} is OpenCode ${version || '(no version)'}, the live tests need ${pinnedOpenCodeV2Version}: ${binaryPath}`);
  }
  return { binaryPath };
}

/**
 * @description The version `<binary> --version` prints (`opencode v2.5.1` → `2.5.1`), or '' when it prints none. Run with a throwaway home: the binary must never
 * see (or create anything in) the real account's OpenCode folders.
 */
function readBinaryVersion(binaryPath: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-version-'));
  try {
    const output = execFileSync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: versionReadTimeoutMs,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...getIsolatedHomeEnvironment(home) },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseOpenCodeVersionOutput(output);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** @description `HOME` and the four XDG base folders, all inside `root`: an OpenCode 2 store no other process uses. */
export function getIsolatedHomeEnvironment(root: string): Record<string, string> {
  return {
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
  };
}
