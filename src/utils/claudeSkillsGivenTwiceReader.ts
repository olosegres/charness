/**
 * @description Reads, right after a Claude compaction, whether it gave the agent a skill's full text twice
 * (`skillsGivenTwice.ts` decides): the transcript after the compaction's boundary — Claude Code's own re-attach (`invoked_skills`)
 * and the bot's restore (`hook_additional_context`) — walked backwards without blocking the bot's event loop, plus the skill files
 * the check compares a re-attached copy with. Read-only: the agent's process and its transcript are never touched.
 */

import { createHash } from 'crypto';
import { scanClaudeTranscriptEpochBackwards } from './claudeTranscriptEpoch';
import { collectClaudeEpochSkills, type SkillFolderReader } from './skillsRestore';
import { skillsRestoreHeader } from '../opencodePlugin/skillsRestoreText';
import { diskSkillFolderReader } from './skillFileReader';
import { findClaudeSkillsGivenTwice, type SkillGivenTwice } from './skillsGivenTwice';

/** The bot's restore as a transcript line holds it: its header, JSON-escaped as the record writes it. */
const restoreHeaderKey = JSON.stringify(skillsRestoreHeader).slice(1, -1);

/** The records the check reads: the CLI's re-attach and the hooks' texts (the bot's restore among them). */
const compactionSkillRecordKeys = ['"invoked_skills"', '"hook_additional_context"'].map((key) => Buffer.from(key));

/** How many hex characters of the hash name the records a check read. */
const recordsIdLength = 24;

/** What one read of the transcript found. */
export interface ClaudeCompactionSkillsCheck {
  /**
   * Which compaction's records it read — a hash of its re-attach and of the bot's restore (never of the other hooks' texts, which go
   * on arriving in the epoch): the same for every read of one compaction, another for a later one. `null` when the epoch holds no
   * restore of the bot: the compaction's records are not written yet, or there was no skill to give back.
   */
  recordsId: string | null;
  skills: SkillGivenTwice[];
}

/**
 * @description What the transcript's last epoch (after its newest compaction boundary) shows: which compaction's records it holds and
 * the skills given to the agent twice. A transcript that cannot be read holds none.
 */
export async function readClaudeCompactionSkillsGivenTwice(transcriptPath: string, folders: SkillFolderReader = diskSkillFolderReader): Promise<ClaudeCompactionSkillsCheck> {
  const newestFirst: string[] = [];
  await scanClaudeTranscriptEpochBackwards(transcriptPath, (lineBytes) => {
    if (compactionSkillRecordKeys.some((key) => lineBytes.indexOf(key) >= 0)) newestFirst.push(lineBytes.toString('utf8'));
    return false;
  });
  const lines = newestFirst.reverse();
  const epoch = collectClaudeEpochSkills(lines);
  if (epoch.previousRestore.length === 0) return { recordsId: null, skills: [] };
  const compactionLines = lines.filter((line) => line.includes('"invoked_skills"') || line.includes(restoreHeaderKey));
  const recordsId = createHash('sha256').update(compactionLines.join('\n')).digest('hex').slice(0, recordsIdLength);
  return { recordsId, skills: findClaudeSkillsGivenTwice(epoch, folders) };
}

/**
 * How long after a compaction its records are read, one read per delay until they show: the CLI writes them around the boundary it
 * streams, and a read that comes before them sees the previous compaction's restore (or none). Each later read waits longer.
 */
export const claudeCompactionSkillsCheckDelaysMs: readonly number[] = [3_000, 10_000, 30_000];

/** @description Wait `ms` without holding the process open (the check is a passenger). */
function waitUnreferenced(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref(); });
}

/**
 * @description Read a compaction's records once they show and report them once: a read whose records are the ones checked last
 * (`lastRecordsId` — the previous compaction's, not this one's yet) or that holds no restore of the bot is tried again after the next
 * delay. `null` when no new records showed by the last delay (no skill to give back, or a transcript the CLI never wrote to).
 */
export async function readNewClaudeCompactionSkillsGivenTwice(
  transcriptPath: string,
  lastRecordsId: string | undefined,
  options: { delaysMs?: readonly number[]; folders?: SkillFolderReader; wait?: (ms: number) => Promise<void> } = {},
): Promise<{ recordsId: string; skills: SkillGivenTwice[] } | null> {
  const { delaysMs = claudeCompactionSkillsCheckDelaysMs, folders = diskSkillFolderReader, wait = waitUnreferenced } = options;
  for (const delayMs of delaysMs) {
    await wait(delayMs);
    const check = await readClaudeCompactionSkillsGivenTwice(transcriptPath, folders);
    if (check.recordsId !== null && check.recordsId !== lastRecordsId) return { recordsId: check.recordsId, skills: check.skills };
  }
  return null;
}
