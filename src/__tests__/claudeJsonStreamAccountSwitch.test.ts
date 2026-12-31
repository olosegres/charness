/**
 * @description The account switch after a usage limit must not wait for a "working" flag the limit left stuck.
 *
 * Live incident: a fresh process got a batch of messages, the first turn failed with a usage limit, and the
 * CLI never echoed the queued messages — the unconsumed-input list stayed non-empty, the session looked working
 * for good, and the deferred switch never fired. Load-bearing intent:
 * - an error `result` keeps the messages queued behind it (the CLI runs them as its next turn, measured on 2.1.330), and a deferred
 *   switch waits for that turn: it fires at its end, never at the failed turn's, which would kill them unread (review 18 #2); one the CLI
 *   never echoes holds it only within the grace;
 * - a switch answering a limit (`isAfterLimit`) re-spawns now even over a busy / input-holding session, while a
 *   plain apply still defers;
 * - a deferred switch reads as a re-spawn about to start from the turn's end on, and the re-spawn as one under way
 *   (`checkIsRespawnPending`): the turn probe holds the turn end meanwhile, so no reminder starts a launch beside it;
 * - a re-spawn whose new process does not start closes the old one's stdin pipe once: the system gives its number to the next file the
 *   bot opens (seen: the state file, then a socket — the bot exited), so neither the stop that follows nor a late write may use it;
 * - the same re-spawn ends the old process once: its number, too, is given to somebody else's process one day, which the stop that follows
 *   would end — with SIGKILL when SIGTERM is not enough.
 * - a start whose process a newer change replaces ahead of its handshake goes on with the replacement: it neither waits the handshake out nor
 *   fails (seen: a limit move lost its «continue» when a person picked an account while the fallback's process was starting).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { ClaudeStartError } from '../adapters/claudeStartError';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { type UnconsumedInput } from '../utils/jsonStreamUnconsumedInput';
import { unconsumedInputGraceMs } from '../utils/jsonStreamPendingWork';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { assertDescriptorOpen, captureDescriptor, getDescriptorState, type CapturedDescriptor } from './fileDescriptorProbe';
import { unnumberedProcessGeneration } from '../types';
import { minAutoStopClaudeCodeVersion } from '../utils/claudeCodeVersion';

const key: SessionKey = makeTelegramKey(-100999222, 78);
const limitResult = JSON.stringify({ type: 'result', is_error: true, result: "You've hit your weekly limit" }) + '\n';
const okResult = JSON.stringify({ type: 'result', is_error: false, result: 'done' }) + '\n';
const initFrame = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-acct', model: 'claude-test' }) + '\n';
const echoFrame = (text: string): string => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, session_id: 'sess-acct' }) + '\n';
/** Past a timer tick: the deferred switch re-spawns one tick after the turn end that releases it. */
const afterTimerTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** `count` messages written to the CLI and not echoed back. */
const queuedInputs = (count: number): UnconsumedInput[] => Array.from({ length: count }, (_unused, index) => ({ text: `queued ${index}`, since: Date.now(), hasUnmatchedEcho: false }));

function setup(): { adapter: ClaudeJsonStreamAdapter; respawns: Array<string | null | undefined> } {
  const adapter = new ClaudeJsonStreamAdapter();
  adapter.setClaudeConfigDirReader(() => '/profiles/perf');
  const session = createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct' });
  adapter['sessions'].set(keyToString(key), session);
  const respawns: Array<string | null | undefined> = [];
  adapter['respawnWithChange'] = async (_s, change) => { respawns.push(change.configDir); };
  return { adapter, respawns };
}

