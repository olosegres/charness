/**
 * @description The connections the bot keeps pooled to the Bot API, and what happens when the server closed one the bot
 * still held.
 *
 * The bot keeps its connections alive and reuses them. A server closes an idle one after a while; a client that learns
 * of it only when it writes its next request (a process starved of CPU, whose event loop has not yet read the close)
 * gets «socket hang up» / `ECONNRESET` / `EPIPE` for a request the closed connection never delivered. Two layers:
 *
 *  1. The agent closes a connection that sat idle in the pool for {@link botApiFreeSocketTimeoutMs} itself, long before
 *     the server's own idle limit (api.telegram.org kept an idle HTTP/1.1 connection for more than 130 s when measured),
 *     so an ordinary pause between two sends never meets a connection the server closed. A client stalled past the
 *     server's limit cannot be helped that way: its timers do not run either, and the stale connection is still in the
 *     pool when the next request starts. What it meets then depends on the Node: since 22.23.4 the http agent looks for
 *     what the server already sent on an idle socket before it reuses it («http: ensure agent data guard works without I/O»,
 *     CVE-2026-105481) and opens a fresh connection; an older Node (`engines` allows 22.12) writes onto the closed one.
 *  2. {@link wireBotApiClient} makes a client send such a request again ONCE, on a fresh connection — the case of those older
 *     agents, and on every Node the one of a server that closes the connection as the request is on its way, which no
 *     client sees coming. It does so only when
 *     the request rode a REUSED connection (`ClientRequest.reusedSocket`, the signal Node documents for exactly this) and
 *     the connection failed at once ({@link staleConnectionFailureWindowMs}) with the socket having read not a single byte
 *     since the reuse: no answer began, not even a partial one, and the server did not sit on the request. A timeout, an
 *     abort, an answer that began, a failure that came late and a first-time connection are never retried.
 *
 * This is a heuristic, not a guarantee. A server that took the request and dropped the connection at once, before a byte of
 * its answer, looks the same to the client, and there the retry posts the message twice. That case is rare; the alternative
 * is losing the message every time a pooled connection had been closed.
 */

import * as http from 'http';
import * as https from 'https';
import { AsyncLocalStorage } from 'async_hooks';
import { Socket } from 'net';
import { performance } from 'perf_hooks';
import { Readable, type Duplex } from 'stream';
import { TelegramError } from 'telegraf';
import type { CallApiHost } from '../../outputTrace';
import { checkIsConnectionResetError } from '../../sendErrorClassifier';
import { getSendOperationSignal } from '../../rateLimiter';

/**
 * @description How long a connection may idle in the pool before the agent closes it. Well under the server's own limit
 * (the real Bot API held an idle HTTP/1.1 connection for more than 130 s when measured, and sends no `Keep-Alive` hint),
 * long enough to span the pauses between a topic's sends and the typing indicator, so a streaming reply keeps its warm
 * connection.
 *
 * It is a socket idle timeout, applied by Node only to FREE sockets (`http.Agent` destroys a socket on `timeout` only if
 * it sits in the free list): a long poll that waits 50 s for an update is not cut.
 */
export const botApiFreeSocketTimeoutMs = 30_000;

/** The initial delay of the TCP keep-alive probes on a pooled connection. */
const tcpKeepAliveInitialDelayMs = 10_000;

/**
 * @description How soon after a pooled connection was handed to a request its failure still counts as "the server had
 * closed it". A closed connection fails within one turn of the event loop of the write — milliseconds, a second on a host
 * that is starved of CPU —, while a server that took the request, worked on it for long and then dropped the connection
 * (a slow send under load, a media group, a middlebox) fails later: that request is not retried.
 */
export const staleConnectionFailureWindowMs = 1000;

/** The log line of a retry: `<prefix> (<method>): …`. Never carries the bot token. */
export const reusedConnectionRetryLogPrefix = '[telegram] pooled connection was closed by the server, retrying once on a fresh one';

