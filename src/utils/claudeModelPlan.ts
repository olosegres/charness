/**
 * @description What the screens and moves that name a Claude model share: which names may be kept for a conversation,
 * and whether a running model is the one a short name stands for.
 */

/** An alias Claude Code resolves, in any case, with or without its long-context suffix. */
const claudeModelAliasRe = /^(?:default|best|fable|opus|sonnet|haiku|opusplan)(?:\[1m\])?$/i;
/** A full model id: Anthropic's own (`claude-opus-5-5`), Vertex's (`…@20250929`), Bedrock's (`us.anthropic.claude-…`), a gateway's (`anthropic/claude-…`). */
const claudeModelIdRe = /^[\w.:/-]*claude-[\w.:/@-]+(?:\[1m\])?$/i;
/** A Bedrock inference profile or custom model, whose name need not say `claude`. */
const bedrockModelArnRe = /^arn:[\w-]+:bedrock:\S+$/i;

/**
 * Whether `model` is a name Claude Code or a cloud provider has for a Claude model. A typo kept for a later start would break every start
 * that reads it; what a gateway calls its models only the topic's setup tells (`claudeModelEndpoint.ts`).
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
