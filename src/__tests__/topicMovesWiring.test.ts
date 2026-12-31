/**
 * @description How `bot.ts` uses the moves of one topic that run at once (`utils/topicMoves.ts`, its rules: `topicMoves.test.ts`): who
 * begins a move and when, who gives way where. The composition root cannot be imported by a test, so the places are read in its source.
 * What a person sees of it: `pickDuringLimitDecisionE2e.test.ts` (a pick while the bot decides), `fallbackSwitchE2e.test.ts` and
 * `fallbackSwitchOpenCodeE2e.test.ts` (one while it moves the topic), `apiBilledAccountE2e.test.ts` (one after a used-up credit).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ClaudeModelMove } from '../claudeModels';
import { keyToString, type SessionKey } from '../sessionKey';
import { checkIsSameFallbackAccount, checkIsSameFallbackEntry, type FallbackChainEntry } from '../utils/fallbackChain';
import { checkIsNewFailedPick, chooseAfterFailedPick, moveStoppedWork, type OwnChoice } from '../utils/stoppedWorkMove';
import { getFallbackEntryRunning } from '../utils/fallbackSwitchNotice';
import { KeyedInFlight } from '../utils/keyedInFlight';
import { decideOperatorSwitch } from '../utils/operatorSwitchPlan';
import { holdForLastPick, TopicMoves, type ConversationEnd } from '../utils/topicMoves';
import { botSource, createBotFunctions, getFunctionBody, getSourceSlice } from './botSource';

/** `source` without its comments: a word in one is no code. */
const dropComments = (source: string): string => source.replace(/^\s*(?:\/\/|\/?\*).*$/gm, '');

/** What `name` runs from its start up to `marker`, which must be there. */
function getCodeBefore(name: string, marker: string): string {
  const body = dropComments(getFunctionBody(name));
  const end = body.indexOf(marker);
  assert.ok(end > 0, `${name}: ${marker} is in the source`);
  return body.slice(0, end);
}

/** The picks that are ports of a module, not functions. */
const pickThatWaited = getSourceSlice('const pendingOpenCodeMoves = createPendingOpenCodeMoves({', '\n});');
const generalPickOfWaitingTopic = getSourceSlice('moveWaiting: ', '\n  })),');
const openCodeAccountPick = getSourceSlice('pickOpenCodeProfile: async (key, profile) => {', '\n  },');

