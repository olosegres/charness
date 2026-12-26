import { claudeAgentProviderId } from './claudeAgentProvider';
import type { ModelInfo, ModelRef } from './openCodeApi';

/** The provider's family of cheap models. A provider that is not listed has no summary model. */
const summaryFamilies: { [providerID: string]: string } = {
  openai: 'gpt-luna',
  google: 'gemini-flash',
  anthropic: 'claude-haiku',
  [claudeAgentProviderId]: 'claude-haiku',
};

/** Asked for when the model offers it: a summary needs little reasoning. */
const summaryVariant = 'low';

/**
 * @description The model that summarizes for a session of `providerID`: the newest plain model of the provider's cheap family.
 * An id that is another id of the family with something added (`-fast`, `-pro`, a date) is not plain, also when the plain one
 * is disabled: with no plain model left there is no summary model.
 */
export function pickSummaryModel(models: ModelInfo[], providerID: string): ModelRef | undefined {
  const family = summaryFamilies[providerID];
  if (family === undefined) return undefined;
  const ofFamily = models.filter((model) => model.providerID === providerID && model.family === family);
  const usable = ofFamily
    .filter((model) => !ofFamily.some((other) => model.id.startsWith(`${other.id}-`)))
    .filter((model) => model.enabled && model.status !== 'deprecated');
  const [newest] = usable.sort((left, right) => right.time.released - left.time.released || right.id.localeCompare(left.id));
  if (newest === undefined) return undefined;
  const hasVariant = newest.variants.some((variant) => variant.id === summaryVariant);
  return { providerID, id: newest.id, ...(hasVariant ? { variant: summaryVariant } : {}) };
}
