/**
 * @description One OpenCode 2 compaction from the request to its end (`openCodeV2/compaction.ts`), over fake ports: what is
 * sent and when, what each end means, and what a restarted bot makes of the compaction it saved. The adapter's side of it
 * (events, replies, the topic): `openCodeV2CompactionAdapter.test.ts`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import {
  OpenCodeV2Compaction,
  type OpenCodeV2CompactionOutcome,
  type OpenCodeV2CompactionPorts,
  type OpenCodeV2CompactionSendAnswer,
  type OpenCodeV2CompactionView,
  type OpenCodeV2SavedCompaction,
} from '../openCodeV2/compaction';
import { OpenCodeV2HttpError } from '../openCodeV2/client';

const nowhere: OpenCodeV2CompactionView = { message: null, isInInbox: false, isSessionActive: false };
/** What the server writes for every interrupt, its own shutdown included. */
const aborted = { type: 'aborted', message: 'Compaction cancelled' };
const waiting: OpenCodeV2CompactionView = { message: null, isInInbox: true, isSessionActive: false };

function getMessageView(status: string, isSessionActive: boolean, errorMessage?: string): OpenCodeV2CompactionView {
  return { message: { status, error: errorMessage === undefined ? null : { type: 'provider.unknown', message: errorMessage } }, isInInbox: false, isSessionActive };
}

