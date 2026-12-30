/**
 * @description The API-error retry's lifecycle across a bot restart
 * (`apiRetryKick.ts`): a retry is armed and saved, its timer fires and the kick
 * posts its notice and hands over the "continue" nudge, the bot restarts and
 * restores what it saved. Run for a Telegram topic and for a Jira issue (their
 * kicks differ: the notices are Telegram-only, an issue's own session is resumed
 * first).
 *
 * The property: the saved record means "ARMED". A kick that has run its course —
 * the nudge delivered, no session to nudge, or a delivery that threw — leaves
 * nothing saved, so a restart (hot mode restarts on every code change) never fires
 * it again: no second "resuming" notice, no second nudge. A nudge that only waits in
 * the startup buffer behind another caller's session start has NOT run its course:
 * the buffer is in memory, so a restart loses it, and what a fresh spawn leaves in the
 * session log gives the boot recovery nothing to find — the saved record is what
 * fires it again. It goes when the buffer replays the nudge or drops it for good.
 *
 * Real timers, driven by node:test's mock clock; the world around the kick (the
 * session, the topic, the request ledger) is recorded fakes.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { keyFromString, keyToString, type SessionKey } from '../sessionKey';
import { StartupPromptBuffer } from '../startupPromptBuffer';
import { deliverPromptOrBuffer, type LatePromptOutcome } from '../utils/promptDelivery';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';
import {
  apiRetryCatchUpDelayMs,
  restoreApiRetryTimers,
  restoreFiredLimitProbes,
  retargetArmedLimitWait,
  runApiRetryKick,
  type ApiRetryEnsureOutcome,
  type ApiRetryKickDeps,
  type ApiRetryTimerEntry,
  type ApiRetryTopicNotice,
  type ResumeOnRungOutcome,
} from '../apiRetryKick';
import type { WakeSlotOutcome } from '../accountLoad/wakeQueue';
import type { ApiRetryState } from '../types';
import type { UsageLimitWait } from '../requests/limitWaitAnswer';
import { LimitWaitDecisions, limitDecisionWaitCapMs } from '../requests/limitWaitDecisions';
import type { FallbackChainEntry } from '../utils/fallbackChain';
import { maxTimeoutMs } from '../scheduler/engine';
import { resetBufferMs } from '../apiErrorRetry';
import { unservedTopicRecheckMs } from '../utils/topicIsolation';
import { TopicMoves, type TopicMove } from '../utils/topicMoves';

const topicKey: SessionKey = makeTelegramKey(-1001234567890, 42);
const issueKey: SessionKey = makeJiraKey('PROJ-7');
const otherTopicKey: SessionKey = makeTelegramKey(-1001234567890, 43);
const continueNudge = 'continue';
/** The request whose prompt a usage-limit resume carries, when the world has one untaken. */
const untakenRequestId = 'req_1';
const fireAtInThePast = 1_000;
/** When a wait the kick's move re-armed for the conversation's own account fires. */
const rearmedFireAt = 9_000_000;
const clockMs = 1_000_000;

/** The bot's side of the story: what is saved, what is armed, what was done. */
interface World {
  /** The saved twin (`state.json` `apiRetries`) — survives a "restart". */
  saved: Record<string, ApiRetryState>;
  /** The in-memory retry map and in-flight set — rebuilt by a "restart". */
  entries: Map<string, ApiRetryTimerEntry>;
  kicksInFlight: Set<string>;
  notices: Array<{ key: string; notice: ApiRetryTopicNotice }>;
  nudges: Array<{ key: string; text: string }>;
  /** The bot's startup buffer — in memory only, so a "restart" empties it. */
  startupBuffer: StartupPromptBuffer;
  continuations: Array<{ key: string; isCountersReset: boolean; carriedRequestIds: readonly string[] }>;
  /** The session steps in the order the kick took them. */
  sessionSteps: Array<'ensureSession'>;
  clears: string[];
  ensureOutcome: ApiRetryEnsureOutcome;
  /** Runs while the nudge is being handed over (a recurrence, a user message, a crash). */
  duringDelivery: (() => void) | null;
  deliveryError: Error | null;
  /** Where the bot's forward puts a prompt (`forwardPromptToAgent`): `noSession` = the session was gone after a restart's replay wait. */
  forwardOutcome: LatePromptOutcome;
  untakenRequestPrompt: string | undefined;
  kicks: Array<Promise<void>>;
  /** The rungs the kick moved a topic onto (`resumeOnRung`), and whether that switch took (it ends the retry itself). */
  resumes: Array<{ key: string; rung: FallbackChainEntry }>;
  resumeResult: ResumeOnRungOutcome;
  /** The saved fire times of limit probes (`state.json` `limitProbesFired`) — survive a "restart". */
  firedProbes: Record<string, number>;
  /** Whether the instance serves the conversations (a topic isolation keeps it out of one). */
  isServed: boolean;
}

let world: World;

function createKickDeps(): ApiRetryKickDeps {
  return {
    unservedTopicHold: { checkIsServed: () => world.isServed, fire: (key) => { world.kicks.push(runApiRetryKick(createKickDeps(), key)); } },
    entries: world.entries,
    kicksInFlight: world.kicksInFlight,
    now: () => clockMs,
    ensureSession: async () => {
      world.sessionSteps.push('ensureSession');
      return world.ensureOutcome;
    },
    postTopicNotice: (key, notice) => { world.notices.push({ key: keyToString(key), notice }); },
    getResumeMessage: () => world.untakenRequestPrompt === undefined
      ? { text: continueNudge, carriedRequestIds: [] }
      : { text: world.untakenRequestPrompt, carriedRequestIds: [untakenRequestId] },
    // The bot's own buffer-or-forward unit over a real startup buffer, so what the kick learns about a
    // buffered nudge is what the bot would tell it.
    deliverNudge: async (key, text, onBufferedSettled) => {
      world.duringDelivery?.();
      if (world.deliveryError) throw world.deliveryError;
      return deliverPromptOrBuffer(
        {
          startupBuffer: world.startupBuffer,
          forwardPrompt: async (target, prompt) => {
            if (world.forwardOutcome !== 'noSession') world.nudges.push({ key: keyToString(target), text: prompt });
            return world.forwardOutcome;
          },
          // The kick ensured the session before it delivers: a window still open buffers the nudge, else it is forwarded.
          checkIsSessionActive: () => true,
          wakeSession: async () => ({ isAwake: false, isFailureTold: false }),
          // A bot-made nudge is never refused: only a person's prompt is.
          checkIsRefusingMessages: () => false,
          reportNoSession: async () => {},
          reportRefused: async () => {},
          announceQueued: async () => {},
        },
        key,
        text,
        onBufferedSettled,
      );
    },
    trackContinuation: async (key, options) => { world.continuations.push({ key: keyToString(key), ...options }); },
    resumeOnRung: async (key, rung) => {
      world.resumes.push({ key: keyToString(key), rung });
      if (world.resumeResult === 'moved') {
        // `switchTopicToFallbackEntry` ends the retry (cancelApiRetry) and delivers its own continue prompt.
        world.entries.delete(keyToString(key));
        delete world.saved[keyToString(key)];
        world.nudges.push({ key: keyToString(key), text: 'bridge-or-continue-on-the-new-rung' });
      }
      if (world.resumeResult === 'waitingAgain') {
        // `rearmLimitWaitForOwnReset` arms a new wait: a new entry and its own saved record replace the fired one.
        const rearmed = { kind: 'usageLimit' as const, attempt: 1, fireAt: rearmedFireAt };
        world.entries.set(keyToString(key), { timer: null, attempt: 1, attemptsByKind: { usageLimit: 1 }, kind: 'usageLimit', firedAt: null, fireAt: rearmedFireAt });
        world.saved[keyToString(key)] = rearmed;
      }
      return world.resumeResult;
    },
    clearSavedRetry: (key) => {
      world.clears.push(keyToString(key));
      delete world.saved[keyToString(key)];
    },
    saveFiredLimitProbe: (key, firedAt) => { world.firedProbes[keyToString(key)] = firedAt; },
  };
}

/** What the bot does at boot: re-arm every saved record; a due timer runs the kick. */
function boot(options: { isServed?: (key: SessionKey) => boolean } = {}): number {
  world.entries = new Map();
  world.kicksInFlight = new Set();
  world.startupBuffer = new StartupPromptBuffer();
  return restoreApiRetryTimers(
    {
      entries: world.entries,
      now: () => clockMs,
      isServed: options.isServed ?? (() => true),
      fire: (key) => { world.kicks.push(runApiRetryKick(createKickDeps(), key)); },
    },
    { ...world.saved },
  );
}

/** The bot's forward to a conversation's live session, as far as the test sees it: the prompt lands in `nudges`. */
function forwardToSession(key: SessionKey): (text: string) => Promise<void> {
  return async (text) => { world.nudges.push({ key: keyToString(key), text }); };
}

/** Let every due timer fire and every kick run to its end. */
async function runDueTimers(): Promise<void> {
  mock.timers.tick(maxTimeoutMs);
  await Promise.all(world.kicks);
}

/** Let a kick go on as far as it can while what it waits for stands still. */
async function letPendingWorkRun(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
}

function saveRetry(key: SessionKey, record: Partial<ApiRetryState> = {}): void {
  world.saved[keyToString(key)] = { kind: 'usageLimit', attempt: 1, fireAt: fireAtInThePast, ...record };
}

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] });
  world = {
    saved: {},
    entries: new Map(),
    kicksInFlight: new Set(),
    notices: [],
    nudges: [],
    startupBuffer: new StartupPromptBuffer(),
    continuations: [],
    sessionSteps: [],
    clears: [],
    ensureOutcome: { ok: true },
    duringDelivery: null,
    deliveryError: null,
    forwardOutcome: 'forwarded',
    untakenRequestPrompt: undefined,
    kicks: [],
    resumes: [],
    resumeResult: 'moved',
    firedProbes: {},
    isServed: true,
  };
});