/** How deep a payload is searched for a one-shot stream (`{ media: [{ media: { source: stream } }] }` is the deepest shape). */
const maxPayloadDepth = 5;

/** What one `callApi` learns from the agent about its own request. */
interface ReuseProbe {
  /** The request rode a reused (pooled) connection that failed before the socket read a single byte of any answer. */
  isPooledConnectionLost: boolean;
}

/**
 * The probe of the `callApi` that is running, handed to the agent through the async context: node-fetch sits between the
 * two and keeps nothing of the request on the error it throws.
 */
const reuseProbeStorage = new AsyncLocalStorage<ReuseProbe>();

/**
 * Mark the running `callApi`'s probe when this reused request fails at once ({@link staleConnectionFailureWindowMs}) with the
 * socket having read nothing since the reuse. The socket's byte count, not the request's `response` event, is the test for
 * "nothing": that event fires only once a whole response head is parsed, so a connection that delivered half a head — an
 * answer that began — would pass for a closed one. `bytesRead` is the bytes of the application stream on a TLS socket too (a
 * `close_notify` alert is not counted).
 */
function watchReusedRequest(socket: Duplex, request: http.ClientRequest): void {
  const probe = reuseProbeStorage.getStore();
  if (!probe || !(socket instanceof Socket)) return;
  const bytesReadAtReuse = socket.bytesRead;
  const reusedAtMs = performance.now();
  request.once('error', () => {
    const isAtOnce = performance.now() - reusedAtMs <= staleConnectionFailureWindowMs;
    if (isAtOnce && socket.bytesRead === bytesReadAtReuse) probe.isPooledConnectionLost = true;
  });
}

/** `agent.reuseSocket` is called by Node, synchronously inside `http.request`, when a pooled socket is handed to a request. */
function trackReusedConnections<TAgent extends http.Agent>(agent: TAgent): TAgent {
  const reuseSocket = agent.reuseSocket.bind(agent);
  agent.reuseSocket = (socket, request) => {
    reuseSocket(socket, request);
    watchReusedRequest(socket, request);
  };
  return agent;
}

/** The pooling both agents share. `freeSocketTimeoutMs` is a test seam; production keeps {@link botApiFreeSocketTimeoutMs}. */
function getBotApiAgentOptions(freeSocketTimeoutMs: number): http.AgentOptions {
  return { keepAlive: true, keepAliveMsecs: tcpKeepAliveInitialDelayMs, family: 4, timeout: freeSocketTimeoutMs };
}

/**
 * @description The keep-alive, IPv4-pinned `https.Agent` the Bot API client and the file downloads ride: a warm
 * connection avoids the cold-handshake stall.
 */
export function createBotApiHttpsAgent(freeSocketTimeoutMs: number = botApiFreeSocketTimeoutMs): https.Agent {
  return trackReusedConnections(new https.Agent(getBotApiAgentOptions(freeSocketTimeoutMs)));
}

/**
 * @description The same pooling for an `http://` API root (the process-level tests' fake on loopback): Telegraf drops its
 * agent for such a root and node-fetch then falls back to the global agent, which has other limits.
 */
export function createBotApiHttpAgent(freeSocketTimeoutMs: number = botApiFreeSocketTimeoutMs): http.Agent {
  return trackReusedConnections(new http.Agent(getBotApiAgentOptions(freeSocketTimeoutMs)));
}

/**
 * A file handed to Telegraf as a stream can be read once: sending the payload again would upload what is left of it. Also
 * skips a Buffer (its bytes are not walked) and bounds the walk.
 */
function checkIsPayloadReplayable(payload: object, depth = 0): boolean {
  if (payload instanceof Readable) return false;
  if (ArrayBuffer.isView(payload) || depth >= maxPayloadDepth) return true;
  return Object.values(payload).every((value) => typeof value !== 'object' || value === null || checkIsPayloadReplayable(value, depth + 1));
}

