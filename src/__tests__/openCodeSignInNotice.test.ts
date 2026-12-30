/**
 * @description What an OpenCode 2 topic whose account cannot answer is told. A sign-in it waits for is named beside the promise that
 * the topic goes on by itself; a model that went with its account gets no such promise, only the way to pick another and the word
 * that its messages are kept. The function of `bot.ts` runs as it stands there; the wait itself: `openCodeSignInWaits.test.ts`; with a
 * real bot: `openCodeV2AccountsE2e.test.ts` › "a signed-out account: nothing is sent".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createBotFunctions } from './botSource';
import { t } from '../i18n';
import type { SessionKey } from '../sessionKey';
import type { OpenCodeSignInNeed } from '../openCodeSignInWaits';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };
const pickLine = 'Or go on without signing in: pick a model with /model, then send one more message.';
const promiseLine = `After that this topic goes on by itself.\n${pickLine}`;

interface NoticeTopic {
  isModelLeftBehind?: boolean;
  awaitedFormerLogins?: readonly string[] | null;
  accountId?: string;
}

/** The bot's functions over a topic; `posted`: the plain notices, `waits`: what the wait was given. */
function createNotice({ isModelLeftBehind = false, awaitedFormerLogins = null, accountId }: NoticeTopic = {}) {
  const posted: string[] = [];
  const waits: unknown[] = [];
  const ended: SessionKey[] = [];
  const functions = createBotFunctions(['surfaceOpenCodeSignInNeeded', 'surfaceModelPickNotice', 'surfaceOpenCodeModelPickNeeded'], {
    state: { getAgent: () => ({ openCodeProfileId: accountId }) },
    withThreadLocale: (_key: SessionKey, run: () => unknown) => run(),
    resolveDataDir: () => '/unused',
    getOpenCodeProfile: () => undefined,
    checkIsModelLeftBehind: () => isModelLeftBehind,
    getOpenCodeAccountTitle: async (provider: string) => ({ providerName: provider === 'openai' ? 'OpenAI' : provider }),
    formatOpenCodeAccountTitle: ({ providerName }: { providerName: string }) => `«Work» (${providerName})`,
    getThreadAdapter: () => ({ getCurrentModel: () => 'claude-agent/opus', listAwaitedFormerLogins: () => awaitedFormerLogins }),
    openCodeLeftBehindNotices: new Map(),
    openCodeSignInWaits: {
      surface: async (_key: SessionKey, { getNoticeLine, ...need }: OpenCodeSignInNeed) => {
        const noticeLine = await getNoticeLine();
        waits.push({ ...need, noticeLine });
        return { isPosted: true, noticeLine };
      },
      end: (ending: SessionKey) => { ended.push(ending); return null; },
    },
    keyToString: () => 'topic',
    clearAuthNotice: () => {},
    surfaceAuthNotice: async (_key: SessionKey, text: string) => { posted.push(text); return true; },
    t,
  });
  return {
    posted,
    waits,
    ended,
    surface: (isTurnRefused: boolean, firstLine?: string, idleLine?: string) => functions.surfaceOpenCodeSignInNeeded(key, 'openai', { isTurnRefused, firstLine, idleLine }),
    surfacePick: (goneModel: string | null) => functions.surfaceOpenCodeModelPickNeeded(key, goneModel),
  };
}

it('an account to sign in: the topic waits for it, and is told that it goes on by itself', async () => {
  const notice = createNotice();
  const outcome = await notice.surface(true);
  const noticeLine = '⚠️ «Work» (OpenAI) needs signing in again.';
  assert.deepEqual(notice.waits, [{ provider: 'openai', account: undefined, isTurnRefused: true, noticeLine, promiseLine, idleLine: null }]);
  assert.deepEqual(outcome, { isPosted: true, text: `${noticeLine}\n${promiseLine}` });
  assert.deepEqual(notice.posted, [], 'the wait posts its own notice');
});

it('a reason of the caller\'s own stands in the notice\'s line', async () => {
  const notice = createNotice();
  await notice.surface(false, '⚠️ openai is not signed in');
  assert.deepEqual(notice.waits, [{ provider: 'openai', account: undefined, isTurnRefused: false, noticeLine: '⚠️ openai is not signed in', promiseLine, idleLine: null }]);
});

it('a refused compaction: the notice and the answer to the person say what to do after the sign-in, not that the topic goes on', async () => {
  const notice = createNotice();
  const idleLine = 'Then run /compact again.';
  const outcome = await notice.surface(false, undefined, idleLine);
  const noticeLine = '⚠️ «Work» (OpenAI) needs signing in again.';
  assert.deepEqual(notice.waits, [{ provider: 'openai', account: undefined, isTurnRefused: false, noticeLine, promiseLine, idleLine: `${idleLine}\n${pickLine}` }]);
  assert.deepEqual(outcome, { isPosted: true, text: `${noticeLine}\n${idleLine}\n${pickLine}` });
});

it('a model that is gone with its account: no wait, the way to pick another and the word that the messages are kept', async () => {
  const notice = createNotice({ isModelLeftBehind: true });
  await notice.surface(true);
  assert.deepEqual(notice.posted, [`⚠️ Your model claude-agent/opus is not available any more — pick a model again: /model\n${t('apiRetry.messagesKept')}`]);
  assert.deepEqual(notice.waits, []);
  assert.deepEqual(notice.ended, [key], 'a wait of before is over: no sign-in brings the model back');
});

it('several sign-ins are missing: one notice names them all, whatever reason the caller has', async () => {
  const notice = createNotice({ awaitedFormerLogins: ['openai', 'xai'] });
  const outcome = await notice.surface(false, 'openai needs signing in for OpenCode 2.');
  assert.deepEqual(outcome, { isPosted: true, text: `Sign in to all of these for OpenCode 2: «Work» (OpenAI), «Work» (xai).\n${promiseLine}` });
});

it('the last missing one is named as any other', async () => {
  const notice = createNotice({ awaitedFormerLogins: ['openai'] });
  const outcome = await notice.surface(false, 'openai needs signing in for OpenCode 2.');
  assert.deepEqual(outcome, { isPosted: true, text: `openai needs signing in for OpenCode 2.\n${promiseLine}` });
});

it('an account of its own offers no other model, so none is promised', async () => {
  const notice = createNotice({ accountId: 'work' });
  const outcome = await notice.surface(false);
  assert.deepEqual(outcome, { isPosted: true, text: '⚠️ «Work» (OpenAI) needs signing in again.\nAfter that this topic goes on by itself.' });
});

it('no sign-in helps and nobody knows the model: the topic is asked for a pick, not left waiting', async () => {
  const notice = createNotice();
  // What the topic shows as its model is only what the server would choose.
  await notice.surfacePick(null);
  assert.deepEqual(notice.posted, [`⚠️ The bot could not find out which model this topic ran before. Pick one: /model\n${t('apiRetry.messagesKept')}`]);
  assert.deepEqual([notice.waits, notice.ended], [[], [key]]);
});

it('no sign-in helps the model the topic runs: it is named', async () => {
  const notice = createNotice();
  await notice.surfacePick('gone-ai/large');
  assert.deepEqual(notice.posted, [`⚠️ Your model gone-ai/large is not available any more — pick a model again: /model\n${t('apiRetry.messagesKept')}`]);
});