describe('the process number the wake-up engine reads a prompt off (review 18 #2)', () => {
  it('every process the adapter spawns or adopts gets a number of its own; none is named for a session with no live process', () => {
    const adapter = new ClaudeJsonStreamAdapter();
    const first = adapter['createProcessGeneration']();
    assert.notEqual(adapter['createProcessGeneration'](), first);
    const session = createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct', processGeneration: 5 });
    adapter['sessions'].set(keyToString(key), session);
    assert.equal(adapter.getProcessGeneration(key), 5);
    session.isActive = false;
    assert.equal(adapter.getProcessGeneration(key), undefined, 'stopped, or down for a re-spawn');
    assert.equal(adapter.getProcessGeneration(makeTelegramKey(-100999222, 79)), undefined, 'another topic');
  });

  it('the json-stream and the per-turn instance never hand out the same number: `/claude_mode` keeps the watches across them, and a number both gave out would read the new process as the one a message died unread in (review 21 #1 a)', () => {
    const jsonStream = new ClaudeJsonStreamAdapter({ lifecycle: 'idle' });
    const perTurn = new ClaudeJsonStreamAdapter({ lifecycle: 'perTurn' });
    const numbers = [jsonStream['createProcessGeneration'](), perTurn['createProcessGeneration'](), perTurn['createProcessGeneration'](), jsonStream['createProcessGeneration']()];
    assert.equal(new Set(numbers).size, numbers.length, `every number once: ${numbers.join(', ')}`);
    assert.ok(numbers.every((generation) => generation !== unnumberedProcessGeneration), 'never the name of a backend that cannot number its processes');
  });

  it('a spawn (a resume and a re-spawn spawn too) and an adopt each number the process they build', () => {
    const adapterSource = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'claudeJsonStreamAdapter.ts'), 'utf8');
    assert.equal(adapterSource.match(/processGeneration: this\.createProcessGeneration\(\),/g)?.length, 2);
    assert.match(adapterSource, /private async replaceSessionProcess\([^]*?await this\.spawnSession\(/, 'a re-spawn builds its process through the spawn');
  });
});

