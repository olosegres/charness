/**
 * @description A prompt to an OpenCode 2 session is executed once and answered once (`openCodeV2/promptTracking.ts`): the record
 * saved before the POST, admitted on 200, posted once more under a new id on 409 (the id belongs to something else), kept on a POST with no
 * answer, dropped on a refusal; delivered only by the
 * delivery of ITS id; cleared at its execution's end; a wedge (delivered, idle, no step); and the reconcile after a drop or a
 * restart — a resend only when the server shows the prompt nowhere, with the same id.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  applyOpenCodePromptEvent,
  applyOpenCodePromptPost,
  checkIsOpenCodePromptWedged,
  createOpenCodePromptRecord,
  reconcileOpenCodePrompt,
  type OpenCodePromptRecord,
} from '../openCodeV2/promptTracking';

const saved = createOpenCodePromptRecord({ sessionId: 'ses_1', messageId: 'msg_a', text: 'hi', isWatched: true, now: 5 });

function deliver(record: OpenCodePromptRecord): OpenCodePromptRecord {
  const delivered = applyOpenCodePromptEvent(applyOpenCodePromptPost(record, { kind: 'admitted' })!, { kind: 'inboxDelivered', inboxId: record.messageId });
  assert.ok(delivered);
  return delivered;
}

describe('the POST', () => {
  test('saved as sending; 200 admits it; no answer keeps it; a refusal drops it', () => {
    assert.equal(saved.state, 'sending');
    assert.equal(applyOpenCodePromptPost(saved, { kind: 'admitted' })?.state, 'admitted');
    assert.equal(applyOpenCodePromptPost(saved, { kind: 'noAnswer' }), saved);
    assert.equal(applyOpenCodePromptPost(saved, { kind: 'refused', status: 404, message: 'session gone' }), null);
  });

  test('409: the id belongs to something else — once more under a new id, and only once', () => {
    const renewed = applyOpenCodePromptPost(saved, { kind: 'conflict', newMessageId: 'msg_b' });
    assert.deepEqual(renewed, { ...saved, messageId: 'msg_b', isRenewed: true });
    assert.equal(applyOpenCodePromptPost(renewed!, { kind: 'conflict', newMessageId: 'msg_c' }), null);
  });

  test('a late POST answer never moves a delivered record back', () => {
    const delivered = deliver(saved);
    assert.equal(applyOpenCodePromptPost(delivered, { kind: 'admitted' }), delivered);
  });
});

describe('the events', () => {
  test('only the delivery of its own id delivers it; a step marks it started; the execution\'s end clears it', () => {
    const admitted = applyOpenCodePromptPost(saved, { kind: 'admitted' })!;
    assert.equal(applyOpenCodePromptEvent(admitted, { kind: 'inboxDelivered', inboxId: 'msg_other' }), admitted);
    assert.equal(applyOpenCodePromptEvent(admitted, { kind: 'executionEnded' }), admitted, 'an earlier turn\'s end does not answer it');
    const delivered = deliver(saved);
    assert.equal(delivered.state, 'delivered');
    assert.equal(delivered.isStepStarted, false);
    const started = applyOpenCodePromptEvent(delivered, { kind: 'stepStarted' })!;
    assert.equal(started.isStepStarted, true);
    assert.equal(applyOpenCodePromptEvent(started, { kind: 'executionEnded' }), null);
  });

  test('a wedge: delivered, idle, no step after the delivery; not while it runs or once a step began', () => {
    const delivered = deliver(saved);
    assert.equal(checkIsOpenCodePromptWedged(delivered, false), true);
    assert.equal(checkIsOpenCodePromptWedged(delivered, true), false);
    assert.equal(checkIsOpenCodePromptWedged(applyOpenCodePromptEvent(delivered, { kind: 'stepStarted' })!, false), false);
    assert.equal(checkIsOpenCodePromptWedged(applyOpenCodePromptPost(saved, { kind: 'admitted' })!, false), false, 'not delivered yet');
  });
});

describe('the reconcile after a drop or a restart', () => {
  const view = (patch: Partial<{ inboxIds: string[]; historyUserIds: string[]; isExecutionActive: boolean }>) => ({ inboxIds: [], historyUserIds: [], isExecutionActive: false, ...patch });

  test('in the history and the session at rest: its turn ran while the bot looked away — cleared, not sent again', () => {
    assert.deepEqual(reconcileOpenCodePrompt(saved, view({ historyUserIds: ['msg_a'] })), { kind: 'clear' });
  });

  test('in the history and still running: kept as delivered and working (no false wedge)', () => {
    const action = reconcileOpenCodePrompt(saved, view({ historyUserIds: ['msg_a'], isExecutionActive: true }));
    assert.equal(action.kind, 'keep');
    assert.equal(action.kind === 'keep' ? action.record.state : null, 'delivered');
    assert.equal(action.kind === 'keep' ? checkIsOpenCodePromptWedged(action.record, false) : true, false);
  });

  test('still waiting in the inbox: kept as admitted', () => {
    const action = reconcileOpenCodePrompt(saved, view({ inboxIds: ['msg_a'] }));
    assert.deepEqual(action, { kind: 'keep', record: { ...saved, state: 'admitted' } });
  });

  test('nowhere: sent again with the SAME id', () => {
    const action = reconcileOpenCodePrompt(applyOpenCodePromptPost(saved, { kind: 'admitted' })!, view({ historyUserIds: ['msg_old'] }));
    assert.equal(action.kind, 'resend');
    assert.equal(action.kind === 'resend' ? action.record.messageId : null, 'msg_a');
    assert.equal(action.kind === 'resend' ? action.record.state : null, 'sending');
  });
});
