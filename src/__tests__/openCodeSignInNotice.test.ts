/**
 * @description The pinned notice of an OpenCode 2 topic whose account cannot answer: beside what to do it says that the messages sent
 * meanwhile are kept, and that one more message is needed for the agent to read them. The function of `bot.ts` runs as it stands
 * there; the pin and the kept messages with a real bot: `openCodeV2AccountsE2e.test.ts` › "a signed-out account: nothing is sent".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createBotFunctions } from './botSource';
import { t } from '../i18n';
import type { SessionKey } from '../sessionKey';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };
const keptLine = 'Messages you send until then are kept: after that send one more, and the agent reads them all.';

/** The bot's function over a topic whose current model is `model`; `posted`: what went into the topic. */
function createNotice(isModelLeftBehind: boolean) {
  const posted: string[] = [];
  const functions = createBotFunctions(['surfaceOpenCodeSignInNeeded'], {
    state: { getAgent: () => undefined },
    resolveDataDir: () => '/unused',
    getOpenCodeProfile: () => undefined,
    checkIsModelLeftBehind: () => isModelLeftBehind,
    getOpenCodeAccountTitle: async () => ({ label: 'Work', providerName: 'OpenAI' }),
    formatOpenCodeAccountTitle: () => '«Work» (OpenAI)',
    getThreadAdapter: () => ({ getCurrentModel: () => 'claude-agent/opus' }),
    openCodeSignInNotices: new Map(),
    keyToString: () => 'topic',
    clearAuthNotice: () => {},
    surfaceLoggedOutNotice: async (_key: SessionKey, text: string) => { posted.push(text); return true; },
    t,
  });
  return { posted, surface: () => functions.surfaceOpenCodeSignInNeeded(key, 'openai') };
}

it('an account to sign in: the messages sent until then are kept, and one more makes the agent read them', async () => {
  const notice = createNotice(false);
  const outcome = await notice.surface();
  const text = `⚠️ «Work» (OpenAI) needs signing in again: /login\n${keptLine}`;
  assert.deepEqual(notice.posted, [text]);
  assert.deepEqual(outcome, { isPosted: true, text });
});

it('a model that is gone with its account: the same line after the way to pick another', async () => {
  const notice = createNotice(true);
  await notice.surface();
  assert.deepEqual(notice.posted, [`⚠️ Your model claude-agent/opus is not available any more — pick a model again: /model\n${keptLine}`]);
});
