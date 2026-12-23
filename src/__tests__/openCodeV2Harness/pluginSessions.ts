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

const turnTimeoutMs = 120_000;

let lastIdNumber = 0;

/** A message id that sorts after every one made before it, here or by the server. */
export function createAscendingId(): string {
  lastIdNumber += 1;
  const stamp = ((BigInt(Date.now()) * 0x1000n + BigInt(lastIdNumber)) & 0xffffffffffffn).toString(16).padStart(12, '0');
  return `msg_${stamp}${'TestIdSuffix'.padEnd(14, 'x')}`;
}

export function createPluginSessions(getServer: () => OpenCodeV2Server) {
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

  const post = async (sessionId: string, text: string, extra: object = {}) => {
    const posted = await getServer().request('POST', `/api/session/${sessionId}/prompt`, { text, ...extra });
    assert.equal(posted.status, 200, posted.text);
  };

  /** A prompt and the end of its turn. */
  const say = async (sessionId: string, text: string, extra: object = {}) => {
    const from = getServer().events.events.length;
    await post(sessionId, text, extra);
    await waitForSessionEvent(sessionId, /^session\.execution\.(succeeded|failed)$/, from);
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
