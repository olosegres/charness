/**
 * @description The bot's reading of OpenCode 2 events (`openCodeV2/events.ts`), on frames recorded from the pinned 2.5.1 binary
 * through the live harness (ids kept, folder paths replaced by `/work/project`): routing by `data.sessionID` and
 * `data.form.sessionID`, a sub-agent's parent, the phases of a text, tool, question-form and permission turn, a failed step and
 * the execution's end, compaction, and the class of V2's structured errors (a usage limit with its reset, a hiccup, a sign-in, a
 * refused request, a generic error read by its words). The frames reaching the adapter in a real flow: the OpenCode flows.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { classifyOpenCodeV2Error, classifyOpenCodeV2Event, getOpenCodeV2EventSessionId, readStructuredError } from '../openCodeV2/events';

const sessionId = 'ses_d60475d12ffeJ9s9CsK63Ux0Iw';
const location = { directory: '/work/project' };

describe('routing', () => {
  test('a session event by data.sessionID, a form by data.form.sessionID, a server frame by none', () => {
    assert.equal(getOpenCodeV2EventSessionId({ type: 'session.execution.started', data: { sessionID: sessionId } }), sessionId);
    assert.equal(getOpenCodeV2EventSessionId({ type: 'form.created', data: { form: { id: 'frm_1', sessionID: sessionId, fields: [] } } }), sessionId);
    assert.equal(getOpenCodeV2EventSessionId({ type: 'provider.updated', location, data: {} }), null);
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'server.connected', data: { stream: 'x' } }), { kind: 'serverConnected' });
    assert.equal(classifyOpenCodeV2Event({ type: 'model.updated', location, data: {} }), null, 'catalog refreshes are not acted on');
    assert.equal(classifyOpenCodeV2Event({ type: 'session.step.first-token', data: { sessionID: sessionId, assistantMessageID: 'msg_1' } }), null);
    assert.equal(classifyOpenCodeV2Event('not a frame'), null);
  });

  test('session.created carries the parent (a sub-agent) and the folder', () => {
    assert.deepEqual(
      classifyOpenCodeV2Event({ type: 'session.created', location, data: { sessionID: 'ses_child', parentID: sessionId, title: 'count files', location, version: '2.5.1' } }),
      { kind: 'sessionCreated', sessionId: 'ses_child', parentId: sessionId, directory: '/work/project', title: 'count files' },
    );
    assert.deepEqual(
      classifyOpenCodeV2Event({ type: 'session.created', location, data: { sessionID: sessionId, location } }),
      { kind: 'sessionCreated', sessionId, parentId: null, directory: '/work/project', title: null },
    );
  });
});

describe('a turn', () => {
  test('delivery, step, text and the execution\'s end, as recorded', () => {
    const frames = [
      { type: 'session.inbox.delivered', location, data: { sessionID: sessionId, inboxID: 'msg_29fb8a31700164kDxqnoKof1zw' } },
      { type: 'session.execution.started', data: { sessionID: sessionId } },
      { type: 'session.step.started', location, data: { sessionID: sessionId, agent: 'build', model: { id: 'scripted-model', providerID: 'scripted' }, assistantMessageID: 'msg_a1', started: 1 } },
      { type: 'session.text.started', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', ordinal: 0 } },
      { type: 'session.text.delta', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', ordinal: 0, delta: 'Hello' } },
      { type: 'session.text.ended', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', ordinal: 0, text: 'Hello', native: { itemId: 'm1' } } },
      { type: 'session.step.ended', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', finish: 'stop', tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } },
      { type: 'session.usage.updated', data: { sessionID: sessionId, cost: 0, tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 4, write: 0 } } } },
      { type: 'session.execution.succeeded', data: { sessionID: sessionId } },
    ];
    const kinds = frames.map((frame) => classifyOpenCodeV2Event(frame)?.kind ?? null);
    assert.deepEqual(kinds, ['inboxDelivered', 'executionStarted', 'stepStarted', 'textStarted', 'textDelta', 'textEnded', 'stepEnded', 'usageUpdated', 'executionSucceeded']);
    assert.deepEqual(classifyOpenCodeV2Event(frames[0]), { kind: 'inboxDelivered', sessionId, inboxId: 'msg_29fb8a31700164kDxqnoKof1zw' });
    assert.deepEqual(classifyOpenCodeV2Event(frames[2]), { kind: 'stepStarted', sessionId, assistantMessageId: 'msg_a1', agent: 'build', model: { providerID: 'scripted', id: 'scripted-model' } });
    assert.deepEqual(classifyOpenCodeV2Event(frames[3]), { kind: 'textStarted', sessionId, assistantMessageId: 'msg_a1', ordinal: 0 });
    assert.deepEqual(classifyOpenCodeV2Event(frames[4]), { kind: 'textDelta', sessionId, assistantMessageId: 'msg_a1', ordinal: 0, delta: 'Hello' });
    assert.deepEqual(classifyOpenCodeV2Event(frames[6]), { kind: 'stepEnded', sessionId, assistantMessageId: 'msg_a1', finish: 'stop', tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } });
    assert.deepEqual(classifyOpenCodeV2Event(frames[7]), { kind: 'usageUpdated', sessionId, tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 4, write: 0 } }, cost: 0 });
  });

  test('a thought: its start, its words and its end name the part by its ordinal', () => {
    const data = { sessionID: sessionId, assistantMessageID: 'msg_a1', ordinal: 1 };
    const part = { sessionId, assistantMessageId: 'msg_a1', ordinal: 1 };
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.reasoning.started', location, data }), { kind: 'reasoningStarted', ...part });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.reasoning.delta', location, data: { ...data, delta: 'Th' } }), { kind: 'reasoningDelta', ...part, delta: 'Th' });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.reasoning.ended', location, data: { ...data, text: 'Think.' } }), { kind: 'reasoningEnded', ...part, text: 'Think.' });
  });

  test('a tool: its name at input start, its input when called, its text result', () => {
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.tool.input.started', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', id: 'call_resp_6', name: 'shell' } }), { kind: 'toolStarted', sessionId, assistantMessageId: 'msg_a1', callId: 'call_resp_6', name: 'shell' });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.tool.called', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', id: 'call_resp_6', input: { command: 'echo hi' }, executed: false } }), { kind: 'toolCalled', sessionId, assistantMessageId: 'msg_a1', callId: 'call_resp_6', input: { command: 'echo hi' } });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.tool.progress', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', id: 'call_resp_6', metadata: { shellID: 'sh_1' } } }), { kind: 'toolProgress', sessionId, assistantMessageId: 'msg_a1', callId: 'call_resp_6', metadata: { shellID: 'sh_1' } });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.tool.success', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', id: 'call_resp_6', content: [{ type: 'text', text: 'hi\n' }], metadata: { exit: 0 } } }), { kind: 'toolSucceeded', sessionId, assistantMessageId: 'msg_a1', callId: 'call_resp_6', text: 'hi\n', metadata: { exit: 0 } });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.tool.failed', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', id: 'call_1', error: { message: 'denied' } } }), { kind: 'toolFailed', sessionId, assistantMessageId: 'msg_a1', callId: 'call_1', error: 'denied' });
    assert.equal(classifyOpenCodeV2Event({ type: 'session.tool.called', data: { sessionID: sessionId } }), null, 'no call id: not acted on');
  });

  test('the question tool\'s form, its reply and cancel; a permission and its reply', () => {
    const formFrame = {
      type: 'form.created',
      location,
      data: {
        form: {
          id: 'frm_29fb8a3ed001I8kQQT9eNHmVqO',
          sessionID: sessionId,
          title: 'Questions',
          metadata: { kind: 'question', tool: { messageID: 'msg_a1', id: 'call_resp_3' } },
          fields: [{ key: 'q0', title: 'Deploy target', description: 'Where should I deploy?', type: 'string', options: [{ value: 'staging', label: 'staging', description: 'test' }, { value: 'prod', label: 'prod', description: 'live' }], custom: true }],
        },
      },
    };
    const created = classifyOpenCodeV2Event(formFrame);
    assert.equal(created?.kind, 'formCreated');
    assert.equal(created?.kind === 'formCreated' ? created.form.fields[0].options?.[1].value : null, 'prod');
    assert.equal(created?.kind === 'formCreated' ? created.form.metadata?.kind : null, 'question');
    assert.equal(created?.kind === 'formCreated' ? created.directory : null, location.directory);
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'form.replied', location, data: { id: 'frm_1', sessionID: sessionId, answer: { q0: 'staging' } } }), { kind: 'formReplied', sessionId, formId: 'frm_1' });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'form.cancelled', location, data: { id: 'frm_1', sessionID: sessionId } }), { kind: 'formCancelled', sessionId, formId: 'frm_1' });
    assert.deepEqual(
      classifyOpenCodeV2Event({ type: 'permission.asked', location, data: { id: 'per_29fb8a6dd001yAh6kdyj8yDdMX', sessionID: sessionId, action: 'shell', resources: ['echo hi'], save: ['echo *'] } }),
      { kind: 'permissionAsked', sessionId, requestId: 'per_29fb8a6dd001yAh6kdyj8yDdMX', action: 'shell', resources: ['echo hi'] },
    );
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'permission.replied', location, data: { sessionID: sessionId, requestID: 'per_1', reply: 'once' } }), { kind: 'permissionReplied', sessionId, requestId: 'per_1' });
  });

  test('a tool server\'s form belongs to the session `global`: the frame\'s folder says which topic it is for', () => {
    const data = { form: { id: 'frm_1', sessionID: 'global', fields: [{ key: 'name', type: 'string' }] } };
    const created = classifyOpenCodeV2Event({ type: 'form.created', location, data });
    assert.ok(created?.kind === 'formCreated');
    assert.deepEqual([created.sessionId, created.directory], ['global', location.directory]);
    const withoutFolder = classifyOpenCodeV2Event({ type: 'form.created', data });
    assert.ok(withoutFolder?.kind === 'formCreated');
    assert.equal(withoutFolder.directory, null);
  });

  test('a form field of an unknown shape is left out: no type, or options that are not a value and a label', () => {
    const fields = [
      { key: 'kept', type: 'string', options: [{ value: 'a', label: 'A' }] },
      { key: 'untyped' },
      { key: 'numbered', type: 'string', options: [{ value: 1, label: 'One' }] },
    ];
    const created = classifyOpenCodeV2Event({ type: 'form.created', location, data: { form: { id: 'frm_1', sessionID: sessionId, fields } } });
    assert.ok(created?.kind === 'formCreated');
    assert.deepEqual(created.form.fields, [fields[0]]);
  });

  test('a failed step, a retry, the execution\'s failure and interrupt, compaction', () => {
    const limitError = { type: 'provider.quota', message: 'The usage limit has been reached', status: 429, response: { body: '{}' }, retryAfterMs: 3_600_000 };
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.step.failed', location, data: { sessionID: sessionId, assistantMessageID: 'msg_a1', error: limitError } }), {
      kind: 'stepFailed', sessionId, assistantMessageId: 'msg_a1', error: { type: 'provider.quota', message: 'The usage limit has been reached', status: 429, retryAfterMs: 3_600_000 },
    });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.execution.failed', data: { sessionID: sessionId, error: limitError } }), {
      kind: 'executionFailed', sessionId, error: { type: 'provider.quota', message: 'The usage limit has been reached', status: 429, retryAfterMs: 3_600_000 },
      errorFields: ['type', 'message', 'status', 'response', 'retryAfterMs'],
    });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.execution.failed', data: { sessionID: sessionId } }), { kind: 'executionFailed', sessionId, error: null, errorFields: [] });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.retry.scheduled', data: { sessionID: sessionId, attempt: 1, at: 50, error: { type: 'provider.internal', message: 'overload', status: 503 } } }), {
      kind: 'retryScheduled', sessionId, attempt: 1, at: 50, error: { type: 'provider.internal', message: 'overload', status: 503 },
    });
    for (const type of ['session.status', 'session.idle']) assert.equal(classifyOpenCodeV2Event({ type, data: { sessionID: sessionId, status: { type: 'idle' } } }), null, `${type} is never sent`);
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.execution.interrupted', data: { sessionID: sessionId, reason: 'user' } }), { kind: 'executionInterrupted', sessionId, reason: 'user' });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.compaction.started', location, data: { sessionID: sessionId, reason: 'manual', inputID: 'msg_c1' } }), { kind: 'compactionStarted', sessionId, reason: 'manual', inputId: 'msg_c1' });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.compaction.delta', data: { sessionID: sessionId, text: 'SUMMARY' } }), { kind: 'compactionDelta', sessionId, text: 'SUMMARY' });
    assert.deepEqual(classifyOpenCodeV2Event({ type: 'session.compaction.ended', data: { sessionID: sessionId, reason: 'manual', inputID: 'msg_c1', text: 'SUMMARY' } }), { kind: 'compactionEnded', sessionId, reason: 'manual', inputId: 'msg_c1', text: 'SUMMARY' });
    const failed = classifyOpenCodeV2Event({ type: 'session.compaction.failed', data: { sessionID: sessionId, reason: 'manual', inputID: 'msg_c1', error: { type: 'provider.internal', message: 'x', status: 500 } } });
    assert.equal(failed?.kind, 'compactionFailed');
    assert.equal(readStructuredError({ message: 'no type' }), null);
  });
});

describe('the class of a structured error', () => {
  const at = 1_000_000;

  test('a used-up window or cap is a usage limit, with its reset when the provider gave one', () => {
    assert.deepEqual(classifyOpenCodeV2Error({ type: 'provider.quota', message: 'The usage limit has been reached', status: 429, retryAfterMs: 3_600_000 }, at), { kind: 'usageLimit', resetAt: at + 3_600_000 });
    for (const type of ['provider.chatgpt-limit', 'provider.chatgpt-workspace-limit', 'provider.go-limit', 'provider.free-limit', 'provider.budget-limit', 'provider.model-budget-limit']) {
      assert.deepEqual(classifyOpenCodeV2Error({ type, message: 'x' }, at), { kind: 'usageLimit' }, type);
    }
  });

  test('a sign-in renewal that failed for an outage is transient: the sign-in itself is fine (TGC-96)', () => {
    const outages = [
      'Request failed: 408',
      'Request failed: 429',
      'Request failed: 500',
      'Request failed: 503',
      'Operation timed out',
      'ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
      'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
      'getaddrinfo ENOTFOUND auth.example.test',
      'getaddrinfo EAI_AGAIN auth.example.test',
      'Unable to connect. Is the computer able to access the url?',
      'TypeError: fetch failed',
    ];
    for (const message of outages) assert.deepEqual(classifyOpenCodeV2Error({ type: 'provider.auth', message }, at), { kind: 'transient' }, message);
  });

  test('a refused renewal, a refusal of the provider itself and words nobody knows ask for a sign-in; no access to the plan is not one (TGC-96)', () => {
    for (const message of ['Request failed: 400', 'Request failed: 401', 'invalid_grant', 'Request failed: 4290', 'The sign-in is gone']) {
      assert.deepEqual(classifyOpenCodeV2Error({ type: 'provider.auth', message }, at), { kind: 'auth' }, message);
    }
    for (const status of [401, 403]) {
      // With a status it is the provider's own answer: never read as an outage, whatever it says.
      assert.deepEqual(classifyOpenCodeV2Error({ type: 'provider.auth', message: 'Unable to connect', status }, at), { kind: 'auth' }, String(status));
    }
    assert.equal(classifyOpenCodeV2Error({ type: 'provider.go-access', message: 'Your plan has no access', status: 403 }, at), null);
  });

  test('a hiccup is transient; a sign-in is auth; a refused request is nothing to retry', () => {
    for (const type of ['provider.rate-limit', 'provider.internal', 'provider.transport', 'provider.timeout']) {
      assert.deepEqual(classifyOpenCodeV2Error({ type, message: 'x', status: 503 }, at), { kind: 'transient' }, type);
    }
    assert.deepEqual(classifyOpenCodeV2Error({ type: 'provider.auth', message: 'x', status: 401 }, at), { kind: 'auth' });
    assert.equal(classifyOpenCodeV2Error({ type: 'provider.invalid-request', message: 'bad', status: 400 }, at), null);
    assert.equal(classifyOpenCodeV2Error({ type: 'provider.content-filter', message: 'blocked' }, at), null);
  });

  // The type and both wordings as the providers send them; the type was measured on the real server.
  test('a refused request is still read for the two refusals the bot recovers: the history ending on the model\'s turn, a used-up balance', () => {
    assert.deepEqual(classifyOpenCodeV2Error({ type: 'provider.invalid-request', message: 'Requests ending with a model turn are not supported.', status: 400 }, at), { kind: 'conversationTail' });
    assert.deepEqual(
      classifyOpenCodeV2Error({ type: 'provider.invalid-request', message: 'Your credit balance is too low to access the Anthropic API.', status: 400 }, at),
      { kind: 'usageLimit', isBalanceExhausted: true },
    );
    assert.equal(classifyOpenCodeV2Error({ type: 'provider.invalid-request', message: 'max_tokens: 429 is above the model limit', status: 400 }, at), null);
  });

  test('a generic type is read by its words, as every other backend\'s error', () => {
    assert.equal(classifyOpenCodeV2Error({ type: 'provider.error', message: 'Overloaded (529)' }, at)?.kind, 'transient');
    assert.equal(classifyOpenCodeV2Error({ type: 'provider.unknown', message: 'all fine here' }, at), null);
  });

  // As the pin words them: Claude Code's own «Please run /login» becomes a command for a terminal.
  test('Claude Code asking for a sign-in is one, whatever reason it gives; one that is too old is not', () => {
    for (const message of ['Claude Code is not logged in. Run `claude auth login` in a terminal.', 'Invalid API key · Run `claude auth login` in a terminal']) {
      assert.deepEqual(classifyOpenCodeV2Error({ type: 'provider.unknown', message }, at), { kind: 'auth' }, message);
    }
    assert.equal(classifyOpenCodeV2Error({ type: 'provider.unknown', message: 'Claude Code 2.0.1 is too old; 2.1.0 or later is required.' }, at), null);
  });
});
