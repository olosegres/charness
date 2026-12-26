/**
 * @description The live tests' `say` ends with ITS turn, on a loopback stand-in for the server. OpenCode 2 also ends an execution
 * for a compaction, a moment after `session.compaction.ended`; a `say` that took that end for its own answered with the request
 * before, and what the test did next (a restart of the server) met a turn still running: one scripted answer was left over and
 * every later one went to the wrong question.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { openEventStream, type OpenCodeV2EventStream } from './eventStream';
import { createPluginSessions } from './pluginSessions';
import type { OpenCodeV2Response } from './server';

const sessionID = 'ses_one';
const promptId = 'msg_prompt';

describe('what the live tests say to a session', () => {
  let server: http.Server;
  let events: OpenCodeV2EventStream;
  let eventResponse: http.ServerResponse;

  /** One frame, and the wait until the stream has stored it: the server's events may come one by one. */
  const emit = async (type: string, data: object = {}) => {
    const fromIndex = events.events.length;
    eventResponse.write(`data: ${JSON.stringify({ type, data: { sessionID, ...data } })}\n\n`);
    await events.waitFor((event) => event.type === type, { fromIndex });
  };

  beforeEach(async () => {
    server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.flushHeaders();
      eventResponse = response;
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    events = await openEventStream(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'Basic x');
  });

  afterEach(async () => {
    events.close();
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });

  const admitPrompt = async <T>(): Promise<OpenCodeV2Response<T>> => {
    const text = JSON.stringify({ data: { id: promptId, sessionID, type: 'user' } });
    return { status: 200, text, json: JSON.parse(text) as T, contentType: 'application/json' };
  };

  /** Say something; tells whether it has ended yet. */
  const startSaying = () => {
    const { say } = createPluginSessions(() => ({ events, projects: ['/project'], request: admitPrompt }));
    const said = { isEnded: false, ended: Promise.resolve() };
    said.ended = say(sessionID, 'go on').then(() => {
      said.isEnded = true;
    });
    return said;
  };

  for (const end of ['succeeded', 'failed']) {
    test(`the end of the compaction before it is not the end of the turn, its own is (${end})`, async () => {
      await emit('session.compaction.ended', { reason: 'manual' });
      const said = startSaying();
      await emit('session.execution.succeeded');
      await emit('session.inbox.enqueued', { inboxID: promptId });
      await emit('session.execution.started');
      await emit('session.inbox.delivered', { inboxID: promptId });
      assert.equal(said.isEnded, false, 'it goes on until its own turn has ended');
      await emit(`session.execution.${end}`);
      await said.ended;
    });
  }

  test('the turn of another message, or of another conversation, is not its own either', async () => {
    const said = startSaying();
    await emit('session.inbox.delivered', { inboxID: 'msg_earlier' });
    await emit('session.execution.succeeded');
    await emit('session.inbox.delivered', { inboxID: promptId });
    await emit('session.execution.succeeded', { sessionID: 'ses_other' });
    assert.equal(said.isEnded, false);
    await emit('session.execution.succeeded');
    await said.ended;
  });
});
