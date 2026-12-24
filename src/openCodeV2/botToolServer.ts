/**
 * @description The bot's own tool server (the send tools, the scheduler) in the folder a session runs in, on OpenCode 2. The
 * server keeps a tool server added at runtime only in the folder's loaded instance: a server restart and an idle unload drop it,
 * so it is looked at before every prompt. Its tools are offered by name (`codemode: false`): hidden behind `execute`, the model
 * would not see them and every answer would look unsent.
 */

import { botMcpCallTimeoutMs } from '../scheduler/mcpClientTimeout';
import { buildOpenCodeSchedulerMcpRegistration } from '../scheduler/injection';
import type { OpenCodeV2Client } from './client';

/** How long a prompt waits for the tool server before it goes out without it. */
export const defaultToolServerWaitMs = 10_000;
const statusPollMs = 200;
const connectedStatus = 'connected';
const pendingStatus = 'pending';

export class OpenCodeV2BotToolServer {
  /** The URL the tool server of a folder was added with. A server that is gone still reads `connected`, so its port is compared. */
  private readonly addedUrls = new Map<string, string>();
  /** The attempt under way in a folder: whoever asks meanwhile shares it, so nobody waits longer than one. */
  private readonly attempts = new Map<string, Promise<void>>();

  constructor(private readonly waitMs: number) {}

  /** @description Add the tool server to `directory` unless it is there, connected, at the bot's port. Never rejects. */
  ensure(client: OpenCodeV2Client, directory: string): Promise<void> {
    let attempt = this.attempts.get(directory);
    if (!attempt) {
      attempt = this.runAttempt(client, directory).finally(() => this.attempts.delete(directory));
      this.attempts.set(directory, attempt);
    }
    return attempt;
  }

  private async runAttempt(client: OpenCodeV2Client, directory: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = Date.now() + this.waitMs;
    const timedOut = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve('no answer in time'), this.waitMs);
    });
    try {
      const problem = await Promise.race([this.add(client, directory, deadline), timedOut]);
      if (problem !== null) console.warn(`[OpenCode 2] the bot's tool server did not connect in ${directory} (${problem}); going on without it`);
    } catch (error) {
      console.warn(`[OpenCode 2] the bot's tool server could not be added in ${directory}:`, error instanceof Error ? error.message : error);
    } finally {
      clearTimeout(timer);
    }
  }

  /** What keeps the tool server from being usable, `null` when it is connected (or the bot serves no tools). */
  private async add(client: OpenCodeV2Client, directory: string, deadline: number): Promise<string | null> {
    const registration = await buildOpenCodeSchedulerMcpRegistration(directory);
    if (!registration) return null;
    const { name, config } = registration;
    const getStatus = async () => {
      const servers = await client.listToolServers(directory);
      return servers.find((server) => server.name === name)?.status.status ?? null;
    };
    const current = await getStatus();
    if (current === connectedStatus && this.addedUrls.get(directory) === config.url) return null;
    await client.putToolServer(directory, name, {
      type: 'remote',
      url: config.url,
      headers: config.headers,
      oauth: false,
      codemode: false,
      timeout: { startup: this.waitMs, execution: botMcpCallTimeoutMs },
    });
    this.addedUrls.set(directory, config.url);
    let status = await getStatus();
    while ((status === null || status === pendingStatus) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, statusPollMs));
      status = await getStatus();
    }
    return status === connectedStatus ? null : (status ?? 'not listed');
  }
}
