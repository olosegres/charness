/**
 * @description Reading the loaded-skills block of a compaction summary: the one place a summary names its skills for a
 * machine, so that they can be restored after the compaction.
 */

import { compactionSkillsBlockEndMarker, compactionSkillsBlockMaxNameLength, compactionSkillsBlockStartMarker } from './compactionGuidance';

/**
 * @description The skill name a line of the loaded-skills block holds: the line trimmed, with one leading list bullet
 * (`- `, `* `) and surrounding backticks dropped (models add them despite the guidance); `''` for a blank line; `null` for
 * a line that is no name — one with blanks inside, one over `maxNameLength`, or one of the block's own markers.
 * Self-contained (it reads nothing outside its parameters) because the OpenCode plugin embeds its source.
 */
export function readSkillsBlockLineName(line: string, startMarker: string, endMarker: string, maxNameLength: number): string | null {
  const trimmed = line.trim();
  if (trimmed === '') return '';
  const unbulleted = trimmed.startsWith('- ') || trimmed.startsWith('* ') ? trimmed.slice(2).trim() : trimmed;
  const name = unbulleted.length > 2 && unbulleted.startsWith('`') && unbulleted.endsWith('`') ? unbulleted.slice(1, -1) : unbulleted;
  if (name === '' || name === startMarker || name === endMarker || name.length > maxNameLength || /\s/.test(name)) return null;
  return name;
}

/**
 * @description The skill names of a summary's loaded-skills block — the LAST complete pair of `startMarker` / `endMarker`
 * lines — in the order written, de-duplicated; `null` when the summary has no complete block. A marker counts only ALONE on
 * its line, as the guidance asks: a summary that quotes the instruction in prose holds no block. A line that is no name
 * ({@link readSkillsBlockLineName}) is skipped. Self-contained (it calls only {@link readSkillsBlockLineName}) because the
 * OpenCode plugin embeds the source of both; {@link parseCompactionLoadedSkills} is the bot's own entry.
 */
export function parseSkillsBlock(summaryText: string, startMarker: string, endMarker: string, maxNameLength: number): string[] | null {
  const lines = summaryText.split(/\r?\n/);
  let endIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim() === endMarker) {
      endIndex = index;
      break;
    }
  }
  if (endIndex < 0) return null;
  let startIndex = -1;
  for (let index = endIndex - 1; index >= 0; index -= 1) {
    if (lines[index].trim() === startMarker) {
      startIndex = index;
      break;
    }
  }
  if (startIndex < 0) return null;
  const names: string[] = [];
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    const name = readSkillsBlockLineName(lines[index], startMarker, endMarker, maxNameLength);
    if (name !== null && name !== '' && !names.includes(name)) names.push(name);
  }
  return names;
}

/** @description The skills a compaction summary's block names ({@link parseSkillsBlock} with the summary's own markers). */
export function parseCompactionLoadedSkills(summaryText: string): string[] | null {
  return parseSkillsBlock(summaryText, compactionSkillsBlockStartMarker, compactionSkillsBlockEndMarker, compactionSkillsBlockMaxNameLength);
}
