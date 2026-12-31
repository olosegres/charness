/**
 * @description What the OpenCode 2 flows share: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`), moved to OpenCode 2 (`DATA_DIR/opencode2/ACTIVE.json` naming the fake as an operator's own
 * server), against the fake Bot API, and the play of a turn on the fake OpenCode 2 (`fakeOpenCodeV2Server.ts`): what a
 * "model" does is emitted as the events the server sends. A fake OpenCode 1 binary shadows any real one on the instance's
 * PATH; no OpenCode 1 server runs.
 *
 * Imported by the flows only; matches neither runner glob.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FakeTelegram } from '../telegramE2e/fakeTelegram';
import { TopicDriver } from '../telegramE2e/topicDriver';
import { getTelegramFlowTestTimingsEnv } from '../telegramE2e/telegramFlowTimings';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  IsolatedCharness,
  listTmuxSessions,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  tsxLoaderPath,
  type IsolatedInstanceLayout,
} from '../e2e/isolatedCharness';
import { startCharnessOnInstance, type InstanceLaunch } from '../e2e/fallbackFlowKit';
import { getOpenCodeV2BinaryPath } from '../../openCodeV2/openCodeV2Server';
import { getOpenCodeV2Store, getOpenCodeV2StoreDataHome, getOpenCodeV2StoresRoot } from '../../openCodeV2/storePaths';
import { pinnedOpenCodeV2Version } from '../../openCodeV2/pin';
import { fakeServeUpstreamEnvName, fakeServeUpstreamPasswordEnvName } from './fakeOpenCodeV2Serve';
import { writeFakeOpenCodeBinary } from './fakeOpenCodeServer';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Model, type FakeOpenCodeV2Server } from './fakeOpenCodeV2Server';

export const flowGroup = { id: -1001111111111, title: 'ExampleGroup' };
export const flowOperator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const serverPassword = 'fake-password-of-the-loopback-server';
const fakeOpenCodeV1Version = '1.17.11';
const defaultTurnModel = { providerID: 'openai', id: 'gpt-5.4' };
/** In the data folder of a store whose server does not start ({@link OpenCodeV2Flow.breakServer}). */
const brokenServerMark = 'flow-server-is-broken';
const turnEndedLogLine = '[OpenCode 2] turn ended: ';

export type TurnEnd = 'succeeded' | 'failed' | 'interrupted';

/** The structured error of a failed or retried call, as the server sends it. */
export interface FakeTurnError {
  type: string;
  message: string;
  status?: number;
  /** When the provider takes calls again, counted from the failure. */
  retryAfterMs?: number;
}

export interface OpenCodeV2FlowOptions {
  prefix: string;
  folders: readonly string[];
  models?: FakeOpenCodeV2Model[];
  timings?: Parameters<typeof getTelegramFlowTestTimingsEnv>[0];
  replyTimeoutMs?: number;
  /** The bot starts and owns its server (`fakeOpenCodeV2Serve.ts`), instead of using an operator's one. */
  isServerOwned?: boolean;
  /** The stores have logins of their own (`fakeOpenCodeV2SignIns.ts`). */
  isSigningIn?: boolean;
  /** An interrupted session stops by itself, as on the real server. */
  isEndingInterrupted?: boolean;
  /** Files the instance's folders need before it boots. */
  prepare?: (layout: IsolatedInstanceLayout) => void;
}

export class OpenCodeV2Flow {
  readonly replyTimeoutMs: number;
  private layout: IsolatedInstanceLayout | null = null;
  private charness: IsolatedCharness | null = null;
  private telegram: FakeTelegram | null = null;
  private server: FakeOpenCodeV2Server | null = null;
  private tmuxSessionsBefore: string[] = [];
  /** The steps already announced, by message id. */
  private readonly startedSteps = new Set<string>();
  /** The texts and thoughts already announced, as `<message id> <kind>`. */
  private readonly startedParts = new Set<string>();
  private toolCallCount = 0;

  constructor(private readonly options: OpenCodeV2FlowOptions) {
    this.replyTimeoutMs = options.replyTimeoutMs ?? 20 * 1000;
  }

  get fake(): FakeOpenCodeV2Server {
    assert.ok(this.server, 'the fake OpenCode 2 is not started yet');
    return this.server;
  }

