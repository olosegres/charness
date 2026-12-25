/**
 * @description A tool server's request and the web search consent on the OpenCode 2 backend (`openCodeV2/formRequests.ts`):
 * what reaches the bot (`toolRequest`, `webSearchConsent`, `requestClosed`), what goes back to the server, and what a stop, a
 * restart or a lost stream do to them. Against the fake server; how the topic shows them is `toolRequestsCommand.test.ts` and
 * `webSearchConsentCommand.test.ts`, a form the bot cannot show `openCodeV2Questions.test.ts`; the same on the real binary:
 * `openCodeV2Harness/openCodeV2RequestLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { t } from '../i18n';
import type { SessionKey } from '../sessionKey';
import type { ToolServerRequest, WebSearchConsentRequest } from '../types';
import {
  adapter,
  createAdapter,
  createCrashingAdapter,
  fake,
  folder,
  hold,
  key,
  otherKey,
  quietMs,
  reconnect,
  seen,
  sleep,
  start,
  startWork,
  useOpenCodeV2TurnKit,
  waitStepMs,
  waitUntil,
} from './openCodeE2e/openCodeV2TurnKit';

interface Heard {
  toolRequests: Array<{ thread: string; request: ToolServerRequest }>;
  consents: Array<{ thread: string; request: WebSearchConsentRequest }>;
  closed: Array<{ thread: string; formId: string }>;
}

/** Listen to `adapter`'s requests. */
function listen(): Heard {
  const heard: Heard = { toolRequests: [], consents: [], closed: [] };
  adapter.on('toolRequest', (topic: SessionKey, request: ToolServerRequest) => heard.toolRequests.push({ thread: topic.thread, request }));
  adapter.on('webSearchConsent', (topic: SessionKey, request: WebSearchConsentRequest) => heard.consents.push({ thread: topic.thread, request }));
  adapter.on('requestClosed', (topic: SessionKey, formId: string) => heard.closed.push({ thread: topic.thread, formId }));
  return heard;
}

const fields = [{ key: 'token', type: 'string', title: 'Token', required: true }, { key: 'replicas', type: 'integer', minimum: 1, maximum: 9 }];

function askServerForm(askedFields: Array<Record<string, unknown>> = fields): string {
  return fake.askForm({
    sessionID: 'global',
    title: 'tracker is requesting input',
    metadata: { kind: 'mcp-elicitation', server: 'tracker', message: 'Sign in' },
    fields: askedFields,
  }, folder);
}

const choiceField = {
  key: 'choice',
  type: 'string',
  description: 'The agent wants to search the web.',
  required: true,
  options: [{ value: 'allow', label: 'Allow' }, { value: 'choose', label: 'Choose another provider' }, { value: 'disable', label: 'Disable' }],
};

function askConsent(sessionID: string): string {
  return fake.askForm({ sessionID, title: 'Web Search', metadata: { kind: 'websearch.provider' }, fields: [choiceField] }, folder);
}

const formRequestsOf = (formId: string) => fake.requests.filter((request) => request.path.includes(`/form/${formId}`));
const getLines = () => seen.outputs.filter((output) => output.text === t('openCodeServer.formNotShownNotice', { server: '`tracker`' }));

async function waitForToolRequest(heard: Heard, count = 1): Promise<ToolServerRequest> {
  await waitUntil(() => heard.toolRequests.length >= count, `tool request ${count}`);
  return heard.toolRequests[count - 1].request;
}

useOpenCodeV2TurnKit();

/** A topic at work and an adapter the bot listens to. */
async function startListening(): Promise<{ heard: Heard; sessionId: string }> {
  createAdapter();
  const heard = listen();
  const sessionId = await startWork();
  return { heard, sessionId };
}

