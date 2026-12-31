/**
 * @description A stand-in for the `opencode` server and CLI in the process-level tests (the Claude ↔ OpenCode
 * fallback flows), the OpenCode twin of the fake `claude` (`jiraE2e/fakeClaude.ts`). It serves ONLY what the bot
 * calls when it adopts a server, starts or resumes a session and sends a prompt — nothing else:
 *
 *   • `GET /global/health` — the liveness + version probe (the bot adopts a healthy server instead of spawning one);
 *   • `GET /global/event` — the one multiplexed SSE stream: a `server.connected` frame, then a heartbeat;
 *   • `GET /config` (also `?directory=`) — the default model and the plugin list (with the bot's compaction plugin,
 *     so the bot does not recreate the folder's instance); `GET /config/providers` — the models and their variants;
 *   • `GET /provider/auth` — OpenAI's three sign-in methods; `GET /provider` — the served providers with their names, all connected
 *     (or, with {@link FakeOpenCodeOptions.store}, those OpenCode's own `auth.json` lists, which `PUT|DELETE /auth/:id` write);
 *   • `GET|POST /mcp?directory=` — the runtime MCP table (the bot registers its `charness` server there);
 *   • `POST /session?directory=`, `GET /session/:id`, `GET /session?directory=`, `GET /session/:id/message` (the prompts it received, as stored user messages),
 *     `GET /session/status`, `GET /question?directory=` (the open questions: none, unless a flow serves some — {@link FakeOpenCodeServer.setServedQuestions}), `PATCH /session/:id`,
 *     `POST /session/:id/abort`, `POST /session/:id/prompt_async`, `POST /session/:id/summarize`,
 *     `POST /experimental/session/:id/background` (the running sub-agents go on in the background; the fake only says yes),
 *     `POST /question/:id/reply` and `POST /question/:id/reject` (accepted and recorded);
 *   • `GET /permission?directory=` (the permission requests a flow serves — {@link FakeOpenCodeServer.setServedPermissions}) and
 *     `POST /permission/:id/reply` (accepted and recorded);
 *   • `POST /instance/dispose`.
 *
 * An answer can be written piece by piece ({@link FakeOpenCodeServer.beginText}, `streamText`, `endText`) the way the real server does
 * it (measured on 1.18.30): the text part is announced empty, its words come only as events, `GET /session/:id/message` holds the part
 * with an EMPTY text until it ends, and its end — one `message.part.updated` — carries it whole. The session's history is then served in
 * the order it happened.
 *
 * A compaction can be played out ({@link FakeOpenCodeServer.setNextSummarize}, {@link FakeOpenCodeServer.emitCompactionSummary}):
 * the summary message the server stores (`message.updated` with `summary: true`, served by `GET /session/:id/message` after
 * the compaction), its text streamed in chunks far enough apart that the bot's output debounce makes each its own tail, and
 * the idle the session goes to after. With a `pluginDir` (the folder the bot's compaction plugin is installed in) every compaction
 * — the bot's `/compact` and the server's own — first runs the plugin's `experimental.session.compacting` hook the way the real
 * server does, and what it pushed into the compaction prompt is kept in {@link FakeOpenCodeServer.pluginContexts}.
 *
 * The skills restore: a flow records the agent's skill calls ({@link FakeOpenCodeServer.recordSkillCall}) and the skills the
 * server offers (`GET /skill`, {@link FakeOpenCodeOptions.skills}); from then on the session's stored history is served in the
 * order it happened, the compaction's own user message included. With {@link FakeOpenCodeOptions.isModelRequestSimulated}, every
 * prompt the bot sends, and the server's own "Continue…" after an overflow compaction ({@link FakeOpenCodeServer.emitCompactionSummary}
 * `isContinued`), is a simulated model request:
 * the list the fork would send (`filterCompacted`: the compaction's user message, the summary, what came after) goes through the
 * plugin's `experimental.chat.messages.transform` hook with a client that asks this server over HTTP, as the real plugin's
 * does, and the restore part it added is kept in {@link FakeOpenCodeServer.modelRequests}.
 * {@link FakeOpenCodeServer.restartPluginInstance} loads the plugin anew, as a restarted server does.
 *
 * What the provider gets is modelled on the fork the bot runs (`appendOnlyModelMessages`, `session/prompt.ts` of the build
 * 0.0.0-custom-202610200827): within one turn the conversion of the messages to the provider's is kept, and at a later step
 * only the messages after the kept ones are converted while the message IDS of the kept ones stay an unchanged prefix — a
 * change of a kept message's content never reaches the provider. A new prompt (a new turn) and a compaction start it over.
 * {@link FakeOpenCodeServer.continueTurn} runs one more step of the same turn.
 *
 * Every request is recorded; one that is none of these is answered `404` AND listed in `unhandled`, so a flow can
 * assert the bot asked for nothing the fake does not model. A prompt is recorded with its text and model, and never
 * answered by itself — a flow decides what the "model" does next: {@link FakeOpenCodeServer.emitUsageLimit} makes the
 * session's turn fail the way a subscription limit does, {@link FakeOpenCodeServer.emitAssistantText} streams the
 * assistant's words. The one thing the fake does by itself is what the real server does to a turn it is told to abort:
 * a session a flow marked busy ({@link FakeOpenCodeServer.emitSessionBusy}) and not yet idle ends its turn with the
 * "Aborted" error and an idle ({@link FakeOpenCodeServer.emitAbortedTurn}).
 *
 * `writeFakeOpenCodeBinary` writes the `opencode` executable the bot shells out to (`opencode models`, `--version`,
 * and — when a flow asks for it — the `opencode serve` the bot spawns once the server is down), and `writeFakeNpm`
 * the `npm` its install step runs. Loopback only; nothing leaves the machine.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type * as openCodeCompactPluginModule from '../../utils/openCodeCompactPlugin';
import { connectBotMcp, type BotMcpConnection, type BotMcpEndpoint } from '../e2e/botMcpCall';
import { installFakeProgram } from '../e2e/installFakeProgram';
import { skillsRestoreHeader } from '../../opencodePlugin/skillsRestoreText';
import { createOpenCodeMessageId } from '../../utils/openCodeMessageId';

/** The repository root, where the built bot lives (`dist/`). */
const repoRoot = path.resolve(__dirname, '..', '..', '..');

/**
 * @description The BUILT compaction plugin module (`dist/utils/openCodeCompactPlugin.js`): what the bot under test installs and
 * names. The plugin's file name carries a hash of its source, and part of that source is the compiled text of the bot's own
 * functions it embeds (the skills restore), so the test runner's copy of the module (`tsx`) names another file than the built
 * bot does — a fake that reported the runner's name would make the bot take its plugin for a missing one. Needs `yarn build`,
 * as every flow does.
 */
export function loadBuiltOpenCodeCompactPlugin(): typeof openCodeCompactPluginModule {
  return require(path.join(repoRoot, 'dist', 'utils', 'openCodeCompactPlugin.js'));
}

/** How often the event stream sends a heartbeat (the bot's stall watchdog allows four missed 10 s beats). */
const heartbeatIntervalMs = 5_000;
const okStatus = 200;
const noContentStatus = 204;
const notFoundStatus = 404;
const jsonContentType = 'application/json';

export interface FakeOpenCodeRequest {
  method: string;
  /** The path without its query string. */
  path: string;
  /** The `?directory=` instance selector, `null` when the request names none. */
  directory: string | null;
  body: unknown;
}

/** The request header by which a named login's own server, a relay to this one (`fakeOpenCodeLogins.ts`), names its login. */
export const fakeOpenCodeLoginHeader = 'x-fake-opencode-login';

/** One `POST /session/:id/prompt_async` the bot sent. */
export interface FakeOpenCodePrompt {
  sessionId: string;
  directory: string | null;
  /** The text parts of the prompt, joined. */
  text: string;
  /** The id the bot named the message with: OpenCode reads messages in its order, whatever order they arrive in. */
  messageId: string | null;
  /** `provider/model` of the prompt's model override, `null` when it names none. */
  model: string | null;
  /** The named login whose own server relayed it ({@link fakeOpenCodeLoginHeader}); `null` when the bot sent it to this server itself. */
  login: string | null;
}

export interface FakeOpenCodeSession {
  id: string;
  directory: string | null;
  title: string | null;
}

/** A moment of a compaction: the summary message stored and announced; the first of its reasoning, or of its text, streamed; all written, not finished. */
export type FakeCompactionStep = 'announced' | 'reasoningStarted' | 'textStarted' | 'written';

/** A compaction summary as the server stores it: there from its announcement on, its text only once it is finished. */
interface StoredSummary {
  messageId: string;
  text: string;
  createdAt: number;
  hasReasoning: boolean;
  isFinished: boolean;
}

