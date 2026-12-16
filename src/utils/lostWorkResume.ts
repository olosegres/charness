import type { PostToSessionResult } from '../postToSession';
import { mergeLostWorkRecords, type LostWorkRecord } from './lostWork';

/**
 * @description The bot resumes a conversation whose process ended with the agent's own work pending (`lostWork.ts`), with the lost-work note as
 * its prompt. The post may wait a long time before its write — for the conversation's account's slot in the wake queue
 * (`accountLoad/wakeQueue.ts`), for a busy turn —, so the record stays in `state.json` until the note is written: a restart meanwhile
 * still finds it, and the note rides the next prompt. It is taken at the write itself (the forward would otherwise carry it a second
 * time) and the note is built from it then, so a loss merged in while the post waited is told too; a record another prompt told
 * meanwhile leaves nothing to write.
 */

/**
 * @name LostWorkResumePorts
 * @description The record's store, the note's wording and the session post. `post` posts `note` (what a hold for an armed limit wait keeps)
 * and calls `takeNoteForWrite` right before its write: it takes the record off the store and resolves the note to write, `null` when no
 * record is left (nothing to write).
 */
export interface LostWorkResumePorts {
  getRecord: () => LostWorkRecord | undefined;
  clearRecord: () => Promise<void>;
  saveRecord: (record: LostWorkRecord) => Promise<void>;
  buildNote: (record: LostWorkRecord) => string;
  post: (note: string, takeNoteForWrite: () => Promise<string | null>) => Promise<PostToSessionResult>;
  warn: (line: string) => void;
}

/**
 * @description Resume the conversation with its lost-work note ({@link LostWorkResumePorts}); `false` when the post failed — the record is
 * put back (merged with any loss recorded meanwhile) and the note rides the next prompt. A note held for an armed limit wait is carried by
 * the held prompt, so its record goes then. Nothing to tell: `true`.
 */
export async function resumeConversationWithLostWorkNote(ports: LostWorkResumePorts): Promise<boolean> {
  const record = ports.getRecord();
  if (!record) return true;
  const taken: { record: LostWorkRecord | null } = { record: null };
  const takeNoteForWrite = async (): Promise<string | null> => {
    const current = ports.getRecord();
    if (!current) return null;
    taken.record = current;
    await ports.clearRecord();
    return ports.buildNote(current);
  };
  const posted = await ports.post(ports.buildNote(record), takeNoteForWrite);
  if (posted.ok) {
    if (posted.isHeld) await ports.clearRecord();
    return true;
  }
  ports.warn(`the resume failed (${posted.reason === 'forward-failed' ? posted.error : posted.reason}); the note rides the next prompt`);
  // Taken for a write that failed: put back. Never taken (the post failed before its write): it is still there.
  if (taken.record !== null) await ports.saveRecord(mergeLostWorkRecords(ports.getRecord(), taken.record));
  return false;
}
