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
 * dropped). A skill Claude Code puts back itself is only named — changed since: only its changes, deleted since: a line not to
 * follow it; every other comes back whole ({@link planClaudeSkillsRestore} says how that is decided, and what was measured).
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
export const skillsRestoreStatuses = ['text', 'inContext', 'changedSinceLoad', 'deletedSinceLoad', 'unavailable', 'loadWithTool'] as const;

/**
 * How a skill comes back. `changedSinceLoad` and `deletedSinceLoad` are Claude's only: Claude Code put back its own copy, loaded
 * before the skill's file changed — the restore gives only what changed since (`body` holds those changes) — or was deleted — the
 * agent is told not to follow it. Claude Code puts its copy back whatever the file says, and nothing but a `/clear` empties its
 * list, so a deleted skill's copy cannot be kept out; the line keeps the agent from following it.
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
  /**
   * The skill's current text (frontmatter stripped) for {@link SkillsRestoreStatus} `text`; what changed since Claude Code's copy
   * ({@link buildSkillChanges}) for `changedSinceLoad`; `null` for the others.
   */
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
  /** The heading of a `changedSinceLoad` skill's section: its changes, not its text. */
  changesSectionHeading: string;
  sectionContinued: string;
  /** A `changedSinceLoad` skill's changes going on in a later part: never read as the skill's own text. */
  changesSectionContinued: string;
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
    changedSinceLoad: 'Claude Code put back the copy loaded earlier, and the skill has changed since: only what changed is below — follow the skill with those changes, and do not load it again',
    deletedSinceLoad: 'Claude Code put back the copy loaded earlier, but the skill has been deleted since: do not follow it any more',
    unavailable: 'was loaded before but is not available now',
    loadWithTool: 'not restored here: load it with the {tool} tool',
  },
  skillFileSuffix: ' (skill file: {file})',
  baseDirSuffix: ' (base directory: {dir})',
  sectionHeading: '## Skill: {name}',
  changesSectionHeading: '## Changes to skill {name} since the copy Claude Code put back (lines with "-" are gone, lines with "+" are new)',
  sectionContinued: '## Skill: {name} (continued from part {previous})',
  changesSectionContinued: '## Changes to skill {name} (continued from part {previous})',
  baseDirLine: 'Base directory for this skill: {dir}',
  skillFileLine: 'Skill file: {file}',
};

/**
 * The variable the bot launches a Claude process with (`jsonStreamHost.ts` `buildWrapperScript`): the time of the launch, in ms since
 * the epoch. The restore's hook inherits the CLI's environment (measured on 2.1.347) and reads it to tell which skill loads THIS
 * process made — the ones Claude Code re-attaches by itself. Bot-to-hook plumbing, never a setting: nobody sets it by hand.
 */
export const agentLaunchedAtVariableName = 'CHARNESS_AGENT_LAUNCHED_AT_MS';