/** A compaction summary the fake plays out: the assistant message the server stores with `summary: true` and the text streamed into it. */
export interface FakeCompactionSummary {
  messageId: string;
  /** The summary's text in the pieces the server streams it in; a piece may cut a line, even a marker. */
  chunks: readonly string[];
  /** Milliseconds between two pieces: longer than the bot's output debounce (500 ms), so each piece reaches it as its own tail. */
  chunkGapMs?: number;
  /** What the model thinks before it writes: a reasoning part of the same message, streamed ahead of the text. */
  reasoningChunks?: readonly string[];
  /** Awaited at each {@link FakeCompactionStep}: a flow restarts the bot there, and the server goes on when it is let. */
  onStep?: (step: FakeCompactionStep) => Promise<void>;
}

/** What the fake waits between the pieces of a summary unless a flow says otherwise: past the adapter's 500 ms debounce. */
const defaultSummaryChunkGapMs = 650;

/** A skill the fake server offers on `GET /skill`: its name, the path of its `SKILL.md`, its body. */
export interface FakeOpenCodeSkill {
  name: string;
  location: string;
  content: string;
}

/** One simulated model request of a session: what the bot's plugin added to it, and what the provider got. */
export interface FakeOpenCodeModelRequest {
  sessionId: string;
  /**
   * `prompt`: the first step of a turn the bot's prompt starts; `continuation`: the server's own "Continue…" after its overflow
   * compaction; `toolStep`: a later step of the SAME turn (after a tool call), {@link FakeOpenCodeServer.continueTurn}.
   */
  phase: 'prompt' | 'continuation' | 'toolStep';
  /** The id of the latest summary in the list, `null` before any compaction. */
  summaryId: string | null;
  /** The text of the restore part the plugin added to the list this step, `null` for none. */
  restoreText: string | null;
  /**
   * The restore as the PROVIDER got it this step, `null` for none: what the fork's conversion made of the list, which within a
   * turn reuses what it converted at an earlier step ({@link FakeOpenCodeServer} header) — not necessarily {@link restoreText}.
   */
  providerRestoreText: string | null;
}

/** What the fork's conversion keeps between the steps of one turn (`appendOnlyModelMessages`): the ids it converted, and what it made of them. */
interface ConvertedSnapshot {
  messageIds: string[];
  providerTexts: string[];
}

/** A message of the session's stored history, the shape `GET /session/:id/message` serves. */
interface StoredMessage {
  info: { id: string; sessionID: string; role: 'user' | 'assistant'; summary?: true; finish?: string; parentID?: string; time?: { created: number }; providerID?: string; modelID?: string };
  parts: Array<{ id?: string; type: string; text?: string; time?: { start: number; end?: number }; synthetic?: boolean; tool?: string; state?: { status: string; input: { name: string }; metadata: { name: string; dir: string } } }>;
}

/** The text of the server's own user message after its overflow compaction (the fork's `compaction.ts`). */
const syntheticContinueText = 'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.';

/** The id of the part the bot's plugin adds with the restore (`openCodeCompactPlugin.ts`). */
const skillsRestorePartId = 'prt_charness_skills_restore';

export interface FakeOpenCodeOptions {
  /** What `GET /global/health` and `opencode --version` report. */
  version: string;
  /** Every `provider/model` the server is authenticated for (what `opencode models` lists). */
  models: readonly string[];
  /** The server's default model, `provider/model`. */
  defaultModel: string;
  /** Where the bot's compaction plugin is installed: set, every compaction runs its hook (see the header). */
  pluginDir?: string;
  /** The skills `GET /skill` lists; unset: none. */
  skills?: readonly FakeOpenCodeSkill[];
  /**
   * Every prompt and the server's own continuation is a simulated model request through the plugin's transform (see the
   * header). Off by default: the plugin's own lookups would add requests the other flows do not expect.
   */
  isModelRequestSimulated?: boolean;
  /**
   * Every prompt is announced as the user message the server stores (`message.updated`, role `user`, an ascending id), as the real
   * server does — and the bot counts it as taken in. Off by default: the other flows were written against a server that announced none.
   */
  isUserMessageAnnounced?: boolean;
  /**
   * An aborted turn also stores its step's assistant message with the «Aborted» error (`message.updated`, `info.error`) ahead of the
   * `session.error` and the idle, as the real server does: the turn's newest assistant message, or a new one if it announced none. Off
   * by default: the other flows were written against an abort that reported only the error and the idle.
   */
  isAbortedStepAnnounced?: boolean;
  /**
   * OpenCode's own sign-in store, modelled: `GET /provider`'s `connected` are the providers this `auth.json` lists (plus
   * `alwaysConnected`, a provider that needs no sign-in), `GET /config/providers` serves only theirs, and `PUT|DELETE /auth/:id` write the
   * file the way the real server does. Unset: every provider of {@link models} is connected and `/auth` is not modelled.
   */
  store?: { authFile: string; alwaysConnected?: readonly string[] };
}

/** A provider {@link FakeOpenCodeServer.addCatalogProviders} lists beside the served ones. */
export interface FakeCatalogProvider {
  id: string;
  name: string;
  /** How OpenCode enables it (`env`: a key in one of {@link env}); absent: not said. */
  source?: 'env' | 'config' | 'api' | 'custom';
  env?: readonly string[];
  /**
   * Counted as connected (OpenCode can use it now) without a stored sign-in: also served in `GET /config/providers` (with no model of its
   * own here), before and after a `DELETE /auth/:id` of it — the real server keeps a provider an environment variable enables.
   */
  isConnected?: boolean;
}

/** OpenCode's ChatGPT plugin's sign-in methods, as `GET /provider/auth` lists them. */
const chatGptAuthMethods = [
  { type: 'oauth', label: 'ChatGPT Pro/Plus (browser)' },
  { type: 'oauth', label: 'ChatGPT Pro/Plus (headless)' },
  { type: 'api', label: 'Manually enter API Key' },
];

/** The display names `GET /provider` gives the providers the fake knows; any other provider is named by its id. */
const providerDisplayNames: Readonly<Record<string, string>> = { openai: 'OpenAI', openrouter: 'OpenRouter', google: 'Google', anthropic: 'Anthropic' };

/** What the plugin's `experimental.session.compacting` hook takes and fills, as OpenCode calls it. */
type CompactingHook = (input: { sessionID: string }, output: { context: string[] }) => Promise<void>;

/** The plugin's `experimental.chat.messages.transform` hook, as OpenCode calls it before a model request. */
type TransformHook = (input: object, output: { messages: StoredMessage[] }) => Promise<void>;

/** The slice of the SDK client OpenCode hands a plugin that the bot's plugin uses: the session lookup, `parentID` included. */
interface PluginSessionClient {
  session: { get: (request: { path: { id: string } }) => Promise<{ data: { parentID?: string } }> };
}

/** The file name of the bot's compaction plugin in any version: a content hash after the stem. */
const compactionPluginFileNamePattern = /^charness-compaction-[0-9a-f]{8}\.js$/;

interface PromptBody {
  parts?: Array<{ type?: string; text?: string }>;
  model?: { providerID?: string; modelID?: string };
  /** The id the client names the user message with (the real server stores the message under it). */
  messageID?: string;
}

/** What names an MCP server of one instance directory (none: the server's own). */
function getMcpEndpointKey(directory: string | null, serverName: string): string {
  return JSON.stringify([directory ?? '', serverName]);
}

/** One entry of the registry `GET /question` lists: the question's id, the session that asked it and what it asks. */
export interface FakeServedQuestion {
  id: string;
  sessionID: string;
  questions: ReadonlyArray<{ question: string; header?: string; options: ReadonlyArray<{ label: string }> }>;
}

/** One entry of the registry `GET /permission` lists. */
export interface FakeServedPermission {
  id: string;
  sessionID: string;
}

