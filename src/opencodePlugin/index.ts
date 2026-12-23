/**
 * @description What OpenCode loads: a loader around `plugin.ts` that keeps the last build that worked. OpenCode watches this
 * folder and sets the plugin up again when `index.js` gets a new modification time, so an update is picked up without a
 * restart; a build whose files do not load (a half-written or broken one) then leaves the previous one working, and `ping`
 * says why. Kept free of other imports: this file must still run when any other file of the folder is broken.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Plugin } from './openCodeApi';

/** Process-wide, so they outlive a reload of the folder's modules. `plugin.ts` reads the second by the same name. */
const lastGoodPluginKey = Symbol.for('charness.lastGoodPlugin');
const loadErrorKey = Symbol.for('charness.pluginLoadError');

/** Forget the folder's other modules, so that the next `require` reads them from disk again. */
function removeCachedBuildModules(): void {
  for (const name of fs.readdirSync(__dirname)) {
    if (name.endsWith('.js') && name !== path.basename(__filename)) delete require.cache[path.join(__dirname, name)];
  }
}

function getPluginToSetUp(): Plugin {
  try {
    removeCachedBuildModules();
    const loaded: { default: Plugin } = require('./plugin');
    Reflect.deleteProperty(globalThis, loadErrorKey);
    return loaded.default;
  } catch (error) {
    const lastGood: Plugin | undefined = Reflect.get(globalThis, lastGoodPluginKey);
    if (!lastGood) throw error;
    console.error('[charness] the new plugin build does not load, the last one that did stays:', error);
    Reflect.set(globalThis, loadErrorKey, error instanceof Error ? error.message : 'not an Error was thrown');
    return lastGood;
  }
}

const loader: Plugin = {
  id: 'charness',
  setup: async (context) => {
    const plugin = getPluginToSetUp();
    await plugin.setup(context);
    // Only a build that set itself up is one to fall back to.
    Reflect.set(globalThis, lastGoodPluginKey, plugin);
  },
};

export default loader;
