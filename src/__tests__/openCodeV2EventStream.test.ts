/**
 * @description The bot's one subscription to OpenCode 2's event stream (`openCodeV2/eventStream.ts`) against a local server:
 * frames cut anywhere, a comment as the heartbeat, a silent socket taken as dead, and reconnects.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { OpenCodeV2EventStream } from '../openCodeV2/eventStream';

const stallTimeoutMs = 300;
const reconnectDelayMs = 20;
const heartbeatEveryMs = 50;
const waitStepMs = 10;
const waitLimitMs = 5_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + waitLimitMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`did not happen: ${label}`);
    await sleep(waitStepMs);
  }
}

describe('the OpenCode 2 event stream', () => {
  let server: http.Server;
  let stream: OpenCodeV2EventStream | null = null;
  const connections: http.ServerResponse[] = [];
  const events: unknown[] = [];
  let reconnects = 0;
  let drops = 0;
  let refusals = 0;

  afterEach(async () => {
    stream?.close();
    stream = null;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    connections.length = 0;
    events.length = 0;
    reconnects = 0;
    drops = 0;
    refusals = 0;
  });

  /** A server whose stream opens with `server.connected`, after refusing the first `refused` requests. */
  async function open(options: { refused?: number; stallMs?: number } = {}): Promise<OpenCodeV2EventStream> {
    server = http.createServer((request, response) => {
      assert.equal(request.url, '/api/event');
      assert.equal(request.headers.authorization, 'Basic x');
      if (refusals < (options.refused ?? 0)) {
        refusals += 1;
        response.writeHead(503).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"type":"server.connected","data":{}}\n\n');
      connections.push(response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    stream = new OpenCodeV2EventStream({
      connect: async () => ({ baseUrl: `http://127.0.0.1:${address.port}`, authorization: 'Basic x' }),
      onEvent: (event) => events.push(event),
      onDropped: () => {
        drops += 1;
      },
      onReconnected: () => {
        reconnects += 1;
      },
      stallTimeoutMs: options.stallMs ?? stallTimeoutMs,
      reconnectDelayMs,
    });
    return stream;
  }

  const types = () => events.map((event) => (typeof event === 'object' && event !== null && 'type' in event ? event.type : null));

  test('frames cut anywhere are read whole; a comment and a frame that is no JSON are passed over', async () => {
    const opened = await open({ stallMs: waitLimitMs });
    await opened.waitConnected();
    connections[0].write(': heartbeat\n\ndata: not json\n\ndata: {"type":"a.');
    await sleep(heartbeatEveryMs);
    connections[0].write('b"}\r\n\r\ndata: {"type":"c"}\n');
    connections[0].write('\n');
    await waitUntil(() => events.length === 3, 'the events');
    assert.deepEqual(types(), ['server.connected', 'a.b', 'c']);
    assert.equal(reconnects, 0);
  });

  test('heartbeats keep the stream; a silent one is opened again and said to be', async () => {
    const opened = await open();
    await opened.waitConnected();
    const beat = setInterval(() => connections[0].write(': heartbeat\n\n'), heartbeatEveryMs);
    await sleep(stallTimeoutMs * 2);
    clearInterval(beat);
    assert.equal(connections.length, 1);
    await waitUntil(() => reconnects === 1, 'the reconnect');
    assert.equal(connections.length, 2);
  });

  test('a stream the server ends is opened again', async () => {
    const opened = await open({ stallMs: waitLimitMs });
    await opened.waitConnected();
    connections[0].end();
    await waitUntil(() => reconnects === 1, 'the reconnect');
  });

  test('a server that refuses at first is asked again until it answers', async () => {
    const opened = await open({ refused: 3 });
    await opened.waitConnected(waitLimitMs);
    assert.equal(refusals, 3);
    assert.equal(reconnects, 0, 'the first opening is no reconnect');
  });

  // A server that came and went between two tries leaves no other sign.
  test('every connection that ends is told, one that never opened too', async () => {
    const opened = await open({ stallMs: waitLimitMs });
    await opened.waitConnected();
    assert.equal(drops, 0);
    // The next two tries are refused.
    refusals = -2;
    connections[0].end();
    await waitUntil(() => reconnects === 1, 'the reconnect');
    assert.equal(drops, 3, 'the open one and two refused tries');
  });

  test('a caller that waits is refused when the stream does not open in time, and when it is closed', async () => {
    const opened = await open({ refused: 1_000 });
    await assert.rejects(opened.waitConnected(heartbeatEveryMs), /did not open within/);
    const waiting = assert.rejects(opened.waitConnected(), /closed/);
    opened.close();
    await waiting;
  });
});
