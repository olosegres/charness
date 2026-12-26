/**
 * @description What a terminal topic's shell is given. The bot leads a prompt with lines of its own — the topic's name and folder, the
 * request, a reply quote, where a file was saved —, and a shell would run them: a topic named `$(…)` is a command there. So a shell is
 * typed the person's own words and nothing else, and a prompt that carries none is not typed at all (`typeIntoShell` in `bot.ts`, the one
 * write into a shell).
 */
import type { MessageContext } from './messageContext';
import type { TopicRequestIntake } from './topicRequest';

/** What a person gave, apart from the prompt made of it. */
export interface ShellInput {
  /** What they typed or said, or a file's caption; absent for a file without one, and for {@link areForwardedWordsLeftOut}. */
  words?: string;
  /** There were words, of somebody else: what a forwarded voice message says and a forwarded file's caption are not typed, and the topic is told. */
  areForwardedWordsLeftOut?: boolean;
  /** Where the files they sent were saved: told in the topic, never typed. */
  savedPaths?: readonly string[];
}

/**
 * @description The {@link ShellInput} of a person's prompt; `undefined` when a shell gets nothing of it: the bot made the prompt
 * (`/schedule` wraps its words, an answer to the agent's question is worded for the agent), or its sender is a topic member, who may talk
 * to an agent only.
 *
 * A text the operator forwards is typed like one they typed: they saw it and sent it on as it stands. What a forwarded voice message says
 * nobody has read, and a forwarded file is sent on for the file, so neither its caption nor those words are typed.
 */
export function getShellInput(text: string, intake: TopicRequestIntake | null, messageContext: MessageContext | undefined): ShellInput | undefined {
  if (intake === null || messageContext?.nonOperatorSender !== undefined) return undefined;
  if (intake.source === 'text') return { words: text };
  if (intake.source !== 'voice' && intake.files === undefined) return undefined;
  const words = (intake.source === 'voice' ? text : intake.files?.caption)?.trim() || undefined;
  const savedPaths = intake.files?.savedPaths;
  if (words !== undefined && messageContext?.isForwarded === true) return { areForwardedWordsLeftOut: true, savedPaths };
  return { words, savedPaths };
}
