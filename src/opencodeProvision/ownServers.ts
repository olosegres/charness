/**
 * @description The servers of each OpenCode version that are the bot's own, and stopping those of the version not in use: after
 * a move between the versions they stay up (a plain restart leaves them, a hot reload too), 300 MB and more each. A server
 * the bot cannot prove its own is never stopped.
 *
 * OpenCode 2: the `server.json` of each store. OpenCode 1: the `.server` record of each named login, and the server at
 * `OPENCODE_URL` when proven (`findOwnOpenCodeServer`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { profileServerRecordFileName, readProfileServerRecord } from '../adapters/openCodeProfileServer';
import { checkIsProcessIdentityCurrent, findOwnOpenCodeServer, stopOwnOpenCodeProcess, type ExternalProcessIdentity } from '../installManager';
import { readOpenCodeV2ServerRecord } from '../openCodeV2/openCodeV2Server';
import { getOpenCodeV2Store, getOpenCodeV2StoresRoot } from '../openCodeV2/storePaths';
import { getCaughtErrnoCode, getErrnoCode } from '../utils/errnoCode';
import { getOpenCodeV1ProfilesRoot } from '../utils/openCodeProfiles';

export type OpenCodeVersion = 1 | 2;

/** A server process of the bot; the start token tells it from a later process with the same pid. */
export type OwnServer = ExternalProcessIdentity;

export interface OwnServersOfVersion {
  own: OwnServer[];
  /** OpenCode 1 only: a server answers at `OPENCODE_URL` and is not proven the bot's, so the screen names it. */
  unprovenEndpoint: string | null;
}

export interface LeftoverServers {
  stopped: OwnServer[];
  /** Proven the bot's, and still running after SIGKILL or not allowed to be signalled. */
  failed: OwnServer[];
  unprovenEndpoint: string | null;
}

/** @description The running servers of `version` that are the bot's. */
export async function listOwnServers(dataDirectory: string, version: OpenCodeVersion): Promise<OwnServersOfVersion> {
  if (version === 2) {
    const records = readRecords(getOpenCodeV2StoresRoot(dataDirectory), (storeName) =>
      readOpenCodeV2ServerRecord(getOpenCodeV2Store(dataDirectory, storeName).recordFile));
    return { own: getRunningServers(records), unprovenEndpoint: null };
  }
  const profilesRoot = getOpenCodeV1ProfilesRoot(dataDirectory);
  const records = readRecords(profilesRoot, (id) => readProfileServerRecord(path.join(profilesRoot, id, profileServerRecordFileName)));
  const { own, unprovenEndpoint } = await findOwnOpenCodeServer();
  return { own: getRunningServers(own === null ? records : [...records, own]), unprovenEndpoint };
}

/**
 * @description Stop the bot's servers of the version that does not run. `recorded`: servers of that version the caller knows as
 * the bot's from before (a trial server, those listed before a restart, when this process could still prove them).
 */
export async function stopLeftoverServers(dataDirectory: string, runningVersion: OpenCodeVersion, recorded: readonly OwnServer[] = []): Promise<LeftoverServers> {
  const { own, unprovenEndpoint } = await listOwnServers(dataDirectory, runningVersion === 1 ? 2 : 1);
  const { stopped, failed } = await stopOwnServers([...own, ...recorded]);
  return { stopped, failed, unprovenEndpoint };
}

/** @description Stop servers proven the bot's; one already gone is neither stopped nor failed. */
export async function stopOwnServers(servers: readonly OwnServer[]): Promise<{ stopped: OwnServer[]; failed: OwnServer[] }> {
  const stopped: OwnServer[] = [];
  const failed: OwnServer[] = [];
  await Promise.all(getRunningServers(servers).map(async (server) => {
    try {
      await stopOwnOpenCodeProcess(server);
      stopped.push(server);
    } catch (error) {
      console.warn(`[OpenCode] the server (pid ${server.pid}) could not be stopped:`, error instanceof Error ? error.message : error);
      failed.push(server);
    }
  }));
  return { stopped, failed };
}

/** Each running process once, as `{ pid, startToken }` alone: the value is saved. */
function getRunningServers(servers: readonly OwnServer[]): OwnServer[] {
  const byPid = new Map<number, OwnServer>();
  for (const { pid, startToken } of servers) {
    if (checkIsProcessIdentityCurrent({ pid, startToken })) byPid.set(pid, { pid, startToken });
  }
  return [...byPid.values()];
}

/** The server record of every folder in `root`; a folder that cannot be read is logged and left alone. */
function readRecords(root: string, readRecord: (name: string) => OwnServer | null): OwnServer[] {
  let names: string[];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') return [];
    throw error;
  }
  return names.flatMap((name) => {
    try {
      const record = readRecord(name);
      return record === null ? [] : [record];
    } catch (error) {
      console.warn(`[OpenCode] the server record of ${name} cannot be read:`, getCaughtErrnoCode(error));
      return [];
    }
  });
}