function createFake(deadlineMs?: number) {
  const fake = {
    sent: [] as Array<{ id: string; instruction: string | undefined }>,
    /** What the next calls answer, in order; an `Error` is thrown; with none left a call is admitted. */
    answers: [] as Array<OpenCodeV2CompactionSendAnswer | Error>,
    views: new Map<string, OpenCodeV2CompactionView>(),
    saved: null as OpenCodeV2SavedCompaction | null,
    abandoned: [] as string[],
    outcomes: [] as OpenCodeV2CompactionOutcome[],
    idCount: 0,
    /** How long a read of the server takes. */
    readDelayMs: 0,
  };
  const ports: OpenCodeV2CompactionPorts = {
    async send(id, instruction) {
      fake.sent.push({ id, instruction });
      const answer = fake.answers.shift() ?? { kind: 'admitted' };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    read: async (id) => {
      if (fake.readDelayMs > 0) await wait(fake.readDelayMs);
      return fake.views.get(id) ?? nowhere;
    },
    save: (saved) => {
      fake.saved = saved;
    },
    abandon: (id) => fake.abandoned.push(id),
    createId: () => `msg_${++fake.idCount}`,
    getRetryDelayMs: () => 1,
  };
  const compaction = new OpenCodeV2Compaction(ports, deadlineMs);
  const follow = (outcome: Promise<OpenCodeV2CompactionOutcome>) => void outcome.then((value) => fake.outcomes.push(value));
  return { fake, compaction, follow, getSentIds: () => fake.sent.map((call) => call.id) };
}

/** Long enough for a retry of 1 ms and every answer of the fake ports. */
const settle = () => wait(20);

describe('OpenCode 2 compaction: the request', () => {
  it('saves the compaction, sends it with its instruction, and is done at its end', async () => {
    const { fake, compaction, follow } = createFake();
    follow(compaction.request('ses_1', 'keep the plan'));
    await settle();
    assert.deepEqual(fake.sent, [{ id: 'msg_1', instruction: 'keep the plan' }]);
    assert.equal(fake.saved?.id, 'msg_1');
    assert.equal(compaction.checkIsPending(), true);
    compaction.noteStarted('msg_1');
    assert.equal(compaction.noteEnded(), true);
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'done' }]);
    assert.equal(fake.saved, null);
    assert.equal(compaction.checkIsPending(), false);
  });

  it('waits while the server\'s own compaction runs, then sends and reports one «done»', async () => {
    const { fake, compaction, follow } = createFake();
    compaction.noteStarted(null);
    follow(compaction.request('ses_1', 'keep the plan'));
    await settle();
    assert.equal(fake.sent.length, 0);
    assert.equal(compaction.noteEnded(), false, 'the end of the server\'s own is not ours');
    await settle();
    assert.deepEqual(fake.sent, [{ id: 'msg_1', instruction: 'keep the plan' }]);
    assert.deepEqual(fake.outcomes, []);
    compaction.noteStarted('msg_1');
    compaction.noteEnded();
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'done' }]);
  });

  it('of a signed-out account ends at once, is asked for no more and leaves nothing at the server', async () => {
    const { fake, compaction, follow, getSentIds } = createFake();
    fake.answers.push({ kind: 'signedOut', provider: 'openai' });
    follow(compaction.request('ses_1', undefined));
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'signedOut', provider: 'openai' }]);
    assert.deepEqual(getSentIds(), ['msg_1']);
    assert.deepEqual(fake.abandoned, ['msg_1']);
    assert.equal(fake.saved, null);
  });

  it('ends too when the account is found signed out as the one it waits behind is to be started', async () => {
    const { fake, compaction, follow, getSentIds } = createFake();
    fake.answers.push({ kind: 'anotherPending', id: 'msg_other' }, { kind: 'signedOut', provider: 'openai' });
    fake.views.set('msg_other', waiting);
    follow(compaction.request('ses_1', undefined));
    await settle();
    assert.deepEqual(getSentIds(), ['msg_1', 'msg_other']);
    assert.deepEqual(fake.outcomes, [{ kind: 'signedOut', provider: 'openai' }]);
    assert.deepEqual(fake.abandoned, ['msg_1']);
  });

  it('awaits another pending compaction, then sends ours', async () => {
    const { fake, compaction, follow, getSentIds } = createFake();
    fake.answers.push({ kind: 'anotherPending', id: 'msg_other' });
    fake.views.set('msg_other', getMessageView('running', true));
    follow(compaction.request('ses_1', 'keep the plan'));
    await settle();
    assert.deepEqual(getSentIds(), ['msg_1']);
    compaction.noteStarted('msg_other');
    assert.equal(compaction.noteEnded(), false);
    await settle();
    assert.deepEqual(getSentIds(), ['msg_1', 'msg_1']);
    assert.equal(fake.sent[1].instruction, 'keep the plan');
    assert.deepEqual(fake.outcomes, []);
  });

  it('starts another pending compaction that waits with nothing to start it, without touching its instruction', async () => {
    const { fake, compaction, follow } = createFake();
    fake.answers.push({ kind: 'anotherPending', id: 'msg_other' });
    fake.views.set('msg_other', waiting);
    follow(compaction.request('ses_1', 'keep the plan'));
    await settle();
    assert.deepEqual(fake.sent.slice(1), [{ id: 'msg_other', instruction: undefined }]);
  });

  it('is done at once when its id has run already (an answer lost on the way)', async () => {
    const { fake, compaction, follow } = createFake();
    fake.answers.push(new Error('socket hang up'), { kind: 'alreadyStarted' });
    fake.views.set('msg_1', getMessageView('completed', false));
    follow(compaction.request('ses_1', undefined));
    await settle();
    assert.deepEqual(fake.sent.map((call) => call.id), ['msg_1', 'msg_1']);
    assert.deepEqual(fake.outcomes, [{ kind: 'done' }]);
  });

  it('reports a refusal once, and asks no more', async () => {
    const { fake, compaction, follow } = createFake();
    fake.answers.push({ kind: 'refused', reason: 'the model is not available' });
    follow(compaction.request('ses_1', undefined));
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'failed', reason: 'the model is not available' }]);
    assert.equal(fake.sent.length, 1);
    assert.equal(fake.saved, null);
  });

  it('says the plugin is missing when no plugin answers', async () => {
    const { fake, compaction, follow } = createFake();
    fake.answers.push(new OpenCodeV2HttpError('POST', '/api/rpc/charness/compact', 400, 'RpcError', 'unavailable', { type: 'rpc.unavailable' }));
    follow(compaction.request('ses_1', undefined));
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'pluginMissing' }]);
    assert.equal(fake.sent.length, 1);
  });
});

