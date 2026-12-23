/**
 * @description What a live test needs to run OpenCode 2's `claude-agent` provider against the stand-in `claude`
 * (`fakeClaude/claude`) instead of Claude Code: the server's environment, the sign-in, and what the stand-in was sent.
 *
 * Matches neither runner glob.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getLocationQuery, type OpenCodeV2Server } from './server';

/** The provider OpenCode 2 runs Claude Code under. */
export const claudeAgentProviderId = 'claude-agent';

const signInRetryMs = 200;
const signInTimeoutMs = 30_000;
const modelsTimeoutMs = 60_000;

export interface FakeClaude {
  /** To merge into the server's `environment`. */
  environment: Record<string, string>;
  /** The texts of every user message the stand-in was sent, one entry per message, oldest first. */
  readMessages(): string[][];
}

/** @description The stand-in logging into `directory`, which must exist. */
export function createFakeClaude(directory: string): FakeClaude {
  const logFile = path.join(directory, 'fake-claude.jsonl');
  fs.writeFileSync(logFile, '');
  return {
    environment: { OPENCODE_CLAUDE_PATH: path.join(__dirname, 'fakeClaude', 'claude'), FAKE_CLAUDE_LOG: logFile },
    readMessages: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
      .map((line) => (JSON.parse(line) as { texts: string[] }).texts),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @description Connect the `claude-agent` provider at `directory` with the machine's (here: the stand-in's) Claude login, and
 * wait until its models are listed. The integration appears a moment after the location is first used, hence the retries.
 */
export async function connectFakeClaude(server: OpenCodeV2Server, directory: string): Promise<void> {
  const query = getLocationQuery(directory);
  const signInDeadline = Date.now() + signInTimeoutMs;
  let connected = await server.request('POST', `/api/integration/${claudeAgentProviderId}/connect/external?${query}`, { methodID: 'claude-login', answer: {} });
  while (connected.status === 404 && Date.now() < signInDeadline) {
    await sleep(signInRetryMs);
    connected = await server.request('POST', `/api/integration/${claudeAgentProviderId}/connect/external?${query}`, { methodID: 'claude-login', answer: {} });
  }
  if (connected.status >= 300) throw new Error(`claude-agent sign-in answered ${connected.status}: ${connected.text.slice(0, 300)}`);
  const modelsDeadline = Date.now() + modelsTimeoutMs;
  let isListed = false;
  while (!isListed) {
    const listed = await server.request<{ data: Array<{ providerID: string }> }>('GET', `/api/model?${query}`);
    isListed = listed.json?.data.some((model) => model.providerID === claudeAgentProviderId) ?? false;
    if (isListed) return;
    if (Date.now() >= modelsDeadline) throw new Error(`no claude-agent model listed within ${modelsTimeoutMs} ms: ${listed.status} ${listed.text.slice(0, 300)}`);
    await sleep(signInRetryMs);
  }
}
