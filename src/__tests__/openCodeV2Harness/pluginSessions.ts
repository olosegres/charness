/**
 * @description What a live test of the Charness plugin does with a server's sessions: create, prompt and wait for the turn,
 * call the plugin's methods, compact through it.
 *
 * Matches neither runner glob.
 */

import * as assert from 'node:assert/strict';
import { callCharnessRpc } from './charnessPlugin';
import { getEventSessionId, type OpenCodeV2Event } from './eventStream';
import type { OpenCodeV2Server } from './server';

/** What of the server the helpers use. */
export type PluginSessionsServer = Pick<OpenCodeV2Server, 'events' | 'projects' | 'request'>;

const turnTimeoutMs = 120_000;

let lastIdNumber = 0;

/** A message id that sorts after every one made before it, here or by the server. */
export function createAscendingId(): string {
  lastIdNumber += 1;
  const stamp = ((BigInt(Date.now()) * 0x1000n + BigInt(lastIdNumber)) & 0xffffffffffffn).toString(16).padStart(12, '0');
  return `msg_${stamp}${'TestIdSuffix'.padEnd(14, 'x')}`;
}

export function createPluginSessions(getServer: () => PluginSessionsServer) {
  const createSession = async (body: object = {}): Promise<string> => {
    const server = getServer();
    const created = await server.request<{ data: { id: string } }>('POST', '/api/session', { location: { directory: server.projects[0] }, ...body });
    assert.equal(created.status, 200, created.text);
    return created.json?.data.id ?? '';
  };

  const waitForSessionEvent = (sessionId: string, type: RegExp, fromIndex: number): Promise<OpenCodeV2Event> => getServer().events.waitFor(
    (event) => type.test(event.type) && getEventSessionId(event) === sessionId,
    { fromIndex, timeoutMs: turnTimeoutMs, label: type.source },
  );

  /** Answers the id the server admitted the prompt under. */
  const post = async (sessionId: string, text: string, extra: object = {}): Promise<string> => {
    const posted = await getServer().request<{ data: { id: string } }>('POST', `/api/session/${sessionId}/prompt`, { text, ...extra });
    assert.equal(posted.status, 200, posted.text);
    return posted.json?.data.id ?? '';
  };

  /**
   * A prompt and the end of ITS turn: the first end of an execution after the prompt was delivered. An end that comes before it is
   * another execution's — a compaction has one too, a moment after `session.compaction.ended`.
   */
  const say = async (sessionId: string, text: string, extra: object = {}) => {
    const { events } = getServer();
    const fromIndex = events.events.length;
    const promptId = await post(sessionId, text, extra);
    const delivered = await events.waitFor(
      (event) => event.type === 'session.inbox.delivered' && event.data.inboxID === promptId,
      { fromIndex, timeoutMs: turnTimeoutMs, label: `the delivery of ${promptId}` },
    );
    await waitForSessionEvent(sessionId, /^session\.execution\.(succeeded|failed)$/, events.events.indexOf(delivered) + 1);
  };

  const rpc = <T>(method: string, input: object, directory = getServer().projects[0]) => callCharnessRpc<T>(getServer(), directory, method, input);

  const compactByRpc = (sessionId: string, id: string, instruction?: string) => rpc<{ id: string }>('compact', { sessionID: sessionId, id, ...(instruction === undefined ? {} : { instruction }) });

  /** A compaction asked from the plugin and how it ended. */
  const compact = async (sessionId: string, instruction?: string, id = createAscendingId()) => {
    const from = getServer().events.events.length;
    const answer = await compactByRpc(sessionId, id, instruction);
    assert.equal(answer.output?.id, id, answer.response.text);
    return waitForSessionEvent(sessionId, /^session\.compaction\.(ended|failed)$/, from);
  };

  return { createSession, waitForSessionEvent, post, say, rpc, compactByRpc, compact };
}
