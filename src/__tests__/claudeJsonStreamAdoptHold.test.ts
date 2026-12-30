/**
 * @description A json-stream session ADOPTED at a bot restart is read only once the boot has restored its state
 * (`releaseAdoptedTails`, the boot's `releaseAdoptedSessions` step). What its process wrote while the bot was down replays
 * through the live handlers, which read it against that state: read during the reattach, a usage-limit error that ended a
 * turn before the boot was handled as a live one ahead of the boot recovery (a «usage limit» notice for a window already
 * over, the retry armed twice). Proven here, on the adapter:
 *
 *   • the real adopt of a live process leaves its tail held — no read armed — and the replay comes only after the release;
 *   • nothing reads a held tail: `refreshWorkingState` (the automatic stop's last look) waits for the release like the poll;
 *   • `whenAdoptReplayed` — what the forward, the per-turn stop of an adopted process and the idle fire wait for — waits for
 *     the release also when nothing was behind the tail, and lets go when the session ends while held;
 *   • a partial turn cannot prove its account recovered: an API error before the saved offset is not replayed, so only a
 *     following fully observed turn can carry `modelAnswer` (compaction's error veto: `claudeJsonStreamTurnEndedEvent.test.ts`).
 *
 * `tmux` is a stub first on PATH that names the one session, so no server is touched; the process is a real `sleep`, its
 * stdin FIFO is held open for reading by the test (as the CLI holds it). The adapter's private parts are reached via bracket
 * access, as in the other json-stream adapter tests.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { getClaudeTranscriptPath } from '../adapters/claudeCliAdapter';
import { createCompaction } from '../connectors/telegram/commands/compaction';
import { createCommandHarness } from './commandModuleHarness';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { buildJsonStreamTmuxSessionName, buildWrapperScript, getJsonStreamSessionPaths, resolveJsonStreamSessionDir } from '../utils/jsonStreamHost';
import type { JsonStreamTailOffset, OpenCodePendingQuestion, TurnEndedEvent } from '../types';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';

const key: SessionKey = makeTelegramKey(-100999781, 81);
const sessionName = buildJsonStreamTmuxSessionName(key);
const claudeSessionId = 'sess-adopt-hold';
const textDeltaLine =
  JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'replayed text' } } }) + '\n';
/** The turn that ran into a usage limit while the bot was down, the way the CLI ends it. */
const usageLimitResultLine =
  JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 10:20am (UTC)" }) + '\n';
/** The end of the turn that was in flight at the restart: the whole final message, as the CLI repeats it in the `result`. */
const finalResultLine = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'The final message.' }) + '\n';
/** What the stream delivered of a turn's final message before it stopped short, and the `result` that carries the whole message. */
const partialDeltaLine = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'The ans' } } }) + '\n';
const underDeliveredResultLine = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'The answer is 42.' }) + '\n';
const initLine = JSON.stringify({ type: 'system', subtype: 'init', session_id: claudeSessionId }) + '\n';
const modelAnswerResultLine = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { output_tokens: 43 } }) + '\n';
const processLaunchedAtMs = 1_797_339_087_525;
/** A release whose first read never comes within a test: what the release itself does is looked at, not the poll. */
const distantFirstReadMs = 60_000;
/** The bound of a wait that must settle at once; a hang fails the test instead of the file's timeout. */
const settleBoundMs = 5_000;

/** Whether `promise` settles within {@link settleBoundMs}. */
async function checkSettlesSoon(promise: Promise<void>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), settleBoundMs); }),
  ]);
  clearTimeout(timer);
  return outcome;
}

