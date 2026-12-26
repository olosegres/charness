/**
 * @description The real-binary harness itself, on the pinned OpenCode 2 (`CHARNESS_OPENCODE2_BIN`): what every later live test
 * relies on. The server starts on a private store and reports the pin; a session created at a project folder runs a scripted
 * text turn (events from `session.step.started` to `session.execution.succeeded`; the captured model request carries the
 * prompt, the scripted model id and the harness's credential), a scripted tool turn (the next model call carries the tool's
 * real output), a provider error the server retries, and a hanging turn the interrupt ends; a restart keeps the store; a call to a
 * remote model never leaves the machine; stopping leaves no process of the store behind.
 *
 * Run: `yarn test:live` (every live test outside `src/__tests__/live/`) or this file alone with the global setup. Unset variable → fails with a message;
 * skipped only on CI. Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { offlineEnvironment, pinnedOpenCodeV2Version, resolveOpenCodeV2Binary } from './binary';
import { getEventSessionId, type OpenCodeV2Event } from './eventStream';
import { claudeAgentProviderId } from '../../opencodePlugin/claudeAgentProvider';
import { connectFakeClaude, createFakeClaude, type FakeClaude } from './fakeClaudeSetup';
import { listProcessesWithEnvironmentEntry, getLocationQuery, scriptedModelId, startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
/** The refusal is local and immediate; a call that got out would be answered instead. */
const refusalTimeoutMs = 20_000;

interface DataEnvelope<T> {
  data: T;
}

interface SessionInfo {
  id: string;
  location: { directory: string };
}

