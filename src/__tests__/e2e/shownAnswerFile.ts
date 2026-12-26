import * as fs from 'node:fs';
import * as path from 'node:path';
import { keyToString, type SessionKey } from '../../sessionKey';
import type { SavedShownAnswer } from '../../utils/shownAnswers';
import type { IsolatedCharness, IsolatedInstanceLayout } from './isolatedCharness';

const savedTimeoutMs = 20 * 1000;

/** @description Where the bot notes how far a topic was shown its agent's answer (`utils/shownAnswerMarks.ts`). */
export function getShownAnswerPath(layout: IsolatedInstanceLayout, key: SessionKey): string {
  return path.join(layout.dataDir, 'shown-answers', `${encodeURIComponent(keyToString(key))}.json`);
}

/** @description The texts kept in the file at `filePath` until the topic is shown them; a topic with nothing to keep has no file. */
export function readKeptTexts(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  const { unsentTexts }: SavedShownAnswer = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return unsentTexts;
}

/**
 * @description Wait until the bot has noted that the topic was shown `text`, the beginning of the agent's message `messageId`.
 *
 * A test that KILLS the bot after a message waits for this, not for the message alone: the fake Bot API has a message before the bot has
 * the reply to its send, and a bot killed in between cannot know that the message arrived; the next one tells it again.
 */
export async function waitForShownAnswerNoted(charness: IsolatedCharness, layout: IsolatedInstanceLayout, key: SessionKey, messageId: string, text: string): Promise<void> {
  const filePath = getShownAnswerPath(layout, key);
  await charness.waitFor(`the bot to note that «${text}» was shown`, savedTimeoutMs, () => {
    if (!fs.existsSync(filePath)) return false;
    const { mark }: SavedShownAnswer = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return mark?.position.messageId === messageId && mark.position.length === text.length;
  });
}
