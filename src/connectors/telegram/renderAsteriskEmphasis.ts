/**
 * @description Which asterisks of an agent's text are emphasis, and which are its own characters (`19*21`, `*.ts`, `char *p`).
 *
 * Taking any two asterisks of a line for a pair ate the operators of a formula: «19*21 = 399 … 17*23 = 391» reached the person as
 * «1921 = 399 … 1723 = 391». The rules follow CommonMark (https://spec.commonmark.org/0.31.2/#emphasis-and-strong-emphasis): an
 * asterisk before a space opens nothing, one after a space closes nothing. They differ from it on purpose in three places:
 *  - an asterisk INSIDE a word opens nothing (CommonMark says so of `_` only, and reads `5*6*78` as emphasis: the bug itself);
 *  - an asterisk that is plainly an operator or the start of the next name closes nothing (`2*3`, `*.ts,*.js`, `(a+b)*c = d*e`);
 *  - a closing one may stand between punctuation and a letter (`**Note:**text`, usual in scripts written without spaces), which
 *    CommonMark leaves as typed: agents write it, and it has always been bold here.
 */

/** Letters of the scripts written without spaces between words: a neighbour of these is no sign of being inside a word. */
const spacelessScriptPattern = String.raw`\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}`;
/** One character of a word or a number. A variation selector (the tail of an emoji) is a mark by its class, but no part of a word. */
const wordCharacterPattern = String.raw`(?![${spacelessScriptPattern}\uFE00-\uFE0F])[\p{L}\p{Mn}\p{Mc}\p{Nd}²³¹⁰-₉]`;
/** Stands for a code span in the text given here (see `renderAgentHtml`): next to an asterisk it is an operand like a word. */
const codeSpanSentinel = String.raw`\x00`;

