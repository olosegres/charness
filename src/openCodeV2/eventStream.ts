/**
 * @description The bot's ONE subscription to `GET /api/event` of the OpenCode 2 server, which carries the events of every
 * session. It reconnects by itself for as long as it is open, asking `connect` for the server each time (a restarted server
 * may listen elsewhere), and takes a stream that stays silent for {@link defaultStallTimeoutMs} as dead. The stream has no
 * replay: after a reconnect `onReconnected` tells the reader that events may have been missed.
 */

/** The server sends a `: heartbeat` comment every 15 s (measured on 2.5.1); four missed ones and the socket is taken as dead. */
const defaultStallTimeoutMs = 60_000;
const defaultReconnectDelayMs = 500;
const maxReconnectDelayMs = 30_000;
/** How long a caller waits for the stream to be open before its own step fails. */
const defaultConnectWaitMs = 30_000;

export interface OpenCodeV2EventStreamTarget {
  baseUrl: string;
  /** The `authorization` header value. */
  authorization: string;
}

export interface OpenCodeV2EventStreamOptions {
  connect: () => Promise<OpenCodeV2EventStreamTarget>;
  /** Every frame as sent, parsed. */
  onEvent: (event: unknown) => void;
  /** A connection ended, or a try did not open one: whatever answers next at this address may be another server. */
  onDropped?: () => void;
  /** The stream is open again after a drop. */
  onReconnected: () => void;
  /** Test seams. */
  stallTimeoutMs?: number;
  reconnectDelayMs?: number;
}

interface ConnectWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

export class OpenCodeV2EventStream {
  private isClosed = false;
  private isConnected = false;
  private hasConnected = false;
  private controller: AbortController | null = null;
  private wakeReconnect: (() => void) | null = null;
  private readonly waiters = new Set<ConnectWaiter>();

  constructor(private readonly options: OpenCodeV2EventStreamOptions) {
    void this.run();
  }

  /** @description Resolves once the stream is open (the server has said `server.connected`); rejects when it is not within `timeoutMs`, or closed. */
  waitConnected(timeoutMs: number = defaultConnectWaitMs): Promise<void> {
    if (this.isClosed) return Promise.reject(new Error('the OpenCode event stream is closed'));
    if (this.isConnected) return Promise.resolve();
    // A wait ahead of the next try: whoever asks now wants the stream now.
    this.wakeReconnect?.();
    return new Promise((resolve, reject) => {
      const waiter: ConnectWaiter = {
        resolve: () => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          reject(error);
        },
      };
      const timer = setTimeout(() => waiter.reject(new Error(`the OpenCode event stream did not open within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.add(waiter);
    });
  }

  close(): void {
    this.isClosed = true;
    this.isConnected = false;
    this.controller?.abort();
    this.wakeReconnect?.();
    for (const waiter of [...this.waiters]) waiter.reject(new Error('the OpenCode event stream is closed'));
  }

  /** One connection after another, with a growing pause while none gets through. */
  private async run(failures = 0): Promise<void> {
    if (this.isClosed) return;
    let isOpened = false;
    try {
      isOpened = await this.readOnce();
    } catch (error) {
      if (this.isClosed) return;
      console.warn('[OpenCode 2] the event stream failed:', error instanceof Error ? error.message : error);
    }
    this.isConnected = false;
    if (this.isClosed) return;
    this.options.onDropped?.();
    // A stream that had opened starts the pauses over.
    const failureCount = isOpened ? 0 : failures + 1;
    const delayMs = Math.min((this.options.reconnectDelayMs ?? defaultReconnectDelayMs) * 2 ** failureCount, maxReconnectDelayMs);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      this.wakeReconnect = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wakeReconnect = null;
    // Not awaited: an awaited recursion would keep every earlier connection's frame alive.
    void this.run(failureCount);
  }

  /** Read one connection to its end; `true` when it had opened. */
  private async readOnce(): Promise<boolean> {
    const target = await this.options.connect();
    if (this.isClosed) return false;
    const controller = new AbortController();
    this.controller = controller;
    const stallTimeoutMs = this.options.stallTimeoutMs ?? defaultStallTimeoutMs;
    let stallTimer = setTimeout(() => controller.abort(), stallTimeoutMs);
    let isOpened = false;
    try {
      const response = await fetch(`${target.baseUrl}/api/event`, {
        headers: { authorization: target.authorization, accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`GET /api/event → ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => controller.abort(), stallTimeoutMs);
        buffer += decoder.decode(chunk.value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          if (this.readFrame(frame)) isOpened = true;
        }
      }
    } catch (error) {
      // A drop of an open stream is a reconnect like any other; say why and go on.
      if (!isOpened) throw error;
      if (!this.isClosed) console.warn('[OpenCode 2] the event stream dropped:', error instanceof Error ? error.message : error);
    } finally {
      clearTimeout(stallTimer);
      this.controller = null;
    }
    return isOpened;
  }

  /** Hand one frame on; `true` for the frame that opens the stream. A comment (the heartbeat) has no data. */
  private readFrame(frame: string): boolean {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trimStart())
      .join('\n');
    if (!data) return false;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      console.warn('[OpenCode 2] an event of the stream is not JSON, skipped');
      return false;
    }
    const isOpening = typeof event === 'object' && event !== null && 'type' in event && event.type === 'server.connected';
    if (isOpening) {
      this.isConnected = true;
      for (const waiter of [...this.waiters]) waiter.resolve();
      if (this.hasConnected) this.options.onReconnected();
      this.hasConnected = true;
    }
    try {
      this.options.onEvent(event);
    } catch (error) {
      // One event the bot cannot handle must not take the stream down.
      console.error('[OpenCode 2] an event could not be handled:', error);
    }
    return isOpening;
  }
}
