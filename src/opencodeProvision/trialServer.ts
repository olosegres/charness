/**
 * @description OpenCode 2's default server, started while OpenCode 1 still works: that it does not start on this machine is found
 * before anything is changed. It stays up, and the next start adopts it.
 */

import { createOpenCodeV2Server, readOpenCodeV2ServerRecord } from '../openCodeV2/openCodeV2Server';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import type { OwnServer } from './ownServers';

export interface TrialServerInput {
  dataDirectory: string;
  /** The providers its default store must sign in to itself, as `ACTIVE.json` will name them. */
  signInFirst: readonly string[];
}

/** @description Start it, or find it up already. Rejects when it does not start; tried once: a person waits. `null`: its record is gone again. */
export async function startTrialServer({ dataDirectory, signInFirst }: TrialServerInput): Promise<OwnServer | null> {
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