describe('the OpenCode 2 live harness', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let server: OpenCodeV2Server;

  before(async () => {
    server = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '' });
  });

  after(async () => {
    await server?.stop();
  });

  const createSession = async (): Promise<SessionInfo> => {
    const created = await server.request<DataEnvelope<SessionInfo>>('POST', '/api/session', { location: { directory: server.projects[0] } });
    assert.equal(created.status, 200, created.text);
    assert.ok(created.json);
    return created.json.data;
  };

  const prompt = async (sessionId: string, text: string) => {
    const posted = await server.request('POST', `/api/session/${sessionId}/prompt`, { text, delivery: 'steer' });
    assert.equal(posted.status, 200, posted.text);
  };

  const isOfSession = (sessionId: string, type: string) => (event: OpenCodeV2Event) => event.type === type && getEventSessionId(event) === sessionId;

  test('the server runs the pin on a private store', async () => {
    const info = await server.request<{ version: string }>('GET', '/api/info');
    assert.equal(info.status, 200, info.text);
    assert.equal(info.json?.version, pinnedOpenCodeV2Version);
    assert.ok(server.root.startsWith(fs.realpathSync(os.tmpdir())), server.root);
  });

  test('a scripted text turn: events in order, the request captured whole', async () => {
    const session = await createSession();
    assert.equal(session.location.directory, server.projects[0]);
    server.model.enqueue({ kind: 'text', text: 'Hello from the script', chunks: 3 });
    const start = server.events.events.length;
    await prompt(session.id, 'say hello');
    const succeeded = await server.events.waitFor(isOfSession(session.id, 'session.execution.succeeded'), { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    const turn = server.events.ofSession(session.id).filter((event) => server.events.events.indexOf(event) >= start && server.events.events.indexOf(event) <= server.events.events.indexOf(succeeded));
    const types = turn.map((event) => event.type);
    for (const type of ['session.inbox.delivered', 'session.step.started', 'session.text.delta', 'session.text.ended', 'session.step.ended']) {
      assert.ok(types.includes(type), `${type} missing in ${types.join(', ')}`);
    }
    const deltas = turn.filter((event) => event.type === 'session.text.delta').map((event) => event.data.delta).join('');
    assert.equal(deltas, 'Hello from the script');

    const request = await server.model.waitForPrimaryRequest(1);
    assert.equal(request.body.model, scriptedModelId);
    assert.equal(request.headers.authorization, 'Bearer scripted-key');
    assert.match(JSON.stringify(request.body.input), /say hello/);
    assert.equal(server.model.unscripted.length, 0);
  });

  test('a scripted tool turn: the next model call carries the real tool output', async () => {
    const session = await createSession();
    const file = path.join(server.projects[0], 'note.txt');
    fs.writeFileSync(file, 'harness file content 4711\n');
    const before = server.model.requests.filter((entry) => entry.kind === 'primary').length;
    server.model.enqueue(
      { kind: 'toolCall', name: 'read', input: { path: file } },
      { kind: 'text', text: 'I read it.' },
    );
    const start = server.events.events.length;
    await prompt(session.id, 'read the note');
    await server.events.waitFor(isOfSession(session.id, 'session.execution.succeeded'), { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    const followUp = await server.model.waitForPrimaryRequest(before + 2);
    assert.match(JSON.stringify(followUp.body.input), /function_call_output[^]*harness file content 4711/);
    const toolEvents = server.events.ofSession(session.id).map((event) => event.type).filter((type) => type.startsWith('session.tool.'));
    assert.ok(toolEvents.includes('session.tool.success'), toolEvents.join(', '));
  });

  test('a provider error is retried by the server, then the turn succeeds', async () => {
    const session = await createSession();
    server.model.enqueue(
      { kind: 'error', status: 503, body: { error: { message: 'scripted overload', type: 'server_error' } } },
      { kind: 'text', text: 'after the retry' },
    );
    const start = server.events.events.length;
    await prompt(session.id, 'try twice');
    await server.events.waitFor(isOfSession(session.id, 'session.execution.succeeded'), { fromIndex: start, timeoutMs: 2 * turnTimeoutMs, label: 'execution.succeeded' });
    const types = server.events.ofSession(session.id).map((event) => event.type);
    assert.ok(types.includes('session.retry.scheduled'), types.join(', '));
  });

  test('a hanging turn ends on interrupt', async () => {
    const session = await createSession();
    server.model.enqueue({ kind: 'hang', text: 'thinking' });
    const start = server.events.events.length;
    await prompt(session.id, 'take your time');
    await server.events.waitFor(isOfSession(session.id, 'session.text.delta'), { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'text.delta' });
    const interrupted = await server.request('POST', `/api/session/${session.id}/interrupt?resume=false`);
    assert.ok(interrupted.status < 300, interrupted.text);
    await server.events.waitFor(isOfSession(session.id, 'session.execution.interrupted'), { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.interrupted' });
  });

  test('a restart keeps the store and its new event stream sees a turn', async () => {
    const session = await createSession();
    await server.restart();
    // The new process's own stream: a turn after the restart is seen whole (a stream opened before the new server listened would not be).
    server.model.enqueue({ kind: 'text', text: 'after the restart' });
    const start = server.events.events.length;
    await prompt(session.id, 'are you back?');
    await server.events.waitFor(isOfSession(session.id, 'session.execution.succeeded'), { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.succeeded after the restart' });
    const listed = await server.request<DataEnvelope<SessionInfo[]>>('GET', `/api/session?${getLocationQuery(server.projects[0])}`);
    assert.equal(listed.status, 200, listed.text);
    assert.ok(listed.json?.data.some((entry) => entry.id === session.id), listed.text.slice(0, 500));
  });

  test('a compaction is answered without a scripted turn', async () => {
    const session = await createSession();
    server.model.enqueue({ kind: 'text', text: 'something to summarize' });
    let start = server.events.events.length;
    await prompt(session.id, 'remember this');
    await server.events.waitFor(isOfSession(session.id, 'session.execution.succeeded'), { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    const before = server.model.requests.filter((entry) => entry.kind === 'compaction').length;
    start = server.events.events.length;
    const compacted = await server.request('POST', `/api/session/${session.id}/compact`, {});
    assert.equal(compacted.status, 200, compacted.text);
    await server.events.waitFor(isOfSession(session.id, 'session.compaction.ended'), { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'compaction.ended' });
    await server.model.waitForRequest('compaction', before + 1);
    assert.equal(server.model.unscripted.length, 0);
  });

  test('the server\'s own remote model is called through the proxy only, which refuses it', async () => {
    // A stand-in for the dead proxy of `offlineEnvironment`: what it hears is what would have left the machine.
    const heard: string[] = [];
    const proxy = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', (chunk) => {
        heard.push(chunk.toString().split('\r\n')[0]);
        socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    assert.ok(typeof address === 'object' && address !== null);
    const watched = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', environment: { HTTPS_PROXY: `http://127.0.0.1:${address.port}` } });
    try {
      const created = await watched.request<DataEnvelope<SessionInfo>>('POST', '/api/session', {
        model: { providerID: 'opencode', id: 'big-pickle' },
        location: { directory: watched.projects[0] },
      });
      const sessionId = created.json?.data.id;
      assert.ok(sessionId, created.text);
      await watched.request('POST', `/api/session/${sessionId}/prompt`, { text: 'hello' });
      await watched.events.waitFor(isOfSession(sessionId, 'session.retry.scheduled'), { timeoutMs: refusalTimeoutMs, label: 'the refused call' });
      assert.ok(heard.includes('CONNECT opencode.ai:443 HTTP/1.1'), heard.join(', '));
    } finally {
      await watched.stop();
      proxy.close();
    }
  });

  test('the server runs behind the dead proxy', { skip: process.platform === 'linux' ? false : 'reading a process\'s environment needs /proc (Linux)' }, () => {
    const ofStore = listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${path.join(server.root, 'data')}`);
    const guarded = listProcessesWithEnvironmentEntry(`HTTPS_PROXY=${offlineEnvironment.HTTPS_PROXY}`);
    assert.ok(ofStore.length > 0);
    assert.deepEqual(ofStore.filter((pid) => !guarded.includes(pid)), []);
  });

  // The processes are found through Linux's /proc; elsewhere the list is always empty and would prove nothing.
  test('stop leaves no process behind', { skip: process.platform === 'linux' ? false : 'finding a store\'s processes needs /proc (Linux)' }, async () => {
    const marker = `XDG_DATA_HOME=${path.join(server.root, 'data')}`;
    assert.notDeepEqual(listProcessesWithEnvironmentEntry(marker), [], 'the running server is found by its store');
    await server.stop();
    assert.deepEqual(listProcessesWithEnvironmentEntry(marker), []);
    assert.equal(fs.existsSync(server.root), false);
  });
});

describe('the OpenCode 2 live harness with the stand-in claude', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let server: OpenCodeV2Server;
  let fake: FakeClaude;
  let directory: string;

  before(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
    fake = createFakeClaude(directory);
    server = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', environment: fake.environment });
  });

  after(async () => {
    await server?.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test('a turn on a claude-agent model reaches the stand-in', async () => {
    await connectFakeClaude(server, server.projects[0]);
    const created = await server.request<{ data: { id: string } }>('POST', '/api/session', {
      location: { directory: server.projects[0] },
      model: { providerID: claudeAgentProviderId, id: 'opus' },
    });
    assert.equal(created.status, 200, created.text);
    const sessionId = created.json?.data.id ?? '';
    const start = server.events.events.length;
    const posted = await server.request('POST', `/api/session/${sessionId}/prompt`, { text: 'are you the stand-in?' });
    assert.equal(posted.status, 200, posted.text);
    await server.events.waitFor((event) => event.type === 'session.execution.succeeded' && getEventSessionId(event) === sessionId, { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    assert.ok(fake.readMessages().some((texts) => texts.some((text) => text.includes('are you the stand-in?'))), JSON.stringify(fake.readMessages()));
  });
});
