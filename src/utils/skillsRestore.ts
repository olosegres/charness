/**
 * @description What the bot puts back into an agent's context after a compaction so that the skills it had loaded keep
 * applying — the owner's guarantee that a compaction never leaves an agent without the procedures it was following (plan
 * `2026-11-12-skills-reload-after-compaction`, S2). Pure: no file is read here; the Claude hook
 * (`hooks/claudeSkillsRestoreHook.ts`) reads the transcript and the skill files and hands them in, and the OpenCode plugin
 * (`openCodeCompactPlugin.ts`) embeds the self-contained renderers below.
 *
 *   skills   = what the records show was loaded (newest first) ∪ what the summary's block names (OpenCode)
 *   resolve  = each skill's CURRENT text, or "not available now", or "load it with the tool"
 *   payload  = {@link skillsRestoreHeader}, the list (every skill, with where its text is), then each restored skill whole
 *
 * Claude: the transcript records, read back to the previous compaction — a skill loaded with the Skill tool or a slash
 * command (its `Base directory for this skill: <dir>` message), Claude's own re-attach of the previous compaction
 * (`invoked_skills`, which carries older epochs) and the bot's previous restore (which carries what Claude's re-attach
 * dropped). A skill Claude Code puts back itself, unchanged, is only named; every other comes back whole
 * ({@link planClaudeSkillsRestore} says how that is decided, and what was measured).
 * OpenCode: a skill whose call is already after the summary is only named.
 */

import path from 'path';
import { checkIsRecord } from './checkIsRecord';
import { checkIsClaudeSkillsReattachCarried } from './claudeCodeVersion';

/**
 * What opens the context the bot's hook (Claude, `hooks/claudeSkillsRestoreHook.ts`) and plugin (OpenCode,
 * `openCodeCompactPlugin.ts`) add after a compaction. Agent-facing only: the summary the person may see never names it.
 */
export const skillsRestoreHeader = '[Charness: skills restored after compaction]';

/** Every way a skill comes back ({@link SkillsRestoreStatus}), so a restore's list can be read back. */
export const skillsRestoreStatuses = ['text', 'inContext', 'changedSinceLoad', 'unavailable', 'loadWithTool'] as const;

/**
 * How a skill comes back. `changedSinceLoad` is Claude's only: Claude Code put back its own copy, loaded before the skill's file
 * changed — the agent loads it again, so Claude Code carries the current text from then on.
 */
export type SkillsRestoreStatus = typeof skillsRestoreStatuses[number];

/** One skill of the restore: its name, where its text is, and that text when the restore carries it. */
export interface SkillsRestoreEntry {
  name: string;
  status: SkillsRestoreStatus;
  /** The folder of its `SKILL.md`, when known: relative paths in the skill resolve from it. */
  baseDir: string | null;
  /**
   * The full path of the `SKILL.md` its text is read from, when known (Claude: `<baseDir>/SKILL.md`; OpenCode: the location
   * the server reports) — the file an agent told to change the skill must edit.
   */
  skillFile: string | null;
  /** The skill's current text (frontmatter stripped), for {@link SkillsRestoreStatus} `text` only. */
  body: string | null;
}

/**
 * The agent-facing wording of the restore (English: an agent reads it, whatever the topic's language). One object, so the
 * OpenCode plugin can carry it as JSON into the self-contained renderers it embeds.
 */
export interface SkillsRestoreTexts {
  header: string;
  /** A part's place among the parts: `{i}` of `{n}`. */
  partLabel: string;
  intro: string;
  /** Added to the intro when the restore comes in more than one part. */
  multiPartNote: string;
  listHeading: string;
  listContinuedHeading: string;
  statuses: Record<SkillsRestoreStatus, string>;
  /** After a list line whose skill file is known. */
  skillFileSuffix: string;
  /** After a list line that knows only the folder (and in the restores written before the skill file was named). */
  baseDirSuffix: string;
  sectionHeading: string;
  sectionContinued: string;
  baseDirLine: string;
  skillFileLine: string;
}

/**
 * The words of the restore. `{tool}` is the backend's skill tool (`Skill` / `skill`), `{dir}` a base directory, `{file}` the
 * full path of a skill's `SKILL.md`, `{name}` a skill, `{i}` / `{n}` a part's number and the count, `{previous}` the part a
 * long skill continues from.
 */
