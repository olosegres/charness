/**
 * @description One subscription to the real server's `GET /api/event` SSE stream, kept for the whole test: every frame is
 * parsed and stored in arrival order, so a test waits for an event by predicate and, at the end, writes the stream as a
 * fixture for the fast fake (`toJsonl`). Heartbeats (`: heartbeat` comment lines) are not events and are not stored.
 *
 * Matches neither runner glob.
 */

/** One V2 event as the server sends it. */
export interface OpenCodeV2Event {
  id?: string;
  type: string;
  created?: number;
  location?: { directory: string };
  data: Record<string, unknown>;
  durable?: unknown;
  metadata?: unknown;
}

export interface OpenCodeV2EventStream {
  readonly events: readonly OpenCodeV2Event[];
  /** Resolves with the first event (from `fromIndex` on) that matches, waiting up to `timeoutMs`. */
  waitFor(predicate: (event: OpenCodeV2Event) => boolean, options?: { timeoutMs?: number; fromIndex?: number; label?: string }): Promise<OpenCodeV2Event>;
  /** Events of one session (by `data.sessionID`, or `data.form.sessionID` for forms). */
  ofSession(sessionId: string): OpenCodeV2Event[];
  /** The stream as JSON lines. */
  toJsonl(): string;
  close(): void;
}

/** @description The session an event belongs to, as the bot routes it: `data.sessionID`, else `data.form.sessionID`. */
export function getEventSessionId(event: OpenCodeV2Event): string | undefined {
  const direct = event.data.sessionID;
  if (typeof direct === 'string') return direct;
  const form = event.data.form;
  if (typeof form === 'object' && form !== null && typeof (form as { sessionID?: unknown }).sessionID === 'string') {
    return (form as { sessionID: string }).sessionID;
  }
  return undefined;
}

const connectAttempts = 3;
const connectRetryPauseMs = 200;

/**
 * @description A connection error (`fetch failed`) is tried again, a bounded number of times: right after a server restart on the
 * same port, Node's fetch first reuses a pooled keep-alive socket of the stopped process and gets ECONNRESET. Such a request never
 * reached the server, so trying it again cannot repeat it.
 */
export async function connectWithRetry(connect: () => Promise<Response>): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await connect();
    } catch (error) {
      if (attempt >= connectAttempts || !(error instanceof TypeError)) throw error;
      await new Promise((resolve) => setTimeout(resolve, connectRetryPauseMs));
    }
  }
}

/**
 * @description Subscribe to `<baseUrl>/api/event` with the server's `authorization` header; resolves once the server has
 * answered with the stream (its `server.connected` frame is the first stored event).
 */
export async function openEventStream(baseUrl: string, authorization: string): Promise<OpenCodeV2EventStream> {
  const events: OpenCodeV2Event[] = [];
  const waiters = new Set<() => void>();
  const controller = new AbortController();
  const response = await connectWithRetry(() => fetch(`${baseUrl}/api/event`, {
    headers: { authorization, accept: 'text/event-stream' },
    signal: controller.signal,
  }));
  if (response.status !== 200 || !response.body) throw new Error(`GET /api/event answered ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  const store = (frame: string) => {
    const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { type?: unknown }).type !== 'string') return;
    const event = parsed as OpenCodeV2Event;
    events.push({ ...event, data: event.data ?? {} });
    for (const waiter of [...waiters]) waiter();
  };

  void (async () => {
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        store(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    }
  })().catch(() => {
    // The stream ends when the test closes it or the server stops; a waiter then times out with its own message.
  });

  return {
    events,
    waitFor: (predicate, options = {}) => new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 60_000;
      let checkedUpTo = options.fromIndex ?? 0;
      const check = () => {
        for (; checkedUpTo < events.length; checkedUpTo += 1) {
          const event = events[checkedUpTo];
          if (!predicate(event)) continue;
          clearTimeout(timer);
          waiters.delete(check);
          resolve(event);
          return;
        }
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        const seen = events.slice(-15).map((event) => event.type).join(', ');
        reject(new Error(`event ${options.label ?? '(predicate)'} did not come within ${timeoutMs} ms; last events: ${seen}`));
      }, timeoutMs);
      waiters.add(check);
      check();
    }),
    ofSession: (sessionId) => events.filter((event) => getEventSessionId(event) === sessionId),
    toJsonl: () => events.map((event) => JSON.stringify(event)).join('\n') + '\n',
    close: () => controller.abort(),
  };
}
