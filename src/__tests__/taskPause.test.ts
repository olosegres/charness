/**
 * @description The life of a task pause (`trackers/taskPause.ts`, S4b) over fake ports: the wind-down (timer, in-turn notice, stop step),
 * the comment and its retries, the resume and its one continue prompt, the lift for a newer request, the end without a resume, and the
 * boot's checks. The pick and the marks are `priorityPause.test.ts` / `taskAgentSlots.test.ts`; the hold is `limitHeldPrompts.test.ts`;
 * the process-level pause is `jiraPriorityPauseE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';
import type { OpenRequestState, OpenRequestUpdate, RequestCloseReason } from '../requests/types';
import type { TaskAgentWaitEntry } from '../trackers/types';
import { TaskPause, taskPauseNoticeTryLimit, type TaskPausePorts } from '../trackers/taskPause';
import { LimitHeldPromptQueue } from '../utils/limitHeldPromptQueue';
import type { LimitHeldPrompt } from '../utils/limitHeldPrompts';

const victim = makeJiraKey('PROJ-2');
const victimConversationKey = keyToString(victim);

/** Lets every queued microtask and immediate run (the controller's detached steps). */
async function settle(rounds = 5): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

function createRequest(id: string, overrides: Partial<OpenRequestState> = {}): OpenRequestState {
  return { id, origin: { kind: 'trackerEvent', attributes: { issueKey: 'PROJ-2' } }, createdAt: 0, progressAnswerCount: 0, silentTurnCount: 0, wakeCount: 0, isWakeStopped: false, ...overrides };
}

interface Harness {
  pause: TaskPause;
  calls: string[];
  requests: Map<string, { key: SessionKey; request: OpenRequestState }>;
  places: TaskAgentWaitEntry[];
  held: LimitHeldPromptQueue;
  state: {
    isTurnRunning: boolean;
    /** The turn outlives the interrupt (a hung tool, a CLI that keeps streaming). */
    isInterruptIgnored: boolean;
    isProcessLive: boolean;
    isWaitArmed: boolean;
    isNoticeLanding: boolean;
    isDeliveryLanding: boolean;
    isSessionUp: boolean;
    releaseSlot: (() => void) | null;
    stopGate: Promise<void> | null;
    /** The interrupt's await (`/sleep`'s interrupt waits up to 10 s for the turn's end); `null`: it returns at once. */
    interruptGate: Promise<void> | null;
    /** The boot's wait for an adopted process's downtime replay; `null`: nothing was adopted. */
    adoptReplayGate: Promise<void> | null;
  };
  released: LimitHeldPrompt[];
  /** A comment held while the continue prompt is being written (`null`: none). */
  extras: { heldDuringDelivery: string | null };
  ports: TaskPausePorts;
}