const wordCharacterRegex = new RegExp(`^${wordCharacterPattern}$`, 'u');
const operandEndRegex = new RegExp(String.raw`^(?:${wordCharacterPattern}|[)\]}%${codeSpanSentinel}])$`, 'u');
const operandStartRegex = new RegExp(String.raw`^(?:${wordCharacterPattern}|[(\[${codeSpanSentinel}])$`, 'u');
const spacelessLetterRegex = new RegExp(`^[${spacelessScriptPattern}]$`, 'u');
const digitRegex = /^\p{Nd}$/u;
const spaceRegex = /^\s?$/u;
/** `.ts`, `.{ts,js}`: a file extension right after an asterisk makes it a wildcard. */
const extensionStartRegex = /^\.[\p{L}{]/u;
/** After one of these an asterisk that a name, an extension or a path follows belongs to what follows. */
const nextNameLeadRegex = /^[\p{Ps},=|+/]$/u;
const quoteRegex = /^["']$/;

const asteriskRunRegex = /\*+/g;
/** The longest look past an asterisk: a dot and the first letter of an extension, which may take two code units. */
const lookaheadLength = 3;

/** The two marks: `**` is matched before `*`, so a pair of double asterisks is never read as two single ones. */
const markLengths = [2, 1] as const;

/** Asterisks standing together, with what their neighbours allow. `start`…`end` shrinks as marks are taken from its sides. */
interface AsteriskRun {
  start: number;
  end: number;
  line: number;
  canOpen: boolean;
  canClose: boolean;
  isAfterOperand: boolean;
  isBeforeOperand: boolean;
}

/** A tag that replaces the asterisks `start`…`end`. */
interface EmphasisMark {
  start: number;
  end: number;
  tag: string;
}

/** @description Whether an asterisk between `before` and `after` starts the next name (a wildcard, a pointer), so it closes nothing. */
function checkIsNextNameStart(before: string, after: string, textAfter: string): boolean {
  const isExtensionNext = extensionStartRegex.test(textAfter);
  if (quoteRegex.test(before)) return isExtensionNext;
  return nextNameLeadRegex.test(before) && (isExtensionNext || after === '/' || wordCharacterRegex.test(after));
}

function getAsteriskRuns(text: string): AsteriskRun[] {
  const runs: AsteriskRun[] = [];
  let line = 0;
  let previousEnd = 0;
  for (const match of text.matchAll(asteriskRunRegex)) {
    const start = match.index;
    const end = start + match[0].length;
    if (text.slice(previousEnd, start).includes('\n')) line += 1;
    previousEnd = end;

    const before = Array.from(text.slice(Math.max(start - 2, 0), start)).at(-1) ?? '';
    const textAfter = text.slice(end, end + lookaheadLength);
    const after = Array.from(textAfter)[0] ?? '';
    const isWordBefore = wordCharacterRegex.test(before);
    const isEscaped = before === '\\';
    // `2*3`, `f*(x)`: right after a word only a letter of a script without spaces starts emphasis.
    const isGluedToWord = isWordBefore && !spacelessLetterRegex.test(after);
    runs.push({
      start,
      end,
      line,
      canOpen: !isEscaped && !spaceRegex.test(after) && !isGluedToWord,
      canClose: !isEscaped && !spaceRegex.test(before) && !(isWordBefore && digitRegex.test(after)) && !checkIsNextNameStart(before, after, textAfter),
      isAfterOperand: operandEndRegex.test(before),
      isBeforeOperand: operandStartRegex.test(after),
    });
  }
  return runs;
}

/** @description Whether the run stands between two operands (`a*b`, `(a)*b`): an operator, unless nothing else can end an emphasis. */
function checkIsBetweenOperands(run: AsteriskRun): boolean {
  return run.isAfterOperand && run.isBeforeOperand;
}

/**
 * @description The runs between two operands with a clear end of an emphasis after them on their line, before anything opens:
 * `*area = a*b*` ends at its last asterisk, while `*token*s` has no other end. One pass from the end, so a text of many asterisks
 * costs no more than its length.
 */
function getOperatorsInsideEmphasis(runs: AsteriskRun[]): Set<AsteriskRun> {
  const operators = new Set<AsteriskRun>();
  let clearEndLine: number | null = null;
  for (const run of [...runs].reverse()) {
    if (checkIsBetweenOperands(run)) {
      if (run.line === clearEndLine) operators.add(run);
    } else if (run.canOpen) {
      clearEndLine = null;
    } else if (run.canClose) {
      clearEndLine = run.line;
    }
  }
  return operators;
}

/** @description Pair the marks of one length, taking their asterisks out of the runs. A pair never leaves its line. */
function takeEmphasisMarks(runs: AsteriskRun[], markLength: number): EmphasisMark[] {
  const marks: EmphasisMark[] = [];
  const operatorsInsideEmphasis = getOperatorsInsideEmphasis(runs);
  let openers: AsteriskRun[] = [];
  for (const run of runs) {
    if (openers.length > 0 && openers[0].line !== run.line) openers = [];
    if (openers.length > 0 && operatorsInsideEmphasis.has(run)) continue;
    while (run.canClose && openers.length > 0 && run.end - run.start >= markLength) {
      const opener = openers[openers.length - 1];
      // `(a+b)*c = d*e`: an operand on the outer side of both. They are two operators of one formula, not a pair.
      if (opener.isAfterOperand && run.isBeforeOperand) {
        openers.pop();
        break;
      }
      marks.push({ start: opener.end - markLength, end: opener.end, tag: '<b>' }, { start: run.start, end: run.start + markLength, tag: '</b>' });
      opener.end -= markLength;
      run.start += markLength;
      if (opener.end - opener.start < markLength) openers.pop();
    }
    if (run.canOpen && run.end - run.start >= markLength) openers.push(run);
  }
  return marks;
}

/** @description Whether what is left of a run can hold the mark. A `**` that found no pair stays whole: half of it is no emphasis. */
function checkIsRunOfMark(run: AsteriskRun, markLength: number): boolean {
  const length = run.end - run.start;
  return markLength === 1 ? length === 1 : length >= markLength;
}

/**
 * @description Turn the `*emphasis*` and `**strong emphasis**` of an HTML-escaped text into `<b>` (both are shown bold)
 * and leave every other asterisk as it is. A code span must already be out of the text, behind a `\x00` sentinel.
 */
export function renderAsteriskEmphasis(escapedText: string): string {
  const runs = getAsteriskRuns(escapedText);
  const marks = markLengths.flatMap((markLength) => takeEmphasisMarks(runs.filter((run) => checkIsRunOfMark(run, markLength)), markLength));
  marks.sort((left, right) => left.start - right.start);

  let html = '';
  let copiedTo = 0;
  for (const mark of marks) {
    html += escapedText.slice(copiedTo, mark.start) + mark.tag;
    copiedTo = mark.end;
  }
  return html + escapedText.slice(copiedTo);
}
