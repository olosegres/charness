/**
 * @description A second provider of the scripted model that the plugin's summarizer knows: registered as `openai`, with a plain
 * `gpt-luna` model, newer than any in OpenCode's catalog, and a `-pro` sibling the picker must pass over. A provider's
 * `baseURL` takes the place of the catalog models' own, so none of its calls leaves the machine.
 *
 * Matches neither runner glob.
 */

export const summaryProviderId = 'openai';
export const summaryMainModelId = 'test-main';
export const summaryModelId = 'test-1-luna';
export const summaryProviderKey = 'summary-provider-key';

/** @description The `providers` entry to merge into the harness's config; `modelBaseUrl` is the scripted model's. */
export function getSummaryProviderConfig(modelBaseUrl: string) {
  const limit = { context: 200_000, output: 32_000 };
  const cheap = { family: 'gpt-luna', limit, variants: [{ id: 'low', settings: { reasoningEffort: 'low' } }] };
  return {
    [summaryProviderId]: {
      name: 'Scripted summaries',
      package: '@ai-sdk/openai',
      settings: { baseURL: modelBaseUrl, apiKey: summaryProviderKey },
      models: {
        [summaryMainModelId]: { name: 'Main', limit },
        [summaryModelId]: { ...cheap, name: 'Cheap', releaseDate: '2031-01-01' },
        [`${summaryModelId}-pro`]: { ...cheap, name: 'Cheap, pro', releaseDate: '2032-01-01' },
      },
    },
  };
}