function createHarness(timings: { windDownMs?: number; stopRecheckMs?: number } = {}): Harness {
  const calls: string[] = [];
  const requests = new Map<string, { key: SessionKey; request: OpenRequestState }>();
  const places: TaskAgentWaitEntry[] = [];
  const heldStore = new Map<string, LimitHeldPrompt[]>();
  const harnessState: Harness['state'] = { isTurnRunning: false, isInterruptIgnored: false, isProcessLive: true, isWaitArmed: false, isNoticeLanding: true, isDeliveryLanding: true, isSessionUp: true, releaseSlot: null, stopGate: null, interruptGate: null, adoptReplayGate: null };
  const held = new LimitHeldPromptQueue({
    store: {
      getLimitHeldPrompts: (key) => (heldStore.get(keyToString(key)) ?? []).map((prompt) => ({ ...prompt })),
      setLimitHeldPrompts: (key, prompts) => { heldStore.set(keyToString(key), prompts.map((prompt) => ({ ...prompt }))); },
    },
    checkIsLimitWaitArmed: () => false,
  });
  const released: LimitHeldPrompt[] = [];
  const extras: Harness['extras'] = { heldDuringDelivery: null };
  const listOf = (key: SessionKey): OpenRequestState[] => [...requests.values()].filter((entry) => keyToString(entry.key) === keyToString(key)).map((entry) => entry.request);
  const ports: TaskPausePorts = {
    ledger: {
      listOpenRequests: () => [...requests.values()].map(({ key, request }) => ({ key, group: { conversation: key, requester: '' }, request })),
      listOpenRequestsOf: listOf,
      updateOpenRequestsOfSync: (key, update: (request: OpenRequestState) => OpenRequestUpdate | null) => {
        const changed: OpenRequestState[] = [];
        for (const entry of requests.values()) {
          if (keyToString(entry.key) !== keyToString(key)) continue;
          const patch = update(entry.request);
          if (patch === null) continue;
          entry.request = { ...entry.request, ...patch };
          changed.push(entry.request);
        }
        return changed;
      },
      closeRequest: async (id: string, reason: RequestCloseReason) => {
        const entry = requests.get(id);
        if (!entry) return null;
        requests.delete(id);
        calls.push(`close ${id} ${reason}`);
        return { ...entry.request, conversationKey: keyToString(entry.key), closedAt: 0, closeReason: reason };
      },
    },
    slots: {
      getPausePlace: (key) => places.find((place) => place.conversationKey === keyToString(key)),
      updatePausePlace: (key, update) => {
        const place = places.find((entry) => entry.conversationKey === keyToString(key));
        if (place) Object.assign(place, update);
      },
      noteStarted: (key) => {
        calls.push(`started ${key.thread}`);
        const index = places.findIndex((entry) => entry.conversationKey === keyToString(key));
        if (index !== -1) places.splice(index, 1);
      },
      restorePausePlace: (key, ids, reason) => { places.push({ conversationKey: keyToString(key), triggerId: `pause:${ids[0]}`, queuedAt: 0, pausedRequestIds: [...ids], pauseReason: reason }); },
      cancelPause: (key, isCancelled = true) => {
        calls.push(`cancelPause ${key.thread} ${isCancelled}`);
        const index = places.findIndex((entry) => entry.conversationKey === keyToString(key));
        if (index !== -1) places.splice(index, 1);
      },
      listPausePlaces: () => places.filter((place) => (place.pausedRequestIds?.length ?? 0) > 0).map((place) => ({ ...place })),
    },
    flush: async () => { calls.push('flush'); },
    held,
    listConversationsWithHeldPrompts: () => [...heldStore.keys()].filter((key) => (heldStore.get(key) ?? []).length > 0).map(() => victim),
    checkIsTurnRunning: () => harnessState.isTurnRunning,
    checkIsProcessLive: () => harnessState.isProcessLive,
    interruptTurn: async () => {
      calls.push('interrupt');
      if (harnessState.interruptGate) await harnessState.interruptGate;
      if (!harnessState.isInterruptIgnored) harnessState.isTurnRunning = false;
    },
    offerInTurnNotice: async () => { calls.push('notice'); },
    withdrawInTurnNotice: () => { calls.push('withdraw'); },
    compactAndStop: async () => {
      calls.push('stop');
      if (harnessState.stopGate) await harnessState.stopGate;
    },
    awaitAdoptReplay: async () => {
      if (harnessState.adoptReplayGate) await harnessState.adoptReplayGate;
    },
    cancelNonLimitRetry: () => { calls.push('cancelRetry'); },
    checkIsWaitArmed: () => harnessState.isWaitArmed,
    postNotice: async (_key, reason) => {
      calls.push(`comment ${reason}`);
      return harnessState.isNoticeLanding;
    },
    buildInTurnNotice: () => 'PAUSE NOTICE',
    buildPauseNote: () => 'PAUSE NOTE',
    buildContinuePrompt: (key, items) => ({ text: ['CONTINUE', ...items.map((item) => item.text)].join(' | '), carriedRequestIds: listOf(key).map((request) => request.id) }),
    awaitBotWakeSlot: async () => {
      calls.push('gate');
      if (harnessState.releaseSlot !== null) return;
      await new Promise<void>((resolve) => { harnessState.releaseSlot = resolve; });
    },
    cancelBotWakeWait: () => {
      calls.push('gate cancelled');
      harnessState.releaseSlot?.();
    },
    ensureSession: async (_key, isPersonWake) => {
      calls.push(`ensure ${isPersonWake ? 'person' : 'bot'}`);
      return harnessState.isSessionUp;
    },
    deliverContinuePrompt: async (key, prompt) => {
      calls.push(`deliver ${prompt.text}`);
      if (extras.heldDuringDelivery !== null) held.addPauseItem(key, extras.heldDuringDelivery, { kind: 'update' });
      return harnessState.isDeliveryLanding;
    },
    releaseHeldItem: async (_key, item) => {
      released.push(item);
      calls.push(`release ${item.kind} ${item.text}`);
    },
    handOnKeptPrompts: (key) => {
      calls.push(listOf(key).some((request) => request.isPriorityPaused === true || request.isResumePromptPending === true) ? 'hand on too early' : 'hand on');
    },
    windDownMs: timings.windDownMs ?? 40,
    stopRecheckMs: timings.stopRecheckMs ?? 10,
  };
  return { pause: new TaskPause(ports), calls, requests, places, held, state: harnessState, released, extras, ports };
}