describe('OpenCode 2 compaction: a failure', () => {
  it('asks again under a new id twice, then reports one failure', async () => {
    const { fake, compaction, follow, getSentIds } = createFake();
    follow(compaction.request('ses_1', 'keep the plan'));
    await settle();
    for (const id of ['msg_1', 'msg_2']) {
      compaction.noteStarted(id);
      compaction.noteFailed(id, { type: 'provider.unknown', message: 'overloaded' });
      await settle();
    }
    assert.deepEqual(getSentIds(), ['msg_1', 'msg_2', 'msg_3']);
    assert.deepEqual(fake.sent.map((call) => call.instruction), ['keep the plan', 'keep the plan', 'keep the plan']);
    assert.deepEqual(fake.outcomes, []);
    compaction.noteStarted('msg_3');
    compaction.noteFailed('msg_3', { type: 'provider.unknown', message: 'overloaded' });
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'failed', reason: 'overloaded' }]);
    assert.equal(fake.sent.length, 3);
  });

  it('does not ask again for a compaction the person stopped', async () => {
    const { fake, compaction, follow } = createFake();
    follow(compaction.request('ses_1', undefined));
    await settle();
    compaction.noteStarted('msg_1');
    compaction.noteInterrupted();
    assert.equal(fake.saved?.isStopAsked, true, 'a bot that restarts now still knows who stopped it');
    compaction.noteFailed('msg_1', aborted);
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'stopped' }]);
    assert.equal(fake.sent.length, 1);
  });

  it('asks again for a compaction its server aborted by itself, as one that is stopped politely does', async () => {
    const { fake, compaction, follow, getSentIds } = createFake();
    follow(compaction.request('ses_1', 'keep the plan'));
    await settle();
    compaction.noteStarted('msg_1');
    compaction.noteFailed('msg_1', aborted);
    await settle();
    assert.deepEqual(fake.outcomes, []);
    assert.deepEqual(getSentIds(), ['msg_1', 'msg_2']);
    compaction.noteStarted('msg_2');
    compaction.noteEnded();
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'done' }]);
  });

  it('a stop of the turn a compaction waits behind is no stop of the compaction that starts after it', async () => {
    const { fake, compaction, follow, getSentIds } = createFake();
    follow(compaction.request('ses_1', undefined));
    await settle();
    compaction.noteInterrupted();
    // The turn is over, and the compaction still waits: asked for again, which starts it.
    fake.views.set('msg_1', waiting);
    compaction.noteTurnEnded();
    await settle();
    assert.deepEqual(getSentIds(), ['msg_1', 'msg_1']);
    assert.notEqual(fake.saved?.isStopAsked, true);
    compaction.noteStarted('msg_1');
    compaction.noteFailed('msg_1', aborted);
    await settle();
    assert.deepEqual(getSentIds(), ['msg_1', 'msg_1', 'msg_2']);
    assert.deepEqual(fake.outcomes, []);
  });

  it('ends at once with the reason when the call is refused for good', async () => {
    const { fake, compaction, follow } = createFake();
    fake.answers.push(new OpenCodeV2HttpError('POST', '/api/session/ses_1/model', 400, 'InvalidRequestError', 'no such model', {}));
    follow(compaction.request('ses_1', undefined));
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'failed', reason: 'no such model' }]);
    assert.equal(fake.sent.length, 1);
    assert.equal(fake.saved, null);
  });

  it('asks again after an error the plugin itself gives', async () => {
    const { fake, compaction, follow } = createFake();
    fake.answers.push(new OpenCodeV2HttpError('POST', '/api/rpc/charness/compact', 400, 'RpcError', 'broken', { type: 'rpc.internal' }));
    follow(compaction.request('ses_1', undefined));
    await settle();
    assert.equal(fake.sent.length, 2);
    assert.deepEqual(fake.outcomes, []);
  });

  it('tells at once that the server has nothing to compact: asked again it says the same', async () => {
    const { fake, compaction, follow } = createFake();
    follow(compaction.request('ses_1', undefined));
    await settle();
    compaction.noteStarted('msg_1');
    compaction.noteFailed('msg_1', { type: 'compaction.unavailable', message: 'Nothing to compact yet' });
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'failed', reason: 'Nothing to compact yet' }]);
    assert.equal(fake.sent.length, 1);
  });

  it('takes the failure of another compaction as no failure of ours', async () => {
    const { fake, compaction, follow } = createFake();
    follow(compaction.request('ses_1', 'keep the plan'));
    await settle();
    compaction.noteStarted(null);
    compaction.noteFailed(null, { type: 'unknown', message: 'could not read the conversation' });
    assert.equal(compaction.takeOwnTurnFailure(), false, 'the turn\'s failure is told to the topic');
    await settle();
    assert.deepEqual(fake.outcomes, []);
    assert.equal(compaction.checkIsPending(), true);
  });

  it('claims the failure of the turn its own compaction failed in, once, and no later turn\'s', async () => {
    const { compaction, follow } = createFake();
    follow(compaction.request('ses_1', undefined));
    await settle();
    compaction.noteFailed('msg_1', null);
    assert.equal(compaction.takeOwnTurnFailure(), true);
    assert.equal(compaction.takeOwnTurnFailure(), false);
    await settle();
    compaction.noteFailed('msg_2', null);
    compaction.noteTurnProgress();
    assert.equal(compaction.takeOwnTurnFailure(), false, 'the turn went on: what fails it later is its own');
  });
});

