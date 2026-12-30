/**
 * @description The shape of the block that tells an agent of the conversation a topic had before its bot changed the OpenCode
 * version (`openCodeHandover.ts` decides when, `utils/fallbackBridge.ts` writes the text), and how it is taken off a stored prompt
 * again. Apart from both, because the readers that show or judge a stored prompt need only this: this module imports nothing.
 */

/** The first line of the block starts with it. A person's words never open a line with `[` (the author marks escape it). */
export const earlierConversationMarker = '[Earlier conversation]';

const earlierConversationEndLine = '[End of the earlier conversation]';

const blockSeparator = '\n\n';

/** @description `lines` as the block; an end line inside them (a conversation about this very text) would close it early, so it is defused. */
export function buildEarlierConversationBlock(lines: readonly string[]): string {
  const inner = lines.join('\n').replaceAll(earlierConversationEndLine, earlierConversationEndLine.slice(1, -1));
  return `${earlierConversationMarker} ${inner}\n${earlierConversationEndLine}`;
}

/** @description `text` without the block, and what the block says (`null`: it holds none). */
export function splitEarlierConversationBlock(text: string): { text: string; block: string | null } {
  const start = text.startsWith(earlierConversationMarker) ? 0 : text.indexOf(`\n${earlierConversationMarker}`) + 1;
  if (start === 0 && !text.startsWith(earlierConversationMarker)) return { text, block: null };
  const end = text.indexOf(`\n${earlierConversationEndLine}`, start);
  if (end < 0) return { text, block: null };
  const rest = text.slice(end + 1 + earlierConversationEndLine.length);
  return {
    text: `${text.slice(0, start)}${rest.startsWith(blockSeparator) ? rest.slice(blockSeparator.length) : rest}`,
    block: text.slice(start + earlierConversationMarker.length, end).trim(),
  };
}
