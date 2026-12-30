import { checkIsClaudeModelName, readTypedClaudeModelName } from './claudeModelPlan';

/** «5.5», «опус 5.5», «Opus 5.5.1»: meant as a model, though the bot cannot tell which. */
const mistypedModelRe = /^(?:claude\s+)?(?:\p{L}+\s+)?\d+(?:[.,-]\d+)*$/iu;
const claudeWordRe = /claude|fable|opus|sonnet|haiku/i;

/**
 * @name TypedModelReading
 * @description What becomes of a text while `/model` waits for a typed name: `take` — it is the name, as Claude Code takes it; `hint` — an
 * attempt the bot cannot take, the step waits on; `release` — words for the agent, the step ends.
 */
export type TypedModelReading = { kind: 'take'; model: string } | { kind: 'hint' } | { kind: 'release' };

/**
 * @description Read a text as the name of a Claude model. One the bot does not know (a gateway's own) looks like any word for the agent, so
 * it is taken only as a reply to the prompt, or with a Claude word in it. Whom a text is for in the first place:
 * `connectors/telegram/commands/typedStep.ts`.
 */
export function readTypedModel(text: string, { isReplyToPrompt }: { isReplyToPrompt: boolean }): TypedModelReading {
  const model = readTypedClaudeModelName(text);
  if (checkIsClaudeModelName(model)) return { kind: 'take', model };
  if (mistypedModelRe.test(model)) return { kind: 'hint' };
  if (/\s/.test(model)) return isReplyToPrompt ? { kind: 'hint' } : { kind: 'release' };
  return isReplyToPrompt || claudeWordRe.test(model) ? { kind: 'take', model } : { kind: 'release' };
}
