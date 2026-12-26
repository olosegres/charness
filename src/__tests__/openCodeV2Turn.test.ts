/**
 * @description A turn of the OpenCode 2 backend (`openCodeV2/openCodeV2Adapter.ts`, `turnRenderer.ts`, `eventStream.ts`): a
 * session is started, a prompt goes in, and what the server's events show reaches the topic as the bot's events — text,
 * thinking, tool lines and results, errors — with permissions allowed, calls in order, sub-agents and a dropped stream.
 * Against the fake server, reached as an operator's own; the same on the real binary: `openCodeV2Harness/openCodeV2TurnLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { t } from '../i18n';
import { configureSchedulerMcpInjection } from '../scheduler/injection';
import type { SessionKey } from '../sessionKey';
import type { ThinkingEvent } from '../types';
import { midTurnAnswerReminderPrompt } from '../utils/midTurnAnswerWatch';
import {
  adapter,
  addWords,
  botEnvironment,
  botToolServerName,
  countReminders,
  countSubagents,
  createAdapter,
  deliver,
  dropNoticeMs,
  emit,
  endTurn,
  fake,
  folder,
  hold,
  interrupt,
  key,
  otherKey,
  prompts,
  quietMs,
  reconnect,
  runSubagent,
  say,
  seen,
  setSubagentMode,
  sleep,
  start,
  step,
  takeWatchedMessageIn,
  thirdKey,
  toolServerWaitMs,
  useOpenCodeV2TurnKit,
  waitLimitMs,
  waitStepMs,
  waitUntil,
} from './openCodeE2e/openCodeV2TurnKit';

describe('a turn on OpenCode 2', () => {
  useOpenCodeV2TurnKit();

  let toolServerPort = 4001;
  const think = (sessionID: string, message: string, text: string) => addWords(sessionID, message, 'reasoning', text);

  test('a start creates a session of the folder without a title, reports it, and sends the text typed with the command', async () => {
    createAdapter();
    let startedCount = 0;
    adapter.on('started', () => {
      startedCount += 1;
    });
    const sessionId = await start(key, 'fix the build');
    assert.equal(startedCount, 1);
    assert.equal(adapter.isStartTextTakenOnFreshStart, true);
    assert.equal(adapter.checkIsActive(key), true);
    // The model of a start: openCodeV2Model.test.ts.
    assert.deepEqual(fake.sessions.at(-1), { id: sessionId, directory: folder, created: fake.sessions.at(-1)?.created });
    await waitUntil(() => prompts().some((request) => request.path === `/api/session/${sessionId}/prompt`), 'the first prompt');
    assert.equal(fake.inbox[0].text, 'fix the build');
  });

  test('text and thinking reach the topic, the last tail marked final, and the turn is busy until it ends', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'hi');
    assert.equal(adapter.checkIsBusy(key), true);
    assert.equal(adapter.checkHasUnconsumedInput(key), true);
    await deliver(sessionId, 'hi');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    assert.equal(adapter.checkIsBusy(key), true);
    think(sessionId, 'msg_a1', 'Let me ');
    step(sessionId, 'msg_a1', 'session.reasoning.ended', { ordinal: 0, text: 'Let me think.' });
    say(sessionId, 'msg_a1', 'Hello ');
    await waitUntil(() => seen.outputs.length === 1, 'the first tail');
    say(sessionId, 'msg_a1', 'there');
    // The delta of « you» is lost: the end of the part brings the whole text.
    step(sessionId, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'Hello there, you' });
    step(sessionId, 'msg_a1', 'session.step.ended', { finish: 'stop' });
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.outputs.map((output) => [output.text, output.meta.isContinuation, output.meta.isFinal]), [
      ['Hello ', false, false],
      ['there, you', true, true],
    ]);
    assert.deepEqual(seen.thinking.map((event) => [event.phase, event.text]), [['done', 'Let me think.'], ['turnEnd', '']]);
  });

  /** What the topic reads of the turn's text. */
  const getShownText = () => seen.outputs.map((output) => output.text).join('');

  const getShownThoughts = () => seen.thinking.filter((event) => event.phase === 'done').map((event) => event.text);

  test('a bot restarted in the middle of a text or a thought posts each whole when it ends, with its first words again', async () => {
    createAdapter();
    const session = { id: 'ses_midpart', directory: folder, created: Date.now() };
    fake.sessions.push(session);
    fake.activeSessionIds.add(session.id);
    await adapter.resumeSession(key, folder, session.id);
    step(session.id, 'msg_a1', 'session.reasoning.delta', { ordinal: 0, delta: 'about it.' });
    await sleep(quietMs);
    assert.deepEqual(seen.thinking, [], 'a thought without its head is held');
    step(session.id, 'msg_a1', 'session.reasoning.ended', { ordinal: 0, text: 'Let me think about it.' });
    step(session.id, 'msg_a1', 'session.text.delta', { ordinal: 0, delta: 'ef' });
    await sleep(quietMs);
    assert.equal(getShownText(), '', 'a text without its head is held');
    step(session.id, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'abcdef' });
    say(session.id, 'msg_a2', 'Next.');
    endTurn(session.id);
    await waitUntil(() => seen.outputs.length === 2, 'both texts');
    assert.deepEqual(seen.outputs.map((output) => output.text), ['abcdef', 'Next.']);
    assert.deepEqual(getShownThoughts(), ['Let me think about it.']);
  });

  test('a piece that goes on inside of a code block says so, for the message it may have to open', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'code');
    await deliver(sessionId, 'code');
    say(sessionId, 'msg_a1', 'Run:\n```bash\nls');
    await waitUntil(() => seen.outputs.length === 1, 'the head');
    say(sessionId, 'msg_a1', '\npwd');
    await waitUntil(() => seen.outputs.length === 2, 'the rest');
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.outputs.map((output) => output.meta.openCodeBlock?.isInBlock), [undefined, true]);
  });

  test('a stream that drops in the middle of a text goes on from the drop when the text ends', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'long');
    await deliver(sessionId, 'long');
    say(sessionId, 'msg_a1', 'ab');
    await waitUntil(() => getShownText() === 'ab', 'the head');
    await reconnect(sessionId);
    say(sessionId, 'msg_a1', 'ef');
    await sleep(quietMs);
    assert.equal(getShownText(), 'ab', 'words after the gap are held');
    step(sessionId, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'abcdef' });
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.outputs.map((output) => [output.text, output.meta.isContinuation]), [['ab', false], ['cdef', true]]);
  });

  test('a stream that drops in the middle of a thought shows the thought whole', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'think');
    await deliver(sessionId, 'think');
    think(sessionId, 'msg_a1', 'one ');
    await waitUntil(() => seen.thinking.length === 1, 'the head');
    await reconnect(sessionId);
    think(sessionId, 'msg_a1', 'three');
    step(sessionId, 'msg_a1', 'session.reasoning.ended', { ordinal: 0, text: 'one two three' });
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.thinking.map((event) => [event.phase, event.text]), [['live', 'one '], ['done', 'one two three'], ['turnEnd', '']]);
  });

  /** What takes the «•••» line down when the agent wrote no text the topic shows; as on OpenCode 1: `thinkingTurnEnd.test.ts`. */
  const countTurnEnds = () => seen.thinking.filter((event) => event.phase === 'turnEnd').length;

  test('the end of the turn ends its thinking line, below its last words; a sub-agent\'s does not, for the turn goes on', async () => {
    createAdapter();
    let outputCountAtEnd = -1;
    adapter.on('thinking', (_topic: SessionKey, event: ThinkingEvent) => {
      if (event.phase === 'turnEnd') outputCountAtEnd = seen.outputs.length;
    });
    const sessionId = await start();
    adapter.sendInput(key, 'delegate');
    await deliver(sessionId, 'delegate');
    runSubagent(sessionId, 'ses_child_thinking');
    await waitUntil(() => countSubagents() === 1, 'the sub-agent');
    think(sessionId, 'msg_a1', 'It works on it.');
    endTurn('ses_child_thinking');
    await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
    assert.equal(countTurnEnds(), 0);
    say(sessionId, 'msg_a2', 'Sent.');
    endTurn(sessionId);
    await waitUntil(() => countTurnEnds() === 1, 'the end of the thinking line');
    assert.equal(outputCountAtEnd, 1, 'the last words are out by then');
  });

  test('a turn whose end the stream missed ends its thinking line once the stream is back', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'think');
    await deliver(sessionId, 'think');
    think(sessionId, 'msg_a1', 'In my head.');
    await waitUntil(() => seen.thinking.length === 1, 'the head');
    fake.activeSessionIds.delete(sessionId);
    await reconnect(sessionId);
    await waitUntil(() => countTurnEnds() === 1, 'the end of the thinking line');
  });

  test('a thought is over at a tool call, though its own end was missed', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'look');
    await deliver(sessionId, 'look');
    think(sessionId, 'msg_a1', 'Reading first.');
    step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'read' });
    await waitUntil(() => seen.statuses.length === 1, 'the tool line');
    assert.deepEqual(getShownThoughts(), ['Reading first.']);
  });

  test('a sub-agent still at work when the turn that started it ends keeps its text and its tool\'s name', async () => {
    createAdapter();
    setSubagentMode('full');
    const sessionId = await start();
    adapter.sendInput(key, 'delegate');
    await deliver(sessionId, 'delegate');
    emit('session.created', 'ses_child4', { parentID: sessionId, location: { directory: folder } });
    emit('session.execution.started', 'ses_child4');
    say('ses_child4', 'msg_c1', 'seven ');
    step('ses_child4', 'msg_c1', 'session.tool.input.started', { id: 'call_c1', name: 'grep' });
    await waitUntil(() => seen.outputs.length === 1 && seen.statuses.length === 1, 'the head');
    endTurn(sessionId);
    step('ses_child4', 'msg_c1', 'session.tool.success', { id: 'call_c1', content: [] });
    step('ses_child4', 'msg_c1', 'session.text.ended', { ordinal: 0, text: 'seven files' });
    emit('session.execution.succeeded', 'ses_child4');
    await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
    await waitUntil(() => seen.statuses.length === 2, 'the tool line');
    assert.deepEqual(seen.outputs.map((output) => output.text), ['seven ', 'files']);
    assert.equal(seen.statuses[1], '✅ grep');
  });

  test('/subagent full chosen in the middle of a sub-agent\'s text shows that text whole, once', async () => {
    createAdapter();
    const sessionId = await start();
    emit('session.created', 'ses_child5', { parentID: sessionId, location: { directory: folder } });
    emit('session.execution.started', 'ses_child5');
    say('ses_child5', 'msg_c1', 'seven ');
    await sleep(quietMs);
    setSubagentMode('full');
    say('ses_child5', 'msg_c1', 'files');
    step('ses_child5', 'msg_c1', 'session.text.ended', { ordinal: 0, text: 'seven files' });
    emit('session.execution.succeeded', 'ses_child5');
    await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
    assert.deepEqual(seen.outputs.map((output) => output.text), ['seven files']);
  });

  test('a tool without a description is named by what it was given: the command\'s first line, the address, the query', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'run it');
    await deliver(sessionId, 'run it');
    const calls: Array<[string, Record<string, string>]> = [
      ['shell', { command: 'export API_TOKEN=abc123secret\nyarn test' }],
      ['shell', { command: `yarn test ${'--verbose '.repeat(20)}` }],
      ['webfetch', { url: 'https://user:pass@example.com/page' }],
      ['websearch', { query: 'node test runner' }],
      ['skill', { id: 'deploy' }],
    ];
    for (const [index, [name, input]] of calls.entries()) {
      step(sessionId, 'msg_a1', 'session.tool.input.started', { id: `call_${index}`, name });
      step(sessionId, 'msg_a1', 'session.tool.called', { id: `call_${index}`, input });
      await waitUntil(() => seen.statuses.length === index + 1, `the line of call ${index}`);
    }
    assert.deepEqual(seen.statuses, [
      '🔧 export API_TOKEN=[redacted]...',
      `🔧 yarn test ${'--verbose '.repeat(6).trim()}…`,
      '🔧 https://[redacted]@example.com/page...',
      '🔧 node test runner...',
      '🔧 deploy...',
    ]);
    endTurn(sessionId);
  });

  test('the text before a tool lands above its line; its result is told once, a failure names its error', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'read it');
    await deliver(sessionId, 'read it');
    say(sessionId, 'msg_a1', 'Reading.');
    step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'read' });
    step(sessionId, 'msg_a1', 'session.tool.called', { id: 'call_1', input: { path: path.join(folder, 'src', 'a.txt') } });
    await waitUntil(() => seen.statuses.length === 1, 'the tool line');
    assert.deepEqual(seen.posts, ['Reading.', '🔧 src/a.txt...']);
    step(sessionId, 'msg_a1', 'session.tool.success', { id: 'call_1', content: [{ type: 'text', text: '1: a' }] });
    await waitUntil(() => seen.statuses.length === 2, 'the done line');
    step(sessionId, 'msg_a1', 'session.step.ended', { finish: 'tool-calls' });
    step(sessionId, 'msg_a2', 'session.tool.input.started', { id: 'call_2', name: 'shell' });
    step(sessionId, 'msg_a2', 'session.tool.failed', { id: 'call_2', error: { message: 'denied, token=abc123secret' } });
    await waitUntil(() => seen.statuses.length === 3, 'the failure line');
    say(sessionId, 'msg_a3', 'Done.');
    endTurn(sessionId);
    await waitUntil(() => seen.outputs.length === 2, 'the answer');
    assert.deepEqual(seen.statuses, ['🔧 src/a.txt...', '✅ src/a.txt', '❌ shell: denied, token=[redacted]']);
    assert.deepEqual(seen.toolResults, [{ tool: 'read', output: '1: a', title: 'src/a.txt' }]);
    assert.equal(seen.outputs[1].meta.isContinuation, false, 'a later message starts its own');
  });

  /** The line of a call of one of the bot's own send tools, as OpenCode 1 (`openCodeOutputDedup.test.ts` › "the status line of a tool call"). */
  describe('a send of the agent\'s own', () => {
    const sendTools = ['charness_send_messages_to_user', 'charness_send_file_to_user', 'charness_answer_request'];
    let sessionId = '';
    let callCount = 0;

    const startTurn = async (): Promise<void> => {
      createAdapter();
      adapter.on('statusWithdrawn', () => seen.statuses.push('withdrawn'));
      sessionId = await start();
      adapter.sendInput(key, 'tell me');
      await deliver(sessionId, 'tell me');
    };
    const beginCall = (name: string, input: Record<string, string> = {}): string => {
      callCount += 1;
      const id = `call_send${callCount}`;
      step(sessionId, 'msg_a1', 'session.tool.input.started', { id, name });
      step(sessionId, 'msg_a1', 'session.tool.called', { id, input });
      return id;
    };
    const succeed = (id: string) => step(sessionId, 'msg_a1', 'session.tool.success', { id, content: [] });
    const fail = (id: string, message: string) => step(sessionId, 'msg_a1', 'session.tool.failed', { id, error: { message } });

    for (const tool of sendTools) {
      test(`${tool} shows no line at any stage: what it posted is what the topic sees`, async () => {
        await startTurn();
        const id = beginCall(tool);
        await sleep(quietMs);
        succeed(id);
        await sleep(quietMs);
        assert.deepEqual(seen.statuses, []);
        // The next tool shows its line as ever.
        beginCall('shell', { command: 'yarn test' });
        await waitUntil(() => seen.statuses.length === 1, 'the next tool\'s line');
        assert.deepEqual(seen.statuses, ['🔧 yarn test...']);
      });

      test(`${tool} failed: the «❌» is shown, and a retry that delivered takes it back, once`, async () => {
        await startTurn();
        fail(beginCall(tool), 'pass threadKey');
        await waitUntil(() => seen.statuses.length === 1, 'the failure line');
        const retry = beginCall(tool);
        await sleep(quietMs);
        assert.deepEqual(seen.statuses, [`❌ ${tool}: pass threadKey`], 'the failure stays until a send delivered');
        succeed(retry);
        succeed(beginCall(tool));
        await waitUntil(() => seen.statuses.length === 2, 'the failure line to go');
        await sleep(quietMs);
        assert.deepEqual(seen.statuses, [`❌ ${tool}: pass threadKey`, 'withdrawn']);
      });
    }

    test('the text before it lands though it shows no line', async () => {
      await startTurn();
      say(sessionId, 'msg_a1', 'Sending it.');
      beginCall(sendTools[0]);
      await waitUntil(() => seen.outputs.length === 1, 'the text');
      assert.deepEqual(seen.posts, ['Sending it.']);
    });

    test('a retry that delivers at once: the failure is never shown', async () => {
      await startTurn();
      fail(beginCall(sendTools[1]), 'no such file');
      succeed(beginCall(sendTools[1]));
      await sleep(quietMs);
      assert.deepEqual(seen.statuses.filter((status) => status.startsWith('❌')), []);
    });

    test('it leaves another tool\'s line alone: one still to come, one shown after its failure, another tool\'s failure', async () => {
      await startTurn();
      succeed(beginCall('shell', { command: 'yarn test' }));
      succeed(beginCall(sendTools[0]));
      await waitUntil(() => seen.statuses.length === 1, 'the line of the tool beside it');
      fail(beginCall(sendTools[0]), 'pass threadKey');
      await waitUntil(() => seen.statuses.length === 2, 'the failure line');
      fail(beginCall('shell', { command: 'yarn build' }), 'exit 1');
      succeed(beginCall(sendTools[0]));
      await waitUntil(() => seen.statuses.length === 3, 'the other tool\'s failure');
      succeed(beginCall(sendTools[0]));
      await sleep(quietMs);
      assert.deepEqual(seen.statuses, ['✅ yarn test', `❌ ${sendTools[0]}: pass threadKey`, '❌ shell: exit 1']);
    });
  });

  test('an `execute` call shows the tool calls it made', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'run it');
    await deliver(sessionId, 'run it');
    step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'execute' });
    step(sessionId, 'msg_a1', 'session.tool.success', {
      id: 'call_1',
      content: [{ type: 'text', text: 'ok' }],
      metadata: { toolCalls: [{ tool: 'charness.send_messages_to_user', status: 'completed' }, { tool: 'github.list', status: 'completed' }] },
    });
    await waitUntil(() => seen.toolResults.length === 1, 'the result');
    assert.equal(seen.toolResults[0].output, 'charness.send_messages_to_user\ngithub.list\nok');
  });

  test('a failed turn posts one redacted error line; an interrupted one posts none', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'fail');
    await deliver(sessionId, 'fail');
    endTurn(sessionId, 'failed', { error: { type: 'provider.invalid-request', message: 'refused: api_key=sk-ant-abc123' } });
    await waitUntil(() => seen.outputs.length === 1, 'the error line');
    assert.equal(seen.outputs[0].text, 'OpenCode error: refused: api_key=[redacted]');
    adapter.sendInput(key, 'stop me');
    await deliver(sessionId, 'stop me');
    say(sessionId, 'msg_a1', 'partial');
    endTurn(sessionId, 'interrupted', { reason: 'user' });
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    await sleep(quietMs);
    assert.deepEqual(seen.outputs.map((output) => output.text), ['OpenCode error: refused: api_key=[redacted]', 'partial']);
  });

  test('a turn that fails without a readable error still posts one line, and the log names what came', async (context) => {
    createAdapter();
    const sessionId = await start();
    const errors = context.mock.method(console, 'error', () => {});
    adapter.sendInput(key, 'fail');
    await deliver(sessionId, 'fail');
    endTurn(sessionId, 'failed', { error: { name: 'Oops', apiKey: 'sk-ant-abc123' } });
    await waitUntil(() => seen.outputs.length === 1, 'the error line');
    assert.equal(seen.outputs[0].text, 'OpenCode error: OpenCode request failed');
    const logged = errors.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(logged, /name, apiKey/);
    assert.doesNotMatch(logged, /sk-ant/);
  });

  test('the status line still held back is dropped when the bot is about to post', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'send');
    await deliver(sessionId, 'send');
    say(sessionId, 'msg_a1', 'Here it is.');
    step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'charness_send_messages_to_user' });
    await waitUntil(() => seen.outputs.length === 1, 'the text ahead of the call');
    adapter.flushPendingOutput(key);
    await sleep(quietMs);
    // Nor does the turn's end bring it back.
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.deepEqual(seen.statuses, []);
  });

  test('a permission is allowed once, on the session that asks — a sub-agent\'s too', async () => {
    createAdapter();
    const sessionId = await start();
    const child = { id: 'ses_child1', directory: folder, parentID: sessionId, created: Date.now() };
    fake.sessions.push(child);
    emit('session.created', child.id, { parentID: sessionId, location: { directory: folder } });
    emit('permission.asked', child.id, { id: 'per_1', action: 'external_directory', resources: ['/etc/*'] });
    await waitUntil(() => fake.requests.some((request) => request.path === `/api/session/${child.id}/permission/per_1/reply`), 'the reply');
    assert.deepEqual(fake.requests.find((request) => request.path.endsWith('/permission/per_1/reply'))?.body, { decision: 'once' });
  });

  for (const mode of ['short', 'full'] as const) {
    test(`a sub-agent keeps the topic working after the turn that started it; its text shows under /subagent full (${mode})`, async () => {
      createAdapter();
      setSubagentMode(mode);
      const sessionId = await start();
      adapter.sendInput(key, 'delegate');
      await deliver(sessionId, 'delegate');
      step(sessionId, 'msg_a1', 'session.tool.input.started', { id: 'call_1', name: 'subagent' });
      step(sessionId, 'msg_a1', 'session.tool.called', { id: 'call_1', input: { agent: 'general', description: 'count files', prompt: 'count' } });
      await waitUntil(() => seen.statuses.length === 1, 'the delegating line');
      assert.match(seen.statuses[0], /count files/);
      emit('session.created', 'ses_child2', { parentID: sessionId, location: { directory: folder } });
      emit('session.execution.started', 'ses_child2');
      endTurn(sessionId);
      say('ses_child2', 'msg_c1', 'seven files');
      think('ses_child2', 'msg_c1', 'hidden');
      await sleep(quietMs);
      assert.equal(adapter.checkIsWorking(key), true, 'the sub-agent still runs');
      assert.equal(adapter.checkIsBusy(key), false, 'the conversation\'s own turn is over');
      emit('session.execution.succeeded', 'ses_child2');
      await waitUntil(() => countSubagents() === 0, 'the sub-agent ends');
      const childOutputs = seen.outputs.filter((output) => output.meta.isSubagent);
      assert.deepEqual(childOutputs.map((output) => output.text), mode === 'full' ? ['seven files'] : []);
      assert.deepEqual(seen.thinking.filter((event) => event.phase !== 'turnEnd'), [], 'a sub-agent\'s reasoning is never shown');
    });
  }

  test('each topic gets its own session\'s events, over one stream', async () => {
    createAdapter();
    const first = await start();
    const second = await start(otherKey);
    assert.equal(fake.countStreams(), 1);
    say(second, 'msg_b1', 'for the second');
    say(first, 'msg_a1', 'for the first');
    say('ses_stranger', 'msg_x1', 'for nobody');
    await waitUntil(() => seen.outputs.length === 2, 'both');
    await sleep(quietMs);
    assert.deepEqual(seen.outputs.map((output) => [output.thread, output.text]).sort(), [['7', 'for the first'], ['8', 'for the second']]);
    await adapter.stopSessionAndWait(key);
    assert.equal(fake.countStreams(), 1, 'the other topic still listens');
    await adapter.stopSessionAndWait(otherKey);
    await waitUntil(() => fake.countStreams() === 0, 'the stream is closed with the last session');
  });

  test('calls that change a session go out in the order the bot asked for them', async () => {
    createAdapter();
    const sessionId = await start();
    // A new session first tells the plugin its self-review setting.
    await waitUntil(() => fake.plugin.calls.length === 1, 'the setting');
    const release = hold(fake.holdPrompts());
    const before = fake.requests.length;
    adapter.sendInput(key, 'first');
    adapter.sendEscape(key);
    adapter.sendInput(key, 'second');
    await waitUntil(() => prompts().some((request) => fake.requests.indexOf(request) >= before), 'the first call');
    await sleep(quietMs);
    const calls = () => fake.requests.slice(before).filter((request) => request.method === 'POST').map((request) => request.path.split('/').at(-1));
    assert.deepEqual(calls(), ['prompt'], 'nothing overtakes a call that is not answered yet');
    release();
    await waitUntil(() => calls().length === 3, 'the other two');
    assert.deepEqual(calls(), ['prompt', 'interrupt', 'prompt']);
    assert.equal(fake.requests.slice(before).find((request) => request.path === `/api/session/${sessionId}/interrupt`)?.query.resume, 'false');
  });

  test('a note goes into a running turn without starting one, and is not owed after it', async () => {
    createAdapter();
    const sessionId = await start();
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'idle note'), false);
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    assert.equal(await adapter.queueNoteIntoRunningTurn(key, 'the board changed'), true);
    assert.equal(fake.inbox.find((item) => item.text === 'the board changed')?.resume, false);
    // A note may never be read: a topic that waited for it would read as busy for good.
    assert.equal(adapter.checkHasUnconsumedInput(key), false);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    assert.equal(adapter.checkHasUnconsumedInput(key), false);
  });

  test('a prompt the server refuses is reported and owes no turn', async () => {
    createAdapter();
    const sessionId = await start();
    fake.sessions.splice(fake.sessions.findIndex((session) => session.id === sessionId), 1);
    adapter.sendInput(key, 'lost');
    await waitUntil(() => seen.errors.length === 1, 'the error');
    assert.match(seen.errors[0], /SessionNotFoundError/);
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('a turn that ended while the stream was down is ended after the reconnect, and a waiting permission is allowed', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'long');
    await deliver(sessionId, 'long');
    say(sessionId, 'msg_a1', 'half');
    await waitUntil(() => seen.outputs.length === 1, 'the tail');
    fake.dropStreams();
    fake.activeSessionIds.delete(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn is seen over');
    assert.equal(fake.countStreams(), 1);
    fake.permissions.set(sessionId, [{ id: 'per_2', action: 'shell' }]);
    fake.dropStreams();
    await waitUntil(() => fake.requests.some((request) => request.path.endsWith('/permission/per_2/reply')), 'the permission is allowed');
  });

  /** A reconnect stopped in the middle of its read: what runs is answered, the inbox is not. Returns what lets it go on. */
  async function holdReconnect(sessionId: string): Promise<() => Promise<void>> {
    const release = hold(fake.holdInboxReads());
    const countReads = (name: string) => fake.requests.filter((request) => request.method === 'GET' && request.path === `/api/session/${sessionId}/${name}`).length;
    const inboxReads = countReads('inbox');
    const permissionReads = countReads('permission');
    fake.dropStreams();
    await waitUntil(() => countReads('inbox') > inboxReads && fake.countStreams() === 1, 'the read is under way');
    return async () => {
      release();
      await waitUntil(() => countReads('permission') > permissionReads, 'the read is over');
    };
  }

  test('a turn that ends while a reconnect reads what runs stays ended', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    const finishRead = await holdReconnect(sessionId);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
    await finishRead();
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('a sub-agent that ends while a reconnect reads what runs stays ended', async () => {
    createAdapter();
    const sessionId = await start();
    fake.sessions.push({ id: 'ses_child6', directory: folder, parentID: sessionId, created: Date.now() });
    fake.activeSessionIds.add('ses_child6');
    const finishRead = await holdReconnect(sessionId);
    endTurn('ses_child6');
    await sleep(waitStepMs * 5);
    await finishRead();
    assert.equal(adapter.checkIsBusy(key), false);
  });

  test('a turn that starts while a reconnect reads what runs goes on, its text one message', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'first');
    await deliver(sessionId, 'first');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    fake.activeSessionIds.delete(sessionId);
    const finishRead = await holdReconnect(sessionId);
    fake.activeSessionIds.add(sessionId);
    emit('session.execution.started', sessionId);
    say(sessionId, 'msg_a1', 'one ');
    await waitUntil(() => seen.outputs.length === 1, 'the first words');
    await finishRead();
    assert.equal(adapter.checkIsBusy(key), true, 'the new turn runs');
    say(sessionId, 'msg_a1', 'two');
    endTurn(sessionId);
    await waitUntil(() => seen.outputs.length === 2, 'the rest');
    assert.equal(seen.outputs[1].meta.isContinuation, true);
  });

  test('a prompt sent while a reconnect reads what waits is still on its way after it', async () => {
    createAdapter();
    const sessionId = await start();
    const finishRead = await holdReconnect(sessionId);
    const releasePrompts = hold(fake.holdPrompts());
    adapter.sendInput(key, 'next');
    await finishRead();
    assert.equal(adapter.checkIsBusy(key), true);
    assert.equal(adapter.checkHasUnconsumedInput(key), true);
    releasePrompts();
    await deliver(sessionId, 'next');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
  });

  test('a prompt sent after an interrupt is on its way when the interrupted turn ends; one posted before it is not', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    adapter.sendInput(key, 'and this');
    await waitUntil(() => fake.inbox.length === 1, 'the second prompt waits');
    await interrupt(sessionId);
    endTurn(sessionId, 'interrupted', { reason: 'user' });
    await waitUntil(() => !adapter.checkIsBusy(key), 'no turn starts by itself');
    assert.equal(adapter.checkHasUnconsumedInput(key), false);

    adapter.sendInput(key, 'work again');
    await waitUntil(() => fake.inbox.length === 2, 'the next prompt is posted');
    await deliver(sessionId, 'work again');
    deliverWaiting(sessionId);
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    const releasePrompts = hold(fake.holdPrompts());
    adapter.sendEscape(key);
    adapter.sendInput(key, 'instead');
    say(sessionId, 'msg_a1', 'cut short');
    endTurn(sessionId, 'interrupted', { reason: 'user' });
    await waitUntil(() => seen.outputs.at(-1)?.meta.isFinal === true, 'the interrupted turn ends');
    assert.equal(adapter.checkIsBusy(key), true, 'the new prompt starts a turn');
    assert.equal(adapter.checkHasUnconsumedInput(key), true);
    releasePrompts();
    await deliver(sessionId, 'instead');
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'its turn ends');
  });

  test('a session the server lost is said so and closed', async () => {
    createAdapter();
    let closedCount = 0;
    adapter.on('closed', () => {
      closedCount += 1;
    });
    const sessionId = await start();
    fake.sessions.splice(fake.sessions.findIndex((session) => session.id === sessionId), 1);
    fake.dropStreams();
    await waitUntil(() => closedCount === 1, 'the session is closed');
    assert.equal(adapter.checkIsActive(key), false);
    assert.deepEqual(seen.outputs.map((output) => [output.text, output.meta.isBackendNotice]), [[t('openCodeServer.restartedSessionLostNotice'), true]]);
    await waitUntil(() => fake.countStreams() === 0, 'the stream is closed');
  });

  test('a stop interrupts the session, says stopped, and shows nothing more of it', async () => {
    createAdapter();
    let stoppedCount = 0;
    adapter.on('stopped', () => {
      stoppedCount += 1;
    });
    const sessionId = await start();
    say(sessionId, 'msg_a1', 'held back');
    await sleep(waitStepMs * 5);
    await adapter.stopSessionAndWait(key);
    say(sessionId, 'msg_a1', 'late');
    await sleep(quietMs);
    assert.equal(stoppedCount, 1);
    assert.equal(adapter.checkIsActive(key), false);
    assert.ok(fake.requests.some((request) => request.path === `/api/session/${sessionId}/interrupt`));
    assert.deepEqual(seen.outputs, []);
  });

  /** The bot's own tool server is up on `port`, as after the bot's boot. */
  function serveBotTools(port = toolServerPort): void {
    toolServerPort = port;
    configureSchedulerMcpInjection({ getSecret: async () => 'secret', port });
  }

  const toolServerPuts = () => fake.requests.filter((request) => request.method === 'PUT' && request.path === `/api/experimental/mcp/${botToolServerName}`);

  /** What the bot changed on the server from request `before` on. Not the note it takes after each turn: that call waits for nothing and may land late. */
  function listChanges(before: number): Array<string | undefined> {
    return fake.requests.slice(before).filter((request) => request.method !== 'GET').map((request) => request.path.split('/').at(-1))
      .filter((name) => name !== 'takeSkillsGivenTwiceNote');
  }

  /** One prompt that reaches the server and whose turn ends. */
  async function runTurn(sessionId: string, text: string): Promise<void> {
    adapter.sendInput(key, text);
    await deliver(sessionId, text);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn ends');
  }

  test('the bot\'s tool server is in the folder before a prompt goes out, its tools not hidden behind `execute`', async () => {
    serveBotTools();
    createAdapter();
    const sessionId = await start();
    const before = fake.requests.length;
    const putsBefore = toolServerPuts().length;
    await runTurn(sessionId, 'first');
    const changes = listChanges(before);
    assert.deepEqual(changes.filter((name) => name === botToolServerName || name === 'prompt'), [botToolServerName, 'prompt']);
    const put = toolServerPuts()[putsBefore];
    assert.equal(put.query['location[directory]'], folder);
    const { config } = put.body as { config: { type: string; url: string; codemode: boolean; oauth: boolean; headers: Record<string, string> } };
    assert.deepEqual([config.type, config.url, config.codemode, config.oauth], ['remote', `http://127.0.0.1:${toolServerPort}/mcp`, false, false]);
    assert.match(config.headers.Authorization, /^Bearer /);
    await runTurn(sessionId, 'second');
    assert.equal(toolServerPuts().length, putsBefore + 1, 'a connected one stays');
  });

  test('it is put again when the server lost it, when it is not connected, and when the bot moved to another port', async () => {
    serveBotTools();
    createAdapter();
    const sessionId = await start();
    await runTurn(sessionId, 'one');
    const putsAfterFirst = toolServerPuts().length;
    fake.toolServers.clear();
    await runTurn(sessionId, 'two');
    assert.equal(toolServerPuts().length, putsAfterFirst + 1, 'lost');
    fake.toolServers.get(folder)!.get(botToolServerName)!.status = 'failed';
    await runTurn(sessionId, 'three');
    assert.equal(toolServerPuts().length, putsAfterFirst + 2, 'failed');
    serveBotTools(toolServerPort + 1);
    await runTurn(sessionId, 'four');
    assert.equal(toolServerPuts().length, putsAfterFirst + 3, 'another port');
  });

  test('a tool server that does not connect holds the prompt back only for the wait, with one log line', async (context) => {
    serveBotTools();
    createAdapter();
    const sessionId = await start();
    fake.setToolServerStatus('pending');
    const warnings = context.mock.method(console, 'warn', () => {});
    const sentAt = Date.now();
    await runTurn(sessionId, 'go on');
    assert.ok(Date.now() - sentAt >= toolServerWaitMs, 'waited');
    assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]).includes('tool server')).length, 1);
  });

  test('nor is it waited for twice by a first prompt that waits for the server to load the folder', async (context) => {
    serveBotTools();
    createAdapter();
    // The effort of a conversation with no model of its own is the plugin's to keep: without it the prompt goes in waiting first.
    fake.plugin.isLoaded = false;
    await start();
    fake.setToolServerStatus('pending');
    const warnings = context.mock.method(console, 'warn', () => {});
    const putsBefore = toolServerPuts().length;
    const postsBefore = prompts().length;
    adapter.sendInput(key, 'go on');
    await waitUntil(() => prompts().length === postsBefore + 2, 'the prompt goes in waiting, then is started');
    assert.equal(toolServerPuts().length, putsBefore + 1);
    assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]).includes('tool server')).length, 1);
  });

  test('topics of one folder wait for its tool server together, not one after another', async () => {
    serveBotTools();
    createAdapter();
    const topics = [key, otherKey, thirdKey];
    for (const topic of topics) await start(topic);
    fake.setToolServerStatus('pending');
    const putsBefore = toolServerPuts().length;
    for (const topic of topics) adapter.sendInput(topic, `from ${topic.thread}`);
    await waitUntil(() => fake.inbox.length === topics.length, 'the three prompts');
    assert.equal(toolServerPuts().length, putsBefore + 1, 'one attempt for the three');
  });

  test('a session\'s shell gets the person\'s environment without the bot\'s secrets, before its first prompt; a sub-agent\'s too', async () => {
    createAdapter();
    const before = fake.requests.length;
    const sessionId = await start(key, 'first words');
    await deliver(sessionId, 'first words');
    const changes = listChanges(before);
    assert.deepEqual(changes, ['session', 'setSessionFlags', 'environment', 'prompt']);
    const expected = { XDG_CONFIG_HOME: botEnvironment.XDG_CONFIG_HOME, TMPDIR: botEnvironment.TMPDIR };
    assert.deepEqual(fake.environments.get(sessionId), expected);
    fake.sessions.push({ id: 'ses_child3', directory: folder, parentID: sessionId, created: Date.now() });
    emit('session.created', 'ses_child3', { parentID: sessionId, location: { directory: folder } });
    await waitUntil(() => fake.environments.has('ses_child3'), 'the sub-agent\'s environment');
    assert.deepEqual(fake.environments.get('ses_child3'), expected);
  });

  test('a restarted server gets the environment again, after the reconnect', async () => {
    createAdapter();
    const sessionId = await start();
    await runTurn(sessionId, 'before');
    fake.environments.clear();
    fake.dropStreams();
    await waitUntil(() => fake.environments.has(sessionId), 'the environment again');
  });

  // An operator's server comes back behind the same address and password: nothing but the drop says it is a new one.
  test('a prompt sent before the reconnect waits for the shell environment too', async () => {
    createAdapter();
    const sessionId = await start();
    await runTurn(sessionId, 'before');
    fake.environments.clear();
    const before = fake.requests.length;
    fake.dropStreams();
    await sleep(dropNoticeMs);
    assert.equal(fake.countStreams(), 0, 'not reconnected yet');
    adapter.sendInput(key, 'after');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'after'), 'the prompt');
    const changes = listChanges(before);
    assert.deepEqual(changes.slice(0, 2), ['environment', 'prompt']);
  });

  // The server is replaced once more within the same pause: the next try opens at once, and the read that follows may fail.
  test('a prompt after a reconnect whose read failed brings the shell environment', async () => {
    createAdapter({ resyncRetryDelayMs: waitLimitMs });
    const sessionId = await start();
    await runTurn(sessionId, 'before');
    fake.environments.clear();
    const countSessionReads = () => fake.requests.filter((request) => request.method === 'GET' && request.path === `/api/session/${sessionId}`).length;
    const readsBefore = countSessionReads();
    const endFailure = hold(fake.failCalls(/^GET \/api\/session\/ses_[^/]+$/, 500));
    fake.dropStreams();
    await waitUntil(() => countSessionReads() > readsBefore && fake.countStreams() === 1, 'the reconnect\'s read fails');
    await sleep(waitStepMs * 5);
    endFailure();
    assert.equal(fake.environments.has(sessionId), false, 'the failed read sent none');
    const before = fake.requests.length;
    adapter.sendInput(key, 'after');
    await waitUntil(() => fake.inbox.some((item) => item.text === 'after'), 'the prompt after the reconnect');
    const changes = listChanges(before);
    assert.deepEqual(changes, ['environment', 'prompt']);
  });

  function deliverWaiting(sessionId: string): void {
    const [item] = fake.inbox.splice(0, 1);
    emit('session.inbox.delivered', sessionId, { inboxID: item.id });
  }

  function callSendTool(sessionId: string, message: string, how: 'success' | 'failed' = 'success'): void {
    step(sessionId, message, 'session.tool.input.started', { id: `call_${message}`, name: `${botToolServerName}_send_messages_to_user` });
    step(sessionId, message, `session.tool.${how}`, how === 'success' ? { id: `call_${message}`, content: [] } : { id: `call_${message}`, error: { message: 'no' } });
  }

  const watchCases: Array<{ title: string; reminders: number; how?: 'failed' | 'interrupted'; act: (sessionId: string) => void | Promise<void> }> = [
    {
      title: 'a send by a step that read the message answers it',
      reminders: 0,
      act: (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        callSendTool(sessionId, 'msg_a2');
      },
    },
    {
      title: 'plain text, a send that failed and another tool do not',
      reminders: 1,
      act: (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        say(sessionId, 'msg_a2', 'yes');
        callSendTool(sessionId, 'msg_a2', 'failed');
        step(sessionId, 'msg_a2', 'session.tool.input.started', { id: 'call_read', name: 'read' });
        step(sessionId, 'msg_a2', 'session.tool.success', { id: 'call_read', content: [] });
      },
    },
    {
      title: 'a send by the step that was under way when it arrived does not',
      reminders: 1,
      act: (sessionId) => {
        deliverWaiting(sessionId);
        callSendTool(sessionId, 'msg_a1');
      },
    },
    {
      title: 'a second one the turn did not get to leaves the first one owed',
      reminders: 1,
      act: async (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        adapter.sendInput(key, 'and that?', { isMidTurnAnswerWatched: true });
        await waitUntil(() => fake.inbox.length === 1, 'the second message is posted');
      },
    },
    {
      title: 'one send answers every message its step had read',
      reminders: 0,
      act: async (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        adapter.sendInput(key, 'and that?', { isMidTurnAnswerWatched: true });
        await waitUntil(() => fake.inbox.length === 1, 'the second message is posted');
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a3', 'session.step.started');
        callSendTool(sessionId, 'msg_a3');
      },
    },
    {
      title: 'a second one taken in after the first was answered is owed its own answer',
      reminders: 1,
      act: async (sessionId) => {
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a2', 'session.step.started');
        callSendTool(sessionId, 'msg_a2');
        adapter.sendInput(key, 'and that?', { isMidTurnAnswerWatched: true });
        await waitUntil(() => fake.inbox.length === 1, 'the second message is posted');
        deliverWaiting(sessionId);
        step(sessionId, 'msg_a3', 'session.step.started');
      },
    },
    {
      title: 'a message the turn never read, taken by the next one, owes nothing',
      reminders: 0,
      act: (sessionId) => {
        endTurn(sessionId);
        emit('session.execution.started', sessionId);
        deliverWaiting(sessionId);
      },
    },
    { title: 'a failed turn owes nothing', reminders: 0, how: 'failed', act: (sessionId) => deliverWaiting(sessionId) },
    { title: 'an interrupted turn owes nothing', reminders: 0, how: 'interrupted', act: (sessionId) => deliverWaiting(sessionId) },
  ];

  for (const { title, reminders, how, act } of watchCases) {
    test(`a message into a running turn: ${title}`, async () => {
      createAdapter();
      const sessionId = await start();
      await takeWatchedMessageIn(sessionId);
      await act(sessionId);
      assert.equal(await countReminders(sessionId, how), reminders);
    });
  }

  test('an interrupt that met no turn ends nothing: a message into the next turn is watched', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'work');
    await deliver(sessionId, 'work');
    await waitUntil(() => !adapter.checkHasUnconsumedInput(key), 'the prompt is taken in');
    // The server answers that nothing ran.
    fake.activeSessionIds.delete(sessionId);
    await interrupt(sessionId);
    step(sessionId, 'msg_a1', 'session.step.started');
    adapter.sendInput(key, 'and this?', { isMidTurnAnswerWatched: true });
    await waitUntil(() => fake.inbox.length === 1, 'the message is posted');
    deliverWaiting(sessionId);
    assert.equal(await countReminders(sessionId), 1);
  });

  test('a message that starts a turn is not watched, nor is the reminder itself', async () => {
    createAdapter();
    const sessionId = await start();
    adapter.sendInput(key, 'hello', { isMidTurnAnswerWatched: true });
    await deliver(sessionId, 'hello');
    adapter.sendInput(key, midTurnAnswerReminderPrompt);
    await waitUntil(() => fake.inbox.length === 1, 'the reminder is posted');
    deliverWaiting(sessionId);
    assert.equal(await countReminders(sessionId), 0);
  });
});