export class FakeOpenCodeServer {
  readonly requests: FakeOpenCodeRequest[] = [];
  readonly unhandled: FakeOpenCodeRequest[] = [];
  readonly prompts: FakeOpenCodePrompt[] = [];
  readonly sessions = new Map<string, FakeOpenCodeSession>();
  /** What the bot's compaction plugin pushed into the prompt of each compaction, oldest first (only with `pluginDir`). */
  readonly pluginContexts: Array<{ sessionId: string; context: string[] }> = [];
  /** Every simulated model request, oldest first (only with `pluginDir`): what the plugin's transform added (see the header). */
  readonly modelRequests: FakeOpenCodeModelRequest[] = [];
  /** What the plugin wrote to the server log (`client.app.log`), oldest first. */
  readonly pluginLogs: string[] = [];
  /**
   * A restore of the skills OpenCode adds ITSELF after a compaction — no build does today (measured), a later one may: set, every
   * compaction's own user message carries this text as a synthetic part, beside the one the bot's plugin adds.
   */
  ownSkillsRestoreText: string | null = null;
  /** The sessions' stored history in the order it happened, once a flow recorded a skill call in them. */
  private readonly timelines = new Map<string, StoredMessage[]>();
  /** The sessions a flow recorded a skill call or an answer in: their history is served from {@link timelines}. */
  private readonly sessionsServedInOrder = new Set<string>();
  /** Per session, what the current turn's conversion kept (see the header); none at a turn's start or after a compaction. */
  private readonly convertedSnapshots = new Map<string, ConvertedSnapshot>();
  /** Bumped by {@link restartPluginInstance}: the plugin module is imported anew under another URL. */
  private pluginGeneration = 0;
  private url = '';
  /** The sub-agent (Task) sessions of {@link addChildSession}, by id → the parent's: what the session lookup a plugin gets answers with. */
  private readonly childParents = new Map<string, string>();
  /** Per instance directory, the MCP servers registered with `POST /mcp`. */
  readonly mcpRegistrations = new Map<string, string[]>();
  /** Per instance directory and server name, where that server listens: what {@link callMcpTool} calls. */
  private readonly mcpEndpoints = new Map<string, BotMcpEndpoint>();
  /** The one client the server keeps per MCP server it called, by the endpoint it was opened for; a new registration opens a new one. */
  private readonly mcpConnections = new Map<BotMcpEndpoint, Promise<BotMcpConnection>>();
  private readonly server: http.Server;
  private readonly eventStreams = new Set<http.ServerResponse>();
  /** The sessions a flow marked busy and has not let go idle: the turns an abort ends. */
  private readonly runningTurns = new Set<string>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private sessionCounter = 0;
  /** The compaction summaries each session's server stored, oldest first: what `GET /session/:id/message` adds after the prompts. */
  private readonly storedSummaries = new Map<string, StoredSummary[]>();
  /** Per session, the newest user message a prompt stored: what a step that begins now reads. */
  private readonly newestUserMessageIds = new Map<string, string>();
  /**
   * Each assistant message's `parentID`, fixed when the message is first announced (the newest user message then), as the real server
   * sets it when its step begins: a message streaming on after a later prompt keeps the parent its step read.
   */
  private readonly assistantMessageParentIds = new Map<string, string>();
  /** Per session, the newest assistant message announced: the step an abort ends ({@link FakeOpenCodeOptions.isAbortedStepAnnounced}). */
  private readonly newestAssistantMessageIds = new Map<string, string>();
  /** The summary the NEXT `POST /session/:id/summarize` plays out before it answers; none: it answers at once. */
  private nextSummarize: FakeCompactionSummary | null = null;
  /** The open questions `GET /question` lists: the server's own registry, which a flow fills to make a question still open there. */
  private servedQuestions: FakeServedQuestion[] = [];
  /** The permission requests `GET /permission` lists. */
  private servedPermissions: FakeServedPermission[] = [];
  /** By part id, what was written so far of the texts that are not over ({@link beginText}). */
  private readonly openTexts = new Map<string, string>();
  /** While set, a prompt is taken and stored, and the bot never hears so. */
  isPromptAnswerWithheld = false;
  /** The requests a flow holds: each is let go (or refused) by the first request that matches it, once. */
  private readonly requestHolds: Array<{ method: string; pathPattern: RegExp; outcome: Promise<number | null> }> = [];

  /** What the server refuses until the flow mends it ({@link failRequests}). */
  private readonly requestFailures = new Set<{ method: string; pathPattern: RegExp; status: number }>();

  constructor(private readonly options: FakeOpenCodeOptions) {
    this.server = http.createServer((request, response) => {
      this.handle(request, response).catch((error: Error) => {
        response.statusCode = 500;
        response.end(error.message);
      });
    });
  }

