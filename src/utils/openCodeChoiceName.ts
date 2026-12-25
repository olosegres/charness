/** @description What the screens call an OpenCode account and model chosen as one (`/limits` in General, a topic's own). */

import type { OpenCodeChoice } from '../topicChoices';
import { parseOpenCodeModelLabel } from './fallbackChain';
import { getOpenCodeAccountLabel, getOpenCodeProfile, getOpenCodeStoreAccountLabel } from './openCodeProfiles';

/** `openai · gpt-5.5`, a named login by its name; a choice without a model is named by its account alone. */
export function formatOpenCodeChoiceName(dataDir: string, storeLabels: Readonly<Record<string, string>>, choice: OpenCodeChoice): string {
  const parsed = choice.model === undefined ? null : parseOpenCodeModelLabel(choice.model);
  const provider = parsed?.providerId ?? (choice.account === undefined ? undefined : getOpenCodeProfile(dataDir, choice.account)?.provider);
  const name = choice.account !== undefined
    ? getOpenCodeAccountLabel(choice.account)
    : provider === undefined ? null : getOpenCodeStoreAccountLabel(storeLabels, provider);
  return [name, parsed?.modelId ?? (parsed === null ? choice.model : undefined)].filter(Boolean).join(' · ');
}
