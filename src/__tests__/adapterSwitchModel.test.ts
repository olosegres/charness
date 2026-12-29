/**
 * @description The model a topic's record names when the topic changes its agent (`switchThreadAdapter` in `bot.ts`, run as it stands
 * there): the ready line, `/status` and the pinned status show it when the agent itself names none, so the model of the agent left
 * behind must not stay in it («Claude Code ready … Model: openai/gpt-6.2-sol»).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkIsSameConversationSwitch } from '../adapters/createAdapter';
import { claudeJsonStreamAdapterName, claudeTmuxAdapterName, openCodeAdapterName, terminalAdapterName } from '../adapters/adapterNames';
import { getAdapterSwitchSessionIds } from '../utils/adapterSwitchSessionIds';
import { createBotFunctions } from './botSource';
import type { SessionKey } from '../sessionKey';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };

interface AgentRecord { name: string; model?: string }

/** The model in the topic's record after `record`'s agent gave way to `nextName`. */
async function getModelAfterSwitch(record: AgentRecord, nextName: string): Promise<string | undefined> {
  let saved: AgentRecord | undefined = record;
  const bot = createBotFunctions<'switchThreadAdapter', unknown[]>(['switchThreadAdapter'], {
    checkIsSameConversationSwitch,
    getAdapterSwitchSessionIds,
    openCodeAdapterName,
    getThreadAdapterNameRaw: () => record.name,
    getAdapter: () => ({ checkIsActive: () => false }),
    state: {
      getAgent: () => saved,
      getParkedSession: () => null,
      setParkedSession: async () => {},
      removeAgent: async () => { saved = undefined; },
      setAgent: async (_key: SessionKey, next: AgentRecord) => { saved = next; },
    },
    openCodeForAllTopics: { releaseOwedTopic: async () => {} },
    console,
  });
  await bot.switchThreadAdapter(key, nextName);
  assert.equal(saved?.name, nextName, 'the record names the new agent');
  return saved?.model;
}

describe('the model in a topic\'s record when the topic changes its agent', () => {
  it('another agent takes over: the model of the one before is not its', async () => {
    assert.equal(await getModelAfterSwitch({ name: openCodeAdapterName, model: 'openai/gpt-6.2-sol' }, claudeJsonStreamAdapterName), undefined);
    assert.equal(await getModelAfterSwitch({ name: openCodeAdapterName, model: 'openai/gpt-6.2-sol' }, terminalAdapterName), undefined);
  });

  it('the same agent goes on: the model stays', async () => {
    assert.equal(await getModelAfterSwitch({ name: openCodeAdapterName, model: 'openai/gpt-6.2-sol' }, openCodeAdapterName), 'openai/gpt-6.2-sol');
    assert.equal(await getModelAfterSwitch({ name: claudeTmuxAdapterName, model: 'opus' }, claudeJsonStreamAdapterName), 'opus');
  });
});
