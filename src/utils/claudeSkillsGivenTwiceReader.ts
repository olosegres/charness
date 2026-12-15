/**
 * @description Reads, right after a Claude compaction, whether it gave the agent a skill's full text twice
 * (`skillsGivenTwice.ts` decides): the transcript after the compaction's boundary — Claude Code's own re-attach (`invoked_skills`)
 * and the bot's restore (`hook_additional_context`) — walked backwards without blocking the bot's event loop, plus the skill files
 * the check compares a re-attached copy with. Read-only: the agent's process and its transcript are never touched.
 */

import { createHash } from 'crypto';
import fs from 'fs';
import { scanClaudeTranscriptEpochBackwards } from './claudeTranscriptEpoch';
import { collectClaudeEpochSkills, type SkillFolderReader } from './skillsRestore';
import { findClaudeSkillsGivenTwice, type SkillGivenTwice } from './skillsGivenTwice';

/** The records the check reads: the CLI's re-attach and the hooks' texts (the bot's restore among them). */
const compactionSkillRecordKeys = ['"invoked_skills"', '"hook_additional_context"'].map((key) => Buffer.from(key));

/** How many hex characters of the hash name the records a check read. */
const recordsIdLength = 24;

/** What one check found. */
export interface ClaudeCompactionSkillsCheck {
  /**
   * Which records it read — a hash of them, the same for every read of one compaction's records, another for a later one's; `null`
   * when the epoch holds none (no skill to give back, nothing re-attached). Read before the compaction's records reached the file,
   * the check sees the PREVIOUS compaction's records again: the caller compares this id with the one it checked last.
   */
  recordsId: string | null;
  skills: SkillGivenTwice[];
}

/** @description A skill file's text, `null` when it is gone or unreadable. */
function readSkillFile(skillFile: string): string | null {
  try {
    return fs.readFileSync(skillFile, 'utf8');
  } catch {
    return null;
  }
}

/** The skill files as they are on disk now. */
export const diskSkillFolderReader: SkillFolderReader = { readSkillFile };

/**
 * @description The skills the transcript's last epoch (after its newest compaction boundary) shows were given to the agent twice.
 * A transcript that cannot be read finds none.
 */
export async function readClaudeCompactionSkillsGivenTwice(transcriptPath: string, folders: SkillFolderReader = diskSkillFolderReader): Promise<ClaudeCompactionSkillsCheck> {
  const newestFirst: string[] = [];
  await scanClaudeTranscriptEpochBackwards(transcriptPath, (lineBytes) => {
    if (compactionSkillRecordKeys.some((key) => lineBytes.indexOf(key) >= 0)) newestFirst.push(lineBytes.toString('utf8'));
    return false;
  });
  if (newestFirst.length === 0) return { recordsId: null, skills: [] };
  const lines = newestFirst.reverse();
  const recordsId = createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, recordsIdLength);
  return { recordsId, skills: findClaudeSkillsGivenTwice(collectClaudeEpochSkills(lines), folders) };
}
