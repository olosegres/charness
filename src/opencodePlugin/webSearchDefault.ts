/**
 * @description The web search provider the bot chose for the server (a consent answered after the server stopped waiting for
 * it): kept in the plugin's storage, and the default of every folder's web search. A `websearch` of the OpenCode config wins.
 */

import { logPluginError } from './logPluginError';
import type { PluginContext, RpcHandler } from './openCodeApi';
import type { SetWebSearchDefaultInput } from './rpc';

const storageKey = 'webSearch/default';
/** Process-wide: one choice for the instances of every folder, over reloads of the plugin too. */
const sharedKey = Symbol.for('charness.webSearchDefault');

interface SharedDefault {
  selection: string | false | undefined;
  /** Each folder's way to read the choice anew, by folder. */
  reloads: Map<string, () => Promise<void>>;
}

function getShared(): SharedDefault {
  const existing: SharedDefault | undefined = Reflect.get(globalThis, sharedKey);
  if (existing) return existing;
  const shared: SharedDefault = { selection: undefined, reloads: new Map() };
  Reflect.set(globalThis, sharedKey, shared);
  return shared;
}

export async function registerWebSearchDefault(context: PluginContext): Promise<void> {
  const shared = getShared();
  const stored = await context.storage.get(storageKey);
  if (typeof stored === 'string' || stored === false) shared.selection = stored;
  await context.websearch.transform((editor) => {
    // Set already, it is the config's: a plugin set up again comes after it.
    if (shared.selection !== undefined && editor.default.get() === undefined) editor.default.set(shared.selection);
  });
  shared.reloads.set(context.location.directory, () => context.websearch.reload());
}

export function createSetWebSearchDefaultHandler(context: PluginContext): RpcHandler<SetWebSearchDefaultInput> {
  return async ({ selection }) => {
    await context.storage.set(storageKey, selection);
    const shared = getShared();
    shared.selection = selection;
    await Promise.all([...shared.reloads].map(([directory, reload]) => reload().catch((error: unknown) => logPluginError(`the web search choice did not reach ${directory}`, error))));
    return {};
  };
}
