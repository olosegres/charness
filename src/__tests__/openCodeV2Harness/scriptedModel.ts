/**
 * @description The model behind the real OpenCode 2 binary in the live tests: a loopback HTTP server that speaks the OpenAI
 * Responses API (`POST /v1/responses`, streamed as SSE) and plays a SCRIPT instead of thinking. The harness registers it as the
 * provider `scripted` (package `@ai-sdk/openai`, `baseURL` here), so every model call the server makes lands here:
 *
 *   • every request is CAPTURED whole — path, headers (the credential included), parsed body — so a test asserts on what the
 *     server really sent (system prompt, tools, history, compaction input), never on what the script answered;
 *   • a primary call takes the next scripted turn from the queue ({@link ScriptedModelServer.enqueue}): text, a tool call, an
 *     HTTP error (a limit, a refused request), or a stream that hangs until released (an interrupt, a dropped turn);
 *   • the server's own side calls are answered by themselves: the session title (the "You name conversations" request) gets a
 *     fixed title, so a script never has to make room for it;
 *   • a primary call with an empty queue is answered with an HTTP 500 and listed in `unscripted`, so a test sees an
 *     unplanned model call instead of a hang;
 *   • {@link ScriptedModelOptions.respond} lets a test answer a request itself (P2's compaction requests, for one).
 *
 * Loopback only; nothing leaves the machine. Matches neither runner glob.
 */

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

/** One answer to one model call. */
export type ScriptedTurn =
  | {
      kind: 'text';
      text: string;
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
      usage?: ScriptedUsage;
    }
  | {
      kind: 'error';
      status: number;
      body: unknown;
      headers?: Record<string, string>;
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
export type ModelRequestKind = 'primary' | 'title';

/** One captured model call. */
export interface CapturedModelRequest {
  kind: ModelRequestKind;
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: ModelRequestBody;
  receivedAt: number;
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

const defaultTitle = 'Scripted session';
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
  /** Turns still queued. */
  pending(): number;
  /** Resolves with the `count`-th primary request (1-based), waiting up to `timeoutMs`. */
  waitForPrimaryRequest(count: number, timeoutMs?: number): Promise<CapturedModelRequest>;
  /** Ends every hanging stream normally (its text so far, then `response.completed`). */
  releaseHanging(): void;
  close(): Promise<void>;
}

/** @description Start the scripted model on a free loopback port. */
export async function startScriptedModel(options: ScriptedModelOptions = {}): Promise<ScriptedModelServer> {
  const queue: ScriptedTurn[] = [];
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
      response.end(JSON.stringify({ error: { message: `scripted model failed: ${String(error)}` } }));
    });
  });

  const handle = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    const text = await readBody(request);
    const body = parseBody(text);
    const captured: CapturedModelRequest = {
      kind: checkIsTitleRequest(body) ? 'title' : 'primary',
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      headers: request.headers,
      body,
      receivedAt: Date.now(),
    };
    requests.push(captured);
    notify();
    const turn = options.respond?.(captured)
      ?? (captured.kind === 'title' ? { kind: 'text' as const, text: options.title ?? defaultTitle } : queue.shift());
    if (!turn) {
      unscripted.push(captured);
      writeJson(response, 500, { error: { message: 'scripted model: no scripted turn left for this call', type: 'server_error' } });
      return;
    }
    responseCount += 1;
    await playTurn(turn, `resp_${responseCount}`, response, hanging);
  };

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    unscripted,
    enqueue: (...turns) => {
      queue.push(...turns);
    },
    pending: () => queue.length,
    waitForPrimaryRequest: (count, timeoutMs = 60_000) => new Promise((resolve, reject) => {
      const check = () => {
        const found = requests.filter((entry) => entry.kind === 'primary')[count - 1];
        if (!found) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(found);
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`scripted model: primary request ${count} did not come within ${timeoutMs} ms (${requests.length} requests so far)`));
      }, timeoutMs);
      waiters.add(check);
      check();
    }),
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

async function readBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** @description Write one scripted turn as a Responses SSE stream (or an HTTP error). */
async function playTurn(turn: ScriptedTurn, responseId: string, response: http.ServerResponse, hanging: Set<() => void>): Promise<void> {
  if (turn.kind === 'error') {
    writeJson(response, turn.status, turn.body, turn.headers);
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (chunk: unknown) => response.write(formatSse(chunk));
  send({ type: 'response.created', response: { id: responseId } });
  const messageId = `${responseId}_msg`;
  const sayText = async (text: string, chunks = 1, delayMs = 0) => {
    send({ type: 'response.output_item.added', item: { type: 'message', id: messageId } });
    for (const [index, part] of splitText(text, chunks).entries()) {
      if (index > 0 && delayMs > 0) await sleep(delayMs);
      send({ type: 'response.output_text.delta', item_id: messageId, delta: part });
    }
    send({ type: 'response.output_item.done', item: { type: 'message', id: messageId, content: [{ type: 'output_text', text }] } });
  };
  const complete = (usage?: ScriptedUsage) => {
    send({ type: 'response.completed', response: { id: responseId, usage: formatUsage(usage) } });
    response.end('data: [DONE]\n\n');
  };

  if (turn.kind === 'text') {
    await sayText(turn.text, turn.chunks, turn.delayMs);
    complete(turn.usage);
    return;
  }
  if (turn.kind === 'toolCall') {
    if (turn.text) await sayText(turn.text);
    const callId = turn.callId ?? `call_${responseId}`;
    const item = { type: 'function_call', id: `${responseId}_fc`, call_id: callId, name: turn.name, arguments: JSON.stringify(turn.input) };
    send({ type: 'response.output_item.added', item: { ...item, arguments: '' } });
    send({ type: 'response.output_item.done', item });
    complete(turn.usage);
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
