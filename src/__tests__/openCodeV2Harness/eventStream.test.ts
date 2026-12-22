/**
 * @description The harness's connection to the server, on a loopback stand-in: a wait for an event fails at once, with the
 * reason, when the stream ends (the server gone, a malformed frame, closed by the test) instead of running out its minutes; and a
 * request whose connection breaks is reported, never sent a second time.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { openEventStream, type OpenCodeV2EventStream } from './eventStream';
import { openHttpResponse } from './httpRequest';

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

  test('a request the server took but did not answer is not sent again', async () => {
    await assert.rejects(openHttpResponse({ method: 'POST', url: `${baseUrl}/api/session/s/prompt`, headers: {}, body: '{}' }));
    assert.deepEqual(receivedMethods, ['POST']);
  });
});
