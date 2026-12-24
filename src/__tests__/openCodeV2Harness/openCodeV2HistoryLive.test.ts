/**
 * @description Coming back to a conversation on the bot's OpenCode 2 backend, on the REAL pinned binary reached as an
 * operator's own server: a turn marks what the topic saw, a new adapter (the bot after a restart) resumes the conversation
 * with its history, its context figures and its recent turns, the list and a rename are the server's, the recap counts what
 * ran meanwhile, a fork carries the history into a new conversation, and an id the server does not have is told apart from a
 * server that cannot answer.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { AgentBackendUnavailableError } from '../../adapters/backendUnavailableError';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import type { SessionKey } from '../../sessionKey';
import type { SeenWatermark } from '../../types';
import { resolveOpenCodeV2Binary } from './binary';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';
import { scriptedModelId, scriptedProviderId, startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const waitStepMs = 50;
const usage = { inputTokens: 100, outputTokens: 10, cachedTokens: 40 };
/** Shaped like an id of an OpenCode 1 conversation, which a moved instance still holds. */
const unknownSessionId = 'ses_0123456789abcdefABCDEFghij';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('coming back to a conversation of the OpenCode 2 backend on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '7' };
  let model: ScriptedModelServer;
  let server: OpenCodeV2Server;
  let adapter: OpenCodeV2Adapter;
  let folder: string;
  let outputs: string[];
  let watermarks: SeenWatermark[];
  let sessionId: string;

  function createAdapter(): OpenCodeV2Adapter {
    const created = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { ...process.env, OPENCODE_PASSWORD: server.password } });
    outputs = [];
    watermarks = [];
    created.on('output', (_topic: SessionKey, text: string) => outputs.push(text));
    created.setSeenWatermarkWriter((_topic, watermark) => watermarks.push(watermark));
    return created;
  }

  before(async () => {
    model = await startScriptedModel();
    server = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', model });
    folder = server.projects[0];
    adapter = createAdapter();
    await adapter.startSession(key, folder);
    sessionId = adapter.getOpenCodeSessionId(key) ?? '';
  });

  after(async () => {
    await adapter?.stopSessionAndWait(key);
    await server?.stop();
    await model?.close();
  });

  async function waitUntilIdle(): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    while (adapter.checkIsBusy(key)) {
      if (Date.now() > deadline) assert.fail(`the turn did not end\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
  }

  /** One prompt answered by the script; returns the model request the server made for it. */
  async function runTurn(text: string, answer: string) {
    const primaryBefore = model.requests.filter((request) => request.kind === 'primary').length;
    model.enqueue({ kind: 'text', text: answer, usage });
    adapter.sendInput(key, text);
    const request = await model.waitForPrimaryRequest(primaryBefore + 1, turnTimeoutMs);
    await waitUntilIdle();
    return JSON.stringify(request.body.input);
  }

  test('a turn marks the answer the topic saw; the conversation is listed and renamed', async () => {
    await runTurn('remember the word teapot', 'the word is kept');
    const last = watermarks.at(-1);
    assert.equal(last?.sessionId, sessionId);
    assert.match(last?.opencodeMessageId ?? '', /^msg_/);
    assert.deepEqual((await adapter.getSessions(key, folder)).map((session) => session.id), [sessionId]);
    assert.equal(await adapter.renameSession(key, 'The teapot'), null);
    assert.deepEqual((await adapter.getSessions(key, folder)).map((session) => session.title), ['The teapot']);
  });

  test('after a restart of the bot the conversation is resumed with its history and its figures', async () => {
    const seen = watermarks.at(-1) ?? null;
    // The bot that goes away: its adapter is dropped with everything it held.
    await adapter.stopSessionAndWait(key);
    adapter = createAdapter();
    await adapter.resumeSession(key, folder, sessionId, { isWithRecentContext: true });
    assert.equal(outputs.length, 1);
    assert.match(outputs[0], /remember the word teapot[\s\S]*the word is kept/);
    assert.equal(adapter.getCurrentModel(key), `${scriptedProviderId}/${scriptedModelId}`);
    assert.equal(await adapter.getContextUsedTokens(key), 110);

    const recap = await adapter.getReattachRecap(key, folder, sessionId, seen);
    assert.deepEqual([recap.missedCount, recap.isWatermarkKnown, recap.isActive], [0, true, false]);

    // A turn the topic is not told of, as one that ran while the bot was away.
    model.enqueue({ kind: 'text', text: 'done while you were out', usage });
    const posted = await server.request('POST', `/api/session/${sessionId}/prompt`, { text: 'carry on' });
    assert.equal(posted.status, 200);
    const deadline = Date.now() + turnTimeoutMs;
    let missed = await adapter.getReattachRecap(key, folder, sessionId, seen);
    while (missed.missedCount === 0 || missed.isActive) {
      if (Date.now() > deadline) assert.fail(`the turn did not end\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
      missed = await adapter.getReattachRecap(key, folder, sessionId, seen);
    }
    assert.equal(missed.missedCount, 1);
    assert.equal(missed.turns.at(-1)?.text, 'done while you were out');
    await waitUntilIdle();

    assert.match(await runTurn('which word was it?', 'teapot'), /remember the word teapot/);
  });

  test('a fork carries the history into a new conversation, and the topic goes on there', async () => {
    const forkId = await adapter.forkSession(key);
    assert.ok(forkId);
    assert.notEqual(forkId, sessionId);
    assert.equal(adapter.getOpenCodeSessionId(key), forkId);
    assert.match(await runTurn('and in the fork?', 'still teapot'), /remember the word teapot/);
    const listed = (await adapter.getSessions(key, folder)).map((session) => session.id);
    assert.deepEqual(listed.sort(), [sessionId, forkId].sort());
    assert.deepEqual(model.unscripted, []);
  });

  test('an id the server does not have is refused, unlike a server that cannot answer', async () => {
    const other: SessionKey = { ...key, thread: '8' };
    await assert.rejects(adapter.resumeSession(other, folder, unknownSessionId), (error: unknown) => error instanceof Error && !(error instanceof AgentBackendUnavailableError));
    assert.equal(adapter.checkIsActive(other), false);
  });
});
