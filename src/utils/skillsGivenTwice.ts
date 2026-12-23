/**
 * @description Did a compaction give the agent the same skill's FULL text twice? The bot's skills restore (`skillsRestore.ts`) only
 * names a skill the backend puts back by itself — but it decides from the PREVIOUS compaction's records and, on Claude, from a CLI
 * version it measured; a later CLI, or OpenCode starting a restore of its own beside the bot's plugin, could bring the double copy
 * back (~28k tokens per compaction) with nobody noticing. These pure checks read what actually reached the context after a
 * compaction and name every skill whose whole text is there twice; the bot logs it and, when the operator asked for it
 * (`settings.json` `compaction.skillsGivenTwiceAlert`), posts one silent line in the topic.
 *
 *   Claude   — the transcript after the compaction's boundary: the bot's restore (its list says which skills it gave whole) and
 *              Claude Code's own re-attach (`invoked_skills`, a copy per skill). A skill in both, from the same folder, whose
 *              re-attached copy is not CUT short ({@link checkIsCarriedSkillCut}: older CLIs cut a long skill, and the bot then
 *              gives it whole on purpose) arrived twice — an outdated copy counts too: it is a second full text all the same.
 *   OpenCode — what the provider is sent after the summary, seen by the bot's plugin as it adds its restore: a skill it gives whole
 *              whose text another part already holds ({@link findOpenCodeSkillsGivenTwice}, embedded in the plugin).
 */

import path from 'path';
import {
  checkIsCarriedSkillCut,
  claudeSkillFileName,
  readCarriedSkillBody,
  stripSkillFrontmatter,
  type ClaudeEpochSkills,
  type OpenCodeRestorePart,
  type SkillFolderReader,
} from './skillsRestore';
import { type SkillsRestoreEntry } from '../opencodePlugin/skillsRestoreText';

/** A skill whose full text reached the agent twice after one compaction, and how long the second copy is. */
export interface SkillGivenTwice {
  name: string;
  /** Characters of the extra copy. */
  chars: number;
}

/**
 * @description The skills the epoch right after a Claude compaction (`collectClaudeEpochSkills` over the lines after its boundary:
 * `previousRestore` is then THIS compaction's restore, `reattached` its re-attach) holds twice: given whole by the bot's restore AND
 * carried whole by Claude Code's re-attach, from the same folder. A skill whose file can no longer be read is passed over: whether
 * the CLI's copy was cut cannot be told, and the signal must never be a false alarm.
 */
export function findClaudeSkillsGivenTwice(epoch: ClaudeEpochSkills, folders: SkillFolderReader): SkillGivenTwice[] {
  return epoch.previousRestore.flatMap((restored): SkillGivenTwice[] => {
    // Given whole = listed so AND its section is there: a part a slot never printed holds no text, and the alert must never be false.
    if (restored.status !== 'text' || restored.baseDir === null || !epoch.restoredSectionNames.includes(restored.name)) return [];
    const carried = epoch.reattached.find((skill) => skill.name === restored.name && skill.baseDir === restored.baseDir);
    if (carried === undefined) return [];
    const fileText = folders.readSkillFile(path.join(restored.baseDir, claudeSkillFileName));
    if (fileText === null) return [];
    const carriedBody = readCarriedSkillBody(carried);
    if (checkIsCarriedSkillCut(carriedBody, stripSkillFrontmatter(fileText))) return [];
    return [{ name: restored.name, chars: carriedBody.length }];
  });
}

/**
 * A message as the OpenCode check reads it: what the server hands the plugin is not checked by anyone, so a message, its part
 * list and a part may each be missing.
 */
export interface OpenCodeCheckedMessage {
  parts?: ReadonlyArray<OpenCodeRestorePart | null> | null;
}

/**
 * @description The skills the OpenCode restore gives whole (`entries` with status `text`) whose text some other part of `messages`
 * already holds — `messages` being what the provider is sent from the compaction's own message on, before the plugin adds its
 * restore: a text part (a restore OpenCode adds itself), a tool's output. Line endings and surrounding blank space never count; an
 * empty skill is passed over; a message or part of an unexpected shape (none, no part list) holds nothing — it never throws, as the
 * plugin's restore runs beside it. Self-contained (it reads nothing outside its parameters): the OpenCode plugin embeds its source.
 */
export function findOpenCodeSkillsGivenTwice(messages: ReadonlyArray<OpenCodeCheckedMessage | null>, entries: readonly SkillsRestoreEntry[]): SkillGivenTwice[] {
  const normalize = (text: string): string => text.replace(/\r\n/g, '\n');
  const partTexts: string[] = [];
  for (const message of messages) {
    const parts = message?.parts;
    if (!parts || typeof parts.length !== 'number') continue;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (typeof part?.text === 'string') partTexts.push(normalize(part.text));
      if (typeof part?.state?.output === 'string') partTexts.push(normalize(part.state.output));
    }
  }
  const found: SkillGivenTwice[] = [];
  for (const entry of entries) {
    if (entry.status !== 'text' || entry.body === null) continue;
    const body = normalize(entry.body).trim();
    if (body !== '' && partTexts.some((text) => text.includes(body))) found.push({ name: entry.name, chars: body.length });
  }
  return found;
}

/** Characters per token of a rough estimate: English prose and code run close to four. */
const approxCharsPerToken = 4;

/** @description A rough token count of `chars` characters of text — for a line the operator reads, never for a budget. */
export function getApproxTokenCount(chars: number): number {
  return Math.round(chars / approxCharsPerToken);
}

/** @description The extra tokens all of `skills` cost together, roughly. */
export function getSkillsGivenTwiceTokens(skills: readonly SkillGivenTwice[]): number {
  return getApproxTokenCount(skills.reduce((sum, skill) => sum + skill.chars, 0));
}