/** PROJ-2 paused at `pausedAt`: its hand-over request marked, its pause place written (what the slots' step leaves). */
function seedPaused(harness: Harness, pausedAt = 1): void {
  harness.requests.set('req_second', { key: victim, request: createRequest('req_second', { isPriorityPaused: true, pausedAt }) });
  harness.places.push({ conversationKey: victimConversationKey, triggerId: 'pause:req_second', queuedAt: 1, pausedRequestIds: ['req_second'], pauseReason: 'top', isNoticePending: true });
}

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

afterEach(() => {
  harness.state.releaseSlot?.();
});

describe('TaskPause — the wind-down', () => {
  it('a running turn: the timer, the notice into it, then the comment; its end brings the stop step, once, then the non-limit retry goes', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const recheckMs = 10;
    harness = createHarness({ stopRecheckMs: recheckMs });
    harness.state.isTurnRunning = true;
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    await settle();
    assert.deepEqual(harness.calls, ['notice', 'comment top']);
    assert.equal(harness.places[0].isNoticePending, undefined, 'the comment landed');
    harness.state.isTurnRunning = false;
    harness.pause.noteTurnEnded(victim);
    harness.pause.noteTurnEnded(victim);
    context.mock.timers.tick(recheckMs - 1);
    await settle();
    assert.deepEqual(harness.calls.slice(2), [], 'not in the turn end\'s own tick: a background task is reported after the result');
    context.mock.timers.tick(1);
    await settle();
    assert.deepEqual(harness.calls.slice(2), ['withdraw', 'stop', 'cancelRetry']);
  });

  it('no turn running: the stop step at once (a booting victim\'s start ended)', async () => {
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    await settle();
    assert.deepEqual(harness.calls, ['withdraw', 'stop', 'comment top', 'cancelRetry']);
  });

  it('a turn that ignores the notice is interrupted when the wind-down is up — as /sleep does, its requests still open and paused — then stopped', async () => {
    harness.state.isTurnRunning = true;
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    // The recheck keeps finding the turn running until the timer fires.
    await new Promise((resolve) => setTimeout(resolve, 80));
    await settle();
    assert.ok(harness.calls.includes('interrupt'));
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt', 'withdraw', 'stop', 'cancelRetry']);
    assert.equal(harness.requests.get('req_second')?.request.isPriorityPaused, true);
  });

  /** Wait (1 ms steps, up to 1 s) until the harness has seen `call`. */
  async function waitForCall(call: string): Promise<void> {
    for (let waitedMs = 0; !harness.calls.includes(call) && waitedMs < 1_000; waitedMs += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    await settle();
    assert.ok(harness.calls.includes(call), `${call} seen`);
  }

  it('after the wind-down\'s interrupt the stop step waits for the next recheck, as after a turn\'s own end: a background task the cut turn left running is reported after it', async () => {
    // The wind-down runs out at 40 ms, before the first recheck (100 ms); after the interrupt the recheck is 100 ms away.
    harness = createHarness({ windDownMs: 40, stopRecheckMs: 100 });
    harness.state.isTurnRunning = true;
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    await waitForCall('interrupt');
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt'], 'not in the interrupt\'s own tick');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt', 'withdraw', 'stop', 'cancelRetry']);
  });

  it('a turn that outlives the interrupt is stopped all the same one recheck later, as /sleep does: the pause stays bounded', async () => {
    harness = createHarness({ windDownMs: 40, stopRecheckMs: 100 });
    harness.state.isTurnRunning = true;
    harness.state.isInterruptIgnored = true;
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    await waitForCall('interrupt');
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt'], 'one recheck\'s wait first');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
    assert.equal(harness.state.isTurnRunning, true, 'the turn still runs');
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt', 'withdraw', 'stop', 'cancelRetry']);
  });

  it('a recheck due while the wind-down\'s interrupt is awaited interrupts nothing again: one interrupt, the stop one recheck after its end', async () => {
    // The wind-down runs out at 40 ms; the recheck armed at the pause is due at 100 ms, inside the interrupt's await (gated here).
    harness = createHarness({ windDownMs: 40, stopRecheckMs: 100 });
    harness.state.isTurnRunning = true;
    harness.state.isInterruptIgnored = true;
    let finishInterrupt = (): void => {};
    harness.state.interruptGate = new Promise((resolve) => { finishInterrupt = resolve; });
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    await waitForCall('interrupt');
    await new Promise((resolve) => setTimeout(resolve, 150));
    await settle();
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt'], 'the recheck inside the await interrupted nothing');
    finishInterrupt();
    await settle();
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt'], 'one recheck\'s wait first');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt', 'withdraw', 'stop', 'cancelRetry']);
  });

  it('a wind-down that a resume ended during its interrupt arms nothing: a pause noted since keeps its own wind-down', async () => {
    harness = createHarness({ windDownMs: 40, stopRecheckMs: 100 });
    harness.state.isTurnRunning = true;
    harness.state.isInterruptIgnored = true;
    harness.state.releaseSlot = () => {};
    let finishInterrupt = (): void => {};
    harness.state.interruptGate = new Promise((resolve) => { finishInterrupt = resolve; });
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    await waitForCall('interrupt');
    await harness.pause.resume(victim);
    await settle();
    // Paused again before the interrupt's await ends, with a wind-down that has long to go.
    harness.ports.windDownMs = 60_000;
    seedPaused(harness, Date.now());
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    finishInterrupt();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();
    assert.ok(!harness.calls.includes('stop'), 'the ended wind-down\'s interrupt did not stop the new pause');
    assert.equal(harness.calls.filter((call) => call === 'interrupt').length, 1);
    await harness.pause.end(victim, { pausedRequestIds: ['req_second'], isCancelled: false });
  });

  it('the wind-down that runs out right after a turn ended leaves the stop to that turn\'s recheck', async () => {
    harness = createHarness({ windDownMs: 150, stopRecheckMs: 300 });
    harness.state.isTurnRunning = true;
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    // The turn ends at 30 ms: its recheck is due at 330 ms; the wind-down runs out at 150 ms with no turn running.
    await new Promise((resolve) => setTimeout(resolve, 30));
    harness.state.isTurnRunning = false;
    harness.pause.noteTurnEnded(victim);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
    assert.ok(!harness.calls.includes('stop'), 'the wind-down did not cut the recheck short');
    assert.ok(!harness.calls.includes('interrupt'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    await settle();
    assert.deepEqual(harness.calls.filter((call) => call === 'stop'), ['stop']);
  });

  it('a turn that starts again before the recheck the wind-down left the stop to is interrupted there, not waited for: the pause stays bounded', async () => {
    harness = createHarness({ windDownMs: 150, stopRecheckMs: 300 });
    harness.state.isTurnRunning = true;
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    // The turn ends at 30 ms (its recheck due at 330 ms), the wind-down runs out at 150 ms and leaves the stop to that recheck.
    await new Promise((resolve) => setTimeout(resolve, 30));
    harness.state.isTurnRunning = false;
    harness.pause.noteTurnEnded(victim);
    await new Promise((resolve) => setTimeout(resolve, 170));
    await settle();
    assert.ok(!harness.calls.includes('interrupt'));
    // A turn of the agent's own background work starts at ~200 ms and outlives the interrupt.
    harness.state.isTurnRunning = true;
    harness.state.isInterruptIgnored = true;
    await waitForCall('interrupt');
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt'], 'one recheck\'s wait first');
    await new Promise((resolve) => setTimeout(resolve, 450));
    await settle();
    assert.equal(harness.state.isTurnRunning, true, 'the turn still runs');
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt', 'withdraw', 'stop', 'cancelRetry']);
  });

  it('the wind-down that runs out during the stop step interrupts nothing: the compaction\'s turn is busy on purpose', async () => {
    seedPaused(harness);
    let finishStop = (): void => {};
    harness.state.stopGate = new Promise((resolve) => { finishStop = resolve; });
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    harness.state.isTurnRunning = true;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.ok(!harness.calls.includes('interrupt'));
    finishStop();
    await settle();
  });

  it('a comment that fails is tried again at the next polls, up to the limit, and the pause goes on', async () => {
    harness.state.isNoticeLanding = false;
    seedPaused(harness);
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    await settle();
    for (let poll = 0; poll < taskPauseNoticeTryLimit + 2; poll += 1) {
      harness.pause.retryPendingNotices();
      await settle();
    }
    assert.equal(harness.calls.filter((call) => call === 'comment top').length, taskPauseNoticeTryLimit);
    assert.equal(harness.places[0].isNoticePending, true);
    assert.equal(harness.requests.get('req_second')?.request.isPriorityPaused, true);
  });
});

