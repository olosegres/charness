/**
 * @description The set-up of a live test of the servers the BOT starts (`openCodeV2/openCodeV2Server.ts`), not the harness: the
 * pinned binary where the bot looks for its own, and a data dir switched to OpenCode 2.
 *
 * Matches neither runner glob.
 */

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getOpenCodeV2BinaryPath } from '../../openCodeV2/openCodeV2Server';
import { pinnedOpenCodeV2Version } from '../../openCodeV2/pin';
import { getOpenCodeV2ActivationOf } from '../../openCodeV2/selectOpenCodeVersion';
import { offlineEnvironment } from './binary';

/** @description The real binary at its managed path, behind a wrapper that keeps the test off the network. */
export function installBotServerBinary(dataDirectory: string, binaryPath: string | undefined): void {
  const managedBinary = getOpenCodeV2BinaryPath(dataDirectory);
  fs.mkdirSync(path.dirname(managedBinary), { recursive: true });
  const offlineExports = Object.entries(offlineEnvironment).map(([name, value]) => `export ${name}='${value}'`).join('\n');
  // `exec` keeps the pid.
  fs.writeFileSync(managedBinary, `#!/bin/sh\n${offlineExports}\nexec '${binaryPath}' "$@"\n`, { mode: 0o755 });
}

/** @description The instance of `dataDirectory` runs OpenCode 2; ahead of its first named account, whose folder depends on it. */
export function activateOpenCodeV2(dataDirectory: string): void {
  fs.mkdirSync(path.join(dataDirectory, 'opencode2'), { recursive: true });
  fs.writeFileSync(path.join(dataDirectory, 'opencode2', 'ACTIVE.json'), JSON.stringify({ pin: pinnedOpenCodeV2Version }));
  // The bot keeps the answer of the process's first ask: a test ahead of this one, in the same file, may have asked already.
  assert.ok(getOpenCodeV2ActivationOf(dataDirectory), 'OpenCode 2 was asked about before this switched it on, and the process keeps that answer: give what asked a test file of its own');
}