export const skillsRestoreTexts: SkillsRestoreTexts = {
  header: skillsRestoreHeader,
  partLabel: '(part {i} of {n})',
  intro: 'These skills were loaded in this conversation before the compaction and stay in force: keep following them. Do not load them again with the {tool} tool, except where a line below says so.',
  multiPartNote: 'This restore comes in several parts, labelled with their numbers, which may appear in any order: a skill too long for one part goes on in the part with the next number.',
  listHeading: 'Skills loaded before the compaction (newest first):',
  listContinuedHeading: 'Skills loaded before the compaction (continued):',
  statuses: {
    text: 'its current full text is below',
    inContext: 'its full text is already in your context',
    changedSinceLoad: 'Claude Code put back the copy loaded earlier, but the skill has changed since: load it again with the {tool} tool before you go on',
    unavailable: 'was loaded before but is not available now',
    loadWithTool: 'not restored here: load it with the {tool} tool',
  },
  skillFileSuffix: ' (skill file: {file})',
  baseDirSuffix: ' (base directory: {dir})',
  sectionHeading: '## Skill: {name}',
  sectionContinued: '## Skill: {name} (continued from part {previous})',
  baseDirLine: 'Base directory for this skill: {dir}',
  skillFileLine: 'Skill file: {file}',
};

/** The file a Claude skill's text is in, inside its base directory. */
export const claudeSkillFileName = 'SKILL.md';

/** The name of the skill tool of each backend, as the restore tells the agent to use it. */
export const claudeSkillToolName = 'Skill';
export const openCodeSkillToolName = 'skill';

/**
 * @description The lines of the restore's list — the intro and every skill with where its text is — before any skill text.
 * A skill's line ends with its skill file when known (the file to edit), else with its folder. Self-contained (it reads
 * nothing outside its parameters): the OpenCode plugin embeds its source.
 */
export function renderSkillsRestoreList(entries: readonly SkillsRestoreEntry[], texts: SkillsRestoreTexts, toolName: string): string[] {
  const lines = [texts.intro.split('{tool}').join(toolName), '', texts.listHeading];
  for (const entry of entries) {
    const status = texts.statuses[entry.status].split('{tool}').join(toolName);
    let suffix = '';
    if (entry.skillFile !== null) suffix = texts.skillFileSuffix.split('{file}').join(entry.skillFile);
    else if (entry.baseDir !== null) suffix = texts.baseDirSuffix.split('{dir}').join(entry.baseDir);
    lines.push(`- ${entry.name}: ${status}${suffix}`);
  }
  return lines;
}

/**
 * @description The lines of one restored skill: its heading, its base directory (the line Claude's own skill message opens
 * with, so relative paths in the skill resolve as they did), right under it the full path of its skill file (so an agent told
 * to change the skill edits the right file), and its text. Self-contained, as {@link renderSkillsRestoreList}.
 */
export function renderSkillsRestoreSection(entry: SkillsRestoreEntry, texts: SkillsRestoreTexts): string[] {
  const lines = [texts.sectionHeading.split('{name}').join(entry.name)];
  if (entry.baseDir !== null) lines.push(texts.baseDirLine.split('{dir}').join(entry.baseDir));
  if (entry.skillFile !== null) lines.push(texts.skillFileLine.split('{file}').join(entry.skillFile));
  lines.push('');
  return lines.concat((entry.body ?? '').split('\n'));
}

/**
 * @description The whole restore as ONE text (OpenCode: no size limit, one part): the header, the list, then every skill
 * whose status is `text`, whole. `''` when there is no skill — nothing is added at all. Self-contained (it calls only the
 * two renderers above), as the plugin embeds it.
 */
export function buildSkillsRestoreText(entries: readonly SkillsRestoreEntry[], texts: SkillsRestoreTexts, toolName: string): string {
  if (entries.length === 0) return '';
  const blocks = [[texts.header].concat(renderSkillsRestoreList(entries, texts, toolName)).join('\n')];
  for (const entry of entries) {
    if (entry.status === 'text') blocks.push(renderSkillsRestoreSection(entry, texts).join('\n'));
  }
  return blocks.join('\n\n');
}

/**
 * How many `SessionStart` hook slots carry the Claude restore, and how long each part may be. Claude Code caps what ONE hook
 * adds at 10,000 characters (a longer one becomes a file and a 2,000-character preview); several hooks of one event each
 * get their own cap. Measured on Claude Code 2.1.322 (`-p`, stream-json, a manual `/compact`): 24 slots of 9,500 characters
 * each, all full, reached the next model request whole — 228,000 characters, no preview, no total cap (the parts arrive in
 * the order the hooks finished, not by slot number: hence the part labels). A slot with nothing to say prints nothing and
 * costs nothing.
 */
export const skillsRestoreSlotCount = 24;
export const skillsRestorePartMaxChars = 9_500;

/** A section of the Claude restore before it is cut into parts: the list, or one skill. */
interface RestoreSection {
  /** `null`: the list. */
  skillName: string | null;
  lines: string[];
}

/** Room a line takes in a part: its characters and its newline. */
function getLineCost(line: string): number {
  return line.length + 1;
}

/**
 * @description Cut `sections` into parts of at most `capacity` characters each (label not included): a section goes whole
 * into the current part when it fits, else whole into a new one; a section longer than a part goes on over several, cut only
 * at line ends — a line too long even for a part of its own is cut where the part ends — and every piece after the first
 * opens with a "continued from part N" heading, since the parts reach the agent in no fixed order. The parts' lines, in
 * order; their count may exceed any slot limit (the caller checks).
 */
