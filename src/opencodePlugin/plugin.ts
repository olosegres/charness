/**
 * @description The Charness plugin of OpenCode 2, set up by the loader (`index.ts`) once for every folder the server serves.
 * It imports nothing from outside its own folder: it runs inside OpenCode, from a copy of this folder alone.
 */

import { getBuildHash } from './buildHash';
import { getPluginVersion } from './buildMarker';
import type { Plugin } from './openCodeApi';
import { charnessRpc, charnessRpcId, type PingResult } from './rpc';

/** Taken when the build is loaded: an older build kept by the loader goes on answering with its own. */
const buildHash = getBuildHash(__dirname);

/** Set by the loader when a newer build did not load (`index.ts`). */
const loadErrorKey = Symbol.for('charness.pluginLoadError');

function getPingResult(): PingResult {
  const loadError: string | undefined = Reflect.get(globalThis, loadErrorKey);
  return { version: getPluginVersion(__dirname), build: buildHash, ...(loadError === undefined ? {} : { loadError }) };
}

const plugin: Plugin = {
  id: charnessRpcId,
  setup: async (context) => {
    await context.rpc.register(charnessRpc, {
      ping: async () => getPingResult(),
    });
  },
};

export default plugin;
