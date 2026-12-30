/**
 * @description The bot saves a file by writing a copy beside it and renaming that over it. A bot killed in between leaves the copy, which
 * nothing reads again and which can hold a person's or an agent's words, or an account's key. The next start removes such copies.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { dataDirFs } from '../dataDirFs';
import { checkIsPidAlive } from './jsonStreamHost';

/** Whether a file of this name is a copy the bot left, as far as its name says. */
type CheckIsLeftName = (fileName: string) => boolean;

interface FolderToClear {
  /** Inside the data dir; '' is the data dir itself. */
  folder: string;
  tempFileNameRe: RegExp;
}

/** `<file>.<pid>.tmp`; what an issue's agent was told has a random mark in the pid's place. */
const topicTempFileNameRe = /\.[0-9a-f]+\.tmp$/;

/**
 * The folders with a file per topic, and `opencode2` with its activation file: add a new one here. Not `todos/inbox`, which every
 * start empties, nor `files/`, swept by age. In the data dir itself, where a person may keep files too, only the bot's own names: its
 * state and the OpenCode server's credential and process note.
 */
const foldersToClear: readonly FolderToClear[] = [
  ...['shown-answers', 'todos', 'opencode2/prompts', 'opencode2/compactions', 'jira-context'].map((folder) => ({ folder, tempFileNameRe: topicTempFileNameRe })),
  { folder: '', tempFileNameRe: /^\.(?:state\.json\.tmp-\d+-\d+-[a-z0-9]*|opencode-server-(?:credential|process)\.tmp-\d+)$/ },
  { folder: 'opencode2', tempFileNameRe: /^ACTIVE\.json\.\d+\.tmp$/ },
];

/**
 * The folders with a folder per account or server, and the files the bot itself saves in each: keys, passwords, names. The agents' own
 * programs write in these folders too and outlive the bot, so only exact names, and no folder deeper than the ones named here. The account
 * folders are read from the disk: the folder of an account removed since keeps its copies as well.
 */
const accountFoldersToClear: readonly { parent: string; folders: readonly FolderToClear[] }[] = [
  { parent: 'claude-profiles', folders: [{ folder: '', tempFileNameRe: /^charness-api-key\.\d+\.tmp$/ }] },
  {
    parent: 'opencode-profiles',
    folders: [
      { folder: '', tempFileNameRe: /^(?:label|\.server)\.\d+\.tmp$/ },
      { folder: 'opencode', tempFileNameRe: /^auth\.json\.\d+\.tmp$/ },
    ],
  },
  {
    parent: 'opencode2/stores',
    folders: [
      { folder: '', tempFileNameRe: /^server(?:-password|\.json)\.\d+\.tmp$/ },
      { folder: 'data', tempFileNameRe: /^(?:label|provider)\.\d+\.tmp$/ },
    ],
  },
];

/** @name PlacesOutsideDataDir @description Where the bot saves files of its own outside the data dir. */
export interface PlacesOutsideDataDir {
  /** The env file itself, not a link to it; the config folder is the one it is in. */
  envFile: string;
  /** The registry of the paired runners, a folder of the bot's own. */
  runnersDirectory: string;
  /** Claude Code's own folder: the bot saves one file there, the logins without Claude's, when a person signs out. */
  homeClaudeDirectory: string;
}

/** A failure is logged and tried again at the next start; the other folders are cleared. */
function runForDirectory(directory: string, clear: () => void): void {
  try {
    if (fs.existsSync(directory)) clear();
  } catch (error) {
    console.warn(`[boot] copies an interrupted save left in ${directory} could not be removed:`, error instanceof Error ? error.message : error);
  }
}

/** Remove the files whose name says they are a copy the bot left and which are older than this process: their writer is gone. */
function clearDirectory(directory: string, checkIsLeftName: CheckIsLeftName): void {
  const processStartedAtMs = Date.now() - process.uptime() * 1000;
  runForDirectory(directory, () => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !checkIsLeftName(entry.name)) continue;
      const leftPath = path.join(directory, entry.name);
      const stats = fs.statSync(leftPath, { throwIfNoEntry: false });
      if (stats && stats.mtimeMs < processStartedAtMs) dataDirFs.rmSync(leftPath, { force: true });
    }
  });
}

/**
 * @description Remove the copies killed bots left in `dataDirectory`. For the start of the bot, which holds the data dir's lock by then: a copy
 * older than this process has no writer any more. Never throws: a folder that cannot be cleared is logged and tried again at the next start.
 */
export function clearLeftTempFiles(dataDirectory: string): void {
  const clearFolders = (parent: string, folders: readonly FolderToClear[]): void => {
    for (const { folder, tempFileNameRe } of folders) clearDirectory(path.join(parent, folder), (name) => tempFileNameRe.test(name));
  };
  clearFolders(dataDirectory, foldersToClear);
  for (const { parent, folders } of accountFoldersToClear) {
    const parentDirectory = path.join(dataDirectory, parent);
    runForDirectory(parentDirectory, () => {
      for (const entry of fs.readdirSync(parentDirectory, { withFileTypes: true })) {
        if (entry.isDirectory()) clearFolders(path.join(parentDirectory, entry.name), folders);
      }
    });
  }
}

/** Whether another process has this number now. This process's own is a dead writer's: a container and an in-place restart give it again. */
function checkIsOtherWriterAlive(pid: number): boolean {
  return pid !== process.pid && checkIsPidAlive(pid);
}

/** `<file>.<pid>.tmp` of one of `fileNames` (`null`: of any file), whose writer no longer runs. */
function checkIsLeftCopyOf(fileNames: readonly string[] | null, tempFileName: string, tempFileNameRe = /^(.+)\.(\d+)\.tmp$/): boolean {
  const [, fileName, writerPid] = tempFileNameRe.exec(tempFileName) ?? [];
  return fileName !== undefined && (fileNames === null || fileNames.includes(fileName)) && !checkIsOtherWriterAlive(Number(writerPid));
}

/**
 * @description Remove the copies killed bots left outside the data dir. No lock covers these places: another instance of the same account
 * may be saving there now, and Claude Code and the person keep files there. So only the names the bot gives, and only when the process
 * in the name is gone. `~/.ssh` is left alone: what the bot saves there is public keys. Never throws, as {@link clearLeftTempFiles}.
 */
export function clearLeftTempFilesOutsideDataDir({ envFile, runnersDirectory, homeClaudeDirectory }: PlacesOutsideDataDir): void {
  clearDirectory(path.dirname(envFile), (name) =>
    checkIsLeftCopyOf(['stt.json', 'settings.json'], name) || checkIsLeftCopyOf([path.basename(envFile)], name, /^(.+)\.tmp-(\d+)$/));
  for (const directory of [runnersDirectory, path.join(runnersDirectory, 'link')]) clearDirectory(directory, (name) => checkIsLeftCopyOf(null, name));
  clearDirectory(homeClaudeDirectory, (name) => checkIsLeftCopyOf(['.credentials.json'], name));
}