describe('TaskPause — the resume', () => {
  it('lifts the flags in one flushed step, drops the place, then ONE continue prompt through the gate carrying what was held', async () => {
    seedPaused(harness);
    harness.held.addPauseItem(victim, 'a fire', { kind: 'scheduler' });
    const lifted = harness.pause.awaitPauseLifted(victim);
    await harness.pause.resume(victim);
    await lifted;
    const request = harness.requests.get('req_second')?.request;
    assert.equal(request?.isPriorityPaused, undefined);
    assert.equal(typeof request?.resumedAt, 'number');
    assert.equal(request?.isResumePromptPending, true, 'the mark stands until the prompt is written');
    assert.equal(harness.places.length, 0);
    assert.deepEqual(harness.calls, ['started PROJ-2', 'cancelRetry', 'flush', 'gate']);
    harness.state.releaseSlot?.();
    await settle();
    assert.deepEqual(harness.calls.slice(3), ['gate', 'ensure bot', 'deliver CONTINUE | a fire', 'flush', 'hand on']);
    assert.equal(harness.requests.get('req_second')?.request.isResumePromptPending, undefined);
    assert.deepEqual(harness.held.listPauseItems(victim), []);
  });

  it('a person\'s word held while the prompt waits in the gate sends it at once, as a person\'s wake', async () => {
    seedPaused(harness);
    await harness.pause.resume(victim);
    await settle();
    assert.equal(harness.calls.at(-1), 'gate');
    harness.held.addPauseItem(victim, 'the requester\'s comment', { kind: 'update' });
    harness.pause.notePersonWordHeld(victim);
    await settle();
    assert.deepEqual(harness.calls.slice(-5), ['gate cancelled', 'ensure person', 'deliver CONTINUE | the requester\'s comment', 'flush', 'hand on']);
  });

  it('what is held during the write is released by kind once the prompt is written', async () => {
    seedPaused(harness);
    harness.state.releaseSlot = () => {};
    harness.extras.heldDuringDelivery = 'a late comment';
    await harness.pause.resume(victim);
    await settle();
    assert.deepEqual(harness.released.map((item) => item.text), ['a late comment']);
  });

  it('its request closed while the prompt waited: nothing is written, the held items go their own way', async () => {
    seedPaused(harness);
    harness.held.addPauseItem(victim, 'a fire', { kind: 'scheduler' });
    await harness.pause.resume(victim);
    harness.requests.delete('req_second');
    harness.state.releaseSlot?.();
    await settle();
    assert.ok(!harness.calls.some((call) => call.startsWith('deliver')));
    assert.deepEqual(harness.released.map((item) => item.text), ['a fire']);
  });

  it('no session can take it: the mark clears and the held items stay for the next forward', async () => {
    seedPaused(harness);
    harness.held.addPauseItem(victim, 'a fire', { kind: 'scheduler' });
    harness.state.isSessionUp = false;
    harness.state.releaseSlot = () => {};
    await harness.pause.resume(victim);
    await settle();
    assert.equal(harness.requests.get('req_second')?.request.isResumePromptPending, undefined);
    assert.deepEqual(harness.held.listPauseItems(victim).map((item) => item.text), ['a fire']);
  });

  it('into an armed limit or account wait: no prompt and no mark — the pause note rides the wait\'s own resume', async () => {
    seedPaused(harness);
    harness.state.isWaitArmed = true;
    await harness.pause.resume(victim);
    await settle();
    assert.equal(harness.requests.get('req_second')?.request.isResumePromptPending, undefined);
    assert.ok(!harness.calls.includes('gate'));
    assert.deepEqual(harness.held.listPauseItems(victim).map((item) => [item.kind, item.text]), [['note', 'PAUSE NOTE']]);
  });

  it('a resume before the running turn read the notice: the notice is taken back, the continue prompt goes to the running turn, and nothing interrupts or stops it later', async () => {
    seedPaused(harness);
    harness.state.isTurnRunning = true;
    harness.state.releaseSlot = () => {};
    harness.pause.noteConversationPaused(victim, { reason: 'balance', forKey: makeJiraKey('PROJ-9') });
    await harness.pause.resume(victim);
    await settle();
    assert.deepEqual(harness.calls.filter((call) => ['notice', 'withdraw', 'started PROJ-2', 'deliver CONTINUE'].includes(call)), ['notice', 'withdraw', 'started PROJ-2', 'deliver CONTINUE']);
    // Well past the wind-down (40 ms here) and its recheck.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(harness.state.isTurnRunning, 'the turn works on');
    assert.ok(!harness.calls.includes('interrupt') && !harness.calls.includes('stop'), harness.calls.join(', '));
  });

  it('a resume during the stop step waits for it to finish, then goes on', async () => {
    seedPaused(harness);
    let finishStop = (): void => {};
    harness.state.stopGate = new Promise((resolve) => { finishStop = resolve; });
    harness.pause.noteConversationPaused(victim, { reason: 'top', forKey: makeJiraKey('PROJ-9') });
    await settle();
    const resuming = harness.pause.resume(victim);
    await settle();
    assert.ok(!harness.calls.includes('started PROJ-2'), 'not before the stop finished');
    finishStop();
    await resuming;
    assert.ok(harness.calls.includes('started PROJ-2'));
  });

  it('a newer request\'s lift: the flags go, resumedAt stamped, no mark, no prompt', async () => {
    seedPaused(harness);
    await harness.pause.liftForNewRequest(victim);
    const request = harness.requests.get('req_second')?.request;
    assert.equal(request?.isPriorityPaused, undefined);
    assert.equal(typeof request?.resumedAt, 'number');
    assert.equal(request?.isResumePromptPending, undefined);
    assert.ok(!harness.calls.includes('gate'));
    await harness.pause.liftForNewRequest(victim);
    assert.equal(harness.calls.filter((call) => call === 'flush').length, 1, 'nothing when not paused');
  });
});

