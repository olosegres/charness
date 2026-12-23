/**
 * @description What the restore of loaded skills after a compaction says and how it is written out — the part Claude's
 * hook and both OpenCode plugins share. It lives in the plugin's folder because the OpenCode 2 plugin imports nothing
 * from outside it. The renderers stay self-contained: the OpenCode 1 plugin embeds their source.
 */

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
   * (`buildSkillChanges` of `utils/skillsRestore.ts`) for `changedSinceLoad`; `null` for the others.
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

/** The name of OpenCode's skill tool, as the restore tells the agent to use it. */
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
