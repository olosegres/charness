/** The effects of the switch to OpenCode 2 that need nothing but the data folder: files, servers and the accounts' folders. */

import type { OpenCodeAsset } from '../opencodeProvision/releaseAssets';
import { unreadableOpenCodeV2Activation, readOpenCodeV2Activation } from '../openCodeV2/selectOpenCodeVersion';
import { deleteOpenCodeV2Activation, writeOpenCodeV2Activation } from '../opencodeProvision/activationFile';
import { carryOpenCodeAccounts } from '../opencodeProvision/carryAccounts';
import { listOpenCodeKeysToCarry, listOpenCodeSignInFirstProviders } from '../opencodeProvision/carryKeys';
import { installOpenCodeBinary } from '../opencodeProvision/installBinary';
import { forgetOpenCodeBinaryFailure } from '../opencodeProvision/mendBinary';
import { listOwnServers, stopLeftoverServers } from '../opencodeProvision/ownServers';
import { startTrialServer } from '../opencodeProvision/trialServer';
import { deleteOpenCodeSwitchFile, readOpenCodeSwitchFile, writeOpenCodeSwitchFile } from './switchFile';
import type { OpenCodeSwitchPorts } from './switchTypes';

export type OpenCodeSwitchDiskPorts = Pick<
  OpenCodeSwitchPorts,
  | 'readFile' | 'writeFile' | 'deleteFile' | 'installBinary' | 'forgetInstallFailure' | 'listSignInFirst' | 'startTrialServer' | 'listKeysToCarry' | 'listFormerServers'
  | 'activate' | 'undoActivation' | 'mendActivation' | 'carryAccounts' | 'stopLeftoverServers'
>;

/** @param pickAsset The build of OpenCode 2 for this system; `null`: there is none. */
export function createOpenCodeSwitchDiskPorts(getDataDirectory: () => string, pickAsset: () => OpenCodeAsset | null): OpenCodeSwitchDiskPorts {
  return {
    readFile: () => readOpenCodeSwitchFile(getDataDirectory()),
    writeFile: (file) => writeOpenCodeSwitchFile(getDataDirectory(), file),
    deleteFile: () => deleteOpenCodeSwitchFile(getDataDirectory()),
    installBinary: async (signal, onDownload) => {
      const asset = pickAsset();
      // Refused by the checks already.
      if (asset === null) throw new Error('there is no build of OpenCode 2 for this system');
      await installOpenCodeBinary({ dataDirectory: getDataDirectory(), asset, signal, onDownload });
    },
    forgetInstallFailure: forgetOpenCodeBinaryFailure,
    listSignInFirst: listOpenCodeSignInFirstProviders,
    startTrialServer: (signInFirst) => startTrialServer({ dataDirectory: getDataDirectory(), signInFirst }),
    listKeysToCarry: () => listOpenCodeKeysToCarry(getDataDirectory()),
    listFormerServers: async () => {
      const { own } = await listOwnServers(getDataDirectory(), 1);
      return own;
    },
    activate: (activation) => writeOpenCodeV2Activation(getDataDirectory(), activation),
    undoActivation: () => deleteOpenCodeV2Activation(getDataDirectory()),
    mendActivation: (activation) => {
      const read = readOpenCodeV2Activation(getDataDirectory());
      if (read === null || read === unreadableOpenCodeV2Activation) writeOpenCodeV2Activation(getDataDirectory(), activation);
    },
    carryAccounts: () => carryOpenCodeAccounts(getDataDirectory()),
    stopLeftoverServers: (runningVersion, recorded) => stopLeftoverServers(getDataDirectory(), runningVersion, recorded),
  };
}
