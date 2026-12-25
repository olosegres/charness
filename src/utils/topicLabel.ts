/**
 * @description How a topic is named to people when the bot knows no better: the name of its forum topic, else the folder it
 * is bound to. Callers add their own last resort (a thread id reads differently in a list than in a title).
 */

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

/** @description Telegram's own name of the General topic, the same in every language. */
export const generalTopicName = 'General';