/** Close every idle pooled connection: one that went stale was idle just as long as its siblings, so a retry must not meet another. */
function destroyFreeSockets(agent: http.Agent): void {
  for (const sockets of Object.values(agent.freeSockets)) {
    for (const socket of [...(sockets ?? [])]) socket.destroy();
  }
}

/**
 * Wrap `host.callApi` so a request that rode a reused connection and was dropped before any byte of an answer is sent again
 * ONCE on a fresh connection (see the module description for what that does and does not guarantee). A second failure is the
 * caller's, as before. `agent` is the one `host` sends through. Sits BELOW the send queue, the global pacer and the 429
 * retry — the retry takes no permit, the thread's order is kept — and above the output trace, which therefore shows both
 * attempts.
 */
function installReusedConnectionRetry(host: CallApiHost, agent: http.Agent): void {
  const originalCallApi = host.callApi.bind(host);
  host.callApi = async (method, payload, options) => {
    const probe: ReuseProbe = { isPooledConnectionLost: false };
    try {
      return await reuseProbeStorage.run(probe, () => originalCallApi(method, payload, options));
    } catch (error) {
      const isRetryable = probe.isPooledConnectionLost && checkIsConnectionResetError(error) && checkIsPayloadReplayable(payload);
      if (!isRetryable) throw error;
      console.warn(`${reusedConnectionRetryLogPrefix} (${method})`);
      destroyFreeSockets(agent);
      return originalCallApi(method, payload, options);
    }
  };
}

/** A Telegraf `Telegram` client, as far as the wiring needs it. */
export interface BotApiClient extends CallApiHost {
  readonly options: { agent?: http.Agent };
}

/**
 * Wrap `host.callApi` so a request made inside a call of the topic's send queue carries that call's abort signal
 * (`rateLimiter.ts` `getSendOperationSignal`): at the queue's deadline the request itself is aborted and its connection
 * closed, instead of only the wait for it ending while it runs on. A request that brings its own signal (a file upload) keeps
 * it. Installed OUTERMOST, so the signal reaches every attempt below.
 */
function installSendOperationSignal(host: CallApiHost): void {
  const originalCallApi = host.callApi.bind(host);
  host.callApi = (method, payload, options) => {
    const signal = getSendOperationSignal();
    if (!signal || (options !== undefined && 'signal' in options && options.signal !== undefined)) return originalCallApi(method, payload, options);
    return originalCallApi(method, payload, { ...options, signal });
  };
}

/**
 * Wrap `host.callApi` so the error of a refused call names its method, code and reason only. Telegraf puts the whole request on it,
 * with the text it was sending, and an error nobody caught is printed whole into the bot's log.
 */
function installErrorWithoutRequest(host: CallApiHost): void {
  const originalCallApi = host.callApi.bind(host);
  host.callApi = async (method, payload, options) => {
    try {
      return await originalCallApi(method, payload, options);
    } catch (error) {
      if (error instanceof TelegramError) Reflect.deleteProperty(error.on, 'payload');
      throw error;
    }
  };
}

/**
 * @description Put the bot's pooling on a Telegraf client: its agent (Telegraf drops the agent of an `http://` root, and
 * builds every client from options that already lack it), the retry of a request that met a closed pooled connection, the
 * send queue's abort signal on every request it makes, and errors that do not repeat the request.
 * Telegraf builds a NEW client for every update (`ctx.telegram`, behind `ctx.reply` / `ctx.answerCbQuery` /
 * `ctx.editMessageText`), so this runs once for `bot.telegram` and once per update for `ctx.telegram`. For `bot.telegram`
 * call it AFTER the output trace wrap, so the trace records both attempts of a retried request.
 */
export function wireBotApiClient(telegram: BotApiClient, agent: http.Agent): void {
  telegram.options.agent = agent;
  installErrorWithoutRequest(telegram);
  installReusedConnectionRetry(telegram, agent);
  installSendOperationSignal(telegram);
}
