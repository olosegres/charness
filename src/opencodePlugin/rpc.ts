/**
 * @description The RPC of the Charness plugin: what the bot calls on an OpenCode server, one registration per folder
 * (`POST /api/rpc/charness/<method>?location[directory]=…`). Only a holder of the server's password can call it, and no
 * answer carries conversation text.
 */

import type { RpcDefinition } from './openCodeApi';

export const charnessRpcId = 'charness';

/** `ping`: is the plugin there, and which build answers. */
export interface PingResult {
  version: string;
  build: string;
  /** Why the newest build in the folder did not load; the build that answers is then the one before it. */
  loadError?: string;
}

export const charnessRpc: RpcDefinition = {
  id: charnessRpcId,
  events: {},
  methods: {
    ping: { input: { type: 'object' }, output: { type: 'object' } },
  },
};
