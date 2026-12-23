/**
 * @description How far the body of an upload really got, read from the HTTP request that carries it.
 *
 * The file's own stream cannot tell: Telegraf's multipart body reads it into memory at once, with no backpressure. Measured
 * against a server that read nothing yet, the stream of a 20 MB file had «ended» after 0.05 s. The request can: Node emits its
 * `finish` once the last byte of the body was handed to the operating system, and `drain` each time what was waiting in the
 * process went out. A request that was refused, reset or stalled before its whole body left never emits `finish`, so Telegram
 * cannot have the file.
 *
 * `finish` is not «Telegram has it»: the operating system may still hold up to its send buffer
 * ({@link socketSendBufferMaxBytes}).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';

/** The most an operating system keeps of a body it already took from the process: Linux's and macOS's default ceiling of a TCP send buffer. */
export const socketSendBufferMaxBytes = 4 * 1024 * 1024;

/** What the watcher of one upload is told about its request. */
export interface UploadRequestListener {
  /** The request exists: from now on it, not the file's stream, tells whether the body was sent. */
  handleRequestCreated: () => void;
  /** Some of the body left the process. */
  handleBodyProgress: () => void;
  /** The whole body left the process. */
  handleBodySent: () => void;
}

/** Node publishes every new client request here, synchronously, inside the async context of whoever makes it (Node >= 22.12). */
const requestCreatedChannelName = 'http.client.request.created';

const listenerStorage = new AsyncLocalStorage<UploadRequestListener>();
let isSubscribed = false;

function handleClientRequestCreated(message: unknown): void {
  const listener = listenerStorage.getStore();
  if (!listener || typeof message !== 'object' || message === null || !('request' in message)) return;
  const { request } = message;
  if (!(request instanceof ClientRequest)) return;
  request.on('drain', () => listener.handleBodyProgress());
  request.once('finish', () => listener.handleBodySent());
  listener.handleRequestCreated();
}

/** @description Run `send`, which makes ONE HTTP request, telling `listener` how far that request's body got. */
export function watchUploadRequest<TResult>(listener: UploadRequestListener, send: () => Promise<TResult>): Promise<TResult> {
  if (!isSubscribed) {
    diagnosticsChannel.subscribe(requestCreatedChannelName, handleClientRequestCreated);
    isSubscribed = true;
  }
  return listenerStorage.run(listener, send);
}
