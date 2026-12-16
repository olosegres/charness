/**
 * @description The lost-work note's resume (`utils/lostWorkResume.ts`) through the real `postToSession`: the record stays in the state while
 * the post waits for its account's slot in the wake queue (a restart then still finds it — review of S2, critical 1), and is taken only at
 * the write, the note built from it then; a hold for an armed limit wait (the note as the record is at the hold), a write that fails, a
 * post that fails before its write, and a record another prompt told meanwhile or carries right now — on the write path, on the hold
 * path and while the post waits for a busy turn (no second ensure): told once (mini-review of S2 rework 1, critical 1). The resume is marked
 * in flight while it runs and the mark goes whatever its outcome, so the boot redoes only a resume a restart cut short — never one that
 * failed (mini-review of S2 rework 2, critical 1: `planLostWorkResumesAtBoot`). Where `bot.ts` wires it: `coldWakeCallers.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { postToSession, type PostToSessionDeps } from '../postToSession';
import { planLostWorkResumesAtBoot, resumeConversationWithLostWorkNote } from '../utils/lostWorkResume';
import { mergeLostWorkRecords, type LostWorkRecord } from '../utils/lostWork';

const conversationKey = 'jira:PROJ:PROJ-1';

function createRecord(taskId: string, lostAt: number): LostWorkRecord {
  return { backgroundTasks: [{ taskId, description: `task ${taskId}` }], scheduledJobCount: 0, hasUnreadTaskResult: false, wasTurnInFlight: false, reason: 'holdExpired', lostAt };
}

/** The bot's side: the persisted record, what was written, the slot the post waits for and how its steps go. */
interface World {
  record: LostWorkRecord | undefined;
  written: string[];
  slotAsked: number;
  handOutSlot: () => void;
  isLimitWaitArmed: boolean;
  isEnsureFailing: boolean;
  forwardError: Error | null;
  warnings: string[];
  /** What a limit hold kept, and how often a session was ensured. */
  held: string[];
  ensures: number;
  /** The session runs a turn the post waits for; `onTurnEnd` runs as it ends (the person's turn that told the record). */
  isBusy: boolean;
  onTurnEnd: (() => void) | null;
  /** A person's prompt that carries the note is on its way (its forward read the record, its write not settled). */
  isNoteInFlight: boolean;
  /** The persisted mark that this resume is in flight (a restart before it ends redoes it at boot). */
  isResumeMarked: boolean;
  /** The post throws instead of answering (a bug in a port): the mark goes all the same. */
  postError: Error | null;
}

function createWorld(record: LostWorkRecord | undefined): World {
  return {
    record, written: [], slotAsked: 0, handOutSlot: () => {}, isLimitWaitArmed: false, isEnsureFailing: false, forwardError: null, warnings: [],
    held: [], ensures: 0, isBusy: false, onTurnEnd: null, isNoteInFlight: false, isResumeMarked: false, postError: null,
  };
}

/** `postToSession`'s ports as the lost-work post builds them: a bot post (its wake waits for the slot), its write taking the record. */
function startResume(world: World): Promise<boolean> {
  const slot = new Promise<void>((resolve) => { world.handOutSlot = resolve; });
  return resumeConversationWithLostWorkNote({
    getRecord: () => world.record,
    clearRecord: async () => { world.record = undefined; },
    saveRecord: async (record) => { world.record = record; },
    checkIsNoteInFlight: () => world.isNoteInFlight,
    setResumeInFlight: async (isInFlight) => { world.isResumeMarked = isInFlight; },
    buildNote: (record) => `[lost work: ${record.backgroundTasks.map((task) => task.taskId).join(', ')}]`,
    post: (notePost) => {
      if (world.postError) return Promise.reject(world.postError);
      const deps: PostToSessionDeps = {
        // As `createLostWorkPostDeps`: a hold keeps the note as the record is at the hold.
        holdForLimitResume: () => {
          if (world.isLimitWaitArmed) world.held.push(notePost.readNote());
          return world.isLimitWaitArmed;
        },
        awaitWakeSlot: async () => {
          world.slotAsked += 1;
          if (world.slotAsked === 1) await slot;
        },
        checkBusy: () => world.isBusy,
        ensureSession: async () => {
          world.ensures += 1;
          return world.isEnsureFailing ? { ok: false, reason: 'start-failed' } : { ok: true, isFresh: false };
        },
        forwardPrompt: async () => {
          const toWrite = await notePost.takeNoteForWrite();
          if (world.forwardError) throw world.forwardError;
          if (toWrite !== null) world.written.push(toWrite);
        },
        now: () => 0,
        sleep: async () => {
          world.isBusy = false;
          world.onTurnEnd?.();
        },
      };
      return postToSession(deps, conversationKey, notePost.readNote(), undefined, { checkIsStillDue: notePost.checkIsStillDue });
    },
    warn: (line) => { world.warnings.push(line); },
  });
}

