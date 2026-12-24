/**
 * @description Which asterisks of an agent's text are emphasis, and which are its own characters (`19*21`, `*.ts`, `char *p`).
 *
 * Taking any two asterisks of a line for a pair ate the operators of a formula: «19*21 = 399 … 17*23 = 391» reached the person as
 * «1921 = 399 … 1723 = 391». An asterisk still pairs with the nearest one before it on its line, unless its neighbours say what it is:
 *  - `**` is nearly always emphasis, so only a plain formula, wildcard or keyword argument is left alone;
 *  - a single `*` is as often an operator, a wildcard or a pointer: it opens nothing inside a word and closes nothing after a space.
 *
 * CommonMark (https://spec.commonmark.org/0.31.2/#emphasis-and-strong-emphasis) is no full answer: it reads `5*6*78` as emphasis (the
 * bug itself), and leaves `**Note:**text`, which agents write and which has always been bold here, as typed.
 */

/** Letters of the scripts written without spaces between words: a neighbour of these is no sign of being inside a word. */
const spacelessLetter = String.raw`[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}]`;
/** One character of a word or a number. A variation selector (the tail of an emoji) is a mark by its class, but no part of a word. */
const wordCharacter = String.raw`(?!${spacelessLetter}|[\uFE00-\uFE0F])[\p{L}\p{Mn}\p{Mc}\p{Nd}²³¹⁰-₉]`;
/** What an operand of a formula ends with, other than a word. `\x00` stands for a code span (see `renderAgentHtml`). */
const operandClose = String.raw`[)\]}>%\x00]`;
/** An operand of ONE letter or digit before an asterisk. In `*a*s` it is a word: an asterisk stands on its other side too. */
const shortOperand = String.raw`(?<!${wordCharacter}|[*_])${wordCharacter}`;
const shortOperandAhead = String.raw`${wordCharacter}(?!${wordCharacter}|_)`;
const operandStart = String.raw`(?:${wordCharacter}|[(\[\x00-])`;

/** All the asterisks standing together. */
const run = String.raw`\*+(?!\*)`;
/** How far one look into a line goes, so that a text of many asterisks costs no more than its length. */
const lookLimit = 200;
/** A `**` that can only end emphasis comes before another one opens: `**2**10 = 1024**`. */
const strongEndAhead = String.raw`(?=(?:(?!\s\*\*).){1,${lookLimit}}?(?<=[^\s*])\*\*(?!\*|${operandStart}))`;

function createRunRegex(...patterns: string[]): RegExp {
  return new RegExp(patterns.join('|'), 'muy');
}

const escapedRun = String.raw`(?<=\\)${run}`;
/** `2 * 3`, `COUNT(*)`, `src/*,`, `"src/*"`, the end of a comment: nothing it could open stands after it. `**,**` is emphasis. */
const runBeforeEnd = String.raw`${run}(?=["'\x60\p{Pf}/]?[.:!?]{0,3}(?:$|\s|[,;\p{Pe}](?!\*)))`;
/** `(a+b)*c = …`: a bracket before it, then a short operand and the next operator. */
const operatorRun = String.raw`(?<=${operandClose})${run}(?=${shortOperandAhead}\s?[-=+/<>])`;
// `src/**/a`, and `**/*.ts` where a path starts; `**yes**/**no**` is two emphases.
const pathStart = String.raw`(?<=(?:^|[\s/,:=\p{Ps}])["'\x60\p{Pi}!]?)`;
const runInPath = String.raw`(?<=/)${run}(?=/)|${pathStart}${run}(?=/\*)`;

const opensNothingRegexByLength = {
  1: createRunRegex(
    escapedRun,
    runBeforeEnd,
    // `COUNT(*)*2`
    String.raw`(?<=\()${run}(?=\))`,
    // `19*21`, `f*(x)`; after a word only a letter of a script without spaces starts emphasis.
    String.raw`(?<=${wordCharacter})${run}(?!${spacelessLetter})`,
    operatorRun,
  ),
  2: createRunRegex(runBeforeEnd, runInPath, String.raw`(?<=\p{Nd})${run}(?=\p{Nd})`),
};

const closesNothingRegexByLength = {
  1: createRunRegex(
    escapedRun,
    String.raw`(?<=\s|\p{Ps})${run}`,
    operatorRun,
    // `n*2`, `12*3`, `a*b`
    String.raw`(?<=${shortOperand}|\p{Nd})${run}(?=\p{Nd})`,
    String.raw`(?<=${shortOperand})${run}(?=${shortOperandAhead})`,
    // `*.ts,*.js`, `"*.js"`, `f(*a,*b)`, `*p&&*q`: it starts the next name.
    String.raw`(?<=["'\x60«“‘„,=|+/;:<&-])${run}(?=\.[a-z{])`,
    String.raw`(?<=[,|+;<&-])${run}(?=[A-Za-z_])`,
  ),
  2: createRunRegex(
    runInPath,
    // `f(**a, **b)`, `**/build, **/dist`
    String.raw`(?<=\p{Ps})${run}`,
    String.raw`(?<=\s)${run}(?=/)`,
    String.raw`(?<=\p{Nd})${run}(?=\p{Nd})${strongEndAhead}`,
  ),
};

type MarkLength = keyof typeof opensNothingRegexByLength;
/** `**` is matched before `*`, so a pair of double asterisks is never read as two single ones. */
const markLengths: MarkLength[] = [2, 1];