/** Whether `promise` is still pending once everything already queued has run. */
async function checkIsStillPending(promise: Promise<void>): Promise<boolean> {
  let isSettled = false;
  void promise.then(() => { isSettled = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  return !isSettled;
}

/** The apiError events an adapter emits, in order. */
function recordApiErrors(adapter: ClaudeJsonStreamAdapter): Array<{ kind: string; isReplayed?: boolean }> {
  const errors: Array<{ kind: string; isReplayed?: boolean }> = [];
  adapter.on('apiError', (_key: SessionKey, error: { kind: string; isReplayed?: boolean }) => errors.push(error));
  return errors;
}

describe('a json-stream session adopted at a restart is read only from the boot\'s release', () => {
  let stubDir = '';
  let dataDir = '';
  let originalPath: string | undefined;
  let originalDataDir: string | undefined;
  const children: ChildProcess[] = [];
  const openFds: number[] = [];
  const sessions: StreamSession[] = [];
  const fixtureDirs: string[] = [];

  before(() => {
    stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-adopthold-tmux-'));
    // `list-sessions` names the adopted session; every other call (a kill at a stop) does nothing.
    fs.writeFileSync(path.join(stubDir, 'tmux'), `#!/bin/sh\ncase "$*" in *list-sessions*) echo '${sessionName}' ;; esac\n`, { mode: 0o755 });
    originalPath = process.env.PATH;
    process.env.PATH = `${stubDir}${path.delimiter}${originalPath ?? ''}`;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-adopthold-data-'));
    originalDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
  });

  after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    fs.rmSync(stubDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const session of sessions.splice(0)) {
      if (session.pollTimer) clearTimeout(session.pollTimer);
      session.pollTimer = null;
      session.isActive = false;
      if (session.fifoFd >= 0) fs.closeSync(session.fifoFd);
      session.fifoFd = -1;
    }
    for (const fd of openFds.splice(0)) fs.closeSync(fd);
    for (const child of children.splice(0)) child.kill('SIGKILL');
    for (const dir of fixtureDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The real adopt of a live stand-in process whose stdout log holds `log`, resuming from `persistedTail`: the held session it leaves. */
  async function adoptLiveProcess(adapter: ClaudeJsonStreamAdapter, log: string, persistedTail: JsonStreamTailOffset, launchedAtMs: number | null = null): Promise<StreamSession> {
    const paths = getJsonStreamSessionPaths(resolveJsonStreamSessionDir(dataDir, key));
    fs.mkdirSync(paths.dir, { recursive: true });
    // The session folder is the key's own, shared by the tests of this file: removed after each, so the next one makes its FIFO afresh.
    fixtureDirs.push(paths.dir);
    const agentProcess = spawn('sleep', ['60'], { stdio: 'ignore' });
    children.push(agentProcess);
    assert.ok(agentProcess.pid, 'the stand-in process started');
    fs.writeFileSync(paths.pidFile, `${agentProcess.pid}\n`);
    assert.equal(spawnSync('mkfifo', [paths.stdinFifo]).status, 0, 'the stdin FIFO was made');
    // The CLI holds its stdin FIFO open: without a reader the adopt reads the process as dead.
    openFds.push(fs.openSync(paths.stdinFifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
    fs.writeFileSync(paths.stdoutFile, log);
    fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, null, null, launchedAtMs));
    const isAdopted = await adapter.adoptExistingTmuxSession(key, sessionName, '/tmp/jsonstream-adopthold-work', claudeSessionId, persistedTail);
    assert.equal(isAdopted, true, 'the live process is adopted');
    const session: StreamSession | undefined = adapter['sessions'].get(keyToString(key));
    assert.ok(session, 'the adopted session is tracked');
    sessions.push(session);
    return session;
  }

  /** A held session as the adopt leaves it, on a stdout log holding `log`; `catchUpBytes` behind the tail (`null`: none). */
  function createHeldSession(adapter: ClaudeJsonStreamAdapter, log: string, catchUpBytes: number | null): StreamSession {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-adopthold-session-'));
    fixtureDirs.push(dir);
    const session = createStreamSessionFixture({
      key,
      workDir: '/tmp/jsonstream-adopthold-work',
      sessionId: claudeSessionId,
      paths: getJsonStreamSessionPaths(dir),
      isTailHeld: true,
      adoptCatchUpOffset: catchUpBytes,
    });
    fs.writeFileSync(session.paths.stdoutFile, log);
    adapter['sessions'].set(keyToString(key), session);
    sessions.push(session);
    return session;
  }

  it('the adopt of a live process leaves its tail held — no read armed — and the downtime replay comes only after the release', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    const errors = recordApiErrors(adapter);
    const outputs: string[] = [];
    adapter.on('output', (_key: SessionKey, text: string) => outputs.push(text));
    // The turn that ran to a usage limit while the bot was down, after the offset the last bot saved (the log's start).
    const session = await adoptLiveProcess(adapter, textDeltaLine + usageLimitResultLine, { sessionId: claudeSessionId, offsetBytes: 0 });

    assert.equal(session.isTailHeld, true, 'the adopt holds the tail');
    assert.equal(session.pollTimer, null, 'no read is armed until the boot releases it');
    assert.equal(adapter.checkIsAdoptReplayPending(key), true);
    const replayed = adapter.whenAdoptReplayed(key);
    assert.equal(await checkIsStillPending(replayed), true, 'the replay waits for the release');
    assert.equal(errors.length, 0, 'nothing of the downtime is read before the release');

    adapter.releaseAdoptedTails(1);
    assert.equal(await checkSettlesSoon(replayed), true, 'the replay is read once released');
    assert.deepEqual(errors.map((error) => [error.kind, error.isReplayed === true]), [['usageLimit', true]], 'the limit error, read after the release, as a replayed one');
    assert.ok(outputs.some((text) => text.includes('replayed text')), 'the downtime text is delivered too');
  });

  it('a question the process still stands on is raised at the adopt, and the word to go on is written to it (TGC-180)', async () => {
    const paths = getJsonStreamSessionPaths(resolveJsonStreamSessionDir(dataDir, key));
    fs.mkdirSync(paths.dir, { recursive: true });
    const questions = [{ question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }];
    // As the version before saved it: one question, bare. Its line lies before the saved offset, so the replay never brings it.
    fs.writeFileSync(paths.questionFile, JSON.stringify({ requestId: 'req_waiting', toolUseId: 'toolu_waiting', rawInput: { questions }, questions }));
    const adapter = new ClaudeJsonStreamAdapter();
    const raised: string[] = [];
    adapter.on('question', (_key: SessionKey, question: OpenCodePendingQuestion) => raised.push(question.requestId));

    const session = await adoptLiveProcess(adapter, '', { sessionId: claudeSessionId, offsetBytes: 0 });

    assert.deepEqual(raised, ['req_waiting']);
    assert.equal(session.isBusy, true, 'its turn is not over');
    const isWritten = new Promise<boolean>((resolve) => {
      assert.equal(adapter.setQuestionAside(key, 'req_waiting', 'go on', [null], resolve), true);
    });
    assert.equal(await isWritten, true);
    assert.equal(fs.existsSync(paths.questionFile), false);
    const frame = Buffer.alloc(4096);
    const frameLength = fs.readSync(openFds[openFds.length - 1], frame);
    assert.ok(frame.toString('utf8', 0, frameLength).includes('"message":"go on"'), 'the process reads it');
  });

  it('a process launched without a model of its own still names the model it answered with after a restart (TGC-71)', async () => {
    const before = new ClaudeJsonStreamAdapter();
    const saved: JsonStreamTailOffset[] = [];
    before.setJsonStreamTailWriter((_key, tail) => saved.push(tail));
    const initWithModelLine = JSON.stringify({ type: 'system', subtype: 'init', session_id: claudeSessionId, model: 'claude-opus-4-8' }) + '\n';
    before['drainStdoutTail'](createHeldSession(before, initWithModelLine, null));
    assert.equal(before.getCurrentModel(key), 'claude-opus-4-8', 'precondition: known before the restart');

    const adapter = new ClaudeJsonStreamAdapter();
    const record = saved.at(-1);
    assert.ok(record, 'the position is saved');
    await adoptLiveProcess(adapter, initWithModelLine, record);
    assert.equal(adapter.getCurrentModel(key), 'claude-opus-4-8');
  });

  it('a turn in flight at the restart that had EMITTED answer text is adopted with an UNKNOWN cursor: what it streamed was emitted by the old process, so its replayed `result` does not emit the whole final message again', async () => {
    // The restart landed after the turn's last text was emitted (the saved offset is past it) and before its `result` was read.
    const adapter = new ClaudeJsonStreamAdapter();
    const outputs: string[] = [];
    adapter.on('output', (_key: SessionKey, text: string) => outputs.push(text));
    const session = await adoptLiveProcess(adapter, finalResultLine, { sessionId: claudeSessionId, offsetBytes: 0, isTurnInFlight: true, isAnswerEmittedInTurn: true });
    assert.equal(session.isAnswerCursorUnknown, true, 'text of the turn was emitted before the restart: the cursor knows nothing of it');

    adapter.releaseAdoptedTails(1);
    assert.equal(await checkSettlesSoon(adapter.whenAdoptReplayed(key)), true, 'the replay is read once released');
    assert.deepEqual(outputs, [], 'nothing of a message the old process emitted is emitted again');
    assert.equal(session.isAnswerCursorUnknown, false, 'the turn\'s end makes the cursor known again');
  });

  it('a turn in flight at the restart that had emitted NOTHING delivers its whole reply and counts for idle compaction at its original time', async (t) => {
    // A hot reload in a long tool call, before the turn's first text: the replay starts before every delta of the turn.
    const adapter = new ClaudeJsonStreamAdapter();
    const outputs: string[] = [];
    adapter.on('output', (_key: SessionKey, text: string) => outputs.push(text));
    const session = await adoptLiveProcess(adapter, initLine + partialDeltaLine + underDeliveredResultLine, { sessionId: claudeSessionId, offsetBytes: Buffer.byteLength(initLine), isTurnInFlight: true, isAnswerEmittedInTurn: false });
    assert.equal(session.isAnswerCursorUnknown, false, 'nothing of the turn was emitted: its cursor is known from the replay');
    const harness = await createCommandHarness();
    t.after(async () => {
      await harness.state.flush();
      await harness.stop();
    });
    const compaction = createCompaction({
      ...harness.core, ...harness.compactionSettingsPorts, compactSelfReviewFlagDirs: harness.compactSelfReviewFlagDirs,
      getThreadAdapter: () => adapter, idleWindowMs: distantFirstReadMs, pendingQuestions: new Map(),
      startTypingLoader: () => {}, forwardPromptToAgent: async () => {}, clearPendingQuestion: () => {},
      closeQuestionMessage: async () => true, setQuestionAsideAtIdle: async () => false, checkIsLimitWaitArmed: () => false,
      surfaceOpenCodeSignInNeeded: async () => ({ isPosted: true, text: '' }),
      suspendThreadSession: async () => {}, readSleepingContext: async () => null, checkIsPutToSleep: () => false,
      resumeSleepingSessionForCompaction: async () => false, deliverLabel: async () => null, resumeSleepingSessionForPrompt: async () => false,
      checkIsStarting: () => false, closeOrphanQuestionMessage: async () => true, notePersonActivity: () => {},
    });
    t.after(() => compaction.clearThreadIdleWork(key));
    const written = new Date(Date.now() - distantFirstReadMs);
    fs.utimesSync(session.paths.stdoutFile, written, written);
    await harness.state.setAgent(key, { name: adapter.name, claudeSessionId });
    await harness.state.setCompactIdleCompactedAt(key, written.getTime() - distantFirstReadMs);
    adapter.on('output', compaction.markThreadTurnProducedOutput);
    adapter.on('turnEnded', compaction.noteThreadTurnContext);

    adapter.releaseAdoptedTails(1);
    assert.equal(await checkSettlesSoon(adapter.whenAdoptReplayed(key)), true, 'the replay is read once released');
    assert.deepEqual(outputs, ['The answer is 42.'], 'the stream stopped short of the final message and the result completed it, once');
    const { lastTurnEndAt, lastCompactionAt } = harness.state.getCompactIdleTracking(key);
    assert.equal(lastTurnEndAt, fs.statSync(session.paths.stdoutFile).mtimeMs, 'the stored time is the reply time, not boot time');
    assert.ok(lastTurnEndAt > lastCompactionAt, 'the first reply after compaction opens the idle gate');
  });

  it('a record written before the flag was kept, with a turn in flight, is read as "emitted": the unknown cursor is the safe side', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    const session = await adoptLiveProcess(adapter, finalResultLine, { sessionId: claudeSessionId, offsetBytes: 0, isTurnInFlight: true });
    assert.equal(session.isAnswerCursorUnknown, true);
  });

  it('a session adopted with no turn in flight has a known cursor: its next turn is settled against that turn\'s own text', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    const session = await adoptLiveProcess(adapter, '', { sessionId: claudeSessionId, offsetBytes: 0, isTurnInFlight: false });
    assert.equal(session.isAnswerCursorUnknown, false);
  });

  for (const isLegacyRecord of [false, true]) {
    it(`an API error consumed before adoption cannot become recovery evidence (${isLegacyRecord ? 'legacy' : 'current'} tail record); the following clean turn qualifies`, async () => {
      const errorLine = JSON.stringify({ type: 'assistant', error: 'authentication_failed', message: { role: 'assistant', content: [] } }) + '\n';
      const beforeRestart = new ClaudeJsonStreamAdapter();
      const original = createHeldSession(beforeRestart, initLine + errorLine, null);
      const saved: JsonStreamTailOffset[] = [];
      beforeRestart.setJsonStreamTailWriter((_key, tail) => saved.push(tail));
      beforeRestart['drainStdoutTail'](original);
      assert.equal(original.turnApiErrorCode, 'authentication_failed', 'the old bot consumed the API error');
      const tail = saved.at(-1);
      assert.ok(tail, 'the consumed offset was persisted');
      assert.equal(tail.offsetBytes, Buffer.byteLength(initLine + errorLine));
      assert.equal(tail.isTurnInFlight, true);
      const tailFile = path.join(original.paths.dir, 'tail.json');
      fs.writeFileSync(tailFile, JSON.stringify(isLegacyRecord ? { sessionId: tail.sessionId, offsetBytes: tail.offsetBytes } : tail));
      const persistedTail: JsonStreamTailOffset = JSON.parse(fs.readFileSync(tailFile, 'utf8'));

      const adapter = new ClaudeJsonStreamAdapter();
      const turnEnds: TurnEndedEvent[] = [];
      adapter.on('turnEnded', (_key: SessionKey, event: TurnEndedEvent) => turnEnds.push(event));
      const session = await adoptLiveProcess(adapter, initLine + errorLine + modelAnswerResultLine, persistedTail, processLaunchedAtMs);
      assert.equal(session.launchedAtMs, processLaunchedAtMs, 'a known process launch must not stand in for unknown turn history');
      adapter.releaseAdoptedTails(distantFirstReadMs);
      adapter['pollTailTick'](session);
      assert.equal(turnEnds[0].isCompletedAgentTurn, true, 'the replayed success counts for idle tracking');
      assert.equal(turnEnds[0].modelAnswer, undefined, 'the partial turn cannot prove recovery');

      fs.appendFileSync(session.paths.stdoutFile, initLine + modelAnswerResultLine);
      adapter.refreshWorkingState(key);
      assert.deepEqual(turnEnds.at(-1), { isCompletedAgentTurn: true, modelAnswer: { configDir: null, processLaunchedAtMs } }, 'the next fully observed turn can prove recovery');
    });
  }

  it('a tool-only result replayed after an hour counts at its original time; the next live result counts now', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    const ends: TurnEndedEvent[] = [];
    adapter.on('turnEnded', (_key: SessionKey, event: TurnEndedEvent) => ends.push(event));
    const hook = '{"type":"result","subtype":"success","is_error":false,"result":"","stop_reason":"tool_use","terminal_reason":"hook_stopped"}\n';
    const session = await adoptLiveProcess(adapter, initLine + hook, { sessionId: claudeSessionId, offsetBytes: Buffer.byteLength(initLine), isTurnInFlight: true });
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(session.paths.stdoutFile, old, old);
    const writtenAt = fs.statSync(session.paths.stdoutFile).mtimeMs;
    adapter.releaseAdoptedTails(distantFirstReadMs);
    adapter['pollTailTick'](session);
    assert.deepEqual(ends[0], { isCompletedAgentTurn: true, replayedTurnEndAtMs: writtenAt });
    fs.appendFileSync(session.paths.stdoutFile, initLine + modelAnswerResultLine);
    adapter.refreshWorkingState(key);
    assert.equal(ends[1].isCompletedAgentTurn, true);
    assert.equal(ends[1].replayedTurnEndAtMs, undefined);
    assert.ok(ends[1].modelAnswer, 'only the fully observed turn can prove account recovery');
  });

  it('a fresh init after adoption makes the first fully observed turn eligible for recovery', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    const turnEnds: TurnEndedEvent[] = [];
    adapter.on('turnEnded', (_key: SessionKey, event: TurnEndedEvent) => turnEnds.push(event));
    const session = await adoptLiveProcess(adapter, initLine + modelAnswerResultLine, { sessionId: claudeSessionId, offsetBytes: 0 }, processLaunchedAtMs);
    adapter.releaseAdoptedTails(distantFirstReadMs);
    const originalHome = process.env.HOME;
    const timestamp = new Date(Date.now() - 60 * 60 * 1000);
    try {
      process.env.HOME = session.paths.dir;
      const transcript = getClaudeTranscriptPath(session.workDir, session.sessionId);
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp, message: { model: 'test', usage: { input_tokens: 10, output_tokens: 43 } } }) + '\n');
      adapter.refreshWorkingState(key);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
    assert.deepEqual(turnEnds, [{ isCompletedAgentTurn: true, replayedTurnEndAtMs: timestamp.getTime(), modelAnswer: { configDir: null, processLaunchedAtMs } }]);
  });

  it('refreshWorkingState — the automatic stop\'s last look — reads nothing of a held tail; once released it reads the replay', () => {
    const adapter = new ClaudeJsonStreamAdapter();
    const errors = recordApiErrors(adapter);
    const session = createHeldSession(adapter, usageLimitResultLine, Buffer.byteLength(usageLimitResultLine));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try {
      adapter.refreshWorkingState(key);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(errors.length, 0, 'the downtime error is not read before the release');
    assert.equal(session.tail.consumedBytes, 0, 'nothing of the log is consumed');
    assert.ok(warnings.some((line) => line.includes('before the boot released the adopted session')), 'a look that came too early is logged');

    adapter.releaseAdoptedTails(distantFirstReadMs);
    adapter.refreshWorkingState(key);
    assert.deepEqual(errors.map((error) => error.isReplayed === true), [true], 'after the release the look reads the replay');
  });

  it('with nothing behind the tail, whenAdoptReplayed still waits for the release: an idle fire or a stop then decides on what the process wrote since', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    createHeldSession(adapter, '', null);
    assert.equal(adapter.checkIsAdoptReplayPending(key), true, 'held: not read yet');
    const replayed = adapter.whenAdoptReplayed(key);
    assert.equal(await checkIsStillPending(replayed), true);

    adapter.releaseAdoptedTails(distantFirstReadMs);
    assert.equal(adapter.checkIsAdoptReplayPending(key), false);
    assert.equal(await checkSettlesSoon(replayed), true, 'released with nothing to replay: settled by the release itself');
  });

  it('a held session that ends lets everyone waiting for its replay go', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    createHeldSession(adapter, '', null);
    const replayed = adapter.whenAdoptReplayed(key);
    await adapter['stopSessionInternal'](key);
    assert.equal(await checkSettlesSoon(replayed), true);
    assert.equal(adapter.checkIsAdoptReplayPending(key), false, 'no session, nothing pending');
  });
});