describe('OpenCode 2 compaction: a session that is left, and no end at all', () => {
  it('gives up the compaction of a session that is left, and takes it off the server', async () => {
    const { fake, compaction, follow } = createFake();
    follow(compaction.request('ses_1', undefined));
    await settle();
    compaction.stop();
    assert.equal(fake.saved, null, 'forgotten at once: a restart right after takes up nothing');
    assert.deepEqual(fake.abandoned, ['msg_1']);
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'stopped' }]);
  });

  it('is put off when the server is gone for good: kept saved, and taken up later with its full time', async () => {
    const { fake, compaction, follow, getSentIds } = createFake(60);
    follow(compaction.request('ses_1', 'keep the plan'));
    await settle();
    compaction.release();
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'postponed' }]);
    assert.deepEqual(fake.abandoned, []);
    const kept = fake.saved;
    assert.equal(kept?.id, 'msg_1');

    // Longer than its time later.
    await wait(80);
    const later = createFake(60);
    if (kept) later.follow(later.compaction.resume(kept));
    await settle();
    assert.deepEqual(later.fake.outcomes, []);
    assert.deepEqual(later.getSentIds(), ['msg_1']);
    assert.deepEqual(getSentIds(), ['msg_1']);
  });

  it('is put off, not «not finished», when the server goes while its time is up', async () => {
    const { fake, compaction, follow } = createFake(30);
    fake.readDelayMs = 40;
    follow(compaction.request('ses_1', undefined));
    await wait(50);
    compaction.release();
    await wait(60);
    assert.deepEqual(fake.outcomes, [{ kind: 'postponed' }]);
    assert.equal(fake.saved?.id, 'msg_1');
  });

  it('is «not finished» after its time, once; a later end is still the bot\'s and reports nothing', async () => {
    const { fake, compaction, follow } = createFake(30);
    follow(compaction.request('ses_1', undefined));
    await settle();
    compaction.noteStarted('msg_1');
    assert.deepEqual(fake.outcomes, []);
    await wait(40);
    assert.deepEqual(fake.outcomes, [{ kind: 'notFinished' }]);
    assert.equal(compaction.noteEnded(), true);
    await settle();
    assert.equal(fake.outcomes.length, 1);
  });

  it('is done at its time when the server holds it as completed', async () => {
    const { fake, compaction, follow } = createFake(30);
    follow(compaction.request('ses_1', undefined));
    await settle();
    fake.views.set('msg_1', getMessageView('completed', false));
    await wait(40);
    assert.deepEqual(fake.outcomes, [{ kind: 'done' }]);
  });
});

