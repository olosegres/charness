/** @description An OpenCode account and model chosen as one (`/limits` in General, a topic's own), as the screens name and mark it. */

import type { OpenCodeChoice } from '../topicChoices';
import { parseOpenCodeModelLabel } from './fallbackChain';
import type { OpenCodeMoveTarget } from './openCodePendingMoves';
import { getOpenCodeAccountLabel, getOpenCodeProfile, getOpenCodeStoreAccountLabel } from './openCodeProfiles';

/** The rung the choice stands for, to mark it on a screen; `null` for none, and for one that names no model. */
export function getOpenCodeChoiceRung(choice: OpenCodeChoice | undefined): OpenCodeMoveTarget | null {
  const parsed = choice?.model === undefined ? null : parseOpenCodeModelLabel(choice.model);
  if (choice === undefined || parsed === null) return null;
  return { backend: 'opencode', ...parsed, ...(choice.account === undefined ? {} : { account: choice.account }) };
}

/** `openai · gpt-5.5`, a named login by its name; a choice without a model is named by its account alone. */
export function formatOpenCodeChoiceName(dataDir: string, storeLabels: Readonly<Record<string, string>>, choice: OpenCodeChoice): string {
  const parsed = choice.model === undefined ? null : parseOpenCodeModelLabel(choice.model);
  const provider = parsed?.providerId ?? (choice.account === undefined ? undefined : getOpenCodeProfile(dataDir, choice.account)?.provider);
  const name = choice.account !== undefined
    ? getOpenCodeAccountLabel(choice.account)
    : provider === undefined ? null : getOpenCodeStoreAccountLabel(storeLabels, provider);
  return [name, parsed?.modelId ?? (parsed === null ? choice.model : undefined)].filter(Boolean).join(' · ');
}
