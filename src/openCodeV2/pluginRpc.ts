/**
 * @description What the bot asks the Charness plugin of its OpenCode 2 servers (`opencodePlugin/rpc.ts`), each call at the
 * session's folder, and what its refusals mean. A server loads a folder's plugins with the folder's first request, so the first
 * call there may find none (measured on 2.5.1): {@link retryOpenCodeV2PluginCall} asks again for a while.
 *
 * Every call throws for an error it does not read: whether the server did the work is not known then.
 */

import { setTimeout as wait } from 'node:timers/promises';
import { charnessRpcId, type CompactInput, type PingResult, type SetSessionFlagsInput } from '../opencodePlugin/rpc';
import { checkIsRecord } from '../utils/checkIsRecord';
import { readOpenCodeSkillsGivenTwiceNote, type OpenCodeSkillsGivenTwiceNote } from '../utils/openCodeSkillsGivenTwiceNote';
import { OpenCodeV2HttpError, type OpenCodeV2Client } from './client';
import type { OpenCodeV2TurnClearance } from './turnGuard';

/** How long a call waits for the folder's plugin, and how often it looks. */
export interface OpenCodeV2PluginRetry {
  budgetMs: number;
  delayMs: number;
}

export const defaultOpenCodeV2PluginRetry: OpenCodeV2PluginRetry = { budgetMs: 5_000, delayMs: 250 };

/** The refusals of `compact` that are final: the plugin's own, and input it does not take. */
const finalCompactRefusals: readonly unknown[] = ['compactionRefused', 'sessionNotFound', 'sessionNotHere', 'rpc.invalid_input'];

/** What `compact` answered. */
export type OpenCodeV2CompactAnswer =
  | { kind: 'admitted' }
  /** Another compaction of the session waits: it runs without this one's instruction. */
  | { kind: 'anotherPending'; id: string }
  /** This very id has run already, or runs now. */
  | { kind: 'alreadyStarted' }
  | { kind: 'refused'; reason: string };

/** @description Did the call find no plugin at the folder (not loaded yet, or a build without the method)? */
export function checkIsOpenCodeV2PluginMissing(error: unknown): boolean {
  return error instanceof OpenCodeV2HttpError && (error.body.type === 'rpc.unavailable' || error.body.type === 'rpc.method_not_found');
}

/** @description `call`, made again while it finds no plugin, for `retry.budgetMs`; then its error is thrown. */
export async function retryOpenCodeV2PluginCall<TResult>(call: () => Promise<TResult>, retry: OpenCodeV2PluginRetry): Promise<TResult> {
  const deadline = Date.now() + retry.budgetMs;
  const attempt = async (): Promise<TResult> => {
    try {
      return await call();
    } catch (error) {
      if (!checkIsOpenCodeV2PluginMissing(error) || Date.now() + retry.delayMs > deadline) throw error;
      await wait(retry.delayMs);
      return attempt();
    }
  };
  return attempt();
}

export function pingOpenCodeV2Plugin(client: OpenCodeV2Client, directory: string): Promise<PingResult> {
  return client.callRpc<PingResult>(charnessRpcId, 'ping', directory, {}, { isRepeatSafe: true });
}

/** @description Ask for a compaction under `input.id`; the same id sent again is the same compaction, and starts one that waits. */
export async function requestOpenCodeV2Compaction(
  client: OpenCodeV2Client,
  directory: string,
  input: CompactInput,
  _clearance: OpenCodeV2TurnClearance,
): Promise<OpenCodeV2CompactAnswer> {
  try {
    await client.callRpc(charnessRpcId, 'compact', directory, input, { isRepeatSafe: true });
    return { kind: 'admitted' };
  } catch (error) {
    if (!(error instanceof OpenCodeV2HttpError)) throw error;
    const { type, data } = error.body;
    if (type === 'alreadyStarted') return { kind: 'alreadyStarted' };
    if (type === 'anotherCompactionPending' && checkIsRecord(data) && typeof data.id === 'string') return { kind: 'anotherPending', id: data.id };
    // A folder that is gone answers 404 before any plugin is asked.
    if (finalCompactRefusals.includes(type) || error.status === 404) return { kind: 'refused', reason: error.serverMessage };
    throw error;
  }
}

/** @description What every compaction of the session (and of its sub-agents) goes by from now on. */
export async function setOpenCodeV2SessionFlags(client: OpenCodeV2Client, directory: string, input: SetSessionFlagsInput): Promise<void> {
  await client.callRpc(charnessRpcId, 'setSessionFlags', directory, input, { isRepeatSafe: true });
}

/** @description Make `selection` the server's default web search provider, for every folder and after restarts. */
export async function setOpenCodeV2WebSearchDefault(client: OpenCodeV2Client, directory: string, selection: string | false): Promise<void> {
  await client.callRpc(charnessRpcId, 'setWebSearchDefault', directory, { selection }, { isRepeatSafe: true });
}

/** @description The note of a skill a compaction gave the session twice; the plugin gives it once, so it is not asked twice. */
export async function takeOpenCodeV2SkillsGivenTwiceNote(client: OpenCodeV2Client, directory: string, sessionId: string): Promise<OpenCodeSkillsGivenTwiceNote | null> {
  const output = await client.callRpc<{ note: unknown }>(charnessRpcId, 'takeSkillsGivenTwiceNote', directory, { sessionID: sessionId });
  return readOpenCodeSkillsGivenTwiceNote(output?.note);
}