/** @description The launch time {@link agentLaunchedAtVariableName} holds, `null` when it is unset or no time. */
export function readAgentLaunchedAtMs(environment: Readonly<Record<string, string | undefined>>): number | null {
  const value = environment[agentLaunchedAtVariableName];
  if (value === undefined || !/^\d+$/.test(value)) return null;
  return Number(value);
}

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
  const heading = entry.status === 'changedSinceLoad' ? texts.changesSectionHeading : texts.sectionHeading;
  const lines = [heading.split('{name}').join(entry.name)];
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
    if (entry.body !== null) blocks.push(renderSkillsRestoreSection(entry, texts).join('\n'));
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
  /** The heading a piece of it opens with in a later part, `{previous}` where that part's predecessor goes. */
  continuedHeading: string;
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
function packRestoreSections(sections: readonly RestoreSection[], capacity: number): string[][] {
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
    const { continuedHeading } = section;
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
    const sections: RestoreSection[] = [{ continuedHeading: texts.listContinuedHeading, lines: list }];
    for (const entry of decided) {
      if (entry.body === null) continue;
      const continuedHeading = entry.status === 'changedSinceLoad' ? texts.changesSectionContinued : texts.sectionContinued;
      sections.push({ continuedHeading: continuedHeading.split('{name}').join(entry.name), lines: renderSkillsRestoreSection(entry, texts) });
    }
    return packRestoreSections(sections, capacity);
  };
  const countParts = (decided: readonly SkillsRestoreEntry[]): number => pack(decided, true).length;
  const withoutText = (entry: SkillsRestoreEntry): SkillsRestoreEntry => ({ ...entry, status: 'loadWithTool', body: null });
  // Newest first: a skill keeps its text (or its changes) only while the restore with it (and the newer ones kept) still fits the slots.
  let decided = entries.map((entry) => ({ ...entry }));
  for (let index = 0; index < decided.length; index += 1) {
    if (decided[index].body === null) continue;
    const tried = decided.map((entry, entryIndex) => (entryIndex > index && entry.body !== null ? withoutText(entry) : entry));
    if (countParts(tried) > slotCount) decided[index] = withoutText(decided[index]);
  }
  // The list lines changed with the statuses; should that tip the count over, the oldest restored skills go.
  while (countParts(decided) > slotCount) {
    const oldestTextIndex = decided.map((entry) => entry.body !== null).lastIndexOf(true);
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

/** A load the epoch shows: when it happened and the text it loaded. */
export interface ClaudeEpochSkillLoad extends ClaudeSkillLoad {
  /** The record's `timestamp` in ms (the CLI writes one on every record), `null` when it has none. */
  loadedAtMs: number | null;
  /** The skill's message after its `Base directory…` line: the text the load put in the context. */
  loadedBody: string;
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
  loads: ClaudeEpochSkillLoad[];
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
  const loads: ClaudeEpochSkillLoad[] = [];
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
        const loadedAtMs = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
        loads.push({ name: toolName ?? commandName ?? path.basename(baseDir), baseDir, loadedAtMs: Number.isNaN(loadedAtMs) ? null : loadedAtMs, loadedBody: readSkillMessageBody(text) });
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

/** How a skill changed since the copy Claude Code carries: not at all (blank space aside), these changes, or too much to compare. */
export type SkillChanges = { kind: 'unchanged' } | { kind: 'changed'; text: string } | { kind: 'notComparable' };

/** Lines of unchanged text kept around each change, so the agent finds where it goes. */
const skillChangesContextLines = 2;
/** The most line pairs the comparison looks at once the common start and end are set aside (a 1,000 × 1,000 line rewrite). */
const skillChangesMaxComparedPairs = 1_000_000;

/** @description The lines a skill's text compares by: trailing blank space never counts. */
function getComparedLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').trimEnd().split('\n').map((line) => line.trimEnd());
}

/**
 * @description What changed from `carriedBody` (Claude Code's copy, as loaded) to `currentBody` (the skill's file now), as hunks of a
 * line diff the agent can read: `@@ line <n> @@` (the line of the current text the hunk starts at), then each line with ` ` (kept),
 * `-` (gone) or `+` (new), {@link skillChangesContextLines} kept lines around each change. Blank lines and trailing blank space
 * never count: a change of nothing else is `unchanged`. A rewrite too large to compare is `notComparable`.
 */
export function buildSkillChanges(carriedBody: string, currentBody: string): SkillChanges {
  const before = getComparedLines(carriedBody);
  const after = getComparedLines(currentBody);
  const dropBlank = (lines: readonly string[]): string => lines.filter((line) => line.trim() !== '').join('\n');
  if (dropBlank(before) === dropBlank(after)) return { kind: 'unchanged' };
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  const oldMiddle = before.slice(prefix, before.length - suffix);
  const newMiddle = after.slice(prefix, after.length - suffix);
  if ((oldMiddle.length + 1) * (newMiddle.length + 1) > skillChangesMaxComparedPairs) return { kind: 'notComparable' };
  // The longest common subsequence of the middles, filled from their ends, so the walk below reads it from the start.
  const width = newMiddle.length + 1;
  const common = new Uint32Array((oldMiddle.length + 1) * width);
  for (let oldIndex = oldMiddle.length - 1; oldIndex >= 0; oldIndex -= 1) {
    for (let newIndex = newMiddle.length - 1; newIndex >= 0; newIndex -= 1) {
      common[oldIndex * width + newIndex] = oldMiddle[oldIndex] === newMiddle[newIndex]
        ? common[(oldIndex + 1) * width + newIndex + 1] + 1
        : Math.max(common[(oldIndex + 1) * width + newIndex], common[oldIndex * width + newIndex + 1]);
    }
  }
  /** Every line of the current text and every gone one, in order: its mark and, for a line of the current text, its number. */
  const marked: Array<{ mark: ' ' | '-' | '+'; line: string; newLineNumber: number | null }> = before.slice(0, prefix).map((line, index) => ({ mark: ' ', line, newLineNumber: index + 1 }));
  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldMiddle.length || newIndex < newMiddle.length) {
    if (oldIndex < oldMiddle.length && newIndex < newMiddle.length && oldMiddle[oldIndex] === newMiddle[newIndex]) {
      marked.push({ mark: ' ', line: newMiddle[newIndex], newLineNumber: prefix + newIndex + 1 });
      oldIndex += 1;
      newIndex += 1;
    } else if (oldIndex < oldMiddle.length && (newIndex === newMiddle.length || common[(oldIndex + 1) * width + newIndex] >= common[oldIndex * width + newIndex + 1])) {
      // A replaced line reads as it is gone, then what is new.
      marked.push({ mark: '-', line: oldMiddle[oldIndex], newLineNumber: null });
      oldIndex += 1;
    } else {
      marked.push({ mark: '+', line: newMiddle[newIndex], newLineNumber: prefix + newIndex + 1 });
      newIndex += 1;
    }
  }
  after.slice(after.length - suffix).forEach((line, index) => marked.push({ mark: ' ', line, newLineNumber: after.length - suffix + index + 1 }));
  const isShown = marked.map((_entry, index) => marked.slice(Math.max(0, index - skillChangesContextLines), index + skillChangesContextLines + 1).some((near) => near.mark !== ' '));
  const lines: string[] = [];
  for (let index = 0; index < marked.length; index += 1) {
    if (!isShown[index]) continue;
    if (index === 0 || !isShown[index - 1]) {
      const firstNumbered = marked.slice(index).find((entry) => entry.newLineNumber !== null);
      lines.push(`@@ line ${firstNumbered?.newLineNumber ?? after.length + 1} @@`);
    }
    lines.push(`${marked[index].mark}${marked[index].line}`);
  }
  return { kind: 'changed', text: lines.join('\n') };
}