  get fakeTelegram(): FakeTelegram {
    assert.ok(this.telegram, 'the fake Bot API is not started yet');
    return this.telegram;
  }

  getLayout = (): IsolatedInstanceLayout => {
    assert.ok(this.layout, 'the instance layout is not created yet');
    return this.layout;
  };

  getCharness = (): IsolatedCharness => {
    assert.ok(this.charness, 'charness is not started yet');
    return this.charness;
  };

  /** A restart helper gave a new process. */
  setCharness(charness: IsolatedCharness): void {
    this.charness = charness;
  }

  createDriver(threadId: number): TopicDriver {
    return new TopicDriver(this.fakeTelegram, this.getCharness, threadId, this.replyTimeoutMs);
  }

  private readonly removeInstanceSync = (): void => {
    // The bot's own servers outlive the bot.
    this.stopServersSync();
    removeIsolatedInstanceSync(this.layout, this.charness);
  };

  /** Every server the bot started is gone. */
  protected stopServersSync(): void {
    for (const pid of this.listServerPids()) this.killServer(pid);
  }

  /** Where the bot looks for its own OpenCode 2 binary. */
  getServerBinaryPath(): string {
    return getOpenCodeV2BinaryPath(this.getLayout().dataDir);
  }

  /** The process of the server the bot started for a store (the default one unless named), `null` when it runs none. */
  findServerPid(storeName?: string): number | null {
    if (!this.options.isServerOwned || !this.layout) return null;
    const { recordFile } = getOpenCodeV2Store(this.layout.dataDir, storeName);
    if (!fs.existsSync(recordFile)) return null;
    const record: { pid: number } = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    return fs.existsSync(`/proc/${record.pid}/cmdline`) && fs.readFileSync(`/proc/${record.pid}/cmdline`, 'utf8').includes('fakeOpenCodeV2Serve') ? record.pid : null;
  }

  /** The servers that run, of every store. */
  private listServers(): Array<{ storeName: string; pid: number }> {
    if (!this.layout) return [];
    const storesRoot = getOpenCodeV2StoresRoot(this.layout.dataDir);
    if (!fs.existsSync(storesRoot)) return [];
    return fs.readdirSync(storesRoot).flatMap((storeName) => {
      const pid = this.findServerPid(storeName);
      return pid === null ? [] : [{ storeName, pid }];
    });
  }

  listServerPids(): number[] {
    return this.listServers().map(({ pid }) => pid);
  }

  /** A crash of the bot's own server: nothing of it runs on. */
  killServer(pid: number): void {
    const storeName = this.listServers().find((server) => server.pid === pid)?.storeName;
    process.kill(pid, 'SIGKILL');
    this.server?.getStoreData(getOpenCodeV2StoreDataHome(this.getLayout().dataDir, storeName)).activeSessionIds.clear();
  }

  /** From now on the store's server dies as it starts, until {@link mendServer}; one that runs goes on. */
  breakServer(storeName?: string): void {
    const dataHome = getOpenCodeV2StoreDataHome(this.getLayout().dataDir, storeName);
    fs.mkdirSync(dataHome, { recursive: true });
    fs.writeFileSync(path.join(dataHome, brokenServerMark), '');
  }

  mendServer(storeName?: string): void {
    fs.rmSync(path.join(getOpenCodeV2StoreDataHome(this.getLayout().dataDir, storeName), brokenServerMark));
  }

  /** Put the stand-in at the managed path of the pinned binary. */
  writeServerBinary(): void {
    const binaryPath = this.getServerBinaryPath();
    fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
    fs.writeFileSync(binaryPath, this.buildServerBinary(), { mode: 0o755 });
  }

  /** The stand-in for the binary of OpenCode 2: it says that it is `version`, and serves. */
  protected buildServerBinary(version = pinnedOpenCodeV2Version): string {
    assert.ok(this.server);
    return [
      '#!/bin/sh',
      `[ "$1" = --version ] && echo 'opencode v${version}' && exit 0`,
      `export ${fakeServeUpstreamEnvName}='${this.server.url}'`,
      `export ${fakeServeUpstreamPasswordEnvName}='${serverPassword}'`,
      `[ -e "$XDG_DATA_HOME/${brokenServerMark}" ] && exit 1`,
      `exec '${process.execPath}' --import '${pathToFileURL(tsxLoaderPath).href}' '${path.join(__dirname, 'fakeOpenCodeV2Serve.ts')}' "$@"`,
      '',
    ].join('\n');
  }

