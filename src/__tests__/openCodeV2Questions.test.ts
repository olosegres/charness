/**
 * @description The forms of the OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`, `forms.ts`): the agent's built-in question
 * runs on the bot's question flow (`question`, `answerQuestion`, `setQuestionAside`, `rejectQuestion`, …), and every other form
 * is cancelled with a line in its topic. Against the fake server, reached as an operator's own; the same on the real binary:
 * `openCodeV2Harness/openCodeV2QuestionLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { t } from '../i18n';
import type { SessionKey } from '../sessionKey';
import type { OpenCodePendingQuestion } from '../types';
import {
  adapter,
  createAdapter,
  deliver,
  endTurn,
  fake,
  folder,
  getPosts,
  hold,
  key,
  otherKey,
  reconnect,
  runSubagent,
  say,
  seen,
  sleep,
  start,
  startWork,
  step,
  useOpenCodeV2TurnKit,
  waitStepMs,
  waitUntil,
} from './openCodeE2e/openCodeV2TurnKit';

const lexerField = {
  key: 'q0',
  title: 'Lexer',
  description: 'Which lexer should I write?',
  type: 'string',
  options: [{ value: 'hand-written', label: 'hand-written', description: 'By hand.' }, { value: 'regex', label: 'regex', description: 'With regexes.' }],
  custom: true,
};
const targetsField = {
  key: 'q1',
  title: 'Targets',
  description: 'Which targets?',
  type: 'multiselect',
  options: [{ value: 'arm', label: 'arm', description: '' }, { value: 'x86', label: 'x86', description: '' }],
  custom: true,
};
const lexerQuestion = {
  question: 'Which lexer should I write?',
  header: 'Lexer',
  options: [{ label: 'hand-written', description: 'By hand.' }, { label: 'regex', description: 'With regexes.' }],
};
const targetsQuestion = { question: 'Which targets?', header: 'Targets', options: [{ label: 'arm', description: '' }, { label: 'x86', description: '' }], multiple: true };

interface QuestionSeen {
  questions: Array<{ thread: string; data: OpenCodePendingQuestion }>;
  lost: Array<{ thread: string; requestId: string | null }>;
}

/** An adapter and what it told the bot of its questions. */
function createAsking(): QuestionSeen {
  const heard: QuestionSeen = { questions: [], lost: [] };
  createAdapter();
  adapter.on('question', (topic: SessionKey, data: OpenCodePendingQuestion) => heard.questions.push({ thread: topic.thread, data }));
  adapter.on('questionLost', (topic: SessionKey, requestId: string | null) => heard.lost.push({ thread: topic.thread, requestId }));
  return heard;
}

function askQuestion(sessionID: string, fields: Array<Record<string, unknown>> = [lexerField, targetsField], directory = folder): string {
  return fake.askForm({ sessionID, title: 'Questions', metadata: { kind: 'question', tool: { messageID: 'msg_a1', id: 'call_q' } }, fields }, directory);
}

/** A field the bot cannot read: its options are no list. */
const unreadableField = { key: 'token', type: 'multiselect', options: 'all' };

/** A tool server's request of input; by default one the bot cannot show. */
function askServerForm(server: string, directory = folder, fields: Array<Record<string, unknown>> = [unreadableField]): string {
  return fake.askForm({
    sessionID: 'global',
    title: `${server} is requesting input`,
    metadata: { kind: 'mcp-elicitation', server, message: 'Token?' },
    fields,
  }, directory);
}

const listFormCalls = (formId: string) => fake.requests.filter((request) => request.path.includes(`/form/${formId}`));
/** The line of a tool server's form that cannot be shown; `OpenCode` itself is named in plain words. */
const cannotShow = (server: string) => t('openCodeServer.formNotShownNotice', { server: server === 'OpenCode' ? server : `\`${server}\`` });
const countLines = (text: string) => seen.outputs.filter((output) => output.text === text).length;

