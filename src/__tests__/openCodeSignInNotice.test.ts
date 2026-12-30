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
const promiseLine = 'After that this topic goes on by itself.';

/** The bot's function over a topic whose model is left behind or not; `posted`: the plain notices, `waits`: what the wait was given. */
function createNotice(isModelLeftBehind: boolean) {
  const posted: string[] = [];
  const waits: unknown[] = [];
  const ended: SessionKey[] = [];
  const functions = createBotFunctions(['surfaceOpenCodeSignInNeeded'], {
    state: { getAgent: () => undefined },
    resolveDataDir: () => '/unused',
    getOpenCodeProfile: () => undefined,
    checkIsModelLeftBehind: () => isModelLeftBehind,
    getOpenCodeAccountTitle: async () => ({ label: 'Work', providerName: 'OpenAI' }),
    formatOpenCodeAccountTitle: () => '«Work» (OpenAI)',
    getThreadAdapter: () => ({ getCurrentModel: () => 'claude-agent/opus' }),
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
  };
}

it('an account to sign in: the topic waits for it, and is told that it goes on by itself', async () => {
  const notice = createNotice(false);
  const outcome = await notice.surface(true);
  const noticeLine = '⚠️ «Work» (OpenAI) needs signing in again.';
  assert.deepEqual(notice.waits, [{ provider: 'openai', account: undefined, isTurnRefused: true, noticeLine, promiseLine, idleLine: null }]);
  assert.deepEqual(outcome, { isPosted: true, text: `${noticeLine}\n${promiseLine}` });
  assert.deepEqual(notice.posted, [], 'the wait posts its own notice');
});

it('a reason of the caller\'s own stands in the notice\'s line', async () => {
  const notice = createNotice(false);
  await notice.surface(false, '⚠️ openai is not signed in');
  assert.deepEqual(notice.waits, [{ provider: 'openai', account: undefined, isTurnRefused: false, noticeLine: '⚠️ openai is not signed in', promiseLine, idleLine: null }]);
});

it('a refused compaction: the notice and the answer to the person say what to do after the sign-in, not that the topic goes on', async () => {
  const notice = createNotice(false);
  const idleLine = 'Then run /compact again.';
  const outcome = await notice.surface(false, undefined, idleLine);
  const noticeLine = '⚠️ «Work» (OpenAI) needs signing in again.';
  assert.deepEqual(notice.waits, [{ provider: 'openai', account: undefined, isTurnRefused: false, noticeLine, promiseLine, idleLine }]);
  assert.deepEqual(outcome, { isPosted: true, text: `${noticeLine}\n${idleLine}` });
});

it('a model that is gone with its account: no wait, the way to pick another and the word that the messages are kept', async () => {
  const notice = createNotice(true);
  await notice.surface(true);
  assert.deepEqual(notice.posted, [`⚠️ Your model claude-agent/opus is not available any more — pick a model again: /model\n${t('apiRetry.messagesKept')}`]);
  assert.deepEqual(notice.waits, []);
  assert.deepEqual(notice.ended, [key], 'a wait of before is over: no sign-in brings the model back');
});
