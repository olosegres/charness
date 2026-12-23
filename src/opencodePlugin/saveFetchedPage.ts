/**
 * @description The exact text of a summarized page, saved as OpenCode's own kind of file: in `tool-output` it is read without a
 * permission prompt, and the server's clean-up deletes it once it is 7 days old. The plugin runs inside the OpenCode server that
 * owns this store and writes only where that server writes its tool outputs; the store may lie inside the bot's data dir.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** @description Save `text` and give the file's path. */
export async function saveFetchedPage(text: string): Promise<string> {
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  const directory = path.join(dataHome, 'opencode', 'tool-output');
  // The server's clean-up takes the files whose names begin with `tool_` and 12 hex digits.
  const file = path.join(directory, `tool_${randomBytes(6).toString('hex')}charness${randomBytes(4).toString('hex')}.md`);
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(file, text, { flag: 'wx', mode: 0o600 });
  return file;
}