async function waitForQuestion(heard: QuestionSeen, count = 1): Promise<OpenCodePendingQuestion> {
  await waitUntil(() => heard.questions.length >= count, `question ${count}`);
  return heard.questions[count - 1].data;
}

async function waitForFormEnd(formId: string) {
  await waitUntil(() => fake.formEnds.has(formId), `the end of the form ${formId}`);
  return fake.formEnds.get(formId);
}

const cancelRoute = /^DELETE \/api\/session\/[^/]+\/form\//;
const replyRoute = /^POST \/api\/session\/[^/]+\/form\/[^/]+\/reply$/;

/** A tool call of the step that runs now. */
function runTool(sessionId: string, callId: string, name: string): void {
  step(sessionId, 'msg_a1', 'session.tool.input.started', { id: callId, name });
  step(sessionId, 'msg_a1', 'session.tool.called', { id: callId, input: {} });
}

// One fake server and one folder for both groups.
useOpenCodeV2TurnKit();

describe('the built-in question on OpenCode 2', () => {
  test('it reaches the bot as a question, behind the words said before it', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    say(sessionId, 'msg_a1', 'I need a decision.');
    let wordsBeforeQuestion: string[] = [];
    adapter.once('question', () => {
      wordsBeforeQuestion = seen.outputs.map((output) => output.text);
    });
    const formId = askQuestion(sessionId);
    const asked = await waitForQuestion(heard);
    assert.deepEqual(asked, { requestId: formId, questions: [lexerQuestion, targetsQuestion] });
    assert.deepEqual(wordsBeforeQuestion, ['I need a decision.']);
    assert.equal(await adapter.checkIsWedgedOnQuestion?.(key), true);
  });

  test('the answers go to the form, each under its field: one text, or a list for several choices', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    adapter.answerQuestion?.(key, [['regex'], ['arm', 'a typed one']]);
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'regex', q1: ['arm', 'a typed one'] } });
    assert.equal(await adapter.checkIsWedgedOnQuestion?.(key), false);
    assert.deepEqual(heard.lost, [], 'the bot\'s own answer is no loss');
    assert.deepEqual(seen.errors, []);
  });

  test('a question with no answer is left out of the reply', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    adapter.answerQuestion?.(key, [[], ['x86']]);
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q1: ['x86'] } });
  });

  test('a rejected question is cancelled with no message, once, ahead of the interrupt and the text that follow', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    const from = fake.requests.length;
    adapter.rejectQuestion?.(key);
    adapter.rejectQuestion?.(key);
    adapter.sendSignal(key, 'SIGINT');
    adapter.sendInput(key, 'do this instead');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'do this instead'), 'the text');
    assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: null });
    const calls = fake.requests.slice(from).filter((request) => request.method !== 'GET' && /\/(form|interrupt|prompt)/.test(request.path));
    assert.deepEqual(calls.map((request) => `${request.method} ${request.path.split('/').slice(4).join('/')}`), [`DELETE form/${formId}`, 'POST interrupt', 'POST prompt']);
    assert.deepEqual(heard.lost, []);
    assert.deepEqual(seen.errors, []);
  });

  test('setting a question aside cancels it with the bot\'s text, which the agent reads', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    const settled: boolean[] = [];
    assert.equal(adapter.setQuestionAside?.(key, 'frm_other', 'no', [null, null]), false, 'another question');
    assert.equal(adapter.setQuestionAside?.(key, formId, 'no answer yet, go on', [['regex'], null], (isSent) => settled.push(isSent)), true);
    assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: 'no answer yet, go on' });
    await waitUntil(() => settled.length === 1, 'the outcome');
    assert.deepEqual(settled, [true]);
    assert.equal(adapter.setQuestionAside?.(key, formId, 'again', [null, null]), false, 'it is closed');
  });

  test('a set-aside the server does not take is reported to the caller alone, and the question can be read again', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    const stopFailing = fake.failCalls(/^DELETE \/api\/session\/[^/]+\/form\//, 500);
    const settled: boolean[] = [];
    adapter.setQuestionAside?.(key, formId, 'go on', [null, null], (isSent) => settled.push(isSent));
    await waitUntil(() => settled.length === 1, 'the outcome');
    assert.deepEqual(settled, [false]);
    assert.deepEqual(seen.errors, []);
    stopFailing();
    assert.equal(await adapter.surfaceOpenQuestion?.(key), 'emitted');
    assert.equal(heard.questions.length, 2);
    assert.equal(heard.questions[1].data.requestId, formId);
  });

  test('the check for a waiting question holds no message back: it waits for no call under way, and reads nothing when no turn runs', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    askQuestion(sessionId);
    await waitForQuestion(heard);
    const release = fake.holdPrompts();
    try {
      adapter.sendInput(key, 'a prompt the server is slow to take');
      await waitUntil(() => getPosts(sessionId).length === 2, 'the held prompt');
      assert.equal(await Promise.race([adapter.checkIsWedgedOnQuestion?.(key), sleep(2000).then(() => 'waits')]), true);
    } finally {
      release();
    }
    await deliver(sessionId, 'a prompt the server is slow to take');
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    const reads = () => fake.requests.filter((request) => request.path === '/api/form').length;
    const readsBefore = reads();
    assert.equal(await adapter.checkIsWedgedOnQuestion?.(key), false);
    assert.equal(reads(), readsBefore);
  });

  test('a question the bot closed is not taken for an open one while its close is on the way', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    const release = fake.holdPrompts();
    try {
      adapter.sendInput(key, 'a prompt the server is slow to take');
      await waitUntil(() => getPosts(sessionId).length === 2, 'the held prompt');
      // The answer waits its turn behind the prompt.
      adapter.answerQuestion?.(key, [['regex'], []]);
      assert.equal(await adapter.checkIsWedgedOnQuestion?.(key), false);
      assert.equal(await adapter.surfaceOpenQuestion?.(key), 'none');
      assert.equal(fake.formEnds.has(formId), false, 'the close has not reached the server');
    } finally {
      release();
    }
    await waitForFormEnd(formId);
    assert.equal(heard.questions.length, 1);
  });

  test('the server is asked for the question the bot holds, and for one it does not', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const first = askQuestion(sessionId, [lexerField]);
    const second = askQuestion(sessionId, [targetsField]);
    await waitForQuestion(heard, 2);
    assert.equal(await adapter.resyncOpenQuestion?.(key, first), 'held');
    assert.equal(await adapter.resyncOpenQuestion?.(key, 'frm_gone'), 'none');
    const stopFailing = fake.failCalls(/^GET \/api\/form$/, 500);
    assert.equal(await adapter.resyncOpenQuestion?.(key, first), 'unknown');
    assert.equal(await adapter.surfaceOpenQuestion?.(key), 'readFailed');
    assert.equal(await adapter.checkIsWedgedOnQuestion?.(key), false, 'no abort on doubt');
    stopFailing();
    assert.equal(await adapter.surfaceOpenQuestion?.(key, first), 'emitted');
    assert.equal(heard.questions.at(-1)?.data.requestId, second, 'the one left out is not the one shown');
    adapter.rejectQuestion?.(key);
    await waitForFormEnd(second);
    assert.equal(await adapter.surfaceOpenQuestion?.(key, first), 'none');
  });

  test('one asked while the stream was down is shown after the reconnect, and one already shown is not shown again', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    fake.dropStreams();
    await sleep(waitStepMs);
    const formId = askQuestion(sessionId);
    const asked = await waitForQuestion(heard);
    assert.equal(asked.requestId, formId);
    await reconnect(sessionId);
    await sleep(waitStepMs * 10);
    assert.equal(heard.questions.length, 1);
    assert.deepEqual(heard.lost, []);
  });

  test('one the server no longer holds after a reconnect is lost: the bot is told which', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    fake.dropForms();
    fake.activeSessionIds.clear();
    await reconnect(sessionId);
    await waitUntil(() => heard.lost.length === 1, 'the loss');
    assert.deepEqual(heard.lost, [{ thread: key.thread, requestId: formId }]);
    assert.equal(await adapter.checkIsWedgedOnQuestion?.(key), false);
  });

  test('one that another client answers or cancels is lost to the bot', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    fake.settleForm(formId, { cancelMessage: null });
    await waitUntil(() => heard.lost.length === 1, 'the loss');
    assert.deepEqual(heard.lost, [{ thread: key.thread, requestId: formId }]);
  });

  test('a conversation come back to shows the question that waits, and says so when none does', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId);
    await waitForQuestion(heard);
    await adapter.stopSessionForResume(key);

    const again = createAsking();
    await adapter.resumeSession(key, folder, sessionId);
    assert.equal((await waitForQuestion(again)).requestId, formId);
    assert.deepEqual(again.lost, []);
    adapter.answerQuestion?.(key, [['regex'], []]);
    await waitForFormEnd(formId);
    await adapter.stopSessionForResume(key);

    const third = createAsking();
    await adapter.resumeSession(key, folder, sessionId);
    assert.deepEqual(third.lost, [{ thread: key.thread, requestId: null }]);
    assert.deepEqual(third.questions, []);
  });

  test('a new conversation says nothing of a lost question', async () => {
    const heard = createAsking();
    const sessionId = await start();
    await reconnect(sessionId);
    await sleep(waitStepMs * 10);
    assert.deepEqual(heard.lost, []);
  });

  test('after a restart of the bot, a question and a permission of a sub-agent\'s own sub-agent still reach the topic (TGC-127)', async (context) => {
    createAsking();
    const sessionId = await startWork();
    runSubagent(sessionId, 'ses_child1');
    runSubagent('ses_child1', 'ses_grandchild1');
    const formId = askQuestion('ses_grandchild1', [lexerField]);
    fake.permissions.set('ses_grandchild1', [{ id: 'per_1', action: 'bash' }]);
    const previous = adapter;
    context.after(() => previous.stopSessionAndWait(key));

    const again = createAsking();
    await adapter.resumeSession(key, folder, sessionId);
    assert.equal((await waitForQuestion(again)).requestId, formId);
    assert.deepEqual(fake.permissions.get('ses_grandchild1'), []);
  });

  test('a sub-agent\'s question is asked in its parent\'s topic and answered to the sub-agent', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    runSubagent(sessionId, 'ses_child1');
    const formId = askQuestion('ses_child1', [lexerField]);
    await waitForQuestion(heard);
    assert.equal(heard.questions[0].thread, key.thread);
    adapter.answerQuestion?.(key, [['regex']]);
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'regex' } });
    assert.ok(listFormCalls(formId).some((request) => request.path === `/api/session/ses_child1/form/${formId}/reply`));
  });

  test('an answer the server took and did not confirm is no failure: the same answer sent again meets its own', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId, [lexerField]);
    await waitForQuestion(heard);
    hold(fake.failCalls(replyRoute, 'noAnswer', { count: 1 }));
    adapter.answerQuestion?.(key, [['regex']]);
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'regex' } });
    await waitUntil(() => listFormCalls(formId).filter((request) => request.method === 'POST').length === 2, 'the repeat');
    await sleep(waitStepMs * 10);
    assert.deepEqual(seen.errors, []);
    assert.equal(heard.questions.length, 1);
  });

  test('an answer to a question another client has closed is told as not taken', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId, [lexerField]);
    await waitForQuestion(heard);
    fake.dropStreams();
    fake.settleForm(formId, { answer: { q0: 'hand-written' } });
    adapter.answerQuestion?.(key, [['regex']]);
    await waitUntil(() => seen.errors.length === 1, 'the error');
    assert.match(seen.errors[0], /already settled/);
  });

  test('an answer the server did not take is told, and the question is asked again until one is taken', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId, [lexerField]);
    await waitForQuestion(heard);
    hold(fake.failCalls(replyRoute, 500, { count: 1 }));
    adapter.answerQuestion?.(key, [['regex']]);
    assert.equal((await waitForQuestion(heard, 2)).requestId, formId);
    assert.equal(seen.errors.length, 1);
    adapter.answerQuestion?.(key, [['regex']]);
    assert.deepEqual(await waitForFormEnd(formId), { answer: { q0: 'regex' } });
    await sleep(waitStepMs * 10);
    assert.equal(heard.questions.length, 2);
    assert.equal(seen.errors.length, 1);
  });

  test('a rejection the server did not take is made again until it does; the question is not shown again', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    runSubagent(sessionId, 'ses_child1');
    const formId = askQuestion('ses_child1', [lexerField]);
    await waitForQuestion(heard);
    hold(fake.failCalls(cancelRoute, 500, { count: 3 }));
    adapter.rejectQuestion?.(key);
    assert.deepEqual(await waitForFormEnd(formId), { cancelMessage: null });
    await sleep(waitStepMs * 10);
    assert.equal(heard.questions.length, 1);
    assert.deepEqual(heard.lost, []);
    assert.deepEqual(seen.errors, []);
  });

  test('a sub-agent\'s question does not block the conversation\'s own turn, a question of its own does', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    runSubagent(sessionId, 'ses_child1');
    askQuestion('ses_child1', [lexerField]);
    await waitForQuestion(heard);
    assert.equal(await adapter.checkIsWedgedOnQuestion?.(key), false);
    askQuestion(sessionId, [targetsField]);
    await waitForQuestion(heard, 2);
    assert.equal(await adapter.checkIsWedgedOnQuestion?.(key), true);
  });

  const closings: Array<[string, (formId: string) => void]> = [
    ['answered', () => adapter.answerQuestion?.(key, [['arm']])],
    ['rejected', () => adapter.rejectQuestion?.(key)],
    ['closed by another client', (formId) => fake.settleForm(formId, { cancelMessage: null })],
  ];
  for (const [how, close] of closings) {
    test(`of two questions open at once the older is shown again when the newer is ${how}`, async () => {
      const heard = createAsking();
      const sessionId = await startWork();
      runSubagent(sessionId, 'ses_child1');
      const older = askQuestion('ses_child1', [lexerField]);
      const newer = askQuestion(sessionId, [targetsField]);
      assert.equal((await waitForQuestion(heard, 2)).requestId, newer);
      close(newer);
      assert.equal((await waitForQuestion(heard, 3)).requestId, older);
      adapter.answerQuestion?.(key, [['regex']]);
      assert.deepEqual(await waitForFormEnd(older), { answer: { q0: 'regex' } });
      await sleep(waitStepMs * 10);
      assert.equal(heard.questions.length, 3);
    });
  }

  test('a message written instead of an answer brings no other question of the turn it stops', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const older = askQuestion(sessionId, [lexerField]);
    askQuestion(sessionId, [targetsField]);
    await waitForQuestion(heard, 2);
    const release = hold(fake.holdCalls(/^POST .*\/interrupt$/));
    adapter.rejectQuestion?.(key);
    adapter.sendSignal(key, 'SIGINT');
    await waitUntil(() => fake.requests.some((request) => request.path.endsWith('/interrupt')), 'the interrupt');
    // The interrupted turn closes what it asked, as the server does.
    fake.settleForm(older, { cancelMessage: null });
    release();
    await sleep(waitStepMs * 20);
    assert.equal(heard.questions.length, 2);
  });

  /** The person writes instead of answering: the question shown is rejected and the turn interrupted. */
  async function writeInsteadOfAnswering(): Promise<void> {
    const countFormReads = () => fake.requests.filter((request) => request.method === 'GET' && request.path === '/api/form').length;
    const before = countFormReads();
    adapter.rejectQuestion?.(key);
    adapter.sendSignal(key, 'SIGINT');
    await waitUntil(() => countFormReads() > before, 'the forms are read again');
    await sleep(waitStepMs * 10);
  }

  test('nor one the server still lists after it took the interrupt: the turn closes it later', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const older = askQuestion(sessionId, [lexerField]);
    askQuestion(sessionId, [targetsField]);
    await waitForQuestion(heard, 2);
    await writeInsteadOfAnswering();
    fake.settleForm(older, { cancelMessage: null });
    endTurn(sessionId, 'interrupted');
    await sleep(waitStepMs * 10);
    assert.equal(heard.questions.length, 2);
    assert.deepEqual(heard.lost, []);
  });

  test('a sub-agent\'s question comes back all the same: the interrupt stops the conversation\'s own turn only', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    runSubagent(sessionId, 'ses_child1');
    const older = askQuestion('ses_child1', [lexerField]);
    askQuestion(sessionId, [targetsField]);
    await waitForQuestion(heard, 2);
    await writeInsteadOfAnswering();
    assert.equal((await waitForQuestion(heard, 3)).requestId, older);
  });

  test('a question with a field the bot cannot read is cancelled with the line, never shown without it', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = askQuestion(sessionId, [lexerField, { key: 'q1', type: 'multiselect', options: 'all' }]);
    const end = await waitForFormEnd(formId);
    assert.ok(end?.cancelMessage?.startsWith('[Charness] '), 'the agent is told, and goes on');
    await waitUntil(() => countLines(cannotShow('OpenCode')) === 1, 'the line');
    assert.deepEqual(heard.questions, []);
  });

  test('a form of the session that is no question is cancelled with the line', async () => {
    const heard = createAsking();
    const sessionId = await startWork();
    const formId = fake.askForm({ sessionID: sessionId, title: 'Deploy', fields: [{ key: 'sure', type: 'boolean' }] }, folder);
    const end = await waitForFormEnd(formId);
    assert.ok(end?.cancelMessage?.startsWith('[Charness] '));
    await waitUntil(() => countLines(cannotShow('OpenCode')) === 1, 'the line');
    assert.deepEqual(heard.questions, []);
  });
});

