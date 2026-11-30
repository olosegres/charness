/**
 * @description The mid-turn answer watch (`utils/midTurnAnswerWatch.ts`) at adapter level, in the branches the process-level flows do
 * not reach.
 *
 * json-stream: a watched message answered in plain text only (no answer), a turn the person interrupts, a turn that ends in an error, a turn the bot's own compaction ends, a watched message that OPENS a turn instead of joining one, a
 * message the bot itself writes into a running turn (a reminder taken in mid-turn arms nothing: no loop), a sub-agent's send, a send
 * that FAILED (its `tool_result` is an error), an answer_request that succeeded or failed, a send under the bot's server name from before
 * the rename.
 * OpenCode — the watched message is posted with the bot's own id, and a step answers only when its `parentID` is that id or a later
 * one: the arm (a message posted while busy, with an id after the newest the session showed; not one posted while idle, one that
 * replaces a provider retry, nor a bot prompt), a post never announced (the lost event the id makes harmless), a fresh session where a
 * step that read an earlier message sends, a step that read the message answering in plain text only (no answer), two posts back to back while the agent starts (every post, a note too, is named by
 * the bot, so they sort in the order it posted them), a step with a LATER parent, the in-flight step's
 * delivered send, a send part that ended in `error`, a post into the running turn that keeps the step's unsent text, a post while a
 * backgrounded sub-agent streams after the parent went idle (its unsent words are sent), an idle with no
 * step that read the watched message (posted as the server ended the turn), an answer_request part `completed` or in `error`, `/esc` on an idle session
 * followed by a turn the bot did not start (its busy lets the abort guard go), a compaction summary, a turn that fails, a wedged idle (its recovery replays the
 * person's prompt — no reminder may replace it), a post that fails (also after a later arm, and a watch put back judged against what
 * was already answered meanwhile), a free-text reply to a pending question (the bot aborts the turn before posting it: no mid-turn message).
 * The id's own format: `openCodeMessageId.test.ts`.
 * And which forwarded prompts are watched at all, and the agent's names of the bot's send tools.
 *
 * The answered / unanswered / reminder-turn / interrupt cases run end to end in `midTurnAnswerReminderE2e.test.ts` (json-stream) and
 * `midTurnAnswerReminderOpenCodeE2e.test.ts` (OpenCode). Frames and events are the shapes of the CLI's stream-json and of OpenCode's
 * event stream; no `claude` process and no OpenCode server is involved.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { OpenCodeAdapter, type OpenCodeSession } from '../adapters/openCodeAdapter';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { checkIsMidTurnAnswerWatched, checkIsAnswerTool, getWatchAfterMidTurnMessage } from '../utils/midTurnAnswerWatch';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';
import { createOpenCodeMessageId } from '../utils/openCodeMessageId';
import { createServerOpenCodeMessageId } from './openCodeServerMessageId';
import { getDefaultDisplayPrefs } from '../utils/displayVerbosity';

const key: SessionKey = makeTelegramKey(-100999666, 83);
const sessionId = 'sess-mid-turn';
const sendToolName = 'mcp__charness__send_messages_to_user';
const answerRequestToolName = 'mcp__charness__answer_request';

const initFrame = JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fake-model' }) + '\n';
const echoFrame = (text: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, isReplay: true }) + '\n';
const textDeltaFrame = (text: string): string => JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } }) + '\n';
const thinkingFrame = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Thinking.' } } }) + '\n';
const toolUseFrame = (tool: string, toolUseId: string = `toolu_${tool}`, parentToolUseId: string | null = null): string =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: tool, input: {} }] }, parent_tool_use_id: parentToolUseId, session_id: sessionId }) + '\n';
const toolResultFrame = (toolUseId: string, isError: boolean): string =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: isError ? 'Nothing was sent.' : 'Delivered 1 message: 1 text.', is_error: isError }] }, parent_tool_use_id: null, session_id: sessionId }) + '\n';
const resultFrame = (isError: boolean): string => JSON.stringify({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: isError ? 'API Error: 500' : '' }) + '\n';

const created: Array<{ adapter: ClaudeJsonStreamAdapter; session: StreamSession }> = [];

afterEach(() => {
  for (const { adapter, session } of created.splice(0)) adapter['clearTimers'](session);
});

function createAdapter(): { adapter: ClaudeJsonStreamAdapter; session: StreamSession; reminders: SessionKey[] } {
  const adapter = new ClaudeJsonStreamAdapter({ lifecycle: 'idle', writeFifo: async () => {} });
  const session = createStreamSessionFixture({ key, pid: process.pid, sessionId });
  adapter['sessions'].set(keyToString(key), session);
  created.push({ adapter, session });
  const reminders: SessionKey[] = [];
  adapter.on('midTurnAnswerMissing', (reminderKey: SessionKey) => reminders.push(reminderKey));
  // An `error` event must never fire here.
  adapter.on('error', (_key: SessionKey, error: Error) => assert.fail(error.message));
  return { adapter, session, reminders };
}

/** A turn opened by `first` that has streamed reasoning and a tool call, with `second` taken into it. */
async function startTurnWithMidTurnMessage(adapter: ClaudeJsonStreamAdapter, session: StreamSession, second: { text: string; isWatched: boolean }): Promise<void> {
  await adapter.sendInputAndWait(key, 'first', { isMidTurnAnswerWatched: true });
  adapter['onStdout'](session, initFrame + echoFrame('first') + thinkingFrame + toolUseFrame('Read', 'toolu_read_1'));
  await adapter.sendInputAndWait(key, second.text, { isMidTurnAnswerWatched: second.isWatched });
  adapter['onStdout'](session, echoFrame(second.text) + thinkingFrame + toolUseFrame('Read', 'toolu_read_2'));
}