/**
 * @description The copy of a skill Claude Code puts back at THIS compaction, `null` when it puts back none (or which one cannot be
 * told). Measured on Claude Code 2.1.347 (2026-12-15, `-p` stream-json, scratch skills, `/compact`; the live probe pins it): a
 * compaction re-attaches (`invoked_skills`) every skill of its previous re-attach — kept in memory, read back from the transcript by
 * a `--resume`d process — plus every skill THIS process loaded, each with the text it was LOADED with, whole, whether the file
 * changed or was deleted since (a skill loaded again replaces its copy). Skills an EARLIER process loaded with no re-attach since are
 * lost. THIS compaction's re-attach reaches the transcript only after the hooks ran, so it is worked out here:
 *
 *   a load of this epoch made by THIS process (`loadedAtMs` at or after `processLaunchedAtMs`) → that load's text
 *   else the previous re-attach's copy → its text (a load by an earlier process does not replace it: that process is gone)
 *
 * With no launch time (a process the bot started before it handed one over) a load of this epoch tells nothing, so a skill loaded
 * again this epoch gets `null` (its text comes back whole, as before).
 */
function getClaudeCarriedSkillBody(epoch: ClaudeEpochSkills, name: string, baseDir: string, processLaunchedAtMs: number | null): string | null {
  const load = epoch.loads.find((candidate) => candidate.name === name);
  if (load !== undefined && processLaunchedAtMs === null) return null;
  if (load !== undefined && load.baseDir === baseDir && load.loadedAtMs !== null && processLaunchedAtMs !== null && load.loadedAtMs >= processLaunchedAtMs) return load.loadedBody.replace(/\r\n/g, '\n');
  const reattached = epoch.reattached.find((skill) => skill.name === name && skill.baseDir === baseDir);
  return reattached === undefined ? null : readCarriedSkillBody(reattached);
}

