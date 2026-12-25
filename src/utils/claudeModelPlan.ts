/**
 * @description What the screens and moves that name a Claude model share: which names may be kept for a conversation,
 * and whether a running model is the one a short name stands for.
 */

/** An alias Claude Code resolves, or a full model id, either with its long-context suffix. */
const claudeModelNameRe = /^(?:fable|opus|sonnet|haiku|opusplan|claude-[a-z0-9.-]+)(?:\[1m\])?$/;

/** Whether `model` may be kept for a later start: a typo kept there would break every start that reads it. */
export function checkIsClaudeModelName(model: string): boolean {
  return claudeModelNameRe.test(model);
}

/** Whether the running model id (`claude-opus-5-5`) is the one `model` names (an alias, or the id itself). */
export function checkIsRunningClaudeModel(runningModel: string, model: string): boolean {
  return runningModel.toLowerCase().includes(model.toLowerCase());
}

/** The alias of `aliases` that `model` is, `null` for none: what a picker of aliases marks. */
export function findClaudeModelAlias(model: string | null, aliases: readonly string[]): string | null {
  if (model === null) return null;
  return aliases.find((alias) => checkIsRunningClaudeModel(model, alias)) ?? null;
}
