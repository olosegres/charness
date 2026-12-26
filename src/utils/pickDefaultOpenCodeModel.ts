/** Words of a model made for one field of work (`gpt-6-cyber`, `gpt-6.2-astra-healthcare`): its name may have no general twin. */
const fieldOfWorkPattern = /-(?:cyber|healthcare)(?:-|$)/;

/** Whether the rest of a longer name is an edition (`-fast`, `-healthcare`), not a newer version (`claude-opus-5` → `claude-opus-5-6`). */
const editionPattern = /^-[a-z]/;

/**
 * @description Whether the model is a special edition: for one field of work, or of another model listed (`gpt-6.2-astra-pro` beside
 * `gpt-6.2-astra`).
 */
export function checkIsSpecialOpenCodeModel(modelId: string, modelIds: readonly string[]): boolean {
  if (fieldOfWorkPattern.test(modelId)) return true;
  return modelIds.some((other) => modelId.startsWith(other) && editionPattern.test(modelId.slice(other.length)));
}

/**
 * @description The one rule for the model of a provider that a topic starts on when nobody picked one: the first of the catalog
 * (`modelIds`, one provider's) that is no special edition, else the first; `null` for an empty catalog. OpenCode names no default per
 * provider, and OpenCode 2 lists the newest release first, which may be a model for one field of work.
 */
export function pickDefaultOpenCodeModel(modelIds: readonly string[]): string | null {
  return modelIds.find((modelId) => !checkIsSpecialOpenCodeModel(modelId, modelIds)) ?? modelIds[0] ?? null;
}
