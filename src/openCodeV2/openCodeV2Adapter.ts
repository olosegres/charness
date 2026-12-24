/**
 * @description The OpenCode 2 backend of a topic (chosen instead of `adapters/openCodeAdapter.ts` by `selectOpenCodeVersion.ts`):
 * the sessions of the topics, the ONE event stream they share, and the calls that change a session. The server, the client, the
 * stream and the rendering are modules beside it.
 *
 * Calls that change a session (a prompt, a note, an interrupt, a permission answer) go out one after another in the order the
 * bot asked for them.
 *
 * A required member that is not built yet throws {@link OpenCodeV2NotBuiltError}; an optional one is absent, which the bot
 * already handles.
 */

import { EventEmitter } from 'node:events';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { AgentBackendNoticeError, AgentBackendUnavailableError } from '../adapters/backendUnavailableError';
import { appendDiagLog } from '../diagLog';
import { defaultLocale, runWithLocale, t } from '../i18n';
import { getOpenCodeChildEnv } from '../installManager';
import { keyToString, type SessionKey } from '../sessionKey';
import { resolveDataDir } from '../state';
import type { AgentAdapter, AgentSession, DisplayPrefsReader, SendInputOptions, ThreadLocaleReader } from '../types';
import { getDefaultDisplayPrefs } from '../utils/displayVerbosity';
import { KeyedTransitionQueue } from '../utils/keyedTransitionQueue';
import { getOpenCodeErrorLogText, getOpenCodeErrorMessage } from '../utils/openCodeErrorText';
import { createOpenCodeMessageId } from '../utils/openCodeMessageId';
import { defaultToolServerWaitMs, OpenCodeV2BotToolServer } from './botToolServer';
import { checkIsOpenCodeV2Error, type OpenCodeV2Client, type OpenCodeV2ModelInfo } from './client';
import { classifyOpenCodeV2Event, type OpenCodeV2BotEvent } from './events';
import { OpenCodeV2EventStream } from './eventStream';
import { OpenCodeV2MidTurnWatch } from './midTurnWatch';
import { createOpenCodeV2Server, OpenCodeV2ServerRefusedError, type OpenCodeV2Connection, type OpenCodeV2Server } from './openCodeV2Server';
import { getOpenCodeServerCheckLine } from './serverCheck';
import { OpenCodeV2TurnRenderer } from './turnRenderer';

const openCodeV2Label = 'OpenCode';
/** Sub-agent links kept; the oldest goes first. */
const maxTrackedLineageEntries = 1000;
/** How deep a sub-agent of a sub-agent is followed back to the topic's session. */
const maxLineageDepth = 10;

/** A password of an OpenCode server is the bot's business, never the shell's (the other bot secrets are dropped for every child). */
const serverPasswordVariable = 'OPENCODE_SERVER_PASSWORD';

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
  /** How long a prompt waits for the bot's tool server; a test seam. */
  toolServerWaitMs?: number;
}

/** A topic's live session. */
interface OpenCodeV2Session {
  key: SessionKey;
  sessionId: string;
  workDir: string;
  /** `false` once the bot stopped it: nothing more is posted into it or shown of it. */
  isActive: boolean;
  renderer: OpenCodeV2TurnRenderer;
  /** An execution of the session itself runs. */
  isExecutionRunning: boolean;
  /** What the bot posted and the model has not yet taken in: a prompt, or a note into a running turn. */
  waitingInputs: Map<string, 'prompt' | 'note'>;
  /** Its sub-agents' sessions that run now. */
  busyChildIds: Set<string>;
  midTurnWatch: OpenCodeV2MidTurnWatch;
  /** The server (address and password) that holds the shell environment; `null` until one took it. */
  environmentServer: string | null;
  /** An interrupt was sent and the turn has not ended yet: a prompt now joins no running turn. */
  isInterrupting: boolean;
}

/** `provider/model`, how the bot names a model everywhere. */
function getModelLabel(model: OpenCodeV2ModelInfo): string {
  return `${model.providerID}/${model.id}`;
}

export class OpenCodeV2Adapter extends EventEmitter implements AgentAdapter {
  readonly name = openCodeAdapterName;
  readonly label = openCodeV2Label;
  readonly isStartTextTakenOnFreshStart = true;
  private readonly server: OpenCodeV2Server;
  private readonly refusedAccountName: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly botToolServer: OpenCodeV2BotToolServer;
  /** By `keyToString`. */
  private readonly sessions = new Map<string, OpenCodeV2Session>();
  /** Child session → the session that started it. */
  private readonly parentIds = new Map<string, string>();
  /** Starts and stops of a topic, one at a time. */
  private readonly lifecycle = new KeyedTransitionQueue();
  /** The calls that change a session, by session id. */
  private readonly sessionCalls = new KeyedTransitionQueue();
  /** Open while any topic has a session or is starting one. */
  private eventStream: OpenCodeV2EventStream | null = null;
  private startingCount = 0;
  private displayPrefsReader: DisplayPrefsReader | null = null;
  private threadLocaleReader: ThreadLocaleReader | null = null;

