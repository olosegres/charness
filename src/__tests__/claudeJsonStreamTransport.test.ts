/**
 * @description External-process transport of the json-stream adapter (plan
 * 2026-07-05-jsonstream-restart-isolation, S2): exit detection via the
 * wrapper's pid/exitcode files, the final stdout drain, and the busy-state
 * reconstruction from replayed events.
 *
 * Load-bearing intent (per `.claude/rules/tests.md`):
 * - a poll tick that finds the exitcode file must FIRST drain the bytes claude
 *   flushed at exit (the final `result` still reaches the topic) and only then
 *   emit `closed` with the REAL wrapper-reported code — losing the last flush
 *   is exactly the "final answer discarded" bug class;
 * - an explicit stop converges through the same finalize but emits `stopped`;
 * - `textDelta`/`result` alone reconstruct `isBusy` (an ADOPTED session has no
 *   `sendInput` to set it), and the persisted tail offset lands on the line
 *   boundary so a restart replays nothing twice.
 *
 * The adapter's private members are reached via bracket access, same pattern as
 * claudeJsonStreamWatermarkAdvance.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { questionInterruptedText } from '../utils/openQuestionPlan';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ClaudeJsonStreamAdapter, claudeJsonStreamUsageLogPrefix, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { claudeJsonStreamAdapterName, claudePerTurnAdapterName } from '../adapters/adapterNames';
import { busyIdleWatchdogMs } from '../utils/jsonStreamBusyWatchdog';
import { getJsonStreamSessionPaths, resolveAdoptedTail } from '../utils/jsonStreamHost';
import { type JsonStreamTailOffset } from '../types';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { formatUtcResetClock } from './e2e/limitFlowKit';
import { getClaudeTranscriptPath } from '../adapters/claudeCliAdapter';

// A key no live thread uses — cleanup paths derived from it are guaranteed no-ops.
const key: SessionKey = makeTelegramKey(-100999777, 55);

function createSessionInDir(adapter: ClaudeJsonStreamAdapter, dir: string): StreamSession {
  const session = createStreamSessionFixture({
    key,
    workDir: '/tmp/jsonstream-transport-work',
    sessionId: 'sess-transport',
    paths: getJsonStreamSessionPaths(dir),
  });
  adapter['sessions'].set(keyToString(key), session);
  return session;
}

function buildBackgroundTasksLine(taskIds: string[]): string {
  return JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: taskIds.map((taskId) => ({ task_id: taskId, task_type: 'local_bash', status: 'running' })) }) + '\n';
}

/** Capture `console.log` lines while `run` executes. */
function captureLog(run: () => void): string[] {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    run();
  } finally {
    console.log = originalLog;
  }
  return lines;
}

const resultLine =
  JSON.stringify({ type: 'result', is_error: false, result: 'final answer' }) + '\n';
const textDeltaLine =
  JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } }) + '\n';
// A terminal error result carrying NO `api_error_status`/`result` text — the
// shape the CLI emits for an interrupt-aborted turn. `claudeStreamJson` falls
// back to the literal `'API error'`, which `classifyAgentApiError` does NOT
// recognise (so it can only surface as the generic "Claude error:" line).
const abortErrorResultLine =
  JSON.stringify({ type: 'result', is_error: true }) + '\n';

