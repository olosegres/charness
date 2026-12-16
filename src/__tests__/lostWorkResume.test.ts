/**
 * @description The lost-work note's resume (`utils/lostWorkResume.ts`) through the real `postToSession`: the record stays in the state while
 * the post waits for its account's slot in the wake queue (a restart then still finds it — review of S2, critical 1), and is taken only at
 * the write, the note built from it then; a hold for an armed limit wait, a write that fails, a post that fails before its write, and a
 * record another prompt told meanwhile. Where `bot.ts` wires it: `coldWakeCallers.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { postToSession, type PostToSessionDeps } from '../postToSession';
import { resumeConversationWithLostWorkNote } from '../utils/lostWorkResume';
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
}

function createWorld(record: LostWorkRecord | undefined): World {
  return { record, written: [], slotAsked: 0, handOutSlot: () => {}, isLimitWaitArmed: false, isEnsureFailing: false, forwardError: null, warnings: [] };
}

/** `postToSession`'s ports as the lost-work post builds them: a bot post (its wake waits for the slot), its write taking the record. */
function startResume(world: World): Promise<boolean> {
  const slot = new Promise<void>((resolve) => { world.handOutSlot = resolve; });
  return resumeConversationWithLostWorkNote({
    getRecord: () => world.record,
    clearRecord: async () => { world.record = undefined; },
    saveRecord: async (record) => { world.record = record; },
    buildNote: (record) => `[lost work: ${record.backgroundTasks.map((task) => task.taskId).join(', ')}]`,
    post: (note, takeNoteForWrite) => {
      const deps: PostToSessionDeps = {
        holdForLimitResume: () => world.isLimitWaitArmed,
        awaitWakeSlot: async () => {
          world.slotAsked += 1;
          if (world.slotAsked === 1) await slot;
        },
        checkBusy: () => false,
        ensureSession: async () => (world.isEnsureFailing ? { ok: false, reason: 'start-failed' } : { ok: true, isFresh: false }),
        forwardPrompt: async () => {
          const toWrite = await takeNoteForWrite();
          if (world.forwardError) throw world.forwardError;
          if (toWrite !== null) world.written.push(toWrite);
        },
        now: () => 0,
        sleep: async () => {},
      };
      return postToSession(deps, conversationKey, note);
    },
    warn: (line) => { world.warnings.push(line); },
  });
}

async function letPendingWorkRun(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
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
  });
});