  /** @description Listen on `port` (loopback); resolves the server's URL. */
  async start(port: number): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.heartbeatTimer = setInterval(() => this.broadcast({ type: 'server.heartbeat', properties: {} }), heartbeatIntervalMs);
    this.url = `http://127.0.0.1:${port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    const connections = await Promise.allSettled(this.mcpConnections.values());
    await Promise.allSettled(connections.map((connection) => (connection.status === 'fulfilled' ? connection.value.close() : undefined)));
    this.mcpConnections.clear();
    for (const stream of this.eventStreams) stream.end();
    this.eventStreams.clear();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /**
   * @description Hold the response to the NEXT request with this method whose path matches `pathPattern`, until `outcome`
   * settles: a status code answers the request with that error (it fails the way a refused or broken call does), `null`
   * lets it through as the fake would have answered it at once. Once per call; the request is recorded on arrival.
   */
  holdNextRequest(method: string, pathPattern: RegExp, outcome: Promise<number | null>): void {
    this.requestHolds.push({ method, pathPattern, outcome });
  }

  /**
   * @description Refuse EVERY request with this method whose path matches `pathPattern`, whoever in the bot asks, until the returned
   * function is called. For a state of the server; {@link holdNextRequest} is for one certain request.
   */
  failRequests(method: string, pathPattern: RegExp, status: number): () => void {
    const failure = { method, pathPattern, status };
    this.requestFailures.add(failure);
    return () => { this.requestFailures.delete(failure); };
  }

  /**
   * @description What `GET /question` answers from now on: the questions the server holds open (the real one lists them until they are
   * replied to or rejected; the fake does not track that, so a flow that wants the registry to change says so with another call).
   */
  setServedQuestions(entries: readonly FakeServedQuestion[]): void {
    this.servedQuestions = [...entries];
  }

  /** @description What `GET /permission` answers from now on. */
  setServedPermissions(entries: readonly FakeServedPermission[]): void {
    this.servedPermissions = [...entries];
  }

  /** @description Requests with this method and path, in arrival order. */
  listRequests(method: string, requestPath: string): FakeOpenCodeRequest[] {
    return this.requests.filter((request) => request.method === method && request.path === requestPath);
  }

  /**
   * @description Make the session's turn fail the way a subscription limit does: a `session.error` on the event
   * stream whose text names the window and its reset (an ISO instant, which the bot reads as the reset).
   */
  emitUsageLimit(sessionId: string, resetsAtIso: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`no such fake OpenCode session: ${sessionId}`);
    const message = `You've hit your usage limit · resets ${resetsAtIso}`;
    this.broadcast({ type: 'session.error', properties: { sessionID: sessionId, error: { name: 'APIError', data: { message, statusCode: 429, isRetryable: false } } } }, session.directory);
  }

  /**
   * @description OpenCode retrying the provider by itself: the `session.status` of type `retry` it emits between attempts
   * (`message` is the provider's error message, `next` the epoch ms of the next attempt).
   */
  emitProviderRetry(sessionId: string, retry: { attempt: number; message: string; next: number }): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`no such fake OpenCode session: ${sessionId}`);
    this.broadcast({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'retry', ...retry } } }, session.directory);
  }

  /** @description The session done with its turn: the `session.status` of type `idle` and the `session.idle` OpenCode emits. */
  emitSessionIdle(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`no such fake OpenCode session: ${sessionId}`);
    this.runningTurns.delete(sessionId);
    this.broadcast({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } }, session.directory);
    this.broadcast({ type: 'session.idle', properties: { sessionID: sessionId } }, session.directory);
  }

  /** @description The session working on a turn: the `session.status` of type `busy` OpenCode emits as a turn starts. */
  emitSessionBusy(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`no such fake OpenCode session: ${sessionId}`);
    this.runningTurns.add(sessionId);
    this.broadcast({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'busy' } } }, session.directory);
  }

  /**
   * @description The assistant answering: its message (`message.updated`, which is what tells the bot the turn genuinely
   * started) and the text streamed into it (`message.part.delta`, field `text`).
   */
  emitAssistantText(sessionId: string, messageId: string, text: string): void {
    const session = this.getSessionOrThrow(sessionId);
    this.broadcastAssistantMessage(sessionId, messageId, session.directory);
    this.broadcast({ type: 'message.part.delta', properties: { sessionID: sessionId, messageID: messageId, partID: `${messageId}_text`, field: 'text', delta: text } }, session.directory);
  }

  private broadcastTextPart(sessionId: string, messageId: string, partId: string, part: StoredMessage['parts'][number]): void {
    const { directory } = this.getSessionOrThrow(sessionId);
    this.broadcast({ type: 'message.part.updated', properties: { part: { ...part, id: partId, messageID: messageId, sessionID: sessionId } } }, directory);
  }

  /** @description The assistant beginning a text of its message: stored, and announced, with no words yet (see the header). `model`: which one writes it. */
  beginText(sessionId: string, messageId: string, partId: string, model?: { providerID: string; modelID: string }): void {
    const { directory } = this.getSessionOrThrow(sessionId);
    this.sessionsServedInOrder.add(sessionId);
    this.broadcastAssistantMessage(sessionId, messageId, directory);
    const part = { id: partId, type: 'text', text: '', time: { start: Date.now() } };
    const stored = this.timelines.get(sessionId)?.find((message) => message.info.id === messageId);
    if (stored) stored.parts.push(part);
    else this.pushStoredMessage(sessionId, { info: { id: messageId, sessionID: sessionId, role: 'assistant', time: { created: Date.now() }, ...model }, parts: [part] });
    this.openTexts.set(partId, '');
    this.broadcastTextPart(sessionId, messageId, partId, part);
  }

  /** @description More words of a text that {@link beginText} began: told on the event stream only. */
  streamText(sessionId: string, messageId: string, partId: string, text: string): void {
    const { directory } = this.getSessionOrThrow(sessionId);
    this.openTexts.set(partId, (this.openTexts.get(partId) ?? '') + text);
    this.broadcast({ type: 'message.part.delta', properties: { sessionID: sessionId, messageID: messageId, partID: partId, field: 'text', delta: text } }, directory);
  }

  /** @description A text is over: stored whole and told whole; with `finish` its message is over too. */
  endText(sessionId: string, messageId: string, partId: string, finish?: 'stop' | 'tool-calls'): void {
    const { directory } = this.getSessionOrThrow(sessionId);
    const message = this.timelines.get(sessionId)?.find((candidate) => candidate.info.id === messageId);
    const part = message?.parts.find((candidate) => candidate.id === partId);
    if (!message || !part) throw new Error(`no text ${partId} was begun in ${messageId}`);
    Object.assign(part, { text: this.openTexts.get(partId) ?? '', time: { start: part.time?.start ?? 0, end: Date.now() } });
    this.openTexts.delete(partId);
    this.broadcastTextPart(sessionId, messageId, partId, part);
    if (finish === undefined) return;
    message.info.finish = finish;
    this.broadcast({ type: 'message.updated', properties: { info: message.info } }, directory);
  }

  /**
   * @description The assistant THINKING: a reasoning part of its message (`message.part.updated` names the part's type) and the
   * chain-of-thought text streamed into it (`message.part.delta`, field `text`) — the bot's thinking frame.
   */
  emitReasoningText(sessionId: string, messageId: string, text: string): void {
    const session = this.getSessionOrThrow(sessionId);
    const partId = `${messageId}_reasoning`;
    this.broadcastAssistantMessage(sessionId, messageId, session.directory);
    this.broadcast({ type: 'message.part.updated', properties: { part: { id: partId, messageID: messageId, sessionID: sessionId, type: 'reasoning' } } }, session.directory);
    this.broadcast({ type: 'message.part.delta', properties: { sessionID: sessionId, messageID: messageId, partID: partId, field: 'text', delta: text } }, session.directory);
  }

  /**
   * @description A tool call of the assistant at one stage of its life (`message.part.updated` for a `tool` part with its
   * `state`): `pending`, `running` and `completed` give the bot's transient «🔄 / 🔧 / ✅» status line, `task` (the delegation
   * tool) opens the sub-agent status message. `title` is what the state shows; `description` rides in the input, where the
   * delegation's title is also read from.
   */
  emitToolPart(
    sessionId: string,
    messageId: string,
    tool: string,
    state: { status: 'pending' | 'running' | 'completed' | 'error'; title?: string; error?: string; input?: Record<string, unknown> },
  ): void {
    const session = this.getSessionOrThrow(sessionId);
    this.broadcastAssistantMessage(sessionId, messageId, session.directory);
    this.broadcast({ type: 'message.part.updated', properties: { part: { id: `${messageId}_${tool}`, messageID: messageId, sessionID: sessionId, type: 'tool', tool, state } } }, session.directory);
  }

  /**
   * @description The step whose assistant message is `messageId` ends after its tool calls, as the real server says it before the next
   * step begins: the text of the next step is a message of its own for the bot.
   */
  emitToolStepFinished(sessionId: string, messageId: string): void {
    const session = this.getSessionOrThrow(sessionId);
    this.broadcast({ type: 'message.updated', properties: { info: { id: messageId, sessionID: sessionId, role: 'assistant', finish: 'tool-calls' } } }, session.directory);
  }

  /**
   * @description The agent of `sessionId` calls `toolName` of the MCP server `serverName` the bot registered for the session's folder:
   * a real call, with the url and headers of that registration, over the one client the server keeps for it: calls made together leave
   * in their order. The parts of the call are the flow's own ({@link emitToolPart}).
   */
  async callMcpTool(sessionId: string, serverName: string, toolName: string, args: Record<string, unknown>): Promise<string> {
    const { directory } = this.getSessionOrThrow(sessionId);
    const endpoint = this.mcpEndpoints.get(getMcpEndpointKey(directory, serverName));
    if (!endpoint) throw new Error(`no MCP server «${serverName}» is registered for ${directory}`);
    let connecting = this.mcpConnections.get(endpoint);
    if (!connecting) {
      connecting = connectBotMcp(endpoint, 'fake-opencode');
      this.mcpConnections.set(endpoint, connecting);
    }
    const connection = await connecting;
    return connection.callTool(toolName, args);
  }

  /**
   * @description The next `POST /session/:id/summarize` (the bot's `/compact`, the idle compaction) plays `summary` out —
   * the way the real server compacts while the call is open — and only then answers.
   */
  setNextSummarize(summary: FakeCompactionSummary): void {
    this.nextSummarize = summary;
  }

  /**
   * @description A compaction summary written by the server: the busy status, the summary message announced
   * (`message.updated` with `summary: true`, before its text streams), the text in chunks, the message finished, the
   * session idle. With no `POST /summarize` open this is the server's OWN compaction (a context overflow). The stored
   * message is what `GET /session/:id/message` returns afterwards. `beforeIdle` runs after the summary message is finished and
   * before the idle: the server goes on with the turn after compacting (a flow streams the agent's next words there).
   * `isFinishDropped` loses the finishing `message.updated` of the summary message, as an event stream may (the adapter keeps
   * a safety net for a dropped `finish`): nothing then ends the summary's text before the next message's. The compaction's end is
   * announced with `session.compacted` (after the "Continue…" message, before the turn goes on); the bot counts it as the server's
   * own only when it has no compaction of its own open.
   * Resolves when the last piece and the idle are out.
   */
  async emitCompactionSummary(sessionId: string, summary: FakeCompactionSummary, options: { beforeIdle?: () => Promise<void>; isFinishDropped?: boolean; isContinued?: boolean } = {}): Promise<void> {
    const session = this.getSessionOrThrow(sessionId);
    const compactionUserId = `${summary.messageId}_compaction`;
    // A compaction starts the conversion over (the fork resets its snapshot for it).
    this.convertedSnapshots.delete(sessionId);
    const ownRestoreParts = this.ownSkillsRestoreText === null ? [] : [{ id: `${compactionUserId}_own_restore`, type: 'text', text: this.ownSkillsRestoreText, synthetic: true }];
    this.pushStoredMessage(sessionId, { info: { id: compactionUserId, sessionID: sessionId, role: 'user' }, parts: [{ type: 'compaction' }, ...ownRestoreParts] });
    await this.runCompactionPlugin(sessionId);
    const gapMs = summary.chunkGapMs ?? defaultSummaryChunkGapMs;
    this.runningTurns.add(sessionId);
    this.broadcast({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'busy' } } }, session.directory);
    const stored: StoredSummary = { messageId: summary.messageId, text: '', createdAt: Date.now(), hasReasoning: summary.reasoningChunks !== undefined, isFinished: false };
    this.storedSummaries.set(sessionId, [...(this.storedSummaries.get(sessionId) ?? []), stored]);
    const info = { id: summary.messageId, sessionID: sessionId, role: 'assistant', summary: true, time: { created: stored.createdAt } };
    this.broadcast({ type: 'message.updated', properties: { info } }, session.directory);
    await summary.onStep?.('announced');
    const streamPart = async (partType: 'reasoning' | 'text', chunks: readonly string[], startedStep: FakeCompactionStep): Promise<void> => {
      const partId = `${summary.messageId}_${partType}`;
      if (partType === 'reasoning') this.broadcast({ type: 'message.part.updated', properties: { part: { id: partId, messageID: summary.messageId, sessionID: sessionId, type: partType } } }, session.directory);
      for (const [index, chunk] of chunks.entries()) {
        this.broadcast({ type: 'message.part.delta', properties: { sessionID: sessionId, messageID: summary.messageId, partID: partId, field: 'text', delta: chunk } }, session.directory);
        if (index === 0) await summary.onStep?.(startedStep);
        if (index < chunks.length - 1) await new Promise<void>((resolve) => setTimeout(resolve, gapMs));
      }
    };
    await streamPart('reasoning', summary.reasoningChunks ?? [], 'reasoningStarted');
    await streamPart('text', summary.chunks, 'textStarted');
    await summary.onStep?.('written');
    Object.assign(stored, { text: summary.chunks.join(''), isFinished: true });
    this.pushStoredMessage(sessionId, { info: { id: summary.messageId, sessionID: sessionId, role: 'assistant', summary: true, finish: 'stop', parentID: compactionUserId }, parts: [{ type: 'text', text: summary.chunks.join('') }] });
    await new Promise<void>((resolve) => setTimeout(resolve, gapMs));
    if (!options.isFinishDropped) this.broadcast({ type: 'message.updated', properties: { info: { ...info, finish: 'stop' } } }, session.directory);
    // An overflow compaction goes on by itself: the server's own "Continue…" message and the model request that answers it.
    if (options.isContinued) {
      this.pushStoredMessage(sessionId, { info: { id: `${summary.messageId}_continue`, sessionID: sessionId, role: 'user' }, parts: [{ type: 'text', text: syntheticContinueText, synthetic: true }] });
    }
    // The server announces the finished compaction — a bot-issued one too — before the turn goes on.
    this.broadcast({ type: 'session.compacted', properties: { sessionID: sessionId } }, session.directory);
    if (options.isContinued) await this.simulateModelRequest(sessionId, 'continuation');
    await options.beforeIdle?.();
    this.emitSessionIdle(sessionId);
  }

  /**
   * @description The agent loading a skill with the `skill` tool: the completed call stored in the session's history (with the
   * name and folder the real tool records) and announced on the event stream. From then on the history is served in order.
   */
  recordSkillCall(sessionId: string, name: string, dir: string): void {
    const session = this.getSessionOrThrow(sessionId);
    this.sessionsServedInOrder.add(sessionId);
    const messageId = `msg_skill_${this.requests.length}_${name}`;
    const state = { status: 'completed', input: { name }, metadata: { name, dir } };
    this.pushStoredMessage(sessionId, { info: { id: messageId, sessionID: sessionId, role: 'assistant', finish: 'tool-calls' }, parts: [{ id: `${messageId}_skill`, type: 'tool', tool: 'skill', state }] });
    this.broadcastAssistantMessage(sessionId, messageId, session.directory);
    this.broadcast({ type: 'message.part.updated', properties: { part: { id: `${messageId}_skill`, messageID: messageId, sessionID: sessionId, type: 'tool', tool: 'skill', state: { status: 'completed', title: `Loaded skill: ${name}`, input: { name } } } } }, session.directory);
  }

  /**
   * @description One more step of the session's CURRENT turn — the model called a tool and is asked again — with nothing new
   * from the person: what the conversion kept at the turn's earlier steps is reused. Resolves the step's model request.
   */
  async continueTurn(sessionId: string): Promise<FakeOpenCodeModelRequest> {
    const requestsBefore = this.modelRequests.length;
    await this.simulateModelRequest(sessionId, 'toolStep');
    const request = this.modelRequests[requestsBefore];
    if (!request) throw new Error('no model request was simulated: the fake needs a plugin folder and `isModelRequestSimulated`');
    return request;
  }

  /** @description A restarted server: the next model request loads the plugin anew, with nothing kept from before. */
  restartPluginInstance(): void {
    this.pluginGeneration += 1;
  }

  private pushStoredMessage(sessionId: string, message: StoredMessage): void {
    this.timelines.set(sessionId, [...(this.timelines.get(sessionId) ?? []), message]);
  }

  /**
   * The list the fork sends the model (`filterCompacted`): after a compaction the compaction's own user message, the summary
   * and what came after it; before one, the whole history. A copy: the plugin's transform changes it in place.
   */
  private buildModelList(sessionId: string): StoredMessage[] {
    const timeline = this.timelines.get(sessionId) ?? [];
    const summaryIndex = timeline.map((message) => message.info.summary === true).lastIndexOf(true);
    if (summaryIndex < 0) return structuredClone(timeline);
    const summary = timeline[summaryIndex];
    const compactionUser = timeline.find((message) => message.info.id === summary.info.parentID);
    return structuredClone([...(compactionUser ? [compactionUser] : []), ...timeline.slice(summaryIndex)]);
  }

  /** The client OpenCode hands a plugin, as far as the bot's plugin uses it: every lookup asks THIS server over HTTP. */
  private buildPluginClient(directory: string | null): object {
    const query = directory === null ? '' : `?directory=${encodeURIComponent(directory)}`;
    const get = async (requestPath: string): Promise<{ data: unknown }> => {
      const response = await fetch(`${this.url}${requestPath}${query}`);
      if (!response.ok) throw new Error(`the fake OpenCode answered ${response.status}`);
      return { data: await response.json() };
    };
    return {
      session: {
        get: async ({ path: { id } }: { path: { id: string } }) => ({ data: { parentID: this.childParents.get(id) } }),
        messages: async ({ path: { id } }: { path: { id: string } }) => get(`/session/${id}/message`),
      },
      _client: { get: async ({ url }: { url: string }) => get(url) },
      app: { log: async ({ body }: { body: { message: string } }) => { this.pluginLogs.push(body.message); return { data: true }; } },
    };
  }

  /**
   * A model request of the session: the list goes through the plugin's `experimental.chat.messages.transform` hook, and the
   * restore part it added is recorded in {@link modelRequests}. Without a plugin folder nothing is simulated.
   */
  private async simulateModelRequest(sessionId: string, phase: FakeOpenCodeModelRequest['phase']): Promise<void> {
    const { pluginDir, isModelRequestSimulated } = this.options;
    if (!pluginDir || isModelRequestSimulated !== true) return;
    const fileName = fs.readdirSync(pluginDir).find((name) => compactionPluginFileNamePattern.test(name));
    if (!fileName) throw new Error(`no compaction plugin is installed in ${pluginDir}`);
    const pluginUrl = `${pathToFileURL(path.join(pluginDir, fileName)).href}?generation=${this.pluginGeneration}`;
    const pluginModule: { default: { server: (context: { client: object }) => Promise<Record<string, TransformHook>> } } = await import(pluginUrl);
    const hooks = await pluginModule.default.server({ client: this.buildPluginClient(this.getSessionOrThrow(sessionId).directory) });
    const messages = this.buildModelList(sessionId);
    await hooks['experimental.chat.messages.transform']({}, { messages });
    const restoreParts = messages.flatMap((message) => message.parts.filter((part) => part.id === skillsRestorePartId));
    const summaryId = messages.find((message) => message.info.summary === true)?.info.id ?? null;
    const providerText = this.convertForProvider(sessionId, messages).find((text) => text.includes(skillsRestoreHeader));
    const providerRestoreText = providerText === undefined ? null : providerText.slice(providerText.indexOf(skillsRestoreHeader));
    this.modelRequests.push({ sessionId, phase, summaryId, restoreText: restoreParts[0]?.text ?? null, providerRestoreText });
  }

  /**
   * The fork's conversion of the list for the provider (`appendOnlyModelMessages`): the texts of each message's text parts,
   * synthetic ones included; when the turn's kept conversion covers an unchanged prefix of the message IDS, its texts are
   * reused for that prefix and only the rest is converted.
   */
  private convertForProvider(sessionId: string, messages: readonly StoredMessage[]): string[] {
    const messageIds = messages.map((message) => message.info.id);
    const kept = this.convertedSnapshots.get(sessionId);
    const isAppend = kept !== undefined && kept.messageIds.length <= messageIds.length && kept.messageIds.every((id, index) => messageIds[index] === id);
    const convert = (message: StoredMessage): string => message.parts.flatMap((part) => (part.type === 'text' && part.text ? [part.text] : [])).join('\n');
    const providerTexts = isAppend ? [...kept.providerTexts, ...messages.slice(kept.messageIds.length).map(convert)] : messages.map(convert);
    this.convertedSnapshots.set(sessionId, { messageIds, providerTexts });
    return providerTexts;
  }

  /**
   * @description A sub-agent (Task) session of `parentSessionId` (a session of the topic, or itself a sub-agent's): it has an id of its own and `parentID` set, as the server
   * serves it to `client.session.get`; nothing is announced on the event stream and nothing is stored for it.
   */
  addChildSession(parentSessionId: string): string {
    if (!this.childParents.has(parentSessionId)) this.getSessionOrThrow(parentSessionId);
    this.sessionCounter += 1;
    const childId = `ses_fakechild${this.sessionCounter}`;
    this.childParents.set(childId, parentSessionId);
    return childId;
  }

  /**
   * @description The server compacting `sessionId` on its own — a sub-agent's, say: the plugin's hook runs for it as it would
   * before a compaction, and what it pushed into the prompt is returned. No summary is played out.
   */
  async runCompactionPluginFor(sessionId: string): Promise<string[]> {
    await this.runCompactionPlugin(sessionId);
    return this.pluginContexts.at(-1)?.context ?? [];
  }

  /**
   * OpenCode runs the plugins' `experimental.session.compacting` hook before EVERY compaction, manual and overflow, and
   * appends what they push to the compaction prompt: the plugin file the bot installed is imported and called the same way.
   */
  private async runCompactionPlugin(sessionId: string): Promise<void> {
    const { pluginDir } = this.options;
    if (!pluginDir) return;
    const fileName = fs.readdirSync(pluginDir).find((name) => compactionPluginFileNamePattern.test(name));
    if (!fileName) throw new Error(`no compaction plugin is installed in ${pluginDir}`);
    const pluginModule: { default: { server: (context: { client: PluginSessionClient }) => Promise<Record<string, CompactingHook>> } } = await import(pathToFileURL(path.join(pluginDir, fileName)).href);
    const client: PluginSessionClient = { session: { get: async ({ path: { id } }) => ({ data: { parentID: this.childParents.get(id) } }) } };
    const hooks = await pluginModule.default.server({ client });
    const output = { context: [] as string[] };
    await hooks['experimental.session.compacting']({ sessionID: sessionId }, output);
    this.pluginContexts.push({ sessionId, context: output.context });
  }

  private getSessionOrThrow(sessionId: string): FakeOpenCodeSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`no such fake OpenCode session: ${sessionId}`);
    return session;
  }

  /** The assistant message the parts below belong to (`message.updated`: what tells the bot the turn genuinely started). */
  private broadcastAssistantMessage(sessionId: string, messageId: string, directory: string | null): void {
    const newestUserMessageId = this.newestUserMessageIds.get(sessionId);
    if (!this.assistantMessageParentIds.has(messageId) && newestUserMessageId !== undefined) this.assistantMessageParentIds.set(messageId, newestUserMessageId);
    const parentId = this.assistantMessageParentIds.get(messageId);
    this.newestAssistantMessageIds.set(sessionId, messageId);
    this.broadcast({ type: 'message.updated', properties: { info: { id: messageId, sessionID: sessionId, role: 'assistant', time: { created: Date.now() }, ...(parentId === undefined ? {} : { parentID: parentId }) } } }, directory);
  }

  /**
   * @description The agent putting a question to the user (`question.asked`): the turn blocks on it until the bot
   * replies to or rejects `requestId`.
   */
  emitQuestionAsked(sessionId: string, requestId: string, questions: ReadonlyArray<{ question: string; header?: string; options: ReadonlyArray<{ label: string; description?: string }> }>): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`no such fake OpenCode session: ${sessionId}`);
    this.broadcast({ type: 'question.asked', properties: { id: requestId, sessionID: sessionId, questions } }, session.directory);
  }

  /** @description The agent asking for a permission (`permission.asked`): the turn waits until the bot replies to `requestId`. */
  emitPermissionAsked(sessionId: string, requestId: string, directory: string | null = this.sessions.get(sessionId)?.directory ?? null): void {
    this.broadcast({ type: 'permission.asked', properties: { id: requestId, sessionID: sessionId, permission: 'bash', patterns: ['ls'] } }, directory);
  }

  /**
   * @description Words of a sub-agent's session `childSessionId` ({@link addChildSession}): its events name only its own session and the
   * folder, as the real server's do.
   */
  emitChildText(childSessionId: string, directory: string, text: string): void {
    this.broadcast({ type: 'message.part.delta', properties: { sessionID: childSessionId, messageID: `msg_${childSessionId}`, partID: `prt_${childSessionId}`, field: 'text', delta: text } }, directory);
  }

  /** @description The sub-agent of `childSessionId` starts to work, or is done ({@link addChildSession}): the turn that called it waits for it meanwhile. */
  emitChildStatus(childSessionId: string, directory: string, type: 'busy' | 'idle'): void {
    this.broadcast({ type: 'session.status', properties: { sessionID: childSessionId, status: { type } } }, directory);
  }

  /**
   * @description A turn ended by `POST /session/:id/abort` the way the real server ends it: the `session.error` whose
   * message is the bare "Aborted", then the idle — with {@link FakeOpenCodeOptions.isAbortedStepAnnounced}, first the aborted step's
   * assistant message carrying the same error.
   */
  emitAbortedTurn(sessionId: string): void {
    const abortedError = { name: 'MessageAbortedError', data: { message: 'Aborted' } };
    if (this.options.isAbortedStepAnnounced === true) {
      this.emitFailedAssistantMessage(sessionId, this.newestAssistantMessageIds.get(sessionId) ?? `msg_aborted_${sessionId}_${Date.now()}`, abortedError);
    }
    this.emitSessionError(sessionId, abortedError);
    this.emitSessionIdle(sessionId);
  }

  /**
   * @description A `session.error` carrying `error` as OpenCode relays it (`{ name: 'APIError', data: { message,
   * statusCode, responseHeaders, responseBody, … } }`), for the session `sessionId` — which may be one the fake never
   * created (a sub-agent's child session, a foreign session in the same folder): `directory` names its folder then.
   */
  emitSessionError(sessionId: string, error: Record<string, unknown>, directory: string | null = this.sessions.get(sessionId)?.directory ?? null): void {
    this.broadcast({ type: 'session.error', properties: { sessionID: sessionId, error } }, directory);
  }

  /**
   * @description The turn's assistant message stored with its failure: the `message.updated` whose `info.error` is
   * `error` — what OpenCode publishes beside (before or after) the `session.error` of the same failure, and alone for a
   * failed compaction.
   */
  emitFailedAssistantMessage(sessionId: string, messageId: string, error: Record<string, unknown>): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`no such fake OpenCode session: ${sessionId}`);
    this.broadcast({ type: 'message.updated', properties: { info: { id: messageId, sessionID: sessionId, role: 'assistant', error, time: { created: Date.now() } } } }, session.directory);
  }

  /**
   * @description A sub-agent's child session appearing: the `session.updated` whose `info.parentID` names the parent —
   * how OpenCode tells the bot a session's lineage. The child is not added to {@link sessions}: the bot never created it.
   */
  emitChildSession(parentSessionId: string, childSessionId: string): void {
    const parent = this.sessions.get(parentSessionId);
    if (!parent) throw new Error(`no such fake OpenCode session: ${parentSessionId}`);
    this.childParents.set(childSessionId, parentSessionId);
    this.broadcast({ type: 'session.updated', properties: { info: { id: childSessionId, parentID: parentSessionId, title: 'sub-agent' } } }, parent.directory);
  }

  private broadcast(payload: { type: string; properties: Record<string, unknown> }, directory: string | null = null): void {
    const frame = `data: ${JSON.stringify(directory === null ? { payload } : { directory, payload })}\n\n`;
    for (const stream of this.eventStreams) stream.write(frame);
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const method = request.method ?? 'GET';
    const record: FakeOpenCodeRequest = { method, path: url.pathname, directory: url.searchParams.get('directory'), body: await readJsonBody(request) };
    this.requests.push(record);
    const reply = (body: unknown, status = okStatus): void => {
      response.writeHead(status, { 'content-type': jsonContentType });
      response.end(JSON.stringify(body));
    };
    const failure = [...this.requestFailures].find((candidate) => candidate.method === method && candidate.pathPattern.test(record.path));
    if (failure !== undefined) return reply({ error: `the fake OpenCode refuses ${method} ${record.path} (a flow broke it)` }, failure.status);
    const holdIndex = this.requestHolds.findIndex((hold) => hold.method === method && hold.pathPattern.test(record.path));
    if (holdIndex !== -1) {
      const [hold] = this.requestHolds.splice(holdIndex, 1);
      const refusalStatus = await hold.outcome;
      if (refusalStatus !== null) return reply({ error: `the fake OpenCode refused ${method} ${record.path} (a flow held it and failed it)` }, refusalStatus);
    }
    const sessionMatch = /^\/session\/([^/]+)(\/[a-z_]+)?$/.exec(record.path);

    if (method === 'GET' && record.path === '/global/health') return reply({ healthy: true, version: this.options.version });
    if (method === 'GET' && record.path === '/global/event') return this.openEventStream(response);
    if (method === 'GET' && record.path === '/config') return reply(this.buildConfig());
    if (method === 'GET' && record.path === '/config/providers') return reply(this.buildProviders());
    if (method === 'GET' && record.path === '/provider/auth') return reply({ openai: chatGptAuthMethods, ...Object.fromEntries(this.extraAuthMethods) });
    if (method === 'GET' && record.path === '/provider') return reply(this.buildProviderCatalog());
    const authMatch = this.options.store && (method === 'PUT' || method === 'DELETE') ? /^\/auth\/([^/]+)$/.exec(record.path) : null;
    if (authMatch) return reply(this.writeStoreAuth(decodeURIComponent(authMatch[1]), method === 'PUT' ? record.body : null));
    if (method === 'GET' && record.path === '/mcp') return reply(this.buildMcpStatus(record.directory));
    if (method === 'POST' && record.path === '/mcp') return reply(this.registerMcp(record));
    if (method === 'GET' && record.path === '/question') return reply(this.servedQuestions);
    if (method === 'GET' && record.path === '/permission') return reply(this.servedPermissions);
    if (method === 'POST' && /^\/permission\/[^/]+\/reply$/.test(record.path)) return reply(true);
    if (method === 'GET' && record.path === '/skill') return reply(this.options.skills ?? []);
    if (method === 'GET' && record.path === '/session/status') return reply(Object.fromEntries(this.listCompactingSessionIds().map((id) => [id, { type: 'busy' }])));
    if (method === 'GET' && record.path === '/session') return reply([...this.sessions.values()].filter((session) => session.directory === record.directory).map(toApiSession));
    if (method === 'POST' && record.path === '/session') return reply(toApiSession(this.createSession(record)));
    if (method === 'POST' && record.path === '/instance/dispose') return reply(true);
    if (method === 'POST' && /^\/experimental\/session\/[^/]+\/background$/.test(record.path)) return reply(true);
    if (method === 'POST' && /^\/question\/[^/]+\/(reply|reject)$/.test(record.path)) return reply(true);
    if (sessionMatch) {
      const session = this.sessions.get(sessionMatch[1]);
      const action = sessionMatch[2] ?? '';
      if (session && method === 'GET' && action === '') return reply(toApiSession(session));
      const childParentId = this.childParents.get(sessionMatch[1]);
      if (childParentId !== undefined && method === 'GET' && action === '') return reply({ id: sessionMatch[1], parentID: childParentId });
      // A session the server does not know: the bot may ask about any it hears of.
      if (!session && childParentId === undefined && method === 'GET' && action === '') return reply({ name: 'NotFoundError' }, notFoundStatus);
      if (session && method === 'GET' && action === '/message') return reply(this.buildStoredMessages(session));
      if (session && method === 'PATCH' && action === '') {
        const title = (record.body as { title?: string } | null)?.title;
        if (typeof title === 'string') session.title = title;
        return reply(toApiSession(session));
      }
      if (session && method === 'POST' && action === '/abort') {
        reply(true);
        if (this.runningTurns.has(session.id)) this.emitAbortedTurn(session.id);
        return;
      }
      // A compaction (`/compact`): recorded; a flow that gave it a summary ({@link setNextSummarize}) has it played out
      // before the answer, as the real server does; any other emits what it wants itself.
      if (session && method === 'POST' && action === '/summarize') {
        const summary = this.nextSummarize;
        this.nextSummarize = null;
        if (summary) await this.emitCompactionSummary(session.id, summary);
        return reply(true);
      }
      if (session && method === 'POST' && action === '/prompt_async') {
        this.recordPrompt(session, record.body as PromptBody | null, request.headers[fakeOpenCodeLoginHeader]?.toString() ?? null);
        if (this.isPromptAnswerWithheld) return;
        response.writeHead(noContentStatus);
        response.end();
        return;
      }
    }
    this.unhandled.push(record);
    response.writeHead(notFoundStatus, { 'content-type': jsonContentType });
    response.end(JSON.stringify({ error: `the fake OpenCode does not model ${method} ${record.path}` }));
  }

  /** How many clients listen to the event stream now. */
  countEventStreams(): number {
    return this.eventStreams.size;
  }

  private openEventStream(response: http.ServerResponse): void {
    response.writeHead(okStatus, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    response.write(`data: ${JSON.stringify({ payload: { type: 'server.connected', properties: {} } })}\n\n`);
    this.eventStreams.add(response);
    response.on('close', () => this.eventStreams.delete(response));
  }

  private buildConfig(): { defaultModel: { providerID: string; modelID: string }; plugin: string[] } {
    const [providerID, ...rest] = this.options.defaultModel.split('/');
    return { defaultModel: { providerID, modelID: rest.join('/') }, plugin: [`file:///fake-opencode/plugins/${loadBuiltOpenCodeCompactPlugin().openCodeCompactPluginFileName}`] };
  }

  /** Sign-in methods `GET /provider/auth` lists beside OpenAI's, added by {@link addAuthMethods}. */
  private readonly extraAuthMethods = new Map<string, Array<{ type: string; label: string }>>();

  /** Give `provider` sign-in methods of its own in `GET /provider/auth` (a plugin's), so its sign-in shows the method menu. */
  addAuthMethods(provider: string, methods: Array<{ type: string; label: string }>): void {
    this.extraAuthMethods.set(provider, methods);
  }

  /** Providers listed in `GET /provider` beside the served models' ones, added by {@link addCatalogProviders}. */
  private readonly extraCatalogProviders: FakeCatalogProvider[] = [];

  /**
   * List more providers in `GET /provider` — ones OpenCode knows but serves no model of here (the «More providers…» pages), or one it
   * enables without a stored sign-in (`source: 'env'` with the variables it reads, `isConnected`). The bot reads the catalog anew only
   * after its cache lapses or a restart.
   */
  addCatalogProviders(providers: readonly FakeCatalogProvider[]): void {
    this.extraCatalogProviders.push(...providers);
  }

  /** `GET /provider`: every provider of the served models with its name, each connected — as the real server counts one it serves models for. */
  private buildProviderCatalog(): { all: Array<{ id: string; name: string; env: string[]; source?: string }>; connected: string[] } {
    const ids = [...new Set(this.options.models.map((label) => label.split('/')[0]))];
    const extra = this.extraCatalogProviders.filter((provider) => !ids.includes(provider.id));
    return {
      all: [
        ...ids.map((id) => ({ id, name: providerDisplayNames[id] ?? id, env: [] })),
        ...extra.map((provider) => ({ id: provider.id, name: provider.name, env: [...(provider.env ?? [])], ...(provider.source === undefined ? {} : { source: provider.source }) })),
      ],
      connected: [...ids.filter((id) => this.checkIsConnected(id)), ...extra.filter((provider) => provider.isConnected === true).map((provider) => provider.id)],
    };
  }

  /** Whether the server serves `providerId`: every provider without {@link FakeOpenCodeOptions.store}, else the store's sign-ins. */
  private checkIsConnected(providerId: string): boolean {
    const store = this.options.store;
    if (!store) return true;
    return (store.alwaysConnected ?? []).includes(providerId) || providerId in this.readStoreAuth();
  }

  private readStoreAuth(): Record<string, unknown> {
    const authFile = this.options.store?.authFile;
    if (!authFile || !fs.existsSync(authFile)) return {};
    return JSON.parse(fs.readFileSync(authFile, 'utf8')) as Record<string, unknown>;
  }

  /** `PUT /auth/:id` (`credential`) or `DELETE /auth/:id` (`null`): OpenCode's own `auth.json` gains or loses the provider. */
  private writeStoreAuth(providerId: string, credential: unknown): boolean {
    const authFile = this.options.store?.authFile;
    if (!authFile) return false;
    const auth = this.readStoreAuth();
    if (credential === null) delete auth[providerId];
    else auth[providerId] = credential;
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify(auth), { mode: 0o600 });
    return true;
  }

  private buildProviders(): { providers: Array<{ id: string; models: Record<string, { variants: Record<string, object> }> }> } {
    const byProvider = new Map<string, Record<string, { variants: Record<string, object> }>>();
    for (const label of this.options.models) {
      const [providerId, ...rest] = label.split('/');
      if (!this.checkIsConnected(providerId)) continue;
      const models = byProvider.get(providerId) ?? {};
      models[rest.join('/')] = { variants: { low: {}, medium: {}, high: {} } };
      byProvider.set(providerId, models);
    }
    for (const provider of this.extraCatalogProviders) {
      if (provider.isConnected === true && !byProvider.has(provider.id)) byProvider.set(provider.id, {});
    }
    return { providers: [...byProvider].map(([id, models]) => ({ id, models })) };
  }

  private buildMcpStatus(directory: string | null): Record<string, { status: string }> {
    const instance = directory ?? '';
    return Object.fromEntries((this.mcpRegistrations.get(instance) ?? []).map((name) => [name, { status: 'connected' }]));
  }

  private registerMcp(record: FakeOpenCodeRequest): Record<string, { status: string }> {
    const registration = record.body as { name?: string; config?: BotMcpEndpoint } | null;
    const name = registration?.name;
    if (typeof name === 'string') {
      const directory = record.directory ?? '';
      this.mcpEndpoints.set(getMcpEndpointKey(directory, name), registration?.config ?? {});
      this.mcpRegistrations.set(directory, [...new Set([...(this.mcpRegistrations.get(directory) ?? []), name])]);
    }
    return this.buildMcpStatus(record.directory);
  }

  private createSession(record: FakeOpenCodeRequest): FakeOpenCodeSession {
    this.sessionCounter += 1;
    const title = (record.body as { title?: string } | null)?.title;
    const session: FakeOpenCodeSession = { id: `ses_fake${this.sessionCounter}`, directory: record.directory, title: typeof title === 'string' ? title : null };
    this.sessions.set(session.id, session);
    return session;
  }

  /**
   * What `GET /session/:id/message` returns: the prompts the bot sent into the session, as stored user messages, then the
   * compaction summaries — or, once a flow recorded a skill call or an answer in the session, its whole history in the order it happened.
   */
  private buildStoredMessages(session: FakeOpenCodeSession): Array<{ info: { id: string; role: 'user' | 'assistant'; summary?: true; time?: { created: number }; finish?: string }; parts: Array<{ type: string; text?: string }> }> {
    if (this.sessionsServedInOrder.has(session.id)) return this.timelines.get(session.id) ?? [];
    const prompts = this.prompts
      .filter((prompt) => prompt.sessionId === session.id)
      .map((prompt, index) => ({ info: { id: prompt.messageId ?? `msg_${session.id}_${index}`, role: 'user' as const }, parts: [{ type: 'text' as const, text: prompt.text }] }));
    const summaries = (this.storedSummaries.get(session.id) ?? []).flatMap(({ messageId, text, createdAt, hasReasoning, isFinished }) => [
      { info: { id: `${messageId}_compaction`, role: 'user' as const }, parts: [{ id: `${messageId}_request`, type: 'compaction' }] },
      {
        info: { id: messageId, role: 'assistant' as const, summary: true as const, time: { created: createdAt }, ...(isFinished ? { finish: 'stop' } : {}) },
        parts: [...(hasReasoning ? [{ id: `${messageId}_reasoning`, type: 'reasoning', text: '' }] : []), { id: `${messageId}_text`, type: 'text', text }],
      },
    ]);
    return [...prompts, ...summaries];
  }

  /** The sessions with a compaction under way: what `GET /session/status` lists as busy (the fake keeps no other turn's status there). */
  listCompactingSessionIds(): string[] {
    return [...this.storedSummaries].filter(([, summaries]) => summaries.some((summary) => !summary.isFinished)).map(([sessionId]) => sessionId);
  }

  private recordPrompt(session: FakeOpenCodeSession, body: PromptBody | null, login: string | null): void {
    const text = (body?.parts ?? []).filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n');
    const model = body?.model?.providerID && body.model.modelID ? `${body.model.providerID}/${body.model.modelID}` : null;
    this.prompts.push({ sessionId: session.id, directory: session.directory, text, messageId: body?.messageID ?? null, model, login });
    // The client's own id when it names one (the bot names every prompt it posts), else one in OpenCode's ascending format: the
    // bot compares a step's `parentID` with the message it watches, as strings.
    const userMessageId = body?.messageID ?? createOpenCodeMessageId(null);
    this.newestUserMessageIds.set(session.id, userMessageId);
    this.pushStoredMessage(session.id, { info: { id: userMessageId, sessionID: session.id, role: 'user' }, parts: [{ type: 'text', text }] });
    if (this.options.isUserMessageAnnounced === true) {
      this.broadcast({ type: 'message.updated', properties: { info: { id: userMessageId, sessionID: session.id, role: 'user', time: { created: Date.now() } } } }, session.directory);
    }
    // A prompt starts a new turn: the fork's loop begins with nothing converted.
    this.convertedSnapshots.delete(session.id);
    // The model request that answers the prompt; a flow waits for it in `modelRequests`.
    this.simulateModelRequest(session.id, 'prompt').catch((error: Error) => this.pluginLogs.push(`the simulated model request failed: ${error.message}`));
  }
}

