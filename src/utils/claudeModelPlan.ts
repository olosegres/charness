/**
 * @description What the screens and moves that name a Claude model share: which names the bot knows,
 * and whether a running model is the one a short name stands for.
 */

/** An alias Claude Code resolves, in any case, with or without its long-context suffix. */
const claudeModelAliasRe = /^(?:default|best|fable|opus|sonnet|haiku|opusplan)(?:\[1m\])?$/i;
/**
 * A full model id, the family's name in it: Anthropic's own (`claude-opus-5-5`, `claude-3-5-sonnet-20241022`), Vertex's (`…@20250929`),
 * Bedrock's (`us.anthropic.claude-…`). `claude-sonet` is a typo and `anthropic/claude-…` a gateway's own name: neither is known.
 */
const claudeModelIdRe = /^[\w.:-]*claude-(?:\d[\d-]*-)?(?:fable|opus|sonnet|haiku)(?:[-@][\w.:@-]+)?(?:\[1m\])?$/i;
/** A Bedrock inference profile or custom model, whose name need not say `claude`. */
const bedrockModelArnRe = /^arn:[\w-]+:bedrock:\S+$/i;

/**
 * Whether `model` is a name Claude Code or a cloud provider has for a Claude model. Another one may be right too — a gateway names its
 * models itself —, so it is taken as well, and the answer says that the bot does not know it.
 */
export function checkIsClaudeModelName(model: string): boolean {
  return claudeModelAliasRe.test(model) || claudeModelIdRe.test(model) || checkIsBedrockModelArn(model);
}

export function checkIsBedrockModelArn(model: string): boolean {
  return bedrockModelArnRe.test(model);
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
