/** The one owner of `switch.json` in a running bot: the job and the start step change it by turns and see the same content. */

import type { OpenCodeSwitchFile } from './switchFile';
import type { OpenCodeSwitchPorts } from './switchTypes';

export interface SwitchFileKeeper {
  /** The switch under way or not finished; `null`: none. */
  get: () => OpenCodeSwitchFile | null;
  /** Go on with a file as it was found; nothing is written. */
  take: (file: OpenCodeSwitchFile) => void;
  save: (file: OpenCodeSwitchFile) => void;
  /** Save `change` of the current file; with none there is nothing to change. */
  update: (change: Partial<OpenCodeSwitchFile>) => void;
  remove: () => void;
}

export function createSwitchFileKeeper(ports: Pick<OpenCodeSwitchPorts, 'writeFile' | 'deleteFile'>): SwitchFileKeeper {
  let current: OpenCodeSwitchFile | null = null;

  function save(file: OpenCodeSwitchFile): void {
    ports.writeFile(file);
    current = file;
  }

  return {
    get: () => current,
    take: (file) => { current = file; },
    save,
    update: (change) => { if (current !== null) save({ ...current, ...change }); },
    remove: () => {
      ports.deleteFile();
      current = null;
    },
  };
}