describe('json-stream adapter — the mid-turn answer watch', () => {
  it('the control: a watched message taken in mid-turn, then only reasoning and a tool call, then a normal end → one reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });

  it('a watched message answered in plain text only (a text block after it, no send) → one reminder: only a delivered send or answer_request counts', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, textDeltaFrame('Here is the answer to your message.') + resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });

  it('the person interrupts the turn (`/esc`) → no reminder, also when the CLI then writes an error result', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter.sendEscape(key);
    adapter['onStdout'](session, resultFrame(true));
    assert.deepEqual(reminders, []);
  });

  it('the turn ends in an error → no reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, resultFrame(true));
    assert.deepEqual(reminders, []);
  });

  it('a watched message taken in mid-turn, then the bot\'s own compaction ends the turn with a successful result → no reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    session.compactionInProgress = true;
    adapter['onStdout'](session, resultFrame(false));
    assert.deepEqual(reminders, []);
  });

  it('a watched message that OPENS a turn (echoed before the agent streamed anything) is no mid-turn message → no reminder for a silent turn', async () => {
    const { adapter, session, reminders } = createAdapter();
    await adapter.sendInputAndWait(key, 'only', { isMidTurnAnswerWatched: true });
    adapter['onStdout'](session, initFrame + echoFrame('only') + thinkingFrame + toolUseFrame('Read') + resultFrame(false));
    assert.deepEqual(reminders, []);
  });

  it('a message the bot writes into a running turn — the reminder itself, taken in mid-turn of a turn a queued message opened — is watched by nobody → no second reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: midTurnReminderLine, isWatched: false });
    adapter['onStdout'](session, resultFrame(false));
    assert.deepEqual(reminders, []);
  });

  it('a sub-agent\'s call of a send tool answers nothing: only the agent\'s own call counts', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, toolUseFrame(sendToolName, 'toolu_sub', 'toolu_task') + toolResultFrame('toolu_sub', false) + resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });

  // A delivered send answering is the json-stream flow's step 3 (`midTurnAnswerReminderE2e.test.ts`); only the failed one is here.
  it('a send that FAILED (its tool_result is an error) answers nothing → one reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, toolUseFrame(sendToolName, 'toolu_send') + toolResultFrame('toolu_send', true) + resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });

  it('a turn that also answers an earlier request: its successful answer_request is posted (and the agent writes no recap of it) → no reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, toolUseFrame(answerRequestToolName, 'toolu_answer') + toolResultFrame('toolu_answer', false) + resultFrame(false));
    assert.deepEqual(reminders, []);
  });

  it('an answer_request that FAILED (no such open request — the case in «Stream only») answers nothing → one reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, toolUseFrame(answerRequestToolName, 'toolu_answer') + toolResultFrame('toolu_answer', true) + resultFrame(false));
    assert.deepEqual(reminders, [key]);
  });

  it('an agent started before the rename sends under the old server name: that delivered send answers too → no reminder', async () => {
    const { adapter, session, reminders } = createAdapter();
    await startTurnWithMidTurnMessage(adapter, session, { text: 'second', isWatched: true });
    adapter['onStdout'](session, toolUseFrame('mcp__telegramBot__send_messages_to_user', 'toolu_old') + toolResultFrame('toolu_old', false) + resultFrame(false));
    assert.deepEqual(reminders, []);
  });
});

