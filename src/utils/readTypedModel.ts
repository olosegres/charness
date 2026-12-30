import { checkIsClaudeModelName, readTypedClaudeModelName } from './claudeModelPlan';

/** «5.5», «опус 5.5», «Opus 5.5.1»: meant as a model, though the bot cannot tell which. */
const mistypedModelRe = /^(?:claude\s+)?(?:\p{L}+\s+)?\d+(?:[.,-]\d+)*$/iu;
const claudeWordRe = /claude|fable|opus|sonnet|haiku/i;
/** The shape of a model id, unlike a bare word: `claude-next`, `opus5`, `vertex:my_claude[1m]`. */
const modelIdShapeRe = /^(?=.*[-_:\d])\w[\w.:@-]*(?:\[1m\])?$/;
/** `CLAUDE.md`, `claude.ai`: a file or a site. A version ends in digits. */
const nameEndingRe = /\.\p{L}+$/u;

/**
 * @name TypedModelReading
 * @description What becomes of a text while `/model` waits for a typed name: `take` — it is the name, as Claude Code takes it; `hint` — an
 * attempt the bot cannot take, the step waits on; `release` — words for the agent, the step ends.
 */
export type TypedModelReading = { kind: 'take'; model: string } | { kind: 'hint' } | { kind: 'release' };

/**
 * @description Read a text as the name of a Claude model. One the bot does not know (a gateway's own) looks like any word for the agent, so
 * it is taken only as a reply to the prompt, or when it has the shape of an id and a Claude word in it. Whom a text is for in the first place:
 * `connectors/telegram/commands/typedStep.ts`.
 */
export function readTypedModel(text: string, { isReplyToPrompt }: { isReplyToPrompt: boolean }): TypedModelReading {
  const model = readTypedClaudeModelName(text);
  if (checkIsClaudeModelName(model)) return { kind: 'take', model };
  if (mistypedModelRe.test(model)) return { kind: 'hint' };
  if (/\s/.test(model)) return isReplyToPrompt ? { kind: 'hint' } : { kind: 'release' };
  const isLikeModelId = claudeWordRe.test(model) && modelIdShapeRe.test(model) && !nameEndingRe.test(model);
  return isReplyToPrompt || isLikeModelId ? { kind: 'take', model } : { kind: 'release' };
}