describe('json-stream external transport — exit detection', () => {
  let dir: string;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('drains the final flush, then emits closed with the wrapper-reported code', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-exit-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    // Claude flushed a final result and exited; the wrapper recorded code 3.
    fs.writeFileSync(session.paths.stdoutFile, resultLine);
    fs.writeFileSync(session.paths.exitCodeFile, '3\n');

    const outputs: string[] = [];
    const closedKeys: SessionKey[] = [];
    const tailWrites: JsonStreamTailOffset[] = [];
    adapter.on('output', (_k: SessionKey, text: string) => outputs.push(text));
    adapter.on('closed', (k: SessionKey) => closedKeys.push(k));
    adapter.setJsonStreamTailWriter((_k, tail) => tailWrites.push(tail));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try {
      adapter['pollTailTick'](session);
    } finally {
      console.warn = originalWarn;
    }

    assert.deepEqual(outputs, ['final answer'], 'the exit-flushed result still reaches the topic');
    assert.deepEqual(closedKeys, [key], 'unexpected external exit emits closed');
    assert.ok(warnings.some((w) => w.includes('code=3')), `real exit code surfaces in the log: ${warnings}`);
    assert.equal(adapter['sessions'].size, 0, 'the session is deregistered');
    assert.equal(fs.existsSync(dir), false, 'the host dir is removed');
    // The tail offset persisted at the line boundary (== the whole result line); the ended process's record then
    // carries no pending work (the same record again here: there was none).
    const finalRecord = { sessionId: 'sess-transport', offsetBytes: Buffer.byteLength(resultLine), backgroundTaskIds: [], isTurnInFlight: false, outstandingToolUseIds: [] };
    assert.deepEqual(tailWrites, [finalRecord, finalRecord]);
  });

  it('an exit before the initialize handshake is a start that failed: the wait ends, no closed, the CLI\'s words kept', () => {
    // A CLI that dies at start used to be reported "ready" and then "session ended", after a 15 s handshake wait.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-startexit-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    let isHandshakeWaitEnded = false;
    session.pendingInitResolve = () => { isHandshakeWaitEnded = true; };
    fs.writeFileSync(session.paths.stderrFile, 'fake claude: refused to start\n');
    fs.writeFileSync(session.paths.exitCodeFile, '1\n');
    const closedKeys: SessionKey[] = [];
    adapter.on('closed', (k: SessionKey) => closedKeys.push(k));
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      adapter['pollTailTick'](session);
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(isHandshakeWaitEnded, true, 'nothing will answer the handshake: the wait ends at once');
    assert.deepEqual(closedKeys, [], 'not a session that ended: the start reports it');
    assert.match(session.startExitDetail ?? '', /refused to start/);
    assert.equal(session.isActive, false);
  });

  it('an explicit stop converges through the same finalize but emits stopped', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-stop-'));
    const adapter = new ClaudeJsonStreamAdapter();
    createSessionInDir(adapter, dir);

    const events: string[] = [];
    adapter.on('stopped', () => events.push('stopped'));
    adapter.on('closed', () => events.push('closed'));
    await adapter['stopSessionInternal'](key);

    assert.deepEqual(events, ['stopped'], 'explicit stop must not read as an unexpected close');
    assert.equal(adapter['sessions'].size, 0);
    assert.equal(fs.existsSync(dir), false, 'the host dir is removed on stop');
  });

  it('a suspend converges through the same finalize but emits suspended — the session is kept resumable by the bot (L3)', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-suspend-'));
    const adapter = new ClaudeJsonStreamAdapter();
    createSessionInDir(adapter, dir);

    const events: string[] = [];
    adapter.on('stopped', () => events.push('stopped'));
    adapter.on('suspended', () => events.push('suspended'));
    adapter.on('closed', () => events.push('closed'));
    await adapter.suspendSession(key);

    assert.deepEqual(events, ['suspended'], 'an idle stop must never read as an explicit stop or an unexpected close');
    assert.equal(adapter['sessions'].size, 0, 'the process bookkeeping is gone');
    assert.equal(adapter.checkIsActive(key), false);
    assert.equal(fs.existsSync(dir), false, 'the host dir is removed like on a stop (L-D13)');
  });

  it('holds the tail offset back while answer text sits in the batch, releases it on flush', () => {
    // Live seam-loss repro (2026-07-05): lines consumed into the
    // 350ms answer batch died with the killed bot while the persisted offset
    // had already moved past them — the adopting bot skipped them on replay
    // ("216–221 missing"). The offset must persist only once the batched text
    // has actually been emitted.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-defer-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    fs.writeFileSync(session.paths.stdoutFile, textDeltaLine);
    const tailWrites: JsonStreamTailOffset[] = [];
    adapter.setJsonStreamTailWriter((_k, tail) => tailWrites.push(tail));

    assert.equal(adapter['drainStdoutTail'](session), true, 'the delta line is consumed');
    assert.deepEqual(tailWrites, [], 'un-emitted batched text must hold the offset back');

    adapter['flushAnswer'](session, false);
    assert.deepEqual(
      tailWrites,
      // The delta marked a turn in flight: the record says so, for an adopt in a later silent stretch.
      [{ sessionId: 'sess-transport', offsetBytes: Buffer.byteLength(textDeltaLine), backgroundTaskIds: [], isTurnInFlight: true, outstandingToolUseIds: [], isAnswerEmittedInTurn: true }],
      'the flush releases the boundary at the consumed line',
    );
  });

  it('tracks the background-task list from the stream and persists it with the tail offset (L1)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-tasks-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const tailWrites: JsonStreamTailOffset[] = [];
    adapter.setJsonStreamTailWriter((_k, tail) => tailWrites.push(tail));

    assert.equal(adapter.checkIsWorking(key), false, 'an idle session with no tasks is not working');
    const twoTasks = resultLine + buildBackgroundTasksLine(['b1', 'a2']);
    fs.writeFileSync(session.paths.stdoutFile, twoTasks);
    adapter['drainStdoutTail'](session);
    assert.deepEqual([...session.backgroundTasks.keys()], ['b1', 'a2']);
    assert.equal(adapter.checkIsWorking(key), true, 'a background task keeps the idle session working (L-D2)');
    assert.deepEqual(adapter.getBackgroundWorkSignals(key), [{ kind: 'backgroundTasks', count: 2 }], 'reported apart from the turn, so a pending question cannot excuse it');
    assert.equal(adapter.checkIsBusy(key), false, 'no turn runs');
    assert.deepEqual(tailWrites.at(-1), {
      sessionId: 'sess-transport', offsetBytes: Buffer.byteLength(twoTasks), backgroundTaskIds: ['b1', 'a2'], isTurnInFlight: false, outstandingToolUseIds: [],
      backgroundTasks: [{ taskId: 'b1', description: '' }, { taskId: 'a2', description: '' }], lastTurnEndedAtMs: session.lastTurnEndedAt,
    }, 'the list rides along with the offset so an adopt restores it');

    // The list is re-sent WHOLE: a frame naming one task replaces, not merges.
    const oneTask = twoTasks + buildBackgroundTasksLine(['a2']);
    fs.writeFileSync(session.paths.stdoutFile, oneTask);
    adapter['drainStdoutTail'](session);
    assert.deepEqual([...session.backgroundTasks.keys()], ['a2']);

    const noTasks = oneTask + buildBackgroundTasksLine([]);
    fs.writeFileSync(session.paths.stdoutFile, noTasks);
    adapter['drainStdoutTail'](session);
    assert.deepEqual([...session.backgroundTasks.keys()], []);
    assert.equal(adapter.checkIsWorking(key), false, 'an empty list means nothing runs');
    assert.deepEqual(tailWrites.at(-1)?.backgroundTaskIds, []);
  });

  it('checkIsWorking: a busy turn, unconsumed input, or a compaction in flight each count as working; an unknown key does not', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-working-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    assert.equal(adapter.checkIsWorking(makeTelegramKey(-100999777, 56)), false, 'no session → not working');

    session.isBusy = true;
    assert.equal(adapter.checkIsWorking(key), true, 'a running turn');
    session.isBusy = false;

    session.unconsumedInputs = [{ text: 'a prompt', since: Date.now(), hasUnmatchedEcho: false }];
    assert.equal(adapter.checkIsWorking(key), true, 'a prompt not yet taken in');
    session.unconsumedInputs = [];

    session.compactionInProgress = true;
    session.pendingCompaction = { resolve: () => {}, timer: null, sawSuccess: false, startedAt: Date.now() };
    assert.equal(adapter.checkIsWorking(key), true, 'a compaction in flight');
    session.compactionInProgress = false;
    session.pendingCompaction = null;

    assert.equal(adapter.checkIsWorking(key), false);
    session.isActive = false;
    session.isBusy = true;
    assert.equal(adapter.checkIsWorking(key), false, 'an inactive session is never working');
  });

  it('logs every result\'s token accounting (L-D11) and captures the CLI version from init (L-D10)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-usage-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    assert.equal(adapter.getClaudeCodeVersion(key), null, 'unknown until the first init');

    const initLine = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-transport', model: 'fake-model', claude_code_version: '2.1.287' }) + '\n';
    const usageResultLine = JSON.stringify({
      type: 'result', is_error: false, result: 'done',
      usage: { input_tokens: 3, cache_creation_input_tokens: 1422, cache_read_input_tokens: 24128, output_tokens: 57 },
    }) + '\n';
    const lines = captureLog(() => adapter['onStdout'](session, initLine + usageResultLine));

    assert.equal(adapter.getClaudeCodeVersion(key), '2.1.287');
    const usageLines = lines.filter((line) => line.startsWith(claudeJsonStreamUsageLogPrefix));
    assert.equal(usageLines.length, 1, `exactly one usage line per result: ${lines}`);
    assert.ok(usageLines[0].includes('input=3 cacheRead=24128 cacheWrite=1422 output=57'), usageLines[0]);

    // A result without usage logs nothing — no fabricated zeros.
    const silent = captureLog(() => adapter['onStdout'](session, resultLine));
    assert.deepEqual(silent.filter((line) => line.startsWith(claudeJsonStreamUsageLogPrefix)), []);
  });

  it('persists the turn in flight with the tail record: set when a turn is written, cleared by its result (L4 rework)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-turnflag-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const tailWrites: JsonStreamTailOffset[] = [];
    adapter.setJsonStreamTailWriter((_k, tail) => tailWrites.push(tail));
    const originalError = console.error;
    console.error = () => {}; // the fixture's fifo fd is invalid: the write itself is not under test
    try {
      adapter.sendInput(key, 'do the long thing');
    } finally {
      console.error = originalError;
    }
    assert.deepEqual(tailWrites.at(-1), { sessionId: 'sess-transport', offsetBytes: 0, backgroundTaskIds: [], isTurnInFlight: true, outstandingToolUseIds: [], isAnswerEmittedInTurn: false },
      'written at once, at the current offset: a restart in a silent tool call finds no frame to rebuild it from');

    fs.writeFileSync(session.paths.stdoutFile, resultLine);
    adapter['drainStdoutTail'](session);
    assert.deepEqual(tailWrites.at(-1), { sessionId: 'sess-transport', offsetBytes: Buffer.byteLength(resultLine), backgroundTaskIds: [], isTurnInFlight: false, outstandingToolUseIds: [] });
  });

  it('whenAdoptReplayed: settles once the tail consumed the adopt-time EOF, at once when nothing was behind, and when the session ends', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-catchup-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    await adapter.whenAdoptReplayed(key); // not adopted: immediate
    await adapter.whenAdoptReplayed(makeTelegramKey(-100999777, 56)); // unknown key: immediate

    // Adopted with two lines behind the tail: the second drain reaches the adopt-time EOF.
    const behind = textDeltaLine + resultLine;
    fs.writeFileSync(session.paths.stdoutFile, behind);
    session.adoptCatchUpOffset = Buffer.byteLength(behind);
    let isSettled = false;
    const replayed = adapter.whenAdoptReplayed(key).then(() => { isSettled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(isSettled, false, 'nothing consumed yet');
    adapter['pollTailTick'](session);
    await replayed;
    assert.equal(session.adoptCatchUpOffset, null, 'caught up: the state rebuilt by the replay is trustworthy now');
    assert.equal(session.isBusy, false, 'the replayed result cleared the turn');

    // A waiter never hangs on a session that ends first.
    const ending = createSessionInDir(adapter, fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-catchup-end-')));
    ending.adoptCatchUpOffset = 10_000;
    const waiter = adapter.whenAdoptReplayed(key);
    await adapter['stopSessionInternal'](key);
    await waiter;
    fs.rmSync(ending.paths.dir, { recursive: true, force: true });
  });

  it('every result ends with turnEnded (the per-turn stop hangs on it), after the session state settled', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-turnended-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const seen: Array<{ isBusy: boolean }> = [];
    adapter.on('turnEnded', (k: SessionKey) => { assert.deepEqual(k, key); seen.push({ isBusy: session.isBusy }); });
    adapter['onStdout'](session, textDeltaLine + resultLine);
    assert.deepEqual(seen, [{ isBusy: false }], 'one event per result, emitted once the turn is no longer busy');
    adapter['onStdout'](session, abortErrorResultLine);
    assert.equal(seen.length, 2, 'an error result is a turn end too');
  });

  it('the auto-stop gate (L-D10): unknown version → not supported; the reported version decides; the version rides the tail record', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-gate-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const tailWrites: JsonStreamTailOffset[] = [];
    adapter.setJsonStreamTailWriter((_k, tail) => tailWrites.push(tail));
    assert.equal(adapter.checkIsAutoStopSupported(key), false, 'unknown until the process reports it');
    const oldInit = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-transport', claude_code_version: '2.1.201' }) + '\n';
    fs.writeFileSync(session.paths.stdoutFile, oldInit);
    adapter['drainStdoutTail'](session);
    assert.equal(adapter.checkIsAutoStopSupported(key), false, 'too old: never auto-stopped');
    assert.equal(tailWrites.at(-1)?.claudeCodeVersion, '2.1.201', 'persisted with the offset, restored on adopt');
    const newInit = oldInit + JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-transport', claude_code_version: '2.1.287' }) + '\n';
    fs.writeFileSync(session.paths.stdoutFile, newInit);
    adapter['drainStdoutTail'](session);
    assert.equal(adapter.checkIsAutoStopSupported(key), true);
  });

  it('the two lifecycles are two adapter instances with their own names, sharing the stop-in-flight map', () => {
    const idle = new ClaudeJsonStreamAdapter();
    const perTurn = new ClaudeJsonStreamAdapter({ lifecycle: 'perTurn' });
    assert.equal(idle.name, claudeJsonStreamAdapterName);
    assert.equal(idle.lifecycle, 'idle');
    assert.equal(perTurn.name, claudePerTurnAdapterName);
    assert.equal(perTurn.lifecycle, 'perTurn');
    assert.notEqual(perTurn.label, idle.label);
    assert.equal(idle['stopsInFlight'], perTurn['stopsInFlight'], 'a stop on one instance is joined by a start on the other (same tmux name)');
  });

  it('reconstructs isBusy from replayed events (adopt has no sendInput)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-busy-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);

    adapter['onStdout'](session, textDeltaLine);
    assert.equal(session.isBusy, true, 'a replayed mid-turn delta marks the session busy');
    adapter['onStdout'](session, resultLine);
    assert.equal(session.isBusy, false, 'the replayed result clears it');
  });
});

