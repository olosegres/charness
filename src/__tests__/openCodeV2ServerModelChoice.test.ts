/**
 * @description The model the OpenCode 2 server will run for a conversation without one of its own (`openCodeV2/serverModelChoice.ts`), in
 * the pinned release's order. That the server really goes by it, and what the bot does with it: `openCodeV2Harness/openCodeV2SignInLive.test.ts`,
 * "the default login, its provider to be signed in first".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OpenCodeV2Agent, OpenCodeV2Message, OpenCodeV2ModelInfo, OpenCodeV2SessionInfo } from '../openCodeV2/client';
import { findOpenCodeV2AgentModel, findOpenCodeV2ServerChoice } from '../openCodeV2/serverModelChoice';

const createModel = (id: string): OpenCodeV2ModelInfo => ({ id, modelID: id, providerID: 'local', name: id, status: 'active', enabled: true, variants: [], limit: {} });
const models = ['of-build', 'of-plan', 'ran-last', 'default'].map(createModel);
const refTo = (id: string) => ({ providerID: 'local', id });
const build: OpenCodeV2Agent = { id: 'build', mode: 'primary', hidden: false, model: refTo('of-build') };
const plan: OpenCodeV2Agent = { id: 'plan', mode: 'primary', hidden: false, model: refTo('of-plan') };
const ranLast: OpenCodeV2Message = { id: 'msg_1', type: 'assistant', time: { created: 1 }, model: refTo('ran-last') };

for (const { label, agents, agent, messages = [], expected } of [
  { label: 'the model of the agent listed first', agents: [build, plan], messages: [ranLast], expected: 'of-build' },
  { label: 'the model of the conversation\'s own agent', agents: [build, plan], agent: 'plan', messages: [ranLast], expected: 'of-plan' },
  { label: 'an agent without a model: what the last step ran', agents: [{ ...build, model: undefined }, plan], messages: [ranLast], expected: 'ran-last' },
  { label: 'an agent whose model is not offered: what the last step ran', agents: [{ ...build, model: refTo('gone') }], messages: [ranLast], expected: 'ran-last' },
  { label: 'nothing ran yet: the default', agents: [{ ...build, model: undefined }], expected: 'default' },
  { label: 'what the last step ran is not offered any more: the default', agents: [], messages: [{ ...ranLast, model: refTo('gone') }], expected: 'default' },
  { label: 'no agent to start with, only a sub-agent: the default', agents: [{ ...plan, mode: 'subagent' as const }], expected: 'default' },
  { label: 'no agent to start with, only a hidden one: the default', agents: [{ ...plan, hidden: true }], expected: 'default' },
]) {
  test(label, async () => {
    const session: OpenCodeV2SessionInfo = { id: 'ses_1', projectID: 'p', agent, location: { directory: '/home/user/project' }, time: { created: 1, updated: 1 } };
    const chosen = await findOpenCodeV2ServerChoice({
      getSession: async () => session,
      listAgents: async () => agents,
      listMessages: async () => messages,
      getDefaultModel: async () => createModel('default'),
    }, session.id, session.location.directory, models);
    assert.equal(chosen?.id, expected);
  });
}

for (const { label, agents, expected } of [
  { label: 'the model the agent names is the config\'s word', agents: [build], expected: 'of-build' },
  { label: 'an agent without a model names none, whatever ran last', agents: [{ ...build, model: undefined }], expected: undefined },
  { label: 'a model the agent names that is not offered counts for none', agents: [{ ...build, model: refTo('gone') }], expected: undefined },
]) {
  test(label, async () => {
    const session: OpenCodeV2SessionInfo = { id: 'ses_1', projectID: 'p', location: { directory: '/home/user/project' }, time: { created: 1, updated: 1 } };
    const named = await findOpenCodeV2AgentModel({ getSession: async () => session, listAgents: async () => agents }, session.id, session.location.directory, models);
    assert.equal(named?.id, expected);
  });
}
