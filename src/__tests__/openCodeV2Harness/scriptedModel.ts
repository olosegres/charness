/**
 * @description The model behind the real OpenCode 2 binary in the live tests: a loopback HTTP server that speaks the OpenAI
 * Responses API (`POST /v1/responses`, streamed as SSE) and plays a SCRIPT instead of thinking. The harness registers it as the
 * provider `scripted` (package `@ai-sdk/openai`, `baseURL` here), so every model call the server makes lands here:
 *
 *   • every request is CAPTURED whole — path, headers (the credential included), parsed body — so a test asserts on what the
 *     server really sent (system prompt, tools, history, compaction input), never on what the script answered;
 *   • a primary call takes the next scripted turn from the queue ({@link ScriptedModelServer.enqueue}): text (with or without reasoning), a tool call, an
 *     HTTP error (a limit, a refused request), or a stream that hangs until released (an interrupt, a dropped turn);
 *   • the server's own side calls are answered by themselves, so a script never has to make room for them: the session title (the
 *     "You name conversations" request) gets a fixed title, a compaction (its last message carries a summary prompt, OpenCode's or
 *     the Charness plugin's) a fixed summary, a one-off generation (a call that names no session) a fixed text. A test that cares
 *     what one of them answers queues it ({@link ScriptedModelServer.enqueueCompaction}, {@link ScriptedModelServer.enqueueGenerate});
 *   • a compressed request body (`content-encoding: gzip | zstd`) is read like a plain one;
 *   • a primary call with an empty queue is answered with an HTTP 500 and listed in `unscripted`, so a test sees an
 *     unplanned model call instead of a hang;
 *   • {@link ScriptedModelOptions.respond} lets a test answer a request itself (the Charness plugin's compaction requests, for one).
 *
 * Loopback only; nothing leaves the machine. Matches neither runner glob.
 */

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as zlib from 'node:zlib';
import { summaryPromptOpening, summaryUpdatePromptOpening } from '../../opencodePlugin/summaryPrompt';
import { readHttpBodyBytes } from './httpRequest';

/** One answer to one model call. */
export type ScriptedTurn =
  | {
      kind: 'text';
      text: string;
      /** The model's reasoning summary, streamed before the text. */
      reasoning?: string;
      /** What the provider alone can read of it, for the login that asked. */
      encryptedReasoning?: string;
      /** A text of its own the same answer says before it. */
      earlierText?: string;
      /** The text arrives in this many deltas (default 1). */
      chunks?: number;
      /** Pause between deltas. */
      delayMs?: number;
      usage?: ScriptedUsage;
    }
  | {
      kind: 'toolCall';
      /** The tool's name as the server offers it (`read`, `shell`, `question`, a `charness_…` MCP tool). */
      name: string;
      input: unknown;
      callId?: string;
      /** Text the model says before the call. */
      text?: string;
      /** How long the model thinks before it says anything. */
      thinkingMs?: number;
      usage?: ScriptedUsage;
    }
  | {
      kind: 'error';
      status: number;
      body: unknown;
      headers?: Record<string, string>;
      /** The answer is sent after this long, so that something can happen while the request is in flight. */
      delayMs?: number;
    }
  | {
      /** Says some words, then the provider breaks the answer off, the text item still open. */
      kind: 'cut';
      text: string;
      chunks?: number;
      delayMs?: number;
      /** The last chunk of the stream (the provider's error), or none: the connection is closed. */
      lastChunk: Record<string, unknown> | null;
    }
  | {
      /** Starts a text stream and stops sending until {@link ScriptedModelServer.releaseHanging} or the client goes away. */
      kind: 'hang';
      text?: string;
    };

/** Token counts the scripted response reports. */
export interface ScriptedUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
}

/** Which kind of call the server made. */
export type ModelRequestKind = 'primary' | 'title' | 'compaction' | 'generate';

/** How the prompts of a summary call begin: OpenCode's two, its second try, and the Charness plugin's two. */
export const compactionPromptOpenings: readonly string[] = [
  'You MUST summarize the conversation above',
  'Update the existing checkpoint in the conversation above',
  'The previous response did not fill in the required summary template',
  summaryPromptOpening,
  summaryUpdatePromptOpening,
];

