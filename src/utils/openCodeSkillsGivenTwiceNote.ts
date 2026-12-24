/**
 * @description The note the bot's OpenCode compaction plugin leaves when a compaction gave the agent a skill's full text twice
 * (`openCodeCompactPlugin.ts`, `skillsGivenTwice.ts`), and how the bot takes it. The plugin is shared by every OpenCode of the
 * account and knows no `DATA_DIR`, so the note sits beside the plugin folder — like the `/compact_self_review` flags — one file per
 * session, `<session id>.json`: `{ summaryId, skills: [{ name, chars }] }`, the newest summary's. The OpenCode adapter takes it
 * (reads and removes it) when the session's turn ends; a session no bot reads (an OpenCode run by hand) keeps one small file.
 */

import fs from 'fs';
import path from 'path';
import { dataDirFs } from '../dataDirFs';
import { checkIsRecord } from './checkIsRecord';
import { checkIsFlagSessionId } from './compactSelfReviewFlags';
import type { SkillGivenTwice } from './skillsGivenTwice';

/** The folder of the notes, beside OpenCode's global plugin folder (the plugin finds it from its own file). */
export const openCodeSkillsGivenTwiceDirName = 'charness-skills-given-twice';

/** @description The folder of the notes beside the plugin folder `pluginDir` (`resolveOpenCodeGlobalPluginDir`). */
export function getOpenCodeSkillsGivenTwiceDir(pluginDir: string): string {
  return path.join(path.dirname(pluginDir), openCodeSkillsGivenTwiceDirName);
}

/** A note: the summary of the compaction, and the skills it gave twice. */
export interface OpenCodeSkillsGivenTwiceNote {
  summaryId: string;
  skills: SkillGivenTwice[];
}

/** @description The note `text` holds, `null` when it holds no valid one. */
export function parseOpenCodeSkillsGivenTwiceNote(text: string): OpenCodeSkillsGivenTwiceNote | null {
  let note: unknown;
  try {
    note = JSON.parse(text);
  } catch {
    return null;
  }
  return readOpenCodeSkillsGivenTwiceNote(note);
}

/** @description `note` as a skills note, `null` for a value of another shape. */
export function readOpenCodeSkillsGivenTwiceNote(note: unknown): OpenCodeSkillsGivenTwiceNote | null {
  if (!checkIsRecord(note) || typeof note.summaryId !== 'string' || !Array.isArray(note.skills)) return null;
  const skills = note.skills.flatMap((skill): SkillGivenTwice[] => (checkIsRecord(skill) && typeof skill.name === 'string' && typeof skill.chars === 'number' ? [{ name: skill.name, chars: skill.chars }] : []));
  return { summaryId: note.summaryId, skills };
}

/**
 * @description Take the note of session `sessionId` out of `noteDir`: read it and remove it. `null` when there is none, the id cannot
 * name a file, or the note cannot be read (a broken one is removed all the same, so it is never read again).
 */
export function takeOpenCodeSkillsGivenTwiceNote(noteDir: string, sessionId: string): OpenCodeSkillsGivenTwiceNote | null {
  if (!checkIsFlagSessionId(sessionId)) return null;
  const notePath = path.join(noteDir, `${sessionId}.json`);
  let text: string;
  try {
    text = fs.readFileSync(notePath, 'utf8');
  } catch {
    return null;
  }
  try {
    dataDirFs.rmSync(notePath, { force: true });
  } catch (e) {
    console.warn(`[OpenCode] cannot remove the skills-given-twice note ${notePath}:`, e instanceof Error ? e.message : e);
  }
  return parseOpenCodeSkillsGivenTwiceNote(text);
}

/**
 * @description {@link takeOpenCodeSkillsGivenTwiceNote}, `null` also for a note of the summary told already (`toldSummaryId`): the plugin
 * writes the note again for the same summary after a server restart, and a compaction is told once.
 */
export function takeNewOpenCodeSkillsGivenTwiceNote(noteDir: string, sessionId: string, toldSummaryId: string | undefined): OpenCodeSkillsGivenTwiceNote | null {
  const note = takeOpenCodeSkillsGivenTwiceNote(noteDir, sessionId);
  return note === null || note.skills.length === 0 || note.summaryId === toldSummaryId ? null : note;
}