function packRestoreSections(sections: readonly RestoreSection[], texts: SkillsRestoreTexts, capacity: number): string[][] {
  const parts: string[][] = [];
  let current: string[] = [];
  let used = 0;
  const push = (line: string): void => {
    current.push(line);
    used += getLineCost(line);
  };
  const flush = (): void => {
    if (current.length === 0) return;
    parts.push(current);
    current = [];
    used = 0;
  };
  for (const section of sections) {
    const separatorCost = current.length > 0 ? getLineCost('') : 0;
    const sectionCost = section.lines.reduce((sum, line) => sum + getLineCost(line), 0);
    if (used + separatorCost + sectionCost <= capacity) {
      if (separatorCost > 0) push('');
      for (const line of section.lines) push(line);
      continue;
    }
    flush();
    const continuedHeading = section.skillName === null ? texts.listContinuedHeading : texts.sectionContinued.split('{name}').join(section.skillName);
    for (const line of section.lines) {
      let rest = line;
      while (used + getLineCost(rest) > capacity) {
        const headingCost = getLineCost(continuedHeading.split('{previous}').join(String(parts.length + 1)));
        // Only a line that would not fit a new part either is cut; any other moves whole to the next part.
        if (getLineCost(rest) + headingCost > capacity) {
          const room = capacity - used - 1;
          if (room > 0) {
            push(rest.slice(0, room));
            rest = rest.slice(room);
          }
        }
        flush();
        push(continuedHeading.split('{previous}').join(String(parts.length)));
      }
      push(rest);
    }
  }
  flush();
  return parts;
}

/** @description The label line a part opens with: the header, and `(part i of n)` when the restore has more than one part. */
function renderRestorePartLabel(texts: SkillsRestoreTexts, partNumber: number, partCount: number): string {
  return partCount > 1 ? `${texts.header} ${texts.partLabel.split('{i}').join(String(partNumber)).split('{n}').join(String(partCount))}` : texts.header;
}

/**
 * @description The Claude restore as the parts its `SessionStart` hook slots print, each at most `partMaxChars` long, label
 * included. Every restored skill goes in WHOLE, newest first; one that would no longer fit into `slotCount` parts gets the
 * "load it with the tool" line instead (the newer skills are kept first). `[]` when there is no skill.
 */
export function buildClaudeSkillsRestoreParts(entries: readonly SkillsRestoreEntry[], texts: SkillsRestoreTexts, slotCount: number, partMaxChars: number): string[] {
  if (entries.length === 0) return [];
  // The label is counted at its longest (the slot count as the part count), then written exact.
  const capacity = partMaxChars - getLineCost(renderRestorePartLabel(texts, slotCount, slotCount));
  const pack = (decided: readonly SkillsRestoreEntry[], isWithMultiPartNote: boolean): string[][] => {
    const list = renderSkillsRestoreList(decided, texts, claudeSkillToolName);
    if (isWithMultiPartNote) list.splice(1, 0, texts.multiPartNote);
    const sections: RestoreSection[] = [{ skillName: null, lines: list }];
    for (const entry of decided) {
      if (entry.status === 'text') sections.push({ skillName: entry.name, lines: renderSkillsRestoreSection(entry, texts) });
    }
    return packRestoreSections(sections, texts, capacity);
  };
  const countParts = (decided: readonly SkillsRestoreEntry[]): number => pack(decided, true).length;
  const withoutText = (entry: SkillsRestoreEntry): SkillsRestoreEntry => ({ ...entry, status: 'loadWithTool', body: null });
  // Newest first: a skill keeps its text only while the restore with it (and the newer ones kept) still fits the slots.
  let decided = entries.map((entry) => ({ ...entry }));
  for (let index = 0; index < decided.length; index += 1) {
    if (decided[index].status !== 'text') continue;
    const tried = decided.map((entry, entryIndex) => (entryIndex > index && entry.status === 'text' ? withoutText(entry) : entry));
    if (countParts(tried) > slotCount) decided[index] = withoutText(decided[index]);
  }
  // The list lines changed with the statuses; should that tip the count over, the oldest restored skills go.
  while (countParts(decided) > slotCount) {
    const oldestTextIndex = decided.map((entry) => entry.status).lastIndexOf('text');
    if (oldestTextIndex < 0) break;
    decided = decided.map((entry, entryIndex) => (entryIndex === oldestTextIndex ? withoutText(entry) : entry));
  }
  // The note only matters with several parts; without it a restore that took several could fit one, and then needs none.
  const noted = pack(decided, true);
  const parts = noted.length > 1 ? noted : pack(decided, false);
  return parts.map((lines, index) => `${renderRestorePartLabel(texts, index + 1, parts.length)}\n${lines.join('\n')}`);
}

// ── Claude: what the transcript shows ──

/** The line Claude's own skill message opens with (and the content of its re-attach). */
export const claudeSkillBaseDirPrefix = 'Base directory for this skill: ';

