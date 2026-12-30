/**
 * @description The default server of the version the bot is about to move to, started while the other still works: a version
 * that does not start on this machine is found before anything is changed. It stays up, and the next start adopts it.
 */

import { ensureOpenCodeServer, findOwnOpenCodeServer } from '../installManager';
import { createOpenCodeV2Server, readOpenCodeV2ServerRecord } from '../openCodeV2/openCodeV2Server';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import type { OpenCodeVersion, OwnServer } from './ownServers';

export interface TrialServerInput {
  dataDirectory: string;
  version: OpenCodeVersion;
  /** OpenCode 2: the providers its default store must sign in to itself, as `ACTIVE.json` will name them. */
  signInFirst: readonly string[];
}

/**
 * @description Start it, or find it up already. Rejects when it does not start (OpenCode 2 is tried once: a person waits).
 * `null`: a server answers that is not proven the bot's (OpenCode 1 only), so there is none to stop on a cancel.
 */
export async function startTrialServer({ dataDirectory, version, signInFirst }: TrialServerInput): Promise<OwnServer | null> {
  if (version === 1) {
    await ensureOpenCodeServer();
    const { own } = await findOwnOpenCodeServer();
    return own;
  }
  const server = createOpenCodeV2Server({ dataDirectory, withheldProviders: signInFirst });
  server.setRestartRetryBudgetMs(0, []);
  try {
    await server.ensure();
  } finally {
    server.close();
  }
  const record = readOpenCodeV2ServerRecord(getOpenCodeV2Store(dataDirectory).recordFile);
  return record === null ? null : { pid: record.pid, startToken: record.startToken };
}
