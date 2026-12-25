/**
 * @description A conversation whose model the server chooses gets it as its own, with the topic's effort, before the first call of
 * its first turn. The bot sets a model only when a person picked one: a default it reads may be a wrong one, as a server that is
 * loading a folder anew lists its built-in models alone. The server itself chooses once that is over, but asks for no effort. So the
 * bot leaves the efforts here, best first; the session gets the first one the chosen model offers, and its sub-agents take the model
 * and the effort from it.
 */

import { logPluginError } from './logPluginError';
import type { ModelResolveEvent, PluginContext } from './openCodeApi';
import { getSessionFlag } from './sessionState';

/** @description The `experimental.model.resolve` hook. A call whose model cannot be kept goes out as the server has it. */
export async function handleModelResolve(context: PluginContext, event: ModelResolveEvent): Promise<void> {
  const { sessionID, kind, model } = event;
  if (kind !== 'primary') return;
  try {
    const levels = await getSessionFlag(context, sessionID, 'effortLevels');
    if (!Array.isArray(levels)) return;
    const session = await context.session.get({ sessionID });
    if (session.model) return;
    const { data } = await context.model.list();
    const offered = data.find((entry) => entry.providerID === model.providerID && entry.id === model.id)?.variants ?? [];
    const effort = levels.find((level) => offered.some((variant) => variant.id === level));
    const kept = typeof effort === 'string' ? { ...model, variant: effort } : model;
    await context.session.switchModel({ sessionID, model: kept });
    event.model = kept;
  } catch (error) {
    logPluginError(`the model chosen for ${sessionID} could not be kept`, error);
  }
}

export async function registerChosenModel(context: PluginContext): Promise<void> {
  await context.session.hook('experimental.model.resolve', (event) => handleModelResolve(context, event));
}