describe('TaskPause — what was kept while OpenCode was not ready goes on once the pause holds the conversation no more', () => {
  const countHandedOn = (): number => harness.calls.filter((call) => call === 'hand on').length;

  it('after a resume: behind its continue prompt', async () => {
    seedPaused(harness);
    harness.state.releaseSlot = () => {};
    await harness.pause.resume(victim);
    await settle();
    assert.equal(harness.calls.at(-1), 'hand on');
    assert.ok(harness.calls.includes('deliver CONTINUE'));
    assert.equal(harness.calls.filter((call) => call.startsWith('hand on')).length, 1, 'not while the pause still holds it');
  });

  it('after a resume whose continue prompt no session took', async () => {
    seedPaused(harness);
    harness.state.isSessionUp = false;
    harness.state.releaseSlot = () => {};
    await harness.pause.resume(victim);
    await settle();
    assert.equal(harness.calls.at(-1), 'hand on');
  });

  it('after a resume into an armed wait, a newer request’s lift, and an end without a resume', async () => {
    const ways: Array<() => Promise<void>> = [
      () => {
        harness.state.isWaitArmed = true;
        return harness.pause.resume(victim);
      },
      () => harness.pause.liftForNewRequest(victim),
      () => harness.pause.end(victim, { pausedRequestIds: ['req_second'], isCancelled: true }),
    ];
    for (const endPause of ways) {
      harness = createHarness();
      seedPaused(harness);
      await endPause();
      await settle();
      assert.equal(countHandedOn(), 1, harness.calls.join(', '));
    }
  });
});