  async setUp(): Promise<void> {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    const layout = createIsolatedInstanceLayout(this.options.prefix, this.options.folders, getFlowDeadlineMs());
    this.layout = layout;
    this.options.prepare?.(layout);
    this.tmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', this.removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    this.telegram = new FakeTelegram({ botUser, operator: flowOperator, group: flowGroup });
    const apiRoot = await this.telegram.start();
    this.server = await startFakeOpenCodeV2Server({ password: serverPassword, models: this.options.models, isSigningIn: this.options.isSigningIn, isEndingInterrupted: this.options.isEndingInterrupted, ...(this.options.isServerOwned ? { defaultStore: getOpenCodeV2StoreDataHome(layout.dataDir) } : {}) });
    writeFakeOpenCodeBinary(layout.binDir, { version: fakeOpenCodeV1Version, models: ['openai/gpt-5.4'] });
    const activationDirectory = path.join(layout.dataDir, 'opencode2');
    fs.mkdirSync(activationDirectory, { recursive: true });
    const externalUrl = this.options.isServerOwned ? {} : { externalUrl: this.server.url };
    fs.writeFileSync(path.join(activationDirectory, 'ACTIVE.json'), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version, ...externalUrl }));
    if (this.options.isServerOwned) this.writeServerBinary();
    writeInstanceEnvFile(layout, {
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: flowGroup.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
      OPENCODE_PASSWORD: serverPassword,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv(this.options.timings),
    });
  }

  async boot(launch?: InstanceLaunch): Promise<void> {
    this.charness = await startCharnessOnInstance(this.getLayout(), this.fakeTelegram, launch);
  }

  async tearDown(): Promise<void> {
    await this.charness?.stop();
    const serverPids = this.listServerPids();
    this.removeInstanceSync();
    for (const pid of serverPids) assert.ok(!fs.existsSync(`/proc/${pid}/cmdline`) || fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8') === '', 'the server is stopped');
    await this.telegram?.stop();
    await this.server?.close();
    process.off('exit', this.removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), this.tmuxSessionsBefore, 'the default tmux server was not touched');
    assert.deepEqual(this.server?.unhandled ?? [], [], 'the bot asked the fake OpenCode 2 for nothing it does not model');
  }

  // — What the server was asked —

  /** The ids of the folder's conversations on the default login (a sub-agent's left out), in the order they were made. */
  listSessionIds(folder: string): string[] {
    const directory = path.join(this.getLayout().workRoot, folder);
    return this.fake.sessions.filter((session) => session.directory === directory && !session.parentID).map((session) => session.id);
  }

  /** Every prompt the server was asked to take, oldest first. */
  listPrompts(): Array<{ sessionId: string; id: string; text: string; isResumed: boolean }> {
    return this.fake.requests.flatMap((request) => {
      const match = request.method === 'POST' ? /^\/api\/session\/([^/]+)\/prompt$/.exec(request.path) : null;
      if (!match) return [];
      const body: object = typeof request.body === 'object' && request.body !== null ? request.body : {};
      const text: unknown = Reflect.get(body, 'text');
      const id: unknown = Reflect.get(body, 'id');
      return [{ sessionId: match[1], id: typeof id === 'string' ? id : '', text: typeof text === 'string' ? text : '', isResumed: Reflect.get(body, 'resume') !== false }];
    });
  }

  /** The messages the bot SENT to `threadId` since `fromCall`, the `/limits` boards (a barrier's own replies) left out. */
  listSentLines(threadId: number, fromCall: number): string[] {
    return this.fakeTelegram.calls.slice(fromCall)
      .filter((call) => call.method === 'sendMessage' && call.payload.message_thread_id === threadId && !JSON.stringify(call.payload.reply_markup ?? null).includes('lim_'))
      .map((call) => (typeof call.payload.text === 'string' ? call.payload.text : ''));
  }

  countInterrupts(sessionId: string): number {
    return this.fake.requests.filter((request) => request.method === 'POST' && request.path === `/api/session/${sessionId}/interrupt`).length;
  }

  countLogLines(fragment: string): number {
    return this.getCharness().output.split('\n').filter((line) => line.includes(fragment)).length;
  }

  async waitFor(description: string, check: () => boolean, timeoutMs: number = this.replyTimeoutMs): Promise<void> {
    await this.getCharness().waitFor(description, timeoutMs, check);
  }

  /** The operator types `typed`; resolves with the conversation whose prompt carries `text` (the typed words by default). */
  async sendPrompt(threadId: number, typed: string, text: string = typed): Promise<string> {
    this.fakeTelegram.pushOperatorMessage(threadId, typed);
    await this.waitFor(`the prompt «${text}» to reach the server`, () => this.listPrompts().some((prompt) => prompt.text.includes(text)));
    return this.findPrompt(text).sessionId;
  }

  /** The prompt the server got that carries `text`. */
  private findPrompt(text: string): { sessionId: string; id: string; text: string } {
    const prompt = this.listPrompts().find((candidate) => candidate.text.includes(text));
    assert.ok(prompt, `«${text}» was sent`);
    return prompt;
  }

  // — The play of a turn —

  private emit(type: string, sessionId: string, data: Record<string, unknown> = {}): void {
    this.fake.emit(type, { sessionID: sessionId, ...data });
  }

  /** A turn starts without a prompt of the bot's (a sub-agent's result came back). */
  startTurn(sessionId: string): void {
    this.fake.findStoreOf(sessionId).activeSessionIds.add(sessionId);
    this.emit('session.execution.started', sessionId);
  }

  /** The server takes the waiting prompt that carries `text`: into the running turn, or into a new one. */
  deliver(sessionId: string, text: string): void {
    const { inbox, activeSessionIds } = this.fake.findStoreOf(sessionId);
    const index = inbox.findIndex((item) => item.sessionID === sessionId && item.text.includes(text));
    assert.ok(index >= 0, `«${text}» waits in the inbox`);
    const [item] = inbox.splice(index, 1);
    if (!activeSessionIds.has(sessionId)) this.startTurn(sessionId);
    this.emit('session.inbox.delivered', sessionId, { inboxID: item.id });
  }

  /** `sendPrompt`, then its delivery: the turn runs. */
  async beginTurn(threadId: number, text: string): Promise<string> {
    const sessionId = await this.sendPrompt(threadId, text);
    this.deliver(sessionId, text);
    return sessionId;
  }

  /** A call to the model the conversation is on. */
  private startStep(sessionId: string, messageId: string): void {
    const model = this.fake.findStoreOf(sessionId).sessions.find((session) => session.id === sessionId)?.model ?? defaultTurnModel;
    this.emit('session.step.started', sessionId, { assistantMessageID: messageId, agent: 'build', model });
  }

  /** One event of the step that writes message `messageId`, announced first. */
  private step(sessionId: string, messageId: string, type: string, data: Record<string, unknown>): void {
    if (!this.startedSteps.has(messageId)) {
      this.startedSteps.add(messageId);
      this.startStep(sessionId, messageId);
    }
    this.emit(type, sessionId, { assistantMessageID: messageId, ...data });
  }

  /** Words of the message's one text or thought, announced before its first ones. */
  private addWords(sessionId: string, messageId: string, kind: 'text' | 'reasoning', delta: string): void {
    const part = `${messageId} ${kind}`;
    if (!this.startedParts.has(part)) {
      this.startedParts.add(part);
      this.step(sessionId, messageId, `session.${kind}.started`, { ordinal: 0 });
    }
    this.step(sessionId, messageId, `session.${kind}.delta`, { ordinal: 0, delta });
  }

  /**
   * Words of a text that goes on. The real server ends every text ({@link endText}), a stopped one too, and says it whole then: words
   * said while a bot that starts does not know the conversation yet reach the topic with that end only.
   */
  say(sessionId: string, messageId: string, delta: string): void {
    this.addWords(sessionId, messageId, 'text', delta);
  }

  /** The history of the conversation holds `message` from now on. */
  store(sessionId: string, message: { id: string; type: string } & Record<string, unknown>): void {
    const { messages } = this.fake.findStoreOf(sessionId);
    messages.set(sessionId, [...(messages.get(sessionId) ?? []), { time: { created: Date.now() }, ...message }]);
  }

  /** The history holds the prompt that carries `text`, as the real server's does once it is delivered. */
  storePrompt(text: string): void {
    const prompt = this.findPrompt(text);
    this.store(prompt.sessionId, { id: prompt.id, type: 'user', text: prompt.text });
  }

  /** The message's one text ends, and is whole in the history; the bot may be away. */
  endText(sessionId: string, messageId: string, text: string, finish: 'stop' | 'tool-calls'): void {
    this.store(sessionId, { id: messageId, type: 'assistant', content: [{ type: 'text', text }], finish });
    this.step(sessionId, messageId, 'session.text.ended', { ordinal: 0, text });
  }

  reason(sessionId: string, messageId: string, delta: string): void {
    this.addWords(sessionId, messageId, 'reasoning', delta);
  }

  /** A tool call that now runs; resolves its id for {@link finishTool}. */
  startTool(sessionId: string, messageId: string, name: string, input: Record<string, unknown>): string {
    this.toolCallCount += 1;
    const callId = `call_${this.toolCallCount}`;
    this.step(sessionId, messageId, 'session.tool.input.started', { id: callId, name });
    this.step(sessionId, messageId, 'session.tool.called', { id: callId, input });
    return callId;
  }

  finishTool(sessionId: string, messageId: string, callId: string): void {
    this.step(sessionId, messageId, 'session.tool.success', { id: callId, content: [] });
  }

  /** A tool call from start to failure. */
  failTool(sessionId: string, messageId: string, name: string, message: string): void {
    this.step(sessionId, messageId, 'session.tool.failed', { id: this.startTool(sessionId, messageId, name, {}), error: { message } });
  }

  /** A tool call from start to success. */
  callTool(sessionId: string, messageId: string, name: string, input: Record<string, unknown> = {}): void {
    this.finishTool(sessionId, messageId, this.startTool(sessionId, messageId, name, input));
  }

  /** A call that fails; the server will make it again by itself in `delayMs`. */
  scheduleRetry(sessionId: string, error: FakeTurnError, delayMs: number): void {
    this.startStep(sessionId, 'msg_retry');
    // The server counts the failed call as the first attempt.
    this.emit('session.retry.scheduled', sessionId, { assistantMessageID: 'msg_retry', attempt: 2, at: Date.now() + delayMs, error });
  }

  /** A sub-agent of `parentId` as the server lists and announces it, running. */
  startSubagent(folder: string, parentId: string, childId: string, title: string): void {
    const directory = path.join(this.getLayout().workRoot, folder);
    this.fake.findStoreOf(parentId).sessions.push({ id: childId, directory, parentID: parentId, created: Date.now(), title });
    this.emit('session.created', childId, { parentID: parentId, title, location: { directory } });
    this.startTurn(childId);
  }

  /** A sub-agent's turn ends; the bot logs no line of its own for it. */
  endSubagent(childId: string, how: TurnEnd = 'succeeded'): void {
    this.fake.findStoreOf(childId).activeSessionIds.delete(childId);
    this.emit(`session.execution.${how}`, childId, how === 'interrupted' ? { reason: 'user' } : {});
  }

  /** What a sub-agent that goes idle puts into its parent's inbox; {@link deliver} takes it by `text`. */
  addSubagentReport(parentId: string, childId: string, text: string): void {
    this.fake.findStoreOf(parentId).inbox.push({ id: `msg_report_${childId}`, sessionID: parentId, text, resume: true, type: 'synthetic', payload: { metadata: { source: 'subagent', childID: childId } } });
  }

  /** The turn ends on the server. For a conversation the bot is leaving: it may have stopped listening by then. */
  announceTurnEnd(sessionId: string, how: TurnEnd, error?: FakeTurnError): void {
    this.fake.findStoreOf(sessionId).activeSessionIds.delete(sessionId);
    this.emit(`session.execution.${how}`, sessionId, how === 'interrupted' ? { reason: 'user' } : { ...(error ? { error } : {}) });
  }

  /**
   * The turn ends, and the bot has handled it (its log line). A turn that took a prompt in and succeeds with no step of the
   * model's (no words, no tool) is one the bot takes for a stuck session and sends the prompt again: give it a step first.
   */
  async endTurn(sessionId: string, how: TurnEnd = 'succeeded', error?: FakeTurnError): Promise<void> {
    const line = `${turnEndedLogLine}${sessionId}`;
    const endedBefore = this.countLogLines(line);
    this.announceTurnEnd(sessionId, how, error);
    await this.waitFor('the bot to handle the end of the turn', () => this.countLogLines(line) > endedBefore);
  }
}
