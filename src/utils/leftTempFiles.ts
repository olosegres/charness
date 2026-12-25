/**
 * @description The bot saves a file by writing a copy beside it and renaming that over it. A bot killed in between leaves the copy, which
 * nothing reads again and which can hold a person's or an agent's words. The next start removes such copies.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { dataDirFs } from '../dataDirFs';

interface FolderToClear {
  /** Inside the data dir; '' is the data dir itself. */
  folder: string;
  tempFileNameRe: RegExp;
}

/** `<file>.<pid>.tmp`; what an issue's agent was told has a random mark in the pid's place. */
const topicTempFileNameRe = /\.[0-9a-f]+\.tmp$/;

/**
 * The folders with a file per topic: add a new one here. Not `todos/inbox`, which every start empties, nor `files/`, swept by age. In the
 * data dir itself, where a person may keep files too, only the bot's own names: its state and the OpenCode server's credential and process note.
 */
const foldersToClear: readonly FolderToClear[] = [
  ...['shown-answers', 'todos', 'opencode2/prompts', 'opencode2/compactions', 'jira-context'].map((folder) => ({ folder, tempFileNameRe: topicTempFileNameRe })),
  { folder: '', tempFileNameRe: /^\.(?:state\.json\.tmp-\d+-\d+-[a-z0-9]*|opencode-server-(?:credential|process)\.tmp-\d+)$/ },
];

/**
 * @description Remove the copies killed bots left in `dataDirectory`. For the start of the bot, which holds the data dir's lock by then: a copy
 * older than this process has no writer any more. Never throws: a folder that cannot be cleared is logged and tried again at the next start.
 */
export function clearLeftTempFiles(dataDirectory: string): void {
  const processStartedAtMs = Date.now() - process.uptime() * 1000;
  for (const { folder, tempFileNameRe } of foldersToClear) {
    const directory = path.join(dataDirectory, folder);
    try {
      if (!fs.existsSync(directory)) continue;
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !tempFileNameRe.test(entry.name)) continue;
        const leftPath = path.join(directory, entry.name);
        const stats = fs.statSync(leftPath, { throwIfNoEntry: false });
        if (stats && stats.mtimeMs < processStartedAtMs) dataDirFs.rmSync(leftPath, { force: true });
      }
    } catch (error) {
      console.warn(`[boot] copies an interrupted save left in ${directory} could not be removed:`, error instanceof Error ? error.message : error);
    }
  }
}
