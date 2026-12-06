/**
 * @description The output-trace `recv` middleware records a preview of every
 * incoming message. While a thread is in the pending `/connect` state the next
 * plain text message IS a provider API key, and an inline `/connect <key>`
 * carries the key in its arguments — neither may land in the on-disk trace.
 * `getRecvTracePreview` is the pure decision layer the middleware applies at
 * record time.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  checkIsConnectCommandText,
  getRecvTracePreview,
  redactedConnectCommandPreview,
  redactedConnectKeyPreview,
  redactedKeyShapedPreview,
} from '../utils/recvPreviewRedaction';

const pastedApiKey = 'sk-proj-AbCdEf0123456789';

test('pending-connect thread: pasted key text is fully redacted', () => {
  assert.equal(getRecvTracePreview(pastedApiKey, true), redactedConnectKeyPreview);
  // Leading whitespace must not defeat the redaction.
  assert.equal(getRecvTracePreview(`  ${pastedApiKey}`, true), redactedConnectKeyPreview);
});

test('pending-connect thread: a command text cancels the flow and is not a secret', () => {
  assert.equal(getRecvTracePreview('/status', true), '/status');
});

test('normal thread: plain text preview is unchanged', () => {
  assert.equal(getRecvTracePreview('fix the login bug', false), 'fix the login bug');
  assert.equal(getRecvTracePreview('/status', false), '/status');
});

test('inline /connect arguments are redacted regardless of pending state', () => {
  assert.equal(getRecvTracePreview(`/connect ${pastedApiKey}`, false), redactedConnectCommandPreview);
  assert.equal(
    getRecvTracePreview(`/connect openai ${pastedApiKey}`, true),
    redactedConnectCommandPreview,
  );
  // Bot-mention form used in groups.
  assert.equal(
    getRecvTracePreview(`/connect@some_bot ${pastedApiKey}`, false),
    redactedConnectCommandPreview,
  );
});

test('checkIsConnectCommandText matches only the /connect command itself', () => {
  assert.equal(checkIsConnectCommandText('/connect'), true);
  assert.equal(checkIsConnectCommandText('/connect openai'), true);
  assert.equal(checkIsConnectCommandText('/connect@some_bot'), true);
  assert.equal(checkIsConnectCommandText('/connected'), false);
  assert.equal(checkIsConnectCommandText('tell me about /connect'), false);
});

test('every key-shaped token is redacted wherever it was typed: /accounts arguments, a bare pasted key, one inside an assignment', () => {
  const googleKey = `AIza${'Qx7'.repeat(12)}abc`;
  const openRouterKey = `sk-or-v1-${'0a1b2c3d'.repeat(8)}`;
  const bareKey = 'cO9hErE4kEy7aBcD3fGh8iJkL2mNoP5qRsT6uVwX';
  assert.equal(getRecvTracePreview(`/accounts add ${googleKey}`, false), `/accounts add ${redactedKeyShapedPreview}`);
  assert.equal(getRecvTracePreview(`/accounts use ${openRouterKey}`, false), `/accounts use ${redactedKeyShapedPreview}`);
  assert.equal(getRecvTracePreview(bareKey, false), redactedKeyShapedPreview);
  assert.equal(getRecvTracePreview(`here: key=${googleKey}.`, false), `here: key=${redactedKeyShapedPreview}.`);
});

test('names, ids and words that only look long stay readable in the preview', () => {
  for (const text of ['/accounts add OpenRouter-Team-Account-2', 'commit 0123456789abcdef0123456789abcdef01234567', '/accounts use ChatGPT Home', 'rename-the-function-getRecvTracePreview']) {
    assert.equal(getRecvTracePreview(text, false), text);
  }
});
