/**
 * @description The servers of each OpenCode version that are the bot's own, and stopping those of the version not in use: after
 * a move between the versions they stay up (a plain restart leaves them, a hot reload too), 300 MB and more each. A server
 * the bot cannot prove its own is never stopped.
 *
 * OpenCode 2: the `server.json` of each store. OpenCode 1: the `.server` record of each named login, and the server at
 * `OPENCODE_URL` when proven (`findOwnOpenCodeServer`).
 *
 * A data folder another running instance holds is refused: a script or a test with that bot's `DATA_DIR` would stop its servers.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { profileServerRecordFileName, readProfileServerRecord } from '../adapters/openCodeProfileServer';
import { checkIsProcessIdentityCurrent, findOwnOpenCodeServer, stopOwnOpenCodeProcess, type ExternalProcessIdentity } from '../installManager';
import { readOpenCodeV2ServerRecord } from '../openCodeV2/openCodeV2Server';
import { getOpenCodeV2Store, getOpenCodeV2StoresRoot } from '../openCodeV2/storePaths';
import { checkIsDataDirHeldByOtherInstance } from '../instanceLock';
import { getCaughtErrnoCode, getErrnoCode } from '../utils/errnoCode';
import { getOpenCodeV1ProfilesRoot } from '../utils/openCodeProfiles';

export type OpenCodeVersion = 1 | 2;

/** A server process of the bot; the start token tells it from a later process with the same pid. */
export type OwnServer = ExternalProcessIdentity;

export interface OwnServersOfVersion {
  own: OwnServer[];
  /** OpenCode 1 only: something holds `OPENCODE_URL` and is not proven the bot's, so the screen names it. */
  unprovenEndpoint: string | null;
  /** Server records that cannot be read, as paths in the data folder: their servers may still run, so the screen names them. */
  unreadRecords: string[];
}

export interface LeftoverServers {
  stopped: OwnServer[];
  /** Proven the bot's, and still running after SIGKILL or not allowed to be signalled. */
  failed: OwnServer[];
  unprovenEndpoint: string | null;
  unreadRecords: string[];
}

/** @description The running servers of `version` that are the bot's. */
export async function listOwnServers(dataDirectory: string, version: OpenCodeVersion): Promise<OwnServersOfVersion> {
  assertDataDirectoryNotHeld(dataDirectory);
  if (version === 2) {
    const { records, unreadRecords } = readRecords(dataDirectory, getOpenCodeV2StoresRoot(dataDirectory),
      (storeName) => getOpenCodeV2Store(dataDirectory, storeName).recordFile, readOpenCodeV2ServerRecord);
    return { own: getRunningServers(records), unprovenEndpoint: null, unreadRecords };
  }
  const profilesRoot = getOpenCodeV1ProfilesRoot(dataDirectory);
  const { records, unreadRecords } = readRecords(dataDirectory, profilesRoot,
    (id) => path.join(profilesRoot, id, profileServerRecordFileName), readProfileServerRecord);
  const { own, unprovenEndpoint } = await findOwnOpenCodeServer();
  return { own: getRunningServers(own === null ? records : [...records, own]), unprovenEndpoint, unreadRecords };
}

/**
 * @description Stop the bot's servers of the version that does not run. `recorded`: servers of that version the caller knows as
 * the bot's from before (a trial server, those listed before a restart, when this process could still prove them).
 */
export async function stopLeftoverServers(dataDirectory: string, runningVersion: OpenCodeVersion, recorded: readonly OwnServer[] = []): Promise<LeftoverServers> {
  const { own, unprovenEndpoint, unreadRecords } = await listOwnServers(dataDirectory, runningVersion === 1 ? 2 : 1);
  const { stopped, failed } = await stopOwnServers(dataDirectory, [...own, ...recorded]);
  return { stopped, failed, unprovenEndpoint, unreadRecords };
}

/** @description Stop servers proven the bot's; one already gone is neither stopped nor failed. */
export async function stopOwnServers(dataDirectory: string, servers: readonly OwnServer[]): Promise<{ stopped: OwnServer[]; failed: OwnServer[] }> {
  assertDataDirectoryNotHeld(dataDirectory);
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

function assertDataDirectoryNotHeld(dataDirectory: string): void {
  if (checkIsDataDirHeldByOtherInstance(dataDirectory)) {
    throw new Error(`[OpenCode] ${dataDirectory} belongs to another running instance (its instance.lock): its servers are left alone`);
  }
}

/** The server record of every folder in `root`; a folder that has one that cannot be read is told apart from one with none. */
function readRecords(
  dataDirectory: string,
  root: string,
  getRecordFile: (name: string) => string,
  readRecord: (recordFile: string) => OwnServer | null,
): { records: OwnServer[]; unreadRecords: string[] } {
  const records: OwnServer[] = [];
  const unreadRecords: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') return { records, unreadRecords };
    throw error;
  }
  const addUnread = (recordFile: string, reason: string) => {
    const relativePath = path.relative(dataDirectory, recordFile);
    console.warn(`[OpenCode] the server record ${relativePath} cannot be read: ${reason}`);
    unreadRecords.push(relativePath);
  };
  for (const name of names) {
    const recordFile = getRecordFile(name);
    try {
      const record = readRecord(recordFile);
      if (record !== null) records.push(record);
      // The readers answer `null` for a missing file and for a damaged one alike.
      else if (fs.existsSync(recordFile)) addUnread(recordFile, 'it is not a record');
    } catch (error) {
      addUnread(recordFile, getCaughtErrnoCode(error));
    }
  }
  return { records, unreadRecords };
}
