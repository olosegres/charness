/**
 * @description The Charness plugin of OpenCode 2, set up by the loader (`index.ts`) once for every folder the server serves.
 * It imports nothing from outside its own folder: it runs inside OpenCode, from a copy of this folder alone.
 */

import { getBuildHash } from './buildHash';
import { getPluginVersion } from './buildMarker';
import { registerCompactionHooks } from './compactionHooks';
import { getCompactionPrompts } from './compactionPrompts';
import { createCompactHandler, createSetSessionFlagsHandler, createTakeSkillsGivenTwiceNoteHandler } from './compactionRpc';
import { logPluginError } from './logPluginError';
import type { Plugin, PluginContext } from './openCodeApi';
import { charnessRpc, charnessRpcId, type PingResult } from './rpc';
import { removeSessionState } from './sessionState';
import { wrapReadTool } from './wrapReadTool';
import { wrapWebfetchTool } from './wrapWebfetchTool';

/** Taken when the build is loaded: an older build kept by the loader goes on answering with its own. */
const buildHash = getBuildHash(__dirname);

/** Set by the loader when a newer build did not load (`index.ts`). */
const loadErrorKey = Symbol.for('charness.pluginLoadError');

function getPingResult(): PingResult {
  const loadError: string | undefined = Reflect.get(globalThis, loadErrorKey);
  return { version: getPluginVersion(__dirname), build: buildHash, ...(loadError === undefined ? {} : { loadError }) };
}

/** A deleted session takes its stored state with it. The loop ends with the instance of the plugin. */
async function removeDeletedSessions(context: PluginContext): Promise<void> {
  for await (const event of context.event.subscribe()) {
    const sessionId = event.type === 'session.deleted' ? event.data.sessionID : undefined;
    if (sessionId === undefined) continue;
    getCompactionPrompts().delete(sessionId);
    await removeSessionState(context, sessionId);
  }
}

const plugin: Plugin = {
  id: charnessRpcId,
  setup: async (context) => {
    await registerCompactionHooks(context);
    await context.tool.transform((editor) => {
      editor.update('read', (tool) => wrapReadTool(context, tool));
      editor.update('webfetch', (tool) => wrapWebfetchTool(context, tool));
    });
    removeDeletedSessions(context).catch((error: unknown) => logPluginError('the state of deleted sessions is no longer removed', error));
    // Last: `ping` answers only once everything else is in place.
    await context.rpc.register(charnessRpc, {
      ping: async () => getPingResult(),
      compact: createCompactHandler(context),
      setSessionFlags: createSetSessionFlagsHandler(context),
      takeSkillsGivenTwiceNote: createTakeSkillsGivenTwiceNoteHandler(context),
    });
  },
};

export default plugin;
