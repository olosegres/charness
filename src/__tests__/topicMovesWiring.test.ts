/**
 * @description How `bot.ts` uses the moves of one topic that run at once (`utils/topicMoves.ts`, its rules: `topicMoves.test.ts`): who
 * begins a move and when, who gives way where. The composition root cannot be imported by a test, so the places are read in its source.
 * What a person sees of it: `pickDuringLimitDecisionE2e.test.ts` (a pick while the bot decides), `fallbackSwitchE2e.test.ts` and
 * `fallbackSwitchOpenCodeE2e.test.ts` (one while it moves the topic), `apiBilledAccountE2e.test.ts` (one after a used-up credit).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { keyToString, type SessionKey } from '../sessionKey';
import { checkIsSameFallbackAccount, checkIsSameFallbackEntry, type FallbackChainEntry } from '../utils/fallbackChain';
import { checkIsNewFailedPick, chooseAfterFailedPick, moveStoppedWork, type OwnChoice } from '../utils/stoppedWorkMove';
import { TopicMoves, type ConversationEnd } from '../utils/topicMoves';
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
  const free = (profile: string): OwnChoice => ({ to: buildRung(profile), isPaidPerRequest: false });
  const paid = (profile: string): OwnChoice => ({ to: buildRung(profile), isPaidPerRequest: true });
  type StoppedBy = 'announceUsageLimitOrSwitch' | 'decideAfterUsedUpBalance' | 'moveOffRefusedClaudeAccount';
  const everyStop: readonly StoppedBy[] = ['announceUsageLimitOrSwitch', 'decideAfterUsedUpBalance', 'moveOffRefusedClaudeAccount'];

  /**
   * What stops the work of a topic on the account `main`, with the bot's own `choices` (`null`: the automatic switch is off) and `picked`
   * by the person meanwhile. Every move is written down; one onto an account of `broken` fails as the process of its agent does not start.
   * `isAppliedAtOnce`: the agent was still there, so the pick itself restarts it on the account (and is answered with how that went).
   */
  async function stop(stoppedBy: StoppedBy, { choices, picked, broken, isAppliedAtOnce = false }: { choices: OwnChoice[] | null; picked: string | null; broken: string[]; isAppliedAtOnce?: boolean }) {
    const steps: string[] = [];
    let running = 'main';
    const moves = new TopicMoves<Record<string, unknown>>(() => ({}), { updateWaitLimitMs: 60_000 });
    const move = moves.begin(keyToString(key), { isPick: false });
    move.shared.interruption = { from: buildRung('main'), reason: 'limit', isCreditUsedUp: false, generalOpenCode: undefined, isGeneralOwed: false };
    if (picked !== null) running = picked;
    const plan = { ...(choices?.length ? { action: 'auto', to: choices[0].to } : { action: 'none' }), from: buildRung('main'), earliest: null, ownChoices: choices };
    const bot = createBotFunctions<string, unknown[]>([stoppedBy, 'moveInterruptedWork', 'findWorkTarget', 'findPickedPlace', 'peekPickedPlace', 'tellFailedPick', 'switchTopicToFallbackEntry', 'applyClaudePick'], {
      keyToString,
      topicMoves: moves,
      beginMoveOfInterruptedWork: () => move,
      moveStoppedWork,
      checkIsNewFailedPick,
      chooseAfterFailedPick,
      checkIsSameFallbackAccount,
      checkIsSameFallbackEntry,
      console: { log: () => {}, warn: () => {} },
      limitWaitDecisions: { begin: () => () => {} },
      planFallbackSwitch: async () => plan,
      checkIsLimitWaitStanding: () => true,
      checkIsFallbackMoveAcrossBackends: () => false,
      checkIsTelegramKey: () => true,
      pendingOpenCodeMoves: { peek: () => undefined },
      getRungOfAccountTarget: () => undefined,
      getTopicBackendFamily: () => 'claude',
      getTopicFallbackPosition: () => buildRung(running),
      getClaudeProfileUsability: () => 'usable',
      state: { resolveClaudeProfileName: () => running, getClaudeProfileInfo: () => undefined, getClaudeAccountSource: () => (running === picked ? 'operator' : 'limit') },
      buildBackendSwitchTargetOfRung: (rung: ClaudeRung) => rung,
      formatBackendSwitchTarget: (target: ClaudeRung) => target.profile,
      formatFallbackEntryById: (rung: ClaudeRung) => rung.profile,
      t: (text: string, vars: Record<string, string> = {}) => [text, vars.to ?? vars.paid, vars.error].filter(Boolean).join(' '),
      replyToThread: async (_key: SessionKey, text: string) => { steps.push(text); },
      switchTopicToFallbackEntryNow: async (_key: SessionKey, _from: object, to: ClaudeRung) => {
        steps.push(`move to ${to.profile}`);
        running = to.profile;
        if (broken.includes(to.profile)) throw new Error('exit 1');
        move.shared.interruption = undefined; // the prompt is on its way: nothing is left to carry on
        return { isSwitched: true, notice: '' };
      },
      applyClaudeProfileToThread: async () => {
        steps.push(`restart on ${running}`);
        if (broken.includes(running)) throw new Error('exit 1');
        return 'respawned';
      },
      announceLimitWait: async () => { steps.push('wait'); return { isPlainNoticePosted: true }; },
      getLimitWaitTexts: () => ({}),
      buildFallbackSwitchKeyboard: () => ({}),
      markClaudeAccountRefused: async () => {},
      claudeAuthRefusalWords: {},
      surfaceLoggedOutNotice: async () => { steps.push('logged out'); },
      waitForClaudeAccount: async () => { steps.push('wait'); },
    });
    if (isAppliedAtOnce) await Promise.resolve(bot.applyClaudePick(key, { isAnswered: true })).catch(() => {});
    const from = buildRung('main');
    if (stoppedBy === 'announceUsageLimitOrSwitch') await bot[stoppedBy](key, {}, 1, {}, 0, true);
    if (stoppedBy === 'decideAfterUsedUpBalance') await bot[stoppedBy](key, {}, { position: from, notice: 'credit used up', texts: {}, stopped: {}, move });
    if (stoppedBy === 'moveOffRefusedClaudeAccount') await bot[stoppedBy](key, { from, reason: 'signedOut', refusal: {}, ownChoices: choices ?? [], move });
    return steps.filter((step) => step !== 'credit used up');
  }

  it("the bot goes to its own choice once and says so, after a usage limit, a used-up credit and a refused sign-in", async () => {
    for (const stoppedBy of everyStop) {
      assert.deepEqual(await stop(stoppedBy, { choices: [free('work'), free('home')], picked: 'spare', broken: ['spare'] }), [
        'move to spare', 'fallback.pickFailed spare exit 1\nfallback.pickFailedTryingOwn work', 'move to work',
      ], stoppedBy);
    }
  });

  it('never to an account paid per request, not even the first in the list: the work waits, and the topic hears why', async () => {
    for (const stoppedBy of everyStop) {
      assert.deepEqual(await stop(stoppedBy, { choices: [paid('console')], picked: 'spare', broken: ['spare'] }), [
        'move to spare', 'fallback.pickFailed spare exit 1\nfallback.pickFailedOnlyPaid console', 'wait',
      ], stoppedBy);
      assert.deepEqual((await stop(stoppedBy, { choices: [paid('console'), free('home')], picked: 'spare', broken: ['spare'] })).at(-1), 'move to home', stoppedBy);
    }
  });

  it('with no other account free, or the automatic switch off, it waits and says that the picked one failed', async () => {
    for (const stoppedBy of everyStop) {
      assert.deepEqual(await stop(stoppedBy, { choices: [], picked: 'spare', broken: ['spare'] }), ['move to spare', 'fallback.pickFailed spare exit 1\nfallback.pickFailedNothingFree', 'wait'], stoppedBy);
    }
    assert.deepEqual(await stop('announceUsageLimitOrSwitch', { choices: null, picked: 'spare', broken: ['spare'] }), ['move to spare', 'fallback.pickFailed spare exit 1', 'wait']);
  });

  it('its own choice is tried once: when that does not start either the topic hears it, and the work waits', async () => {
    for (const stoppedBy of everyStop) {
      assert.deepEqual(await stop(stoppedBy, { choices: [free('work'), free('home')], picked: 'spare', broken: ['spare', 'work'] }), [
        'move to spare', 'fallback.pickFailed spare exit 1\nfallback.pickFailedTryingOwn work', 'move to work', 'fallback.pickFailed work exit 1',
        stoppedBy === 'moveOffRefusedClaudeAccount' ? 'logged out' : 'wait',
      ], stoppedBy);
    }
  });

  it('a pick that failed as it was made is not tried again: its own choice follows at once', async () => {
    for (const stoppedBy of everyStop) {
      assert.deepEqual(await stop(stoppedBy, { choices: [free('work')], picked: 'spare', broken: ['spare'], isAppliedAtOnce: true }), [
        'restart on spare', 'fallback.pickFailed spare exit 1\nfallback.pickFailedTryingOwn work', 'move to work',
      ], stoppedBy);
    }
    assert.deepEqual(await stop('announceUsageLimitOrSwitch', { choices: null, picked: 'spare', broken: ['spare'], isAppliedAtOnce: true }), ['restart on spare', 'wait'], 'the answer to the pick said it all');
    assert.deepEqual(await stop('announceUsageLimitOrSwitch', { choices: [free('work')], picked: 'spare', broken: [], isAppliedAtOnce: true }), ['restart on spare', 'move to spare'], 'one that started takes the work');
  });

  it('without a pick nothing changed: one move, and the wait when it fails', async () => {
    assert.deepEqual(await stop('announceUsageLimitOrSwitch', { choices: [free('work'), free('home')], picked: null, broken: ['work'] }), ['move to work', 'wait']);
    assert.deepEqual(await stop('announceUsageLimitOrSwitch', { choices: [free('work')], picked: null, broken: [] }), ['move to work']);
    assert.deepEqual(await stop('announceUsageLimitOrSwitch', { choices: [free('work')], picked: 'spare', broken: [] }), ['move to spare']);
  });
});
