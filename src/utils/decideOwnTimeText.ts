import { checkIsTimeUnitWord, parseWithdrawTime, type TypedWithdrawTime } from './parseWithdrawTime';

/** An attempt at a time has at most this many words besides its numbers and units: more of them are words for the agent. */
const maxAttemptWords = 1;
const startingNumberRe = /^\s*\p{Nd}/u;
const numberRe = /\p{Nd}+(?:[.,]\p{Nd}+)?/gu;

/** @name OwnTimeTextInput @description A text of the person the bot waits for a typed «own time» from. */
export interface OwnTimeTextInput {
  text: string;
  locale: string;
  isReplyToPrompt: boolean;
}

/**
 * @description What becomes of the text: `apply` — it is the time; `hint` — an attempt the bot cannot take, the step waits on;
 * `release` — words for the agent, the step ends.
 */
export type OwnTimeTextVerdict =
  | { kind: 'apply'; hours: number }
  | { kind: 'hint'; problem: Exclude<TypedWithdrawTime['kind'], 'time'> }
  | { kind: 'release' };

/** The words of `text` that are neither a number nor a unit of time, as `locale` splits them (Japanese and Chinese have no spaces). */
function countOtherWords(text: string, locale: string): number {
  const words = new Intl.Segmenter(locale, { granularity: 'word' }).segment(text.normalize('NFKC').replace(numberRe, ' '));
  return [...words].filter(({ segment, isWordLike }) => isWordLike && !checkIsTimeUnitWord(segment.toLowerCase(), locale)).length;
}

/** @description Whether the text is a time, an attempt at one, or words for the agent. Whom a text is for in the first place: `connectors/telegram/commands/typedStep.ts`. */
export function decideOwnTimeText({ text, locale, isReplyToPrompt }: OwnTimeTextInput): OwnTimeTextVerdict {
  const typed = parseWithdrawTime(text, locale);
  if (typed.kind === 'time') return { kind: 'apply', hours: typed.hours };
  // A time the bot can read is one whatever it says; else it has to look like a mistyped one.
  const isAttempt = typed.kind !== 'unreadable'
    || ((isReplyToPrompt || startingNumberRe.test(text)) && countOtherWords(text, locale) <= maxAttemptWords);
  return isAttempt ? { kind: 'hint', problem: typed.kind } : { kind: 'release' };
}
