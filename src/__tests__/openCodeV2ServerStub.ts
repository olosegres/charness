/**
 * @description The server object of an `OpenCodeV2Adapter` in a unit test (`createServer`): a server that is up, at rest and on no
 * Claude account, with nothing behind its life; a test gives what it is about.
 *
 * Matches neither runner glob.
 */

import type { OpenCodeV2Connection, OpenCodeV2Server } from '../openCodeV2/openCodeV2Server';

export function createServerStub({ ensure, ...parts }: Partial<OpenCodeV2Server> & { ensure: () => Promise<OpenCodeV2Connection> }): OpenCodeV2Server {
  return {
    ensure,
    startOnCurrentSettings: ensure,
    replaceMislaunched: async () => {},
    stop: async () => {},
    close: () => {},
    checkIsRunning: () => true,
    checkIsIdle: async () => true,
    getClaudeAccount: () => null,
    setRestartRetryBudgetMs: () => {},
    ...parts,
  };
}
