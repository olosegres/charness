/**
 * @description `DATA_DIR/opencode2/switch.json`: how far the switch to OpenCode 2 has come, so that a bot killed at any moment
 * knows at its next start whether to finish it or to take it back. Written and read by this folder alone; no login is in it.
 *
 * `preparing`: the bot runs OpenCode 1, and nothing is changed. `committed`: the next start runs OpenCode 2, and `open` lists what it
 * has to do, in the order accounts, state, keys, servers.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { writeJsonFileAtomically } from '../configDirFile';
import { dataDirFs } from '../dataDirFs';
import { getCaughtErrnoCode } from '../utils/errnoCode';

const ownerOnlyFileMode = 0o600;

const serverSchema = z.object({ pid: z.number().int().positive(), startToken: z.string().min(1) });
const keySchema = z.object({ account: z.string().min(1).nullable(), provider: z.string().min(1) });
const openStepsSchema = z.object({ accounts: z.boolean(), state: z.boolean(), keys: z.array(keySchema), servers: z.boolean() });
const switchFileSchema = z.object({
  id: z.string().regex(/^[\w-]+$/),
  phase: z.enum(['preparing', 'committed']),
  /** As in `ACTIVE.json`: it is written anew from here should it be damaged. */
  signInFirst: z.array(z.string()),
  /** The screen in General. */
  message: z.object({ chatId: z.number().int(), messageId: z.number().int() }).nullable(),
  /** The person has seen there how it ended: deleted since, it is not posted again. */
  isEndShown: z.boolean().optional(),
  trialServer: serverSchema.nullable(),
  /** The OpenCode 1 servers, listed while this process could still prove them the bot's. */
  oldServers: z.array(serverSchema),
  open: openStepsSchema,
});

export type OpenCodeSwitchFile = z.infer<typeof switchFileSchema>;
export type OpenCodeSwitchOpenSteps = z.infer<typeof openStepsSchema>;
/** Where the change is shown. */
export type OpenCodeSwitchMessage = NonNullable<OpenCodeSwitchFile['message']>;

export const nothingOpen: OpenCodeSwitchOpenSteps = { accounts: false, state: false, keys: [], servers: false };

export function checkIsAnythingOpen({ accounts, state, keys, servers }: OpenCodeSwitchOpenSteps): boolean {
  return accounts || state || servers || keys.length > 0;
}

export function getOpenCodeSwitchFilePath(dataDirectory: string): string {
  return path.join(dataDirectory, 'opencode2', 'switch.json');
}

/** @description `null`: there is none; `unreadable`: there is one, and it says nothing. */
export function readOpenCodeSwitchFile(dataDirectory: string): OpenCodeSwitchFile | 'unreadable' | null {
  let content: unknown;
  try {
    content = JSON.parse(fs.readFileSync(getOpenCodeSwitchFilePath(dataDirectory), 'utf8'));
  } catch (error) {
    if (getCaughtErrnoCode(error) === 'ENOENT') return null;
    return 'unreadable';
  }
  const parsed = switchFileSchema.safeParse(content);
  return parsed.success ? parsed.data : 'unreadable';
}

export function writeOpenCodeSwitchFile(dataDirectory: string, file: OpenCodeSwitchFile): void {
  writeJsonFileAtomically(getOpenCodeSwitchFilePath(dataDirectory), file, ownerOnlyFileMode);
}

export function deleteOpenCodeSwitchFile(dataDirectory: string): void {
  dataDirFs.rmSync(getOpenCodeSwitchFilePath(dataDirectory), { force: true });
}