describe('OpenCode 2 compaction: taken up from the saved record', () => {
  const saved: OpenCodeV2SavedCompaction = { sessionId: 'ses_1', id: 'msg_saved', instruction: 'keep the plan', attempt: 0 };

  async function takeUp(view: OpenCodeV2CompactionView, overrides: Partial<OpenCodeV2SavedCompaction> = {}) {
    const fake = createFake();
    fake.fake.views.set('msg_saved', view);
    fake.follow(fake.compaction.resume({ ...saved, ...overrides }));
    await settle();
    return fake;
  }

  it('completed: done, nothing sent', async () => {
    const { fake } = await takeUp(getMessageView('completed', false));
    assert.deepEqual(fake.outcomes, [{ kind: 'done' }]);
    assert.equal(fake.sent.length, 0);
  });

  it('failed: asked again under a new id', async () => {
    const { fake, getSentIds } = await takeUp(getMessageView('failed', false, 'overloaded'));
    assert.deepEqual(getSentIds(), ['msg_1']);
    assert.equal(fake.saved?.attempt, 1);
  });

  it('aborted, and the person had asked for the stop before the bot restarted: stopped', async () => {
    const view: OpenCodeV2CompactionView = { message: { status: 'failed', error: aborted }, isInInbox: false, isSessionActive: false };
    const { fake } = await takeUp(view, { isStopAsked: true });
    assert.deepEqual(fake.outcomes, [{ kind: 'stopped' }]);
    assert.equal(fake.sent.length, 0);
  });

  it('failed with no attempt left: one failure', async () => {
    const { fake } = await takeUp(getMessageView('failed', false, 'overloaded'), { attempt: 2 });
    assert.deepEqual(fake.outcomes, [{ kind: 'failed', reason: 'overloaded' }]);
    assert.equal(fake.sent.length, 0);
  });

  it('running in an active session: waited for, then done at its end', async () => {
    const { fake, compaction } = await takeUp(getMessageView('running', true));
    assert.equal(fake.sent.length, 0);
    // The end names no compaction and no start was seen: the server is asked.
    fake.views.set('msg_saved', getMessageView('completed', false));
    compaction.noteEnded();
    await settle();
    assert.deepEqual(fake.outcomes, [{ kind: 'done' }]);
  });

  it('running in no active session: it died with its server, and is asked again under a new id', async () => {
    const { fake, getSentIds } = await takeUp(getMessageView('running', false));
    assert.deepEqual(getSentIds(), ['msg_1']);
    assert.equal(fake.sent[0].instruction, 'keep the plan');
  });

  it('waiting in the inbox of an idle session: the same id again, which starts it', async () => {
    const { getSentIds } = await takeUp(waiting);
    assert.deepEqual(getSentIds(), ['msg_saved']);
  });

  it('waiting in the inbox behind a turn: left to start by itself', async () => {
    const { getSentIds } = await takeUp({ ...waiting, isSessionActive: true });
    assert.deepEqual(getSentIds(), []);
  });

  it('nowhere on the server: the same id again', async () => {
    const { getSentIds } = await takeUp(nowhere);
    assert.deepEqual(getSentIds(), ['msg_saved']);
  });

  it('looks again when the server does not answer', async () => {
    let failures = 2;
    const sent: string[] = [];
    const outcomes: OpenCodeV2CompactionOutcome[] = [];
    const compaction = new OpenCodeV2Compaction({
      send: async (id) => {
        sent.push(id);
        return { kind: 'admitted' };
      },
      read: async () => {
        if (failures-- > 0) throw new Error('no answer');
        return getMessageView('completed', false);
      },
      save: () => {},
      abandon: () => {},
      createId: () => 'msg_new',
      getRetryDelayMs: () => 1,
    });
    void compaction.resume(saved).then((outcome) => outcomes.push(outcome));
    await settle();
    assert.deepEqual(outcomes, [{ kind: 'done' }]);
    assert.equal(sent.length, 0);
  });
});
