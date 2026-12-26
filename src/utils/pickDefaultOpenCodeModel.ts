import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';

/**
 * The model a provider starts on by name. OpenAI: its newest one, `gpt-6.2-astra`, costs four times as much per token (8/40 against
 * 2/10). Claude Agent: what Claude Code lists has no order to go by.
 */
const namedDefaultModelIds: ReadonlyMap<string, string> = new Map([['openai', 'gpt-6.2-sol'], [claudeAgentProviderId, 'opus']]);

/** Words of a model made for one field of work (`gpt-6-cyber`, `gpt-6.2-astra-healthcare`): its name may have no general twin. */
const fieldOfWorkPattern = /-(?:cyber|healthcare)(?:-|$)/;

/** Whether the rest of a longer name is an edition (`-fast`, `-healthcare`), not a newer version (`claude-opus-5` → `claude-opus-5-6`). */
const editionPattern = /^-[a-z]/;

/**
 * Whether the model is a special edition: for one field of work, or of another model listed (`gpt-6.2-astra-pro` beside
 * `gpt-6.2-astra`).
 */
function checkIsSpecialOpenCodeModel(modelId: string, modelIds: readonly string[]): boolean {
  if (fieldOfWorkPattern.test(modelId)) return true;
  return modelIds.some((other) => modelId.startsWith(other) && editionPattern.test(modelId.slice(other.length)));
}

/** @description The models that are no special edition; all of them when there is nothing else. */
export function listGeneralOpenCodeModels(modelIds: readonly string[]): readonly string[] {
  const general = modelIds.filter((modelId) => !checkIsSpecialOpenCodeModel(modelId, modelIds));
  return general.length > 0 ? general : modelIds;
}

/** @description The model of the provider named above, if its catalog offers it. */
export function findNamedDefaultOpenCodeModel(providerId: string, modelIds: readonly string[]): string | null {
  const named = namedDefaultModelIds.get(providerId);
  return named !== undefined && modelIds.includes(named) ? named : null;
}

/**
 * @description The one rule for the model of a provider that a topic starts on when nobody picked one, `modelIds` being the
 * provider's catalog: the one named for the provider, else the first that is no special edition, else the first; `null` for an empty
 * catalog. OpenCode names no default per provider, and OpenCode 2 lists the newest release first, which may be a model for one field of work.
 */
export function pickDefaultOpenCodeModel(providerId: string, modelIds: readonly string[]): string | null {
  return findNamedDefaultOpenCodeModel(providerId, modelIds) ?? listGeneralOpenCodeModels(modelIds)[0] ?? null;
}