/** One captured model call. */
export interface CapturedModelRequest {
  kind: ModelRequestKind;
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: ModelRequestBody;
  receivedAt: number;
  /** What was played to it; absent for one with no scripted turn. */
  playedKind?: ScriptedTurn['kind'];
  /** When its answer's connection was done with, and whether all of the answer had been written out by then. */
  closedAt?: number;
  isFullyWritten?: boolean;
}

/** The parts of a Responses request body the tests read; the rest is kept as sent. */
export interface ModelRequestBody {
  model?: string;
  input?: unknown[];
  tools?: unknown[];
  [key: string]: unknown;
}

export interface ScriptedModelOptions {
  /** Answers a request before the queue does; `undefined` leaves it to the queue (or the title answer). */
  respond?: (request: CapturedModelRequest) => ScriptedTurn | undefined;
  /** The title every title request gets. */
  title?: string;
}

/** How the provider refuses a context that is too long: OpenCode compacts by itself and goes on. */
export const contextOverflowError: ScriptedTurn & { kind: 'error' } = {
  kind: 'error',
  status: 400,
  body: { error: { message: 'Your input exceeds the context window of this model.', type: 'invalid_request_error', code: 'context_length_exceeded', param: 'input' } },
};

const defaultTitle = 'Scripted session';
/** A summary OpenCode accepts: it has one of its template's headings. */
export const defaultCompactionSummary = '## Objective\n- scripted summary';
const defaultGenerated = 'Scripted generation';
const sessionHeader = 'x-opencode-session-id';
const titleRequestMarker = 'You name conversations';
const defaultUsage: ScriptedUsage = { inputTokens: 100, outputTokens: 10 };

export interface ScriptedModelServer {
  /** `http://127.0.0.1:<port>/v1` — the provider's `baseURL`. */
  readonly baseUrl: string;
  readonly requests: readonly CapturedModelRequest[];
  /** Primary calls that found the queue empty. */
  readonly unscripted: readonly CapturedModelRequest[];
  /** Queue the answers of the next primary calls, in order. */
  enqueue(...turns: ScriptedTurn[]): void;
  /** Queue the answers of the next compaction calls, in order (none queued: {@link defaultCompactionSummary}). */
  enqueueCompaction(...turns: ScriptedTurn[]): void;
  /** Queue the answers of the next one-off generations, in order (none queued: a fixed text). */
  enqueueGenerate(...turns: ScriptedTurn[]): void;
  /** Primary turns still queued. */
  pending(): number;
  /** Resolves with the `count`-th primary request (1-based), waiting up to `timeoutMs`. */
  waitForPrimaryRequest(count: number, timeoutMs?: number): Promise<CapturedModelRequest>;
  /** The same for any kind of call. */
  waitForRequest(kind: ModelRequestKind, count: number, timeoutMs?: number): Promise<CapturedModelRequest>;
  /** Streams that hang now: a client that goes away ends its own. */
  hangingCount(): number;
  /** Ends every hanging stream normally (its text so far, then `response.completed`). */
  releaseHanging(): void;
  close(): Promise<void>;
}

