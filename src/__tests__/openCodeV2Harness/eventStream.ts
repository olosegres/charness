/**
 * @description One subscription to the real server's `GET /api/event` SSE stream, kept for the whole test: every frame is
 * parsed and stored in arrival order, so a test waits for an event by predicate and, at the end, writes the stream as a
 * fixture for the fast fake (`toJsonl`). Heartbeats (`: heartbeat` comment lines) are not events and are not stored.
 *
 * Matches neither runner glob.
 */

import { openHttpResponse } from './httpRequest';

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
  /** Resolves with the first event (from `fromIndex` on) that matches, waiting up to `timeoutMs`; rejects at once when the stream has ended, or with the predicate's own error when it throws. */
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

/** Someone waiting for an event: looks at what is stored, or is told that nothing more will come. */
interface EventWaiter {
  check(): void;
  fail(reason: string): void;
}

/** @description The event of one SSE frame, `undefined` for a comment (a heartbeat); throws on a frame that is no V2 event. */
function parseFrame(frame: string): OpenCodeV2Event | undefined {
  const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
  if (!data) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error(`malformed frame: ${data.slice(0, 200)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { type?: unknown }).type !== 'string') {
    throw new Error(`a frame without an event type: ${data.slice(0, 200)}`);
  }
  const event = parsed as OpenCodeV2Event;
  return { ...event, data: event.data ?? {} };
}

/**
 * @description Subscribe to `<baseUrl>/api/event` with the server's `authorization` header; resolves once the server has
 * answered with the stream (its `server.connected` frame is the first stored event). When the stream ends — closed by the test,
 * the server gone, a malformed frame — every pending and later `waitFor` that has no match stored fails at once with the reason.
 */
export async function openEventStream(baseUrl: string, authorization: string, headers: Record<string, string> = {}): Promise<OpenCodeV2EventStream> {
  const events: OpenCodeV2Event[] = [];
  const waiters = new Set<EventWaiter>();
  let endReason: string | undefined;
  const response = await openHttpResponse({
    method: 'GET',
    url: `${baseUrl}/api/event`,
    headers: { ...headers, authorization, accept: 'text/event-stream' },
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(`GET /api/event answered ${response.statusCode}`);
  }

  const end = (reason: string) => {
    if (endReason !== undefined) return;
    endReason = reason;
    response.destroy();
    for (const waiter of [...waiters]) waiter.fail(`the event stream ended (${reason})`);
  };

  const readFrames = async () => {
    response.setEncoding('utf8');
    let buffer = '';
    for await (const chunk of response) {
      const frames = `${buffer}${chunk}`.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const event = parseFrame(frame);
        if (!event) continue;
        events.push(event);
        for (const waiter of [...waiters]) waiter.check();
      }
    }
  };
  readFrames().then(
    () => end('the server ended the stream'),
    (error: Error) => end(error.message),
  );

  return {
    events,
    waitFor: (predicate, options = {}) => new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 60_000;
      let checkedUpTo = options.fromIndex ?? 0;
      const settle = () => {
        clearTimeout(timer);
        waiters.delete(waiter);
      };
      const fail = (reason: string) => {
        settle();
        const seen = events.slice(-15).map((event) => event.type).join(', ');
        reject(new Error(`event ${options.label ?? '(predicate)'} did not come: ${reason}; last events: ${seen}`));
      };
      const check = () => {
        let index: number;
        try {
          index = events.findIndex((event, position) => position >= checkedUpTo && predicate(event));
        } catch (error) {
          // The test's own predicate failed: this wait's error alone, never the end of the stream the others read.
          settle();
          reject(error);
          return;
        }
        checkedUpTo = events.length;
        if (index < 0) return;
        settle();
        resolve(events[index]);
      };
      const waiter: EventWaiter = { check, fail };
      const timer = setTimeout(() => fail(`not within ${timeoutMs} ms`), timeoutMs);
      waiters.add(waiter);
      check();
      if (endReason !== undefined && waiters.has(waiter)) fail(`the event stream ended (${endReason})`);
    }),
    ofSession: (sessionId) => events.filter((event) => getEventSessionId(event) === sessionId),
    toJsonl: () => events.map((event) => JSON.stringify(event)).join('\n') + '\n',
    close: () => end('the test closed it'),
  };
}