/** The bot's reminder line, as the adapter sees it: input like any other, not watched. */
const midTurnReminderLine = '[charness] the reminder line';

describe('checkIsAnswerTool — the bot\'s send tools as each CLI names them', () => {
  it('both send tools and answer_request under Claude Code\'s and OpenCode\'s names, the current and the pre-rename server name, count; a native question, another tool or a bare name do not', () => {
    for (const tool of ['send_messages_to_user', 'send_file_to_user', 'answer_request']) {
      for (const name of [`mcp__charness__${tool}`, `charness_${tool}`, `mcp__telegramBot__${tool}`, `telegramBot_${tool}`]) {
        assert.equal(checkIsAnswerTool(name), true, name);
      }
      assert.equal(checkIsAnswerTool(tool), false, `bare ${tool}`);
    }
    for (const tool of ['AskUserQuestion', 'question', 'mcp__telegram__send_message', 'mcp__charness__schedule_create', 'charness_todo_update']) {
      assert.equal(checkIsAnswerTool(tool), false, tool);
    }
  });
});

describe('checkIsMidTurnAnswerWatched — which forwarded prompts have their mid-turn answer watched', () => {
  it('a person\'s message that opened no request, in «Stream only», is watched; one that opened a request, one in a view with requests («Stream + answers» — a late answer to the agent\'s question there belongs to a request answered through answer_request — or «Answers only»), and a bot-made prompt are not', () => {
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true }, 'stream'), true);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: null }, 'stream'), true);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: 'req_1' }, 'stream'), false);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: null }, 'streamAnswers'), false, '«Stream + answers» shows the stream, yet has requests');
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId: null }, 'answers'), false);
    assert.equal(checkIsMidTurnAnswerWatched({ isPersonInput: false }, 'stream'), false);
    assert.equal(checkIsMidTurnAnswerWatched({}, 'stream'), false);
  });
});

