/**
 * @description The ONE OpenCode 2 release Charness runs and is tested against, and where its binary is found. Every OpenCode 2
 * caller — the bot's server launch, the real-binary tests — takes the binary from {@link resolveOpenCodeV2BinaryPath} and checks
 * a server against {@link pinnedOpenCodeV2Version}.
 *
 * TEMPORARY (plan TGC-88, until the 5.0 provisioning, TGC-90): the binary is named by `CHARNESS_OPENCODE2_BIN`; the bot does not
 * install it and never takes an `opencode` from PATH (that is OpenCode 1 on 4.x installs).
 */

import * as fs from 'node:fs';

/** The pinned release (exact). */
export const pinnedOpenCodeV2Version = '2.5.1';

/** The variable that names the pinned binary. */
export const openCodeV2BinaryVariable = 'CHARNESS_OPENCODE2_BIN';

/**
 * @description The pinned binary's path from the environment, or `null` when unset. Throws when it names no executable file —
 * a wrong path must say so, never fall back to another OpenCode.
 */
export function resolveOpenCodeV2BinaryPath(environment: NodeJS.ProcessEnv = process.env): string | null {
  const binaryPath = environment[openCodeV2BinaryVariable];
  if (!binaryPath) return null;
  try {
    fs.accessSync(binaryPath, fs.constants.X_OK);
  } catch {
    throw new Error(`${openCodeV2BinaryVariable} names no executable file: ${binaryPath}`);
  }
  return binaryPath;
}

/** @description The version in what `opencode --version` prints (`opencode v2.5.1` → `2.5.1`), `''` when none. */
export function parseOpenCodeVersionOutput(output: string): string {
  return /v?(\d+\.\d+\.\d+[^\s]*)/.exec(output)?.[1] ?? '';
}
