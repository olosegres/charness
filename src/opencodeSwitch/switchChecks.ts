/** Step 1 of the switch to OpenCode 2: what has to be true before anything is downloaded, started or written. */

import * as fs from 'node:fs';
import { checkIsOpenCodeUrlOnThisMachine } from '../installManager';
import { listOpenCodeKeysToCarry, listOpenCodeSignInFirstProviders } from '../opencodeProvision/carryKeys';
import type { OpenCodeAsset } from '../opencodeProvision/releaseAssets';
import { compareVersionTexts } from '../selfUpdate/semver';
import type { OpenCodeSwitchProblem } from './switchTypes';

/** The archive, the unpacked binary and the first stores of 2.5.1 take about half of it. */
export const requiredFreeBytes = 1024 ** 3;
/** The first Node with SQLite and no flag. A plain bot needs 22.15 anyway, for its restart. */
export const hotModeNodeVersion = '22.13.0';

export interface OpenCodeSwitchCheckInput {
  dataDirectory: string;
  isHotMode: boolean;
  nodeVersion: string;
  /** Why a plain bot cannot restart in place (`getPlainRestartProblems`). */
  plainRestartProblems: readonly string[];
  openCodeUrl: string | undefined;
  /** An update of the bot is being installed, waits for its restart, or is not confirmed yet. */
  isUpdateUnderWay: boolean;
  asset: OpenCodeAsset | null;
}

/** `null`: the file system does not tell, which is no reason to refuse. */
async function readFreeBytes(directory: string): Promise<number | null> {
  try {
    const { bavail, bsize } = await fs.promises.statfs(directory);
    return bavail * bsize;
  } catch {
    return null;
  }
}

function listAccountProblems(dataDirectory: string): OpenCodeSwitchProblem[] {
  try {
    // Read now: after the commit it would be too late to refuse.
    listOpenCodeSignInFirstProviders();
    listOpenCodeKeysToCarry(dataDirectory);
    return [];
  } catch (error) {
    console.warn('[OpenCode switch] the accounts cannot be read:', error instanceof Error ? error.message : error);
    return [{ kind: 'accountsUnreadable' }];
  }
}

/** @description Every reason not to switch now; none: the switch can begin. */
export async function listOpenCodeSwitchProblems(input: OpenCodeSwitchCheckInput): Promise<OpenCodeSwitchProblem[]> {
  const problems: OpenCodeSwitchProblem[] = [];
  if (!input.isHotMode && input.plainRestartProblems.length > 0) problems.push({ kind: 'restart' });
  if (input.isUpdateUnderWay) problems.push({ kind: 'update' });
  if (input.isHotMode && (compareVersionTexts(input.nodeVersion, hotModeNodeVersion) ?? 0) < 0) problems.push({ kind: 'node', required: hotModeNodeVersion });
  if (input.asset === null) problems.push({ kind: 'noBuild' });
  if (input.openCodeUrl !== undefined && !checkIsOpenCodeUrlOnThisMachine(input.openCodeUrl)) problems.push({ kind: 'remoteServer' });
  const freeBytes = await readFreeBytes(input.dataDirectory);
  if (freeBytes !== null && freeBytes < requiredFreeBytes) problems.push({ kind: 'noSpace', requiredBytes: requiredFreeBytes });
  return [...problems, ...listAccountProblems(input.dataDirectory)];
}