describe('a re-spawn never races a stop (review 22 #1 a)', () => {
  /** A per-turn instance whose process reports `cliVersion`; its re-spawns are recorded, not run. */
  function setupPerTurn(cliVersion: string | null): { adapter: ClaudeJsonStreamAdapter; respawns: Array<string | null | undefined> } {
    const adapter = new ClaudeJsonStreamAdapter({ lifecycle: 'perTurn' });
    adapter.setClaudeConfigDirReader(() => '/profiles/perf');
    adapter['sessions'].set(keyToString(key), createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct', claudeCodeVersion: cliVersion }));
    const respawns: Array<string | null | undefined> = [];
    adapter['respawnWithChange'] = async (_session, change) => { respawns.push(change.configDir); };
    return { adapter, respawns };
  }

  it('a per-turn instance that auto-stops releases no deferred switch at a turn end: the stop of that end ends the process alone, and the next resume reads the new account', async () => {
    const { adapter, respawns } = setupPerTurn(minAutoStopClaudeCodeVersion);
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    const pendingAtTurnEnd: boolean[] = [];
    // The bot's per-turn stop starts in the turn end's own tick (`handleAgentTurnEnded`): the process is being stopped.
    adapter.on('turnEnded', () => {
      pendingAtTurnEnd.push(adapter.checkIsRespawnPending(key));
      session.isStopping = true;
    });
    adapter['onStdout'](session, okResult);
    await afterTimerTick();
    assert.deepEqual(pendingAtTurnEnd, [false], 'no re-spawn comes: the turn end is decided at once, as any per-turn end');
    assert.deepEqual(respawns, [], 'one process end, no re-spawn beside the stop');
    assert.equal(adapter['resolveConfigDir'](key), '/profiles/perf', 'the resume after the stop spawns on the new account');
  });

  it('a per-turn instance on a CLI too old for the auto-stop keeps the deferred switch: the bot never stops that process, so the re-spawn applies it', async () => {
    const { adapter, respawns } = setupPerTurn(null);
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    adapter['onStdout'](session, okResult);
    await afterTimerTick();
    assert.deepEqual(respawns, ['/profiles/perf']);
  });

  it('no change re-spawns a process being stopped: an account switch reads it as inactive, an effort pick is stored for the next start, a model pick is accepted for the next start', async () => {
    const { adapter, respawns } = setupPerTurn(minAutoStopClaudeCodeVersion);
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isStopping = true;
    assert.equal(await adapter.applyClaudeConfigDir(key, { isAfterLimit: true }), 'inactive');
    assert.equal((await adapter.setEffort(key, 'high')).status, 'stored');
    assert.equal(await adapter.setModel(key, 'opus'), null);
    await adapter.clearEffort(key);
    assert.deepEqual(respawns, []);
  });
});

describe('a re-spawn whose new process does not start leaves the old pipe\'s number alone', () => {
  const maxDecoyFiles = 64;
  let dir = '';
  let openedFiles: CapturedDescriptor[] = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-pipe-number-'));
    openedFiles = [];
  });

  afterEach(() => {
    // Only what is still the test's own: the fault these tests are about closes one of them, and its number may be somebody else's by now.
    for (const file of openedFiles) if (getDescriptorState(file) === 'same') fs.closeSync(file.fd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Open files until one gets the number `freedFd`: the system hands out the lowest free number first, and somebody else in the process
   * may hold this one for a moment.
   */
  async function openFileWithNumber(freedFd: number): Promise<{ file: CapturedDescriptor; filePath: string }> {
    for (let index = 0; index < maxDecoyFiles; index += 1) {
      const filePath = path.join(dir, `decoy-${index}`);
      const file = captureDescriptor(fs.openSync(filePath, 'w'));
      openedFiles.push(file);
      if (file.fd === freedFd) return { file, filePath };
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error(`precondition not met: no file of the test got the number ${freedFd} (the pipe was not closed, or somebody holds its number)`);
  }

  /** An account switch whose new process did not start, and a file of the test's own opened under the number the old pipe had. */
  async function setupFailedRespawn(): Promise<{ adapter: ClaudeJsonStreamAdapter; session: StreamSession; file: CapturedDescriptor; filePath: string }> {
    const adapter = new ClaudeJsonStreamAdapter();
    adapter.setClaudeConfigDirReader(() => '/profiles/perf');
    const pipeFd = fs.openSync(path.join(dir, 'stdin'), 'w');
    const session = createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct', fifoFd: pipeFd });
    adapter['sessions'].set(keyToString(key), session);
    adapter['spawnSession'] = async () => { throw new Error('the CLI did not come up'); };
    await assert.rejects(adapter.applyClaudeConfigDir(key), /did not come up/);
    const { file, filePath } = await openFileWithNumber(pipeFd);
    return { adapter, session, file, filePath };
  }

  it('the stop that follows does not close the file that has the number now', async () => {
    const { adapter, session, file } = await setupFailedRespawn();
    await adapter.stopSessionAndWait(key);
    await session.stdinWriteChain;
    assert.equal(adapter['sessions'].size, 0, 'the stop ran to its end');
    assertDescriptorOpen(file);
  });

  it('a frame written after the close fails and lands in no other file', async () => {
    const { adapter, session, filePath } = await setupFailedRespawn();
    const lateWrite = adapter['writeStdin'](session, { type: 'late frame' });
    adapter['clearTimers'](session);
    await assert.rejects(lateWrite);
    assert.equal(fs.readFileSync(filePath, 'utf8'), '');
  });
});

describe('a re-spawn whose new process does not start leaves the old process\'s number alone', () => {
  let bystander: ChildProcess | null = null;

  afterEach(() => {
    mock.restoreAll();
    bystander?.kill('SIGKILL');
    bystander = null;
  });

  /** A process of the test's own that ignores SIGTERM, as the bystander that is given the old process's number. */
  async function startBystander(): Promise<{ process: ChildProcess; pid: number }> {
    const child = spawn('sh', ['-c', 'trap "" TERM; echo ready; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
    bystander = child;
    await once(child.stdout, 'data');
    assert.ok(child.pid, 'the bystander started');
    return { process: child, pid: child.pid };
  }

  /**
   * Replace `process.kill` until the mocks are restored: a signal to `pid` goes to `handleSignal`, one to any other target is only
   * recorded — a wrong number of the adapter's must never reach a real process of the developer's. The adapter swallows what a signal
   * throws, so the test asserts `otherTargets` itself.
   */
  function interceptSignals(pid: number, handleSignal: (signal?: string | number) => true): { otherTargets: number[]; restore: () => void } {
    const otherTargets: number[] = [];
    const kill = mock.method(process, 'kill', (target: number, signal?: string | number) => {
      if (target === pid) return handleSignal(signal);
      otherTargets.push(target);
      throw createNoSuchProcessError();
    });
    return { otherTargets, restore: () => kill.mock.restore() };
  }

  function createNoSuchProcessError(): Error {
    return Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  }

  it('the stop that follows sends no signal to the process that has the number now', async () => {
    const { process: numberOwner, pid } = await startBystander();
    const adapter = new ClaudeJsonStreamAdapter();
    adapter.setClaudeConfigDirReader(() => '/profiles/perf');
    adapter['sessions'].set(keyToString(key), createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct', pid }));
    adapter['spawnSession'] = async () => { throw new Error('the CLI did not come up'); };

    // The system reuses a number when it likes, so the test plays the old process: it has the number first, and ends at the switch's SIGTERM.
    const signalsToOldProcess: Array<string | number | undefined> = [];
    const duringSwitch = interceptSignals(pid, (signal) => {
      if (signal === 0) throw createNoSuchProcessError();
      signalsToOldProcess.push(signal);
      return true;
    });
    await assert.rejects(adapter.applyClaudeConfigDir(key), /did not come up/);
    assert.deepEqual(signalsToOldProcess, ['SIGTERM'], 'the switch ended the old process');
    assert.deepEqual(duringSwitch.otherTargets, [], 'only the session\'s process is signalled');
    duringSwitch.restore();

    // From here on the number is the bystander's, and a signal to it is real.
    const sendSignal = process.kill.bind(process);
    const signalsToBystander: Array<string | number | undefined> = [];
    const duringStop = interceptSignals(pid, (signal) => {
      signalsToBystander.push(signal);
      return sendSignal(pid, signal);
    });
    await adapter.stopSessionAndWait(key);
    assert.equal(adapter['sessions'].size, 0, 'the stop ran to its end');
    assert.deepEqual(signalsToBystander, []);
    assert.deepEqual(duringStop.otherTargets, [], 'nor to any other process');
    assert.deepEqual([numberOwner.exitCode, numberOwner.signalCode], [null, null], 'the bystander still runs');
  });
});

describe('an ensure waits for a re-spawn under way or about to start (review 21 nit 6)', () => {
  /** Whether `waiting` has settled by now (after a few microtasks). */
  async function checkIsSettled(waiting: Promise<void>): Promise<boolean> {
    let isSettled = false;
    void waiting.then(() => { isSettled = true; });
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    return isSettled;
  }

  it('with none under way it resolves at once; a re-spawn for a model or effort change holds it until the new process is spawned', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    adapter['sessions'].set(keyToString(key), createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct' }));
    assert.equal(await checkIsSettled(adapter.waitForRespawn(key)), true, 'nothing under way');
    let finishReplace: () => void = () => {};
    adapter['replaceSessionProcess'] = () => new Promise<void>((resolve) => { finishReplace = resolve; });
    const modelChange = adapter.setModel(key, 'opus');
    const waiting = adapter.waitForRespawn(key);
    assert.equal(await checkIsSettled(waiting), false, 'the process is down for the re-spawn: an ensure must not resume a second one beside it');
    assert.equal(await checkIsSettled(adapter.waitForRespawn(makeTelegramKey(-100999222, 79))), true, 'another topic does not wait');
    finishReplace();
    await modelChange;
    assert.equal(await checkIsSettled(waiting), true, 'the re-spawned process is there');
  });

  it('a start whose process is replaced ahead of its handshake ends with the replacement — with its failure too — and does not wait the handshake out', async () => {
    for (const replacementError of [null, new Error('the CLI did not come up')]) {
      const adapter = new ClaudeJsonStreamAdapter();
      const session = createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct' });
      adapter['sessions'].set(keyToString(key), session);
      adapter['writeStdin'] = async () => {};
      adapter['terminateSessionProcess'] = async () => {};
      let settleReplacement: () => void = () => {};
      adapter['spawnSession'] = () => new Promise<void>((resolve, reject) => { settleReplacement = () => (replacementError ? reject(replacementError) : resolve()); });
      const started = adapter['finishStart'](session, { isConversationLost: false });
      const settled = started.then((outcome) => outcome, (error: unknown) => error);
      const replacement = adapter['respawnWithChange'](session, { model: null, effort: null, configDir: '/profiles/perf' }).catch(() => {});
      await afterTimerTick();
      assert.equal(await checkIsSettled(started.then(() => {}, () => {})), false, 'the replacing process is still starting');
      settleReplacement();
      await replacement;
      await afterTimerTick();
      assert.equal(await Promise.race([settled, Promise.resolve('still waiting')]), replacementError ?? 'replaced');
    }
  });

  it('a start replaced ahead of its handshake still says that it began a new conversation: the replacement finds that one there and says nothing', async () => {
    for (const isConversationLost of [true, false]) {
      const adapter = new ClaudeJsonStreamAdapter();
      const session = createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct' });
      adapter['performInitialize'] = async () => {};
      session.replacement = Promise.resolve();
      const events: string[] = [];
      for (const name of ['started', 'conversationLost'] as const) adapter.on(name, () => events.push(name));
      await adapter['finishStart'](session, { isConversationLost });
      assert.deepEqual(events, isConversationLost ? ['conversationLost'] : [], 'the replacement announced its own start');
    }
  });

  it('a re-spawn that fails releases it too', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    adapter['sessions'].set(keyToString(key), createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct' }));
    adapter['replaceSessionProcess'] = async () => { throw new Error('the CLI did not come up'); };
    await assert.rejects(adapter.setModel(key, 'opus'));
    assert.equal(await checkIsSettled(adapter.waitForRespawn(key)), true);
  });

  it('a deferred account switch holds it from the turn end that releases it — one timer tick ahead of the re-spawn — until its apply is over', async () => {
    const { adapter, respawns } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    adapter['onStdout'](session, okResult);
    const waiting = adapter.waitForRespawn(key);
    assert.equal(await checkIsSettled(waiting), false, 'released at the turn end, not started yet');
    await afterTimerTick();
    assert.deepEqual(respawns, ['/profiles/perf']);
    assert.equal(await checkIsSettled(waiting), true);
  });
});

describe('claude-json-stream account switch after a limit', () => {
  it('a plain apply over a session holding unconsumed input defers', async () => {
    const { adapter, respawns } = setup();
    adapter['sessions'].get(keyToString(key))!.unconsumedInputs = queuedInputs(4);
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    assert.deepEqual(respawns, []);
  });

  it('isAfterLimit re-spawns now even when busy with unconsumed input', async () => {
    const { adapter, respawns } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    session.unconsumedInputs = queuedInputs(3);
    assert.equal(await adapter.applyClaudeConfigDir(key, { isAfterLimit: true }), 'respawned');
    assert.deepEqual(respawns, ['/profiles/perf']);
  });

  it('an error result keeps the messages queued behind it (the CLI runs them next, measured on 2.1.330): still working within the grace, so a switch picked now defers — a re-spawn would kill them unread (review 18 #2)', async () => {
    const { adapter, respawns } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    session.unconsumedInputs = queuedInputs(4); // four queued messages, the CLI echoed none of them yet
    adapter['onStdout'](session, limitResult);
    assert.equal(session.unconsumedInputs.length, 4);
    assert.equal(adapter.checkIsWorking(key), true, 'the per-turn stop waits for the turn that takes them in');
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    assert.deepEqual(respawns, []);
  });

  it('a normal result keeps the count of messages still queued', () => {
    const { adapter } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    session.unconsumedInputs = queuedInputs(2);
    adapter['onStdout'](session, okResult);
    assert.equal(session.unconsumedInputs.length, 2);
  });

  it('a deferred switch is a re-spawn about to start from the turnEnded event on, and the re-spawn one under way; a turn still working, or no switch, is none (report 6, not fixed 2)', async () => {
    const { adapter } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    assert.equal(adapter.checkIsRespawnPending(key), false, 'no switch');
    session.isBusy = true;
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    assert.equal(adapter.checkIsRespawnPending(key), false, 'the turn still works: the switch waits for its end');
    const pendingAtTurnEnd: boolean[] = [];
    adapter.on('turnEnded', () => { pendingAtTurnEnd.push(adapter.checkIsRespawnPending(key)); });
    adapter['onStdout'](session, okResult);
    assert.deepEqual(pendingAtTurnEnd, [true], 'what the bot reads at the turn end: the re-spawn is about to start');
    session.isConfigDirSwitchPending = false;
    session.isRespawning = true;
    session.isActive = false;
    assert.equal(adapter.checkIsRespawnPending(key), true, 'under way, the process down for it');
    assert.equal(adapter.checkIsRespawnPending(makeTelegramKey(-100999222, 79)), false, 'another topic');
  });

  it('a deferred switch whose new process does not start is told: the person was promised it at the turn\'s end', async () => {
    const { adapter } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    const errors: string[] = [];
    adapter.on('error', (_key: SessionKey, error: Error) => errors.push(error.message));
    adapter['respawnWithChange'] = async () => { throw new Error('no claude'); };
    session.isBusy = true;
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    adapter['onStdout'](session, okResult);
    await afterTimerTick();
    assert.deepEqual(errors, ['no claude']);
    assert.equal(adapter.checkIsRespawnPending(key), false, 'nothing waits for it any more');
  });

  it('a switch pending on a process that stops working with NO turn end (a task hold lapsing, an input past its grace) is no re-spawn coming: nothing holds the turn (review 17 nit 5)', async () => {
    const { adapter, respawns } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    session.isBusy = false;
    assert.equal(adapter.checkIsRespawnPending(key), false);
    assert.deepEqual(respawns, []);
  });

  it('a write in the turn end\'s own handlers (the todo reminder) takes the release back: the switch waits for the next turn end, and nothing is held meanwhile (review 17 nit 5)', async () => {
    const { adapter, respawns } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    adapter.on('turnEnded', () => { session.isBusy = true; });
    adapter['onStdout'](session, okResult);
    assert.equal(adapter.checkIsRespawnPending(key), false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(respawns, []);
    assert.equal(session.isConfigDirSwitchPending, true, 'still pending for the next turn end');
  });

  it('a deferred switch, an error result with M queued behind it, then M\'s own turn: no re-spawn before that turn\'s end, the re-spawn after it (review 18 #2)', async () => {
    const { adapter, respawns } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    session.unconsumedInputs = [{ text: 'M', since: Date.now(), hasUnmatchedEcho: false }];
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');

    adapter['onStdout'](session, limitResult);
    await afterTimerTick();
    assert.deepEqual(respawns, [], 'the failed turn\'s end: M waits for its own turn, the switch with it');
    assert.equal(adapter.checkIsRespawnPending(key), false, 'no re-spawn coming: nothing holds the turn probe');

    adapter['onStdout'](session, initFrame + echoFrame('M'));
    await afterTimerTick();
    assert.deepEqual(respawns, [], 'M\'s turn runs');
    assert.deepEqual(session.unconsumedInputs, [], 'the CLI took M in');

    adapter['onStdout'](session, okResult);
    await afterTimerTick();
    assert.deepEqual(respawns, ['/profiles/perf'], 'M\'s turn ended: the switch fires');
  });

  it('a message queued behind a failed turn that the CLI never echoes holds the switch only within the grace: the next turn end past it fires it', async () => {
    const { adapter, respawns } = setup();
    const session = adapter['sessions'].get(keyToString(key))!;
    session.isBusy = true;
    session.unconsumedInputs = queuedInputs(1);
    assert.equal(await adapter.applyClaudeConfigDir(key), 'deferred');
    adapter['onStdout'](session, limitResult);
    await afterTimerTick();
    assert.deepEqual(respawns, []);

    // The grace passes with no turn: the next read (the poll's, the stop's) drops it — it was never on its way.
    session.unconsumedInputs = session.unconsumedInputs.map((input) => ({ ...input, since: Date.now() - unconsumedInputGraceMs - 1 }));
    assert.equal(adapter.checkIsWorking(key), false);
    // The next prompt's turn ends: nothing holds the switch any more.
    session.isBusy = true;
    adapter['onStdout'](session, okResult);
    await afterTimerTick();
    assert.deepEqual(respawns, ['/profiles/perf']);
  });
});

describe('a process being stopped takes no input (review 24 nit 3)', () => {
  it('a live process takes a prompt; one a release or a move is stopping still reads active until it exits, but takes none; with no session nothing does', () => {
    const adapter = new ClaudeJsonStreamAdapter();
    assert.equal(adapter.checkIsAcceptingInput(key), false, 'no session');
    const session = createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct' });
    adapter['sessions'].set(keyToString(key), session);
    assert.equal(adapter.checkIsAcceptingInput(key), true, 'live');
    session.isStopping = true;
    assert.equal(adapter.checkIsActive(key), true, 'the process has not exited yet');
    assert.equal(adapter.checkIsAcceptingInput(key), false, 'so a prompt that meets it is routed as one that found no live session');
  });
});

describe('an account picked while a re-spawn for another one is under way (TGC-143)', () => {
  /** A live process on `/profiles/a`; the test ends the old process (`exit`) and brings each new one up (`launch`) by hand. */
  function setupHeldRespawn(): {
    adapter: ClaudeJsonStreamAdapter;
    pick: (configDir: string) => void;
    exit: () => void;
    launch: () => void;
    launches: Array<string | null>;
  } {
    const adapter = new ClaudeJsonStreamAdapter();
    let picked = '/profiles/b';
    adapter.setClaudeConfigDirReader(() => picked);
    const createSession = (configDir: string | null) => createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct', configDir });
    adapter['sessions'].set(keyToString(key), createSession('/profiles/a'));
    const launches: Array<string | null> = [];
    let exit: () => void = () => {};
    let launch: () => void = () => {};
    adapter['terminateSessionProcess'] = () => new Promise<void>((resolve) => { exit = resolve; });
    adapter['spawnSession'] = async (_key, _workDir, _sessionId, options) => {
      const configDir = options.configDir ?? null;
      launches.push(configDir);
      await new Promise<void>((resolve) => { launch = resolve; });
      adapter['sessions'].set(keyToString(key), createSession(configDir));
    };
    return { adapter, pick: (configDir) => { picked = configDir; }, exit: () => exit(), launch: () => launch(), launches };
  }

  it('while the old process is still ending: the new one starts on the picked account, the other account starts none, and the pick is answered as applied', async () => {
    const { adapter, pick, exit, launch, launches } = setupHeldRespawn();
    const move = adapter.applyClaudeConfigDir(key, { isAfterLimit: true });
    await afterTimerTick();
    pick('/profiles/c');
    const applied = adapter.applyClaudeConfigDir(key);
    exit();
    await afterTimerTick();
    launch();
    assert.deepEqual(await Promise.all([move, applied]), ['respawned', 'respawned']);
    assert.equal(adapter.getSessionClaudeConfigDir(key), '/profiles/c');
    assert.deepEqual(launches, ['/profiles/c']);
  });

  it('while the new process is being launched: it is replaced once, and neither the move nor the pick ends before the picked account runs', async () => {
    const { adapter, pick, exit, launch, launches } = setupHeldRespawn();
    const ends: string[] = [];
    const move = adapter.applyClaudeConfigDir(key, { isAfterLimit: true }).finally(() => ends.push('move'));
    await afterTimerTick();
    exit();
    await afterTimerTick();
    pick('/profiles/c');
    const applied = adapter.applyClaudeConfigDir(key).finally(() => ends.push('pick'));
    launch();
    await afterTimerTick();
    assert.deepEqual(ends, [], 'the process on the other account is not the end of it');
    exit();
    await afterTimerTick();
    launch();
    assert.deepEqual(await Promise.all([move, applied]), ['respawned', 'respawned']);
    assert.equal(adapter.getSessionClaudeConfigDir(key), '/profiles/c');
    assert.deepEqual(launches, ['/profiles/b', '/profiles/c']);
  });

  describe('removing the account while its CLI opens the shared transcript', () => {
    let profile: string;
    beforeEach(() => {
      profile = fs.mkdtempSync(path.join(os.tmpdir(), 'removed-profile-'));
      fs.mkdirSync(path.join(profile, 'projects'));
    });
    afterEach(() => fs.rmSync(profile, { recursive: true, force: true }));

    function setupRemoval() {
      const adapter = new ClaudeJsonStreamAdapter();
      let picked: string | null = profile;
      adapter.setClaudeConfigDirReader(() => picked);
      adapter.setClaudeModelReader(() => picked === profile ? 'sonnet' : 'haiku');
      const conversation = { key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct' };
      const sessions = adapter['sessions'];
      const slot = keyToString(key);
      const original = createStreamSessionFixture(conversation);
      sessions.set(slot, original);
      adapter['terminateSessionProcess'] = async () => {};
      const launches: Array<string | null> = [];
      const failure = new ClaudeStartError('CLI exited at start', 'No conversation found');
      const start = () => adapter.applyClaudeConfigDir(key, { isAfterLimit: true });
      const pick = (dir: string | null) => { picked = dir; };
      const remove = () => {
        pick(null);
        fs.rmSync(profile, { recursive: true });
        fs.mkdirSync(profile);
        fs.writeFileSync(path.join(profile, '.claude.json'), '{}');
        sessions.delete(slot);
      };
      const spawn: typeof adapter['spawnSession'] = async (_key, _workDir, id, options) => {
        assert.equal(id, conversation.sessionId);
        assert.equal(options.conversation, 'resumeOrRestart');
        launches.push(options.configDir);
        sessions.set(slot, createStreamSessionFixture({ ...conversation, configDir: options.configDir, model: options.model }));
      };
      return { adapter, sessions, slot, original, failure, launches, start, pick, remove, spawn };
    }

    it('retries the same conversation with the remaining account’s model even if the CLI recreated the folder', async () => {
      const { adapter, sessions, slot, launches, start, remove, spawn, failure } = setupRemoval();
      adapter['spawnSession'] = async (...args) => {
        await spawn(...args);
        if (launches.length === 1) {
          remove();
          throw failure;
        }
      };
      assert.equal(await start(), 'respawned');
      assert.deepEqual(launches, [profile, null]);
      assert.equal(adapter.getSessionClaudeConfigDir(key), null);
      assert.equal(sessions.get(slot)?.model, 'haiku');
    });

    it('keeps a /model pick when the first start fails before opening stdin and the old entry is still there', async () => {
      const { adapter, original, pick, spawn, sessions, slot } = setupRemoval();
      original.configDir = profile;
      let attempts = 0;
      adapter['spawnSession'] = async (...args) => {
        if (++attempts === 1) {
          fs.rmSync(profile, { recursive: true });
          pick(null);
          throw new ClaudeStartError('Settings file not found', null);
        }
        await spawn(...args);
      };
      await adapter.setModel(key, 'opus');
      assert.equal(attempts, 2);
      assert.equal(adapter.getSessionClaudeConfigDir(key), null);
      assert.equal(sessions.get(slot)?.model, 'opus');
    });

    for (const reason of ['intact projects', 'same account', 'another process', 'ordinary error', 'second failure'] as const) {
      it(`stops at the right failure: ${reason}`, async () => {
        const { adapter, sessions, slot, remove, pick, start, failure } = setupRemoval();
        const other = createStreamSessionFixture({ key, configDir: '/profiles/other' });
        const second = new ClaudeStartError('second start failed', null);
        const ordinary = new Error('not a start failure');
        let attempts = 0;
        adapter['spawnSession'] = async () => {
          if (++attempts > 1) throw second;
          if (reason === 'intact projects') {
            pick(null);
            sessions.delete(slot);
          } else {
            remove();
          }
          if (reason === 'same account') pick(profile);
          if (reason === 'another process') sessions.set(slot, other);
          throw reason === 'ordinary error' ? ordinary : failure;
        };
        const expected = reason === 'second failure' ? second : reason === 'ordinary error' ? ordinary : failure;
        await assert.rejects(start(), (error) => error === expected);
        assert.equal(attempts, reason === 'second failure' ? 2 : 1);
        assert.equal(adapter.checkIsRespawnPending(key), false);
        if (reason === 'another process') assert.equal(sessions.get(slot), other);
      });
    }

    it('keeps watches and a later account pick waiting through the retry', async () => {
      const { adapter, launches, pick, remove, spawn, start, failure } = setupRemoval();
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      adapter['spawnSession'] = async (...args) => {
        if (args[3].configDir === profile) {
          remove();
          throw failure;
        }
        if (args[3].configDir === null) await hold;
        await spawn(...args);
      };
      const move = start();
      await afterTimerTick();
      assert.equal(adapter.checkIsRespawnPending(key), true);
      pick('/profiles/c');
      let answered = false;
      const applied = adapter.applyClaudeConfigDir(key).finally(() => { answered = true; });
      await afterTimerTick();
      assert.equal(answered, false);
      release();
      assert.deepEqual(await Promise.all([move, applied]), ['respawned', 'respawned']);
      assert.deepEqual(launches, [null, '/profiles/c']);
      assert.equal(adapter.getSessionClaudeConfigDir(key), '/profiles/c');
      assert.equal(adapter.checkIsRespawnPending(key), false);
    });
  });

  it('a re-spawn that fails is the failure of the one who began it: the pick applies at the next start', async () => {
    const { adapter, pick, exit } = setupHeldRespawn();
    adapter['spawnSession'] = async () => { throw new Error('the CLI did not come up'); };
    const move = assert.rejects(adapter.applyClaudeConfigDir(key, { isAfterLimit: true }), /did not come up/);
    await afterTimerTick();
    pick('/profiles/c');
    const applied = adapter.applyClaudeConfigDir(key);
    exit();
    await move;
    assert.equal(await applied, 'inactive');
  });

  it('background work the first re-spawn ended is still told after a second one: the process between them had none', async () => {
    const adapter = new ClaudeJsonStreamAdapter();
    const createSession = () => createStreamSessionFixture({ key, workDir: '/tmp/jsonstream-account-work', sessionId: 'sess-acct' });
    const session = createSession();
    session.backgroundTasks = new Map([['task-1', 'long build']]);
    adapter['sessions'].set(keyToString(key), session);
    adapter['terminateSessionProcess'] = async () => {};
    adapter['spawnSession'] = async () => { adapter['sessions'].set(keyToString(key), createSession()); };
    await adapter['respawnWithChange'](session, { model: null, effort: null, configDir: '/profiles/b' });
    const second = adapter['sessions'].get(keyToString(key));
    assert.ok(second);
    await adapter['respawnWithChange'](second, { model: null, effort: null, configDir: '/profiles/c' });
    assert.deepEqual(adapter.takeLostWork(key)?.backgroundTasks, [{ taskId: 'task-1', description: 'long build' }]);
    assert.equal(adapter.takeLostWork(key), null, 'handed over once');
  });
});