describe('a form of a tool server the bot cannot show on OpenCode 2', () => {
  /** Two topics of one folder, both with a turn under way. */
  async function startTwoWorking(): Promise<{ first: string; second: string }> {
    const first = await startWork();
    const second = await start(otherKey);
    adapter.sendInput(otherKey, 'other work');
    await deliver(second, 'other work');
    await waitUntil(() => adapter.checkIsBusy(otherKey), 'the second turn');
    return { first, second };
  }

  const getLineThreads = (server: string) => seen.outputs.filter((output) => output.text === cannotShow(server)).map((output) => output.thread);

  test('the only topic of the folder that works gets the line, and the form is cancelled in the folder', async () => {
    createAsking();
    await startWork();
    await start(otherKey);
    const formId = askServerForm('tracker');
    await waitForFormEnd(formId);
    await waitUntil(() => getLineThreads('tracker').length === 1, 'the line');
    assert.deepEqual(getLineThreads('tracker'), [key.thread]);
    const cancel = listFormCalls(formId).find((request) => request.method === 'DELETE');
    assert.equal(cancel?.path, `/api/session/global/form/${formId}`);
    assert.equal(cancel?.query['location[directory]'], folder);
  });

  test('a server that asks for such forms again and again is named once, by a name with nothing tappable in it', async () => {
    createAsking();
    await startWork();
    const hostileName = '`evil.test/login`\n\n/quitall @somebot';
    const formIds = [askServerForm(hostileName), askServerForm(hostileName), askServerForm(hostileName)];
    for (const formId of formIds) await waitForFormEnd(formId);
    await sleep(waitStepMs * 10);
    assert.deepEqual(getLineThreads("'evil.test/login' /quitall @somebot"), [key.thread]);
  });

  test('with two at work, the one whose running call is the server\'s gets it: a direct call', async () => {
    createAsking();
    const { second } = await startTwoWorking();
    runTool(second, 'call_1', 'my_tracker_create_issue');
    await sleep(waitStepMs * 5);
    const formId = askServerForm('my.tracker');
    await waitForFormEnd(formId);
    await waitUntil(() => getLineThreads('my.tracker').length === 1, 'the line');
    assert.deepEqual(getLineThreads('my.tracker'), [otherKey.thread]);
  });

  test('or the one inside `execute`', async () => {
    createAsking();
    const { second } = await startTwoWorking();
    runTool(second, 'call_1', 'execute');
    step(second, 'msg_a1', 'session.tool.progress', { id: 'call_1', metadata: { toolCalls: [{ tool: 'tracker.list', status: 'completed' }, { tool: 'tracker.create', status: 'running' }] } });
    await sleep(waitStepMs * 5);
    const formId = askServerForm('tracker');
    await waitForFormEnd(formId);
    await waitUntil(() => getLineThreads('tracker').length === 1, 'the line');
    assert.deepEqual(getLineThreads('tracker'), [otherKey.thread]);
  });

  test('one that cannot be told apart is cancelled without a line', async () => {
    createAsking();
    await startTwoWorking();
    const formId = askServerForm('tracker');
    await waitForFormEnd(formId);
    await sleep(waitStepMs * 10);
    assert.deepEqual(getLineThreads('tracker'), []);
  });

  test('a cancel the server did not take is made again until it does; the line comes once, also when the forms are read meanwhile', async () => {
    createAsking();
    const sessionId = await startWork();
    const endFailure = hold(fake.failCalls(cancelRoute, 500));
    const formId = askServerForm('tracker');
    await waitUntil(() => listFormCalls(formId).length >= 2, 'the cancel is made again, the stream still open');
    await reconnect(sessionId);
    await sleep(waitStepMs * 10);
    assert.equal(fake.formEnds.has(formId), false);
    endFailure();
    assert.ok((await waitForFormEnd(formId))?.cancelMessage?.startsWith('[Charness] '));
    await sleep(waitStepMs * 10);
    assert.equal(countLines(cannotShow('tracker')), 1);
    assert.deepEqual(seen.errors, []);
  });

  test('a cancel with no known topic is made again too', async () => {
    createAsking();
    await startTwoWorking();
    hold(fake.failCalls(cancelRoute, 500, { count: 2 }));
    const formId = askServerForm('tracker');
    await waitForFormEnd(formId);
    assert.deepEqual(getLineThreads('tracker'), []);
  });

  test('a cancel the server took and did not confirm is not made for ever', async () => {
    createAsking();
    await startWork();
    hold(fake.failCalls(cancelRoute, 'noAnswer', { count: 1 }));
    const formId = askServerForm('tracker');
    await waitUntil(() => listFormCalls(formId).length === 2, 'the repeat');
    await sleep(waitStepMs * 20);
    assert.equal(listFormCalls(formId).length, 2);
    assert.equal(countLines(cannotShow('tracker')), 1);
  });

  test('one of a folder no topic is in is left to whoever it belongs to', async () => {
    createAsking();
    await startWork();
    const formId = askServerForm('tracker', `${folder}-other`);
    await sleep(waitStepMs * 10);
    assert.equal(fake.formEnds.has(formId), false);
    assert.deepEqual(listFormCalls(formId), []);
    fake.dropForms();
  });

  test('one asked while the stream was down is cancelled after the reconnect, once', async () => {
    createAsking();
    const sessionId = await startWork();
    fake.dropStreams();
    await sleep(waitStepMs);
    const formId = askServerForm('tracker');
    await waitForFormEnd(formId);
    await reconnect(sessionId);
    await sleep(waitStepMs * 10);
    assert.equal(countLines(cannotShow('tracker')), 1);
    assert.equal(listFormCalls(formId).length, 1);
  });

  test('the turn goes on after it: nothing is interrupted', async () => {
    createAsking();
    const sessionId = await startWork();
    const formId = askServerForm('tracker');
    await waitForFormEnd(formId);
    say(sessionId, 'msg_a1', 'went on');
    step(sessionId, 'msg_a1', 'session.step.ended', { finish: 'stop' });
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(fake.requests.filter((request) => request.path === `/api/session/${sessionId}/interrupt`).length, 0);
    assert.equal(getPosts(sessionId).length, 1);
  });
});
