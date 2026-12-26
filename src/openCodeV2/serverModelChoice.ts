/**
 * @description Which model the server will run for a conversation that has none of its own: known before the turn, so that the bot can
 * ask whether its provider is signed in. The order is the pinned release's (`core/src/session/runner/model.ts`, `select`): the
 * agent's own model, the one the conversation's last step ran, the folder's default; one that is not offered is passed over.
 */

import { checkIsRecord } from '../utils/checkIsRecord';
import type { OpenCodeV2Agent, OpenCodeV2Client, OpenCodeV2ModelInfo, OpenCodeV2ModelRef } from './client';

type ServerChoiceClient = Pick<OpenCodeV2Client, 'getSession' | 'listAgents' | 'listMessages' | 'getDefaultModel'>;

/** The server lists the agent of a conversation without its own first; a list with none to start with begins with one that cannot be. */
function findAgent(agents: readonly OpenCodeV2Agent[], id: string | null | undefined): OpenCodeV2Agent | undefined {
  if (id) return agents.find((agent) => agent.id === id);
  return agents.slice(0, 1).find((agent) => agent.mode !== 'subagent' && !agent.hidden);
}

function getModelOfMessage(message: { [key: string]: unknown } | undefined): Pick<OpenCodeV2ModelRef, 'providerID' | 'id'> | null {
  const model = message?.model;
  return checkIsRecord(model) && typeof model.providerID === 'string' && typeof model.id === 'string' ? { providerID: model.providerID, id: model.id } : null;
}

/** `models`: what the folder offers, which has to be loaded. `null`: the server has nothing to run it on. */
export async function findOpenCodeV2ServerChoice(client: ServerChoiceClient, sessionId: string, directory: string, models: readonly OpenCodeV2ModelInfo[]): Promise<OpenCodeV2ModelInfo | null> {
  const find = (ref: Pick<OpenCodeV2ModelRef, 'providerID' | 'id'> | null | undefined) => models.find((model) => model.providerID === ref?.providerID && model.id === ref.id);
  const { agent: agentId } = await client.getSession(sessionId);
  const agents = await client.listAgents(directory);
  const ofAgent = find(findAgent(agents, agentId)?.model);
  if (ofAgent) return ofAgent;
  const [lastAnswer] = await client.listMessages(sessionId, { limit: 1, type: 'assistant' }, 1);
  const ofLastStep = find(getModelOfMessage(lastAnswer));
  if (ofLastStep) return ofLastStep;
  return client.getDefaultModel(directory);
}
