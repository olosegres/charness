import type { PostToSessionResult } from '../postToSession';
import { mergeLostWorkRecords, type LostWorkRecord } from './lostWork';

/**
 * @description The bot resumes a conversation whose process ended with the agent's own work pending (`lostWork.ts`), with the lost-work note as
 * its prompt. The post may wait a long time before its write — for the conversation's account's slot in the wake queue
 * (`accountLoad/wakeQueue.ts`), for a busy turn —, so the record stays in `state.json` until the note is written: a restart meanwhile
 * still finds it. And it is TOLD once: another prompt may carry it meanwhile (a person never waits), so the post goes on only while the
 * record is still there and no prompt carries it right now (`checkIsStillDue` — read before each ensure, each limit hold and the write:
 * no ensure, hold or write for a note already told); a limit hold keeps the note as the record is THEN; the write takes the record and
 * writes the note built from it then, so a loss merged in while the post waited is told too. While the resume runs it is marked in flight
 * in `state.json`, and the mark goes whatever the outcome: a boot redoes only a resume a restart cut short ({@link planLostWorkResumesAtBoot}),
 * never one that ended — a failed one leaves the note to the next prompt, as the topic's edited line says.
 */

/**
 * @name LostWorkNotePost
 * @description What the post needs from the resume: whether the note is still to be told (`checkIsStillDue`), the note as the record is now
 * (`readNote`, what a limit hold keeps) and the write's take of it (`takeNoteForWrite`: the record off the store, the note to write;
 * `null` when it was told meanwhile — nothing to write).
 */
export interface LostWorkNotePost {
  checkIsStillDue: () => boolean;
  readNote: () => string;
  takeNoteForWrite: () => Promise<string | null>;
}

/**
 * @name LostWorkResumePorts
 * @description The record's store, whether a prompt that carries the note is on its way to the agent right now (`checkIsNoteInFlight`:
 * its forward read the record and its write has not settled), the persisted mark of this resume in flight (`setResumeInFlight`), the
 * note's wording, the session post and the log.
 */
export interface LostWorkResumePorts {
  getRecord: () => LostWorkRecord | undefined;
  clearRecord: () => Promise<void>;
  saveRecord: (record: LostWorkRecord) => Promise<void>;
  checkIsNoteInFlight: () => boolean;
  setResumeInFlight: (isInFlight: boolean) => Promise<void>;
  buildNote: (record: LostWorkRecord) => string;
  post: (notePost: LostWorkNotePost) => Promise<PostToSessionResult>;
  warn: (line: string) => void;
}

/**
 * @description Resume the conversation with its lost-work note ({@link LostWorkResumePorts}). `true` when it was told — by this post, by a
 * prompt held for an armed limit wait (the record goes with it), or by another prompt meanwhile (`no-longer-due`) — or there was nothing
 * to tell; `false` when the post failed: the record is put back (merged with any loss recorded meanwhile) and the note rides the next prompt.
 */
export async function resumeConversationWithLostWorkNote(ports: LostWorkResumePorts): Promise<boolean> {
  const record = ports.getRecord();
  if (!record) return true;
  await ports.setResumeInFlight(true);
  try {
    return await postLostWorkNote(ports, record);
  } finally {
    await ports.setResumeInFlight(false);
  }
}

/** The post of {@link resumeConversationWithLostWorkNote}, for the `record` there is now. */
async function postLostWorkNote(ports: LostWorkResumePorts, record: LostWorkRecord): Promise<boolean> {
  const taken: { record: LostWorkRecord | null } = { record: null };
  const held: { record: LostWorkRecord | null } = { record: null };
  const checkIsStillDue = (): boolean => ports.getRecord() !== undefined && !ports.checkIsNoteInFlight();
  const posted = await ports.post({
    checkIsStillDue,
    readNote: () => {
      const current = ports.getRecord() ?? record;
      held.record = current;
      return ports.buildNote(current);
    },
    takeNoteForWrite: async () => {
      const current = ports.getRecord();
      if (!current || !checkIsStillDue()) return null;
      taken.record = current;
      await ports.clearRecord();
      return ports.buildNote(current);
    },
  });
  if (posted.ok) {
    // Held: the held prompt carries the note as the record was at the hold. A loss merged in since stays for the next prompt.
    if (posted.isHeld && ports.getRecord() === held.record) await ports.clearRecord();
    return true;
  }
  if (posted.reason === 'no-longer-due') return true;
  ports.warn(`the resume failed (${posted.reason === 'forward-failed' ? posted.error : posted.reason}); the note rides the next prompt`);
  // Taken for a write that failed: put back. Never taken (the post failed before its write): it is still there.
  if (taken.record !== null) await ports.saveRecord(mergeLostWorkRecords(ports.getRecord(), taken.record));
  return false;
}

/**
 * @name LostWorkBootInput
 * @description The conversations whose resume is marked in flight in `state.json`, whether each still has its record, and whether this
 * process already runs a resume of it (started since the boot — a process found dead —, which ends its own mark).
 */
export interface LostWorkBootInput<TKey> {
  markedKeys: readonly TKey[];
  checkHasRecord: (key: TKey) => boolean;
  checkIsRunning: (key: TKey) => boolean;
}

/**
 * @description At boot: the resumes a restart cut short — marked in flight, their record still there — are done again (`redo`); a mark
 * whose record is gone was told meanwhile and is dropped (`drop`); a resume this process runs already is left to it.
 */
export function planLostWorkResumesAtBoot<TKey>(input: LostWorkBootInput<TKey>): { redo: TKey[]; drop: TKey[] } {
  const redo: TKey[] = [];
  const drop: TKey[] = [];
  for (const key of input.markedKeys) {
    if (input.checkIsRunning(key)) continue;
    if (input.checkHasRecord(key)) redo.push(key);
    else drop.push(key);
  }
  return { redo, drop };
}
