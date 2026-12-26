/**
 * @description Keeps a code block one block when its text is cut into pieces: where a piece stands between the fences (`` ``` ``), and how
 * the block is closed at the end of one message and opened again in the next.
 *
 * A fence is a line that begins with three backticks or more and has no other backtick, as Markdown has it: `` ```sh ls``` `` in one line
 * opens nothing. A piece may be cut in the middle of a line, a fence included, so the line not ended yet is part of the state.
 *
 * Pure and without dependencies.
 */

/** @description Where a text that goes on stands. Saved as it is (`JsonStreamTailOffset.openCodeBlock`). */
export interface CodeBlockState {
  /** By the lines that have ended. */
  isInBlock: boolean;
  /** The line not ended yet, as long as it may be a fence; {@link noFenceLine} once it cannot. */
  lineInProgress: string;
}

export const outsideCodeBlocks: CodeBlockState = { isInBlock: false, lineInProgress: '' };

const noFenceLine = '-';
const bareFence = '```';
const fenceLineRe = /^[^\S\n]*`{3,}[^`\n]*$/;
const possibleFenceRe = /^(?:`{0,2}|`{3,}[^`]*)$/;
const leadingFenceLineRe = /^[^\S\n]*`{3,}[^`\n]*(?:\n|$)/;
/** A block opened at the very end of a text, with nothing in it yet. */
const endingBlankBlockRe = /(?:^|\n)[^\S\n]*`{3,}[^`\n]*\s*$/;

function checkIsFenceLine(line: string): boolean {
  return fenceLineRe.test(line);
}

/** @description Where a text stands behind `text`, which goes on from `before`. */
export function getCodeBlockState(text: string, before: CodeBlockState = outsideCodeBlocks): CodeBlockState {
  const lines = `${before.lineInProgress}${text}`.split('\n');
  const lastLine = lines[lines.length - 1].trimStart();
  const fenceCount = lines.slice(0, -1).filter(checkIsFenceLine).length;
  return {
    isInBlock: before.isInBlock !== (fenceCount % 2 === 1),
    lineInProgress: possibleFenceRe.test(lastLine) ? lastLine : noFenceLine,
  };
}

/** @description Whether what comes next is code. A fence counts as soon as it stands there, its line ended or not. */
export function checkIsInCodeBlock({ isInBlock, lineInProgress }: CodeBlockState): boolean {
  return isInBlock !== checkIsFenceLine(lineInProgress);
}

/** @description {@link CodeBlockState} as it is told on and saved: only where a text is cut inside of a code block, or in a fence. */
export function getOpenCodeBlockField(state: CodeBlockState): { openCodeBlock?: CodeBlockState } {
  return state.isInBlock || state.lineInProgress.startsWith('`') ? { openCodeBlock: state } : {};
}

/**
 * @description `rest` as a message of its own, when the text before it, in another message, ended at `state`: the block it goes on in is
 * opened again with `openingLine`, which is bare unless the caller counts no letters. A block that ends right here is not opened to stay
 * empty: its closing fence is left out. Empty when nothing is left to show.
 */
export function openCodeBlockAgain(rest: string, state: CodeBlockState, openingLine: string = bareFence): string {
  if (rest.trim() === '') return '';
  if (!checkIsInCodeBlock(state)) {
    const isFenceCut = !state.isInBlock && state.lineInProgress !== '' && leadingFenceLineRe.test(`${state.lineInProgress}${rest}`);
    return isFenceCut ? `${state.lineInProgress}${rest}` : rest.replace(/^\n+/, '');
  }
  // Cut in the line that opens it: the rest of that line comes first.
  if (!state.isInBlock) return `${openingLine}${rest}`;
  const isLineEnded = rest.startsWith('\n');
  const code = isLineEnded ? rest.slice(1) : rest;
  const lines = isLineEnded ? code : `${state.lineInProgress}${code}`;
  const closingLine = leadingFenceLineRe.exec(lines)?.[0];
  if (closingLine === undefined) return `${openingLine}\n${code}`;
  return lines.slice(closingLine.length).replace(/^\n+/, '');
}

/** @description `text` as a whole of its own: a block it ends inside of is closed, one it only opens at its end is left out. */
export function closeCodeBlock(text: string): string {
  if (!checkIsInCodeBlock(getCodeBlockState(text))) return text;
  if (endingBlankBlockRe.test(text)) return text.replace(endingBlankBlockRe, '');
  return `${text}${text.endsWith('\n') ? '' : '\n'}${bareFence}`;
}
