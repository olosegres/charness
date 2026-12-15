/**
 * @description The skill files as they are on disk now — the one `SkillFolderReader` (`skillsRestore.ts`) of the Claude skills
 * restore's hook and of the bot's skills-given-twice check. Imports only `fs`: the hook runs inside the agent's process.
 */

import fs from 'fs';
import type { SkillFolderReader } from './skillsRestore';

/** @description The text of a skill file (its full path), `null` when it is gone or unreadable. */
function readSkillFile(skillFile: string): string | null {
  try {
    return fs.readFileSync(skillFile, 'utf8');
  } catch {
    return null;
  }
}

export const diskSkillFolderReader: SkillFolderReader = { readSkillFile };
