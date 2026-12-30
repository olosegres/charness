/**
 * @description What else of the bot a sign-in wait holds back: its notice stays up when the topic's session ends under it (a server
 * that stops, then comes back), the bot's own reminders write nothing into the topic, both end with the wait, and a release of the
 * conversation ends the wait. The functions of
 * `bot.ts` run as they stand there. The wait itself: `openCodeSignInWaits.test.ts`; the wake-ups it stops:
 * `wakeUpEngine.test.ts` › «a usage limit nothing resumes».
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { botSource, createBotFunctions, getFunctionBody, getSourceSlice } from './botSource';
import { decideStandaloneTodoReminder, type TodoStandaloneGate } from '../todos/nag';
import type { SessionKey } from '../sessionKey';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };

function createTopic(isWaiting: boolean) {
  const unpinned: number[] = [];
  const ended: SessionKey[] = [];
  const slots = new Map([['topic', 7]]);
  const leftBehind = new Map([['topic', { provider: 'openai', account: 'work' }]]);
  let isStillWaiting = isWaiting;
  const functions = createBotFunctions(['clearAuthNotice', 'endAuthNotices', 'getConversationAccountState'], {
    openCodeSignInWaits: { checkIsWaiting: () => isStillWaiting, end: (ending: SessionKey) => { ended.push(ending); isStillWaiting = false; return null; } },
    openCodeLeftBehindNotices: leftBehind,
    authNoticePinnedMessageId: slots,
    releasePinnedNoticeSlot: (held: Map<string, number>, k: string) => { const id = held.get(k) ?? null; held.delete(k); return id; },
    keyToString: () => 'topic',
    unpinMessageQuiet: async (_key: SessionKey, messageId: number) => { unpinned.push(messageId); },
    topicIndicator: { requestRefresh: () => {} },
    getTopicFallbackPosition: () => null,
  });
  return { functions, unpinned, ended, slots, leftBehind };
}

it('the session of a waiting topic ends under it: the notice stays up', () => {
  const topic = createTopic(true);
  topic.functions.clearAuthNotice(key);
  assert.deepEqual([topic.unpinned, [...topic.slots.keys()], [...topic.leftBehind.keys()]], [[], ['topic'], ['topic']]);
});

it('what ends the topic\'s notices ends the wait first, so that nothing of them is left', () => {
  const topic = createTopic(true);
  topic.functions.endAuthNotices(key);
  assert.deepEqual([topic.ended, topic.unpinned, topic.slots.size, topic.leftBehind.size], [[key], [7], 0, 0]);
});

it('a conversation released for good (`/quitall`, `/unbind`, `/quit` of a sleeping one) ends the wait: a sign-in starts nothing there', () => {
  const ended: SessionKey[] = [];
  const { releaseConversationIds } = createBotFunctions(['releaseConversationIds'], {
    openCodeSignInWaits: { end: (ending: SessionKey) => { ended.push(ending); return null; } },
  });
  // The wait ends ahead of everything the release waits for, so only its start is run.
  releaseConversationIds(key);
  assert.deepEqual(ended, [key]);
});

it('a waiting topic cannot be answered: neither reminder of the bot\'s own goes into it', () => {
  const accountState = { isLimited: true, isApiBilled: false };
  assert.deepEqual(createTopic(true).functions.getConversationAccountState(key), accountState);
  // A to-do list that is stale, at a turn's end nothing else holds back.
  const gate: TodoStandaloneGate = {
    isActive: true, isBusy: false, isTurnEndBlocked: false, hasUnconsumedInput: false,
    hasOpenRequest: false, isStoppingAfterTurn: false, isAnswerTailFollowed: false, ...accountState,
  };
  const intervalMs = 60_000;
  const nag = { clockStartedAt: 1, workedMs: intervalMs, ignoredCount: 0 };
  assert.equal(decideStandaloneTodoReminder(nag, intervalMs, gate).shouldRemind, false);
  assert.equal(decideStandaloneTodoReminder(nag, intervalMs, { ...gate, isLimited: false }).shouldRemind, true, 'due but for the wait');
  // The reminder of an open request is the wake-up engine's: the wait stops its wake-ups.
  const wiring = getSourceSlice('const openCodeSignInWaits = createOpenCodeSignInWaits({', '\n});');
  assert.match(wiring, /stopReminders: \(key\) => \{ void requestWakeUpEngine\?\.stopWakingForLimitWait\(key\); \},/);
  assert.match(botSource, /\.\.\.getConversationAccountState\(key\),\n\s*\}\),\n\s*getIntervalMs: getTodoReminderIntervalMsNow,/, 'the to-do reminder asks the account state');
});

it('a waiting topic taken somewhere else by hand ends the wait, so that a sign-in continues nothing there', () => {
  // The other backend or a shell, `/terminal` too; not the starts and wakes on OpenCode, which pass the same function.
  const ended: SessionKey[] = [];
  const { switchThreadAdapter } = createBotFunctions(['switchThreadAdapter'], {
    openCodeAdapterName: 'opencode',
    openCodeSignInWaits: { end: (ending: SessionKey) => { ended.push(ending); return null; } },
  });
  // The wait ends ahead of everything the switch waits for, so only its start is run.
  switchThreadAdapter(key, 'opencode');
  assert.deepEqual(ended, []);
  switchThreadAdapter(key, 'claude');
  assert.deepEqual(ended, [key]);

  const modelProviders = fs.readFileSync(path.join(__dirname, '..', 'connectors', 'telegram', 'commands', 'modelProviders.ts'), 'utf8');
  assert.match(modelProviders, /noteOpenCodeModelPicked\(key, displayLabel\);/, '`/model`, once the model took');
  assert.match(botSource, /noteOpenCodeModelPicked: \(key, modelLabel\) => openCodeSignInWaits\.endIfMovedAway\(key, \{ provider: modelLabel\.split\('\/'\)\[0\], account: /);
  assert.match(getFunctionBody('moveOpenCodeAccountInTransition'), /if \(options\.isAfterLimit !== true\) openCodeSignInWaits\.endIfMovedAway\(key, \{ provider: to\.providerId, account: profile\?\.id \}\);/, '`/accounts`, `/limits`');
  assert.match(getFunctionBody('switchTopicToFallbackEntryNow'), /const signInWait = openCodeSignInWaits\.end\(key, 'goingOn'\);/, 'a move that carries the work on itself');
  assert.match(getFunctionBody('resumePickedSession'), /if \(!isSameConversation\) openCodeSignInWaits\.end\(key\);/, '`/sessions`, another conversation');
  assert.match(getFunctionBody('runTopicSleep'), /cancelApiRetry\(key\);\n\s*openCodeSignInWaits\.end\(key\);/, '`/sleep`');
  assert.match(getFunctionBody('releaseThreadSession'), /endAuthNotices\(key\);/, '`/new`, another folder');
  assert.equal(getSourceSlice("command(['quit', 'q']", "command('c'").includes('endAuthNotices(key);'), true, '`/quit`');
});
