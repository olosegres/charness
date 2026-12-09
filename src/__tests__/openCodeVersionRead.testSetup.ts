/**
 * Side-effect-only setup for `openCodeVersionRead.test.ts`: `installManager.ts` reads `$HOME/.npm-global` at MODULE-IMPORT time,
 * so a throwaway HOME (no OpenCode in its npm-global folder) and a PATH of one empty folder must be in place before that import —
 * then «missing» means missing, whatever OpenCode the machine itself has. Imported first; exports the folders the test uses.
 *
 * Matches neither the `*.test.ts` nor `*.e2e.ts` runner globs, so it is never executed as a test itself.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const versionReadTestHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-opencode-version-'));
export const versionReadTestBinDir = path.join(versionReadTestHome, 'bin');

fs.mkdirSync(versionReadTestBinDir);
process.env.HOME = versionReadTestHome;
process.env.PATH = versionReadTestBinDir;
delete process.env.OPENCODE_BIN;
