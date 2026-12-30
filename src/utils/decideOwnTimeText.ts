import { checkIsTimeUnitWord, parseWithdrawTime, type TypedWithdrawTime } from './parseWithdrawTime';

/** An attempt at a time has at most this many words besides its numbers and units: more of them are words for the agent. */
const maxAttemptWords = 1;
const startingNumberRe = /^\s*\p{Nd}/u;
const numberRe = /\p{Nd}+(?:[.,]\p{Nd}+)?/gu;

/** @name OwnTimeTextInput @description A text that came while the bot waits for a typed «own time», and what it is read against. */
export interface OwnTimeTextInput {
  text: string;
  locale: string;
  /** Sent by the person who tapped «My own time». */
  isFromAsker: boolean;
  isForwarded: boolean;
  /** Another typed step of the topic waits (a key, a name, an address): the text is its. */
  isOtherStepArmed: boolean;
  /** The message this one is genuinely a reply to, `null` for none. */
  replyToMessageId: number | null;
  promptMessageId: number;
}

/**
 * @description What becomes of the text: `apply` — it is the time; `hint` — an attempt the bot cannot take, the step waits on;
 * `release` — the words are not for this step, which ends; `stays` — not for it either, and the step waits on. The words of
 * `release` and `stays` go their usual way.
 */
export type OwnTimeTextVerdict =
  | { kind: 'apply'; hours: number }
  | { kind: 'hint'; problem: Exclude<TypedWithdrawTime['kind'], 'time'> }
  | { kind: 'release' }
  | { kind: 'stays' };

/** The words of `text` that are neither a number nor a unit of time, as `locale` splits them (Japanese and Chinese have no spaces). */
function countOtherWords(text: string, locale: string): number {
  const words = new Intl.Segmenter(locale, { granularity: 'word' }).segment(text.normalize('NFKC').replace(numberRe, ' '));
  return [...words].filter(({ segment, isWordLike }) => isWordLike && !checkIsTimeUnitWord(segment.toLowerCase(), locale)).length;
}

/** @description Decide whom a text belongs to while `/question_wait` waits for a typed time (README of `connectors/telegram/commands`). */
export function decideOwnTimeText({ text, locale, isFromAsker, isForwarded, isOtherStepArmed, replyToMessageId, promptMessageId }: OwnTimeTextInput): OwnTimeTextVerdict {
  // Another typed step is the newer question, whoever writes now.
  if (isOtherStepArmed) return { kind: 'release' };
  if (!isFromAsker || isForwarded) return { kind: 'stays' };
  const isReplyToPrompt = replyToMessageId === promptMessageId;
  // A reply to another message (a question, the agent's words) is meant for that message.
  if (replyToMessageId !== null && !isReplyToPrompt) return { kind: 'release' };
  const typed = parseWithdrawTime(text, locale);
  if (typed.kind === 'time') return { kind: 'apply', hours: typed.hours };
  // A time the bot can read is one whatever it says; else it has to look like a mistyped one.
  const isAttempt = typed.kind !== 'unreadable'
    || ((isReplyToPrompt || startingNumberRe.test(text)) && countOtherWords(text, locale) <= maxAttemptWords);
  return isAttempt ? { kind: 'hint', problem: typed.kind } : { kind: 'release' };
}