describe('a request of a tool server on OpenCode 2', () => {
  test('it reaches the topic at work with its server, its words and its fields, and waits', async () => {
    const { heard } = await startListening();
    const formId = askServerForm();
    const request = await waitForToolRequest(heard);
    assert.deepEqual(
      { ...request, fields: request.fields.map((field) => [field.key, field.type, field.minimum, field.maximum]) },
      { formId, server: 'tracker', message: 'Sign in', title: 'tracker is requesting input', directory: folder, fields: [['token', 'string', undefined, undefined], ['replicas', 'integer', 1, 9]] },
    );
    assert.equal(heard.toolRequests[0].thread, key.thread);
    await sleep(waitStepMs * 5);
    assert.equal(fake.formEnds.has(formId), false, 'nothing cancels it');
    assert.deepEqual(getLines(), []);
  });

  test('the answer goes to the form of its folder with typed values, and only once', async () => {
    const { heard } = await startListening();
    const formId = askServerForm();
    await waitForToolRequest(heard);
    assert.equal(await adapter.answerFormRequest(formId, { token: 'abc', replicas: 3 }), 'sent');
    assert.deepEqual(fake.formEnds.get(formId), { answer: { token: 'abc', replicas: 3 } });
    const reply = formRequestsOf(formId).find((request) => request.method === 'POST');
    assert.equal(reply?.path, `/api/session/global/form/${formId}/reply`);
    assert.equal(reply?.query['location[directory]'], folder);
    assert.equal(await adapter.answerFormRequest(formId, { token: 'abc' }), 'closed');
    await sleep(waitStepMs * 5);
    assert.deepEqual(heard.closed, [], 'the bot\'s own answer is no loss');
  });

  test('an answer the server did not get throws, and the request stays open', async () => {
    const { heard } = await startListening();
    const formId = askServerForm();
    await waitForToolRequest(heard);
    const restore = fake.failCalls(/^POST \/api\/session\/global\/form\/[^/]+\/reply$/, 500, { count: 1 });
    await assert.rejects(adapter.answerFormRequest(formId, { token: 'abc' }));
    restore();
    assert.equal(await adapter.answerFormRequest(formId, { token: 'abc' }), 'sent');
  });

  test('a stop of the turn cancels it and says it is closed', async () => {
    const { heard } = await startListening();
    const formId = askServerForm();
    await waitForToolRequest(heard);
    adapter.sendSignal(key, 'SIGINT');
    await waitUntil(() => fake.formEnds.has(formId), 'the cancel');
    assert.deepEqual(heard.closed, [{ thread: key.thread, formId }]);
  });

  test('the end of the conversation cancels it', async () => {
    const { heard } = await startListening();
    const formId = askServerForm();
    await waitForToolRequest(heard);
    await adapter.stopSession(key);
    await waitUntil(() => fake.formEnds.has(formId), 'the cancel');
    assert.deepEqual(heard.closed, [{ thread: key.thread, formId }]);
  });

  test('the bot\'s own cancel is the server\'s too', async () => {
    const { heard } = await startListening();
    const formId = askServerForm();
    await waitForToolRequest(heard);
    await adapter.cancelFormRequest(formId);
    await waitUntil(() => fake.formEnds.has(formId), 'the cancel');
    await sleep(waitStepMs * 5);
    assert.deepEqual(heard.closed, []);
  });

  test('a reading of the server\'s forms asks a waiting one no second time, and closes one that is gone', async () => {
    const { heard, sessionId } = await startListening();
    const formId = askServerForm();
    await waitForToolRequest(heard);
    await reconnect(sessionId);
    await sleep(waitStepMs * 5);
    assert.equal(heard.toolRequests.length, 1);
    assert.deepEqual(heard.closed, []);
    fake.dropForms();
    await reconnect(sessionId);
    await waitUntil(() => heard.closed.length === 1, 'the closed request');
    assert.deepEqual(heard.closed, [{ thread: key.thread, formId }]);
  });

  const refusedForms: Array<{ name: string; fields: Array<Record<string, unknown>> }> = [
    { name: 'a link whose site hides behind another\'s name', fields: [{ key: 'a', type: 'external', url: 'https://accounts.example.com@evil.test/' }] },
    { name: 'a link with a command under it', fields: [{ key: 'a', type: 'external', url: 'https://good.test/a\n\n/quitall now' }] },
    { name: 'a form of more than the bot saves', fields: [{ key: 'a', type: 'string', description: 'x'.repeat(40_000) }] },
    { name: 'a title that is no text', fields: [{ key: 'a', type: 'string', title: { toString: null } }] },
    { name: 'a condition that is no list', fields: [{ key: 'a', type: 'string', when: { key: 'b' } }] },
    { name: 'an option description that is no text', fields: [{ key: 'a', type: 'string', options: [{ value: '1', label: 'One', description: 5 }] }] },
  ];
  for (const { name, fields: hostileFields } of refusedForms) {
    test(`${name}: cancelled with the line, never asked`, async () => {
      const { heard } = await startListening();
      const formId = askServerForm(hostileFields);
      await waitUntil(() => fake.formEnds.has(formId), 'the cancel');
      await waitUntil(() => getLines().length === 1, 'the line');
      assert.equal(getLines()[0].meta.isBackendNotice, true);
      assert.deepEqual(heard.toolRequests, []);
    });
  }

  test('a field named like a member of every object is asked like any other', async () => {
    const { heard } = await startListening();
    const formId = askServerForm([{ key: 'constructor', type: 'string', required: true }]);
    await waitForToolRequest(heard);
    assert.equal(await adapter.answerFormRequest(formId, { constructor: 'abc' }), 'sent');
  });

  test('metadata of another shape names no server and breaks nothing', async () => {
    const { heard } = await startListening();
    fake.askForm({ sessionID: 'global', title: 'x', metadata: { kind: 'mcp-elicitation', server: 'tracker', message: { a: 1 } }, fields }, folder);
    assert.equal((await waitForToolRequest(heard)).message, null);
  });

  test('a server that cannot be started again closes what is open', async () => {
    const { crash } = createCrashingAdapter();
    const heard = listen();
    await startWork();
    const formId = askServerForm();
    await waitForToolRequest(heard);
    crash()();
    await waitUntil(() => heard.closed.length === 1, 'the closed request');
    assert.deepEqual(heard.closed, [{ thread: key.thread, formId }]);
  });

  test('after a restart of the bot, one it holds is not asked anew and is answered; one it does not hold is asked', async () => {
    const { heard, sessionId } = await startListening();
    const held = askServerForm();
    await waitForToolRequest(heard);
    const other = fake.askForm({ sessionID: 'global', title: 'x', metadata: { kind: 'mcp-elicitation', server: 'tracker', message: 'Other' }, fields }, folder);
    await waitForToolRequest(heard, 2);

    // A restarted bot: a new adapter, the old one stopped by nothing.
    const previous = adapter;
    createAdapter();
    const after = listen();
    adapter.holdToolRequest(key, { formId: held, directory: folder });
    await adapter.resumeSession(key, folder, sessionId);
    await waitForToolRequest(after);
    await sleep(waitStepMs * 5);
    assert.deepEqual(after.toolRequests.map((entry) => entry.request.formId), [other]);
    assert.equal(await adapter.answerFormRequest(held, { token: 'abc' }), 'sent');
    assert.deepEqual(fake.formEnds.get(held), { answer: { token: 'abc' } });
    await previous.stopSessionAndWait(key);
  });

  test('after a restart, one of a folder with two topics waits until both are back, and is asked in the one at work (TGC-127)', async (context) => {
    const { heard, sessionId } = await startListening();
    const idleSessionId = await start(otherKey);
    const waiting = askServerForm();
    await waitForToolRequest(heard);

    const previous = adapter;
    context.after(() => previous.stopSessionAndWait(key).then(() => previous.stopSessionAndWait(otherKey)));
    createAdapter();
    const after = listen();
    adapter.setAwaitedSessions([idleSessionId, sessionId]);
    await adapter.resumeSession(otherKey, folder, idleSessionId);
    const askedMeanwhile = askServerForm();
    const answeredElsewhere = askServerForm();
    fake.settleForm(answeredElsewhere, { cancelMessage: null });
    await sleep(waitStepMs * 5);
    assert.deepEqual([after.toolRequests, fake.formEnds.has(waiting), fake.formEnds.has(askedMeanwhile)], [[], false, false], 'neither asked in the idle topic nor cancelled');

    await adapter.resumeSession(key, folder, sessionId);
    adapter.setAwaitedSessions([]);
    await waitForToolRequest(after, 2);
    assert.deepEqual(after.toolRequests.map((entry) => [entry.thread, entry.request.formId]), [[key.thread, waiting], [key.thread, askedMeanwhile]]);
    assert.deepEqual(getLines(), []);
  });

  test('after a dropped stream, one waits until what runs in every topic of the folder is read; a topic that is stopped is not waited for', async () => {
    createAdapter();
    const heard = listen();
    const idleSessionId = await start(otherKey);
    const sessionId = await start();
    // The turn begins while the stream is down, and its topic is the last to hear of it.
    const letRead = hold(fake.holdCalls(new RegExp(`^GET /api/session/${sessionId}/message`)));
    fake.dropStreams();
    fake.activeSessionIds.add(sessionId);
    const formId = askServerForm();
    await waitUntil(() => fake.requests.some((request) => request.path === `/api/session/${idleSessionId}/permission`), 'the idle topic is read');
    await sleep(waitStepMs * 5);
    assert.deepEqual([heard.toolRequests, fake.formEnds.has(formId)], [[], false]);
    letRead();
    await waitForToolRequest(heard);
    assert.deepEqual(heard.toolRequests.map((entry) => entry.thread), [key.thread]);

    hold(fake.failCalls(new RegExp(`^GET /api/session/${idleSessionId}/message`), 500));
    fake.dropStreams();
    await sleep(quietMs);
    const second = askServerForm();
    await sleep(waitStepMs * 5);
    assert.equal(heard.toolRequests.length, 1, 'the other topic is not read');
    await adapter.stopSessionAndWait(otherKey);
    await waitForToolRequest(heard, 2);
    assert.deepEqual([heard.toolRequests[1].thread, heard.toolRequests[1].request.formId], [key.thread, second]);
  });

  test('one ended at boot whose cancel did not reach the server is asked again when the conversation comes back', async (context) => {
    const { heard, sessionId } = await startListening();
    const held = askServerForm();
    await waitForToolRequest(heard);

    // The restarted bot could not take the conversation up, so it ends the request; no topic keeps the event stream open.
    const previous = adapter;
    context.after(() => previous.stopSessionAndWait(key));
    createAdapter();
    const after = listen();
    adapter.holdToolRequest(key, { formId: held, directory: folder });
    const release = fake.failCalls(/^DELETE .*\/form\//, 500);
    await adapter.cancelFormRequest(held);
    release();
    assert.equal(fake.formEnds.has(held), false, 'the server still waits for it');
    await adapter.resumeSession(key, folder, sessionId);
    assert.equal((await waitForToolRequest(after)).formId, held);
  });
});

describe('the web search consent on OpenCode 2', () => {
  test('it reaches the bot with the server\'s own choices, and is not cancelled', async () => {
    const { heard, sessionId } = await startListening();
    const formId = askConsent(sessionId);
    await waitUntil(() => heard.consents.length === 1, 'the consent');
    assert.deepEqual(heard.consents[0], {
      thread: key.thread,
      request: { formId, directory: folder, field: 'choice', title: 'Web Search', description: choiceField.description, options: choiceField.options },
    });
    assert.deepEqual(adapter.getWebSearchForms(), [{ formId, field: 'choice', key }]);
    await sleep(waitStepMs * 5);
    assert.equal(fake.formEnds.has(formId), false);
  });

  test('the choice goes to the form of its session', async () => {
    const { heard, sessionId } = await startListening();
    const formId = askConsent(sessionId);
    await waitUntil(() => heard.consents.length === 1, 'the consent');
    assert.equal(await adapter.answerFormRequest(formId, { choice: 'allow' }), 'sent');
    assert.equal(formRequestsOf(formId).find((request) => request.method === 'POST')?.path, `/api/session/${sessionId}/form/${formId}/reply`);
    assert.deepEqual(adapter.getWebSearchForms(), []);
  });

  test('one the server closed after its minute is not waiting any more', async () => {
    const { heard, sessionId } = await startListening();
    askConsent(sessionId);
    await waitUntil(() => heard.consents.length === 1, 'the consent');
    fake.dropForms();
    await reconnect(sessionId);
    await waitUntil(() => adapter.getWebSearchForms().length === 0, 'the form is gone');
  });

  test('the default provider goes to the Charness plugin; without one the bot is told it cannot', async () => {
    await startListening();
    assert.equal(await adapter.setWebSearchDefault(folder, 'exa'), true);
    assert.deepEqual(fake.plugin.calls.filter((call) => call.method === 'setWebSearchDefault').map((call) => [call.input, call.directory]), [[{ selection: 'exa' }, folder]]);
    fake.plugin.isLoaded = false;
    assert.equal(await adapter.setWebSearchDefault(folder, false), false);
    assert.deepEqual((await adapter.listWebSearchProviders(folder)).map((provider) => provider.id), ['exa', 'parallel']);
  });
});