afterEach(() => {
  mock.timers.reset();
});

describe('a retry that falls due in a topic this instance does not serve now', () => {
  it('is held, still saved and armed; it resumes the work once the topic is served again', async () => {
    saveRetry(topicKey);
    world.isServed = false;
    boot();
    mock.timers.tick(apiRetryCatchUpDelayMs);
    mock.timers.tick(10 * unservedTopicRecheckMs);
    await Promise.all(world.kicks);
    assert.deepEqual([world.sessionSteps, world.nudges, world.notices, world.clears], [[], [], [], []], 'no session, no prompt, no notice');
    assert.ok(world.saved[keyToString(topicKey)], 'a restart would restore it');
    assert.notEqual(world.entries.get(keyToString(topicKey))?.timer, null, 'armed');

    world.isServed = true;
    mock.timers.tick(unservedTopicRecheckMs);
    await Promise.all(world.kicks);
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
    assert.deepEqual(world.saved, {});
  });
});

for (const [label, key] of [['a Telegram topic', topicKey], ['a Jira issue', issueKey]] as const) {
  const isTelegram = key === topicKey;
  const keyString = keyToString(key);

  describe(`${label}: a retry that fired is not fired again by a restart`, () => {
    it('delivered: one notice (a topic only), one nudge — and the restart that follows finds nothing armed', async () => {
      saveRetry(key);
      assert.equal(boot(), 1, 'the first boot re-arms the saved retry');
      await runDueTimers();

      assert.deepEqual(world.nudges, [{ key: keyString, text: continueNudge }]);
      assert.deepEqual(
        world.notices.map(({ notice }) => notice),
        isTelegram ? [{ kind: 'resuming', retryKind: 'usageLimit' }] : [],
        'a tracker issue has no topic to say it in (R6)',
      );
      // R26 for every platform (L-D4): the ONE ensure resumes a sleeping conversation by its id before it
      // would ever start fresh — a topic no longer gets a fresh session over its sleeping one.
      assert.deepEqual(world.sessionSteps, ['ensureSession'], 'one session step, for a topic as for an issue');

      // The bot restarts: what it saved is all it has.
      const rearmedAfterRestart = boot();
      await runDueTimers();
      assert.equal(world.nudges.length, 1, 'no second nudge');
      assert.equal(world.notices.length, isTelegram ? 1 : 0, 'no second notice');
      assert.equal(rearmedAfterRestart, 0, 'nothing armed after the restart');
      assert.deepEqual(world.saved, {});
    });

    it('buffered behind another caller\'s session start: the record stays, so a restart before the replay fires the retry again', async () => {
      saveRetry(key, { kind: 'transient', attempt: 2 });
      boot();
      world.startupBuffer.markStarting(keyString); // another caller's session start is under way
      await runDueTimers();

      assert.deepEqual(world.nudges, [], 'it waits in the startup buffer, not in the session');
      assert.equal(world.startupBuffer.checkIsStarting(keyString), true);
      assert.deepEqual(world.saved[keyString], { kind: 'transient', attempt: 2, fireAt: fireAtInThePast }, 'still armed: nothing has been delivered');
      assert.deepEqual(world.clears, []);

      // The bot restarts mid-start: the buffer is in memory, the nudge is gone, and the new session's log holds no
      // error for the boot recovery to find — the saved record is all that is left to resume from.
      const rearmedAfterRestart = boot();
      assert.equal(rearmedAfterRestart, 1, 'the restored retry is armed again');
      await runDueTimers();

      assert.deepEqual(world.nudges, [{ key: keyString, text: continueNudge }], 'the nudge reaches the session the restart brought up');
      assert.deepEqual(world.saved, {}, 'and now it has run its course');
      assert.equal(
        world.notices.filter(({ notice }) => notice.kind === 'resuming').length,
        isTelegram ? 2 : 0,
        'the price of firing again: a topic reads "resuming" once per fire',
      );
    });

    it('buffered, then replayed: the record goes with the replay — a restart after it fires nothing', async () => {
      saveRetry(key);
      boot();
      world.startupBuffer.markStarting(keyString); // another caller's session start is under way
      await runDueTimers();
      assert.equal(keyString in world.saved, true, 'kept while the nudge waits');

      await world.startupBuffer.replayPrompts(keyString, { isSessionActive: true, forward: forwardToSession(key) });
      assert.deepEqual(world.nudges, [{ key: keyString, text: continueNudge }]);
      assert.deepEqual(world.saved, {}, 'cleared once the buffer handed the nudge to the session');
      assert.deepEqual(world.clears, [keyString], 'cleared exactly once');

      assert.equal(boot(), 0, 'nothing is armed after the restart');
      await runDueTimers();
      assert.equal(world.nudges.length, 1, 'no second nudge');
      assert.equal(world.notices.length, isTelegram ? 1 : 0, 'no second notice');
    });

    it('buffered, then the replay\'s forward throws: still spent — nobody re-delivers it, and a restart would not fix what threw', async () => {
      saveRetry(key);
      boot();
      world.startupBuffer.markStarting(keyString); // another caller's session start is under way
      await runDueTimers();
      const logged = mock.method(console, 'error', () => {});
      try {
        await world.startupBuffer.replayPrompts(keyString, {
          isSessionActive: true,
          forward: async () => { throw new Error('adapter went away'); },
        });
      } finally {
        logged.mock.restore();
      }
      assert.deepEqual(world.saved, {});
      assert.equal(boot(), 0);
    });

    it('buffered, then the start fails: the nudge is dropped for good, so the retry is spent and a restart does not fire it', async () => {
      saveRetry(key);
      boot();
      world.startupBuffer.markStarting(keyString); // another caller's session start is under way
      await runDueTimers();
      assert.equal(keyString in world.saved, true);

      const warned = mock.method(console, 'warn', () => {});
      try {
        world.startupBuffer.discardPrompts(keyString);
        assert.equal(warned.mock.calls.length, 1, 'one line says the retry was spent without reaching a session');
      } finally {
        warned.mock.restore();
      }
      assert.deepEqual(world.saved, {}, 'the starter reported the failed start; the open request is left to the wake-up engine');
      assert.deepEqual(world.nudges, []);

      assert.equal(boot(), 0);
    });

    it('a buffered nudge\'s continuation is tracked — and a limit\'s counters reset — only at its replay, never before it reached a session (review 20 #1)', async () => {
      saveRetry(key);
      boot();
      world.startupBuffer.markStarting(keyString); // another caller's session start is under way
      await runDueTimers();
      assert.deepEqual(world.continuations, [], 'waiting in the buffer: no turn started yet, nothing watched or reset');

      await world.startupBuffer.replayPrompts(keyString, { isSessionActive: true, forward: forwardToSession(key) });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(world.nudges.length, 1);
      assert.deepEqual(world.continuations, [{ key: keyString, isCountersReset: true, carriedRequestIds: [] }], 'tracked once the nudge was written');
    });

    it('a buffered nudge the window drops tracks, resets and lifts nothing: no watch waits for a turn that never comes (review 20 #1)', async () => {
      saveRetry(key);
      boot();
      world.startupBuffer.markStarting(keyString);
      await runDueTimers();
      const warned = mock.method(console, 'warn', () => {});
      try {
        world.startupBuffer.discardPrompts(keyString);
      } finally {
        warned.mock.restore();
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(world.continuations, []);
      assert.deepEqual(world.saved, {}, 'the retry is spent');
    });

    it('buffered, then drained into a session that is not active: dropped for good, the record goes', async () => {
      saveRetry(key);
      boot();
      world.startupBuffer.markStarting(keyString); // another caller's session start is under way
      await runDueTimers();

      const warned = mock.method(console, 'warn', () => {});
      try {
        await world.startupBuffer.replayPrompts(keyString, { isSessionActive: false, forward: forwardToSession(key) });
      } finally {
        warned.mock.restore();
      }
      assert.deepEqual(world.nudges, [], 'nothing was forwarded to a dead session');
      assert.deepEqual(world.saved, {});
    });

    for (const [settleLabel, settle] of [
      ['replayed', () => world.startupBuffer.replayPrompts(keyString, { isSessionActive: true, forward: forwardToSession(key) })],
      ['dropped', async () => { world.startupBuffer.discardPrompts(keyString); }],
    ] as const) {
      it(`a recurrence armed while the nudge waits keeps ITS saved record when the old nudge is ${settleLabel}`, async () => {
        saveRetry(key, { attempt: 1 });
        boot();
        world.startupBuffer.markStarting(keyString); // another caller's session start is under way
        await runDueTimers();

        // The nudge waits; the next error arms attempt 2 — a NEW entry and its own saved record.
        const newer: ApiRetryTimerEntry = { timer: setTimeout(() => {}, 60_000), attempt: 2, attemptsByKind: { usageLimit: 2 }, kind: 'usageLimit', firedAt: null, fireAt: clockMs + 60_000 };
        world.entries.set(keyString, newer);
        world.saved[keyString] = { kind: 'usageLimit', attempt: 2, fireAt: newer.fireAt };

        const warned = mock.method(console, 'warn', () => {});
        try {
          await settle();
        } finally {
          warned.mock.restore();
        }
        assert.deepEqual(world.saved[keyString], { kind: 'usageLimit', attempt: 2, fireAt: clockMs + 60_000 }, 'the older nudge settling must not undo it');
        assert.equal(world.entries.get(keyString), newer);
        assert.deepEqual(world.clears, []);
      });
    }

    it('buffered, then the retry is cancelled (a user message, /new): the settling nudge clears nothing — the cancel already did', async () => {
      saveRetry(key);
      boot();
      world.startupBuffer.markStarting(keyString); // another caller's session start is under way
      await runDueTimers();

      // What `cancelApiRetry` does: the entry and the saved record go together.
      world.entries.delete(keyString);
      delete world.saved[keyString];
      await world.startupBuffer.replayPrompts(keyString, { isSessionActive: true, forward: forwardToSession(key) });
      assert.deepEqual(world.clears, [], 'no second clear for a retry that no longer exists');
    });

    it('no session to resume: nothing forwarded, the topic told once why, and a restart does not try (or tell) again', async () => {
      world.ensureOutcome = { ok: false, reason: 'start-failed', message: 'could not start' };
      saveRetry(key);
      boot();
      await runDueTimers();

      assert.deepEqual(world.nudges, [], 'a forward would hit a dead adapter');
      assert.deepEqual(world.continuations, [], 'no turn was started to watch');
      assert.deepEqual(
        world.notices.map(({ notice }) => notice),
        isTelegram ? [{ kind: 'noSession', message: 'could not start' }] : [],
      );

      const rearmedAfterRestart = boot();
      await runDueTimers();
      assert.equal(world.notices.length, isTelegram ? 1 : 0, 'the reason is not posted again');
      assert.deepEqual(world.nudges, []);
      assert.equal(rearmedAfterRestart, 0);
    });

    it('the forward found no session (it waited for a restart\'s replay): no turn is watched, and the spent retry is not fired again', async () => {
      world.forwardOutcome = 'noSession';
      const logged = mock.method(console, 'warn', () => {});
      try {
        saveRetry(key);
        boot();
        await runDueTimers();
        assert.equal(logged.mock.calls.filter((call) => String(call.arguments[0]).includes('no session was left to take it')).length, 1, 'the dead end is logged once');
      } finally {
        logged.mock.restore();
      }

      assert.deepEqual(world.nudges, [], 'nothing reached an agent');
      assert.deepEqual(world.notices, [], 'and the topic is not told the work resumed: the person already heard "no session", a pinned «resuming» above it would be a lie');
      assert.deepEqual(world.continuations, [], 'a turn that never started is not watched, or the wake-up engine would prod the agent for it');
      assert.equal(boot(), 0, 'the retry is spent: a restart arms nothing');
    });

    it('the delivery threw: the kick is spent too, so the restart does not repeat it', async () => {
      world.deliveryError = new Error('adapter went away');
      const logged = mock.method(console, 'error', () => {});
      try {
        saveRetry(key);
        boot();
        await runDueTimers();
        assert.equal(logged.mock.calls.length, 1, 'the failure is logged, not thrown into the timer');
      } finally {
        logged.mock.restore();
      }

      assert.equal(boot(), 0, 'nothing is armed after the restart');
      await runDueTimers();
      assert.equal(world.nudges.length, 0, 'and nothing is nudged');
    });

    it('while it runs the retry is in flight; afterwards it is released and the fired entry stays for the recurrence grace window', async () => {
      saveRetry(key);
      boot();
      let wasInFlight = false;
      world.duringDelivery = () => { wasInFlight = world.kicksInFlight.has(keyString); };
      await runDueTimers();

      assert.equal(wasInFlight, true);
      assert.equal(world.kicksInFlight.has(keyString), false);
      const fired = world.entries.get(keyString);
      assert.equal(fired?.timer, null, 'no longer armed');
      assert.equal(fired?.firedAt, clockMs, 'a recurrence within the grace window escalates the attempt');
    });

    it('a recurrence armed while the nudge is handed over keeps ITS saved record — the old kick must not clear it', async () => {
      saveRetry(key, { attempt: 1 });
      boot();
      world.duringDelivery = () => {
        // The agent answered the nudge with the limit again: the bot armed attempt 2 — a NEW entry and a saved record.
        const newer: ApiRetryTimerEntry = { timer: setTimeout(() => {}, 60_000), attempt: 2, attemptsByKind: { usageLimit: 2 }, kind: 'usageLimit', firedAt: null, fireAt: clockMs + 60_000 };
        world.entries.set(keyString, newer);
        world.saved[keyString] = { kind: 'usageLimit', attempt: 2, fireAt: newer.fireAt };
      };
      mock.timers.tick(apiRetryCatchUpDelayMs);
      await Promise.all(world.kicks);

      assert.deepEqual(world.saved[keyString], { kind: 'usageLimit', attempt: 2, fireAt: clockMs + 60_000 });
      assert.equal(world.entries.get(keyString)?.attempt, 2);
    });

    it('the nudge carries the open request\'s own prompt when the agent never took it in, and the continuation watch says so (R21)', async () => {
      world.untakenRequestPrompt = '[Request req_1] the whole task';
      saveRetry(key);
      boot();
      await runDueTimers();

      assert.deepEqual(world.nudges, [{ key: keyString, text: '[Request req_1] the whole task' }]);
      assert.deepEqual(world.continuations, [{ key: keyString, isCountersReset: true, carriedRequestIds: [untakenRequestId] }], 'the request it carries, named as it was built');
    });

    it('a transient retry does not restart the wake-up counters; a limit wait does', async () => {
      saveRetry(key, { kind: 'transient' });
      boot();
      await runDueTimers();
      assert.deepEqual(world.continuations, [{ key: keyString, isCountersReset: false, carriedRequestIds: [] }]);
      assert.deepEqual(
        world.notices.map(({ notice }) => notice),
        isTelegram ? [{ kind: 'resuming', retryKind: 'transient' }] : [],
      );
    });
  });
}

describe('restoring the saved retries at boot', () => {
  it('re-arms each record at its own time: a future one when it is due, a past one after the catch-up delay', async () => {
    saveRetry(topicKey, { fireAt: clockMs + 60_000 });
    saveRetry(issueKey, { fireAt: fireAtInThePast });
    assert.equal(boot(), 2);

    mock.timers.tick(apiRetryCatchUpDelayMs - 1);
    assert.equal(world.kicks.length, 0, 'not in the adopt tick: a freshly adopted pane may still be repainting');
    mock.timers.tick(1);
    await Promise.all(world.kicks);
    assert.deepEqual(world.nudges.map(({ key }) => key), [keyToString(issueKey)], 'only the past one has fired');

    mock.timers.tick(60_000);
    await Promise.all(world.kicks);
    assert.deepEqual(world.nudges.map(({ key }) => key), [keyToString(issueKey), keyToString(topicKey)]);
  });

  it('a retry of a platform this instance does not serve is neither armed nor dropped (R10)', () => {
    saveRetry(topicKey);
    saveRetry(issueKey);
    assert.equal(boot({ isServed: (key) => key.platform === 'telegram' }), 1);

    assert.deepEqual([...world.entries.keys()], [keyToString(topicKey)]);
    assert.deepEqual(Object.keys(world.saved).sort(), [keyToString(issueKey), keyToString(topicKey)].sort(), 'the other instance\'s record stays');
  });

  it('a corrupt key is skipped; the boot goes on', () => {
    world.saved['not a key'] = { kind: 'transient', attempt: 1, fireAt: fireAtInThePast };
    saveRetry(topicKey);
    assert.throws(() => keyFromString('not a key'), 'the key really is unreadable');
    assert.equal(boot(), 1);
  });

  it('the probe of an unconfirmed limit stays a probe across a restart, so the repeat right after it is recognised', () => {
    saveRetry(topicKey, { isLimitProbe: true });
    saveRetry(otherTopicKey);
    boot();
    assert.equal(world.entries.get(keyToString(topicKey))?.isLimitProbe, true, 'restored as a probe');
    assert.equal(world.entries.get(keyToString(otherTopicKey))?.isLimitProbe, undefined, 'a plain retry is no probe');
  });

  it('a wait longer than the longest timer is clamped to it (a longer delay would fire at once)', () => {
    saveRetry(topicKey, { fireAt: clockMs + 10 * maxTimeoutMs });
    boot();
    mock.timers.tick(maxTimeoutMs - 1);
    assert.equal(world.kicks.length, 0);
    mock.timers.tick(1);
    assert.equal(world.kicks.length, 1, 'it fires at the clamp');
  });
});

describe('a conversation-tail retry (the provider refused a history ending on the model\'s turn)', () => {
  it('sends the "continue" nudge and posts no "resuming" line: its "continuing…" notice went out a moment before', async () => {
    saveRetry(topicKey, { kind: 'conversationTail' });
    boot();
    await runDueTimers();
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
    assert.deepEqual(world.notices, []);
  });
});

describe('a limit probe that fired is remembered across a restart', () => {
  const graceMs = 2 * 60_000;
  /** What the bot does at boot BEFORE the sessions reattach: put back the probes that fired just before it. */
  function restoreFiredProbes(options: { isServed?: (key: SessionKey) => boolean } = {}): { restored: number; dropped: string[] } {
    world.entries = new Map();
    const dropped: string[] = [];
    const restored = restoreFiredLimitProbes(
      { entries: world.entries, now: () => clockMs, isServed: options.isServed ?? (() => true), dropRecord: (key) => { dropped.push(keyToString(key)); } },
      { ...world.firedProbes },
      graceMs,
    );
    return { restored, dropped };
  }

  it('the kick of a probe saves when it fired; the kick of any other retry saves nothing', async () => {
    saveRetry(topicKey, { kind: 'transient', isLimitProbe: true });
    saveRetry(otherTopicKey, { kind: 'transient' });
    boot();
    await runDueTimers();
    assert.deepEqual(world.firedProbes, { [keyToString(topicKey)]: clockMs });
    assert.deepEqual(world.saved, {}, 'the saved record still goes: it means armed');
  });

  it('a probe that fired within the grace window comes back as the kick left it: fired, no timer, still a probe', () => {
    world.firedProbes[keyToString(topicKey)] = clockMs - graceMs;
    assert.deepEqual(restoreFiredProbes(), { restored: 1, dropped: [] });
    assert.deepEqual(world.entries.get(keyToString(topicKey)), { timer: null, attempt: 1, attemptsByKind: { transient: 1 }, kind: 'transient', firedAt: clockMs - graceMs, fireAt: clockMs - graceMs, isLimitProbe: true });
  });

  it('an older one, a future one or a malformed one is dropped, not restored', () => {
    world.firedProbes[keyToString(topicKey)] = clockMs - graceMs - 1;
    world.firedProbes[keyToString(otherTopicKey)] = clockMs + 1;
    world.firedProbes[keyToString(issueKey)] = Number.NaN;
    const { restored, dropped } = restoreFiredProbes();
    assert.equal(restored, 0);
    assert.deepEqual(dropped.sort(), [keyToString(topicKey), keyToString(otherTopicKey), keyToString(issueKey)].sort());
    assert.equal(world.entries.size, 0);
  });

  it('a thread with an entry already keeps it; another platform\'s probe is neither restored nor dropped; a corrupt key is skipped', () => {
    world.firedProbes = { [keyToString(topicKey)]: clockMs, [keyToString(otherTopicKey)]: clockMs, [keyToString(issueKey)]: clockMs, 'not a key': clockMs };
    world.entries = new Map();
    const existing: ApiRetryTimerEntry = { timer: null, attempt: 2, attemptsByKind: { usageLimit: 2 }, kind: 'usageLimit', firedAt: null, fireAt: clockMs };
    world.entries.set(keyToString(otherTopicKey), existing);
    const dropped: string[] = [];
    const restored = restoreFiredLimitProbes(
      { entries: world.entries, now: () => clockMs, isServed: (key) => key.platform === 'telegram', dropRecord: (key) => { dropped.push(keyToString(key)); } },
      { ...world.firedProbes },
      graceMs,
    );
    assert.equal(restored, 1);
    assert.equal(world.entries.get(keyToString(topicKey))?.isLimitProbe, true);
    assert.equal(world.entries.get(keyToString(otherTopicKey)), existing, 'not overwritten');
    assert.equal(world.entries.has(keyToString(issueKey)), false);
    assert.deepEqual(dropped, []);
  });
});

describe('the bot wires the kick and the restore, and keeps the saved record meaning "armed"', () => {
  const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
  const kickSource = fs.readFileSync(path.join(__dirname, '..', 'apiRetryKick.ts'), 'utf8');
  const getFunction = (header: string): string => {
    const start = botSource.indexOf(header);
    assert.ok(start >= 0, header);
    return botSource.slice(start, botSource.indexOf('\n}\n', start));
  };
  const kickPorts = ((): string => {
    const start = botSource.indexOf('const apiRetryKickDeps: ApiRetryKickDeps<TopicMove<SharedMoveState>> = {');
    assert.ok(start >= 0);
    return botSource.slice(start, botSource.indexOf('\n};\n', start));
  })();

  it('a due timer runs the kick under the thread\'s locale, on the bot\'s own retry map and in-flight set', () => {
    const fireApiRetrySource = getFunction('async function fireApiRetry(');
    assert.ok(fireApiRetrySource.includes('return await withThreadLocale(key, () => runApiRetryKick(apiRetryKickDeps, key));'));
    // The status mark asks again once the kick is over: the fired timer's entry stays in the map, the wait is not armed any more.
    assert.ok(/finally \{[^}]*topicIndicator\.requestRefresh\(key\);/.test(fireApiRetrySource));
    assert.ok(kickPorts.includes('entries: apiRetryTimers,') && kickPorts.includes('kicksInFlight: apiRetryKicksInFlight,'));
    // The wake-up probe reads the same two: a retry armed or being kicked is not a turn end.
    assert.ok(botSource.includes('getApiRetryTimer: (keyString) => apiRetryTimers.get(keyString)?.timer,'));
    assert.ok(botSource.includes('checkIsRetryKickInFlight: (keyString) => apiRetryKicksInFlight.has(keyString),'));
  });

  it('the kick waits for the pause of the conversation it is about to resume', () => {
    assert.match(kickPorts, /\n {2}awaitPauseLifted: async \(key\) => \{\n\s*await taskPause\?\.awaitPauseLifted\(key\);\n\s*await openCodeHold\.waitUntilOpen\(key\);\n\s*\},/);
  });

  it('the session is the thread\'s own for EVERY platform (R26, L-D4): the ensure resumes a sleeping session, no separate resume port', () => {
    assert.ok(!kickPorts.includes('resumeOwnSession'), 'the tracker-only resume port is gone');
    assert.ok(kickPorts.includes('ensureSession: (key) => ensureAgentSession(key),'));
    assert.ok(!kickSource.includes('checkIsTelegramKey(key)) await deps.resumeOwnSession'), 'no Telegram exemption from the resume');
    // One transition per key (L3): the ensure queues itself, and its body acts on the resume plan.
    assert.ok(getFunction('async function ensureAgentSession(').includes('sessionTransitions.run(keyToString(key), () => ensureAgentSessionNow(key, options))'));
    const ensure = getFunction('async function bringAgentSessionUp(');
    assert.ok(ensure.includes("case 'resume': {") && ensure.includes('await resumeSleepingSession(key, plan.sessionId)'), 'the ensure acts on the resume plan');
  });

  it('a voice prompt wakes a sleeping conversation through the same ensure as a typed one (L-D4): woken, never replaced by a fresh start', () => {
    const voiceJob = getFunction('async function processVoiceJob(');
    assert.ok(voiceJob.includes('const wake = await resumeSleepingSessionForPrompt(key, arrival);'), 'the voice path wakes it through the shared helper');
    assert.ok(getFunction('async function wakeSleepingSessionForPrompt(').includes("return origin === 'person' ? ensureAgentSessionForWordsNow(key) : ensureAgentSessionNow(key, {});"), 'which asks the ensure, inside the conversation\'s queue (review 25 #2)');
    assert.ok(!voiceJob.includes('startAgentSession('), 'no direct fresh start over a sleeping session');
    assert.ok(voiceJob.includes('await deliverActivePrompt(key, getThreadAdapter(key), transcript'), 'the adapter is read after the wake');
  });

  it('what it hands over is the nudge, or the open request\'s prompt the agent never took in — only for a limit wait (R21)', () => {
    assert.match(kickPorts, /getResumeMessage: \(key, retryKind\) => getLimitResumeMessage\(\{\n\s*continueNudge: t\('apiRetry\.continueNudge'\),\n\s*untakenRequestPrompts: retryKind === 'usageLimit'\n\s*\? getRequestPromptsToPostAgain\(key\)\n\s*: undefined,\n\s*\}\),/);
    // A prompt the backend still holds goes out with the nudge: posted again beside it, it would run twice. A backend that cannot say holds none.
    const promptsToPostAgain = getFunction('function getRequestPromptsToPostAgain(');
    assert.ok(promptsToPostAgain.includes('const openRequests = requestLimitWaitAnswerDeps?.ledger.listOpenRequestsOf(key) ?? [];'));
    assert.ok(promptsToPostAgain.includes('return getPromptsNotTakenIn(openRequests.filter((request) => adapter.checkIsInputKept?.(key, request.id) !== true && !keptForOpenCode.includes(request.id)));'));
    const resumeMessage = getFunction('function buildLimitResumeMessage(');
    assert.ok(resumeMessage.includes("return getLimitResumeMessage({ continueNudge: t('apiRetry.continueNudge'), untakenRequestPrompts: getRequestPromptsToPostAgain(key) });"));
    assert.ok(getFunction('async function releaseAccountWait(').includes('getFirstPrompt: () => buildLimitResumeMessage(key)'), 'so does the end of an account wait');
    // The move to another account hands over the same, unless it ends a wait for a sign-in that refused no turn: the held messages alone.
    const move = getFunction('async function switchTopicToFallbackEntryNow(');
    assert.ok(move.includes('if (signInWait === null) return buildLimitResumeMessage(key);'), 'so does the move to another account');
    assert.ok(move.includes("return openCodeSignInWaits.endSame(key, signInWait, 'goingOn') ? getPromptAfterSignIn(key, signInWait) : null;"));
    assert.ok(getFunction('function getPromptAfterSignIn(').includes('if (wait.isTurnRefused) return buildLimitResumeMessage(key);'));
    assert.ok(kickPorts.includes('await requestWakeUpEngine?.trackContinuationTurn(key, options);'));
  });

  it('it reaches a session another start has under way through the startup buffer, never straight to the adapter', () => {
    assert.match(kickPorts, /deliverNudge: \(key, text, onBufferedSettled, move\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(move !== undefined\) move\.shared\.interruption = undefined;\n\s*return deliverPromptOrBuffer\(key, text, onBufferedSettled\);\n\s*\},/, 'routed at its write: no window read before an await');
    assert.doesNotMatch(kickPorts, /forwardPromptToAgent\(/, 'a direct forward hits an adapter that is not there yet');
    // The buffer-or-forward unit the whole bot shares: buffered text replays in order once the start finishes.
    assert.ok(getFunction('function deliverPromptOrBuffer(').includes('return deliverPromptWithDeps(promptDeliveryDeps, key, promptText, onBufferedSettled, options);'));
    // A nudge is no person's message: its forward waits for the write (no `isPersonInput` from the kick's port).
    assert.match(botSource, /startupBuffer: startupPromptBuffer,\n\s*forwardPrompt: \(key, text, options\) => forwardPromptToAgent\(key, getThreadAdapter\(key\), text, undefined, \{ isPersonInput: options\.isPersonInput, isMidTurnAnswerWatched: options\.isMidTurnAnswerWatched, isAccountsNoteCarrier: options\.isAccountsNoteCarrier, lostWorkTelling: options\.lostWorkTelling, waitBeforeRoute: options\.waitBeforeRoute, shellInput: options\.shellInput, arrival: options\.arrival, keptPrompt: options\.keptPrompt \}\),/);
  });

  it('both ways out of a startup window settle what it held: the replay on a started session, the discard on a failed start', () => {
    // The kick keeps the saved record while its nudge waits in the buffer; only these two can end that wait.
    const replay = getFunction('async function replayBufferedPrompts(');
    // A prompt a task pause holds at the replay is kept for the resume (S4b): settled as replayed, never lost with the window.
    assert.match(replay, /await startupPromptBuffer\.replayPrompts\(keyToString\(key\), \{\n\s*isSessionActive,\n\s*forward: async \(prompt, options\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(options\.isPauseResume !== true && taskPause\?\.checkIsHolding\(key\) === true && limitHeldPrompts\.holdPrompt\(key, prompt, undefined, \{ kind: 'prompt' \}\)\) \{\n\s*console\.log\([^\n]*\n\s*return;\n\s*\}\n(?:\s*\/\/[^\n]*\n)*\s*if \(checkHasTopicSwitched\(key, options\.arrival\)\) throw new Error\(noSessionForPostError\);\n\s*const outcome = await forwardPromptToAgent\(key, adapter, prompt, undefined, options\);\n(?:\s*\/\/[^\n]*\n)*\s*if \(outcome === 'noSession'\) throw new Error\(noSessionForPostError\);\n\s*\},\n\s*afterReplay: async \(\) => \{/);
    assert.match(getFunction('async function startAgentSession('), /startupPromptBuffer\.discardPrompts\(kStr\);/);
    assert.doesNotMatch(botSource, /startupPromptBuffer\s*\.drainPrompts\(/, 'a drain that settles nothing would leave a waiting nudge waiting for good');
  });

  it('a topic gets the reason or the "resuming" notice (pinned for a limit wait, a plain line for a transient retry)', () => {
    assert.match(kickPorts, /postTopicNotice: \(key, notice\) => \{\n\s*if \(notice\.kind === 'noSession'\) void replyToThread\(key, notice\.message\);\n\s*else if \(notice\.retryKind === 'usageLimit'\) void surfaceLimitResumedNotice\(key\);\n\s*else void replyToThread\(key, t\('apiRetry\.resuming'\)\);\n\s*\},/);
  });

  it('the kick has no way to close the open request or release what a wait held: it only logs and returns', () => {
    assert.doesNotMatch(kickSource, /closeRequest|cancelConversation|cancelApiRetry|limitHeld/);
  });

  it('every path that arms a retry saves it, and every path that stops it being armed clears the saved record', () => {
    const handle = getFunction('function handleApiError(');
    // Arm: one helper (the limit / transient path and the unconfirmed-limit probe use it), saved before the timer and the entry exist.
    const arm = getFunction('function armApiRetryTimer(');
    // A wait aimed at another rung (a used-up balance waiting for a subscription's reset) carries that rung in the same save.
    const save = arm.indexOf('.setApiRetry(key, { kind: arming.kind, attempt: arming.attempt, fireAt: arming.fireAt, ...(arming.isLimitProbe ? { isLimitProbe: true } : {}), ...(arming.resumeOn ? { resumeOn: arming.resumeOn } : {}) })');
    const entry = arm.indexOf('apiRetryTimers.set(keyToString(key), {');
    assert.ok(save > 0 && entry > save, 'arm: the saved twin is written with the entry');
    assert.ok(handle.includes('armApiRetryTimer(key, { kind: cls.kind, attempt: action.attempt, fireAt: action.fireAt'), 'the error path arms through it');
    assert.ok(getFunction('function handleUnconfirmedLimit(').includes('armApiRetryTimer(key, {'), 'the probe arms through it');
    // Give up: the saved record and the entry go together.
    assert.ok(handle.includes('clearSavedApiRetry(key);\n    apiRetryTimers.delete(k);'), 'give up');
    // Cancel (a user message, a teardown).
    assert.ok(getFunction('function cancelApiRetry(').includes('apiRetryTimers.delete(k);\n  if (!openCodeAccountRemovals.checkIsCutWorkKept(key)) clearSavedApiRetry(key);'), 'cancel: all but the work a removal has cut');
    // The kick that ran its course.
    assert.ok(kickPorts.includes('clearSavedRetry: clearSavedApiRetry,'), 'a kick that ran its course');
    // One place talks to the store.
    assert.ok(getFunction('function clearSavedApiRetry(').includes('state.clearApiRetry(key)'));
    assert.equal(botSource.match(/state\.clearApiRetry\(/g)?.length, 1, 'the only clear of the saved record');
    // Three writers: the arm, the re-target of a wait onto the rung that resets first (which keeps the target in the record), and the
    // removal of an OpenCode account, for the work it cuts: only a bot that dies during the removal reads that one.
    assert.equal(botSource.match(/state\s*\.setApiRetry\(/g)?.length, 3, 'the saves of the saved record');
    assert.ok(botSource.includes('setApiRetry: (key, retry) => state.setApiRetry(key, retry),'), 'the removal saves through its port');
    assert.ok(/function retargetLimitWait\([\s\S]*?\.setApiRetry\(key, \{[^}]*resumeOn: earliest\.entry/.test(botSource), 'the re-target persists the target rung');
  });

  it('a fired probe is saved by the kick, put back BEFORE the sessions reattach, and dropped by whatever ends what it decided', () => {
    assert.ok(kickPorts.includes('saveFiredLimitProbe: (key, firedAt) => {\n    void state.setLimitProbeFired(key, firedAt)'), 'the kick\'s port saves it');
    const restore = getFunction('function restoreFiredLimitProbesAtBoot(');
    assert.ok(restore.includes('entries: apiRetryTimers,') && restore.includes('state.getLimitProbesFired(),') && restore.includes('retryRecurrenceGraceMs,'));
    assert.match(botSource, /reattachSessions: async \(\) => \{\n[^}]*\n\s*restoreFiredLimitProbesAtBoot\(\);\n\s*return reattachExistingSessions\(/, 'before the reattach replays an adopted session\'s error');
    assert.ok(getFunction('function armApiRetryTimer(').includes('clearSavedFiredLimitProbe(key);'), 'a newer retry ends it');
    assert.ok(getFunction('function cancelApiRetry(').includes('clearSavedFiredLimitProbe(key);'), 'a cancel ends it');
    assert.ok(getFunction('function handleApiError(').includes('apiRetryTimers.delete(k);\n    clearSavedFiredLimitProbe(key);'), 'a give-up ends it');
  });

  it('the boot restore re-arms what the state file holds, on the same map, and a due timer runs the kick', () => {
    const restore = getFunction('function restoreApiRetries(');
    assert.ok(restore.includes('entries: apiRetryTimers,'));
    assert.ok(restore.includes('state.getApiRetries(),'));
    assert.match(restore, /fire: \(key\) => \{\n\s*void fireApiRetry\(key\);\n\s*\},/);
  });
});

describe('a limit wait aimed at another rung (the one that resets first)', () => {
  const target: FallbackChainEntry = { backend: 'claude', profile: 'work', model: null };

  it('the restart keeps the target: the record carries it and the restored entry holds it', () => {
    saveRetry(topicKey, { resumeOn: target });
    assert.equal(boot(), 1);
    assert.deepEqual(world.entries.get(keyToString(topicKey))?.resumeOn, target);
  });

  it('a malformed saved target is dropped: the plain resume applies', () => {
    saveRetry(topicKey, { resumeOn: { backend: 'claude', profile: 'Bad Name!', model: null } });
    boot();
    assert.equal(world.entries.get(keyToString(topicKey))?.resumeOn, undefined);
  });

  it('the kick moves the topic onto the target BEFORE anything else, and a switch that took ends the kick (no second nudge)', async () => {
    saveRetry(topicKey, { resumeOn: target });
    boot();
    await runDueTimers();
    assert.deepEqual(world.resumes, [{ key: keyToString(topicKey), rung: target }]);
    assert.deepEqual(world.sessionSteps, [], 'the switch brings its own session up');
    assert.deepEqual(world.nudges.map((nudge) => nudge.text), ['bridge-or-continue-on-the-new-rung'], 'one prompt only');
    assert.deepEqual(world.notices, [{ key: keyToString(topicKey), notice: { kind: 'resuming', retryKind: 'usageLimit' } }], 'the pinned «resuming» notice still reaches a muted topic, once');
    assert.deepEqual(world.saved, {});
    assert.equal(world.kicksInFlight.size, 0);
  });

  it('a switch that did not take (already on that account, deferred, failed) falls back to the plain resume on the current rung', async () => {
    world.resumeResult = 'notMoved';
    saveRetry(topicKey, { resumeOn: target });
    boot();
    await runDueTimers();
    assert.equal(world.resumes.length, 1);
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
    assert.deepEqual(world.saved, {});
  });

  it('a record without a target never asks for a switch, and a transient retry ignores one', async () => {
    saveRetry(topicKey);
    saveRetry(otherTopicKey, { kind: 'transient', resumeOn: target });
    boot();
    await runDueTimers();
    assert.deepEqual(world.resumes, [], 'no target, and a transient retry never switches');
    assert.ok(world.nudges.some((nudge) => nudge.key === keyToString(otherTopicKey)), 'the transient retry still resumed in place');
  });

  it('a tracker issue is moved onto the Claude account it waited for, silently: the answer is what its requester waits for', async () => {
    saveRetry(issueKey, { resumeOn: target });
    boot();
    await runDueTimers();
    assert.deepEqual(world.resumes, [{ key: keyToString(issueKey), rung: target }]);
    assert.deepEqual(world.sessionSteps, [], 'the switch brings its own session up');
    assert.deepEqual(world.nudges.map((nudge) => nudge.text), ['bridge-or-continue-on-the-new-rung'], 'one prompt only');
    assert.deepEqual(world.notices, [], 'no topic notice for an issue (R6)');
    assert.deepEqual(world.saved, {});
  });

  it('a tracker issue is never moved onto an OpenCode rung (a record of one is resumed in place), and a move that did not take resumes in place', async () => {
    const openCodeTarget: FallbackChainEntry = { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' };
    saveRetry(issueKey, { resumeOn: openCodeTarget });
    boot();
    assert.deepEqual(world.entries.get(keyToString(issueKey))?.resumeOn, openCodeTarget, 'the record holds the OpenCode target');
    await runDueTimers();
    assert.deepEqual(world.resumes, [], 'a hand-over to another backend has no surface outside Telegram');
    assert.deepEqual(world.nudges, [{ key: keyToString(issueKey), text: continueNudge }]);

    world.nudges = [];
    world.resumeResult = 'notMoved';
    saveRetry(issueKey, { resumeOn: target });
    boot();
    await runDueTimers();
    assert.equal(world.resumes.length, 1);
    assert.deepEqual(world.nudges, [{ key: keyToString(issueKey), text: continueNudge }], 'the plain resume on the account it is on');
    assert.deepEqual(world.notices, [], 'still no topic notice');
    assert.deepEqual(world.saved, {});
  });

  it('a tracker issue whose automatic switch was turned OFF meanwhile stays and waits again: no resume, and the new wait\'s record is kept', async () => {
    world.resumeResult = 'waitingAgain';
    saveRetry(issueKey, { resumeOn: target });
    boot();
    await runDueTimers();
    assert.equal(world.resumes.length, 1);
    assert.deepEqual(world.sessionSteps, [], 'no session is brought up for a resume into a limit');
    assert.deepEqual(world.nudges, [], 'no nudge');
    assert.deepEqual(world.notices, []);
    assert.deepEqual(world.saved, { [keyToString(issueKey)]: { kind: 'usageLimit', attempt: 1, fireAt: rearmedFireAt } }, 'the kick that ran its course does not clear the newer record');
    assert.equal(world.kicksInFlight.size, 0);
  });
});

describe('the kick of a paused conversation waits for the pause to be lifted', () => {
  const keyString = keyToString(issueKey); // only a tracker conversation is ever paused

  /** The saved retry falls due while the conversation is paused; `kickAgain` fires the same wait once more. */
  function startPausedKick(): { liftPause: () => void; kickAgain: () => void } {
    let liftPause: () => void = () => {};
    const pauseLifted = new Promise<void>((resolve) => { liftPause = resolve; });
    saveRetry(issueKey);
    boot();
    const deps: ApiRetryKickDeps = {
      ...createKickDeps(),
      awaitPauseLifted: async (key) => { if (keyToString(key) === keyString) await pauseLifted; },
    };
    const kickAgain = (): void => { world.kicks.push(runApiRetryKick(deps, issueKey)); };
    kickAgain();
    return { liftPause, kickAgain };
  }

  it('resumes nothing while paused: no session, no nudge — the wait stays saved and armed', async () => {
    startPausedKick();
    await letPendingWorkRun();
    assert.deepEqual([world.sessionSteps, world.nudges, world.continuations, world.clears], [[], [], [], []]);
    assert.ok(world.saved[keyString], 'a restart during the pause would restore it');
    assert.notEqual(world.entries.get(keyString)?.timer, null, 'still armed: the pause\'s own resume leaves the prompt to this kick');
    assert.equal(world.kicksInFlight.size, 0, 'the kick has not claimed the retry yet');
  });

  it('resumes the work exactly once when the pause is lifted, and a restart does not repeat it', async () => {
    const { liftPause } = startPausedKick();
    await letPendingWorkRun();
    assert.deepEqual(world.nudges, [], 'nothing before the lift');
    liftPause();
    await Promise.all(world.kicks);
    assert.deepEqual(world.sessionSteps, ['ensureSession']);
    assert.deepEqual(world.nudges, [{ key: keyString, text: continueNudge }]);
    assert.equal(world.entries.get(keyString)?.timer, null, 'not armed any more');
    assert.equal(boot(), 0, 'nothing is armed after the restart');
  });

  it('a wait fired twice during the pause still resumes once', async () => {
    const { liftPause, kickAgain } = startPausedKick();
    kickAgain();
    await letPendingWorkRun();
    liftPause();
    await Promise.all(world.kicks);
    assert.deepEqual(world.sessionSteps, ['ensureSession']);
    assert.deepEqual(world.nudges, [{ key: keyString, text: continueNudge }]);
  });

  it('a retry cancelled during the pause resumes nothing after the lift', async () => {
    const { liftPause } = startPausedKick();
    await letPendingWorkRun();
    world.entries.delete(keyString); // `cancelApiRetry`: the entry and its saved record go
    delete world.saved[keyString];
    liftPause();
    await Promise.all(world.kicks);
    assert.deepEqual([world.sessionSteps, world.nudges, world.continuations, world.clears], [[], [], [], []]);
    assert.equal(world.kicksInFlight.size, 0);
  });
});

describe('a usage limit\'s kick waits for the switch decision about its wait', () => {
  /** A wait whose reset is already past: it fires at once, while the decision may still read the usage or move the topic. */
  const wait: UsageLimitWait = { kind: 'afterReset', resetAt: fireAtInThePast, fireAt: fireAtInThePast };

  /** An armed entry of that wait (its timer set), and a kick whose decision port is a real {@link LimitWaitDecisions}. */
  function startKick(decisions: LimitWaitDecisions): { entry: ApiRetryTimerEntry; deps: ApiRetryKickDeps; kick: Promise<void> } {
    const entry: ApiRetryTimerEntry = {
      timer: setTimeout(() => {}, maxTimeoutMs), attempt: 1, attemptsByKind: { usageLimit: 1 }, kind: 'usageLimit', firedAt: null, fireAt: fireAtInThePast, limitWait: wait,
    };
    world.entries.set(keyToString(topicKey), entry);
    const deps: ApiRetryKickDeps = {
      ...createKickDeps(),
      waitForLimitDecision: async (key) => { await decisions.whenDecided(keyToString(key), limitDecisionWaitCapMs); },
    };
    return { entry, deps, kick: runApiRetryKick(deps, topicKey) };
  }

  it('resumes nothing while the decision runs — the wait stays armed, so the decision can still tell it — and resumes once it ended', async () => {
    const decisions = new LimitWaitDecisions();
    const endDecision = decisions.begin(keyToString(topicKey), wait, 1);
    const { entry, kick } = startKick(decisions);
    await letPendingWorkRun();
    assert.deepEqual(world.sessionSteps, [], 'no session is ensured mid-decision');
    assert.deepEqual(world.nudges, []);
    assert.notEqual(entry.timer, null, 'still armed: the decision reads the wait as standing');
    assert.equal(world.kicksInFlight.size, 0, 'the kick has not claimed the retry yet');
    endDecision();
    await kick;
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
    assert.equal(entry.timer, null);
  });

  it('a wait the decision ended — the topic moved to another account, which cancels the retry — resumes nothing here', async () => {
    const decisions = new LimitWaitDecisions();
    const endDecision = decisions.begin(keyToString(topicKey), wait, 1);
    const { kick } = startKick(decisions);
    await letPendingWorkRun();
    world.entries.delete(keyToString(topicKey)); // `switchTopicToFallbackEntry` → `cancelApiRetry`
    endDecision();
    await kick;
    assert.deepEqual(world.sessionSteps, []);
    assert.deepEqual(world.nudges, [], 'the move delivered its own prompt; no second one');
    assert.deepEqual(world.notices, []);
  });

  it('a wait the decision RE-AIMED at another rung resumes nothing here: its new timer is left armed and kicks it once, onto that rung', async () => {
    // The commit's own past-reset case with two accounts, both limited: the decision finds the other one resets first and re-aims the
    // wait that already fired — the same entry, a new wait, a new timer — and announces «waiting until <that reset>».
    // Unit level only: in a process-level flow the decision reads no remote usage, ends before the zero-delay timer fires, and its
    // re-aim clears that timer, so no kick ever waits for it there. The re-aim's own wiring (the persisted target, the notice) runs in
    // src/__tests__/jiraFallbackSwitchE2e.test.ts › «with no account free the wait ends when the account back FIRST is back».
    const otherRung: FallbackChainEntry = { backend: 'claude', profile: 'work', model: null };
    const otherRungResetMs = clockMs + 10 * 60 * 1000;
    const decisions = new LimitWaitDecisions();
    const endDecision = decisions.begin(keyToString(topicKey), wait, 1);
    const { entry, kick } = startKick(decisions);
    await letPendingWorkRun();
    const retargeted = retargetArmedLimitWait(world.entries, topicKey, fireAtInThePast, { entry: otherRung, untilMs: otherRungResetMs }, {
      nowMs: clockMs,
      fire: (key) => { world.kicks.push(runApiRetryKick(createKickDeps(), key)); },
    });
    assert.ok(retargeted, 'the decision re-aimed the armed wait');
    const retargetedTimer = entry.timer;
    endDecision();
    await kick;
    assert.deepEqual(world.resumes, [], 'not moved onto a rung still limited, right under the notice that says it waits for it');
    assert.deepEqual(world.sessionSteps, []);
    assert.equal(world.nudges.length, 0);
    assert.deepEqual(world.notices, []);
    assert.equal(entry.timer, retargetedTimer, 'the re-aimed wait keeps its own timer');
    assert.deepEqual(world.clears, [], 'its saved record still means armed');
    assert.equal(world.kicksInFlight.size, 0);

    mock.timers.tick(otherRungResetMs + resetBufferMs - clockMs);
    await Promise.all(world.kicks);
    assert.equal(world.kicks.length, 1, 'exactly one kick at the new reset');
    assert.deepEqual(world.resumes, [{ key: keyToString(topicKey), rung: otherRung }]);
    assert.deepEqual(world.nudges.map((nudge) => nudge.text), ['bridge-or-continue-on-the-new-rung'], 'one prompt only');
    assert.deepEqual(world.notices, [{ key: keyToString(topicKey), notice: { kind: 'resuming', retryKind: 'usageLimit' } }], 'one «resuming»');
  });

  it("General's account picked while the decision runs re-aims the wait and fires it at once: the decision still goes first, so its move is the one that is told", async () => {
    // The re-aimed wait is another one than the decision was made about. A kick that did not wait resumed ahead of the decision, whose
    // move then gave way in silence: the topic never heard which account had hit the limit. In a running bot:
    // src/__tests__/pickDuringLimitDecisionE2e.test.ts › the step about General's account with «wait for reset» on.
    const generalAccount: FallbackChainEntry = { backend: 'claude', profile: 'spare', model: null };
    const topic = keyToString(topicKey);
    const decisions = new LimitWaitDecisions();
    const moves = new TopicMoves<object>(() => ({}), { updateWaitLimitMs: 60_000 });
    const endDecision = decisions.begin(topic, wait, 1);
    const moveOfDecision = moves.begin(topic, { isPick: false });
    const { entry, deps, kick } = startKick(decisions);
    const fire = (key: SessionKey): void => {
      world.kicks.push(runApiRetryKick<TopicMove<object>>({ ...deps, beginMove: (moved) => moves.begin(keyToString(moved), { isPick: false }) }, key));
    };
    assert.ok(retargetArmedLimitWait(world.entries, topicKey, fireAtInThePast, { entry: generalAccount, untilMs: clockMs - resetBufferMs }, { nowMs: clockMs, fire }));
    mock.timers.tick(1);
    await letPendingWorkRun();
    assert.equal(world.kicks.length, 1, 'the re-aimed wait fired');
    assert.deepEqual(world.resumes, [], 'nothing resumes while the decision runs');
    assert.notEqual(entry.timer, null, 'still armed');
    assert.equal(moveOfDecision.checkIsAlone(), true, "the decision's move is not outranked by the resume");

    world.entries.delete(topic); // the decision found the picked account and moved there: `switchTopicToFallbackEntry` → `cancelApiRetry`
    moveOfDecision.end();
    endDecision();
    await Promise.all([kick, ...world.kicks]);
    assert.deepEqual([world.resumes, world.sessionSteps, world.nudges, world.notices], [[], [], [], []], 'one move, one prompt, one notice: the decision\'s');
  });

  it("a wait re-aimed at General's account resumes there itself when the decision moved nothing", async () => {
    const generalAccount: FallbackChainEntry = { backend: 'claude', profile: 'spare', model: null };
    const decisions = new LimitWaitDecisions();
    const endDecision = decisions.begin(keyToString(topicKey), wait, 1);
    const { deps, kick } = startKick(decisions);
    retargetArmedLimitWait(world.entries, topicKey, fireAtInThePast, { entry: generalAccount, untilMs: clockMs - resetBufferMs }, {
      nowMs: clockMs,
      fire: (key) => { world.kicks.push(runApiRetryKick(deps, key)); },
    });
    mock.timers.tick(1);
    await letPendingWorkRun();
    assert.deepEqual(world.resumes, []);
    endDecision();
    await Promise.all([kick, ...world.kicks]);
    assert.deepEqual(world.resumes, [{ key: keyToString(topicKey), rung: generalAccount }]);
  });

  it('no decision running: the kick resumes at once', async () => {
    const { kick } = startKick(new LimitWaitDecisions());
    await kick;
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
  });

  it('a decision that never ends holds the resume only up to the cap', async () => {
    const decisions = new LimitWaitDecisions();
    decisions.begin(keyToString(topicKey), wait, 1);
    const { kick } = startKick(decisions);
    await letPendingWorkRun();
    mock.timers.tick(limitDecisionWaitCapMs - 1);
    await letPendingWorkRun();
    assert.deepEqual(world.nudges, [], 'not before the cap');
    mock.timers.tick(1);
    await kick;
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
  });
});

describe('a kick of a sleeping conversation waits for its account\'s slot (the wake queue, plan B)', () => {
  /** The slot ports over a slot the test hands out, and what they were asked: the order shows the move is recorded before the ensure. */
  function startQueuedKick(record: Partial<ApiRetryState> = {}, entryFields: Partial<ApiRetryTimerEntry> = {}): {
    entry: ApiRetryTimerEntry;
    kick: Promise<void>;
    slotAsks: Array<{ heldSinceMs: number; targetAccount?: string }>;
    steps: string[];
    handOutSlot: (slot: WakeSlotOutcome) => void;
  } {
    const slotAsks: Array<{ heldSinceMs: number; targetAccount?: string }> = [];
    const steps: string[] = [];
    let handOutSlot: (slot: WakeSlotOutcome) => void = () => {};
    const slot = new Promise<WakeSlotOutcome>((resolve) => { handOutSlot = resolve; });
    const entry: ApiRetryTimerEntry = {
      timer: setTimeout(() => {}, maxTimeoutMs), attempt: 1, attemptsByKind: { usageLimit: 1 }, kind: 'usageLimit', firedAt: null, fireAt: fireAtInThePast,
      ...(record.resumeOn ? { resumeOn: record.resumeOn } : {}),
      ...entryFields,
    };
    world.entries.set(keyToString(topicKey), entry);
    const base = createKickDeps();
    const deps: ApiRetryKickDeps = {
      ...base,
      ensureSession: async (key) => {
        steps.push('ensure');
        return base.ensureSession(key);
      },
      awaitWakeSlot: async (_key, options) => {
        slotAsks.push(options);
        return slot;
      },
      recordAdmittedAccount: async (_key, account) => { steps.push(`record:${account}`); },
    };
    return { entry, kick: runApiRetryKick(deps, topicKey), slotAsks, steps, handOutSlot };
  }

  it('resumes nothing while it waits — the wait stays ARMED, so prompts are still held into it — then resumes on the account admitted, recorded first', async () => {
    const { entry, kick, slotAsks, steps, handOutSlot } = startQueuedKick();
    await letPendingWorkRun();
    assert.deepEqual(slotAsks, [{ heldSinceMs: fireAtInThePast }], 'it waits in the order of the moment the wait fell due');
    assert.notEqual(entry.timer, null, 'still armed while queued');
    assert.equal(world.kicksInFlight.size, 0, 'not claimed yet');
    assert.deepEqual(world.nudges, []);
    handOutSlot({ kind: 'admitted', account: 'second' });
    await kick;
    assert.deepEqual(steps, ['record:second', 'ensure'], 'the move is recorded before the session is ensured');
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
    assert.equal(entry.timer, null);
  });

  it('its topic closed while it waited for the slot: nothing resumes, the wait stays saved and armed, and resumes once the topic is served', async () => {
    const { entry, kick, steps, handOutSlot } = startQueuedKick();
    saveRetry(topicKey);
    await letPendingWorkRun();
    world.isServed = false;
    handOutSlot({ kind: 'goNow' });
    await kick;
    assert.deepEqual([steps, world.nudges, world.notices, world.clears], [[], [], [], []]);
    assert.ok(world.saved[keyToString(topicKey)]);
    assert.notEqual(entry.timer, null, 'armed');
    assert.equal(world.kicksInFlight.size, 0);

    world.isServed = true;
    mock.timers.tick(unservedTopicRecheckMs);
    await Promise.all(world.kicks);
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
  });

  it('a person who writes while it waits takes over: the wait is cancelled, and nothing resumes here — no ensure, no nudge, no notice', async () => {
    const { kick, steps, handOutSlot } = startQueuedKick();
    await letPendingWorkRun();
    world.entries.delete(keyToString(topicKey)); // `cancelApiRetry` on the person's message — which cancels the queued wake too
    handOutSlot({ kind: 'cancelled' });
    await kick;
    assert.deepEqual(steps, []);
    assert.deepEqual(world.nudges, []);
    assert.deepEqual(world.notices, []);
  });

  it('let go without a slot (the conversation needs none now): no move is recorded, the resume is the plain one', async () => {
    const { kick, steps, handOutSlot } = startQueuedKick();
    handOutSlot({ kind: 'goNow' });
    await kick;
    assert.deepEqual(steps, ['ensure']);
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
  });

  it('a wait aimed at a Claude rung waits for that rung\'s account, and resumes on the account admitted with the rung\'s model', async () => {
    const rung: FallbackChainEntry = { backend: 'claude', profile: 'work', model: 'opus' };
    const { kick, slotAsks, steps, handOutSlot } = startQueuedKick({ resumeOn: rung });
    await letPendingWorkRun();
    assert.deepEqual(slotAsks, [{ heldSinceMs: fireAtInThePast, targetAccount: 'work' }]);
    handOutSlot({ kind: 'admitted', account: 'third' });
    await kick;
    assert.deepEqual(world.resumes, [{ key: keyToString(topicKey), rung: { backend: 'claude', profile: 'third', model: 'opus' } }]);
    assert.deepEqual(steps, [], 'the switch records the move and brings its own session up');
  });

  it('an aimed resume that did not move (already on that account) records the admitted account before its plain resume', async () => {
    world.resumeResult = 'notMoved';
    const { kick, steps, handOutSlot } = startQueuedKick({ resumeOn: { backend: 'claude', profile: 'work', model: null } });
    handOutSlot({ kind: 'admitted', account: 'work' });
    await kick;
    assert.deepEqual(steps, ['record:work', 'ensure']);
  });

  it('a wait the 30-minute re-check fired ahead of its reset is held since now, not since its future reset', async () => {
    const futureFireAt = clockMs + 60 * 60 * 1000;
    const { kick, slotAsks, handOutSlot } = startQueuedKick({}, { fireAt: futureFireAt });
    await letPendingWorkRun();
    assert.deepEqual(slotAsks, [{ heldSinceMs: clockMs }]);
    handOutSlot({ kind: 'goNow' });
    await kick;
  });

  it('a wait re-aimed while its wake waited for a slot resumes nothing here: its own new timer resumes it', async () => {
    const wait: UsageLimitWait = { kind: 'afterReset', resetAt: fireAtInThePast, fireAt: fireAtInThePast };
    const { entry, kick, steps, handOutSlot } = startQueuedKick({}, { limitWait: wait });
    await letPendingWorkRun();
    const retargeted = retargetArmedLimitWait(world.entries, topicKey, fireAtInThePast, { entry: { backend: 'claude', profile: 'work', model: null }, untilMs: clockMs + 600_000 }, {
      nowMs: clockMs,
      fire: () => {},
    });
    assert.ok(retargeted, 're-aimed while queued');
    const retargetedTimer = entry.timer;
    handOutSlot({ kind: 'admitted', account: 'second' });
    await kick;
    assert.deepEqual(steps, [], 'no move recorded, no session ensured');
    assert.deepEqual(world.nudges, []);
    assert.equal(entry.timer, retargetedTimer, 'the new timer stays armed');
    assert.equal(world.kicksInFlight.size, 0);
  });

  it('a wait aimed at an OpenCode rung is no Claude cold wake: it never waits for a slot', async () => {
    world.resumeResult = 'notMoved';
    const { kick, slotAsks } = startQueuedKick({ resumeOn: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' } });
    await kick;
    assert.deepEqual(slotAsks, []);
    assert.deepEqual(world.nudges, [{ key: keyToString(topicKey), text: continueNudge }]);
  });
});

describe("a person's pick while the bot resumes the work after a wait", () => {
  const topic = keyToString(topicKey);
  let moves: TopicMoves<object>;
  let rungMoves: Array<TopicMove<object> | undefined>;
  let recorded: string[];

  beforeEach(() => {
    moves = new TopicMoves<object>(() => ({}), { updateWaitLimitMs: 60_000 });
    rungMoves = [];
    recorded = [];
  });

  /** Fire the saved retry through a kick the topic's picks know of. */
  function startKick(options: { admittedAccount?: string } = {}): Promise<void> {
    const deps = createKickDeps();
    return runApiRetryKick<TopicMove<object>>({
      ...deps,
      beginMove: (key) => moves.begin(keyToString(key), { isPick: false }),
      resumeOnRung: async (key, rung, move) => {
        rungMoves.push(move);
        return deps.resumeOnRung?.(key, rung, move) ?? 'notMoved';
      },
      ...(options.admittedAccount === undefined ? {} : {
        awaitWakeSlot: async () => ({ kind: 'admitted' as const, account: options.admittedAccount ?? '' }),
        recordAdmittedAccount: async (_key: SessionKey, account: string) => { recorded.push(account); },
      }),
    }, topicKey);
  }

  function arm(record: Partial<ApiRetryState> = {}): void {
    saveRetry(topicKey, record);
    boot();
  }

  it('one that takes the work over leaves the resume nothing to do: no session, no prompt, no notice', async () => {
    arm();
    const pick = moves.begin(topic, { isPick: true });
    const kick = startKick();
    await letPendingWorkRun();
    assert.deepEqual([world.sessionSteps, world.nudges], [[], []], 'it waits for the pick');
    pick.takeOver();
    pick.end();
    await kick;
    assert.deepEqual([world.sessionSteps, world.nudges, world.notices], [[], [], []]);
    assert.deepEqual(world.saved, {}, 'the wait is over all the same');
  });

  it('one that leaves the work to the bot is waited out, and the work goes on once', async () => {
    arm();
    const pick = moves.begin(topic, { isPick: true });
    const kick = startKick();
    await letPendingWorkRun();
    assert.deepEqual(world.nudges, []);
    pick.end();
    await kick;
    assert.deepEqual(world.nudges, [{ key: topic, text: continueNudge }]);
    assert.equal(moves.begin(topic, { isPick: false }).checkIsAlone(), true, 'the resume is no move under way any more');
  });

  it('one made while the session starts keeps the prompt from being sent beside its own', async () => {
    arm();
    let endStart = (): void => {};
    const deps = createKickDeps();
    const kick = runApiRetryKick<TopicMove<object>>({
      ...deps,
      beginMove: (key) => moves.begin(keyToString(key), { isPick: false }),
      ensureSession: async () => {
        await new Promise<void>((resolve) => { endStart = resolve; });
        return { ok: true };
      },
    }, topicKey);
    await letPendingWorkRun();
    const pick = moves.begin(topic, { isPick: true });
    pick.takeOver();
    endStart();
    pick.end();
    await kick;
    assert.deepEqual(world.nudges, []);
  });

  it('one that took the work over and whose agent did not start hands it back: the work goes on once (TGC-149)', async () => {
    arm();
    const pick = moves.begin(topic, { isPick: true });
    const kick = startKick();
    await letPendingWorkRun();
    pick.takeOver();
    assert.equal(pick.handBack(), true);
    pick.end();
    await kick;
    assert.deepEqual(world.nudges, [{ key: topic, text: continueNudge }]);
  });

  it('one handed back after the session had come up finds its agent gone: the session is brought up again before the prompt (TGC-149)', async () => {
    arm();
    const deps = createKickDeps();
    const steps: string[] = [];
    await runApiRetryKick<TopicMove<object>>({
      ...deps,
      beginMove: (key) => moves.begin(keyToString(key), { isPick: false }),
      ensureSession: async () => {
        steps.push('ensure');
        if (steps.length > 1) return { ok: true };
        const pick = moves.begin(topic, { isPick: true });
        pick.takeOver();
        pick.handBack();
        pick.end();
        return { ok: true };
      },
      deliverNudge: async (...args) => { steps.push('prompt'); return deps.deliverNudge(...args); },
    }, topicKey);
    assert.deepEqual(steps, ['ensure', 'ensure', 'prompt']);
  });

  it('left while the session comes up: a `/quit` or `/new` meanwhile keeps the agent from being told to continue, and nothing says that the work resumed (TGC-178)', async () => {
    arm();
    let endStart = (): void => {};
    const deps = createKickDeps();
    const kick = runApiRetryKick<TopicMove<object>>({
      ...deps,
      beginMove: (key) => moves.begin(keyToString(key), { isPick: false }),
      ensureSession: async () => {
        await new Promise<void>((resolve) => { endStart = resolve; });
        return { ok: true };
      },
    }, topicKey);
    await letPendingWorkRun();
    moves.endConversation(topic, 'quit');
    endStart();
    await kick;
    assert.deepEqual([world.nudges, world.notices], [[], []]);
  });

  it('left while the work moves to the rung the wait was aimed at: nothing says that it resumed (TGC-178)', async () => {
    arm({ resumeOn: { backend: 'claude', profile: 'work', model: null } });
    await runApiRetryKick<TopicMove<object>>({
      ...createKickDeps(),
      beginMove: (key) => moves.begin(keyToString(key), { isPick: false }),
      resumeOnRung: async () => {
        moves.endConversation(topic, 'replaced');
        return 'moved';
      },
    }, topicKey);
    assert.deepEqual([world.nudges, world.notices], [[], []]);
  });

  it('the move onto the rung the wait was aimed at is the resume the picks know of', async () => {
    arm({ resumeOn: { backend: 'claude', profile: 'work', model: null } });
    await startKick();
    assert.equal(world.resumes.length, 1);
    assert.equal(rungMoves.length, 1);
    assert.notEqual(rungMoves[0], undefined);
  });

  it('an account picked meanwhile is not written over by the one the wake was admitted on', async () => {
    arm();
    const pick = moves.begin(topic, { isPick: true });
    const kick = startKick({ admittedAccount: 'second' });
    await letPendingWorkRun();
    pick.notePlacePicked();
    pick.end();
    await kick;
    assert.deepEqual(recorded, []);
    assert.deepEqual(world.nudges, [{ key: topic, text: continueNudge }]);
  });
});