async function letPendingWorkRun(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

/** What the boot does with the world's mark: the one conversation redone, dropped or left. */
function planBoot(world: World, isRunning = false): { redo: string[]; drop: string[] } {
  return planLostWorkResumesAtBoot({
    markedKeys: world.isResumeMarked ? [conversationKey] : [],
    checkHasRecord: () => world.record !== undefined,
    checkIsRunning: () => isRunning,
  });
}

describe('utils/lostWorkResume', () => {
  it('the record stays in the state while the post waits for its slot; at the write it is taken and the note built from it then, a loss merged meanwhile included', async () => {
    const world = createWorld(createRecord('t1', 1));
    const resuming = startResume(world);
    await letPendingWorkRun();
    assert.equal(world.slotAsked, 1, 'the post waits for its account\'s slot');
    assert.ok(world.record, 'still in the state: a restart now keeps the note for the next prompt');
    assert.deepEqual(world.written, []);
    world.record = mergeLostWorkRecords(world.record, createRecord('t2', 2));
    world.handOutSlot();
    assert.equal(await resuming, true);
    assert.deepEqual(world.written, ['[lost work: t1, t2]'], 'written once, with the loss merged while it waited');
    assert.equal(world.record, undefined, 'taken at the write: the forward does not carry it a second time');
  });

  it('a record a person\'s prompt told while the post waited for its slot, and a limit wait armed since (that turn hit the limit): nothing is held, nothing written — told once (mini-review of S2 rework 1, critical 1)', async () => {
    const world = createWorld(createRecord('t1', 1));
    const resuming = startResume(world);
    await letPendingWorkRun();
    world.record = undefined;
    world.isLimitWaitArmed = true;
    world.handOutSlot();
    assert.equal(await resuming, true, 'told: no failure, no warning');
    assert.deepEqual(world.held, [], 'the stale note is not held for the reset');
    assert.deepEqual(world.written, []);
    assert.deepEqual(world.warnings, []);
  });

  it('a record told while the post waited for a busy turn (a person\'s turn on a per-turn conversation): no second ensure, no resume of a stopped process for nothing', async () => {
    const world = createWorld(createRecord('t1', 1));
    world.isBusy = true;
    world.onTurnEnd = () => { world.record = undefined; };
    const resuming = startResume(world);
    await letPendingWorkRun();
    world.handOutSlot();
    assert.equal(await resuming, true);
    assert.equal(world.ensures, 1, 'the ensure before the wait only');
    assert.deepEqual(world.written, []);
  });

  it('a record another prompt told while the post waited leaves nothing to write', async () => {
    const world = createWorld(createRecord('t1', 1));
    const resuming = startResume(world);
    await letPendingWorkRun();
    world.record = undefined;
    world.handOutSlot();
    assert.equal(await resuming, true);
    assert.deepEqual(world.written, []);
  });

  it('held for an armed limit wait: the held prompt carries the note, so the record goes', async () => {
    const world = createWorld(createRecord('t1', 1));
    world.isLimitWaitArmed = true;
    assert.equal(await startResume(world), true);
    assert.equal(world.slotAsked, 0, 'held before any slot');
    assert.equal(world.record, undefined);
  });

  it('held after its slot: the note held is the record as it is at the hold, a loss merged while it waited included', async () => {
    const world = createWorld(createRecord('t1', 1));
    const resuming = startResume(world);
    await letPendingWorkRun();
    world.record = mergeLostWorkRecords(world.record, createRecord('t2', 2));
    world.isLimitWaitArmed = true;
    world.handOutSlot();
    assert.equal(await resuming, true);
    assert.deepEqual(world.held, ['[lost work: t1, t2]']);
    assert.equal(world.record, undefined, 'the held prompt carries it');
  });

  it('a person\'s prompt carrying the note is on its way when the post\'s slot comes: nothing written, the record left to that prompt', async () => {
    const world = createWorld(createRecord('t1', 1));
    const resuming = startResume(world);
    await letPendingWorkRun();
    world.isNoteInFlight = true;
    world.handOutSlot();
    assert.equal(await resuming, true);
    assert.deepEqual(world.written, []);
    assert.ok(world.record, 'the carrying prompt clears it once delivered');
  });

  it('a write that fails puts the record back (merged with a loss recorded meanwhile): the note rides the next prompt', async () => {
    const world = createWorld(createRecord('t1', 1));
    world.forwardError = new Error('stdin closed');
    const resuming = startResume(world);
    await letPendingWorkRun();
    world.handOutSlot();
    assert.equal(await resuming, false);
    assert.deepEqual(world.record?.backgroundTasks.map((task) => task.taskId), ['t1']);
    assert.ok(world.warnings.some((line) => line.includes('stdin closed')));
  });

  it('a post that fails before its write (no session) leaves the record as it is', async () => {
    const world = createWorld(createRecord('t1', 1));
    world.isEnsureFailing = true;
    const resuming = startResume(world);
    await letPendingWorkRun();
    world.handOutSlot();
    assert.equal(await resuming, false);
    assert.deepEqual(world.record?.backgroundTasks.map((task) => task.taskId), ['t1']);
    assert.deepEqual(world.written, []);
  });

  it('nothing to tell: nothing posted', async () => {
    const world = createWorld(undefined);
    assert.equal(await startResume(world), true);
    assert.equal(world.slotAsked, 0);
    assert.equal(world.isResumeMarked, false);
  });

  it('the resume is marked in flight while it waits for its slot — a restart now redoes it at boot — and the mark goes once it told the note', async () => {
    const world = createWorld(createRecord('t1', 1));
    const resuming = startResume(world);
    await letPendingWorkRun();
    assert.equal(world.isResumeMarked, true);
    assert.deepEqual(planBoot(world), { redo: [conversationKey], drop: [] }, 'cut short by a restart here: redone');
    world.handOutSlot();
    assert.equal(await resuming, true);
    assert.equal(world.isResumeMarked, false);
  });

  it('a resume that FAILED leaves no mark: the boot does not redo it — the note rides the next prompt, as the edited topic line says (mini-review of S2 rework 2, critical 1)', async () => {
    const world = createWorld(createRecord('t1', 1));
    world.isEnsureFailing = true;
    const resuming = startResume(world);
    await letPendingWorkRun();
    world.handOutSlot();
    assert.equal(await resuming, false);
    assert.ok(world.record, 'the record stays for the next prompt');
    assert.equal(world.isResumeMarked, false);
    assert.deepEqual(planBoot(world), { redo: [], drop: [] }, 'no resume at the next boot: no cooldown bypassed, no slot spent');
  });

  it('every other end leaves no mark either: a failed write, a note told meanwhile, a hold for a limit wait, a post that throws', async () => {
    const failedWrite = createWorld(createRecord('t1', 1));
    failedWrite.forwardError = new Error('stdin closed');
    const writing = startResume(failedWrite);
    await letPendingWorkRun();
    failedWrite.handOutSlot();
    assert.equal(await writing, false);
    assert.equal(failedWrite.isResumeMarked, false, 'a failed write');
    const toldMeanwhile = createWorld(createRecord('t1', 1));
    toldMeanwhile.isNoteInFlight = true;
    const telling = startResume(toldMeanwhile);
    await letPendingWorkRun();
    toldMeanwhile.handOutSlot();
    assert.equal(await telling, true);
    assert.equal(toldMeanwhile.isResumeMarked, false, 'no longer due');
    const held = createWorld(createRecord('t1', 1));
    held.isLimitWaitArmed = true;
    assert.equal(await startResume(held), true);
    assert.equal(held.isResumeMarked, false, 'held: the held prompt carries the note');
    const throwing = createWorld(createRecord('t1', 1));
    throwing.postError = new Error('port bug');
    await assert.rejects(startResume(throwing), /port bug/);
    assert.equal(throwing.isResumeMarked, false, 'a post that throws');
  });

  it('the boot: a mark with its record is redone, a mark whose record is gone (told meanwhile) is dropped, a resume this process runs already is left to it', () => {
    const marked = ['topic-a', 'topic-b', 'topic-c'];
    const records = new Set(['topic-a', 'topic-c']);
    const plan = planLostWorkResumesAtBoot({
      markedKeys: marked,
      checkHasRecord: (key) => records.has(key),
      // A process found dead at boot was resumed before the boot pass: that resume clears its own mark.
      checkIsRunning: (key) => key === 'topic-c',
    });
    assert.deepEqual(plan, { redo: ['topic-a'], drop: ['topic-b'] });
  });
});