const wordCharacterRegex = new RegExp(`^${wordCharacter}$`, 'u');
const operandCloseRegex = new RegExp(`^${operandClose}$`, 'u');
const operandStartRegex = new RegExp(`^${operandStart}$`, 'u');
const formulaContentRegex = new RegExp(String.raw`^(?:\p{Nd}|\x00|${shortOperandAhead}.)|[=+*^<>]`, 'u');
/** A part of a word is emphasis (`re**log**in`); one letter or several words between two words are not (`a**b**c`, `x**n and y**n`). */
const noWordPartRegex = new RegExp(String.raw`^(?:${shortOperandAhead}|.*\s)`, 'u');
/** `**kwargs, **options`, not `**note: **text`. */
const keywordArgumentRegex = /^[a-z_]\w*(?:,|.*(?<![:.!?\s])\s)$/;
const nameStartRegex = /^[a-z_]$/;

/** Marks that stand for the tags until the text is escaped; `renderAgentHtml` strips control characters from an agent's text. */
const openMark = '\x01';
const closeMark = '\x02';

/** Asterisks standing together between the characters `before` and `after`. `start` moves on as marks are
 * taken from its left: in `***.ts**` the third asterisk is the wildcard's. */
interface AsteriskRun {
  position: number;
  start: number;
  end: number;
  before: string;
  after: string;
}

/** What replaces the `markLength` asterisks from `start` on. */
interface EmphasisMark {
  start: number;
  mark: string;
  markLength: MarkLength;
}

function getAsteriskRuns(text: string): AsteriskRun[] {
  return Array.from(text.matchAll(/\*+/g), (match) => {
    const start = match.index;
    const end = start + match[0].length;
    const before = Array.from(text.slice(Math.max(start - 2, 0), start)).at(-1) ?? '';
    return { position: start, start, end, before, after: Array.from(text.slice(end, end + 2))[0] ?? '' };
  });
}

function checkMatchesAt(regex: RegExp, text: string, position: number): boolean {
  regex.lastIndex = position;
  return regex.test(text);
}

/** @description Whether two asterisks that could pair are two signs of one formula, pattern, comment or list of arguments. */
function checkIsNoPair(opener: AsteriskRun, closer: AsteriskRun, content: string, markLength: MarkLength): boolean {
  if (markLength === 1 && (content === '.' || (opener.before === '/' && closer.after === '/'))) return true;
  if (opener.before === '.' && closer.before === '.' && !/\s/.test(content)) return true;
  if (nameStartRegex.test(closer.after) && keywordArgumentRegex.test(content)) return true;
  if (!operandStartRegex.test(closer.after)) return false;
  // An operand on the outer side of both: `x**2 + y**2`, `(a+b)*width = d*(e+f)`.
  if (wordCharacterRegex.test(opener.before)) return formulaContentRegex.test(content) || noWordPartRegex.test(content);
  return operandCloseRegex.test(opener.before) && formulaContentRegex.test(content);
}

/** @description Pair the marks of one length, taking their asterisks out of the runs. A pair never leaves its line. */
function takeEmphasisMarks(text: string, runs: AsteriskRun[], markLength: MarkLength): EmphasisMark[] {
  const marks: EmphasisMark[] = [];
  let openers: AsteriskRun[] = [];
  let previousEnd = 0;
  for (const current of runs) {
    if (text.slice(previousEnd, current.position).includes('\n')) openers = [];
    previousEnd = current.position;
    const canClose = openers.length > 0 && !checkMatchesAt(closesNothingRegexByLength[markLength], text, current.position);
    while (canClose && openers.length > 0 && current.end - current.start >= markLength) {
      const opener = openers[openers.length - 1];
      if (checkIsNoPair(opener, current, text.slice(opener.end, Math.min(current.start, opener.end + lookLimit)), markLength)) {
        openers.pop();
        break;
      }
      marks.push({ start: opener.start, mark: openMark, markLength }, { start: current.start, mark: closeMark, markLength });
      opener.start += markLength;
      current.start += markLength;
      if (opener.end - opener.start < markLength) openers.pop();
    }
    if (current.end - current.start >= markLength && !checkMatchesAt(opensNothingRegexByLength[markLength], text, current.position)) openers.push(current);
  }
  return marks;
}

/** @description Whether what is left of a run can hold the mark. A `**` that found no pair stays whole: half of it is no emphasis. */
function checkIsRunOfMark({ start, end }: AsteriskRun, markLength: MarkLength): boolean {
  return markLength === 1 ? end - start === 1 : end - start >= markLength;
}

/**
 * @description Render a text free of control characters but for the `\x00` around its stashed code spans: `escapeText` turns it into
 * HTML, `*emphasis*` and `**strong emphasis**` become `<b>` (both are shown bold), every other asterisk stays as it is. The
 * neighbours of an asterisk are read before the escaping, where `<` is still one character.
 */
export function renderAsteriskEmphasis(text: string, escapeText: (text: string) => string): string {
  const runs = getAsteriskRuns(text);
  const marks = markLengths.flatMap((markLength) => takeEmphasisMarks(text, runs.filter((candidate) => checkIsRunOfMark(candidate, markLength)), markLength));
  marks.sort((left, right) => left.start - right.start);

  let markedText = '';
  let copiedTo = 0;
  for (const { start, mark, markLength } of marks) {
    markedText += text.slice(copiedTo, start) + mark;
    copiedTo = start + markLength;
  }
  return escapeText(markedText + text.slice(copiedTo)).replaceAll(openMark, '<b>').replaceAll(closeMark, '</b>');
}
