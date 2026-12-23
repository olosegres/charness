/**
 * @description The scripted model alone, without the OpenCode binary: it tells the four kinds of call apart, answers the
 * server's side calls without taking a scripted primary turn, and reads a compressed request body.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { openHttpResponse, readResponseBody } from './httpRequest';
import { defaultCompactionSummary, startScriptedModel, type ScriptedModelServer } from './scriptedModel';

const userMessage = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });

describe('the scripted model', () => {
  let model: ScriptedModelServer;

  before(async () => {
    model = await startScriptedModel();
  });

  after(async () => {
    await model.close();
  });

  const post = async (body: unknown, headers: Record<string, string> = {}, compress?: (text: string) => Buffer) => {
    const text = JSON.stringify(body);
    const response = await openHttpResponse({
      method: 'POST',
      url: `${model.baseUrl}/responses`,
      headers: { 'content-type': 'application/json', ...headers },
      body: compress ? compress(text) : text,
    });
    return { status: response.statusCode, text: await readResponseBody(response) };
  };

  const ofSession = { 'x-opencode-session-id': 'ses_example' };

  test('a summary call is answered without a scripted turn, whatever opens it', async () => {
    model.enqueue({ kind: 'text', text: 'the primary answer' });
    const summary = await post({ input: [userMessage('hello'), userMessage('You MUST summarize the conversation above into ...')] }, ofSession);
    assert.equal(summary.status, 200);
    assert.ok(summary.text.includes(JSON.stringify(defaultCompactionSummary).slice(1, -1)), summary.text);
    assert.equal(model.requests.at(-1)?.kind, 'compaction');
    assert.equal(model.pending(), 1, 'the primary turn is still queued');
  });

  test('a message that only quotes a summary prompt stays a primary call', async () => {
    const answer = await post({ input: [userMessage('what does "You MUST summarize the conversation above" do?')] }, ofSession);
    assert.equal(model.requests.at(-1)?.kind, 'primary');
    assert.ok(answer.text.includes('the primary answer'), answer.text);
  });

  test('a call that names no session is a generation, with its own queue', async () => {
    model.enqueueGenerate({ kind: 'text', text: 'queued generation' });
    const answer = await post({ input: [userMessage('summarize this page')] });
    assert.equal(model.requests.at(-1)?.kind, 'generate');
    assert.ok(answer.text.includes('queued generation'), answer.text);
  });

  for (const [encoding, compress] of [['gzip', zlib.gzipSync], ['zstd', zlib.zstdCompressSync]] as const) {
    test(`a ${encoding} body is read like a plain one`, async () => {
      model.enqueueCompaction({ kind: 'text', text: `summary of ${encoding}` });
      const answer = await post({ input: [userMessage('Update the existing checkpoint in the conversation above into one.')] },
        { ...ofSession, 'content-encoding': encoding }, (text) => compress(text));
      assert.equal(answer.status, 200, answer.text);
      assert.equal(model.requests.at(-1)?.kind, 'compaction');
      assert.ok(answer.text.includes(`summary of ${encoding}`), answer.text);
    });
  }
});
