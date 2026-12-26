/**
 * @description What a live test needs to run OpenCode 2's `claude-agent` provider against the stand-in `claude`
 * (`fakeClaude/claude`) instead of Claude Code: the server's environment, the sign-in, and what the stand-in was sent.
 *
 * Matches neither runner glob.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { claudeAgentProviderId } from '../../opencodePlugin/claudeAgentProvider';
import { getLocationQuery, type OpenCodeV2Server } from './server';

export const fakeClaudePath = path.join(__dirname, 'fakeClaude', 'claude');
const signInRetryMs = 200;
const signInTimeoutMs = 30_000;
const modelsTimeoutMs = 60_000;

/** What the stand-in was sent, and in the name of which Claude folder. */
export interface FakeClaudeMessage {
  texts: string[];
  configDir: string;
  /** Whether it belongs to a conversation Claude Code keeps; a title or a summary does not. */
  isKept: boolean;
}

/** How a process of the stand-in was started. */
export interface FakeClaudeStart {
  configDir: string;
  args: string[];
  /** The conversation it goes on with. */
  resumedId: string | null;
  variables: Record<string, string>;
}

export interface FakeClaude {
  /** To merge into the server's `environment`. */
  environment: Record<string, string>;
  /** The texts of every user message the stand-in was sent, one entry per message, oldest first. */
  readMessages(): string[][];
  readSentMessages(): FakeClaudeMessage[];
  readStarts(): FakeClaudeStart[];
}

/** A Claude account of the stand-in's, as its folder says it. */
export type FakeClaudeAccount = { state: 'ready' } | { state: 'signedOut' } | { state: 'pause' } | { state: 'limit'; resetsAt: number };

/** @description Makes `configDir` a Claude account of the stand-in's, or changes it: a living process takes it at its next turn. */
export function setFakeClaudeAccount(configDir: string, account: FakeClaudeAccount): void {
  fs.writeFileSync(path.join(configDir, 'fake-claude.json'), JSON.stringify(account));
}

type LogEntry = FakeClaudeMessage | { start: FakeClaudeStart };

/** @description The stand-in logging into `directory`, which must exist. */
export function createFakeClaude(directory: string): FakeClaude {
  const logFile = path.join(directory, 'fake-claude.jsonl');
  fs.writeFileSync(logFile, '', { mode: 0o600 });
  const readLog = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line): LogEntry => JSON.parse(line));
  const readSentMessages = () => readLog().flatMap((entry) => ('texts' in entry ? [entry] : []));
  return {
    environment: { OPENCODE_CLAUDE_PATH: fakeClaudePath, FAKE_CLAUDE_LOG: logFile },
    readMessages: () => readSentMessages().map((message) => message.texts),
    readSentMessages,
    readStarts: () => readLog().flatMap((entry) => ('start' in entry ? [entry.start] : [])),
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