/** One load of a skill the transcript shows: its name and its folder. */
export interface ClaudeSkillLoad {
  name: string;
  baseDir: string;
}

/** A skill Claude Code's own re-attach carries: its name, its folder, and the text it carries for it. */
export interface ClaudeReattachedSkill extends ClaudeSkillLoad {
  /** The skill's message after its `Base directory…` line: the text as it was LOADED (Claude Code keeps that copy). */
  carriedBody: string;
}

/** A skill the bot's previous restore named, and how that restore gave it back (`null`: a wording this code does not know). */
export interface RestoredSkillMention {
  name: string;
  baseDir: string | null;
  status: SkillsRestoreStatus | null;
}

/** What the records since the previous compaction show about the skills. */
export interface ClaudeEpochSkills {
  /** Loads since the previous compaction (Skill tool or slash command), newest first, one per skill. */
  loads: ClaudeSkillLoad[];
  /** Claude's own re-attach at the previous compaction (`invoked_skills`), in its order (newest first). */
  reattached: ClaudeReattachedSkill[];
  /** The bot's previous restore, in its order (read right after a compaction: the restore of THAT compaction). */
  previousRestore: RestoredSkillMention[];
  /** The skills whose text that restore really holds: a `## Skill: <name>` section in its parts (a part a slot never printed holds none). */
  restoredSectionNames: string[];
}

/**
 * The keys a transcript line must carry to matter to {@link collectClaudeEpochSkills} — checked on the raw line before
 * `JSON.parse`, as a transcript can be a hundred megabytes and almost none of it is about skills.
 */
export const claudeSkillRecordKeys: readonly string[] = ['"Skill"', claudeSkillBaseDirPrefix, '<command-name>', '"invoked_skills"', '"hook_additional_context"'];

/** @description Whether a raw transcript line can matter to {@link collectClaudeEpochSkills}. */
export function checkIsClaudeSkillRecordLine(line: string): boolean {
  return claudeSkillRecordKeys.some((key) => line.includes(key));
}

const commandNameRe = /<command-name>\/?([^<\s]+)<\/command-name>/;

/** The text of a message's content: a string, or its `text` blocks joined. */
function readMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (checkIsRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('');
}

/** @description The text of a skill message after its `Base directory…` line and the blank line under it. */
function readSkillMessageBody(text: string): string {
  const firstLineEnd = text.indexOf('\n');
  return firstLineEnd < 0 ? '' : text.slice(firstLineEnd + 1).replace(/^\n+/, '');
}

/** @description The folder a skill message names in its first line, or `null` when the text is no skill message. */
export function readSkillMessageBaseDir(text: string): string | null {
  if (!text.startsWith(claudeSkillBaseDirPrefix)) return null;
  const firstLine = text.slice(claudeSkillBaseDirPrefix.length).split('\n')[0].trim();
  return firstLine === '' ? null : firstLine;
}

