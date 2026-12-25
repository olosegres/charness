/**
 * @description How a topic is named to people when the bot knows no better: the name of its forum topic, else the folder it
 * is bound to. Callers add their own last resort (a thread id reads differently in a list than in a title).
 */

import type { SessionKey } from '../sessionKey';
import { checkIsGeneralTopic } from '../threadRouting';

/** What a binding tells of a topic's name. */
export interface TopicLabelSource {
  topicName?: string;
  subdir: string;
}

/**
 * @description The topic's own name, else its bound folder as `formatFolder` writes one; `null` when the bot knows neither (an
 * unbound topic never named).
 */
export function getTopicNameOrFolder(binding: TopicLabelSource | null | undefined, formatFolder: (subdir: string) => string): string | null {
  if (binding?.topicName) return binding.topicName;
  return binding?.subdir ? formatFolder(binding.subdir) : null;
}

/** Telegram's own name of the General topic, the same in every language. */
const generalTopicName = 'General';

/**
 * @description The name of the group's General topic, `null` for every other conversation. The main thread of a private chat behaves like
 * General and is not called so: an owner with both would see two conversations of one name.
 */
export function getGeneralTopicName(key: SessionKey): string | null {
  return checkIsGeneralTopic(key) ? generalTopicName : null;
}
