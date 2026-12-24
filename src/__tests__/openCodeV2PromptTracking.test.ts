/**
 * @description What becomes of a prompt the bot sent to an OpenCode 2 session once events were missed (a dropped stream, a restarted
 * server or bot), by the server's answers: the inbox, whether the session runs, and its history (`openCodeV2/promptTracking.ts`).
 * One row per case; a prompt the server already has is never posted under another id, and a finished one is never run again.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { OpenCodeV2Message } from '../openCodeV2/client';
import { getOpenCodePromptAction, type OpenCodePromptRecord, type OpenCodePromptView } from '../openCodeV2/promptTracking';

const prompt: OpenCodePromptRecord = { sessionId: 'ses_1', messageId: 'msg_a', text: 'hi', isParked: false, isNote: false, isFromPerson: true };
const parked: OpenCodePromptRecord = { ...prompt, isParked: true };

const message = (id: string, type: string, extra: Record<string, unknown> = {}): OpenCodeV2Message => ({ id, type, time: { created: 1 }, ...extra });
const user = (id = 'msg_a') => message(id, 'user', { text: 'hi' });
const answer = (id: string) => message(id, 'assistant', { finish: 'stop', content: [{ type: 'text', text: 'ok' }] });
const idle = (id: string, outcome = 'succeeded', error?: unknown) => message(id, 'idle', { outcome, ...(error === undefined ? {} : { error }) });

/** A view of the server; `messages` oldest first here, as they happened. */
function getView(patch: { inbox?: string[]; isActive?: boolean; history?: string[]; messages?: OpenCodeV2Message[] } = {}): OpenCodePromptView {
  return {
    inboxIds: new Set(patch.inbox ?? []),
    isSessionActive: patch.isActive ?? false,
    historyIds: new Set(patch.history ?? []),
    messages: [...(patch.messages ?? [])].reverse(),
  };
}

describe('a prompt in the inbox', () => {
  test('the session runs: kept', () => {
    assert.deepEqual(getOpenCodePromptAction(prompt, getView({ inbox: ['msg_a'], isActive: true })), { kind: 'keep' });
  });

  test('nothing runs: posted again under its id, which starts it', () => {
    assert.deepEqual(getOpenCodePromptAction(prompt, getView({ inbox: ['msg_a'] })), { kind: 'post' });
  });

  test('parked: left where it is, never started by the bot', () => {
    assert.deepEqual(getOpenCodePromptAction(parked, getView({ inbox: ['msg_a'] })), { kind: 'keep' });
  });
});

describe('a prompt the server shows nowhere', () => {
  test('posted again under its id', () => {
    assert.deepEqual(getOpenCodePromptAction(prompt, getView()), { kind: 'post' });
    assert.deepEqual(getOpenCodePromptAction(prompt, getView({ isActive: true })), { kind: 'post' });
  });

  test('parked: held back for the next prompt, not posted', () => {
    assert.deepEqual(getOpenCodePromptAction(parked, getView()), { kind: 'hold' });
    assert.deepEqual(getOpenCodePromptAction(parked, getView({ isActive: true })), { kind: 'hold' });
  });

  test('a note: posted only while a turn runs that can read it', () => {
    const note: OpenCodePromptRecord = { ...parked, isNote: true };
    assert.deepEqual(getOpenCodePromptAction(note, getView()), { kind: 'hold' });
    assert.deepEqual(getOpenCodePromptAction(note, getView({ isActive: true })), { kind: 'post' });
  });
});

describe('a prompt in the history', () => {
  test('the session runs: kept', () => {
    assert.deepEqual(getOpenCodePromptAction(prompt, getView({ history: ['msg_a'], isActive: true, messages: [user()] })), { kind: 'keep' });
  });

  test('its turn ended: over, with the outcome, the error and whether a step ran', () => {
    const done = getView({ history: ['msg_a'], messages: [user(), answer('msg_s'), idle('msg_end')] });
    assert.deepEqual(getOpenCodePromptAction(prompt, done), { kind: 'over', endId: 'msg_end', outcome: 'succeeded', error: null, hasStep: true, model: null });

    const error = { type: 'provider.quota', message: 'no more', status: 429 };
    const failed = getView({ history: ['msg_a'], messages: [user(), answer('msg_s'), idle('msg_end', 'failed', error)] });
    assert.deepEqual(getOpenCodePromptAction(prompt, failed), { kind: 'over', endId: 'msg_end', outcome: 'failed', error, hasStep: true, model: null });
  });

  test('the model named is that of its turn\'s last answer, not of a later turn', () => {
    const ran = (id: string, model: string) => message(id, 'assistant', { model: { providerID: 'openai', id: model } });
    const view = getView({
      history: ['msg_a'],
      messages: [ran('msg_s0', 'before'), user(), ran('msg_s1', 'first'), ran('msg_s2', 'last'), idle('msg_end', 'failed'), user('msg_b'), ran('msg_s3', 'after'), idle('msg_end2')],
    });
    assert.deepEqual(getOpenCodePromptAction(prompt, view), { kind: 'over', endId: 'msg_end', outcome: 'failed', error: null, hasStep: true, model: 'openai/last' });
  });

  test('a turn that ended with no step after the prompt', () => {
    const view = getView({ history: ['msg_a'], messages: [answer('msg_earlier'), idle('msg_end0'), user(), idle('msg_end')] });
    assert.deepEqual(getOpenCodePromptAction(prompt, view), { kind: 'over', endId: 'msg_end', outcome: 'succeeded', error: null, hasStep: false, model: null });
  });

  test('the end of ITS turn counts, not a later one and not an earlier one', () => {
    const view = getView({
      history: ['msg_a'],
      messages: [idle('msg_end0', 'failed'), user(), idle('msg_end', 'interrupted'), user('msg_b'), answer('msg_s2'), idle('msg_end2')],
    });
    assert.deepEqual(getOpenCodePromptAction(prompt, view), { kind: 'over', endId: 'msg_end', outcome: 'interrupted', error: null, hasStep: false, model: null });
  });

  test('older than every message read: the oldest end read is taken', () => {
    const view = getView({ history: ['msg_a'], messages: [answer('msg_s'), idle('msg_end'), idle('msg_end2', 'failed')] });
    assert.deepEqual(getOpenCodePromptAction(prompt, view), { kind: 'over', endId: 'msg_end', outcome: 'succeeded', error: null, hasStep: true, model: null });
  });

  test('nothing runs and no end after it: the server died in this turn', () => {
    const view = getView({ history: ['msg_a'], messages: [answer('msg_earlier'), idle('msg_end0'), user(), message('msg_s', 'assistant', { content: [] })] });
    assert.deepEqual(getOpenCodePromptAction(prompt, view), { kind: 'lost' });
  });
});
