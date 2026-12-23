/**
 * @description What a caller asks of a session: a compaction with its own instruction, and the session's settings for every
 * compaction. An instruction is stored under the id of the compaction it was sent for and reaches that one alone; whatever
 * stops it is an error the caller gets.
 */

import type { PluginContext, RpcCallContext, RpcHandler } from './openCodeApi';
import type { CompactInput, SessionInput, SetSessionFlagsInput } from './rpc';
import { getFlagsKey, getGivenTwiceKey, getInstructionKey } from './sessionState';

const conflictErrorTag = 'Session.CompactionConflictError';

/** @description The declared error for a session of another folder, or `null` for one of this instance's. */
async function getFolderError(context: PluginContext, call: RpcCallContext, sessionId: string): Promise<object | null> {
  const session = await context.session.get({ sessionID: sessionId });
  const { directory } = session.location;
  return directory === context.location.directory ? null : call.error('sessionNotHere', `the session is in ${directory}`, { directory });
}

export function createCompactHandler(context: PluginContext): RpcHandler<CompactInput> {
  return async ({ sessionID, id, instruction }, call) => {
    const key = getInstructionKey(sessionID, id);
    let isStoredBefore = false;
    try {
      const folderError = await getFolderError(context, call, sessionID);
      if (folderError) return folderError;
      const storedInstruction = await context.storage.get(key);
      isStoredBefore = storedInstruction !== undefined;
      if (instruction !== undefined && instruction !== storedInstruction) await context.storage.set(key, instruction);
      const admitted = await context.session.compact({ sessionID, id });
      if (admitted.id === id) return admitted;
      await context.storage.remove(key);
      return call.error('anotherCompactionPending', 'another compaction of the session is pending', { id: admitted.id });
    } catch (error) {
      if (Reflect.get(Object(error), '_tag') === conflictErrorTag) {
        // Stored before this call: the compaction has started and is about to take it. Else it did, or never had one.
        if (!isStoredBefore) await context.storage.remove(key);
        return call.error('alreadyStarted', 'this compaction has run already', {});
      }
      await context.storage.remove(key);
      const message = error instanceof Error ? error.message : 'the server refused the compaction';
      return call.error('compactionRefused', message, { message });
    }
  };
}

export function createSetSessionFlagsHandler(context: PluginContext): RpcHandler<SetSessionFlagsInput> {
  return async ({ sessionID, selfReviewOff }, call) => {
    const folderError = await getFolderError(context, call, sessionID);
    if (folderError) return folderError;
    await context.storage.set(getFlagsKey(sessionID), { selfReviewOff });
    return {};
  };
}

/** @description The note of a skill that reached the session twice after a compaction, given once. */
export function createTakeSkillsGivenTwiceNoteHandler(context: PluginContext): RpcHandler<SessionInput> {
  return async ({ sessionID }, call) => {
    const folderError = await getFolderError(context, call, sessionID);
    if (folderError) return folderError;
    const key = getGivenTwiceKey(sessionID);
    const note = await context.storage.get(key);
    if (note !== undefined) await context.storage.remove(key);
    return { note: note ?? null };
  };
}