describe('TaskPause — the end without a resume', () => {
  it('the cancel path: flags cleared, the paused requests closed `cancelled`, then each held item released in order', async () => {
    seedPaused(harness);
    harness.requests.set('req_mention', { key: victim, request: createRequest('req_mention', { origin: { kind: 'trackerMention', attributes: {} }, isPriorityPaused: true }) });
    harness.held.addPauseItem(victim, 'a fire', { kind: 'scheduler' });
    harness.held.addPauseItem(victim, 'a comment', { kind: 'update', requestId: 'req_second' });
    await harness.pause.end(victim, { pausedRequestIds: ['req_second'], isCancelled: true });
    assert.equal(harness.requests.get('req_mention')?.request.isPriorityPaused, undefined, 'the answer-only request is no longer held');
    assert.deepEqual(harness.calls.filter((call) => call.startsWith('close') || call.startsWith('release')), ['close req_second cancelled', 'release scheduler a fire', 'release update a comment']);
  });

  it('every paused request closed by itself: nothing closed here, the items released', async () => {
    harness.requests.set('req_mention', { key: victim, request: createRequest('req_mention', { isPriorityPaused: true }) });
    harness.held.addPauseItem(victim, 'a fire', { kind: 'scheduler' });
    await harness.pause.end(victim, { pausedRequestIds: ['req_second'], isCancelled: false });
    assert.ok(!harness.calls.some((call) => call.startsWith('close')));
    assert.deepEqual(harness.released.map((item) => item.text), ['a fire']);
  });
});

