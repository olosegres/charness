/**
 * @description The `turnEnded` event carries what the adapter knows at that moment and the bot cannot read afterwards: whether input
 * written by the bot is still on its way, i.e. the next turn's. The bot marks the boundary of that turn from it
 * (`handleAgentTurnEnded`, `checkShouldMarkNewMessageAfterTurnEnd`): without it the next turn's first text is appended to the ending
 * turn's last text.
 *
 * A turn that ended in an error keeps its queue (the CLI runs a message queued behind a failed turn as its next turn), so the reading
 * says input is on its way after it too — or the next turn's first text would be glued to the error line. A turn's end leaves marked
 * entries (taken in by that turn, in a shape nothing matches) out of the reading, as it drops them.
 *
 * It also says whether the turn ended on a real model answer (no error, output tokens, no API error code on the turn) and then names the
 * process that gave it: the config directory it runs under and when the bot launched it — the proof an account's login works, which ends a
 * CLI refusal of the account (`getClaudeAuthRefusalEnd`).
 *
 * Frames are the shapes of the CLI's stream-json; the FIFO write is the adapter's test seam, no `claude` process is involved.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { TurnEndedEvent } from '../types';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';

const key: SessionKey = makeTelegramKey(-100999666, 82);

const initFrame = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-turn-ended', model: 'fake-model' }) + '\n';
const echoFrame = (text: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, isReplay: true }) + '\n';
const resultFrame = (isError: boolean): string => JSON.stringify({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: isError ? '' : 'done' }) + '\n';

const created: Array<{ adapter: ClaudeJsonStreamAdapter; session: StreamSession }> = [];

afterEach(() => {
  for (const { adapter, session } of created.splice(0)) adapter['clearTimers'](session);
});

function createAdapter(overrides: Partial<StreamSession> = {}): { adapter: ClaudeJsonStreamAdapter; session: StreamSession; turnEnds: Array<TurnEndedEvent | undefined> } {
  const adapter = new ClaudeJsonStreamAdapter({ lifecycle: 'idle', writeFifo: async () => {} });
  const session = createStreamSessionFixture({ key, pid: process.pid, sessionId: 'sess-turn-ended', ...overrides });
  adapter['sessions'].set(keyToString(key), session);
  created.push({ adapter, session });
  const turnEnds: Array<TurnEndedEvent | undefined> = [];
  adapter.on('turnEnded', (_key: SessionKey, event?: TurnEndedEvent) => turnEnds.push(event));
  return { adapter, session, turnEnds };
}

describe('json-stream adapter — the turnEnded event says whether input is on its way', () => {
  it('a message written while the turn ran and not echoed yet is on its way at the turn\'s end', async () => {
    const { adapter, session, turnEnds } = createAdapter();
    await adapter.sendInputAndWait(key, 'first');
    adapter['onStdout'](session, initFrame + echoFrame('first'));
    await adapter.sendInputAndWait(key, 'second');
    adapter['onStdout'](session, resultFrame(false));
    assert.deepEqual(turnEnds, [{ hasInputOnItsWay: true, isCompletedAgentTurn: true }]);
  });

  it('after a turn that ended in an ERROR the message queued behind it is still on its way (the error keeps the queue for the next turn)', async () => {
    const { adapter, session, turnEnds } = createAdapter();
    await adapter.sendInputAndWait(key, 'first');
    adapter['onStdout'](session, initFrame + echoFrame('first'));
    await adapter.sendInputAndWait(key, 'second');
    adapter['onStdout'](session, resultFrame(true));
    assert.deepEqual(turnEnds, [{ hasInputOnItsWay: true, isCompletedAgentTurn: false }]);
    assert.equal(adapter.checkHasUnconsumedInput(key), true, 'the error kept the queue: the CLI runs that message as its next turn');
  });

  it('nothing is on its way when the turn took in every message it was written, or none was queued', async () => {
    const { adapter, session, turnEnds } = createAdapter();
    await adapter.sendInputAndWait(key, 'first');
    adapter['onStdout'](session, initFrame + echoFrame('first') + resultFrame(false));
    await adapter.sendInputAndWait(key, 'second');
    adapter['onStdout'](session, initFrame + echoFrame('second') + resultFrame(true));
    assert.deepEqual(turnEnds, [{ hasInputOnItsWay: false, isCompletedAgentTurn: true }, { hasInputOnItsWay: false, isCompletedAgentTurn: false }]);
  });

  it('a replayed manual boundary excludes its result even when the summary has output tokens', () => {
    const { adapter, session, turnEnds } = createAdapter();
    const boundary = '{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"manual"}}\n';
    const result = '{"type":"result","subtype":"success","result":"","usage":{"output_tokens":0},"modelUsage":{"model":{"outputTokens":50}}}\n';
    adapter['onStdout'](session, initFrame + boundary + result);
    assert.equal(turnEnds[0]?.isCompletedAgentTurn, false);
    assert.ok(turnEnds[0]?.modelAnswer, 'the fully observed summary can still prove account recovery');
  });

  it('distinguishes a tool turn adopted at its result from an empty control, an interrupt and a late compaction result', () => {
    const { adapter, session, turnEnds } = createAdapter();
    const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const result = { type: 'result', subtype: 'success', is_error: false, result: '' };
    const toolResult = JSON.stringify({ ...result, usage, stop_reason: 'tool_use', terminal_reason: 'hook_stopped' }) + '\n';
    adapter['onStdout'](session, toolResult);
    adapter['onStdout'](session, JSON.stringify(result) + '\n');
    session.swallowNextAbortError = true;
    adapter['onStdout'](session, toolResult);
    session.isCompactionResultPending = true;
    adapter['onStdout'](session, toolResult);
    assert.deepEqual(turnEnds.map((event) => event?.isCompletedAgentTurn), [true, false, false, false]);
  });
});

describe('json-stream adapter — the turnEnded event names the process that gave a real model answer', () => {
  const processConfigDir = '/data/dir/claude-profiles/work';
  const processLaunchedAtMs = 1_797_339_087_525;
  const usageFields = { usage: { input_tokens: 7, cache_read_input_tokens: 24601, cache_creation_input_tokens: 1301, output_tokens: 43 } };
  const answerResultFrame = (fields: Record<string, unknown>): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', ...fields }) + '\n';
  const apiErrorFrame = (code: string): string => JSON.stringify({ type: 'assistant', error: code, message: { role: 'assistant', content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] } }) + '\n';

  async function endTurnWith(frames: string): Promise<Array<TurnEndedEvent | undefined>> {
    const { adapter, session, turnEnds } = createAdapter({ configDir: processConfigDir, launchedAtMs: processLaunchedAtMs });
    await adapter.sendInputAndWait(key, 'first');
    adapter['onStdout'](session, initFrame + echoFrame('first') + frames);
    return turnEnds;
  }

  it('a turn that produced model output carries its process\' account folder and launch time', async () => {
    assert.deepEqual(await endTurnWith(answerResultFrame(usageFields)), [{ hasInputOnItsWay: false, isCompletedAgentTurn: true, modelAnswer: { configDir: processConfigDir, processLaunchedAtMs } }]);
  });

  it('a process whose launch time is unknown (an adopted one with an old wrapper) still reports the answer, with no time', async () => {
    const { adapter, session, turnEnds } = createAdapter({ configDir: null, launchedAtMs: null });
    await adapter.sendInputAndWait(key, 'first');
    adapter['onStdout'](session, initFrame + echoFrame('first') + answerResultFrame(usageFields));
    assert.deepEqual(turnEnds, [{ hasInputOnItsWay: false, isCompletedAgentTurn: true, modelAnswer: { configDir: null, processLaunchedAtMs: null } }]);
  });

  it('an error result — the refused turn itself — carries none', async () => {
    assert.deepEqual(await endTurnWith(answerResultFrame({ is_error: true, result: 'Invalid API key · Please run /login', ...usageFields })), [{ hasInputOnItsWay: false, isCompletedAgentTurn: false }]);
  });

  it('a turn that produced no model output carries none (no usage, or no output tokens)', async () => {
    assert.deepEqual(await endTurnWith(answerResultFrame({})), [{ hasInputOnItsWay: false, isCompletedAgentTurn: true }]);
    assert.deepEqual(await endTurnWith(answerResultFrame({ usage: { input_tokens: 0, output_tokens: 0 } })), [{ hasInputOnItsWay: false, isCompletedAgentTurn: true }]);
  });

  it('a turn the CLI flagged with an API error code carries none, whatever its result says; the flag is that turn\'s only', async () => {
    const { adapter, session, turnEnds } = createAdapter({ configDir: processConfigDir, launchedAtMs: processLaunchedAtMs });
    await adapter.sendInputAndWait(key, 'first');
    adapter['onStdout'](session, initFrame + echoFrame('first') + apiErrorFrame('authentication_failed') + answerResultFrame(usageFields));
    assert.deepEqual(turnEnds, [{ hasInputOnItsWay: false, isCompletedAgentTurn: false }]);
    await adapter.sendInputAndWait(key, 'second');
    adapter['onStdout'](session, initFrame + echoFrame('second') + answerResultFrame(usageFields));
    assert.deepEqual(turnEnds.at(-1), { hasInputOnItsWay: false, isCompletedAgentTurn: true, modelAnswer: { configDir: processConfigDir, processLaunchedAtMs } }, 'the next turn is judged by itself');
  });

  it('a bot-issued compaction keeps the API-error veto and consumes it before a following clean turn', async () => {
    const { adapter, session, turnEnds } = createAdapter({ configDir: processConfigDir, launchedAtMs: processLaunchedAtMs });
    const compacted = adapter.compactContext(key);
    assert.equal(session.compactionInProgress, true, 'the real compaction path suppresses ordinary output');
    adapter['onStdout'](session, apiErrorFrame('authentication_failed') + answerResultFrame(usageFields));
    await compacted;
    assert.deepEqual(turnEnds, [{ hasInputOnItsWay: false, isCompletedAgentTurn: false }], 'a nominally successful result cannot erase the compaction turn\'s API error');
    assert.equal(session.turnApiErrorCode, null, 'the compaction early return consumes the error code too');

    await adapter.sendInputAndWait(key, 'after compaction');
    adapter['onStdout'](session, initFrame + echoFrame('after compaction') + answerResultFrame(usageFields));
    assert.deepEqual(turnEnds.at(-1), { hasInputOnItsWay: false, isCompletedAgentTurn: true, modelAnswer: { configDir: processConfigDir, processLaunchedAtMs } }, 'a clean following turn is not held by the previous error');
  });

  it('a new init ends the previous turn\'s API-error veto even when that turn emitted no result', () => {
    const { adapter, session, turnEnds } = createAdapter({ configDir: processConfigDir, launchedAtMs: processLaunchedAtMs });
    adapter['onStdout'](session, initFrame + apiErrorFrame('authentication_failed'));
    assert.equal(session.turnApiErrorCode, 'authentication_failed', 'the unfinished turn has an API error');
    assert.deepEqual(turnEnds, [], 'no terminal result consumed the error');

    // An interrupt or missed result can leave no terminal frame; the next init is still a definitive new turn.
    adapter['onStdout'](session, initFrame + answerResultFrame(usageFields));
    assert.deepEqual(turnEnds, [{ hasInputOnItsWay: false, isCompletedAgentTurn: true, modelAnswer: { configDir: processConfigDir, processLaunchedAtMs } }], 'the clean following turn proves recovery without another person turn');
  });
});
