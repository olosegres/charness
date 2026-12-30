/**
 * @description Writing `DATA_DIR/opencode2/ACTIVE.json`, the file that makes an instance run OpenCode 2; reading it is the
 * selector's (`openCodeV2/selectOpenCodeVersion.ts`, kept free of what a writer needs: the hot supervisor loads it). A running
 * process keeps the version it started with, so a change here takes effect at the next start.
 *
 * Format 2 names the OpenCode it was written for and no `pin`: a release without the switch finds none and stays on OpenCode 1,
 * a later one with another pin stays on OpenCode 2.
 */

import { writeJsonFileAtomically } from '../configDirFile';
import { dataDirFs } from '../dataDirFs';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2ActivationPath } from '../openCodeV2/selectOpenCodeVersion';
import { getErrnoCode } from '../utils/errnoCode';

const setAsideSuffix = '.previous';

export interface OpenCodeV2ActivationInput {
  switchId: string;
  /** The providers the default store must sign in to itself. */
  signInFirst: readonly string[];
}

/** @description Makes the next start run OpenCode 2; atomic. */
export function writeOpenCodeV2Activation(dataDirectory: string, { switchId, signInFirst }: OpenCodeV2ActivationInput): void {
  writeJsonFileAtomically(getOpenCodeV2ActivationPath(dataDirectory), { format: 2, openCode: pinnedOpenCodeV2Version, switchId, signInFirst }, 0o600);
}

/** @description Makes the next start run OpenCode 1, keeping the file beside its place. `false`: there was none. */
export function setAsideOpenCodeV2Activation(dataDirectory: string): boolean {
  const file = getOpenCodeV2ActivationPath(dataDirectory);
  return renameIfPresent(file, `${file}${setAsideSuffix}`);
}

/** @description Puts back the file {@link setAsideOpenCodeV2Activation} moved away. `false`: there was none. */
export function restoreOpenCodeV2Activation(dataDirectory: string): boolean {
  const file = getOpenCodeV2ActivationPath(dataDirectory);
  return renameIfPresent(`${file}${setAsideSuffix}`, file);
}

function renameIfPresent(from: string, to: string): boolean {
  try {
    dataDirFs.renameSync(from, to);
    return true;
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') return false;
    throw error;
  }
}