/** @description Start the scripted model on a free loopback port. */
export async function startScriptedModel(options: ScriptedModelOptions = {}): Promise<ScriptedModelServer> {
  const queue: ScriptedTurn[] = [];
  const compactionQueue: ScriptedTurn[] = [];
  const generateQueue: ScriptedTurn[] = [];
  const requests: CapturedModelRequest[] = [];
  const unscripted: CapturedModelRequest[] = [];
  const hanging = new Set<() => void>();
  const waiters = new Set<() => void>();
  let responseCount = 0;

  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };

  const server = http.createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `scripted model failed: ${error instanceof Error ? error.message : 'unknown error'}` } }));
    });
  });

  const handle = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    // On the provider `openai` the server first tries a WebSocket, and calls over HTTP once that is refused.
    if (request.method === 'GET') {
      request.resume();
      writeJson(response, 426, { error: { message: 'scripted model: HTTP only' } });
      return;
    }
    const text = decodeBody(await readHttpBodyBytes(request), request.headers['content-encoding']);
    const body = parseBody(text);
    const captured: CapturedModelRequest = {
      kind: getRequestKind(body, request.headers),
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      headers: request.headers,
      body,
      receivedAt: Date.now(),
    };
    requests.push(captured);
    response.on('close', () => {
      captured.closedAt = Date.now();
      captured.isFullyWritten = response.writableFinished;
    });
    notify();
    const turn = options.respond?.(captured) ?? takeTurn(captured.kind);
    if (!turn) {
      unscripted.push(captured);
      writeJson(response, 500, { error: { message: 'scripted model: no scripted turn left for this call', type: 'server_error' } });
      return;
    }
    captured.playedKind = turn.kind;
    responseCount += 1;
    await playTurn(turn, `resp_${responseCount}`, response, hanging);
  };

  const takeTurn = (kind: ModelRequestKind): ScriptedTurn | undefined => {
    if (kind === 'title') return { kind: 'text', text: options.title ?? defaultTitle };
    if (kind === 'compaction') return compactionQueue.shift() ?? { kind: 'text', text: defaultCompactionSummary };
    if (kind === 'generate') return generateQueue.shift() ?? { kind: 'text', text: defaultGenerated };
    return queue.shift();
  };

  const waitForRequest = (kind: ModelRequestKind, count: number, timeoutMs = 60_000): Promise<CapturedModelRequest> => new Promise((resolve, reject) => {
    const check = () => {
      const found = requests.filter((entry) => entry.kind === kind)[count - 1];
      if (!found) return;
      clearTimeout(timer);
      waiters.delete(check);
      resolve(found);
    };
    const timer = setTimeout(() => {
      waiters.delete(check);
      reject(new Error(`scripted model: ${kind} request ${count} did not come within ${timeoutMs} ms (${requests.length} requests so far)`));
    }, timeoutMs);
    waiters.add(check);
    check();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    unscripted,
    enqueue: (...turns) => {
      queue.push(...turns);
    },
    enqueueCompaction: (...turns) => {
      compactionQueue.push(...turns);
    },
    enqueueGenerate: (...turns) => {
      generateQueue.push(...turns);
    },
    pending: () => queue.length,
    waitForPrimaryRequest: (count, timeoutMs) => waitForRequest('primary', count, timeoutMs),
    waitForRequest,
    hangingCount: () => hanging.size,
    releaseHanging: () => {
      for (const release of [...hanging]) release();
    },
    close: () => new Promise<void>((resolve) => {
      for (const release of [...hanging]) release();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** @description Is this the server's title call (its developer message asks to name the conversation)? */
function checkIsTitleRequest(body: ModelRequestBody): boolean {
  const first = body.input?.[0];
  if (typeof first !== 'object' || first === null) return false;
  const content = (first as { content?: unknown }).content;
  return typeof content === 'string' && content.startsWith(titleRequestMarker);
}

/** @description The text parts of one `input` item of a Responses request (`content` as a string or as parts). */
export function getInputTexts(item: unknown): string[] {
  if (typeof item !== 'object' || item === null) return [];
  const content = (item as { content?: unknown }).content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: unknown) => {
    const text = typeof part === 'object' && part !== null ? (part as { text?: unknown }).text : undefined;
    return typeof text === 'string' ? [text] : [];
  });
}

function getRequestKind(body: ModelRequestBody, headers: http.IncomingHttpHeaders): ModelRequestKind {
  if (checkIsTitleRequest(body)) return 'title';
  if (getInputTexts(body.input?.at(-1)).some((text) => compactionPromptOpenings.some((opening) => text.startsWith(opening)))) return 'compaction';
  return headers[sessionHeader] === undefined ? 'generate' : 'primary';
}

function decodeBody(bytes: Buffer, encoding: string | undefined): string {
  if (encoding === 'gzip') return zlib.gunzipSync(bytes).toString('utf8');
  if (encoding === 'zstd') return zlib.zstdDecompressSync(bytes).toString('utf8');
  if (encoding !== undefined && encoding !== 'identity') throw new Error(`a request body compressed as ${encoding}`);
  return bytes.toString('utf8');
}

function parseBody(text: string): ModelRequestBody {
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === 'object' && parsed !== null ? (parsed as ModelRequestBody) : { value: parsed };
}

function writeJson(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

function formatSse(chunk: unknown): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function formatUsage(usage: ScriptedUsage = defaultUsage) {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    input_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
  };
}

function splitText(text: string, chunks: number): string[] {
  if (chunks <= 1 || text.length <= 1) return [text];
  const size = Math.ceil(text.length / chunks);
  const parts: string[] = [];
  for (let index = 0; index < text.length; index += size) parts.push(text.slice(index, index + size));
  return parts;
}

/** Long enough for what was written to reach the server. */
const cutPauseMs = 100;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** @description Write one scripted turn as a Responses SSE stream (or an HTTP error). */
async function playTurn(turn: ScriptedTurn, responseId: string, response: http.ServerResponse, hanging: Set<() => void>): Promise<void> {
  if (turn.kind === 'error') {
    if (turn.delayMs) await sleep(turn.delayMs);
    writeJson(response, turn.status, turn.body, turn.headers);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (chunk: unknown) => response.write(formatSse(chunk));
  send({ type: 'response.created', response: { id: responseId } });
  const messageId = `${responseId}_msg`;
  const sayText = async (text: string, chunks = 1, delayMs = 0, itemId = messageId) => {
    send({ type: 'response.output_item.added', item: { type: 'message', id: itemId } });
    for (const [index, part] of splitText(text, chunks).entries()) {
      if (index > 0 && delayMs > 0) await sleep(delayMs);
      send({ type: 'response.output_text.delta', item_id: itemId, delta: part });
    }
    send({ type: 'response.output_item.done', item: { type: 'message', id: itemId, content: [{ type: 'output_text', text }] } });
  };
  const sayReasoning = (text: string, encrypted?: string) => {
    const item = { type: 'reasoning', id: `${responseId}_rs`, ...(encrypted === undefined ? {} : { encrypted_content: encrypted }) };
    send({ type: 'response.output_item.added', item });
    send({ type: 'response.reasoning_summary_part.added', item_id: item.id, summary_index: 0 });
    send({ type: 'response.reasoning_summary_text.delta', item_id: item.id, summary_index: 0, delta: text });
    send({ type: 'response.reasoning_summary_part.done', item_id: item.id, summary_index: 0 });
    send({ type: 'response.output_item.done', item: { ...item, summary: [{ type: 'summary_text', text }] } });
  };
  const complete = (usage?: ScriptedUsage) => {
    send({ type: 'response.completed', response: { id: responseId, usage: formatUsage(usage) } });
    response.end('data: [DONE]\n\n');
  };

  if (turn.kind === 'text') {
    if (turn.reasoning) sayReasoning(turn.reasoning, turn.encryptedReasoning);
    if (turn.earlierText) await sayText(turn.earlierText, 1, 0, `${messageId}_earlier`);
    await sayText(turn.text, turn.chunks, turn.delayMs);
    complete(turn.usage);
    return;
  }
  if (turn.kind === 'toolCall') {
    if (turn.thinkingMs) await sleep(turn.thinkingMs);
    if (turn.text) await sayText(turn.text);
    const callId = turn.callId ?? `call_${responseId}`;
    const item = { type: 'function_call', id: `${responseId}_fc`, call_id: callId, name: turn.name, arguments: JSON.stringify(turn.input) };
    send({ type: 'response.output_item.added', item: { ...item, arguments: '' } });
    send({ type: 'response.output_item.done', item });
    complete(turn.usage);
    return;
  }
  if (turn.kind === 'cut') {
    send({ type: 'response.output_item.added', item: { type: 'message', id: messageId } });
    for (const [index, delta] of splitText(turn.text, turn.chunks ?? 1).entries()) {
      if (index > 0 && turn.delayMs) await sleep(turn.delayMs);
      send({ type: 'response.output_text.delta', item_id: messageId, delta });
    }
    if (turn.lastChunk === null) {
      // The words must have left before the connection goes.
      await sleep(cutPauseMs);
      response.destroy();
      return;
    }
    send(turn.lastChunk);
    response.end();
    return;
  }
  // hang: some text, then nothing until released or the client goes away.
  const text = turn.text ?? '';
  send({ type: 'response.output_item.added', item: { type: 'message', id: messageId } });
  if (text) send({ type: 'response.output_text.delta', item_id: messageId, delta: text });
  await new Promise<void>((resolve) => {
    const release = () => {
      hanging.delete(release);
      resolve();
    };
    hanging.add(release);
    response.on('close', release);
  });
  if (response.writableEnded || response.destroyed) return;
  send({ type: 'response.output_item.done', item: { type: 'message', id: messageId, content: [{ type: 'output_text', text }] } });
  complete();
}