describe('TaskPause — the boot', () => {
  it('a mark with no place gets its place back; an answer-only mark with no place is cleared', async () => {
    harness.requests.set('req_second', { key: victim, request: createRequest('req_second', { isPriorityPaused: true }) });
    const other = makeJiraKey('PROJ-5');
    harness.requests.set('req_answer', { key: other, request: createRequest('req_answer', { origin: { kind: 'trackerMention', attributes: {} }, isPriorityPaused: true }) });
    harness.state.isProcessLive = false;
    await harness.pause.restoreAtBoot();
    assert.deepEqual(harness.places.map((place) => place.pausedRequestIds), [['req_second']]);
    assert.equal(harness.requests.get('req_answer')?.request.isPriorityPaused, undefined);
  });

  it('a place whose requests are not marked is dropped', async () => {
    harness.places.push({ conversationKey: victimConversationKey, triggerId: 'pause:req_gone', queuedAt: 1, pausedRequestIds: ['req_gone'] });
    await harness.pause.restoreAtBoot();
    assert.ok(harness.calls.includes('cancelPause PROJ-2 false'));
  });

  it('a pending continue prompt is sent again with no wait armed; with one armed the note joins the held items and the mark clears', async () => {
    harness.requests.set('req_second', { key: victim, request: createRequest('req_second', { isResumePromptPending: true }) });
    harness.state.releaseSlot = () => {};
    await harness.pause.restoreAtBoot();
    await settle();
    assert.ok(harness.calls.some((call) => call.startsWith('deliver CONTINUE')));
    const second = createHarness();
    second.requests.set('req_second', { key: victim, request: createRequest('req_second', { isResumePromptPending: true }) });
    second.state.isWaitArmed = true;
    await second.pause.restoreAtBoot();
    assert.equal(second.requests.get('req_second')?.request.isResumePromptPending, undefined);
    assert.deepEqual(second.held.listPauseItems(victim).map((item) => item.kind), ['note']);
  });

  it('pause items nothing holds any more are released by kind; a live idle paused process gets its stop', async () => {
    harness.held.addPauseItem(victim, 'a fire', { kind: 'scheduler' });
    await harness.pause.restoreAtBoot();
    await settle();
    assert.deepEqual(harness.released.map((item) => item.text), ['a fire']);
    const second = createHarness();
    seedPaused(second);
    await second.pause.restoreAtBoot();
    await settle();
    assert.ok(second.calls.includes('stop'));
    assert.ok(second.calls.includes('cancelRetry'));
  });

  it('a turn running at the boot gets only what is left of the wind-down counted from the pause, not 5 minutes again', async () => {
    harness = createHarness({ windDownMs: 3_000 });
    harness.state.isTurnRunning = true;
    seedPaused(harness, Date.now() - 2_700);
    await harness.pause.restoreAtBoot();
    await settle();
    assert.deepEqual(harness.calls.filter((call) => call === 'notice' || call === 'interrupt'), ['notice'], 'the notice while time is left');
    await new Promise((resolve) => setTimeout(resolve, 700));
    await settle();
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt', 'withdraw', 'stop', 'cancelRetry']);
  });

  it('a wind-down that ran out during the restart interrupts the running turn at once, with no notice', async () => {
    harness.state.isTurnRunning = true;
    seedPaused(harness, Date.now() - 60_000);
    await harness.pause.restoreAtBoot();
    await settle();
    assert.ok(harness.calls.includes('interrupt'));
    assert.ok(!harness.calls.includes('notice'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    await settle();
    assert.deepEqual(harness.calls.slice(harness.calls.indexOf('interrupt')), ['interrupt', 'withdraw', 'stop', 'cancelRetry']);
  });

  it('a live paused process is decided only after its downtime replay: a turn the replay shows running gets its wind-down, not the stop', async () => {
    harness = createHarness({ windDownMs: 60_000 });
    let finishReplay = (): void => {};
    harness.state.adoptReplayGate = new Promise((resolve) => { finishReplay = resolve; });
    seedPaused(harness, Date.now());
    await harness.pause.restoreAtBoot();
    await settle();
    assert.ok(!harness.calls.includes('stop'), 'nothing decided on the state the restart left');
    // The replay brings the turn the CLI ran while the bot was down.
    harness.state.isTurnRunning = true;
    finishReplay();
    await settle();
    assert.ok(harness.calls.includes('notice'));
    assert.ok(!harness.calls.includes('stop'));
    await harness.pause.end(victim, { pausedRequestIds: ['req_second'], isCancelled: false });
  });
});
