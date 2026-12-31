/**
 * @description Removing a named OpenCode 1 login (`bot.ts` `removeOpenCodeLogin`, run as it stands there): a topic that cannot be moved
 * stops neither the others nor the answer, and the login stays while a topic is on it. An OpenCode 2 account:
 * `openCodeAccountRemoval.test.ts`; the screens around it: `claudeAccounts.test.ts` › "🗑 of an OpenCode account that cannot be removed";
 * the whole of a removal that ends: `openCodeAccountsE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { t } from '../i18n';
import { keyToString, type SessionKey } from '../sessionKey';
import type { OpenCodeProfile } from '../utils/openCodeProfiles';
import { createBotFunctions } from './botSource';

const chatId = -1001111111111;
const first = makeTelegramKey(chatId, 11);
const second = makeTelegramKey(chatId, 12);
const third = makeTelegramKey(chatId, 13);
const topics = [first, second, third];
const work: OpenCodeProfile = { id: 'work', provider: 'openai', label: 'Work', dataHome: '/nowhere/work' };
const unavailable = t('accounts.openCodeProfileUnavailable');
const notRemoved = '⚠️ «Work» was not removed: topics are still on it. Move them to another account, then remove it again.';

describe('removing a named OpenCode 1 login', () => {
  /** The login each topic runs on; a topic that left it has none. */
  let logins: Map<string, string | undefined>;
  let families: Map<string, string>;
  /** What the move of a topic does instead of bringing it over. */
  let moves: Map<string, () => { status: string; text: string }>;
  let waitingForLimit: Set<string>;
  /** General or a topic has the login chosen. */
  let isChosen: boolean;
  let events: string[];

  beforeEach(() => {
    logins = new Map(topics.map((key) => [keyToString(key), work.id]));
    families = new Map(topics.map((key) => [keyToString(key), 'opencode']));
    moves = new Map();
    waitingForLimit = new Set();
    isChosen = false;
    events = [];
  });

  function moveTopic(key: SessionKey): { status: string; text: string } {
    events.push(`move ${key.thread}`);
    const instead = moves.get(keyToString(key));
    if (instead !== undefined) return instead();
    logins.set(keyToString(key), undefined);
    return { status: 'moved', text: 'moved' };
  }

  async function remove(): Promise<unknown> {
    const functions = createBotFunctions(['removeOpenCodeLogin', 'removeNamedOpenCodeLogin', 'moveTopicOffRemovedOpenCodeLogin'], {
      t,
      keyToString,
      getOpenCodeV2AccountStore: () => null,
      cancelOpenCodeOAuthLoginsOfAccount: async () => undefined,
      getTopicBackendFamily: (key: SessionKey) => families.get(keyToString(key)),
      getArmedApiRetry: (key: SessionKey) => (waitingForLimit.has(keyToString(key)) ? { kind: 'usageLimit' } : undefined),
      runAsPick: (_key: SessionKey, pick: (move: { notePlacePicked: () => void }) => Promise<unknown>) => pick({ notePlacePicked: () => undefined }),
      moveOpenCodeAccount: async (key: SessionKey) => moveTopic(key),
      resolveOpenCodeMoveTarget: async () => ({}),
      getRungOfAccountTarget: () => ({ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5.5' }),
      switchTopicByOperator: async (key: SessionKey) => {
        const { status, text } = moveTopic(key);
        return { kind: status === 'moved' ? 'switched' : 'refused', text };
      },
      removeOpenCodeAccount: async () => { events.push('login deleted'); },
      getOpenCodeAccountName: () => 'Home',
      state: {
        listBindings: () => topics.map((key) => ({ key })),
        getAgent: (key: SessionKey) => ({ openCodeProfileId: logins.get(keyToString(key)) }),
        clearOpenCodeAccountChoices: async () => isChosen,
        getParkedSession: () => undefined,
        deleteOpenCodeAccountUsage: () => undefined,
        getOpenCodeDefaultLabels: () => ({}),
      },
    });
    const removeLogin: (profile: OpenCodeProfile) => unknown = functions.removeOpenCodeLogin;
    return await removeLogin(work);
  }

  it('every topic moves: the login is deleted, and the answer counts them', async () => {
    assert.deepEqual(await remove(), { kind: 'removed', movedTo: [{ name: 'Home', count: 3 }] });
    assert.deepEqual(events, ['move 11', 'move 12', 'move 13', 'login deleted']);
  });

  it('the move of one topic breaks off: the others move all the same, the login stays for it, and the answer says who moved and why it stopped', async () => {
    moves.set(keyToString(first), () => { throw new Error('the server went away'); });
    const removal = await remove();
    assert.deepEqual(events, ['move 11', 'move 12', 'move 13'], 'the login is not deleted');
    assert.deepEqual(removal, { kind: 'failed', text: `${notRemoved}\nTopics moved to «Home»: 2.\nTopics that could not move to «Home»: 1. the server went away` });
  });

  it('a topic the store login cannot take keeps the login too: it has nothing else to run on', async () => {
    for (const key of topics) moves.set(keyToString(key), () => ({ status: 'refused', text: unavailable }));
    const removal = await remove();
    assert.ok(!events.includes('login deleted'));
    assert.deepEqual(removal, { kind: 'failed', text: `${notRemoved}\nTopics that could not move to «Home»: 3. ${unavailable}` });
  });

  it('it was chosen in General or in a topic: the answer says that this is gone although the login stays, and nothing of it when the login goes', async () => {
    isChosen = true;
    moves.set(keyToString(first), () => ({ status: 'refused', text: unavailable }));
    const failed = await remove();
    assert.deepEqual(failed, { kind: 'failed', text: `${notRemoved}\nWhere it was chosen, in General or in a topic, that choice is already gone.\nTopics moved to «Home»: 2.\nTopics that could not move to «Home»: 1. ${unavailable}` });
    moves.clear();
    assert.deepEqual(await remove(), { kind: 'removed', movedTo: [{ name: 'Home', count: 1 }] });
  });

  it('a topic that waits for a usage limit and does not get off the login: the same', async () => {
    waitingForLimit.add(keyToString(second));
    moves.set(keyToString(second), () => ({ status: 'refused', text: 'the agent did not start' }));
    const removal = await remove();
    assert.ok(!events.includes('login deleted'));
    assert.deepEqual(removal, { kind: 'failed', text: `${notRemoved}\nTopics moved to «Home»: 2.\nTopics that could not move to «Home»: 1. the agent did not start` });
  });

  it('a move that breaks off with the topic on the store login already has moved it', async () => {
    moves.set(keyToString(second), () => {
      logins.set(keyToString(second), undefined);
      throw new Error('its notice was not posted');
    });
    assert.deepEqual(await remove(), { kind: 'removed', movedTo: [{ name: 'Home', count: 3 }] });
  });

  it('a topic whose agent is another program by now does not hold the login', async () => {
    families.set(keyToString(third), 'claude');
    assert.deepEqual(await remove(), { kind: 'removed', movedTo: [{ name: 'Home', count: 2 }] });
    assert.deepEqual(events, ['move 11', 'move 12', 'login deleted']);
  });
});
