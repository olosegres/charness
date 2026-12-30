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

export interface OpenCodeV2ActivationInput {
  switchId: string;
  /** The providers the default store must sign in to itself. */
  signInFirst: readonly string[];
}

/** @description Makes the next start run OpenCode 2; atomic. */
export function writeOpenCodeV2Activation(dataDirectory: string, { switchId, signInFirst }: OpenCodeV2ActivationInput): void {
  writeJsonFileAtomically(getOpenCodeV2ActivationPath(dataDirectory), { format: 2, openCode: pinnedOpenCodeV2Version, switchId, signInFirst }, 0o600);
}

/** @description The next start runs OpenCode 1 again. Only while no conversation has been taken over. */
export function deleteOpenCodeV2Activation(dataDirectory: string): void {
  dataDirFs.rmSync(getOpenCodeV2ActivationPath(dataDirectory), { force: true });
}
