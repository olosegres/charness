import { parseWithdrawTime, type TypedWithdrawTime } from './parseWithdrawTime';

/** An attempt at a time is at most this long: anything longer is somebody's words for the agent. */
const maxAttemptLength = 20;
const digitRe = /\p{Nd}/u;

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
  const isAttempt = typed.kind !== 'unreadable' || isReplyToPrompt || (digitRe.test(text) && [...text].length <= maxAttemptLength);
  return isAttempt ? { kind: 'hint', problem: typed.kind } : { kind: 'release' };
}
