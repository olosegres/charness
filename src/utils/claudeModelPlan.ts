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

/** The short names every screen offers, in the order their numbers have always had. Claude Code moves each on to its family's newest version. */
export const claudeModelAliases: readonly string[] = ['fable', 'opus', 'sonnet', 'haiku'];

/** @name ClaudeModelVersions @description The model id each short name stands for now; a short name not in it: not known. */
export type ClaudeModelVersions = Readonly<Record<string, string>>;

/** @name ClaudeModelIdentity @description What a full model id says: `claude-haiku-4-5-20251001` is version 4.5 of haiku. */
export interface ClaudeModelIdentity {
  /** One of {@link claudeModelAliases}. */
  family: string;
  version: string;
  /** The id asks for the long context (`[1m]`). */
  isLongContext: boolean;
}

const claudeModelIdentityRe = new RegExp(
  '^(?:[\\w.:-]*[.:])?claude-(?:(?<olderVersion>\\d+(?:-\\d+)?)-)?(?<family>fable|opus|sonnet|haiku)'
  + '(?:-(?<version>\\d{1,2}(?:-\\d{1,2})?))?(?:[-@]\\d{8})?(?:-latest)?(?:-v\\d+(?::\\d+)?)?(?<longContext>\\[1m\\])?$',
  'i',
);
/** «Opus 5.5», «claude sonnet 4.6», «opus»: how a person writes a model. */
const spokenModelRe = /^(?:claude[\s-]+)?(fable|opus|sonnet|haiku)(?:[\s-]+(\d{1,2})(?:[.,-](\d{1,2}))?)?$/i;

/** @description What the full id says of its model, Anthropic's own or a cloud provider's; `null` for a short name, a gateway's name, a typo. */
export function parseClaudeModelId(model: string): ClaudeModelIdentity | null {
  const groups = claudeModelIdentityRe.exec(model.trim())?.groups;
  const version = groups?.version ?? groups?.olderVersion;
  if (groups === undefined || version === undefined) return null;
  return { family: groups.family.toLowerCase(), version: version.replace('-', '.'), isLongContext: groups.longContext !== undefined };
}

function capitalise(word: string): string {
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

/** @description The model as a person reads it: «Opus» for the short name, «Opus 5.5» for a version, any other name as it is. */
export function formatClaudeModelName(model: string): string {
  const identity = parseClaudeModelId(model);
  if (identity !== null) return `${capitalise(identity.family)} ${identity.version}${identity.isLongContext ? ' 1M' : ''}`;
  const alias = model.toLowerCase();
  return claudeModelAliases.includes(alias) ? capitalise(alias) : model;
}

/** @description Whether two ids are one version of one model: a date, a provider's prefix and the long context make no other model. */
export function checkIsSameClaudeModel(first: string, second: string): boolean {
  if (first.toLowerCase() === second.toLowerCase()) return true;
  const [one, other] = [parseClaudeModelId(first), parseClaudeModelId(second)];
  return one !== null && other !== null && one.family === other.family && one.version === other.version;
}

/**
 * @description Whether the running model id is the one `model` names. A version is that version alone (Opus 5.5 is not Opus 5); a short
 * name is the version it stands for now (`versions`), and any version of its family while that is not known.
 */
export function checkIsRunningClaudeModel(runningModel: string, model: string, versions: ClaudeModelVersions = {}): boolean {
  if (checkIsSameClaudeModel(runningModel, model)) return true;
  const alias = model.toLowerCase().replace('[1m]', '');
  if (!claudeModelAliases.includes(alias)) return false;
  const current = versions[alias];
  return current === undefined ? parseClaudeModelId(runningModel)?.family === alias : checkIsSameClaudeModel(runningModel, current);
}

/** @description Whether Claude Code was asked for an exact version (`asked`) and runs another one. */
export function checkIsOtherClaudeVersion(asked: string | null, runningModel: string): boolean {
  return asked !== null && parseClaudeModelId(asked) !== null && parseClaudeModelId(runningModel) !== null && !checkIsSameClaudeModel(asked, runningModel);
}

/**
 * @description Which of the offered `models` is in force. The pick kept for the conversation, while its process runs it — started before
 * an update, the process of a short name runs the version before —; else the short name of the model that runs.
 */
export function findClaudeModelInForce(
  models: readonly string[],
  { runningModel, keptModel, versions }: { runningModel: string | null; keptModel: string | null; versions: ClaudeModelVersions },
): string | null {
  if (keptModel !== null && (runningModel === null || checkIsRunningClaudeModel(runningModel, keptModel))) {
    return models.find((model) => model.toLowerCase() === keptModel.toLowerCase()) ?? null;
  }
  if (runningModel === null) return null;
  return models.find((model) => claudeModelAliases.includes(model) && checkIsRunningClaudeModel(runningModel, model, versions)) ?? null;
}

/** @description The name Claude Code takes for what a person typed: «Opus 5.5» → `claude-opus-5-5`, «Opus» → `opus`; any other text as it is. */
export function readTypedClaudeModelName(text: string): string {
  const typed = text.trim();
  const spoken = spokenModelRe.exec(typed);
  if (spoken !== null) {
    const [, family, major, minor] = spoken;
    return [...(major === undefined ? [] : ['claude']), family.toLowerCase(), major, minor].filter((part) => part !== undefined).join('-');
  }
  return parseClaudeModelId(typed) === null ? typed : typed.toLowerCase();
}
