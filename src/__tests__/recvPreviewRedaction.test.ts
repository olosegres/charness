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
  redactedSignInCodePreview,
} from '../utils/recvPreviewRedaction';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { createBotFunctions, getSourceSlice } from './botSource';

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

test('what is typed into a terminal topic may be a password: its length only (TGC-162)', () => {
  assert.equal(getRecvTracePreview('hunter2', false, null, 'terminal'), '[terminal input: 7 characters]');
  assert.equal(getRecvTracePreview('/hunter2', false, null, 'terminal'), '[terminal input: 8 characters]', 'a slash does not make it a command of the bot');
});

test('a sign-in waits for its code: the next message is recorded as one, whatever it looks like; a command ends the wait (TGC-162)', () => {
  assert.equal(getRecvTracePreview('ab12-cd34', false, null, 'signInCode'), redactedSignInCodePreview);
  assert.equal(getRecvTracePreview('http://localhost:1455/auth/callback?code=ab12', false, null, 'signInCode'), redactedSignInCodePreview);
  assert.equal(getRecvTracePreview('/quit', false, null, 'signInCode'), '/quit');
});

test('a sign-in link pasted after the sign-in has ended is recorded as one too, in every topic; another link stays readable (TGC-162)', () => {
  const link = 'http://localhost:1455/auth/callback?code=ac_Qx7&state=Zk2';
  assert.equal(getRecvTracePreview(link, false), redactedSignInCodePreview);
  assert.equal(getRecvTracePreview(`here it is: ${link}`, false), redactedSignInCodePreview);
  for (const text of ['see http://localhost:1455/docs?page=2', '/quit']) assert.equal(getRecvTracePreview(text, false), text);
});

test('the words of a voice message, repeated in the topic: a secret for the trace in a terminal topic, where they may be a password (TGC-162)', async () => {
  const key = makeTelegramKey(-1001111111111, 162);
  const echoes: unknown[] = [];
  const scope = {
    console: { log: () => {} },
    getTelegramFileSource: async () => 'voice.oga',
    createPrivateDownloadFolder: async () => '/tmp/voice',
    fetchTelegramFile: async () => {},
    dataDirFs: { promises: { rm: async () => {} } },
    transcribeVoiceFile: async () => ({ ok: true, text: 'hunter2' }),
    t: (_name: string, { text }: { text: string }) => `🎤 ${text}`,
    replyToThread: async (...sent: unknown[]) => { echoes.push(sent); },
    getThreadAdapterNameRaw: () => 'terminal',
    terminalAdapterName: 'terminal',
    // The job ends here: what follows hands the words over.
    answerSetAsideQuestionByReply: async () => true,
  };
  const { processVoiceJob } = createBotFunctions<'checkIsTerminalTopic' | 'processVoiceJob', unknown[]>(['checkIsTerminalTopic', 'processVoiceJob'], scope);
  const recognise = (): unknown => processVoiceJob(key, 'file', 3, null, null, { finish: async () => {} }, { checkIsLost: () => false }, {}, 0, undefined);
  await recognise();
  scope.getThreadAdapterNameRaw = () => 'claude-json-stream';
  await recognise();
  assert.deepEqual(echoes, [
    [key, '🎤 hunter2', {}, { unpaced: true, isSecret: true }],
    [key, '🎤 hunter2', {}, { unpaced: true, isSecret: false }],
  ]);
});

test('the trace asks what a message is typed into: a waiting sign-in of either agent, the terminal of the topic, else the agent', () => {
  const key = makeTelegramKey(-1001111111111, 162);
  const scope = {
    botCommands: new Set(['status']),
    bot: {},
    getTelegramCommand: (message: { text: string }) => (message.text === '/status' ? { name: 'status' } : null),
    checkIsAuthLoginAwaitingCode: () => false,
    checkIsOpenCodeOAuthAwaitingReply: () => false,
    getThreadAdapterNameRaw: () => 'terminal',
    terminalAdapterName: 'terminal',
  };
  const seen: unknown[] = [];
  const { getRecvTextTarget } = createBotFunctions<'checkIsTerminalTopic' | 'getRecvTextTarget', [typeof key, { text: string }]>(['checkIsTerminalTopic', 'getRecvTextTarget'], scope);
  const ask = (text: string): void => { seen.push(getRecvTextTarget(key, { text })); };
  ask('hunter2');
  ask('/status');
  scope.checkIsAuthLoginAwaitingCode = () => true;
  ask('ab12');
  scope.checkIsAuthLoginAwaitingCode = () => false;
  scope.checkIsOpenCodeOAuthAwaitingReply = () => true;
  ask('ab12');
  scope.checkIsOpenCodeOAuthAwaitingReply = () => false;
  scope.getThreadAdapterNameRaw = () => 'claude-json-stream';
  ask('fix the login bug');
  assert.deepEqual(seen, ['terminal', null, 'signInCode', 'signInCode', null]);
  assert.match(getSourceSlice('traceRecvUpdate({', '});'), /getRecvTracePreview\(messageText, isThreadPendingProviderConnect, awaitedSttStep, textTarget\)/, 'and the trace goes by it');
});

test('names, ids and words that only look long stay readable in the preview', () => {
  for (const text of ['/accounts add OpenRouter-Team-Account-2', 'commit 0123456789abcdef0123456789abcdef01234567', '/accounts use ChatGPT Home', 'rename-the-function-getRecvTracePreview']) {
    assert.equal(getRecvTracePreview(text, false), text);
  }
});
