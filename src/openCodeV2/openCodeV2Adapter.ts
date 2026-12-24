/**
 * @description The OpenCode 2 backend of a topic (chosen instead of `adapters/openCodeAdapter.ts` by `selectOpenCodeVersion.ts`).
 * Kept thin: the server, the client and, once they are built, the stream, the prompts, the sub-agents and the forms are modules
 * beside it.
 *
 * Built so far: the server is brought up and checked, and the model list. A required member that is not built yet throws
 * {@link OpenCodeV2NotBuiltError}; an optional one is absent, which the bot already handles. So no session can run yet.
 */

import { EventEmitter } from 'node:events';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { AgentBackendNoticeError } from '../adapters/backendUnavailableError';
import { resolveDataDir } from '../state';
import type { SessionKey } from '../sessionKey';
import type { AgentAdapter, AgentSession } from '../types';
import type { OpenCodeV2ModelInfo } from './client';
import { createOpenCodeV2Server, OpenCodeV2ServerRefusedError, type OpenCodeV2Connection, type OpenCodeV2Server } from './openCodeV2Server';
import { getOpenCodeServerCheckLine } from './serverCheck';

const openCodeV2Label = 'OpenCode';

/** A member of the OpenCode 2 backend that is not built yet; `part` is the step of the move that brings it. */
export class OpenCodeV2NotBuiltError extends AgentBackendNoticeError {
  constructor(part: number) {
    super(openCodeV2Label, `${openCodeV2Label}: not built yet, part ${part}`, new Error(`not built yet, part ${part}`));
    this.name = 'OpenCodeV2NotBuiltError';
  }
}

export interface OpenCodeV2AdapterOptions {
  /** An operator's own server (the activation's `externalUrl`); absent: the bot runs its own. */
  externalUrl?: string;
  /** The bot's environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Set for a named login, which OpenCode 2 does not run yet: every call that needs the server is refused. */
  refusedAccountName?: string;
}

/** `provider/model`, how the bot names a model everywhere. */
function getModelLabel(model: OpenCodeV2ModelInfo): string {
  return `${model.providerID}/${model.id}`;
}

export class OpenCodeV2Adapter extends EventEmitter implements AgentAdapter {
  readonly name = openCodeAdapterName;
  readonly label = openCodeV2Label;
  private readonly server: OpenCodeV2Server;
  private readonly refusedAccountName: string | undefined;

  constructor(options: OpenCodeV2AdapterOptions = {}) {
    super();
    this.refusedAccountName = options.refusedAccountName;
    this.server = createOpenCodeV2Server({ dataDirectory: resolveDataDir(), externalUrl: options.externalUrl, env: options.env });
  }

  /** The server, up and checked. A wrong one is thrown with the line the topic is told. */
  private async connect(): Promise<OpenCodeV2Connection> {
    if (this.refusedAccountName !== undefined) {
      const reason = `the account «${this.refusedAccountName}» is not built for OpenCode 2 yet, only the default one`;
      throw new AgentBackendNoticeError(this.label, `${this.label}: ${reason}`, new Error(reason));
    }
    try {
      return await this.server.ensure();
    } catch (error) {
      if (!(error instanceof OpenCodeV2ServerRefusedError)) throw error;
      throw new AgentBackendNoticeError(this.label, getOpenCodeServerCheckLine(error.check) ?? error.message, error);
    }
  }

  async startSession(_key: SessionKey, _workDir: string): Promise<void> {
    await this.connect();
    throw new OpenCodeV2NotBuiltError(2);
  }

  async resumeSession(_key: SessionKey, _workDir: string, _sessionId: string): Promise<void> {
    await this.connect();
    throw new OpenCodeV2NotBuiltError(2);
  }

  /** No session can run yet, so there is none to stop. */
  stopSession(_key: SessionKey): void {}

  checkIsActive(_key: SessionKey): boolean {
    return false;
  }

  sendInput(_key: SessionKey, _input: string): void {
    throw new OpenCodeV2NotBuiltError(2);
  }

  sendSignal(_key: SessionKey, _signal: string): void {
    throw new OpenCodeV2NotBuiltError(2);
  }

  async getSessions(_key: SessionKey, _workDir: string): Promise<AgentSession[]> {
    throw new OpenCodeV2NotBuiltError(2);
  }

  private async listEnabledChatModels(directory?: string): Promise<OpenCodeV2ModelInfo[]> {
    const { client } = await this.connect();
    const models = await client.listModels(directory);
    // A model from a config file has no type.
    return models.filter((model) => model.enabled && (model.type ?? 'chat') === 'chat');
  }

  async getAvailableModels(workDir?: string): Promise<string[]> {
    const models = await this.listEnabledChatModels(workDir);
    return models.map(getModelLabel);
  }

  async getCatalogModelVariants(model: string): Promise<string[]> {
    const models = await this.listEnabledChatModels();
    const found = models.find((entry) => getModelLabel(entry) === model);
    return found?.variants.map((variant) => variant.id) ?? [];
  }

  async replaceMislaunchedServer(): Promise<void> {
    await this.server.replaceMislaunched();
  }

  setServerRestartRetryBudgetMs(budgetMs: number): void {
    this.server.setRestartRetryBudgetMs(budgetMs);
  }
}
