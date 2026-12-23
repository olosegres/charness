/**
 * @description The harness's connection to the server, on a loopback stand-in: a wait for an event fails at once, with the
 * reason, when the stream ends (the server gone, a malformed frame, closed by the test) instead of running out its minutes; and a
 * request whose connection breaks is reported, never sent a second time. A wait whose own predicate throws fails alone, and an
 * answer that stops half-way is given up.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { openEventStream, type OpenCodeV2Event, type OpenCodeV2EventStream } from './eventStream';
import { openHttpResponse, readResponseBody } from './httpRequest';

/** Short enough for a test, long enough for a loopback answer. */
const shortIdleMs = 200;

const connectedFrame = 'data: {"type":"server.connected","data":{}}\n\n';

describe('the OpenCode 2 harness connection', () => {
  let server: http.Server;
  let baseUrl: string;
  let receivedMethods: string[];
  let eventResponse: http.ServerResponse | undefined;

  beforeEach(async () => {
    receivedMethods = [];
    server = http.createServer((request, response) => {
      receivedMethods.push(request.method ?? '');
      if (request.url === '/stalls') {
        response.write('half an answer');
        return;
      }
      if (request.url !== '/api/event') {
        // Taken, then the server "dies" before it answers.
        request.socket.destroy();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(connectedFrame);
      eventResponse = response;
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });

  const waitForNever = (stream: OpenCodeV2EventStream) => stream.waitFor((event) => event.type === 'never', { label: 'never' });

  test('stored events are found, also after the stream ended', async () => {
    const stream = await openEventStream(baseUrl, 'Basic x');
    await stream.waitFor((event) => event.type === 'server.connected');
    stream.close();
    const found = await stream.waitFor((event) => event.type === 'server.connected');
    assert.equal(found.type, 'server.connected');
    await assert.rejects(waitForNever(stream), /never did not come: the event stream ended \(the test closed it\)/);
  });

  test('the server going away fails a pending wait at once', async () => {
    const stream = await openEventStream(baseUrl, 'Basic x');
    await stream.waitFor((event) => event.type === 'server.connected');
    const waiting = assert.rejects(waitForNever(stream), /never did not come: the event stream ended .*server\.connected/);
    server.closeAllConnections();
    await waiting;
  });

  test('a malformed frame fails a pending wait and is named', async () => {
    const stream = await openEventStream(baseUrl, 'Basic x');
    const waiting = assert.rejects(waitForNever(stream), /malformed frame: \{broken/);
    eventResponse?.write('data: {broken\n\n');
    await waiting;
  });

  test('a predicate that throws fails its own wait with its own error; the stream and the other waits go on', async () => {
    const stream = await openEventStream(baseUrl, 'Basic x');
    const readFormId = (event: OpenCodeV2Event) => (event.data.form as { id: string }).id === 'form-1';
    // The first stored event throws at once; the next one throws when it arrives.
    await stream.waitFor((event) => event.type === 'server.connected');
    await assert.rejects(stream.waitFor(readFormId), TypeError);
    const throwing = assert.rejects(stream.waitFor(readFormId, { fromIndex: 1 }), TypeError);
    const waiting = stream.waitFor((event) => event.type === 'later', { timeoutMs: 5_000 });
    eventResponse?.write('data: {"type":"without.form","data":{}}\n\ndata: {"type":"later","data":{}}\n\n');
    await throwing;
    const later = await waiting;
    assert.equal(later.type, 'later');
    stream.close();
  });

  test('an answer that stops half-way is given up with the reason', async () => {
    const response = await openHttpResponse({ method: 'GET', url: `${baseUrl}/stalls`, headers: {} });
    await assert.rejects(readResponseBody(response, shortIdleMs), /the answer stopped: nothing came for 200 ms/);
  });

  test('a request the server took but did not answer is not sent again', async () => {
    await assert.rejects(openHttpResponse({ method: 'POST', url: `${baseUrl}/api/session/s/prompt`, headers: {}, body: '{}' }));
    assert.deepEqual(receivedMethods, ['POST']);
  });
});
