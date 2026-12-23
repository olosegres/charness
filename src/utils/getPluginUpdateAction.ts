/**
 * @description What to do about an OpenCode 2 server after the bot wrote a new build of its plugin into the folder the server
 * loads. Pure; whoever runs the server polls `ping` and acts on the answer.
 *
 * Why a restart is the last resort: the last build that loaded lives only in the server's memory, so a restart onto a build
 * that does not load would switch the plugin off. Never `POST /api/location/reload` instead: it cancels open questions and
 * permission requests and drops the MCP servers added at run time.
 */

import type { PingResult } from '../opencodePlugin/rpc';

/** How long a server gets to pick a new build up on its own. */
export const pluginPickUpWindowMs = 5000;

export interface PluginUpdateObservation {
  /** The hash of the build the bot wrote. */
  expectedBuild: string;
  /** The last `ping` answer; `null` when the server answered `rpc.unavailable`. */
  ping: Pick<PingResult, 'build' | 'loadError'> | null;
  /** The server's plugin list shows the plugin as failed: its setup threw. */
  isSetupFailed: boolean;
  /** Since the build was written. */
  waitedMs: number;
  /** This server was restarted for this build already. */
  isRestartedForBuild: boolean;
}

export type PluginUpdateAction =
  /** The server runs the new build. */
  | { action: 'ready' }
  /** Too early to say: ping again. */
  | { action: 'wait' }
  /**
   * Leave the server as it is, and log why. `loadError`: the previous build goes on working. `setupFailed`: the plugin's
   * features are off until the next update, a restart would load the same build. `restartedAlready`: a restart did not help.
   */
  | { action: 'keepServer'; reason: 'loadError' | 'setupFailed' | 'restartedAlready' }
  /** The server missed the build: restart it once no session runs or waits for an answer. */
  | { action: 'restartWhenIdle' };

export function getPluginUpdateAction(observation: PluginUpdateObservation): PluginUpdateAction {
  const { expectedBuild, ping, isSetupFailed, waitedMs, isRestartedForBuild } = observation;
  if (ping?.build === expectedBuild) return { action: 'ready' };
  if (waitedMs < pluginPickUpWindowMs) return { action: 'wait' };
  if (ping?.loadError !== undefined) return { action: 'keepServer', reason: 'loadError' };
  if (ping === null && isSetupFailed) return { action: 'keepServer', reason: 'setupFailed' };
  if (isRestartedForBuild) return { action: 'keepServer', reason: 'restartedAlready' };
  return { action: 'restartWhenIdle' };
}