// tool_use assistant line (a normal, non-sub-agent tool) + its tool_result.
const toolUseLine =
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] } }) + '\n';
const toolResultLine =
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] } }) + '\n';

/** A turn refused for a usage limit, the way the CLI ends it: an error `result` whose text names the window. */
const usageLimitResultLine =
  JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 10:20am (UTC)" }) + '\n';

describe('json-stream error-ended turn — the text it streamed goes out before the error, and the offset moves past the turn', () => {
  let dir: string;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  /** What an adapter emitted while `run` executed, in order, plus the tail records it saved. */
  function recordEmissions(adapter: ClaudeJsonStreamAdapter, run: () => void): { events: string[]; finalFlags: boolean[]; tailWrites: JsonStreamTailOffset[] } {
    const events: string[] = [];
    const finalFlags: boolean[] = [];
    const tailWrites: JsonStreamTailOffset[] = [];
    adapter.on('output', (_k: SessionKey, text: string, meta?: { isFinal?: boolean }) => { events.push(`output:${text}`); finalFlags.push(meta?.isFinal === true); });
    adapter.on('apiError', (_k: SessionKey, error: { kind: string }) => { events.push(`apiError:${error.kind}`); });
    adapter.setJsonStreamTailWriter((_k, tail) => tailWrites.push(tail));
    run();
    return { events, finalFlags, tailWrites };
  }

  it('a classified error (a usage limit): the text, then the error — and the tail offset is saved at the end of the log', () => {
    // Before: the turn's last text sat in the 350 ms batch while the error went out at once — the topic read the notice
    // before the text, and the saved offset stayed behind the turn, so a restart in that window replayed the turn together
    // with its (already handled) error.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-errorturn-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const log = textDeltaLine + usageLimitResultLine;
    fs.writeFileSync(session.paths.stdoutFile, log);

    try {
      const { events, finalFlags, tailWrites } = recordEmissions(adapter, () => { assert.equal(adapter['drainStdoutTail'](session), true); });

      assert.deepEqual(events, ['output:hi', 'apiError:usageLimit'], 'stream order: the text first');
      assert.deepEqual(finalFlags, [true], 'the turn is over: its last text goes out at once, not after the debounce (which the notice would overtake)');
      assert.equal(tailWrites.at(-1)?.offsetBytes, Buffer.byteLength(log), 'the saved offset is the end of the log: nothing of the handled turn is replayed');
      assert.equal(session.outputTimer, null, 'no batch timer is left to flush the text later');
    } finally {
      adapter['clearTimers'](session);
    }
  });

  it('an unclassified error: the text, then the "Claude error" line', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-errorturn-raw-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const log = textDeltaLine + abortErrorResultLine;
    fs.writeFileSync(session.paths.stdoutFile, log);

    try {
      const { events, tailWrites } = recordEmissions(adapter, () => { adapter['drainStdoutTail'](session); });

      assert.deepEqual(events, ['output:hi', 'output:Claude error: API error']);
      assert.equal(tailWrites.at(-1)?.offsetBytes, Buffer.byteLength(log));
    } finally {
      adapter['clearTimers'](session);
    }
  });

  it('an interrupt-aborted turn: the text it streamed still goes out, the swallowed error does not, and the offset moves past the turn', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-errorturn-abort-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const log = textDeltaLine + abortErrorResultLine;
    fs.writeFileSync(session.paths.stdoutFile, log);
    adapter.sendSignal(session.key, 'SIGINT');

    try {
      const { events, tailWrites } = recordEmissions(adapter, () => { adapter['drainStdoutTail'](session); });

      assert.deepEqual(events, ['output:hi']);
      assert.equal(tailWrites.at(-1)?.offsetBytes, Buffer.byteLength(log));
    } finally {
      adapter['clearTimers'](session);
    }
  });

  it('an error read while the adopt\'s replay is pending is flagged replayed; one read after the replay is not', () => {
    // The bot leaves a replayed copy of a limit error to the boot recovery, which already armed that episode: only an error
    // the adopt reads from the downtime tail may carry the flag.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-errorturn-replayed-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const errors: Array<{ kind: string; isReplayed?: boolean }> = [];
    adapter.on('apiError', (_k: SessionKey, error: { kind: string; isReplayed?: boolean }) => errors.push(error));
    fs.writeFileSync(session.paths.stdoutFile, usageLimitResultLine);
    session.adoptCatchUpOffset = Buffer.byteLength(usageLimitResultLine);

    adapter['drainStdoutTail'](session);
    adapter['settleAdoptCatchUp'](session, false);
    assert.equal(session.adoptCatchUpOffset, null, 'the replay is over');
    session.apiErrorFired = false; // the next turn
    fs.appendFileSync(session.paths.stdoutFile, usageLimitResultLine);
    adapter['drainStdoutTail'](session);

    assert.deepEqual(errors.map((error) => error.isReplayed === true), [true, false]);
  });

  it('an adopted session\'s tail is read only from the boot\'s release: nothing arms a read before it — a stdin write neither — and the release reads the replay', async () => {
    // Read during the reattach, a replayed limit error reached the bot before the boot recovery had taken that episode over:
    // it was handled as a live one (a notice for a window already over), and the restore armed its retry a second time.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-heldtail-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    // Alive: the read finds a running process, not an exit.
    session.pid = process.pid;
    session.isTailHeld = true;
    const errors: Array<{ isReplayed?: boolean }> = [];
    adapter.on('apiError', (_k: SessionKey, error: { isReplayed?: boolean }) => errors.push(error));
    fs.writeFileSync(session.paths.stdoutFile, usageLimitResultLine);
    session.adoptCatchUpOffset = Buffer.byteLength(usageLimitResultLine);

    try {
      adapter['snapPollToBase'](session);
      assert.equal(session.pollTimer, null, 'a write before the release arms no read');

      adapter.releaseAdoptedTails(1);
      assert.equal(session.isTailHeld, false);
      assert.notEqual(session.pollTimer, null, 'the release arms the first read');
      assert.equal(errors.length, 0, 'nothing is read in the release itself: the boot finishes its step first');
      await adapter.whenAdoptReplayed(key);
      assert.deepEqual(errors.map((error) => error.isReplayed === true), [true], 'the replay, read after the release');

      const timerAfterReplay = session.pollTimer;
      adapter.releaseAdoptedTails(1);
      assert.equal(session.pollTimer, timerAfterReplay, 'a released session is not released again');
    } finally {
      adapter['clearTimers'](session);
    }
  });

  it('a replayed clock-only reset is read against the moment the error was written (the transcript\'s time), a live one against now', () => {
    // "resets 10:20am" is the NEXT occurrence of that clock. Written an hour ago with the clock half an hour behind us, the
    // window is over; read against the replay's clock the same words name tomorrow — the account stayed limited for a day.
    const originalHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-errortime-home-'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-errortime-'));
    process.env.HOME = home;
    try {
      const adapter = new ClaudeJsonStreamAdapter();
      const session = createSessionInDir(adapter, dir);
      const msPerMinute = 60 * 1000;
      const resetMs = Math.floor((Date.now() - 30 * msPerMinute) / msPerMinute) * msPerMinute;
      const errorText = `You've hit your session limit · resets ${formatUtcResetClock(resetMs)}`;
      const resultLine = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: errorText }) + '\n';
      const transcriptPath = getClaudeTranscriptPath(session.workDir, session.sessionId);
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
      fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'assistant', isApiErrorMessage: true, timestamp: new Date(Date.now() - 60 * msPerMinute).toISOString(), message: { content: [{ type: 'text', text: errorText }] } })}\n`);
      const errors: Array<{ resetAt?: number; isReplayed?: boolean }> = [];
      adapter.on('apiError', (_k: SessionKey, error: { resetAt?: number; isReplayed?: boolean }) => errors.push(error));

      fs.writeFileSync(session.paths.stdoutFile, resultLine);
      session.adoptCatchUpOffset = Buffer.byteLength(resultLine);
      adapter['drainStdoutTail'](session);
      adapter['settleAdoptCatchUp'](session, false);
      session.apiErrorFired = false;
      fs.appendFileSync(session.paths.stdoutFile, resultLine);
      adapter['drainStdoutTail'](session);

      assert.deepEqual(errors.map((error) => error.isReplayed === true), [true, false]);
      assert.equal(errors[0].resetAt, resetMs, 'replayed: the next occurrence of the clock after the error was written — half an hour ago');
      assert.ok((errors[1].resetAt ?? 0) > Date.now(), 'live: the next occurrence after now — tomorrow');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('a turn without text: the error alone, offset saved as before', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-errorturn-bare-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    fs.writeFileSync(session.paths.stdoutFile, usageLimitResultLine);

    const { events, tailWrites } = recordEmissions(adapter, () => { adapter['drainStdoutTail'](session); });

    assert.deepEqual(events, ['apiError:usageLimit']);
    assert.equal(tailWrites.at(-1)?.offsetBytes, Buffer.byteLength(usageLimitResultLine));
  });
});

describe('json-stream idle watchdog — the stuck-busy / hung-typing backstop', () => {
  let dir: string;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('clears a busy session gone silent with nothing in flight (a missed terminal result)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wd-clear-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    // A delta arrived (busy=true) but the terminal `result` never did.
    adapter['onStdout'](session, textDeltaLine);
    adapter['flushAnswer'](session, false); // drain the batch (no un-emitted text)
    assert.equal(session.isBusy, true);
    // stdout has been silent past the threshold.
    session.lastStdoutActivityAt = Date.now() - busyIdleWatchdogMs - 1000;

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(' ')); };
    try {
      adapter['maybeClearBusyOnIdle'](session);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(session.isBusy, false, 'the stuck busy flag is cleared → typing indicator can stop');
    assert.ok(warnings.some((w) => w.includes('watchdog')), `the clear is logged: ${warnings}`);
  });

  it('does NOT clear while a tool is still outstanding (a long silent Bash is legitimately busy)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wd-tool-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    // A tool_use started but its tool_result has not come back yet.
    adapter['onStdout'](session, toolUseLine);
    assert.equal(session.isBusy, true);
    assert.equal(session.outstandingToolUseIds.size, 1, 'the tool is tracked as in flight');
    session.lastStdoutActivityAt = Date.now() - busyIdleWatchdogMs - 1000;

    adapter['maybeClearBusyOnIdle'](session);
    assert.equal(session.isBusy, true, 'an outstanding tool vetoes the idle clear');

    // Once the tool returns, the outstanding set drains and the watchdog may fire.
    adapter['onStdout'](session, toolResultLine);
    assert.equal(session.outstandingToolUseIds.size, 0, 'the returned tool leaves the in-flight set');
    session.lastStdoutActivityAt = Date.now() - busyIdleWatchdogMs - 1000;
    adapter['maybeClearBusyOnIdle'](session);
    assert.equal(session.isBusy, false, 'with no tool outstanding the stuck busy clears');
  });

  it('the tail record carries the outstanding tools, so an adopt restores the watchdog veto (L4 rework)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wd-record-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const tailWrites: JsonStreamTailOffset[] = [];
    adapter.setJsonStreamTailWriter((_k, tail) => tailWrites.push(tail));
    fs.writeFileSync(session.paths.stdoutFile, toolUseLine);
    adapter['drainStdoutTail'](session);
    assert.deepEqual(tailWrites.at(-1), { sessionId: 'sess-transport', offsetBytes: Buffer.byteLength(toolUseLine), backgroundTaskIds: [], isTurnInFlight: true, outstandingToolUseIds: ['toolu_1'], isAnswerEmittedInTurn: false },
      'the long silent Bash is in the record: nothing after this offset will replay it');

    // An adopt seeded from that record (busy, one tool in flight, no frame since): silent past the
    // threshold, the watchdog must not declare the turn over — the stale-tool stop would kill it mid-call.
    const adopted = createSessionInDir(adapter, fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wd-adopted-')));
    const restored = resolveAdoptedTail(tailWrites.at(-1) ?? null, adopted.sessionId, Buffer.byteLength(toolUseLine));
    adopted.isBusy = restored.isTurnInFlight;
    adopted.outstandingToolUseIds = new Set(restored.outstandingToolUseIds);
    adopted.lastStdoutActivityAt = Date.now() - busyIdleWatchdogMs - 1000;
    adapter['maybeClearBusyOnIdle'](adopted);
    assert.equal(adopted.isBusy, true, 'the restored outstanding tool vetoes the clear');
    fs.rmSync(adopted.paths.dir, { recursive: true, force: true });

    // The tool returns: the record drops it, and a later watchdog clear is persisted too (an adopt
    // must not restore a turn the watchdog already declared over).
    fs.appendFileSync(session.paths.stdoutFile, toolResultLine);
    adapter['drainStdoutTail'](session);
    assert.deepEqual(tailWrites.at(-1)?.outstandingToolUseIds, []);
    assert.equal(tailWrites.at(-1)?.isTurnInFlight, true);
    session.lastStdoutActivityAt = Date.now() - busyIdleWatchdogMs - 1000;
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      adapter['maybeClearBusyOnIdle'](session);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(tailWrites.at(-1)?.isTurnInFlight, false, 'the watchdog clear reaches the record');
  });

  it('an explicit interrupt clears isBusy immediately (an aborted turn may emit no result)', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wd-int-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    adapter['onStdout'](session, toolUseLine); // busy, one tool outstanding
    assert.equal(session.isBusy, true);

    adapter.sendEscape(session.key); // → sendInterrupt
    assert.equal(session.isBusy, false, 'interrupt drops busy without waiting on a result');
    assert.equal(session.outstandingToolUseIds.size, 0, 'interrupt clears the in-flight tool set');
  });
});

describe('json-stream /esc on a pending AskUserQuestion', () => {
  let dir: string;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('the bot rejects the question, then interrupts: the process gets the deny BEFORE the interrupt, and the question is gone', async () => {
    // `/esc` runs `adapter.rejectQuestion(key)` then `adapter.sendEscape(key)` (see the order pinned in
    // `openCodeQuestionReject.test.ts`): on this backend that is a deny control_response, then the interrupt — the tool call
    // is answered (interrupted, nobody declined) instead of left open under a turn that is being aborted.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-esc-question-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    session.waitingQuestions = [{
      requestId: 'req_question',
      toolUseId: 'toolu_question',
      rawInput: { questions: [{ question: 'Which lexer?', options: [{ label: 'hand-written' }] }] },
      questions: [{ question: 'Which lexer?', options: [{ label: 'hand-written' }] }],
    }];
    const frames: Array<Record<string, unknown>> = [];
    adapter['writeStdin'] = async (_session: StreamSession, frame: Record<string, unknown>) => {
      frames.push(frame);
    };

    adapter.rejectQuestion(session.key);
    adapter.sendEscape(session.key);

    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(session.waitingQuestions, [], 'the question is closed');
    assert.deepEqual(frames.map((frame) => frame.type), ['control_response', 'control_request']);
    assert.deepEqual(frames[0], {
      type: 'control_response',
      response: { subtype: 'success', request_id: 'req_question', response: { behavior: 'deny', message: questionInterruptedText, toolUseID: 'toolu_question' } },
    });
    assert.deepEqual((frames[1].request as Record<string, unknown>).subtype, 'interrupt');
    assert.ok(!/declined/i.test(questionInterruptedText) && /stays open until it is answered or withdrawn/.test(questionInterruptedText), 'the agent never reads that the person declined');
  });

  it('with no question pending, /esc sends the interrupt alone', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-esc-plain-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const frames: Array<Record<string, unknown>> = [];
    adapter['writeStdin'] = async (_session: StreamSession, frame: Record<string, unknown>) => {
      frames.push(frame);
    };

    adapter.rejectQuestion(session.key);
    adapter.sendEscape(session.key);

    assert.deepEqual(frames.map((frame) => frame.type), ['control_request']);
  });
});

describe('json-stream interrupt-aborted turn — no bogus "Claude error" surfaces', () => {
  let dir: string;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('swallows the abort error result that an interrupt WE issued produced', () => {
    // Live repro: cancelling a pending question sends a SIGINT,
    // whose aborted-turn `result{is_error}` used to relay "Claude error: API
    // error" as a third bogus message on top of the two cancel notices.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-abort-swallow-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const outputs: string[] = [];
    adapter.on('output', (_k: SessionKey, text: string) => outputs.push(text));

    adapter.sendSignal(session.key, 'SIGINT'); // arms swallowNextAbortError
    assert.equal(session.swallowNextAbortError, true, 'the interrupt arms the one-shot');
    adapter['onStdout'](session, abortErrorResultLine);

    assert.deepEqual(outputs, [], 'the abort result must not reach the topic as an error');
    assert.equal(session.swallowNextAbortError, false, 'the one-shot is consumed');
  });

  it('a genuine error result WITHOUT a preceding interrupt still surfaces', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-abort-real-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const outputs: string[] = [];
    adapter.on('output', (_k: SessionKey, text: string) => outputs.push(text));

    adapter['onStdout'](session, abortErrorResultLine);

    assert.deepEqual(outputs, ['Claude error: API error'], 'a real error must still reach the topic');
  });

  it('the swallow is one-shot: a SECOND error result after the swallowed one surfaces', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-abort-oneshot-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const outputs: string[] = [];
    adapter.on('output', (_k: SessionKey, text: string) => outputs.push(text));

    adapter.sendSignal(session.key, 'SIGINT');
    adapter['onStdout'](session, abortErrorResultLine); // swallowed
    adapter['onStdout'](session, abortErrorResultLine); // a later, unrelated error surfaces

    assert.deepEqual(outputs, ['Claude error: API error'], 'only the post-interrupt result is swallowed');
  });

  /** What Claude Code 2.1.358 writes for a message and an interrupt that both waited while it started: the stop is acknowledged BEFORE the turn's `init`. */
  const wakingInitLine = '{"type":"system","subtype":"init","model":"claude-haiku-5-5"}\n';
  const abortedTurnResultLine = '{"type":"result","subtype":"error_during_execution","is_error":true,"stop_reason":null,"terminal_reason":"aborted_streaming",'
    + '"errors":["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"]}\n';
  const abortedToolResultLine = abortedTurnResultLine.replace('aborted_streaming', 'aborted_tools');
  const realErrorResultLine = '{"type":"result","subtype":"success","is_error":true,"result":"API Error: 400 probe refusal","api_error_status":400,"terminal_reason":"api_error"}\n';

  /** The outputs and API errors of a session that reads `lines` after an interrupt. */
  function readAfterInterrupt(lines: string[]): { shown: string[]; completedTurnMarks: boolean[] } {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-abort-waking-'));
    const adapter = new ClaudeJsonStreamAdapter();
    const session = createSessionInDir(adapter, dir);
    const shown: string[] = [];
    const completedTurnMarks: boolean[] = [];
    adapter.on('output', (_key: SessionKey, text: string) => shown.push(text));
    adapter.on('apiError', (_key: SessionKey, error: { text: string }) => shown.push(error.text));
    adapter.on('turnEnded', (_key: SessionKey, event: { isCompletedAgentTurn: boolean }) => completedTurnMarks.push(event.isCompletedAgentTurn));
    adapter.sendEscape(session.key);
    for (const line of lines) adapter['onStdout'](session, line);
    return { shown, completedTurnMarks };
  }

  it('a stop while Claude starts: the turn opens after the interrupt was read, and its abort is no error (TGC-117)', () => {
    const { shown, completedTurnMarks } = readAfterInterrupt([wakingInitLine, abortedTurnResultLine]);
    assert.deepEqual(shown, [], 'the person\'s own stop shows no error');
    assert.deepEqual(completedTurnMarks, [false], 'the turn did end, and not as a completed one');
  });

  it('a stop in the middle of a tool is no error either', () => {
    assert.deepEqual(readAfterInterrupt([wakingInitLine, abortedToolResultLine]).shown, []);
  });

  it('a real API error right after the stop is shown: in the next turn, and in the very turn the stop came too late for', () => {
    const nextTurn = readAfterInterrupt([wakingInitLine, abortedTurnResultLine, wakingInitLine, realErrorResultLine]).shown;
    fs.rmSync(dir, { recursive: true, force: true });
    const sameTurn = readAfterInterrupt([realErrorResultLine]).shown;
    for (const shown of [nextTurn, sameTurn]) {
      assert.equal(shown.length, 1);
      assert.match(shown[0]!, /API Error: 400 probe refusal/);
    }
  });
});