function toApiSession(session: FakeOpenCodeSession): { id: string; title?: string; time: { created: number; updated: number } } {
  const now = Date.now();
  return { id: session.id, ...(session.title === null ? {} : { title: session.title }), time: { created: now, updated: now } };
}

async function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** @description What the fake `opencode` executable does besides `--version` and `models`. */
export interface FakeOpenCodeBinaryOptions extends Pick<FakeOpenCodeOptions, 'version' | 'models'> {
  /**
   * When set, `opencode serve` appends its pid to this file and then stays up (it serves nothing: the flow starts
   * the {@link FakeOpenCodeServer} again on the port once it sees the pid). Unset, `serve` fails like any other command.
   */
  servePidFile?: string;
  /** When set, `opencode serve` appends the `OPENCODE_CONFIG_DIR` it was started with (`OPENCODE_CONFIG_DIR=<value>`). */
  serveEnvFile?: string;
}

/**
 * @description Write the `opencode` executable the bot shells out to into `binDir` (the instance's private PATH):
 * `opencode --version` prints the version, `opencode models` lists the models, `opencode serve` is what
 * {@link FakeOpenCodeBinaryOptions.servePidFile} says, anything else fails loudly.
 */
export function writeFakeOpenCodeBinary(binDir: string, options: FakeOpenCodeBinaryOptions): string {
  const binaryPath = path.join(binDir, 'opencode');
  installFakeProgram(binaryPath, [
    '#!/bin/sh',
    'case "$1" in',
    `  --version) echo '${options.version}' ;;`,
    `  models) printf '%s\\n' ${options.models.map((model) => `'${model}'`).join(' ')} ;;`,
    ...(options.servePidFile
      ? [`  serve) ${options.serveEnvFile ? `echo "OPENCODE_CONFIG_DIR=$OPENCODE_CONFIG_DIR" >> '${options.serveEnvFile}'; ` : ''}echo "$$" >> '${options.servePidFile}'; exec sleep 3600 ;;`]
      : []),
    '  *) echo "fake opencode: unsupported command: $*" >&2; exit 2 ;;',
    'esac',
  ]);
  return binaryPath;
}

