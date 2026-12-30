/**
 * One entry of a CHANGELOG section: a top-level paragraph or a top-level list item.
 *
 * `subsection` is the `###` heading in force (`Upgrading`, `Added`, …), `null` before the first one.
 * `text` is the entry's lines joined by a space, list marker removed; `leadLine` is its first line as
 * written, for quoting it in a message, and `leadLineIndex` its 0-based position in the text it came from.
 */
export type ChangelogEntry = {
  subsection: string | null;
  text: string;
  leadLine: string;
  leadLineIndex: number;
};

const headingPattern = /^(#{1,6})\s+(.*)$/;
const subsectionHeadingLevel = 3;
export const listMarkerPattern = /^(?:[-*+]|\d+[.)])\s+/;
const fencePattern = /^(?:```|~~~)/;
const boldLeadPattern = /^\*\*(?=\S)[\s\S]*?\S\*\*/;

/** A heading outside a fenced block. */
export type MarkdownHeading = {
  lineIndex: number;
  level: number;
  title: string;
};

/** What one line is to the CHANGELOG's readers. A `fence` line opens or closes a block whose lines are `fenced`. */
type MarkdownLine =
  | { kind: 'fence' | 'fenced' | 'blank' | 'text' }
  | { kind: 'heading'; level: number; title: string };

/** Tells every line's kind, in order: the one place that knows where a fenced block begins and ends. */
function getMarkdownLines(lines: readonly string[]): MarkdownLine[] {
  let isInFence = false;
  return lines.map((line): MarkdownLine => {
    if (fencePattern.test(line)) {
      isInFence = !isInFence;
      return { kind: 'fence' };
    }
    if (isInFence) return { kind: 'fenced' };
    if (line.trim() === '') return { kind: 'blank' };
    const heading = headingPattern.exec(line);
    return heading ? { kind: 'heading', level: heading[1].length, title: heading[2].trim() } : { kind: 'text' };
  });
}

/** @description The headings of `lines`; a `#` line inside a fenced block is none. */
export function getHeadings(lines: readonly string[]): MarkdownHeading[] {
  return getMarkdownLines(lines).flatMap((line, lineIndex) => (line.kind === 'heading' ? [{ lineIndex, level: line.level, title: line.title }] : []));
}

/**
 * @description Splits the body of a CHANGELOG section into its entries.
 *
 * A top-level line (no indent) starts an entry when it opens a list item, or a paragraph after a blank
 * line / heading; an indented line and a wrapped paragraph line continue the entry above. A fenced block at
 * column 0 holds no entry. Shared by the release gate (bold-lead check) and the what's-new summary, so both
 * read the same text the same way.
 */
export function getChangelogEntries(sectionText: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  let subsection: string | null = null;
  let current: ChangelogEntry | null = null;
  const lines = sectionText.split('\n');
  const kinds = getMarkdownLines(lines);

  for (const [lineIndex, line] of lines.entries()) {
    const markdownLine = kinds[lineIndex];
    if (markdownLine.kind === 'fenced') continue;

    if (markdownLine.kind === 'fence' || markdownLine.kind === 'blank') {
      current = null;
      continue;
    }

    if (markdownLine.kind === 'heading') {
      // A `###` names the subsection; a `##` (the next version's section) ends it.
      subsection = markdownLine.level >= subsectionHeadingLevel ? markdownLine.title : null;
      current = null;
      continue;
    }

    if (/^\s/.test(line)) {
      if (current) current.text = `${current.text} ${line.trim()}`;
      continue;
    }

    const marker = listMarkerPattern.exec(line);
    if (marker) {
      current = { subsection, text: line.slice(marker[0].length).trim(), leadLine: line, leadLineIndex: lineIndex };
      entries.push(current);
      continue;
    }

    if (current) {
      current.text = `${current.text} ${line.trim()}`;
      continue;
    }
    current = { subsection, text: line.trim(), leadLine: line, leadLineIndex: lineIndex };
    entries.push(current);
  }
  return entries;
}

/** @description Whether an entry's text opens with a bold first sentence (`**…**`). */
export function checkHasBoldLead(entryText: string): boolean {
  return boldLeadPattern.test(entryText);
}
