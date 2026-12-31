/**
 * @description A topic whose Claude account was refused, after the account a person picked for the stopped work did not start either
 * (TGC-149): it waits, and the end of that wait keeps to what the topic was told — not the same failing account again, not one paid per
 * request — and lasts until an agent is really up. Run over the functions of `bot.ts` as they stand there, a real `StateStore` and the
 * wake rules themselves (`accountLoad/wakeAdmission.ts`); the queue is the one step in the middle, and admits the best candidate at once.
 * What the move does before the wait: `topicMovesWiring.test.ts`, `pickDuringLimitDecisionE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as wakeAdmission from '../accountLoad/wakeAdmission';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';
import { StateStore } from '../state';
import type { ClaudeProfileUsageView } from '../utils/claudeUsage';
import { getClaudeLaunchChainScope, type FallbackChainEntry } from '../utils/fallbackChain';
import type { FailedPick } from '../utils/stoppedWorkMove';
import { createBotFunctions } from './botSource';
import { removeStoreFolder } from './stateStoreTestKit';

const key = makeTelegramKey(-1001111111111, 11);
const buildRung = (profile: string): Extract<FallbackChainEntry, { backend: 'claude' }> => ({ backend: 'claude', profile, model: null });
const refused = buildRung('refused');
const failedPick: FailedPick = { to: buildRung('picked'), error: 'the agent did not start', isTold: true };

function createView(name: string): ClaudeProfileUsageView {
  return {
    name,
    configDir: null,
    loggedIn: true,
    email: null,
    subscriptionType: null,
    usage: undefined,
    limitedUntil: null,
    billing: name === 'console-paid' ? 'api' : 'subscription',
    creditExhaustedAt: null,
  };
}

describe('the wait for a Claude account after a pick that did not start', () => {
  let dataDir: string;
  let state: StateStore;
  let views: Map<string, ClaudeProfileUsageView>;
  /** The accounts on which `claude` does not start. */
  let broken: Set<string>;
  /** Accounts whose agent is gone again before its first prompt. */
  let losingPrompts: Set<string>;
  /** Every start, by the account it was made on. */
  let starts: string[];
  /** A person's pick made while the end of the wait is under way. */
  let pickUnderWay: 'fails' | 'carriesOn' | null;
  /** The agent of a person's pick is up, and has the work, by the time the first prompt of the end of the wait is found lost. */
  let isPickUpDuringPrompt: boolean;
  let isWorkCarriedElsewhere: boolean;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-account-wait-'));
    state = new StateStore(dataDir);
    await state.init();
    views = new Map(['refused', 'picked', 'other', 'console-paid'].map((name) => [name, createView(name)]));
    broken = new Set();
    losingPrompts = new Set();
    starts = [];
    pickUnderWay = null;
    isPickUpDuringPrompt = false;
    isWorkCarriedElsewhere = false;
    for (const name of views.keys()) await state.upsertClaudeProfileRecord(name, { loggedIn: true });
    await state.setFallbackChain([buildRung('console-paid'), buildRung('picked'), buildRung('other')]);
    await state.setClaudeProfileOverride(key, 'picked', 'operator');
  });

  afterEach(() => removeStoreFolder(dataDir, [state]));

  const setView = (name: string, change: Partial<ClaudeProfileUsageView>): void => {
    const view = views.get(name);
    assert.ok(view);
    views.set(name, { ...view, ...change });
  };
  const signedOut = { loggedIn: false };
  const limited = { limitedUntil: new Date(Date.now() + 60 * 60_000).toISOString() };

  function createBot(): { waitAfterFailedPick: (failed: FailedPick) => Promise<void>; runRound: () => Promise<void>; noteAgentOfPickUp: () => () => void } {
    const readAccount = (): string => state.resolveClaudeProfileName(key);
    const move = {
      shared: { interruption: {} as { failedPick?: FailedPick } },
      conversationEnd: null,
      get isWorkCarriedElsewhere() { return isWorkCarriedElsewhere; },
      takeOver: () => undefined,
      noteWorkCarried: () => undefined,
      // A pick under way carries the work on, or hands it back.
      checkIsLeading: async () => pickUnderWay === null,
      takeBack: () => {
        const isHandedBack = pickUnderWay === 'fails';
        pickUnderWay = null;
        return isHandedBack;
      },
      end: () => undefined,
    };
    const functions = createBotFunctions<string, unknown[]>(['moveOffRefusedClaudeAccount', 'waitForClaudeAccount', 'releaseAccountWait', 'endAccountWaitOfMove', 'endLimitWaitOfMove', 'getWakeCandidatesOf', 'recordWakeAdmissionMove', 'getWakeAccountView', 'resolveWakeAccount'], {
      ...wakeAdmission,
      getClaudeLaunchChainScope,
      keyToString,
      claudeAuthRefusalWords: { signedOut: 'signed out' },
      state,
      markClaudeAccountRefused: async () => setView('refused', signedOut),
      moveInterruptedWork: async () => 'noTarget',
      surfaceLoggedOutNotice: async () => undefined,
      checkIsTelegramKey: () => true,
      requestWakeUpEngine: null,
      requestLimitWaitAnswerDeps: null,
      readWakeAccounts: () => ({ nowMs: Date.now(), views: [...views.values()], viewsByName: views, places: null, expiredApiNames: new Set() }),
      getClaudeProfileUsageView: (name: string) => views.get(name),
      getThreadClaudeModel: () => null,
      ENV: {},
      checkIsServedConversation: () => true,
      checkIsClaudeProfileBackend: () => true,
      checkNeedsColdWakeSlot: () => true,
      awaitColdWakeSlot: async () => {
        const candidates: unknown = functions.getWakeCandidatesOf(key, null);
        assert.ok(Array.isArray(candidates));
        const [account] = candidates;
        if (account === undefined) return { kind: 'cancelled' };
        await functions.recordWakeAdmissionMove(key, account);
        return { kind: 'admitted', account };
      },
      topicMoves: { begin: () => move },
      getArmedUsageLimit: () => null,
      getArmedApiRetry: () => null,
      cancelApiRetry: () => undefined,
      autoContinueOffNoticedThreads: new Set(),
      readInterruption: () => ({}),
      getTopicFallbackPosition: () => buildRung(readAccount()),
      applyClaudeProfileToThread: async () => 'inactive',
      resumeTopicOnNewSession: async (_key: SessionKey, { onAgentUp }: { onAgentUp?: () => () => void }) => {
        starts.push(readAccount());
        if (broken.has(readAccount())) return false;
        const restoreWait = onAgentUp?.();
        if (!losingPrompts.has(readAccount())) return true;
        isWorkCarriedElsewhere = isPickUpDuringPrompt;
        restoreWait?.();
        return false;
      },
    });
    return {
      waitAfterFailedPick: async (failed) => {
        move.shared.interruption = { failedPick: failed };
        await functions.moveOffRefusedClaudeAccount(key, { from: refused, reason: 'signedOut', refusal: {}, ownChoices: [], move });
      },
      runRound: async () => {
        for (const wait of state.listClaudeAccountWaits()) await functions.releaseAccountWait(wait.key, wait.sinceMs);
      },
      noteAgentOfPickUp: () => {
        const restoreWait: unknown = functions.endLimitWaitOfMove(key, { ...move, isWorkCarriedElsewhere: false });
        assert.ok(typeof restoreWait === 'function');
        return () => { restoreWait(); };
      },
    };
  }

  it('the picked account still reads as usable: it is not started again, and the topic goes on once the one its work stopped on is signed in', async () => {
    setView('other', signedOut);
    const bot = createBot();
    await bot.waitAfterFailedPick(failedPick);
    await bot.runRound();
    assert.deepEqual(starts, [], 'the only free account is the one that just failed');
    assert.equal(state.checkIsWaitingForClaudeAccount(key), true);
    setView('refused', { loggedIn: true });
    await bot.runRound();
    assert.deepEqual(starts, ['refused']);
    assert.equal(state.checkIsWaitingForClaudeAccount(key), false, 'the agent is up');
  });

  it('the picked account is at its limit, and the list holds one paid per request: the topic waits, as it was told, and goes to a free one', async () => {
    setView('other', signedOut);
    setView('picked', limited);
    const bot = createBot();
    await bot.waitAfterFailedPick(failedPick);
    await bot.runRound();
    assert.deepEqual(starts, [], 'nobody asked for a move that costs money');
    setView('other', { loggedIn: true });
    await bot.runRound();
    assert.deepEqual(starts, ['other']);
  });

  it('a pick of the other program that failed: the same, no paid account by itself', async () => {
    for (const name of ['other', 'picked']) setView(name, signedOut);
    await state.setClaudeProfileOverride(key, 'refused', 'signIn');
    const bot = createBot();
    await bot.waitAfterFailedPick({ ...failedPick, to: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5.5' } });
    await bot.runRound();
    assert.deepEqual(starts, []);
  });

  it('the next account does not start either: the wait goes on, through a restart too, and that account is not tried round after round', async () => {
    broken.add('other');
    const bot = createBot();
    await bot.waitAfterFailedPick(failedPick);
    await bot.runRound();
    assert.deepEqual(starts, ['other']);
    assert.equal(state.checkIsWaitingForClaudeAccount(key), true, 'no agent is up');
    await state.flush();
    state = new StateStore(dataDir);
    await state.init();
    const restarted = createBot();
    await restarted.runRound();
    assert.deepEqual(starts, ['other']);
    setView('refused', { loggedIn: true });
    await restarted.runRound();
    assert.deepEqual(starts, ['other', 'refused']);
    assert.equal(state.checkIsWaitingForClaudeAccount(key), false);
  });

  it('the agent came up and was gone before its first prompt: the wait goes on, with that account left out', async () => {
    losingPrompts.add('other');
    const bot = createBot();
    await bot.waitAfterFailedPick(failedPick);
    const sinceMs = state.getClaudeAccountWait(key)?.sinceMs;
    await bot.runRound();
    await bot.runRound();
    assert.deepEqual(starts, ['other']);
    assert.equal(state.getClaudeAccountWait(key)?.sinceMs, sinceMs, 'the same wait');
    setView('refused', { loggedIn: true });
    await bot.runRound();
    assert.deepEqual(starts, ['other', 'refused']);
    assert.equal(state.checkIsWaitingForClaudeAccount(key), false);
  });

  it('that wait does not go on when the agent of a pick has the work by then', async () => {
    losingPrompts.add('other');
    isPickUpDuringPrompt = true;
    const bot = createBot();
    await bot.waitAfterFailedPick(failedPick);
    await bot.runRound();
    assert.deepEqual(starts, ['other']);
    assert.equal(state.checkIsWaitingForClaudeAccount(key), false);
  });

  it('it goes on while the agent of the pick only starts, ends once that one is up, and is back when its own first prompt is lost', async () => {
    losingPrompts.add('other');
    const bot = createBot();
    await bot.waitAfterFailedPick(failedPick);
    await bot.runRound();
    const wait = state.getClaudeAccountWait(key);
    assert.ok(wait, 'the agent of the pick may still not start');
    const restoreWait = bot.noteAgentOfPickUp();
    assert.equal(state.checkIsWaitingForClaudeAccount(key), false, 'or the next round would send a second «continue»');
    restoreWait();
    assert.deepEqual(state.getClaudeAccountWait(key), wait, 'the same wait');
  });

  it('an account picked during the wait is taken as picked', async () => {
    const bot = createBot();
    await bot.waitAfterFailedPick(failedPick);
    await state.setClaudeProfileOverride(key, 'console-paid', 'operator');
    await bot.runRound();
    assert.deepEqual(starts, ['console-paid'], 'a person named it');
  });

  it('a pick made as the wait ends takes the work; with its agent not started the end of the wait goes on with it', async () => {
    const bot = createBot();
    await bot.waitAfterFailedPick(failedPick);
    pickUnderWay = 'fails';
    await bot.runRound();
    assert.deepEqual(starts, ['other']);
    assert.equal(state.checkIsWaitingForClaudeAccount(key), false);
    await bot.waitAfterFailedPick(failedPick);
    pickUnderWay = 'carriesOn';
    await bot.runRound();
    assert.deepEqual(starts, ['other'], 'the pick starts its own agent');
    assert.equal(state.checkIsWaitingForClaudeAccount(key), false, 'nothing is left to wait for');
  });

  it('without a pick that failed the list decides, the account paid per request with it', async () => {
    await state.setClaudeProfileOverride(key, 'refused', 'limit');
    setView('refused', signedOut);
    await state.setWaitingForClaudeAccount(key, true);
    await createBot().runRound();
    assert.deepEqual(starts, ['console-paid']);
  });
});