/**
 * @description The Claude restore's entries, newest first: every skill this epoch loaded, Claude's previous re-attach carried
 * and the bot's previous restore named. A skill whose folder is inside `unavailableDir` (the bot's own skills, when this
 * process was started without them) is "not available now"; a name with no known folder gets the "load it with the tool" line.
 * Every other skill comes back with its CURRENT text — unless Claude Code puts its own copy back ({@link getClaudeCarriedSkillBody}):
 *
 *   the copy is the current text (Claude Code's fill-ins aside)   → `inContext`, a line only (no second copy)
 *   the file changed since (more than blank space)                 → `changedSinceLoad`: only the changes ({@link buildSkillChanges})
 *   the file was deleted since                                     → `deletedSinceLoad`: a line not to follow it
 *   the copy is cut (older CLIs), the changes are no shorter than
 *   the text, or too large to compare; no copy put back             → its current text (a skill gone with no copy: not available)
 *
 * The copy is believed only from a CLI measured to carry it (`cliVersion`, the version the transcript's newest record names, at
 * least `minSkillsReattachCarriedClaudeCodeVersion`): 2.1.322 re-attached newest first within ~100,000 characters and could drop a
 * skill, and the versions between were never measured. An older or unknown CLI gets every skill whole, as before.
 * `processLaunchedAtMs` is when the bot launched the process compacting now (`agentLaunchedAtVariableName`), `null` when unknown.
 */
export function planClaudeSkillsRestore(
  epoch: ClaudeEpochSkills,
  folders: SkillFolderReader,
  options: { unavailableDir: string | null; cliVersion: string | null; processLaunchedAtMs: number | null },
): SkillsRestoreEntry[] {
  const { unavailableDir } = options;
  const isCopyBelieved = checkIsClaudeSkillsReattachCarried(options.cliVersion);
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
    const located = { name, baseDir, skillFile };
    const isInUnavailableDir = unavailableDir !== null && (baseDir === unavailableDir || baseDir.startsWith(`${unavailableDir}${path.sep}`));
    if (isInUnavailableDir) return { ...located, status: 'unavailable', body: null };
    const carriedBody = isCopyBelieved ? getClaudeCarriedSkillBody(epoch, name, baseDir, options.processLaunchedAtMs) : null;
    const fileText = folders.readSkillFile(skillFile);
    if (fileText === null) return { ...located, status: carriedBody === null ? 'unavailable' : 'deletedSinceLoad', body: null };
    const body = stripSkillFrontmatter(fileText);
    const textEntry: SkillsRestoreEntry = { ...located, status: 'text', body };
    if (carriedBody === null) return textEntry;
    if (checkIsCarriedSkillCurrent(carriedBody, body)) return { ...located, status: 'inContext', body: null };
    if (checkIsCarriedSkillCut(carriedBody, body)) return textEntry;
    const changes = buildSkillChanges(carriedBody, body);
    if (changes.kind === 'unchanged') return { ...located, status: 'inContext', body: null };
    if (changes.kind === 'notComparable' || changes.text.length >= body.length) return textEntry;
    return { ...located, status: 'changedSinceLoad', body: changes.text };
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
