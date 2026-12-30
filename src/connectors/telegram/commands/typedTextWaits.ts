/**
 * One typed text at a time: a topic never waits for two (a name, a key, an address, a sign-in's code). Every feature that takes the next
 * message for itself is listed here once, and calls `endWaits` right before it asks: whatever waited is over, and the topic is told.
 * Without it both would wait and the text would go to the one the text handler asks first, not to the one the person answers.
 * See README.md in this folder.
 */
import { keyToString, type SessionKey } from '../../../sessionKey';
import { t } from '../../../i18n';
import type { BotCore } from './botCore';

/** @name TypedTextWaitName @description The features of the bot that take a topic's next typed text. */
export type TypedTextWaitName = 'signIn' | 'accountName' | 'topicName' | 'sttInput' | 'reminderText' | 'folderName' | 'runnersAddress' | 'setting';

/** One feature that takes the topic's next typed text. */
export interface TypedTextWait {
  /** Whether it takes the next text, or will once something under way has come (a sign-in whose link is not out yet). */
  checkIsAwaited: (key: SessionKey) => boolean;
  /** Stop waiting: on return the next text is not its own. The promise is what is left to show (a screen drawn again). */
  end: (key: SessionKey) => void | Promise<void>;
  /** Its end tells the topic in words of its own, so the common line is left out. */
  isEndTold?: true;
}

export interface TypedTextWaitsPorts extends Pick<BotCore, 'replyToThread'> {
  waits: Record<TypedTextWaitName, TypedTextWait>;
}

/** @description Build the one list of a topic's typed-text waits: `bot.ts` makes it once and hands `endWaits` to every feature on it. */
export function createTypedTextWaits({ replyToThread, waits }: TypedTextWaitsPorts) {
  function reportFailedEnd(key: SessionKey, error: unknown): void {
    console.warn(`[typed-text] ${keyToString(key)}: the end of an earlier question was not shown: ${error instanceof Error ? error.message : String(error)}`);
  }

  /**
   * @description Call right before a new question for a typed text is asked: whatever waits in the topic is over on return, and the line
   * saying so is on its way ahead of the question. `except` — a feature that sees to its own earlier question itself.
   */
  function endWaits(key: SessionKey, except?: TypedTextWaitName): void {
    const names = Object.keys(waits) as TypedTextWaitName[];
    const awaited = names.filter((name) => name !== except && waits[name].checkIsAwaited(key)).map((name) => waits[name]);
    for (const wait of awaited) wait.end(key)?.catch((error: unknown) => reportFailedEnd(key, error));
    if (awaited.some((wait) => wait.isEndTold !== true)) replyToThread(key, t('typedText.replaced')).catch((error: unknown) => reportFailedEnd(key, error));
  }

  return { endWaits };
}
