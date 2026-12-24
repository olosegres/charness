/**
 * @description Which model and effort (a model variant) a topic's session runs on OpenCode 2. The server takes any model name,
 * so only one its catalog lists, or the one the conversation already runs, is ever sent: the topic's `/model` pick, else the
 * folder's default; the effort is the topic's `/effort` pick, else the instance default, as the nearest level the model offers.
 */

import { clampEffortToAvailable, getInstanceDefaultEffort } from '../effortLevels';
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

/** The catalog model a person named: `provider/model` in any case, or a part of a name; `null` when the catalog has none. */
export function findOpenCodeV2Model(input: string, models: readonly OpenCodeV2ModelInfo[]): OpenCodeV2ModelInfo | null {
  const wanted = input.trim().toLowerCase();
  const exact = models.find((model) => getOpenCodeV2ModelLabel(model).toLowerCase() === wanted);
  if (exact || wanted.includes('/')) return exact ?? null;
  const label = findModelByQuery(wanted, models.map(getOpenCodeV2ModelLabel));
  return models.find((model) => getOpenCodeV2ModelLabel(model) === label) ?? null;
}

/** The effort a model with these `variants` runs for the topic's `pick`; `null`: no variant is sent. */
export function getOpenCodeV2Variant(pick: string | null, variants: readonly string[]): string | null {
  if (pick !== null && variants.includes(pick)) return pick;
  return clampEffortToAvailable(pick ?? getInstanceDefaultEffort(), variants);
}

/** `model` with the effort it runs for the topic's `pick`. */
export function buildOpenCodeV2ModelRef(model: OpenCodeV2ModelInfo, pick: string | null): OpenCodeV2ModelRef {
  const variant = getOpenCodeV2Variant(pick, model.variants.map((entry) => entry.id));
  return { providerID: model.providerID, id: model.id, ...(variant === null ? {} : { variant }) };
}
