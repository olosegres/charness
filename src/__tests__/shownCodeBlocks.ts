import { renderAgentHtml } from '../connectors/telegram/renderAgentHtml';

const renderedBlockRe = /<pre><code[^>]*>([^]*?)<\/code><\/pre>/;
const codeLineRe = /^const value(\d+) = \1;$/;

/** @description `count` different lines of code; a Telegram message holds under 200 of them. */
export function createCodeLines(count: number): string[] {
  return Array.from({ length: count }, (_unused, index) => `const value${index} = ${index};`);
}

/**
 * @description Read `messages` (their texts, in the topic's order) as a person sees them: every line in its order, a line inside of a code
 * block marked `code: `. A run of {@link createCodeLines} is one entry (`lines 0-249`), also when it goes on in the next message.
 */
export function readShownLines(messages: readonly string[]): string[] {
  const shown: string[] = [];
  let run: { mark: string; first: number; last: number } | null = null;
  const addLine = (line: string, mark: string): void => {
    if (line.trim() === '') return;
    const codeLineNumber = codeLineRe.exec(line)?.[1];
    if (codeLineNumber === undefined) {
      run = null;
      shown.push(`${mark}${line}`);
      return;
    }
    const last = Number(codeLineNumber);
    const isGoingOn = run !== null && run.mark === mark && run.last === last - 1;
    run = { mark, first: isGoingOn && run !== null ? run.first : last, last };
    if (isGoingOn) shown.pop();
    shown.push(`${mark}lines ${run.first}-${run.last}`);
  };
  for (const message of messages) {
    // The captured code of each block stands at the odd places.
    renderAgentHtml(message).split(renderedBlockRe).forEach((part, index) => {
      for (const line of part.split('\n')) addLine(line, index % 2 === 1 ? 'code: ' : '');
    });
  }
  return shown;
}

/**
 * @description Read `messages` as {@link readShownLines} does, wherever they are cut: the words that follow each other in or outside of code,
 * without white space, code marked `code: `. A block with nothing in it is `empty block`.
 */
export function readShownWords(messages: readonly string[]): string[] {
  const shown: string[] = [];
  for (const message of messages) {
    renderAgentHtml(message).split(renderedBlockRe).forEach((part, index) => {
      const isCode = index % 2 === 1;
      const words = part.replace(/\s+/g, '');
      if (words === '') {
        if (isCode) shown.push('empty block');
        return;
      }
      const mark = isCode ? 'code: ' : '';
      const last = shown.at(-1);
      if (last !== undefined && last.startsWith('code: ') === isCode) shown[shown.length - 1] = `${last}${words}`;
      else shown.push(`${mark}${words}`);
    });
  }
  return shown;
}

/** @description How many code blocks `messages` show; one that is cut counts once per message. */
export function countShownBlocks(messages: readonly string[]): number {
  return messages.reduce((count, message) => count + (renderAgentHtml(message).split(renderedBlockRe).length - 1) / 2, 0);
}