/** A skill name as the CLI writes it in a slash command or the Skill tool's input: without the leading slash. */
function normalizeSkillName(name: string): string {
  return name.trim().replace(/^\//, '');
}

/**
 * @description The path a list line's suffix holds — `suffix` is the line's wording with `placeholder` where the path goes
 * — or `null` when the line ends otherwise.
 */
function readListLineSuffix(line: string, nameEnd: number, suffix: string, placeholder: string): string | null {
  const [before, after] = suffix.split(placeholder);
  const suffixAt = line.lastIndexOf(before);
  if (suffixAt <= nameEnd || !line.endsWith(after)) return null;
  const value = line.slice(suffixAt + before.length, line.length - after.length);
  return value === '' ? null : value;
}

/** @description The status a list line's wording after `<name>: ` says, `null` for a wording of none ({@link renderSkillsRestoreList}). */
function readListLineStatus(statusText: string, texts: SkillsRestoreTexts, toolName: string): SkillsRestoreStatus | null {
  return skillsRestoreStatuses.find((status) => statusText.startsWith(texts.statuses[status].split('{tool}').join(toolName))) ?? null;
}

/**
 * @description The skills named by the list of a restore the bot wrote earlier ({@link renderSkillsRestoreList}), from the
 * texts the hook gave (`hook_additional_context`): every `- <name>: …` line under the list's heading, with its base directory
 * when the line gives one — the folder of its skill file (the current wording), or the folder itself (the wording of the
 * restores written before the skill file was named) — and how the restore gave it back. Lines of a skill's text never count —
 * they come after the list. `[]` for texts that hold no restore of ours.
 */
export function parseSkillsRestoreList(contextTexts: readonly string[], texts: SkillsRestoreTexts = skillsRestoreTexts): RestoredSkillMention[] {
  const mentions: RestoredSkillMention[] = [];
  for (const contextText of contextTexts) {
    if (!contextText.startsWith(texts.header)) continue;
    const lines = contextText.split('\n');
    let isInList = false;
    for (const line of lines) {
      if (line === texts.listHeading || line === texts.listContinuedHeading) {
        isInList = true;
        continue;
      }
      if (!isInList) continue;
      if (!line.startsWith('- ')) {
        if (line.trim() === '') isInList = false;
        continue;
      }
      const nameEnd = line.indexOf(': ', 2);
      if (nameEnd < 0) continue;
      const name = line.slice(2, nameEnd);
      if (name === '' || /\s/.test(name) || mentions.some((mention) => mention.name === name)) continue;
      const skillFile = readListLineSuffix(line, nameEnd, texts.skillFileSuffix, '{file}');
      const baseDir = skillFile === null ? readListLineSuffix(line, nameEnd, texts.baseDirSuffix, '{dir}') : path.dirname(skillFile);
      mentions.push({ name, baseDir, status: readListLineStatus(line.slice(nameEnd + 2), texts, claudeSkillToolName) });
    }
  }
  return mentions;
}

/**
 * @description The skills whose own section (`## Skill: <name>`, its first piece — never a "continued" one) the texts of a restore the
 * bot wrote hold, in any part order. `[]` for texts that hold no restore of ours.
 */
export function collectSkillsRestoreSectionNames(contextTexts: readonly string[], texts: SkillsRestoreTexts = skillsRestoreTexts): string[] {
  const [headingStart, headingEnd] = texts.sectionHeading.split('{name}');
  const names: string[] = [];
  for (const contextText of contextTexts) {
    if (!contextText.startsWith(texts.header)) continue;
    for (const line of contextText.split('\n')) {
      if (!line.startsWith(headingStart) || !line.endsWith(headingEnd)) continue;
      const name = line.slice(headingStart.length, line.length - headingEnd.length);
      if (name !== '' && !/\s/.test(name) && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** @description Keep the LAST load of each name (the records come oldest first) and order them newest first. */
function getNewestFirstLoads<T extends ClaudeSkillLoad>(orderedLoads: readonly T[]): T[] {
  const seen = new Set<string>();
  const newestFirst: T[] = [];
  for (let index = orderedLoads.length - 1; index >= 0; index -= 1) {
    const load = orderedLoads[index];
    if (seen.has(load.name)) continue;
    seen.add(load.name);
    newestFirst.push(load);
  }
  return newestFirst;
}

/**
 * @description Read the skills out of the transcript lines since the previous compaction (oldest first, as in the file).
 * A load is the skill message the CLI writes after a SUCCESSFUL load — `isMeta`, opening `Base directory for this skill:
 * <dir>` — so a failed Skill call (no such message) counts for nothing. Its name: the Skill tool's `skill` input of the call
 * the message answers (`sourceToolUseID`), else the slash command the message follows (`<command-name>/name</command-name>`
 * in the record its `parentUuid` names — measured on Claude Code 2.1.322), else the folder's name. A sub-agent's records
 * (`isSidechain`) and lines that are no records are skipped.
 */
export function collectClaudeEpochSkills(epochLines: readonly string[]): ClaudeEpochSkills {
  const toolSkillNames = new Map<string, string>();
  const loads: ClaudeSkillLoad[] = [];
  let reattached: ClaudeReattachedSkill[] = [];
  let previousRestore: RestoredSkillMention[] = [];
  let restoredSectionNames: string[] = [];
  /** The slash command each user record holds, by the record's `uuid`: what a skill message's `parentUuid` points at. */
  const commandNamesByUuid = new Map<string, string>();
  for (const line of epochLines) {
    if (!checkIsClaudeSkillRecordLine(line)) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!checkIsRecord(record) || record.isSidechain === true) continue;
    const message = checkIsRecord(record.message) ? record.message : null;
    if (record.type === 'assistant' && message && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!checkIsRecord(block) || block.type !== 'tool_use' || block.name !== claudeSkillToolName || typeof block.id !== 'string') continue;
        const input = checkIsRecord(block.input) ? block.input : null;
        if (input && typeof input.skill === 'string') toolSkillNames.set(block.id, normalizeSkillName(input.skill));
      }
      continue;
    }
    if (record.type === 'user' && message) {
      const text = readMessageText(message.content);
      const baseDir = record.isMeta === true ? readSkillMessageBaseDir(text) : null;
      if (baseDir !== null) {
        const toolName = typeof record.sourceToolUseID === 'string' ? toolSkillNames.get(record.sourceToolUseID) : undefined;
        const commandName = typeof record.parentUuid === 'string' ? commandNamesByUuid.get(record.parentUuid) : undefined;
        loads.push({ name: toolName ?? commandName ?? path.basename(baseDir), baseDir });
        continue;
      }
      const commandName = record.isMeta === true ? undefined : commandNameRe.exec(text)?.[1];
      if (commandName !== undefined && typeof record.uuid === 'string') commandNamesByUuid.set(record.uuid, normalizeSkillName(commandName));
      continue;
    }
    if (record.type !== 'attachment' || !checkIsRecord(record.attachment)) continue;
    const attachment = record.attachment;
    if (attachment.type === 'invoked_skills' && Array.isArray(attachment.skills)) {
      reattached = getNewestFirstLoads(
        attachment.skills
          .flatMap((skill): ClaudeReattachedSkill[] => {
            if (!checkIsRecord(skill) || typeof skill.name !== 'string' || typeof skill.content !== 'string') return [];
            const skillBaseDir = readSkillMessageBaseDir(skill.content);
            return skillBaseDir === null ? [] : [{ name: normalizeSkillName(skill.name), baseDir: skillBaseDir, carriedBody: readSkillMessageBody(skill.content) }];
          })
          .reverse(),
      );
    }
    if (attachment.type === 'hook_additional_context' && Array.isArray(attachment.content)) {
      const contextTexts = attachment.content.filter((item): item is string => typeof item === 'string');
      const restored = parseSkillsRestoreList(contextTexts);
      if (restored.length > 0) {
        previousRestore = restored;
        restoredSectionNames = collectSkillsRestoreSectionNames(contextTexts);
      }
    }
  }
  return { loads: getNewestFirstLoads(loads), reattached, previousRestore, restoredSectionNames };
}

/** @description A `SKILL.md`'s body as the CLI loads it: the frontmatter (between the first two `---` lines) and the blank lines after it dropped. */
export function stripSkillFrontmatter(fileText: string): string {
  const text = fileText.replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) return text.replace(/^\n+/, '');
  const closingAt = text.indexOf('\n---', 3);
  if (closingAt < 0) return text;
  const afterClosing = text.indexOf('\n', closingAt + 4);
  return afterClosing < 0 ? '' : text.slice(afterClosing + 1).replace(/^\n+/, '');
}

/** How the hook reads a skill's file now. */
export interface SkillFolderReader {
  /** The text of the skill file at `skillFile` (a full path), or `null` when it is gone or unreadable. */
  readSkillFile(skillFile: string): string | null;
}

/**
 * What Claude Code fills in when it loads a skill (its skills documentation): the arguments (`$ARGUMENTS`, `$ARGUMENTS[N]`,
 * `$N`), the session and the skill's folder (`${CLAUDE_SESSION_ID}`, `${CLAUDE_SKILL_DIR}`), a command's output (`` !`cmd` ``).
 * Where the file holds one, the copy Claude Code carries may hold anything (measured: `$ARGUMENTS` with no arguments → empty).
 */
const claudeSkillFillInRe = /\$ARGUMENTS(?:\[\d+\])?|\$\d+|\$\{CLAUDE_[A-Z_]+\}|!`[^`\n]*`/;

/** What Claude Code appends to a loaded skill whose text names no `$ARGUMENTS`, when it was given some. */
const claudeSkillAppendedArgumentsPrefix = '\n\nARGUMENTS: ';

/** @description Whether `text` is `segments` joined with anything in each gap (a fill-in), first and last segment anchored. */
function checkMatchesWithFillIns(text: string, segments: readonly string[]): boolean {
  if (segments.length === 1) return text === segments[0];
  const first = segments[0];
  const last = segments[segments.length - 1];
  if (!text.startsWith(first)) return false;
  let cursor = first.length;
  for (const segment of segments.slice(1, -1)) {
    const at = text.indexOf(segment, cursor);
    if (at < 0) return false;
    cursor = at + segment.length;
  }
  return text.length - last.length >= cursor && text.endsWith(last);
}

/**
 * @description Whether the copy of a skill Claude Code carries (`carriedBody`, as it was loaded) is the skill's CURRENT text
 * (`currentBody`, the file's body now), what Claude Code fills in at a load aside ({@link claudeSkillFillInRe}, an appended
 * arguments line). Trailing blank space never counts.
 */
function checkIsCarriedSkillCurrent(carriedBody: string, currentBody: string): boolean {
  const segments = currentBody.trimEnd().split(claudeSkillFillInRe);
  const carried = carriedBody.trimEnd();
  if (checkMatchesWithFillIns(carried, segments)) return true;
  const appendedAt = carried.lastIndexOf(claudeSkillAppendedArgumentsPrefix);
  return appendedAt >= 0 && checkMatchesWithFillIns(carried.slice(0, appendedAt).trimEnd(), segments);
}

/**
 * A cut copy's closing notice: at most this long, and saying it was truncated. Claude Code 2.1.322 cut a skill past 20,000
 * characters and closed it with `\n\n[... skill content truncated for compaction; use Read on the skill path if you need the
 * full text]` (104 characters); 2.1.347 cuts nothing (measured up to 4 × 55,000 characters).
 */
const carriedCutNoticeMaxChars = 400;
const carriedCutNoticeRe = /truncat/i;

/**
 * @description Whether Claude Code's copy is the current text CUT short: shorter, the same as it up to a closing notice that
 * says so. Loading such a skill again would not help (Claude Code cuts it again), so the restore gives its text.
 */
export function checkIsCarriedSkillCut(carriedBody: string, currentBody: string): boolean {
  if (carriedBody.length >= currentBody.length) return false;
  let common = 0;
  while (common < carriedBody.length && carriedBody[common] === currentBody[common]) common += 1;
  const notice = carriedBody.slice(common);
  return notice.length <= carriedCutNoticeMaxChars && carriedCutNoticeRe.test(notice);
}

/**
 * @description The text Claude Code carries for a skill, its line endings made `\n`: line endings never count, and the file's body is
 * `\n` already ({@link stripSkillFrontmatter}).
 */
export function readCarriedSkillBody(carried: ClaudeReattachedSkill): string {
  return carried.carriedBody.replace(/\r\n/g, '\n');
}

/**
 * @description The Claude restore's entries, newest first: every skill this epoch loaded, Claude's previous re-attach carried
 * and the bot's previous restore named. A skill whose folder is inside `unavailableDir` (the bot's own skills, when this
 * process was started without them) or whose `SKILL.md` is gone is "not available now"; a name with no known folder gets the
 * "load it with the tool" line. Every other skill comes back with its CURRENT text — unless Claude Code puts it back itself:
 *
 *   carried, the copy is the current text            → `inContext`, a line only (no second copy)
 *   carried, the file changed since, not loaded again → `changedSinceLoad`: a line asking to load it again
 *   carried but cut (older CLIs), from another folder,
 *   or loaded again this epoch; not carried at all     → its current text
 *
 * "Carried" = in Claude Code's re-attach of the PREVIOUS compaction (`epoch.reattached`, at the start of the epoch the hook
 * reads) — believed only from a CLI measured to carry it (`cliVersion`, the version the transcript's newest record names, at
 * least `minSkillsReattachCarriedClaudeCodeVersion`): 2.1.322 re-attached newest first within ~100,000 characters and could drop
 * a skill of its previous re-attach, the versions between were never measured, and the record cannot show which a CLI does. An
 * older or unknown CLI gets every skill whole, as before. Measured on Claude Code 2.1.347 (2026-12-15, `-p` stream-json, scratch skills, then `/compact`): a compaction
 * re-attaches (`invoked_skills`) every skill of its previous re-attach — kept in memory, and read back from the transcript by a
 * `--resume`d process — plus the skills loaded by THIS process, each with the text it was LOADED with (a copy weeks old in a long
 * session) and whole (4 × 55,000 characters, no cut). Skills an EARLIER process loaded with no re-attach since are lost (loaded,
 * stopped, `--resume`, `/compact` → no `invoked_skills` at all — the 2.1.323 measurement of 2026-11-13 too, read then as "a
 * resumed process re-attaches nothing"). And THIS compaction's re-attach cannot be read here: the CLI writes it to the
 * transcript only after its `SessionStart` hooks ran (a hook that waited 12 s never saw it). So the epoch's loads are never
 * taken as carried — which process loaded them the transcript does not tell; such a skill comes back whole (once: the next
 * compaction finds it in the re-attach). A CLI that re-attaches nothing leaves no record: then every skill comes back whole, as
 * before.
 */
export function planClaudeSkillsRestore(
  epoch: ClaudeEpochSkills,
  folders: SkillFolderReader,
  options: { unavailableDir: string | null; cliVersion: string | null },
): SkillsRestoreEntry[] {
  const { unavailableDir } = options;
  const carriedSkills = checkIsClaudeSkillsReattachCarried(options.cliVersion) ? epoch.reattached : [];
  const candidates: LoadedSkillMention[] = [];
  for (const mention of [...epoch.loads, ...epoch.reattached, ...epoch.previousRestore]) {
    const known = candidates.find((candidate) => candidate.name === mention.name);
    if (known === undefined) candidates.push({ name: mention.name, baseDir: mention.baseDir });
    else if (known.baseDir === null) known.baseDir = mention.baseDir;
  }
  return candidates.map((candidate): SkillsRestoreEntry => {
    const { name, baseDir } = candidate;
    if (baseDir === null) return { name, status: 'loadWithTool', baseDir: null, skillFile: null, body: null };
    // The text below is read from exactly the file the restore names.
    const skillFile = path.join(baseDir, claudeSkillFileName);
    const isInUnavailableDir = unavailableDir !== null && (baseDir === unavailableDir || baseDir.startsWith(`${unavailableDir}${path.sep}`));
    const fileText = isInUnavailableDir ? null : folders.readSkillFile(skillFile);
    if (fileText === null) return { name, status: 'unavailable', baseDir, skillFile, body: null };
    const body = stripSkillFrontmatter(fileText);
    const textEntry: SkillsRestoreEntry = { name, status: 'text', baseDir, skillFile, body };
    const carried = carriedSkills.find((skill) => skill.name === name && skill.baseDir === baseDir);
    if (carried === undefined) return textEntry;
    const carriedBody = readCarriedSkillBody(carried);
    if (checkIsCarriedSkillCurrent(carriedBody, body)) return { ...textEntry, status: 'inContext', body: null };
    const isLoadedThisEpoch = epoch.loads.some((load) => load.name === name);
    if (isLoadedThisEpoch || checkIsCarriedSkillCut(carriedBody, body)) return textEntry;
    return { ...textEntry, status: 'changedSinceLoad', body: null };
  });
}

// ── OpenCode: what the session's history and the server show ──

/** One part of an OpenCode message, as far as the restore reads it: a `skill` tool call and how it ended. */
export interface OpenCodeRestorePart {
  id?: string;
  type?: string;
  /** A text part's text. */
  text?: string;
  tool?: string;
  state?: { status?: string; input?: { name?: string }; metadata?: { name?: string; dir?: string }; output?: string };
}

/** One message of an OpenCode session (the server's `{info, parts}`), as far as the restore reads it. */
export interface OpenCodeRestoreMessage {
  info?: { role?: string };
  parts?: OpenCodeRestorePart[];
}

/** A skill the OpenCode server offers now (`GET /skill`): its name, the full path of its `SKILL.md`, its body. */
export interface OpenCodeAvailableSkill {
  name: string;
  location: string;
  content: string;
}

/** A skill a session loaded: its name and folder (when the call recorded it). */
export interface LoadedSkillMention {
  name: string;
  baseDir: string | null;
}

/**
 * @description The skills an OpenCode session loaded, newest first, one per name: every COMPLETED `skill` tool call in
 * `messages` (a failed one loaded nothing), named by the call's own record (`metadata.name`, else its input) with the folder
 * it recorded. Self-contained (it reads nothing outside its parameters): the OpenCode plugin embeds its source.
 */
export function getOpenCodeLoadedSkills(messages: readonly OpenCodeRestoreMessage[]): LoadedSkillMention[] {
  const loaded: LoadedSkillMention[] = [];
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const parts = messages[messageIndex].parts ?? [];
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex];
      if (part.type !== 'tool' || part.tool !== 'skill' || part.state?.status !== 'completed') continue;
      const name = part.state.metadata?.name ?? part.state.input?.name;
      if (typeof name !== 'string' || name === '' || loaded.some((mention) => mention.name === name)) continue;
      const dir = part.state.metadata?.dir;
      loaded.push({ name, baseDir: typeof dir === 'string' && dir !== '' ? dir : null });
    }
  }
  return loaded;
}

/**
 * @description The OpenCode restore's entries: the skills the history shows loaded (newest first), then the ones only the
 * summary's block names. A skill whose call is already in what the model sees after the summary (the compaction's retained
 * tail, or loaded again since) is only named; one the server offers now comes back with its CURRENT text; one it does not
 * offer is "not available now"; with no answer from the server (`available` `null`) every other skill gets the "load it with
 * the tool" line.
 *
 * A name ONLY the block holds gets its text only while the history is unknown (`isHistoryKnown` false: the block is then the
 * best record there is); with the history known it gets the "load it with the tool" line — the history shows every completed
 * skill call, so a block-only name is most likely the model listing the skills it COULD load, and each would put 10–25 KB into
 * every request of the epoch. Self-contained, as {@link getOpenCodeLoadedSkills}.
 */
export function planOpenCodeSkillsRestore(input: {
  loaded: readonly LoadedSkillMention[];
  blockNames: readonly string[];
  inContextNames: readonly string[];
  available: readonly OpenCodeAvailableSkill[] | null;
  isHistoryKnown: boolean;
}): SkillsRestoreEntry[] {
  const mentions: LoadedSkillMention[] = input.loaded.slice();
  const blockOnlyNames: string[] = [];
  for (const name of input.blockNames) {
    if (mentions.some((mention) => mention.name === name)) continue;
    mentions.push({ name, baseDir: null });
    blockOnlyNames.push(name);
  }
  return mentions.map((mention): SkillsRestoreEntry => {
    const offered = input.available === null ? undefined : input.available.find((skill) => skill.name === mention.name);
    // The skill file is the one the server reads the skill from: only a skill it offers now has one.
    const skillFile = offered === undefined || offered.location === '' ? null : offered.location;
    const offeredDir = skillFile === null ? null : skillFile.slice(0, Math.max(skillFile.lastIndexOf('/'), 0)) || null;
    const baseDir = offeredDir ?? mention.baseDir;
    const located = { name: mention.name, baseDir, skillFile };
    if (input.inContextNames.includes(mention.name)) return { ...located, status: 'inContext', body: null };
    if (input.available === null) return { ...located, status: 'loadWithTool', body: null };
    if (offered === undefined) return { ...located, status: 'unavailable', body: null };
    if (input.isHistoryKnown && blockOnlyNames.includes(mention.name)) return { ...located, status: 'loadWithTool', body: null };
    return { ...located, status: 'text', body: offered.content };
  });
}
