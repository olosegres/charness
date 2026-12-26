/**
 * @description The user-idle mark (plan `2026-12-14-account-load-and-context-caps`, C and D), through the REAL compaction module
 * (`connectors/telegram/commands/compaction.ts`) wired to the command harness (`commandModuleHarness.ts`) and a stub json-stream
 * adapter whose liveness, work and launch window the test sets. The owner's ask (2026-12-14): «faster compaction of the main charness
 * sessions after 30 minutes of inactivity (no new user messages) — configurable». Proven here, with the window cut to a fraction of a
 * second, and in fake time with the actual per-topic minutes and a reloaded store:
 *
 *   • the mark counts from a PERSON's message (`notePersonClock`): the agent's own turns after it — a worker's wake, a scheduled run —
 *     neither move it nor hold it back, and at the mark the idle, warm process is compacted once (the idle compaction's own notice),
 *     not stopped;
 *   • Off (`compaction.idleMinutes` 0) compacts nothing; a SLEEPING conversation is never woken for it;
 *   • a working process at the mark is left alone, and its turn end looks again and compacts;
 *   • a process launched under another window than the one in force is compacted below the growth threshold and then STOPPED —
 *     never while it works —, and one under the current window is not stopped.
 *
 * The decision's own branches are `compactOnIdle.test.ts`'s; the whole thing at process level — the json-stream backend, scheduled
 * wakes, an adopted process under the full window — is `userIdleCompactionE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { EventEmitter } from 'node:events';
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCompaction } from '../connectors/telegram/commands/compaction';
import { claudeJsonStreamAdapterName } from '../adapters/adapterNames';
import type { AgentAdapter, AgentSession, CompactionResult, PendingQuestionState } from '../types';
import { keyToString, type SessionKey } from '../sessionKey';
import type { BackgroundWorkSignal } from '../utils/workingSignals';
import { enDict } from '../i18n/en';
import { StateStore } from '../state';
import { getTestDataDir } from './testOwnedDirectory';
import { createCommandHarness, harnessGroup, harnessThreadId, type CommandHarness } from './commandModuleHarness';

const waitStepMs = 10;
const waitTimeoutMs = 10_000;
/** The user-idle window of the module under test (the setting's minutes replaced, as a flow's test timing replaces them). */
const userIdleWindowMs = 400;
/** The settle after a turn's end. */
const settleMs = 40;
/** How long the test lets the module sit when it expects nothing more: several windows. */
const quietMs = 3 * userIdleWindowMs;
/** The idle mark (55 min) stays far away: only the user-idle mark acts in this test. */
const idleMarkWindowMs = 60 * 60 * 1000;

const completedTurn = { isCompletedAgentTurn: true };
const key: SessionKey = { platform: 'telegram', space: harnessGroup.id.toString(), thread: harnessThreadId.toString() };
const idleNotice = enDict['compactOnIdle.notice'];

async function waitUntil(description: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + waitTimeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, waitStepMs));
  }
}

/** A json-stream conversation whose liveness, running turn, background work and launch window the test sets. */
class UserIdleStubAdapter extends EventEmitter implements AgentAdapter {
  readonly name = claudeJsonStreamAdapterName;
  readonly label = 'Stub';
  isActive = true;
  isBusy = false;
  backgroundSignals: BackgroundWorkSignal[] = [];
  isLaunchWindowStale = false;
  /** When each compaction ran, in ms since the epoch. */
  compactedAt: number[] = [];

  async startSession(): Promise<void> {}
  async resumeSession(): Promise<void> {}
  stopSession(): void {}
  async suspendSession(): Promise<void> {}
  checkIsActive(): boolean { return this.isActive; }
  checkIsBusy(): boolean { return this.isBusy; }
  getBackgroundWorkSignals(): BackgroundWorkSignal[] { return this.backgroundSignals; }
  checkIsLaunchWindowStale(): boolean { return this.isLaunchWindowStale; }
  sendInput(): void {}
  sendSignal(): void {}
  async getSessions(): Promise<AgentSession[]> { return []; }
  async compactContext(): Promise<CompactionResult> {
    this.compactedAt.push(Date.now());
    return { ok: true, preTokens: null, postTokens: null };
  }
}