  constructor(options: OpenCodeV2AdapterOptions = {}) {
    super();
    this.refusedAccountName = options.refusedAccountName;
    this.env = options.env ?? process.env;
    this.botToolServer = new OpenCodeV2BotToolServer(options.toolServerWaitMs ?? defaultToolServerWaitMs);
    this.server = createOpenCodeV2Server({ dataDirectory: resolveDataDir(), externalUrl: options.externalUrl, env: options.env });
  }

  setDisplayPrefsReader(reader: DisplayPrefsReader): void {
    this.displayPrefsReader = reader;
  }

  setThreadLocaleReader(reader: ThreadLocaleReader): void {
    this.threadLocaleReader = reader;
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

  // — Lifecycle —

  async startSession(key: SessionKey, workDir: string, args?: string): Promise<void> {
    const conversation = keyToString(key);
    await this.lifecycle.run(conversation, async () => {
      await this.stopSessionInner(key);
      const { client } = await this.connect();
      this.startingCount += 1;
      try {
        await this.openEventStream();
        // No title: the server names the conversation after its first prompt.
        const { id } = await client.createSession({ directory: workDir });
        console.log(`[OpenCode 2] started session ${id} for ${conversation} in ${workDir}`);
        this.sessions.set(conversation, this.createSession(key, id, workDir));
      } finally {
        this.startingCount -= 1;
        this.closeEventStreamWhenUnused();
      }
      this.emit('started', key);
      if (args) this.sendInput(key, args);
    });
  }

  async resumeSession(_key: SessionKey, _workDir: string, _sessionId: string): Promise<void> {
    await this.connect();
    throw new OpenCodeV2NotBuiltError(2);
  }

  stopSession(key: SessionKey): void {
    void this.stopSessionAndWait(key);
  }

  async stopSessionAndWait(key: SessionKey): Promise<void> {
    await this.lifecycle.run(keyToString(key), () => this.stopSessionInner(key));
  }

  private async stopSessionInner(key: SessionKey): Promise<void> {
    const conversation = keyToString(key);
    const session = this.sessions.get(conversation);
    if (!session) return;
    console.log(`[OpenCode 2] stopping session ${session.sessionId} of ${conversation}`);
    session.isActive = false;
    session.renderer.dispose();
    this.sessions.delete(conversation);
    const interrupted = this.queueCall(session, (client) => client.interrupt(session.sessionId))
      .catch((error: unknown) => console.warn(`[OpenCode 2] the interrupt of a stopped session failed:`, error instanceof Error ? error.message : error));
    this.emit('stopped', key);
    await interrupted;
    this.closeEventStreamWhenUnused();
  }

  checkIsActive(key: SessionKey): boolean {
    return this.sessions.has(keyToString(key));
  }

  checkIsBusy(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    if (!session) return false;
    return this.checkIsOwnTurnUnderWay(session) || session.busyChildIds.size > 0;
  }

  /** The session's own turn runs, or a prompt is on its way to one. */
  private checkIsOwnTurnUnderWay(session: OpenCodeV2Session): boolean {
    return session.isExecutionRunning || [...session.waitingInputs.values()].includes('prompt');
  }

  checkHasUnconsumedInput(key: SessionKey): boolean {
    return (this.sessions.get(keyToString(key))?.waitingInputs.size ?? 0) > 0;
  }

  getOpenCodeSessionId(key: SessionKey): string | null {
    return this.sessions.get(keyToString(key))?.sessionId ?? null;
  }

  flushPendingOutput(key: SessionKey): void {
    this.sessions.get(keyToString(key))?.renderer.flushPendingOutput();
  }

  // — Input —

  sendInput(key: SessionKey, input: string, options?: SendInputOptions): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) {
      console.log(`[OpenCode 2] no session for ${keyToString(key)}, the prompt is dropped`);
      appendDiagLog(`prompt DROPPED no-active-session key=${keyToString(key)}`);
      return;
    }
    // What is still gathering goes out ahead of the prompt; a prompt that starts a turn starts its own message.
    session.renderer.flushTails();
    if (!session.isExecutionRunning) session.renderer.startResponse();
    const messageId = createOpenCodeMessageId(null);
    const isIntoRunningTurn = this.checkIsOwnTurnUnderWay(session) && !session.isInterrupting;
    const disarm = options?.isMidTurnAnswerWatched && isIntoRunningTurn ? session.midTurnWatch.arm(messageId) : null;
    session.waitingInputs.set(messageId, 'prompt');
    this.queueCall(session, async (client) => {
      if (this.getServerStamp(client) !== session.environmentServer) await this.setShellEnvironment(client, session);
      await this.botToolServer.ensure(client, session.workDir);
      if (session.isActive) await client.prompt(session.sessionId, { id: messageId, text: input });
    }).catch((error: unknown) => {
      disarm?.();
      session.waitingInputs.delete(messageId);
      console.error('[OpenCode 2] the prompt was not accepted:', error instanceof Error ? error.message : error);
      if (session.isActive) this.emit('error', key, error instanceof Error ? error : new Error('the prompt was not accepted'));
    });
  }

  /** A note waits in the inbox for the running turn's next step; posted with no turn to read it, it starts none. */
  async queueNoteIntoRunningTurn(key: SessionKey, text: string): Promise<boolean> {
    const session = this.sessions.get(keyToString(key));
    if (!session || !this.checkIsOwnTurnUnderWay(session)) return false;
    const messageId = createOpenCodeMessageId(null);
    session.waitingInputs.set(messageId, 'note');
    try {
      await this.queueCall(session, (client) => client.prompt(session.sessionId, { id: messageId, text, isResumed: false }));
      return true;
    } catch (error) {
      session.waitingInputs.delete(messageId);
      console.warn(`[OpenCode 2] a note into the running turn of ${keyToString(key)} was not accepted:`, error instanceof Error ? error.message : error);
      return false;
    }
  }

  sendSignal(key: SessionKey, signal: string): void {
    if (signal === 'SIGINT') this.interruptTurn(key, signal);
  }

  sendEscape(key: SessionKey): void {
    this.interruptTurn(key, 'Escape');
  }

  private interruptTurn(key: SessionKey, trigger: string): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) return;
    console.log(`[OpenCode 2] interrupting ${session.sessionId} (${trigger})`);
    if (this.checkIsOwnTurnUnderWay(session)) session.isInterrupting = true;
    this.queueCall(session, (client) => client.interrupt(session.sessionId))
      .catch((error: unknown) => console.error('[OpenCode 2] the interrupt failed:', error instanceof Error ? error.message : error));
  }

  /** `call` once every call asked before it for this session has ended. */
  private queueCall<TResult>(session: OpenCodeV2Session, call: (client: OpenCodeV2Client) => Promise<TResult>): Promise<TResult> {
    return this.sessionCalls.run(session.sessionId, async () => {
      const { client } = await this.connect();
      return call(client);
    });
  }

  // — The bot's tools and the shell's environment —

  private getServerStamp(client: OpenCodeV2Client): string {
    return `${client.baseUrl} ${client.authorization}`;
  }

  /**
   * The server's own environment is the bot's store; a session's shell gets the person's instead (their `XDG_*`, `TMPDIR`),
   * without the bot's secrets. The server keeps it in memory, so it is sent again to a restarted one. Never rejects.
   */
  private async setShellEnvironment(client: OpenCodeV2Client, session: OpenCodeV2Session, sessionId = session.sessionId): Promise<void> {
    const variables = Object.fromEntries(
      Object.entries(getOpenCodeChildEnv(this.env)).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== serverPasswordVariable),
    );
    try {
      await client.setSessionEnvironment(sessionId, variables);
      if (sessionId === session.sessionId) session.environmentServer = this.getServerStamp(client);
    } catch (error) {
      console.warn(`[OpenCode 2] the shell of ${sessionId} did not get its environment:`, error instanceof Error ? error.message : error);
    }
  }

  private listSessionFolders(): string[] {
    return [...new Set([...this.sessions.values()].map((session) => session.workDir))];
  }

  registerSchedulerMcpForActiveSessions(): void {
    void this.reconcileSchedulerMcpForActiveSessions();
  }

  async reconcileSchedulerMcpForActiveSessions(): Promise<void> {
    const folders = this.listSessionFolders();
    if (folders.length === 0) return;
    try {
      const { client } = await this.connect();
      await Promise.all(folders.map((folder) => this.botToolServer.ensure(client, folder)));
    } catch (error) {
      console.warn(`[OpenCode 2] the bot's tool server could not be added:`, error instanceof Error ? error.message : error);
    }
  }

  // — Events —

  private createSession(key: SessionKey, sessionId: string, workDir: string): OpenCodeV2Session {
    const renderer = new OpenCodeV2TurnRenderer({
      workDir,
      emitOutput: (text, meta) => this.emit('output', key, text, meta),
      emitStatus: (text) => this.emit('status', key, text),
      emitThinking: (event) => this.emit('thinking', key, event),
      emitToolResult: (event) => this.emit('toolResult', key, event),
      getSubagentMode: () => (this.displayPrefsReader?.(key) ?? getDefaultDisplayPrefs()).subagent,
      translate: (build) => this.translate(key, build),
    });
    return {
      key,
      sessionId,
      workDir,
      isActive: true,
      renderer,
      isExecutionRunning: false,
      waitingInputs: new Map(),
      busyChildIds: new Set(),
      midTurnWatch: new OpenCodeV2MidTurnWatch(),
      environmentServer: null,
      isInterrupting: false,
    };
  }

  /** Open the stream the topics share, if it is not, and wait until the server sends on it: nothing of a turn may be missed. */
  private async openEventStream(): Promise<void> {
    this.eventStream ??= new OpenCodeV2EventStream({
      connect: async () => {
        const { baseUrl, client } = await this.connect();
        return { baseUrl, authorization: client.authorization };
      },
      onEvent: (event) => this.handleEvent(event),
      onReconnected: () => this.resyncSessions(),
    });
    try {
      await this.eventStream.waitConnected();
    } catch (error) {
      throw new AgentBackendUnavailableError(this.label, error);
    }
  }

  private closeEventStreamWhenUnused(): void {
    if (this.sessions.size > 0 || this.startingCount > 0) return;
    this.eventStream?.close();
    this.eventStream = null;
    this.parentIds.clear();
  }

  private noteLineage(childId: string, parentId: string): void {
    this.parentIds.set(childId, parentId);
    if (this.parentIds.size <= maxTrackedLineageEntries) return;
    const [oldest] = this.parentIds.keys();
    this.parentIds.delete(oldest);
  }

  /** The topic's session an event's session belongs to: itself, or an ancestor of a sub-agent's. */
  private findOwner(sessionId: string): { session: OpenCodeV2Session; isChild: boolean } | null {
    const sessions = [...this.sessions.values()];
    let current: string | undefined = sessionId;
    for (let depth = 0; depth <= maxLineageDepth && current !== undefined; depth += 1) {
      const id: string = current;
      const session = sessions.find((entry) => entry.sessionId === id);
      if (session) return { session, isChild: depth > 0 };
      current = this.parentIds.get(id);
    }
    return null;
  }

  private handleEvent(raw: unknown): void {
    const event = classifyOpenCodeV2Event(raw);
    if (!event || event.kind === 'serverConnected') return;
    if (event.kind === 'sessionCreated') {
      if (event.parentId !== null) this.handleSubagentCreated(event.sessionId, event.parentId);
      return;
    }
    const owner = this.findOwner(event.sessionId);
    if (!owner) return;
    const { session, isChild } = owner;
    switch (event.kind) {
      case 'executionStarted':
        if (isChild) session.busyChildIds.add(event.sessionId);
        else session.isExecutionRunning = true;
        return;
      case 'executionSucceeded':
      case 'executionInterrupted':
      case 'executionFailed':
        if (!isChild) {
          this.handleTurnEnd(session, event);
          return;
        }
        // A sub-agent's failure reaches the parent as its result.
        session.busyChildIds.delete(event.sessionId);
        session.renderer.endChildTurn();
        return;
      case 'inboxDelivered':
        if (isChild) return;
        session.waitingInputs.delete(event.inboxId);
        session.midTurnWatch.noteDelivered(event.inboxId);
        return;
      case 'stepStarted':
        if (!isChild) session.midTurnWatch.noteStepStarted(event.assistantMessageId);
        return;
      case 'permissionAsked':
        this.allowPermission(session, event.sessionId, event.requestId);
        return;
      default:
        if (!isChild && event.kind === 'toolStarted') session.midTurnWatch.noteToolStarted(event.callId, event.name);
        if (!isChild && event.kind === 'toolSucceeded') session.midTurnWatch.noteToolSucceeded(event.callId, event.assistantMessageId);
        session.renderer.handle(event, isChild);
    }
  }

  private handleSubagentCreated(childId: string, parentId: string): void {
    this.noteLineage(childId, parentId);
    const owner = this.findOwner(childId);
    if (!owner) return;
    this.sessionCalls.run(childId, async () => {
      const { client } = await this.connect();
      await this.setShellEnvironment(client, owner.session, childId);
    }).catch((error: unknown) => console.warn(`[OpenCode 2] the sub-agent ${childId} did not get its environment:`, error instanceof Error ? error.message : error));
  }

  private handleTurnEnd(session: OpenCodeV2Session, event: Extract<OpenCodeV2BotEvent, { kind: 'executionSucceeded' | 'executionInterrupted' | 'executionFailed' }>): void {
    session.isExecutionRunning = false;
    session.isInterrupting = false;
    session.renderer.endTurn();
    const isAnswerMissing = session.midTurnWatch.endTurn(event.kind !== 'executionSucceeded');
    // A note the turn did not read waits for the next one. After a failure or an interrupt no turn starts by itself, so a
    // prompt that is still waiting goes with the next one too.
    for (const [messageId, kind] of session.waitingInputs) {
      if (event.kind !== 'executionSucceeded' || kind === 'note') session.waitingInputs.delete(messageId);
    }
    if (isAnswerMissing) this.emit('midTurnAnswerMissing', session.key);
    if (event.kind !== 'executionFailed' || event.error === null) return;
    console.error(`[OpenCode 2] ${keyToString(session.key)}: the turn failed:`, getOpenCodeErrorLogText(event.error.message));
    this.emit('output', session.key, `OpenCode error: ${getOpenCodeErrorMessage(event.error.message)}`);
  }

  /** Every permission is allowed, as the bot's agents run with none asked: the person at the topic is the one who decides. */
  private allowPermission(session: OpenCodeV2Session, askingSessionId: string, requestId: string): void {
    this.queueCall(session, (client) => client.allowPermission(askingSessionId, requestId))
      .catch((error: unknown) => console.error('[OpenCode 2] a permission could not be answered:', error instanceof Error ? error.message : error));
  }

  private translate<TResult>(key: SessionKey, build: () => TResult): TResult {
    return runWithLocale(this.threadLocaleReader?.(key) ?? defaultLocale, build);
  }

  /** The stream was down and has no replay: ask the server what runs, what still waits and what it asks. */
  private resyncSessions(): void {
    for (const session of this.sessions.values()) {
      this.queueCall(session, (client) => this.resyncSession(client, session))
        .catch((error: unknown) => console.warn(`[OpenCode 2] ${keyToString(session.key)} could not be read after a reconnect:`, error instanceof Error ? error.message : error));
    }
  }

  private async resyncSession(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    if (await this.checkIsSessionGone(client, session.sessionId)) {
      this.dropLostSession(session);
      return;
    }
    const children = await client.listSessions({ parentID: session.sessionId });
    for (const child of children) this.noteLineage(child.id, session.sessionId);
    const running = await client.getActiveSessions();
    const waiting = await client.listInbox(session.sessionId);
    if (!session.isActive) return;
    session.busyChildIds = new Set(children.filter((child) => child.id in running).map((child) => child.id));
    const waitingIds = new Set(waiting.map((item) => item.id));
    for (const messageId of session.waitingInputs.keys()) {
      if (!waitingIds.has(messageId)) session.waitingInputs.delete(messageId);
    }
    const wasRunning = session.isExecutionRunning;
    session.isExecutionRunning = session.sessionId in running;
    if (wasRunning && !session.isExecutionRunning) {
      // How the missed turn ended is not known here, so it owes no reminder.
      session.isInterrupting = false;
      session.midTurnWatch.endTurn(true);
      session.renderer.endTurn();
    }
    // A restarted server has forgotten the environments.
    for (const sessionId of [session.sessionId, ...session.busyChildIds]) await this.setShellEnvironment(client, session, sessionId);
    for (const sessionId of [session.sessionId, ...session.busyChildIds]) {
      const permissions = await client.listPermissions(sessionId);
      for (const permission of permissions) await client.allowPermission(sessionId, permission.id);
    }
  }

  private async checkIsSessionGone(client: OpenCodeV2Client, sessionId: string): Promise<boolean> {
    try {
      await client.getSession(sessionId);
      return false;
    } catch (error) {
      if (checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError')) return true;
      throw error;
    }
  }

  /** The server no longer has the session: say so and drop it; `closed` makes the bot forget the saved id. */
  private dropLostSession(session: OpenCodeV2Session): void {
    if (!session.isActive) return;
    const conversation = keyToString(session.key);
    console.error(`[OpenCode 2] the server no longer has session ${session.sessionId} of ${conversation}`);
    this.emit('output', session.key, this.translate(session.key, () => t('openCodeServer.restartedSessionLostNotice')));
    session.isActive = false;
    session.renderer.dispose();
    this.sessions.delete(conversation);
    this.emit('closed', session.key);
    this.closeEventStreamWhenUnused();
  }

  // — History and models —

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