describe('the moves of one topic in bot.ts (TGC-143)', () => {
  it('the bot begins its move before it decides, so a pick made during the decision is known to it: a usage limit, a used-up credit, a refused sign-in', () => {
    const begun = 'const move = beginMoveOfInterruptedWork(key, ';
    for (const handler of ['announceUsageLimitOrSwitch', 'handleBalanceExhausted']) {
      const body = getFunctionBody(handler);
      assert.match(body, /\} finally \{\n\s*move\.end\(\);/, `${handler}: ended whatever happens`);
    }
    assert.doesNotMatch(getCodeBefore('announceUsageLimitOrSwitch', begun), /\bawait\b/, 'a limit');
    assert.ok(getFunctionBody('announceUsageLimitOrSwitch').indexOf(begun) < getFunctionBody('announceUsageLimitOrSwitch').indexOf('await planFallbackSwitch('));
    // Its one earlier wait is the branch of a repeated refusal, which returns: nothing is decided there.
    const balance = getCodeBefore('handleBalanceExhausted', begun);
    assert.match(balance, /if \(balanceExhaustedNoticedThreads\.has\(k\)\) \{[^]*?await announceLimitWait\([^\n]*\n\s*return;\n\s*\}/);
    assert.equal(balance.match(/\bawait\b/g)?.length, 1, 'a used-up credit');
    assert.match(getFunctionBody('decideAfterUsedUpBalance'), /plan = await planFallbackSwitch\(/, 'decided inside the move');
    // The earlier waits are the two ways out with no move at all.
    const refusal = getCodeBefore('handleClaudeAuthRefusal', begun);
    assert.equal(refusal.match(/\bawait\b/g)?.length, 2, 'a refused sign-in');
    assert.equal(refusal.match(/await surfaceLoggedOutNotice\(key\);\n\s*return;/g)?.length, 2);
    assert.match(getFunctionBody('beginMoveOfInterruptedWork'), /topicMoves\.begin\(keyToString\(key\), \{ isPick: false \}\)/);
  });

  it('a used-up credit marks the Claude account it was met on: the one the topic runs on, or the one behind its OpenCode account', async () => {
    const marked: string[] = [];
    const run = (position: object, cls: object) => createBotFunctions(['handleBalanceExhausted'], {
      getTopicFallbackPosition: () => position,
      state: { setClaudeProfileCreditExhausted: (name: string) => marked.push(name) },
      t: () => '',
      getBalanceSpentLine: () => '',
    }).handleBalanceExhausted({ platform: 'telegram', space: '-1001111111111', thread: '7' }, { kind: 'usageLimit', isBalanceExhausted: true, ...cls });
    await run({ backend: 'claude', profile: 'console', model: null }, {});
    await run({ backend: 'opencode', providerId: 'claude-agent', modelId: 'opus', account: 'agent' }, { limitedClaudeAccount: 'work' });
    await run({ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }, {});
    assert.deepEqual(marked, ['console', 'work']);
  });

  it('after the decision the bot looks where a person picked before it takes a place of its own, also when it planned to stay', () => {
    const target = getFunctionBody('findWorkTarget');
    assert.ok(target.indexOf('await findPickedPlace(key, move)') < target.indexOf("if (plan.action !== 'auto') return null;"));
    for (const handler of ['announceUsageLimitOrSwitch', 'decideAfterUsedUpBalance']) {
      assert.match(getFunctionBody(handler), /plan = await planFallbackSwitch\([^]*?const outcome = await moveInterruptedWork\(key, plan, move/, handler);
    }
    assert.match(getFunctionBody('moveInterruptedWork'), /findTarget: \(\) => findWorkTarget\(key, plan, move\)/);
  });

  it('a work that stays lets the topic go before its notice: a pick from there on carries the work on itself', () => {
    const limit = getFunctionBody('announceUsageLimitOrSwitch');
    const end = limit.indexOf('\n    move.end();');
    assert.ok(end > limit.indexOf("if (outcome === 'overtaken' || outcome === 'moved') return;") && end < limit.indexOf('await announceLimitWait('));
    const balance = getFunctionBody('decideAfterUsedUpBalance');
    assert.match(balance, /\n {2}move\.end\(\);\n {2}if \(plan\.action === 'offer'\) \{/);
  });

  it('a move that FAILS after a newer pick took the work over says nothing: the topic heard the pick (review of round 11, Warning 1)', () => {
    const move = getFunctionBody('switchTopicToFallbackEntryNow');
    const sameOpenCode = move.slice(move.indexOf("} else if (to.backend === 'opencode' && !checkIsFallbackMoveAcrossBackends("), move.indexOf('// Onto the other backend'));
    assert.match(sameOpenCode, /\} catch \(e\) \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(!await move\.checkIsLeading\(\)\) return giveWay\(\);\n\s*throw e;\n\s*\}/, 'another OpenCode account or model');
    // Every way of the move that can throw asks first, and none re-throws without it.
    const catches = [...move.matchAll(/\} catch \(e\) \{\n([^]*?)\n {4}\}/g)].map((found) => found[1]);
    assert.equal(catches.length, 3, 'another Claude account, OpenCode, the other backend');
    for (const handler of catches) {
      const asked = handler.indexOf('if (!await move.checkIsLeading()) return giveWay();');
      assert.ok(asked >= 0 && asked < handler.indexOf('throw e;'), handler);
    }
  });

  it("General's model reaches the topics alone: for a tracker issue under a move it is no pick (review of round 11, Warning 2)", () => {
    assert.match(botSource, /topicMoves\.noteModelPickedForAll\(\(topicKey\) => checkIsTelegramKey\(keyFromString\(topicKey\)\) && !state\.checkHasClaudeModelChoice\(topicKey\)\);/);
    assert.equal(botSource.match(/noteModelPickedForAll\(/g)?.length, 1);
  });

  it('of two picks made within a moment the last one wins: each looks once more right before it ends the conversation (review of round 11, Warning 3)', () => {
    for (const pick of ['executeBackendSwitch', 'startAgentByCommand']) {
      const body = dropComments(getFunctionBody(pick));
      const look = body.search(/const lastPickEnding = await holdForLastPick\(/);
      const change = body.indexOf('await move.runSwitch(');
      assert.ok(look > 0 && look < change, pick);
      assert.doesNotMatch(body.slice(body.indexOf('\n', look), change).replace(/if \(lastPickEnding === null\) \{[^]*?\n {4,6}\}\n/, ''), /\bawait\b/, `${pick}: nothing is awaited between the look and the switch`);
    }
    // The picks that stay in the conversation say that they took the topic's place.
    for (const pick of ['decideAndMakeOperatorSwitch', 'moveThreadToClaudePickNow', 'followGeneralOpenCode', 'moveTopicOffRemovedOpenCodeLogin']) {
      assert.match(getFunctionBody(pick), /move\.notePlacePicked\(\)/, pick);
    }
    assert.match(pickThatWaited, /move\.notePlacePicked\(\)/, 'the pick that waited for the turn\'s end');
    assert.match(openCodeAccountPick, /move\.notePlacePicked\(\)/, 'an OpenCode account');
  });

  it('a start command that leaves the conversation, and a sign-in that goes on, say at once that no wait of an older move is to come back (TGC-149)', () => {
    assert.match(dropComments(getFunctionBody('startAgentByCommand')), /leaveHandOver\(key, move\.shared, undefined\);\s*move\.takeOver\(\);\s*move\.noteWorkCarried\(true\);/);
    assert.match(getSourceSlice('carryOn: (key, claim) =>', '\n  }),'), /move\.takeOver\(\);\s*move\.noteWorkCarried\(true\);/);
  });

  it('every pick of a person begins as one, ahead of what it waits for', () => {
    const begin = getSourceSlice('async function runAsPick<', '\n}\n');
    assert.match(begin, /const move = topicMoves\.begin\(keyToString\(key\), \{ isPick: true \}\);\n\s*try \{\n\s*await move\.waitForSwitch\(\);/);
    for (const pick of ['handleAgentStart', 'makeOperatorSwitch', 'moveThreadToClaudePick', 'followGeneralOpenCode', 'moveTopicOffRemovedOpenCodeLogin']) {
      assert.match(getFunctionBody(pick), /runAsPick\(key, /, pick);
    }
    assert.match(pickThatWaited, /runAsPick\(key, /, 'the pick that waited for the turn\'s end');
    assert.match(openCodeAccountPick, /runAsPick\(key, /, 'an OpenCode account');
    // The mark that General's choice is still to come goes in the same tick: looking the account up first, neither the mark nor the pick was
    // there for a decision under way to see.
    assert.match(generalPickOfWaitingTopic, /^moveWaiting: \(key, choice\) => runAsPick\(key, /, "General's OpenCode choice in a topic that waits for a limit");
    assert.match(botSource, /runModelPick: \(key, pick\) => runAsPick\(key, /, 'a model');
    assert.equal(botSource.match(/topicMoves\.begin\(/g)?.length, botSource.match(/topicMoves\.begin\([^\n]*\{ isPick: /g)?.length, 'every begin says whose move it is');
  });

  it('an effort pick and every move of the topic between OpenCode accounts and between programs wait for each other in the one queue of the topic', () => {
    assert.match(getSourceSlice('} = createModelProviders({', '\n});'), /\n\s*runInTransition: runCommandSessionTransition,\n/, 'the pick');
    assert.match(getFunctionBody('applyOpenCodeAccountMove'), /return runCommandSessionTransition\(key, /, 'the bot\'s move and a person\'s');
    assert.match(getSourceSlice('const openCodeForAllTopics = createOpenCodeForAllTopics({', '\n});'), /runInTransition: \(key, move\) => runCommandSessionTransition\(key, /, "General's change");
    assert.match(botSource, /new ConversationEndings<SessionKey>\(\{[^\n]*runTransition: runCommandSessionTransition \}\)/, 'a move to the other program');
  });
});

describe('a command that ends the conversation in bot.ts (TGC-178)', () => {
  const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '7' };

  /** The second half of a move, with a command that ends the conversation while the agent starts, or before it. */
  async function resume({ isPick, end, when }: { isPick: boolean; end: ConversationEnd; when: 'beforeTheStart' | 'duringTheStart' }): Promise<string[]> {
    const steps: string[] = [];
    const moves = new TopicMoves<{ handOver?: { text: string; isMessageCarried: boolean } }>(() => ({}), { updateWaitLimitMs: 60_000 });
    const move = moves.begin(keyToString(key), { isPick });
    move.shared.handOver = { text: 'bridge', isMessageCarried: true };
    if (when === 'beforeTheStart') moves.endConversation(keyToString(key), end);
    const bot = createBotFunctions<'resumeTopicOnNewSession', [object, object]>(['resumeTopicOnNewSession'], {
      keyToString,
      ensureAgentSession: async () => {
        steps.push('start');
        if (when === 'duringTheStart') moves.endConversation(keyToString(key), end);
        return { ok: true, message: '' };
      },
      deliverPromptOrBuffer: async (_key: object, text: string) => { steps.push(`prompt ${text}`); return 'forwarded'; },
      tellMessageNotRead: () => { steps.push('message lost'); },
    });
    await bot.resumeTopicOnNewSession(key, { move, getFirstPrompt: () => ({ text: 'continue', carriedRequestIds: [] }) });
    return steps;
  }

  it('nothing is sent once it ended, by the bot or by a pick, and a message that only the first prompt carried is told as not read', async () => {
    for (const isPick of [false, true]) {
      for (const end of ['quit', 'replaced'] as const) {
        assert.deepEqual(await resume({ isPick, end, when: 'duringTheStart' }), ['start', 'message lost'], `${isPick ? 'a pick' : 'the bot'}, ${end}`);
      }
    }
  });

  it('no agent is started in a topic that was quit; after `/new` a pick still brings one up where it took the topic', async () => {
    assert.deepEqual(await resume({ isPick: false, end: 'quit', when: 'beforeTheStart' }), ['message lost']);
    assert.deepEqual(await resume({ isPick: true, end: 'quit', when: 'beforeTheStart' }), ['message lost']);
    assert.deepEqual(await resume({ isPick: true, end: 'replaced', when: 'beforeTheStart' }), ['start', 'message lost']);
  });

  it('every such command says so, ahead of anything it waits for', () => {
    const quit = getSourceSlice("command(['quit', 'q'], async (_ctx, key) => {", '\n});');
    const quitAll = getSourceSlice("command('quitall', async (_ctx, key) => {", '\n});');
    for (const [name, code, marker] of [
      ['/quit', quit, "topicMoves.endConversation(keyToString(key), 'quit');"],
      ['/quitall', quitAll, "topicMoves.endConversation(keyToString(bKey), 'quit');"],
      ['/sleep', getFunctionBody('runTopicSleep'), "topicMoves.endConversation(kStr, 'quit');"],
      ['/unbind', getFunctionBody('unbindThread'), "topicMoves.endConversation(kStr, 'quit');"],
      ['a deleted topic', getFunctionBody('clearInMemoryThreadState'), "topicMoves.endConversation(k, 'quit');"],
      ['/new', getFunctionBody('startFreshSessionForNew'), "topicMoves.endConversation(keyToString(key), 'replaced');"],
      ['a pick from /sessions', getFunctionBody('resumeSessionByIndex'), "topicMoves.endConversation(keyToString(key), 'replaced');"],
    ] as const) {
      const at = dropComments(code).indexOf(marker);
      assert.ok(at > 0, name);
      // `/quitall` asks first whether it is General, and answers there.
      const before = dropComments(code).slice(0, at).replace(/if \(!checkIsGeneral\(key\)\) \{[^}]*\}/, '');
      assert.doesNotMatch(before.replace(/await onExpired\(\);/, '').replace(/await Promise\.all\(conversations\.map\(/, ''), /\bawait\b/, name);
    }
    assert.doesNotMatch(getFunctionBody('releaseThreadSession'), /endConversation/, 'the bot also releases a stuck conversation, whose work goes on');
  });
});

describe('a picked account that does not start, in bot.ts (TGC-149)', () => {
  const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '7' };
  type ClaudeRung = Extract<FallbackChainEntry, { backend: 'claude' }>;
  const buildRung = (profile: string): ClaudeRung => ({ backend: 'claude', profile, model: null });
  const openCodeRung: FallbackChainEntry = { backend: 'opencode', providerId: 'openai', modelId: 'gpt' };
  const free = (profile: string): OwnChoice => ({ to: buildRung(profile), isPaidPerRequest: false });
  const paid = (profile: string): OwnChoice => ({ to: buildRung(profile), isPaidPerRequest: true });
  type StoppedBy = 'announceUsageLimitOrSwitch' | 'decideAfterUsedUpBalance' | 'moveOffRefusedClaudeAccount';
  const everyStop: readonly StoppedBy[] = ['announceUsageLimitOrSwitch', 'decideAfterUsedUpBalance', 'moveOffRefusedClaudeAccount'];

  /** What a pick and a move of the bot run through, from the tap to the prompt. */
  const realFunctions = [
    'beginMoveOfInterruptedWork', 'readInterruption', 'moveInterruptedWork', 'findWorkTarget', 'findPickedPlace', 'peekPickedPlace', 'tellFailedPick',
    'runAsPick', 'makeOperatorSwitch', 'decideAndMakeOperatorSwitch', 'applyClaudePick', 'executeBackendSwitch',
    'switchTopicToFallbackEntry', 'switchTopicToFallbackEntryNow', 'checkIsFallbackMoveAcrossBackends', 'getOpenCodeEntryRunning', 'leaveHandOver', 'resumeTopicOnNewSession',
    'handleAgentStopped', 'returnToStoppedWork', 'endLimitWaitOfMove', 'endAccountWaitOfMove',
  ];

  /**
   * A topic's records. `isWaitArmed`: it waits for the reset; `isLimitStanding`: the limit that stopped it is not settled — the armed wait, or with
   * «wait for the reset» off the limit alone.
   */
  interface Topic { family: 'claude' | 'opencode'; claudeRecord: { name: string; source: string } | null; generalAccount: string; isAgentUp: boolean; isWaitArmed: boolean; isLimitStanding: boolean; isAccountAwaited?: boolean; rearmed?: object; areQuestionsClosed?: boolean; claudeModel?: string; openCodeModel: string | null }

  /** What stops the work, and what a person does while the bot decides. */
  interface Stop {
    /** The bot's own choices; `null`: the automatic switch is off. */
    choices: OwnChoice[] | null;
    /** A Claude account, or `opencode`. */
    picked: string | null;
    /** Where no agent starts. */
    broken: string[];
    /** The agent is still there; `false`: per-turn mode, or an idle stop. */
    isAgentUp?: boolean;
    /** «Wait for the reset» is on, so a limit arms the wait before the bot decides. */
    isWaitOn?: boolean;
    /** The other program is started by the tap on «Continue» under the hand-over question (`/opencode`). */
    isSwitchConfirmed?: boolean;
    /** The pick is a tap on «Switch to …» under a limit notice, which reads the outcome (`takeFallbackSwitchOffer`). */
    isOfferTapped?: boolean;
    /** A `/quitall` comes while the process of a live agent is replaced for the pick. */
    isQuitDuringRestart?: boolean;
    /** What becomes of the first prompt written at the picked place: the agent is gone again, or its write breaks off. */
    firstPrompt?: 'noSession' | 'throws';
    /** The conversation is quit while that prompt is on its way. */
    isQuitDuringPrompt?: boolean;
    /** A second pick, made while that prompt is on its way: a Claude account, or `opencode` by its command. */
    pickedDuringPrompt?: string;
    /** That prompt fails while the second pick is still starting; otherwise once it is over. */
    isSecondPickSlow?: boolean;
    /** That prompt fails while the agent of the second pick, which has the work already, is starting. */
    isSecondPickStarting?: boolean;
    /** The agent of the second pick is up, and its own first prompt reaches nobody. */
    isSecondPromptLost?: boolean;
    /** The first prompt arrived, and noting its turn fails: the state file cannot be written. */
    isTrackingBroken?: boolean;
    /** The account picked in General while the process of a live agent is replaced for the pick. */
    generalPickedDuringRestart?: string;
    /** The account a person had picked in the topic before; without one it follows General. */
    accountBefore?: string;
  }

  const startError = 'exit 1';

  /** The wait for the reset as it is armed: it ends on another account, at its third attempt. */
  const armedWait = {
    kind: 'usageLimit', attempt: 3, attemptsByKind: { usageLimit: 3 }, fireAt: 4_000_000_000_000,
    limitWait: { kind: 'afterReset', resetAt: 3_999_999_000_000, fireAt: 4_000_000_000_000 }, resumeOn: buildRung('home'),
  };

  /**
   * A topic on the account `main` whose work `stoppedBy` stops, in the bot's REAL functions: the pick, the switch, the start of the agent and the
   * bot's own move. Only what they do to the world stands in: the topic's records, the process of its agent, the armed wait, the messages.
   */
  function createTopic<Entry extends string>(entry: Entry, { choices, picked, broken, isAgentUp = false, isWaitArmed = false, isSwitchConfirmed = false, isOfferTapped = false, isQuitDuringRestart = false, firstPrompt, isQuitDuringPrompt = false, pickedDuringPrompt, isSecondPickSlow = false, isSecondPickStarting = false, isSecondPromptLost = false, isTrackingBroken = false, accountBefore, generalPickedDuringRestart }: Omit<Stop, 'isWaitOn'> & { isWaitArmed?: boolean }, otherEntries: string[] = []) {
    const steps: string[] = [];
    const topic: Topic = { family: 'claude', claudeRecord: accountBefore === undefined ? null : { name: accountBefore, source: 'operator' }, generalAccount: 'main', isAgentUp, isWaitArmed, isLimitStanding: true, openCodeModel: null };
    const topicMoves = new TopicMoves<Record<string, unknown>>(() => ({ isBackgroundStopUntold: false, isProcessLost: false }), { updateWaitLimitMs: 60_000 });
    const getAccount = (): string => topic.claudeRecord?.name ?? topic.generalAccount;
    const getPlace = (): string => (topic.family === 'claude' ? getAccount() : 'opencode');
    const getPosition = (): FallbackChainEntry => (topic.family === 'claude' ? buildRung(getAccount()) : openCodeRung);
    const getName = (rung: FallbackChainEntry): string => (rung.backend === 'claude' ? rung.profile : 'opencode');
    const say = (text: string): void => { steps.push(text); };
    const plan = { ...(choices?.length ? { action: 'auto', to: choices[0].to } : { action: 'none' }), from: buildRung('main'), earliest: null, ownChoices: choices };
    let harnessError: unknown;
    const pick = async (): Promise<void> => {
      if (picked === null) return;
      try {
        if (isSwitchConfirmed) {
          await bot.executeBackendSwitch(key, openCodeRung, { isBridged: true });
          return;
        }
        if (isOfferTapped) {
          say(`answer: ${Object(await bot.switchTopicToFallbackEntry(key, buildRung('main'), buildRung(picked), { isAnnounced: false })).notice}`);
          return;
        }
        const outcome = Object(await bot.makeOperatorSwitch(key, picked === 'opencode' ? openCodeRung : buildRung(picked)));
        if (outcome.kind === 'refused') say(`answer: ${outcome.text}`);
      } catch (e) {
        // The process of a live agent that did not come back is an answer; anything else is a hole in this harness, which the bot would swallow.
        if (e instanceof Error && e.message === startError) say(`answer: ${e.message}`);
        else harnessError = e;
      }
    };
    let secondPick: Promise<unknown> = Promise.resolve();
    let noteSecondStart = (): void => {};
    const secondStart = new Promise<void>((resolve) => { noteSecondStart = resolve; });
    const pickDuringPrompt = async (second: string): Promise<void> => {
      if (second === 'opencode') topic.isAgentUp = false;
      secondPick = Promise.resolve(second === 'opencode' ? bot.executeBackendSwitch(key, openCodeRung, { isBridged: true }) : bot.makeOperatorSwitch(key, buildRung(second)))
        .catch((e) => { harnessError = e; });
      if (isSecondPickStarting) await secondStart;
      else if (!isSecondPickSlow) await secondPick;
    };
    /** The stop of the agent the topic leaves ends later than the switch, and says so (`handleAgentStopped`). */
    let stopUnderWay: Promise<void> | null = null;
    const adapter = { setModel: async () => { topic.openCodeModel = 'openai/gpt'; return null; }, checkIsActive: () => topic.isAgentUp, stopSessionAndWait: async () => { await stopUnderWay; } };
    const ensureAgent = async (): Promise<{ ok: boolean; message: string }> => {
      if (topic.isAgentUp) return { ok: true, message: '' };
      if (isSecondPickStarting && getPlace() === pickedDuringPrompt) {
        noteSecondStart();
        // Long enough for the prompt of the first pick to fail: that takes no timer.
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      }
      topic.isAgentUp = !broken.includes(getPlace());
      steps.push(`start on ${getPlace()}${topic.isAgentUp ? '' : ' failed'}`);
      return { ok: topic.isAgentUp, message: '' };
    };
    const bot = createBotFunctions<string, unknown[]>([
      entry, ...otherEntries, ...realFunctions,
    ], {
      keyToString,
      topicMoves,
      limitMovesUnderWay: new KeyedInFlight(),
      moveStoppedWork,
      checkIsNewFailedPick,
      chooseAfterFailedPick,
      checkIsSameFallbackAccount,
      checkIsSameFallbackEntry,
      decideOperatorSwitch,
      holdForLastPick,
      getFallbackEntryRunning,
      buildBackendSwitchNotStartedNotice: (target: { profile?: string }) => `not started ${target.profile ?? 'opencode'}`,
      console: { log: () => {}, warn: () => {}, error: () => {} },
      limitWaitDecisions: { begin: () => () => {} },
      planFallbackSwitch: async () => { await pick(); return plan; },
      markClaudeAccountRefused: pick,
      getArmedApiRetry: () => (topic.isWaitArmed ? armedWait : null),
      getArmedUsageLimit: () => (topic.isWaitArmed ? armedWait : null),
      armApiRetryTimer: (_key: SessionKey, arming: object) => { topic.isWaitArmed = true; topic.isLimitStanding = true; topic.rearmed = arming; },
      autoContinueOffNoticedThreads: new Set(),
      closeOpenQuestionsInBackground: () => { topic.areQuestionsClosed = true; },
      checkIsLimitWaitStanding: () => topic.isLimitStanding,
      cancelApiRetry: () => { topic.isWaitArmed = false; topic.isLimitStanding = false; },
      fallbackSwitchOffers: new Map(),
      openCodeAccountMoveStops: new Set(),
      topicsBeingPutToSleep: new Set(),
      apiRetryKicksInFlight: new Set(),
      conversationEndings: { hold: () => ({ release: () => {} }), refuseMessages: () => () => {} },
      openCodeForAllTopics: { adoptInherited: async () => {} },
      openCodeSignInWaits: { checkIsWaiting: () => false, moveAlong: () => null, end: () => {} },
      lostWorkFolding: { begin: () => () => {} },
      pendingOpenCodeMoves: { peek: () => undefined, drop: async () => {}, take: () => undefined },
      getRungOfAccountTarget: () => undefined,
      readAccountAwaitingSignIn: () => null,
      checkIsGeneralOpenCodePickedSince: () => false,
      checkIsPickBeyondLimit: async () => false,
      checkHasConversationToHandOver: async () => true,
      checkIsOpenCodeTargetOffered: async () => true,
      checkIsTelegramKey: () => true,
      checkIsGeneral: () => false,
      getTopicBackendFamily: () => topic.family,
      getTopicFallbackPosition: getPosition,
      getClaudeProfileUsability: () => 'usable',
      checkHasLostBackgroundWork: () => false,
      takeLostWorkOf: () => null,
      readHandedOverConversation: () => undefined,
      buildFallbackBridge: async () => 'bridge',
      keepClaudeModelOfMove: async () => { topic.claudeModel = 'brought'; },
      loadRecordedModel: () => topic.openCodeModel,
      saveModelPref: (_key: SessionKey, model: string) => { topic.openCodeModel = model; },
      clearModelPref: () => { topic.openCodeModel = null; },
      keepOpenCodeChoice: async () => {},
      getFallbackModelToPin: () => null,
      getBackendSwitchModelToPin: () => null,
      readRunningModelBeforeMove: () => null,
      resolveLiveClaudeProfileName: getAccount,
      state: {
        resolveClaudeProfileName: getAccount,
        setClaudeProfileOverride: async (_key: SessionKey, name: string, source: string) => { topic.claudeRecord = { name, source }; },
        liftClaudeProfileCreditExhaustion: () => {},
        getClaudePlace: () => ({ record: topic.claudeRecord, model: topic.claudeModel }),
        restoreClaudePlace: async (_key: SessionKey, place: { record: Topic['claudeRecord']; model?: string }) => { topic.claudeRecord = place.record; topic.claudeModel = place.model; },
        getLimitWaitNotice: () => undefined,
        getClaudeProfileInfo: () => undefined,
        getClaudeModel: () => null,
        checkIsWaitingForClaudeAccount: () => topic.isAccountAwaited === true,
        getClaudeAccountWait: () => undefined,
        getAgent: () => ({}),
        getClaudeAccountSource: () => topic.claudeRecord?.source ?? null,
        getTopicDefaults: () => ({ openCode: undefined }),
        checkIsOpenCodeOwed: () => false,
      },
      getThreadAdapter: () => adapter,
      // The process of a live agent is replaced; a sleeping one starts on the account at its next start.
      applyClaudeProfileToThread: async () => {
        if (!topic.isAgentUp) return 'inactive';
        steps.push(`restart on ${getAccount()}`);
        topic.generalAccount = generalPickedDuringRestart ?? topic.generalAccount;
        if (isQuitDuringRestart) {
          topicMoves.endConversation(keyToString(key), 'quit');
          topic.isAgentUp = false;
        }
        if (!broken.includes(getAccount())) return 'respawned';
        topic.isAgentUp = false;
        throw new Error(startError);
      },
      moveTopicToOtherBackend: async (_key: SessionKey, _ending: object, family: Topic['family'], account: Topic['claudeRecord'], options: { isConversationKept?: boolean } = {}) => {
        if (options.isConversationKept !== true) topic.areQuestionsClosed = true;
        if (account !== null) topic.claudeRecord = account;
        topic.family = family;
        if (topic.isAgentUp) stopUnderWay = new Promise((resolve) => { setTimeout(() => { bot.handleAgentStopped(key); resolve(); }, 5); });
        topic.isAgentUp = false;
        return false;
      },
      ensureAgentSession: ensureAgent,
      // A prompt that finds the agent asleep wakes it, as in `promptDelivery.ts`.
      deliverPromptOrBuffer: async (_key: SessionKey, text: string) => {
        const { ok } = await ensureAgent();
        if (!ok) return 'noSession';
        if (firstPrompt !== undefined && getPlace() === picked) {
          steps.push(`${text} did not reach ${getPlace()}`);
          topic.isAgentUp = false;
          if (isQuitDuringPrompt) topicMoves.endConversation(keyToString(key), 'quit');
          if (pickedDuringPrompt !== undefined) await pickDuringPrompt(pickedDuringPrompt);
          if (firstPrompt === 'throws') throw new Error(startError);
          return 'noSession';
        }
        if (isSecondPromptLost && getPlace() === pickedDuringPrompt) {
          steps.push(`${text} did not reach ${getPlace()}`);
          topic.isAgentUp = false;
          return 'noSession';
        }
        steps.push(`${text} on ${getPlace()}`);
        return 'forwarded';
      },
      requestWakeUpEngine: { trackContinuationTurn: async () => { if (isTrackingBroken) throw new Error('no space left on device'); } },
      buildLimitResumeMessage: () => ({ text: 'continue', carriedRequestIds: [] }),
      formatFallbackEntry: getName,
      formatFallbackEntryById: getName,
      buildBackendSwitchTargetOfRung: (rung: FallbackChainEntry) => ({ ...rung, ...(rung.backend === 'claude' ? { isProfilePicked: true } : {}) }),
      getPickedRung: (target: FallbackChainEntry) => (target.backend === 'claude' ? target : openCodeRung),
      getPickedOpenCodeTarget: () => null,
      formatBackendSwitchTarget: getName,
      getFallbackNoticeSource: () => null,
      getFallbackSwitchedNotice: (_from: null, to: FallbackChainEntry) => `goes on on ${getName(to)}`,
      t: (text: string, vars: Record<string, string> = {}) => [text, vars.to ?? vars.paid, vars.error].filter(Boolean).join(' '),
      replyToThread: async (_key: SessionKey, text: string) => { say(text); },
      announceLimitWait: async () => { steps.push('wait'); return { isPlainNoticePosted: true }; },
      getLimitWaitTexts: () => ({}),
      claudeAuthRefusalWords: {},
      surfaceLoggedOutNotice: async () => { steps.push('logged out'); },
      waitForClaudeAccount: async () => { steps.push('wait'); },
    });
    /** Once the agent the topic left has stopped too. */
    const settle = async (): Promise<void> => {
      await secondPick;
      await stopUnderWay;
      if (harnessError !== undefined) throw harnessError;
    };
    return { bot, steps, topic, topicMoves, pick, settle };
  }

  async function stop(stoppedBy: StoppedBy, { isWaitOn = false, ...options }: Stop): Promise<{ steps: string[]; topic: Topic }> {
    const { choices } = options;
    const { bot, steps, topic, settle } = createTopic(stoppedBy, { ...options, isWaitArmed: isWaitOn && stoppedBy === 'announceUsageLimitOrSwitch' });
    const from = buildRung('main');
    if (stoppedBy === 'announceUsageLimitOrSwitch') await bot.announceUsageLimitOrSwitch(key, {}, 1, {}, 0, true);
    else {
      const move = bot.beginMoveOfInterruptedWork(key, 'limit');
      if (stoppedBy === 'decideAfterUsedUpBalance') await bot.decideAfterUsedUpBalance(key, {}, { position: from, notice: 'credit used up', texts: {}, stopped: {}, move });
      else await bot.moveOffRefusedClaudeAccount(key, { from, reason: 'signedOut', refusal: {}, ownChoices: choices ?? [], move });
    }
    await settle();
    return { steps: steps.filter((step) => step !== 'credit used up'), topic };
  }

  const pickFailed = (place: string): string => `fallback.pickFailed ${place} backendSwitch.agentNotStarted`;
  const goesOnAt = (place: string): string[] => [`goes on on ${place}`, `start on ${place}`, `continue on ${place}`];
  const doesNotStartAt = (place: string): string[] => [`goes on on ${place}`, `start on ${place} failed`];

  it("the bot goes to its own choice once and says so, after a usage limit, a used-up credit and a refused sign-in", async () => {
    for (const stoppedBy of everyStop) {
      const { steps } = await stop(stoppedBy, { choices: [free('work'), free('home')], picked: 'spare', broken: ['spare'] });
      assert.deepEqual(steps, [...doesNotStartAt('spare'), `${pickFailed('spare')}\nfallback.pickFailedTryingOwn work`, ...goesOnAt('work')], stoppedBy);
    }
  });

  it('never to an account paid per request, not even the first in the list: the work waits, and the topic hears why', async () => {
    for (const stoppedBy of everyStop) {
      const { steps } = await stop(stoppedBy, { choices: [paid('console')], picked: 'spare', broken: ['spare'], isWaitOn: true });
      const last = steps.slice(-2);
      assert.deepEqual(last, [`${pickFailed('spare')}\nfallback.pickFailedOnlyPaid console`, 'wait'], stoppedBy);
      assert.doesNotMatch(steps.join('\n'), /on console/, stoppedBy);
      const other = await stop(stoppedBy, { choices: [paid('console'), free('home')], picked: 'spare', broken: ['spare'], isWaitOn: true });
      assert.equal(other.steps.at(-1), 'continue on home', stoppedBy);
    }
  });

  it('a topic ended by `/quitall` while the agent restarts for the pick is not told that it goes on there (TGC-178)', async () => {
    const quit = { choices: [free('work')], picked: 'spare', broken: [] as string[], isAgentUp: true, isWaitOn: true, isQuitDuringRestart: true };
    assert.deepEqual((await stop('announceUsageLimitOrSwitch', quit)).steps, ['restart on spare']);
    const tapped = await stop('announceUsageLimitOrSwitch', { ...quit, isOfferTapped: true });
    assert.deepEqual(tapped.steps, ['restart on spare', 'answer: backendSwitch.switched spare'], 'the tapped notice names the account, and nothing that goes on');
  });

  it('with no other account free, or the automatic switch off, it waits and says that the picked one failed', async () => {
    for (const stoppedBy of everyStop) {
      const { steps } = await stop(stoppedBy, { choices: [], picked: 'spare', broken: ['spare'] });
      assert.deepEqual(steps, [...doesNotStartAt('spare'), `${pickFailed('spare')}\nfallback.pickFailedNothingFree`, 'wait'], stoppedBy);
    }
  });

  it('its own choice is tried once: when that does not start either the topic hears it, and the work waits', async () => {
    for (const stoppedBy of everyStop) {
      const { steps } = await stop(stoppedBy, { choices: [free('work'), free('home')], picked: 'spare', broken: ['spare', 'work'] });
      assert.deepEqual(steps, [
        ...doesNotStartAt('spare'), `${pickFailed('spare')}\nfallback.pickFailedTryingOwn work`, ...doesNotStartAt('work'), pickFailed('work'),
        stoppedBy === 'moveOffRefusedClaudeAccount' ? 'logged out' : 'wait',
      ], stoppedBy);
    }
  });

  it('a pick that failed as it was made is not tried again: its own choice follows at once', async () => {
    for (const stoppedBy of everyStop) {
      const { steps } = await stop(stoppedBy, { choices: [free('work')], picked: 'spare', broken: ['spare'], isAgentUp: true });
      assert.deepEqual(steps, ['restart on spare', 'answer: exit 1', 'fallback.pickFailed spare exit 1\nfallback.pickFailedTryingOwn work', ...goesOnAt('work')], stoppedBy);
    }
    const switchedOff = await stop('announceUsageLimitOrSwitch', { choices: null, picked: 'spare', broken: ['spare'], isAgentUp: true });
    assert.deepEqual(switchedOff.steps, ['restart on spare', 'answer: exit 1', 'wait'], 'the answer to the pick said it all');
  });

  it('without a pick, or with one that starts, nothing changed: one move, and the wait when it fails', async () => {
    for (const isWaitOn of [false, true]) {
      assert.deepEqual((await stop('announceUsageLimitOrSwitch', { choices: [free('work'), free('home')], picked: null, broken: [], isWaitOn })).steps, goesOnAt('work'));
      const started = await stop('announceUsageLimitOrSwitch', { choices: [free('work')], picked: 'spare', broken: [], isWaitOn });
      assert.deepEqual(started.steps, goesOnAt('spare'));
      assert.equal(started.topic.isWaitArmed, false, 'the work goes on: nothing waits any more');
    }
  });

  /** Every way a pick ends the conversation the topic is in, or starts its agent, with the wait armed. */
  const picksWithTheWaitOn = [
    { name: 'another account, the agent asleep', picked: 'spare', isAgentUp: false },
    { name: 'another account, the agent live', picked: 'spare', isAgentUp: true },
    { name: 'the other program, the agent live', picked: 'opencode', isAgentUp: true },
    { name: 'the other program, the agent asleep', picked: 'opencode', isAgentUp: false },
    { name: 'the other program by its command, the agent live', picked: 'opencode', isAgentUp: true, isSwitchConfirmed: true },
  ];

  it('while the topic waits for the reset, the work goes on at the own choice too, once', async () => {
    for (const { name, ...pick } of picksWithTheWaitOn) {
      const { steps, topic } = await stop('announceUsageLimitOrSwitch', { choices: [free('work')], broken: [pick.picked], isWaitOn: true, ...pick });
      assert.match(steps.join('\n'), new RegExp(`fallback\\.pickFailed ${pick.picked} [^\n]*\nfallback\\.pickFailedTryingOwn work\n`), name);
      assert.deepEqual(steps.slice(-3), goesOnAt('work'), name);
      assert.equal(steps.filter((step) => step.includes('continue on')).length, 1, name);
      assert.equal(topic.isWaitArmed, false, name);
      assert.doesNotMatch(steps.join('\n'), /switchFailed/, `${name}: the topic is not told that it waits when it goes on`);
    }
  });

  it('the other program picked by its command after any stop: when it does not start the bot makes its own choice from where the work stopped', async () => {
    for (const stoppedBy of everyStop) {
      const { steps } = await stop(stoppedBy, { choices: [free('work')], picked: 'opencode', broken: ['opencode'], isAgentUp: true, isSwitchConfirmed: true });
      assert.deepEqual(steps, ['start on opencode failed', `${pickFailed('opencode')}\nfallback.pickFailedTryingOwn work`, ...goesOnAt('work')], stoppedBy);
    }
  });

  it('with nothing else to go to the wait stands, and the topic is back where its work stopped, so the reset resumes it there', async () => {
    for (const { name, ...pick } of picksWithTheWaitOn) {
      for (const choices of [[], [paid('console')], null]) {
        const { steps, topic } = await stop('announceUsageLimitOrSwitch', { choices, broken: [pick.picked], isWaitOn: true, ...pick });
        assert.match(steps.join('\n'), new RegExp(`start on ${pick.picked} failed|restart on ${pick.picked}`), name);
        assert.equal(topic.isWaitArmed, true, name);
        assert.equal(steps.at(-1), 'wait', name);
        assert.deepEqual([topic.family, topic.claudeRecord?.name ?? topic.generalAccount], ['claude', 'main'], name);
        assert.doesNotMatch(steps.join('\n'), /continue on/, name);
      }
    }
  });

  /** The picks whose agent is up, with a first prompt that reaches nobody. */
  const picksWithTheFirstPromptLost = picksWithTheWaitOn.flatMap((pick) => (['noSession', 'throws'] as const).map((firstPrompt) => ({ ...pick, name: `${pick.name}, ${firstPrompt}`, broken: [], firstPrompt })));

  it('the wait ends only once the first prompt arrived: one that reached no agent leaves it armed as it was, where the work stopped', async () => {
    for (const { name, ...pick } of picksWithTheFirstPromptLost) {
      const { pick: tap, settle, steps, topic } = createTopic('announceUsageLimitOrSwitch', { choices: null, isWaitArmed: true, ...pick });
      await tap();
      await settle();
      assert.match(steps.join('\n'), new RegExp(`(continue|bridge) did not reach ${pick.picked}`), name);
      assert.equal(topic.isWaitArmed, true, name);
      const { delayMs, ...rearmed } = Object(topic.rearmed);
      assert.deepEqual(rearmed, armedWait, `${name}: the same reset, attempt and account`);
      assert.ok(delayMs > 0, name);
      assert.deepEqual([topic.family, topic.claudeRecord?.name ?? topic.generalAccount], ['claude', 'main'], name);
    }
  });

  it('that wait is not armed again after a `/quit`, nor over the first prompt that arrived', async () => {
    const quit = createTopic('announceUsageLimitOrSwitch', { choices: null, isWaitArmed: true, picked: 'spare', broken: [], firstPrompt: 'noSession', isQuitDuringPrompt: true });
    await quit.pick();
    await quit.settle();
    assert.equal(quit.topic.isWaitArmed, false);
    for (const { name, ...pick } of picksWithTheWaitOn) {
      const { pick: tap, settle, topic } = createTopic('announceUsageLimitOrSwitch', { choices: null, broken: [], isWaitArmed: true, ...pick });
      await tap();
      await settle();
      assert.equal(topic.isWaitArmed, false, name);
      assert.equal(topic.rearmed, undefined, name);
    }
  });

  it('that wait is not armed again once a second pick has the work: its agent is up, and goes on with it', async () => {
    for (const firstPrompt of ['noSession', 'throws'] as const) {
      const { pick, settle, steps, topic } = createTopic('announceUsageLimitOrSwitch', { choices: null, picked: 'spare', broken: [], isWaitArmed: true, firstPrompt, pickedDuringPrompt: 'opencode' });
      await pick();
      await settle();
      assert.equal(steps.at(steps.indexOf('continue did not reach spare') + 2), 'bridge on opencode', firstPrompt);
      assert.deepEqual([topic.family, topic.isAgentUp], ['opencode', true], firstPrompt);
      assert.equal(topic.isWaitArmed, false, `${firstPrompt}: nothing else resumes the work at the reset`);
      assert.equal(topic.rearmed, undefined, firstPrompt);
    }
  });

  /** A second pick made while the first prompt of the first one, which reaches nobody, is on its way. */
  const secondPicks = (['noSession', 'throws'] as const).map((firstPrompt) => ({
    choices: null, picked: 'spare', broken: [] as string[], isWaitArmed: true, firstPrompt, pickedDuringPrompt: 'opencode',
  }));

  it('it is before the second pick has the work, and that one does not start either: the reset resumes the work', async () => {
    for (const second of secondPicks) {
      const { pick, settle, steps, topic } = createTopic('announceUsageLimitOrSwitch', { ...second, broken: ['opencode'], isSecondPickSlow: true });
      await pick();
      await settle();
      assert.ok(steps.indexOf('continue did not reach spare') < steps.indexOf('start on opencode failed'), `${second.firstPrompt}: ${steps.join()}`);
      assert.equal(topic.isWaitArmed, true, second.firstPrompt);
    }
  });

  it('it is while the agent of the second pick, which has the work already, is starting: the wait ends only with that agent up and its prompt delivered', async () => {
    for (const second of secondPicks) {
      for (const { name, isWaitArmed, lastStep, ...outcome } of [
        { name: 'it starts', isWaitArmed: false, lastStep: 'bridge on opencode' },
        { name: 'it does not start', isWaitArmed: true, lastStep: 'start on opencode failed', broken: ['opencode'] },
        { name: 'its own first prompt is lost', isWaitArmed: true, lastStep: 'bridge did not reach opencode', isSecondPromptLost: true },
      ]) {
        const message = `${name}, ${second.firstPrompt}`;
        const { pick, settle, steps, topic } = createTopic('announceUsageLimitOrSwitch', { ...second, ...outcome, isSecondPickStarting: true });
        await pick();
        await settle();
        const lostAt = steps.indexOf('continue did not reach spare');
        assert.ok(lostAt >= 0 && lostAt < steps.findIndex((step) => step.startsWith('start on opencode')), `${message}: ${steps.join()}`);
        assert.ok(steps.includes(lastStep), `${message}: ${steps.join()}`);
        assert.equal(topic.isWaitArmed, isWaitArmed, message);
      }
    }
  });

  it('it is when the second pick is over and its own first prompt was lost too: no agent has the work', async () => {
    for (const second of secondPicks) {
      const { pick, settle, steps, topic } = createTopic('announceUsageLimitOrSwitch', { ...second, isSecondPromptLost: true });
      await pick();
      await settle();
      assert.ok(steps.includes('bridge did not reach opencode'), steps.join());
      assert.equal(topic.isWaitArmed, true, second.firstPrompt);
    }
  });

  it('an account picked while that prompt was on its way stays: the return to the stopped work does not write the old one over it', async () => {
    for (const firstPrompt of ['noSession', 'throws'] as const) {
      const { pick, settle, topic } = createTopic('announceUsageLimitOrSwitch', { choices: null, picked: 'spare', broken: [], isWaitArmed: true, firstPrompt, pickedDuringPrompt: 'home' });
      await pick();
      await settle();
      assert.deepEqual(topic.claudeRecord, { name: 'home', source: 'operator' }, firstPrompt);
      assert.equal(topic.isWaitArmed, true, firstPrompt);
    }
  });

  it('a first prompt that arrived is not taken back when noting its turn fails: the topic stays with the agent that works on it', async () => {
    for (const isSwitchConfirmed of [false, true]) {
      const { pick, settle, steps, topic } = createTopic('announceUsageLimitOrSwitch', { choices: null, picked: 'opencode', broken: [], isWaitArmed: true, isSwitchConfirmed, isTrackingBroken: true });
      await pick();
      await settle();
      assert.equal(steps.at(-1), 'bridge on opencode', `confirmed: ${isSwitchConfirmed}`);
      assert.deepEqual([topic.family, topic.isAgentUp, topic.isWaitArmed], ['opencode', true, false], `confirmed: ${isSwitchConfirmed}`);
    }
  });

  it('the bot decides anew after such a prompt, as after an agent that did not start: its own choice once, or the wait', async () => {
    for (const { name, ...pick } of picksWithTheFirstPromptLost) {
      const goesOn = await stop('announceUsageLimitOrSwitch', { choices: [free('work')], isWaitOn: true, ...pick });
      assert.equal(goesOn.steps.at(-1), 'continue on work', name);
      assert.equal(goesOn.topic.isWaitArmed, false, name);
      const waits = await stop('announceUsageLimitOrSwitch', { choices: [], isWaitOn: true, ...pick });
      assert.equal(waits.steps.at(-1), 'wait', name);
      assert.equal(waits.topic.isWaitArmed, true, name);
    }
  });

  it('the other program that does not start leaves the open questions to the conversation the topic returns to; they are closed once an agent there is up', async () => {
    for (const isSwitchConfirmed of [false, true]) {
      const down = createTopic('announceUsageLimitOrSwitch', { choices: null, picked: 'opencode', broken: ['opencode'], isWaitArmed: true, isSwitchConfirmed });
      await down.pick();
      await down.settle();
      assert.equal(down.topic.family, 'claude');
      assert.equal(down.topic.areQuestionsClosed, undefined, `confirmed: ${isSwitchConfirmed}`);
      const up = createTopic('announceUsageLimitOrSwitch', { choices: null, picked: 'opencode', broken: [], isWaitArmed: true, isSwitchConfirmed });
      await up.pick();
      await up.settle();
      assert.equal(up.steps.at(-1), 'bridge on opencode');
      assert.equal(up.topic.areQuestionsClosed, true, `confirmed: ${isSwitchConfirmed}`);
    }
  });

  it('they stay too when the bot goes on at its own choice after such a pick: that move keeps the conversation', async () => {
    for (const isSwitchConfirmed of [false, true]) {
      const { steps, topic } = await stop('announceUsageLimitOrSwitch', { choices: [free('work')], picked: 'opencode', broken: ['opencode'], isWaitOn: true, isSwitchConfirmed });
      assert.equal(steps.at(-1), 'continue on work');
      assert.equal(topic.areQuestionsClosed, undefined, `confirmed: ${isSwitchConfirmed}`);
    }
  });

  it('with no work stopped the topic stays on the program picked, started or not: the questions of the conversation left are closed at once', async () => {
    const { pick, settle, topic } = createTopic('announceUsageLimitOrSwitch', { choices: null, picked: 'opencode', broken: ['opencode'], isSwitchConfirmed: true });
    await pick();
    await settle();
    assert.equal(topic.family, 'opencode');
    assert.equal(topic.areQuestionsClosed, true);
  });

  it('the bot takes the work to the other program by itself: the questions stay open there', async () => {
    const { steps, topic } = await stop('announceUsageLimitOrSwitch', { choices: [{ to: openCodeRung, isPaidPerRequest: false }], picked: null, broken: [], isWaitOn: true });
    assert.equal(steps.at(-1), 'bridge on opencode');
    assert.equal(topic.areQuestionsClosed, undefined);
  });

  it('the topic is back as it was: an account a person had picked there stays their pick, one that follows General follows it again, and no model of the move is left', async () => {
    for (const accountBefore of [undefined, 'main']) {
      for (const { name, ...pick } of [...picksWithTheWaitOn.map((item) => ({ ...item, broken: [item.picked] })), ...picksWithTheFirstPromptLost]) {
        const { pick: tap, settle, topic } = createTopic('announceUsageLimitOrSwitch', { choices: null, isWaitArmed: true, accountBefore, ...pick });
        await tap();
        await settle();
        const where = `${name}, before: ${accountBefore ?? 'General'}`;
        assert.deepEqual(topic.claudeRecord, accountBefore === undefined ? null : { name: 'main', source: 'operator' }, where);
        assert.equal(topic.claudeModel, undefined, where);
        assert.equal(topic.openCodeModel, null, where);
      }
    }
  });

  it('a topic whose account of General changed under its wait goes back to the account that hit the limit, as the bot\'s move', async () => {
    const { pick, settle, topic } = createTopic('announceUsageLimitOrSwitch', { choices: null, isWaitArmed: true, picked: 'spare', broken: ['spare'], isAgentUp: true, generalPickedDuringRestart: 'home' });
    await pick();
    await settle();
    assert.deepEqual(topic.claudeRecord, { name: 'main', source: 'limit' });
  });

  type WorldOfTopic = ReturnType<typeof createTopic>;

  /**
   * A topic on its way back from a refused model (`claudeModels.ts`), its agent up again. `meanwhile` begins while the notice of the way back
   * waits to be sent; the way back does not wait for it, as nothing does for a person or a limit.
   */
  async function wayBack(meanwhile: (world: WorldOfTopic) => Promise<unknown>, options: Partial<Parameters<typeof createTopic>[1]> = {}): Promise<{ steps: string[]; topic: Topic }> {
    const world = createTopic('runModelWayBack', { choices: [], picked: null, broken: [], isAgentUp: true, ...options }, ['announceUsageLimitOrSwitch']);
    let isMeanwhileOver: Promise<unknown> = Promise.resolve();
    await world.bot.runModelWayBack(key, async (move: ClaudeModelMove) => {
      await move.waitForPicks();
      isMeanwhileOver = meanwhile(world);
      if (move.checkIsConversationOver()) return;
      world.steps.push('notice');
      await move.continueWork();
    });
    await isMeanwhileOver;
    await world.settle();
    return world;
  }

  it('the way back from a refused model gives way to an account picked meanwhile, and goes on there once', async () => {
    const { steps } = await wayBack(({ pick }) => pick(), { picked: 'spare' });
    assert.deepEqual([...steps].sort(), ['continue on spare', 'notice', 'restart on spare']);
    assert.equal(steps.at(-1), 'continue on spare');
  });

  it('that account does not start: the pick is answered with it, and the start for the work is tried once more, with no «continue» into nothing', async () => {
    const { steps } = await wayBack(({ pick }) => pick(), { picked: 'spare', broken: ['spare'] });
    assert.deepEqual(steps.filter((step) => step !== 'notice'), ['restart on spare', 'answer: exit 1', 'start on spare failed']);
  });

  it('the other program picked meanwhile gets the bridge and nothing of the way back, whether its agent starts or not', async () => {
    const started = await wayBack(({ pick }) => pick(), { picked: 'opencode', isSwitchConfirmed: true });
    assert.deepEqual(started.steps.filter((step) => step !== 'notice'), ['start on opencode', 'bridge on opencode']);
    const down = await wayBack(({ pick }) => pick(), { picked: 'opencode', broken: ['opencode'], isSwitchConfirmed: true });
    assert.deepEqual(down.steps.filter((step) => step !== 'notice'), ['start on opencode failed']);
  });

  it('a model picked meanwhile is in force before the work goes on', async () => {
    const { steps } = await wayBack(({ bot, steps: done }) => Promise.resolve(bot.runAsPick(key, async () => {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      done.push('model picked');
    })));
    assert.deepEqual(steps, ['notice', 'model picked', 'continue on main']);
  });

  it('a usage limit met meanwhile: nothing is sent into the wait for its reset, which carries the work on', async () => {
    const { steps, topic } = await wayBack(({ bot, topic: limited }) => {
      limited.isWaitArmed = true;
      return Promise.resolve(bot.announceUsageLimitOrSwitch(key, {}, 1, {}, 0, true));
    });
    assert.deepEqual(steps, ['notice', 'wait']);
    assert.equal(topic.isWaitArmed, true);
  });

  it('every Claude account refused meanwhile: nothing is sent into the wait for one that can work either', async () => {
    const { steps } = await wayBack(async ({ topic }) => { topic.isAccountAwaited = true; });
    assert.deepEqual(steps, ['notice']);
  });

  it('a usage limit met meanwhile that takes the topic to another account: its move alone carries the work on', async () => {
    const { steps, topic } = await wayBack(({ bot, topic: limited }) => {
      limited.isWaitArmed = true;
      return Promise.resolve(bot.announceUsageLimitOrSwitch(key, {}, 1, {}, 0, true));
    }, { choices: [free('work')] });
    assert.equal(steps.filter((step) => step.startsWith('continue on')).join(), 'continue on work');
    assert.equal(topic.isWaitArmed, false);
  });

  it('a command that ends the conversation meanwhile ends the way back: no notice, no start, no «continue»', async () => {
    for (const end of ['quit', 'replaced'] as const) {
      const { steps } = await wayBack(async ({ topicMoves }) => { topicMoves.endConversation(keyToString(key), end); });
      assert.deepEqual(steps, [], end);
    }
  });
});
