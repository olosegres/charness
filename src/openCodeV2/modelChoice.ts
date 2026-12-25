/**
 * @description Which model and effort (a model variant) a topic's session runs on OpenCode 2. The server takes any model name,
 * so only one its catalog lists, or the one the conversation already runs, is ever sent: the topic's `/model` pick, else what the
 * conversation ran, else none, which leaves it to the server. The effort is the topic's `/effort` pick, else the instance default,
 * as the nearest level the model offers.
 */

import { getEffortLevelsByPreference, getInstanceDefaultEffort } from '../effortLevels';
import { findModelByQuery } from '../utils/openCodeModelQuery';
import type { OpenCodeV2ModelInfo, OpenCodeV2ModelRef } from './client';

/** `provider/model`, how the bot names a model everywhere. */
export function getOpenCodeV2ModelLabel(model: Pick<OpenCodeV2ModelRef, 'providerID' | 'id'>): string {
  return `${model.providerID}/${model.id}`;
}

/** What two choices are compared by: the model and its variant. */
export function getOpenCodeV2ModelStamp(model: OpenCodeV2ModelRef): string {
  return `${getOpenCodeV2ModelLabel(model)}#${model.variant ?? ''}`;
}

/** The provider the server offers without any config or login: remote models, most of them listed ahead of the person's own. */
const builtInProviderId = 'opencode';

/**
 * The catalog model a person named: `provider/model` in any case, or a part of a name; `null` when the catalog has none. A part means
 * a model of the person's own providers first, and a built-in one only where none of theirs has it.
 */
export function findOpenCodeV2Model(input: string, models: readonly OpenCodeV2ModelInfo[]): OpenCodeV2ModelInfo | null {
  const wanted = input.trim().toLowerCase();
  const exact = models.find((model) => getOpenCodeV2ModelLabel(model).toLowerCase() === wanted);
  if (exact || wanted.includes('/')) return exact ?? null;
  const own = models.filter((model) => model.providerID !== builtInProviderId);
  const label = findModelByQuery(wanted, own.map(getOpenCodeV2ModelLabel)) ?? findModelByQuery(wanted, models.map(getOpenCodeV2ModelLabel));
  return models.find((model) => getOpenCodeV2ModelLabel(model) === label) ?? null;
}

/** The efforts for the topic's `pick`, best first: a model runs the first one it offers. Empty: none is asked for. */
export function getOpenCodeV2EffortLevels(pick: string | null): string[] {
  if (pick === null) return getEffortLevelsByPreference(getInstanceDefaultEffort());
  return [pick, ...getEffortLevelsByPreference(pick).filter((level) => level !== pick)];
}

/** `model` with the effort it runs for the topic's `pick`. */
export function buildOpenCodeV2ModelRef(model: OpenCodeV2ModelInfo, pick: string | null): OpenCodeV2ModelRef {
  const variant = getOpenCodeV2EffortLevels(pick).find((level) => model.variants.some((entry) => entry.id === level));
  return { providerID: model.providerID, id: model.id, ...(variant === undefined ? {} : { variant }) };
}