/** @description What the fake `npm` does on `npm install -g opencode-ai`. */
export interface FakeNpmOptions {
  /** Each install call appends a line here, so a flow can count them. */
  callLogFile: string;
  /** How many install calls fail first (the way a concurrent upgrade's lock makes npm fail) before one succeeds. */
  failingCalls: number;
  /** The executable a successful install puts in `$NPM_CONFIG_PREFIX/bin/opencode`, as real npm would. */
  installedBinaryTemplate: string;
  /** While this file exists every install call fails, whatever {@link failingCalls} says (an install that cannot succeed). */
  failWhileFile?: string;
}

/**
 * @description Write the `npm` executable the bot's install step runs (`NPM_CONFIG_PREFIX=… npm install -g
 * opencode-ai`) into `binDir`, so a flow can install OpenCode without the network: the first
 * {@link FakeNpmOptions.failingCalls} calls fail, later ones copy the template into the prefix's `bin`.
 */
export function writeFakeNpm(binDir: string, options: FakeNpmOptions): string {
  const npmPath = path.join(binDir, 'npm');
  fs.writeFileSync(npmPath, [
    '#!/bin/sh',
    `echo "$*" >> '${options.callLogFile}'`,
    ...(options.failWhileFile ? [`if [ -e '${options.failWhileFile}' ]; then echo 'npm ERR! code E404 (fake: the package cannot be installed)' >&2; exit 1; fi`] : []),
    `calls=$(wc -l < '${options.callLogFile}')`,
    `if [ "$calls" -le ${options.failingCalls} ]; then echo 'npm ERR! code ENOTEMPTY (fake: another install is running)' >&2; exit 1; fi`,
    'mkdir -p "$NPM_CONFIG_PREFIX/bin"',
    `cp '${options.installedBinaryTemplate}' "$NPM_CONFIG_PREFIX/bin/opencode"`,
    'chmod 755 "$NPM_CONFIG_PREFIX/bin/opencode"',
    '',
  ].join('\n'), { mode: 0o755 });
  return npmPath;
}
