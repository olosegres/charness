/**
 * @description What a caller asks of a session: a compaction with its own instruction, and the session's settings for every
 * compaction. An instruction is stored under the id of the compaction it was sent for and reaches that one alone; whatever
 * stops it is an error the caller gets.
 */

import type { JsonValue, PluginContext, RpcCallContext, RpcHandler } from './openCodeApi';
import type { CompactInput, SessionInput, SetSessionFlagsInput } from './rpc';
import { getFlagsKey, getGivenTwiceKey, getInstructionKey } from './sessionState';

const conflictErrorTag = 'Session.CompactionConflictError';
const notFoundErrorTag = 'Session.NotFoundError';

function checkHasTag(error: unknown, tag: string): boolean {
  return Reflect.get(Object(error), '_tag') === tag;
}

/** @description The declared error for a session that is unknown, deleted or of another folder; `null` for one of this instance's. */
async function getSessionError(context: PluginContext, call: RpcCallContext, sessionId: string): Promise<object | null> {
  try {
    const session = await context.session.get({ sessionID: sessionId });
    const { directory } = session.location;
    return directory === context.location.directory ? null : call.error('sessionNotHere', `the session is in ${directory}`, { directory });
  } catch (error) {
    if (checkHasTag(error, notFoundErrorTag)) return call.error('sessionNotFound', 'the server has no such session', {});
    throw error;
  }
}

export function createCompactHandler(context: PluginContext): RpcHandler<CompactInput> {
  return async ({ sessionID, id, instruction }, call) => {
    const key = getInstructionKey(sessionID, id);
    let storedInstruction: JsonValue | undefined;
    let isStoredHere = false;
    /**
     * Undoes only what this call stored: the same id may wait already, with the instruction an earlier call gave it. Gone by
     * now, it was taken by the compaction or dropped with it, and the earlier one must not come back.
     */
    const takeBack = async () => {
      if (!isStoredHere) return;
      const currentInstruction = await context.storage.get(key);
      if (currentInstruction !== instruction) return;
      if (storedInstruction === undefined) await context.storage.remove(key);
      else await context.storage.set(key, storedInstruction);
    };
    try {
      const sessionError = await getSessionError(context, call, sessionID);
      if (sessionError) return sessionError;
      storedInstruction = await context.storage.get(key);
      if (instruction !== undefined && instruction !== storedInstruction) {
        await context.storage.set(key, instruction);
        isStoredHere = true;
      }
      const admitted = await context.session.compact({ sessionID, id });
      if (admitted.id === id) return admitted;
      // This id is neither waiting nor run (the server looks for it first), so nothing under it is of use.
      await context.storage.remove(key);
      return call.error('anotherCompactionPending', 'another compaction of the session is pending', { id: admitted.id });
    } catch (error) {
      await takeBack();
      // An instruction stored before this call stays: the compaction has started and is about to take it.
      if (checkHasTag(error, conflictErrorTag)) return call.error('alreadyStarted', 'this compaction has run already', {});
      const message = error instanceof Error ? error.message : 'the server refused the compaction';
      return call.error('compactionRefused', message, { message });
    }
  };
}

export function createSetSessionFlagsHandler(context: PluginContext): RpcHandler<SetSessionFlagsInput> {
  return async ({ sessionID, selfReviewOff }, call) => {
    const sessionError = await getSessionError(context, call, sessionID);
    if (sessionError) return sessionError;
    await context.storage.set(getFlagsKey(sessionID), { selfReviewOff });
    return {};
  };
}

/** @description The note of a skill that reached the session twice after a compaction, given once. */
export function createTakeSkillsGivenTwiceNoteHandler(context: PluginContext): RpcHandler<SessionInput> {
  return async ({ sessionID }, call) => {
    const sessionError = await getSessionError(context, call, sessionID);
    if (sessionError) return sessionError;
    const key = getGivenTwiceKey(sessionID);
    const note = await context.storage.get(key);
    if (note !== undefined) await context.storage.remove(key);
    return { note: note ?? null };
  };
}
