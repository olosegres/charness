/**
 * @description The harness's HTTP: every request goes out ONCE, on a connection of its own. No pooled keep-alive socket means a
 * request after a server restart on the same port can never pick up a dead socket of the stopped process, so nothing has to be
 * retried — and nothing may be: a connection error does not say whether the server already took the request, and a prompt the
 * harness sent again by itself would fake or hide the very double execution the live tests look for.
 *
 * Matches neither runner glob.
 */

import * as http from 'node:http';

/** How long the server may stay silent before it answers a request. */
const responseTimeoutMs = 5 * 60_000;
/** How long an answer that has begun may bring nothing before it is given up. */
const bodyIdleTimeoutMs = 5 * 60_000;

export interface HarnessRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | Buffer;
}

/** @description Send one request; resolves with the response once its headers arrived (the body is still to be read). */
export function openHttpResponse(request: HarnessRequest): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const outgoing = http.request(request.url, { method: request.method, headers: request.headers, agent: false });
    const timer = setTimeout(
      () => outgoing.destroy(new Error(`${request.method} ${request.url} got no answer within ${responseTimeoutMs} ms`)),
      responseTimeoutMs,
    );
    outgoing.once('response', (response) => {
      clearTimeout(timer);
      resolve(response);
    });
    outgoing.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    outgoing.end(request.body);
  });
}

/**
 * @description The whole body of an answer, given up with an error when nothing comes for `idleTimeoutMs`: a server that hangs in the
 * middle of its answer must not hold the test without a word. Not for the event stream, which is quiet for as long as it likes.
 */
export function readResponseBody(response: http.IncomingMessage, idleTimeoutMs: number = bodyIdleTimeoutMs): Promise<string> {
  response.setTimeout(idleTimeoutMs, () => response.destroy(new Error(`the answer stopped: nothing came for ${idleTimeoutMs} ms`)));
  return readHttpBody(response);
}

/** @description The whole body of a request, as the bytes sent (it may be compressed). */
export async function readHttpBodyBytes(message: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** @description The whole body of a request or a response, as text. */
export async function readHttpBody(message: http.IncomingMessage): Promise<string> {
  message.setEncoding('utf8');
  let text = '';
  for await (const chunk of message) text += chunk;
  return text;
}
