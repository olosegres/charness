/**
 * @description The Charness plugin of OpenCode 2, set up by the loader (`index.ts`) once for every folder the server serves.
 * It imports nothing from outside its own folder: it runs inside OpenCode, from a copy of this folder alone.
 */

import { getBuildHash } from './buildHash';
import { getPluginVersion } from './buildMarker';
import { registerCompactionHooks } from './compactionHooks';
import { getCompactionPrompts } from './compactionPrompts';
import { createCompactHandler, createSetSessionFlagsHandler, createTakeSkillsGivenTwiceNoteHandler } from './compactionRpc';
import { registerChosenModel } from './keepChosenModel';
import { logPluginError } from './logPluginError';
import type { Plugin, PluginContext } from './openCodeApi';
import { charnessRpc, charnessRpcId, type PingResult } from './rpc';
import { getInstructionKey, removeSessionState } from './sessionState';
import { createSetWebSearchDefaultHandler, registerWebSearchDefault } from './webSearchDefault';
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

/**
 * A deleted session takes its stored state with it, a failed or cancelled compaction the instruction it did not come to
 * take. The loop ends with the instance of the plugin.
 */
async function removeFinishedState(context: PluginContext): Promise<void> {
  for await (const { type, data } of context.event.subscribe()) {
    if (data.sessionID === undefined) continue;
    if (type === 'session.compaction.failed' && data.inputID !== undefined) await context.storage.remove(getInstructionKey(data.sessionID, data.inputID));
    // Any waiting item can be cancelled; an instruction is stored under a compaction's id only.
    if (type === 'session.inbox.cancelled' && data.inboxID !== undefined) await context.storage.remove(getInstructionKey(data.sessionID, data.inboxID));
    if (type !== 'session.deleted') continue;
    getCompactionPrompts().delete(data.sessionID);
    await removeSessionState(context, data.sessionID);
  }
}

const plugin: Plugin = {
  id: charnessRpcId,
  setup: async (context) => {
    await registerCompactionHooks(context);
    await registerChosenModel(context);
    await context.tool.transform((editor) => {
      editor.update('read', (tool) => wrapReadTool(context, tool));
      editor.update('webfetch', (tool) => wrapWebfetchTool(context, tool));
    });
    await registerWebSearchDefault(context);
    removeFinishedState(context).catch((error: unknown) => logPluginError('the state of deleted sessions and of failed or cancelled compactions is no longer removed', error));
    // Last: `ping` answers only once everything else is in place.
    await context.rpc.register(charnessRpc, {
      ping: async () => getPingResult(),
      compact: createCompactHandler(context),
      setSessionFlags: createSetSessionFlagsHandler(context),
      setWebSearchDefault: createSetWebSearchDefaultHandler(context),
      takeSkillsGivenTwiceNote: createTakeSkillsGivenTwiceNoteHandler(context),
    });
  },
};

export default plugin;
