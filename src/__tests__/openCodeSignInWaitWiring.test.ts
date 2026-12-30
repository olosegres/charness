/**
 * @description What else of the bot a sign-in wait holds back: its notice stays up when the topic's session ends under it (a server
 * that stops, then comes back), the bot's own reminders write nothing into the topic, both end with the wait, and a release of the
 * conversation ends the wait. The functions of `bot.ts` run as they stand there. The wait itself: `openCodeSignInWaits.test.ts`; what a
 * person does with a waiting topic (`/new`, `/sleep`, `/quit`, another folder, conversation, model or account, Claude Code), in a real
 * bot: `openCodeV2GoOnAfterSignInE2e.test.ts`, `openCodeV2MoveFollowE2e.test.ts`; the wake-ups the wait stops:
 * `wakeUpEngine.test.ts` › «a usage limit nothing resumes».
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { botSource, createBotFunctions, getSourceSlice } from './botSource';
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

it('a waiting topic taken to another backend or a shell ends the wait; a start or a wake on OpenCode, which passes the same function, does not', () => {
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
});