describe('the user-idle mark: a live conversation is compacted N minutes after a PERSON\'s last message, through the compaction module', () => {
  let harness: CommandHarness;
  let adapter = new UserIdleStubAdapter();
  let isServed = true;
  let steps: string[] = [];
  const modules: Array<ReturnType<typeof createCompaction>> = [];
  const pendingQuestions = new Map<string, PendingQuestionState>();
  const originalLog = console.log;

  function createModule(isRealWindow = false, state = harness.state): ReturnType<typeof createCompaction> {
    const module = createCompaction({
      ...harness.core,
      compactSelfReviewFlagDirs: harness.compactSelfReviewFlagDirs,
      ...harness.compactionSettingsPorts,
      getState: () => state,
      checkIsGeneral: (topic) => topic.space !== key.space,
      userIdleWindowOverrideMs: isRealWindow ? null : userIdleWindowMs,
      userIdleSettleMs: settleMs,
      startTypingLoader: () => {},
      forwardPromptToAgent: async () => {},
      pendingQuestions,
      clearPendingQuestion: () => {},
      closeQuestionMessage: async () => true,
      setQuestionAsideAtIdle: async () => false,
      idleWindowMs: isRealWindow ? 55 * 60_000 : idleMarkWindowMs,
      checkIsLimitWaitArmed: () => false,
      checkIsTopicServed: () => isServed,
      surfaceOpenCodeSignInNeeded: async () => ({ isPosted: true, text: '' }),
      suspendThreadSession: async () => {
        steps.push('stop');
        adapter.isActive = false;
      },
      readSleepingContext: async () => null,
      checkIsPutToSleep: () => false,
      resumeSleepingSessionForCompaction: async () => {
        steps.push('resume');
        return false;
      },
      getThreadAdapter: () => adapter,
      deliverLabel: async () => null,
      resumeSleepingSessionForPrompt: async () => false,
      checkIsStarting: () => false,
      closeOrphanQuestionMessage: async () => true,
      notePersonActivity: () => {},
    });
    modules.push(module);
    return module;
  }

  /** A tool-only turn ended now — a worker's wake, a scheduled run: no person in it. The context grew enough. */
  function runAgentTurn(module: ReturnType<typeof createModule>): void {
    harness.state.noteCompactIdleContext(key, { lastContextTokens: 90_000, firstCallContextTokens: 40_000 });
    module.noteThreadTurnContext(key, completedTurn);
  }

  const countIdleNotices = (): number => harness.replies.filter((reply) => reply.text === idleNotice).length;

  before(async () => {
    harness = await createCommandHarness();
    // The setting is on (its minutes are replaced by the module's window); each test that wants it Off writes 0.
    harness.writeSettings({ compaction: { idleMinutes: 30 } });
    await harness.state.setAgent(key, { name: claudeJsonStreamAdapterName, claudeSessionId: 'session-user-idle' });
  });

  after(async () => {
    console.log = originalLog;
    await harness.stop();
  });

  afterEach(async () => {
    console.log = originalLog;
    for (const module of modules.splice(0)) module.clearThreadCompaction(key);
    await harness.state.clearCompactIdleTracking(key);
    harness.replies.length = 0;
    await harness.state.clearCompactionOverrides(key);
    // A native debounce handle must never be cleared inside the next mock clock (their timer IDs can overlap).
    await harness.state.flush();
    harness.writeSettings({ compaction: { idleMinutes: 30 } });
    steps = [];
    isServed = true;
  });

  for (const [minutes, general, expected] of [[15, 0, 15], [60, 30, 60], [120, 30, 120], [0, 15, 0], [null, 30, 30]] as const) {
    it(`a warm conversation after restart: topic ${minutes}, General ${general}, first compaction at ${expected || 'no timer'}`, async ({ mock }) => {
      const topic: SessionKey = minutes === null ? { platform: 'jira', space: 'TEST', thread: 'TEST-1' } : key;
      await harness.state.setAgent(topic, { name: claudeJsonStreamAdapterName, claudeSessionId: 'saved' });
      await harness.state.setCompactIdleMinutesOverride(topic, minutes);
      await harness.state.flush();
      const state = new StateStore(getTestDataDir());
      await state.init();
      // The init armed a real save timer, which the mock clock below cannot clear: it wrote this store's old state over the file half a
      // second later, in the middle of a following test's restart.
      await state.flush();
      harness.writeSettings({ compaction: { idleMinutes: general } });
      adapter = new UserIdleStubAdapter();
      const module = createModule(true, state);
      const start = Date.now();
      mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
      module.notePersonClock(topic);
      const minute = 60_000;
      for (let elapsed = 0; elapsed < (expected || 120); elapsed += 15) {
        module.noteThreadActivity(topic);
        state.noteCompactIdleTurnEnd(topic);
        state.noteCompactIdleContext(topic, { firstCallContextTokens: 10_000, lastContextTokens: 80_000 });
        mock.timers.tick(15 * minute - 1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(adapter.compactedAt, []);
        mock.timers.tick(1);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(adapter.compactedAt, expected ? [start + expected * minute] : []);
      module.clearThreadCompaction(topic);
      await state.flush();
    });
  }

  it('a quiet 120-minute topic compacts and sleeps at 55 minutes', async ({ mock }) => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    await harness.state.setCompactIdleMinutesOverride(key, 120);
    adapter = new UserIdleStubAdapter();
    const module = createModule(true);
    module.notePersonClock(key);
    module.noteThreadActivity(key);
    runAgentTurn(module);
    await new Promise<void>((resolve) => setImmediate(resolve));
    mock.timers.tick(55 * 60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(adapter.compactedAt.length, 1);
    assert.deepEqual(steps, ['stop']);
    await harness.state.flush();
  });

  for (const outcome of ['failed', 'manual recovery', 'success'] as const) {
    it(`a timer compaction (${outcome}) followed by restart and sleep explains only a failure`, async ({ mock }) => {
      mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
      adapter = new UserIdleStubAdapter();
      const compact = adapter.compactContext.bind(adapter);
      if (outcome !== 'success') adapter.compactContext = async () => ({ ok: false, error: 'test failure' });
      const module = createModule(true);
      module.notePersonClock(key);
      runAgentTurn(module);
      await new Promise<void>((resolve) => setImmediate(resolve));
      mock.timers.tick(30 * 60_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(harness.state.getCompactIdleTracking(key).lastCompactionAt > 0);
      if (outcome === 'manual recovery') {
        adapter.compactContext = compact;
        module.registerCompactionCommands();
        await harness.runCommand('compact');
      }
      module.clearThreadIdleWork(key);
      await harness.state.flush();
      const state = new StateStore(getTestDataDir());
      await state.init();
      const restarted = createModule(true, state);
      restarted.rearmThreadIdleTimer(key);
      mock.timers.tick(55 * 60_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(steps, ['stop']);
      const lines = harness.replies.filter(({ text }) => text.startsWith('💤'));
      assert.deepEqual(lines.map(({ text }) => text), outcome === 'failed' ? [enDict['compactOnIdle.uncompactedSleep.attemptFailed']] : []);
      await state.flush();
    });
  }

  it('a stale window stop explains a failed timer attempt immediately', async ({ mock }) => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    adapter = new UserIdleStubAdapter();
    adapter.isLaunchWindowStale = true;
    adapter.compactContext = async () => ({ ok: false, error: 'failed' });
    const module = createModule(true);
    module.notePersonClock(key);
    runAgentTurn(module);
    await new Promise<void>((resolve) => setImmediate(resolve));
    mock.timers.tick(30 * 60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(steps, ['stop']);
    assert.deepEqual(harness.replies.map(({ text }) => text), [enDict['compactOnIdle.uncompactedSleep.attemptFailed']]);
    await harness.state.flush();
  });

  it('old picker taps recheck a passed timer on shortening and reset; General timer edits preserve the cap stagger for own timers', async ({ mock }) => {
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const module = createModule(true);
    module.registerCompactionCallbacks();
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'settings');
    for (const data of ['coi_min_15', 'coi_same', 'coi_cap_400000', 'coi_cap_600000', 'coi_cap_200000']) {
      adapter = new UserIdleStubAdapter();
      const isCap = data.startsWith('coi_cap');
      await harness.state.clearCompactIdleTracking(key);
      await harness.state.setCompactIdleMinutesOverride(key, isCap ? 15 : 120);
      const hasOwnCap = data === 'coi_cap_600000';
      await harness.state.setCompactContextCapOverride(key, hasOwnCap ? 400_000 : null);
      module.notePersonClock(key);
      module.noteThreadActivity(key);
      harness.state.noteCompactIdleTurnEnd(key);
      harness.state.noteCompactIdleContext(key, { firstCallContextTokens: 10_000, lastContextTokens: isCap ? 11_000 : 90_000 });
      mock.timers.tick(31 * 60_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(adapter.compactedAt.length, 0);
      adapter.isBusy = data === 'coi_cap_200000';
      adapter.checkIsLaunchWindowStale = () => (harness.state.getCompactContextCapOverride(key) ??
        harness.compactionSettingsPorts.readCompactionSettings().contextCapTokens) !== (hasOwnCap ? 400_000 : null);
      if (isCap) await harness.asForeignChat(() => harness.tapButton(picker, data));
      else await harness.tapButton(picker, data);
      if (data === 'coi_cap_400000') {
        await harness.asForeignChat(() => harness.tapButton(picker, 'coi_min_60'));
        assert.equal(harness.compactionSettingsPorts.readCompactionSettings().idleMinutes, 60);
        assert.equal(module.getCompactionSettings(key).idleMinutes, 15);
      }
      mock.timers.tick(1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(adapter.compactedAt.length, isCap ? 0 : 1, data);
      mock.timers.tick(12 * 60_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(adapter.isActive, data !== 'coi_cap_400000', data);
      assert.equal(adapter.compactedAt.length, hasOwnCap || adapter.isBusy ? 0 : 1, data);
      module.clearThreadCompaction(key);
    }
    await harness.state.flush();
  });

  it('counts from the person\'s message, not from the agent\'s later turns: worker wakes going on past the mark do not hold it back — compacted at the mark, at most once per window, its notice posted, the process kept', async () => {
    adapter = new UserIdleStubAdapter();
    // The stamp of each compaction as the bot saved it — what «once per window» is measured on: the bot stamps a compaction right
    // before it calls the backend, so two calls may be a millisecond closer than their stamps.
    const compactionStamps: number[] = [];
    const recordCompaction = adapter.compactContext.bind(adapter);
    adapter.compactContext = async () => {
      compactionStamps.push(harness.state.getCompactIdleTracking(key).lastCompactionAt);
      return recordCompaction();
    };
    const module = createModule();
    console.log = () => {};
    const personAt = Date.now();
    module.notePersonClock(key);
    // Worker wakes keep the agent busy every quarter window for three windows: with a clock the agent's turns moved, the mark could
    // never come while they go on.
    const wakesUntil = personAt + 3 * userIdleWindowMs;
    while (Date.now() < wakesUntil) {
      runAgentTurn(module);
      await new Promise((resolve) => setTimeout(resolve, userIdleWindowMs / 4));
    }
    assert.ok(adapter.compactedAt.length >= 1, 'compacted while the wakes went on');
    assert.ok(adapter.compactedAt[0] >= personAt + userIdleWindowMs, 'not before the mark');
    assert.ok(adapter.compactedAt[0] < personAt + 2 * userIdleWindowMs, 'at the mark, though a wake came every quarter window');
    for (let index = 1; index < compactionStamps.length; index += 1) {
      assert.ok(compactionStamps[index] - compactionStamps[index - 1] >= userIdleWindowMs, `at most once per window: ${compactionStamps.join(', ')}`);
    }
    assert.ok(harness.state.getCompactIdleTracking(key).lastPersonActivityAt <= personAt + waitStepMs, 'the clock stayed the person\'s');
    await waitUntil('a notice per compaction', () => countIdleNotices() === adapter.compactedAt.length);
    assert.deepEqual(steps, [], 'the process is kept: only the idle mark stops it');
    assert.equal(adapter.isActive, true);
  });

  it('Off (0 minutes): nothing is compacted however long the person is away', async () => {
    harness.writeSettings({ compaction: { idleMinutes: 0 } });
    adapter = new UserIdleStubAdapter();
    const module = createModule();
    module.notePersonClock(key);
    runAgentTurn(module);
    await new Promise((resolve) => setTimeout(resolve, userIdleWindowMs + quietMs));
    assert.equal(adapter.compactedAt.length, 0);
  });

  it('a topic this instance does not serve: the mark does nothing', async () => {
    adapter = new UserIdleStubAdapter();
    const module = createModule();
    module.notePersonClock(key);
    runAgentTurn(module);
    isServed = false;
    await new Promise((resolve) => setTimeout(resolve, userIdleWindowMs + quietMs));
    assert.equal(adapter.compactedAt.length, 0);
    assert.deepEqual(steps, []);
  });

  it('a SLEEPING conversation is never woken for the mark: nothing compacts, nothing resumes', async () => {
    adapter = new UserIdleStubAdapter();
    const module = createModule();
    module.notePersonClock(key);
    runAgentTurn(module);
    adapter.isActive = false;
    await new Promise((resolve) => setTimeout(resolve, userIdleWindowMs + quietMs));
    assert.equal(adapter.compactedAt.length, 0);
    assert.deepEqual(steps, [], 'not resumed');
  });

  it('a process working at the mark is left alone; its turn\'s end looks again and compacts', async () => {
    adapter = new UserIdleStubAdapter();
    const module = createModule();
    console.log = () => {};
    module.notePersonClock(key);
    runAgentTurn(module);
    adapter.isBusy = true;
    await new Promise((resolve) => setTimeout(resolve, userIdleWindowMs + quietMs));
    assert.equal(adapter.compactedAt.length, 0, 'not while a turn runs');
    adapter.isBusy = false;
    runAgentTurn(module);
    await waitUntil('the compaction after the turn ended and settled', () => adapter.compactedAt.length === 1);
  });

  it('a process launched under another window than the one in force: compacted below the growth threshold, then STOPPED; under the current window it is not stopped', async () => {
    adapter = new UserIdleStubAdapter();
    adapter.isLaunchWindowStale = true;
    const module = createModule();
    console.log = () => {};
    module.notePersonClock(key);
    module.markThreadTurnProducedOutput(key);
    // It grew by 1 000 only: below the threshold, compacted all the same.
    harness.state.noteCompactIdleContext(key, { lastContextTokens: 41_000, firstCallContextTokens: 40_000 });
    module.noteThreadTurnContext(key, completedTurn);
    await waitUntil('the stop after the compaction', () => steps.includes('stop'));
    assert.equal(adapter.compactedAt.length, 1, 'compacted first');
    assert.deepEqual(steps, ['stop']);
  });

  it('a stale process that works when the mark has compacted it is kept: never stopped while it works', async () => {
    adapter = new UserIdleStubAdapter();
    adapter.isLaunchWindowStale = true;
    const originalCompact = adapter.compactContext.bind(adapter);
    // The agent's own background work starts while the compaction runs.
    adapter.compactContext = async () => {
      adapter.backgroundSignals = [{ kind: 'backgroundTasks', count: 1 }];
      return originalCompact();
    };
    const module = createModule();
    const logs: string[] = [];
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    module.notePersonClock(key);
    runAgentTurn(module);
    await waitUntil('the compaction', () => adapter.compactedAt.length === 1);
    await waitUntil('the log of the kept process', () => logs.some((line) => line.includes(`${keyToString(key)} process kept after the user-idle mark`)));
    assert.deepEqual(steps, [], 'not stopped');
  });
});