describe('OpenCode adapter — the arm, which step can answer (by `parentID` against the id the message was posted with), the turns that owe nothing', () => {
  // Text of a step that read the message NOT answering, and a delivered send of one answering, are the OpenCode flow's steps 2 and 3, a
  // send of the in-flight step being no answer its step 5 (`midTurnAnswerReminderOpenCodeE2e.test.ts`); what no flow reaches is here.
  const openCodeKey = makeTelegramKey(-100999666, 84);
  const openCodeSessionId = 'ses_mid_turn';

  interface PostedPrompt {
    text: string;
    messageId: string | null;
  }

  interface OpenCodeHarness {
    adapter: OpenCodeAdapter;
    session: OpenCodeSession;
    reminders: SessionKey[];
    noResponses: SessionKey[];
    /** Every `output` event: the text, whether it continues the message before it, and whether it is a sub-agent's. */
    outputs: Array<{ text: string; isContinuation: boolean; isSubagent?: boolean }>;
    posts: PostedPrompt[];
    /** Settle the held `prompt_async` posts in order: each call takes the oldest one still pending. */
    settleNextPost: (outcome: 'accepted' | 'refused') => Promise<void>;
  }

  function createOpenCodeAdapter(overrides: Partial<OpenCodeSession> = {}, postMode: 'accepted' | 'held' = 'accepted'): OpenCodeHarness {
    const adapter = new OpenCodeAdapter();
    const session = createOpenCodeSessionFixture({ key: openCodeKey, sessionId: openCodeSessionId, workDir: '/tmp/work', isBusy: true, ...overrides });
    adapter['sessions'].set(keyToString(openCodeKey), session);
    const posts: PostedPrompt[] = [];
    const heldPosts: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    adapter['apiRequest'] = (async (method: string, requestPath: string, body?: { parts?: Array<{ text?: string }>; messageID?: string }) => {
      if (method === 'POST' && requestPath.endsWith('/prompt_async')) {
        posts.push({ text: body?.parts?.[0]?.text ?? '', messageId: body?.messageID ?? null });
        if (postMode === 'held') await new Promise<void>((resolve, reject) => { heldPosts.push({ resolve, reject }); });
      }
      return {};
    }) as OpenCodeAdapter['apiRequest'];
    const reminders: SessionKey[] = [];
    const noResponses: SessionKey[] = [];
    adapter.on('midTurnAnswerMissing', (reminderKey: SessionKey) => reminders.push(reminderKey));
    adapter.on('noResponse', (noResponseKey: SessionKey) => noResponses.push(noResponseKey));
    const outputs: OpenCodeHarness['outputs'] = [];
    adapter.on('output', (_key: SessionKey, text: string, hints?: { isContinuation?: boolean; isSubagent?: boolean }) =>
      outputs.push({ text, isContinuation: hints?.isContinuation === true, ...(hints?.isSubagent === true ? { isSubagent: true } : {}) }));
    adapter.on('status', () => {});
    adapter.on('error', () => {});
    const settleNextPost = async (outcome: 'accepted' | 'refused'): Promise<void> => {
      const post = heldPosts.shift();
      assert.ok(post, 'a post is held');
      if (outcome === 'accepted') post.resolve();
      else post.reject(new Error('fetch failed'));
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    return { adapter, session, reminders, noResponses, outputs, posts, settleNextPost };
  }

  function announceStep(harness: OpenCodeHarness, messageId: string, parentId: string): void {
    harness.adapter['handleMessageUpdate'](openCodeKey, { info: { role: 'assistant', id: messageId, parentID: parentId, sessionID: openCodeSessionId } });
  }

  function streamText(harness: OpenCodeHarness, messageId: string, text: string): void {
    harness.adapter['handlePartUpdate'](openCodeKey, { sessionID: openCodeSessionId, messageID: messageId, partID: `${messageId}_text`, field: 'text', delta: text }, false);
    harness.adapter['flushOutput'](openCodeKey);
  }

  function emitSendPart(harness: OpenCodeHarness, messageId: string, status: 'completed' | 'error', tool: string = 'charness_send_messages_to_user'): void {
    harness.adapter['handlePartUpdate'](openCodeKey, { part: { id: `${messageId}_${tool}`, messageID: messageId, sessionID: openCodeSessionId, type: 'tool', tool, state: { status } } }, false);
  }

  function idle(harness: OpenCodeHarness): void {
    harness.adapter['handleSessionIdle'](openCodeKey, { sessionID: openCodeSessionId });
  }

  /** Post a watched message; resolves the id it was posted with. */
  function postWatched(harness: OpenCodeHarness, text: string = 'what about this?'): string {
    harness.adapter.sendInput(openCodeKey, text, { isMidTurnAnswerWatched: true });
    const messageId = harness.posts[harness.posts.length - 1]?.messageId;
    assert.ok(messageId, 'a watched message is posted with the bot\'s own id');
    return messageId;
  }

  it('the review\'s lost event: a post never announced is still counted, then a watched post; a step that read the watched message sends the answer → no reminder', () => {
    const harness = createOpenCodeAdapter({ unconsumedInputCount: 1 });
    const watchedId = postWatched(harness);
    announceStep(harness, 'msg_step_b', watchedId);
    emitSendPart(harness, 'msg_step_b', 'completed');
    idle(harness);
    assert.deepEqual(harness.reminders, []);
  });

  it('a fresh session (no step announced yet) and a post: a step that read an EARLIER message sends, then the step that read the posted one only reasons → one reminder', () => {
    const harness = createOpenCodeAdapter();
    const earlierId = createOpenCodeMessageId(null);
    const watchedId = postWatched(harness);
    announceStep(harness, 'msg_step_a', earlierId);
    emitSendPart(harness, 'msg_step_a', 'completed');
    announceStep(harness, 'msg_step_b', watchedId);
    idle(harness);
    assert.deepEqual(harness.reminders, [openCodeKey]);
  });

  it('two posts back to back while the agent starts: both named by the bot, in the order it posted them; the first (idle, unwatched) one\'s answer is no answer to the second (watched); a send of a step that read the second answers', () => {
    const run = (isSecondAnswered: boolean): SessionKey[] => {
      const harness = createOpenCodeAdapter({ isBusy: false });
      harness.adapter.sendInput(openCodeKey, 'first', { isMidTurnAnswerWatched: true });
      const watchedId = postWatched(harness, 'second');
      // The first post's id is the bot's too: the server receiving it after the second post can no longer give it a LATER id.
      const firstId = harness.posts[0]?.messageId;
      assert.ok(firstId, 'the unwatched post is named by the bot as well');
      assert.ok(firstId < watchedId, 'the first post sorts before the second');
      announceStep(harness, 'msg_step_a', firstId);
      emitSendPart(harness, 'msg_step_a', 'completed');
      announceStep(harness, 'msg_step_b', watchedId);
      if (isSecondAnswered) emitSendPart(harness, 'msg_step_b', 'completed');
      idle(harness);
      return harness.reminders;
    };
    assert.deepEqual(run(false), [openCodeKey], 'answered only by the step that read the first message');
    assert.deepEqual(run(true), [], 'a step that read the second one answered it');
  });

  it('a step whose parent is LATER than the watched message (a note or OpenCode\'s own «Continue…» stored before it) read it too: its send answers → no reminder', () => {
    const harness = createOpenCodeAdapter();
    postWatched(harness);
    const laterId = createOpenCodeMessageId(harness.session.midTurnWatchedMessageId);
    announceStep(harness, 'msg_step_c', laterId);
    emitSendPart(harness, 'msg_step_c', 'completed');
    idle(harness);
    assert.deepEqual(harness.reminders, []);
  });

  it('a step that read the message answers in plain text only (the text reaches the topic) → one reminder: only a delivered send or answer_request counts', () => {
    const harness = createOpenCodeAdapter();
    const watchedId = postWatched(harness);
    announceStep(harness, 'msg_step_b', watchedId);
    streamText(harness, 'msg_step_b', 'Here is the answer.');
    assert.deepEqual(harness.outputs, [{ text: 'Here is the answer.', isContinuation: false }], 'the text did reach the topic');
    idle(harness);
    assert.deepEqual(harness.reminders, [openCodeKey]);
  });

  it('a delivered send of the step that was streaming when the message was posted (it read an earlier message) is no answer → one reminder', () => {
    const harness = createOpenCodeAdapter();
    const earlierId = createOpenCodeMessageId(null);
    announceStep(harness, 'msg_step_a', earlierId);
    const watchedId = postWatched(harness);
    emitSendPart(harness, 'msg_step_a', 'completed');
    announceStep(harness, 'msg_step_b', watchedId);
    idle(harness);
    assert.deepEqual(harness.reminders, [openCodeKey]);
  });

  it('a send part of a step that read the message, ended in `error`, answers nothing → one reminder', () => {
    const harness = createOpenCodeAdapter();
    const watchedId = postWatched(harness);
    announceStep(harness, 'msg_step_b', watchedId);
    emitSendPart(harness, 'msg_step_b', 'error');
    idle(harness);
    assert.deepEqual(harness.reminders, [openCodeKey]);
  });

  it('the arm: a watched message posted while busy arms (and is posted with an id after the newest the session showed); one posted while idle, one that replaces a provider retry, and a bot prompt do not', () => {
    const busy = createOpenCodeAdapter();
    const serverId = createServerOpenCodeMessageId(Date.now() + 60_000);
    busy.adapter['handleMessageUpdate'](openCodeKey, { info: { role: 'user', id: serverId, sessionID: openCodeSessionId } });
    const watchedId = postWatched(busy);
    assert.equal(busy.session.midTurnAnswerWatch.isArmed, true);
    assert.ok(watchedId > serverId, 'never before a message the server already stored');

    const idleSession = createOpenCodeAdapter({ isBusy: false });
    idleSession.adapter.sendInput(openCodeKey, 'opens a turn', { isMidTurnAnswerWatched: true });
    assert.equal(idleSession.session.midTurnAnswerWatch.isArmed, false);
    // Its turn then only reasons: no reminder at its idle.
    announceStep(idleSession, 'msg_only', createOpenCodeMessageId(null));
    idle(idleSession);
    assert.deepEqual(idleSession.reminders, []);

    const retry = createOpenCodeAdapter({ providerRetrySignature: 'retry-1' });
    retry.adapter.sendInput(openCodeKey, 'replaces the retry', { isMidTurnAnswerWatched: true });
    assert.equal(retry.session.midTurnAnswerWatch.isArmed, false);

    const botPrompt = createOpenCodeAdapter();
    botPrompt.adapter.sendInput(openCodeKey, 'a bot prompt');
    assert.equal(botPrompt.session.midTurnAnswerWatch.isArmed, false);
    assert.ok(botPrompt.posts[0]?.messageId, 'every post is named by the bot, a watched one or not');
  });

  it('a note into the running turn (the todo board) is named by the bot too: one posted just before a watched message sorts before it', async () => {
    const harness = createOpenCodeAdapter();
    assert.equal(await harness.adapter.queueNoteIntoRunningTurn(openCodeKey, 'the board changed'), true);
    const watchedId = postWatched(harness);
    const noteId = harness.posts[0]?.messageId;
    assert.ok(noteId, 'the note carries the bot\'s id');
    assert.ok(noteId < watchedId);
  });

  it('a step that read the message answers an earlier request through answer_request: a `completed` call answers → no reminder; an `error` one does not → one reminder', () => {
    for (const { status, expected } of [{ status: 'completed' as const, expected: [] }, { status: 'error' as const, expected: [openCodeKey] }]) {
      const harness = createOpenCodeAdapter();
      const watchedId = postWatched(harness);
      announceStep(harness, 'msg_step_answer', watchedId);
      emitSendPart(harness, 'msg_step_answer', status, 'charness_answer_request');
      idle(harness);
      assert.deepEqual(harness.reminders, expected, status);
    }
  });

  it('`/esc` on an IDLE session (no own idle follows the abort), then a turn the bot did not start (its own busy): a message posted into that turn is mid-turn → armed', () => {
    const harness = createOpenCodeAdapter({ isBusy: false });
    harness.adapter.sendSignal(openCodeKey, 'SIGINT');
    harness.adapter['handleSessionStatus'](openCodeKey, openCodeSessionId, { sessionID: openCodeSessionId, status: { type: 'busy' } });
    postWatched(harness);
    assert.equal(harness.session.midTurnAnswerWatch.isArmed, true, 'the turn\'s busy let the abort guard go');
  });

  it('a post into the running turn keeps what the step streamed and had not sent yet: it is sent before the post, and the step\'s next words continue the same message', () => {
    const harness = createOpenCodeAdapter();
    announceStep(harness, 'msg_step_a', createOpenCodeMessageId(null));
    // Tokens arrive faster than the batch window: nothing is sent yet when the person's message is posted.
    harness.adapter['handlePartUpdate'](openCodeKey, { sessionID: openCodeSessionId, messageID: 'msg_step_a', partID: 'msg_step_a_text', field: 'text', delta: 'Checking the lexer' }, false);
    assert.deepEqual(harness.outputs, [], 'still in the batch window');
    postWatched(harness);
    assert.deepEqual(harness.outputs, [{ text: 'Checking the lexer', isContinuation: false }], 'sent before the post, not wiped by it');
    streamText(harness, 'msg_step_a', ' and the parser.');
    assert.deepEqual(harness.outputs.slice(1), [{ text: ' and the parser.', isContinuation: true }], 'the step in flight goes on in the same message');
  });

  it('a backgrounded sub-agent still streaming after the parent went idle (`/subagent full`): a post sends the sub-agent\'s words waiting in its window instead of wiping them', () => {
    const harness = createOpenCodeAdapter({ isBusy: false, busyChildSessionIds: new Set(['ses_child']) });
    harness.adapter.setDisplayPrefsReader(() => ({ ...getDefaultDisplayPrefs(), subagent: 'full' }));
    harness.adapter['handlePartUpdate'](openCodeKey, { sessionID: 'ses_child', messageID: 'msg_child_a', partID: 'msg_child_a_text', field: 'text', delta: 'The sub-agent found the bug' }, true);
    assert.deepEqual(harness.outputs, [], 'still in the sub-agent\'s batch window');
    harness.adapter.sendInput(openCodeKey, 'and the tests?');
    assert.deepEqual(harness.outputs, [{ text: 'The sub-agent found the bug', isContinuation: false, isSubagent: true }]);
  });

  it('a message posted just as the server ended the turn (busy still set, its idle on the way): the idle comes with no step that read it → no reminder; the message opens a turn of its own', () => {
    const harness = createOpenCodeAdapter();
    const earlierUserId = createOpenCodeMessageId(null);
    postWatched(harness);
    // The old turn's last step (it read an earlier message) reports after the post: activity, so no wedge either.
    announceStep(harness, 'msg_step_old', earlierUserId);
    idle(harness);
    assert.deepEqual(harness.reminders, []);
    assert.deepEqual(harness.noResponses, []);
  });

  it('a compaction summary streamed into the topic is the server\'s text, no answer → the reminder at the idle', () => {
    const harness = createOpenCodeAdapter();
    const watchedId = postWatched(harness);
    announceStep(harness, 'msg_summary', watchedId);
    harness.session.isResponseCompactionSummary = true;
    harness.session.responseMessageId = 'msg_summary';
    harness.session.currentResponseText = 'The conversation so far.';
    harness.adapter['emitResponseTail'](openCodeKey, harness.session);
    idle(harness);
    assert.deepEqual(harness.reminders, [openCodeKey]);
  });

  it('a turn that fails (a provider error on the own session) → no reminder at its idle', () => {
    const harness = createOpenCodeAdapter({ midTurnAnswerWatch: getWatchAfterMidTurnMessage() });
    harness.adapter['handleOwnTurnFailure'](openCodeKey, { name: 'APIError', data: { message: 'Internal server error', statusCode: 500 } }, 'session.error');
    idle(harness);
    assert.deepEqual(harness.reminders, []);
  });

  it('a wedged idle — the message was posted and the session idled with nothing after it — goes to the wedge recovery (which replays the person\'s prompt), never to a reminder', () => {
    const harness = createOpenCodeAdapter();
    postWatched(harness);
    idle(harness);
    assert.deepEqual(harness.noResponses, [openCodeKey], 'the wedge is reported');
    assert.deepEqual(harness.reminders, [], 'no reminder replaces the prompt its recovery replays');
  });

  it('a free-text reply to the agent\'s pending question: the bot aborts the turn, then posts the reply before the abort\'s events → no mid-turn message, no reminder at the aborted turn\'s idle; the next turn arms again', () => {
    const harness = createOpenCodeAdapter();
    const abortedError = { name: 'MessageAbortedError', data: { message: 'Aborted' } };
    announceStep(harness, 'msg_step_asking', createOpenCodeMessageId(null));
    harness.adapter.sendSignal(openCodeKey, 'SIGINT');
    const replyId = postWatched(harness, 'neither, use a parser generator');
    assert.equal(harness.session.midTurnAnswerWatch.isArmed, false, 'a reply posted after the bot\'s abort joins no running turn');
    // What the server then reports for the abort: the aborted step's message carrying «Aborted», the «Aborted» error, the idle.
    harness.adapter['handleMessageUpdate'](openCodeKey, { info: { role: 'assistant', id: 'msg_step_asking', sessionID: openCodeSessionId, error: abortedError } });
    harness.adapter['handleSessionError'](openCodeKey, openCodeSessionId, { sessionID: openCodeSessionId, error: abortedError });
    idle(harness);
    assert.deepEqual(harness.reminders, []);
    assert.deepEqual(harness.noResponses, [], 'the aborted step\'s message is activity: no wedge either');
    // The reply's own turn: a message posted into it is mid-turn again.
    harness.adapter['handleSessionStatus'](openCodeKey, openCodeSessionId, { sessionID: openCodeSessionId, status: { type: 'busy' } });
    announceStep(harness, 'msg_step_reply', replyId);
    postWatched(harness, 'and keep it small');
    assert.equal(harness.session.midTurnAnswerWatch.isArmed, true, 'the abort\'s idle let the guard go');
  });

  it('a post that fails: the agent never got the message, so the watch is put back and the running turn\'s idle owes no reminder', async () => {
    const harness = createOpenCodeAdapter({}, 'held');
    postWatched(harness);
    assert.equal(harness.session.midTurnAnswerWatch.isArmed, true, 'armed while the post is on its way');
    await harness.settleNextPost('refused');
    assert.equal(harness.session.midTurnAnswerWatch.isArmed, false, 'put back once the post failed');
    harness.session.isBusy = true;
    announceStep(harness, 'msg_step_b', createOpenCodeMessageId(null));
    idle(harness);
    assert.deepEqual(harness.reminders, []);
  });

  it('a post that fails only after a LATER watched post armed: the later arm survives (only the watch this post set is put back)', async () => {
    const harness = createOpenCodeAdapter({}, 'held');
    postWatched(harness, 'first, its post will fail');
    const secondId = postWatched(harness, 'second');
    await harness.settleNextPost('refused');
    assert.equal(harness.session.midTurnAnswerWatch.isArmed, true, 'the second post\'s arm is kept');
    assert.equal(harness.session.midTurnWatchedMessageId, secondId);
    await harness.settleNextPost('accepted');
    harness.session.isBusy = true;
    announceStep(harness, 'msg_step_b', secondId);
    idle(harness);
    assert.deepEqual(harness.reminders, [openCodeKey], 'the second message\'s silent answer is still reminded');
  });

  it('a watch put back after a later post failed is judged against what was answered meanwhile: the earlier message answered while the later post was in flight → no reminder', async () => {
    const harness = createOpenCodeAdapter({}, 'held');
    const firstId = postWatched(harness, 'first');
    await harness.settleNextPost('accepted');
    postWatched(harness, 'second, its post will fail');
    announceStep(harness, 'msg_step_a', firstId);
    emitSendPart(harness, 'msg_step_a', 'completed');
    await harness.settleNextPost('refused');
    assert.equal(harness.session.midTurnWatchedMessageId, firstId, 'the first message\'s watch is back');
    idle(harness);
    assert.deepEqual(harness.reminders, []);
  });
});
