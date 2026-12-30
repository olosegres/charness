import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { createKeptPromptDelivery, type KeptPromptDeliveryPorts, type KeptPromptStart } from '../openCodeKeptPrompts';
import type { PostToSessionResult } from '../postToSession';
import type { ScheduleRecord } from '../scheduler/types';
import type { KeptPromptWrite, OpenCodeHeldPrompt } from '../utils/limitHeldPrompts';

const topic = makeTelegramKey(-1001111111111, 11);

const job: ScheduleRecord = {
  id: 'job-1',
  threadKey: '-1001111111111:11',
  name: 'daily',
  prompt: 'check the logs',
  spec: { kind: 'cron', cronExpr: '0 9 * * *' },
  createdBy: 'agent',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  nextRunAt: null,
};

interface World {
  log: string[];
  hasConversation: boolean;
  start: KeptPromptStart;
  /** What a write does: it lands (`onDelivered`) or not, and how the call ends. */
  deliverPerson: (write: KeptPromptWrite) => Promise<'forwarded' | 'noSession' | 'held'>;
  post: (write: KeptPromptWrite) => Promise<PostToSessionResult>;
  openRequests: Array<{ id: string; prompt?: string }>;
  /** Whether the agent has what an earlier hand-over posted. */
  checkIsPosted: () => Promise<boolean>;
}

function createWorld() {
  const world: World = {
    log: [],
    hasConversation: true,
    start: { isUp: true },
    deliverPerson: async (write) => { write.onDelivered(); return 'forwarded'; },
    post: async (write) => { write.onDelivered(); return { ok: true, isHeld: false }; },
    openRequests: [],
    checkIsPosted: async () => false,
  };
  const ports: KeptPromptDeliveryPorts = {
    checkHasConversation: () => world.hasConversation,
    startSession: async (_key, isPerson) => {
      world.log.push(`start:${isPerson ? 'person' : 'bot'}`);
      return world.start;
    },
    deliverPersonPrompt: async (_key, prompt, write) => {
      world.log.push(`person:${prompt.text}:${write.sentAtMs ?? 'now'}`);
      return world.deliverPerson(write);
    },
    settleRequest: async (_key, requestId, outcome) => { world.log.push(`settle:${requestId ?? 'none'}:${outcome}`); },
    tellNoSession: async () => { world.log.push('no session'); },
    postRun: async (_key, run, write) => {
      world.log.push(`run:${run.job.id}`);
      return world.post(write);
    },
    post: async (_key, text, { isPerson, onForwarded }, write) => {
      world.log.push(`post:${isPerson ? 'person' : 'bot'}:${text}`);
      const posted = await world.post(write);
      if (posted.ok && !posted.isHeld) await onForwarded();
      return posted;
    },
    listOpenRequests: () => world.openRequests,
    trackTurn: async (_key, requestId, turn) => { world.log.push(`track:${requestId}:${JSON.stringify(turn)}`); },
    getAgentLabel: () => 'OpenCode',
    notePosted: async () => {},
    settleIfPosted: (_key, posted) => {
      world.log.push(`asked:${posted.messageId}`);
      return world.checkIsPosted();
    },
  };
  const deliver = createKeptPromptDelivery(ports);
  let deliveredCount = 0;
  return {
    world,
    deliver: (prompt: Partial<OpenCodeHeldPrompt>) => deliver(topic, { id: '1', kind: 'person', text: 'hello', ...prompt }, () => { deliveredCount += 1; }),
    getDeliveredCount: () => deliveredCount,
  };
}

/** What stays, and what the topic is told of it. */
async function getOutcome(delivery: ReturnType<ReturnType<typeof createWorld>['deliver']>): Promise<string | undefined> {
  const outcome = await delivery;
  return outcome.isOver ? 'over' : outcome.getText?.();
}

describe('a kept message of a person', () => {
  it('brings the agent up, is written with the time it was sent, and its request is watched', async () => {
    const { world, deliver, getDeliveredCount } = createWorld();
    assert.equal(await getOutcome(deliver({ requestId: 'r1', sentAtMs: 5 })), 'over');
    assert.deepEqual(world.log, ['start:person', 'person:hello:5', 'settle:r1:forwarded']);
    assert.equal(getDeliveredCount(), 1);
  });

  it('is answered «no agent» once the conversation is gone, and its request closes', async () => {
    const { world, deliver, getDeliveredCount } = createWorld();
    world.hasConversation = false;
    assert.equal(await getOutcome(deliver({ requestId: 'r1' })), 'over');
    assert.deepEqual(world.log, ['settle:r1:noSession', 'no session']);
    assert.equal(getDeliveredCount(), 0);
  });

  it('stays when the agent does not come up, and the topic is told both', async () => {
    const { world, deliver } = createWorld();
    world.start = { isUp: false, isHopeless: false, text: 'OpenCode did not start.' };
    assert.equal(await getOutcome(deliver({ requestId: 'r1' })), 'OpenCode did not start.\nYour message is kept.');
    assert.deepEqual(world.log, ['start:person']);
  });

  it('stays when its write fails', async () => {
    const { world, deliver } = createWorld();
    world.deliverPerson = () => Promise.reject(new Error('connection refused'));
    assert.equal(await getOutcome(deliver({ requestId: 'r1' })), 'OpenCode: connection refused\nYour message is kept.');
    assert.deepEqual(world.log.filter((line) => line.startsWith('settle')), []);
  });

  it('stays without a word when it is held again, or a command holds the conversation', async () => {
    const { world, deliver } = createWorld();
    for (const outcome of ['held', 'noSession'] as const) {
      world.deliverPerson = () => Promise.resolve(outcome);
      assert.deepEqual(await deliver({ requestId: 'r1' }), { isOver: false });
    }
    assert.deepEqual(world.log.filter((line) => line.startsWith('settle')), []);
  });

  it('is over once it landed, whatever fails after that', async () => {
    const { world, deliver, getDeliveredCount } = createWorld();
    world.deliverPerson = async (write) => { write.onDelivered(); throw new Error('the save failed'); };
    assert.equal(await getOutcome(deliver({})), 'over');
    assert.equal(getDeliveredCount(), 1);
  });
});

describe('a kept prompt of the bot', () => {
  it('a scheduled run is posted as a fire of its job', async () => {
    const { world, deliver } = createWorld();
    assert.equal(await getOutcome(deliver({ kind: 'scheduler', text: 'full text', run: { job, prompt: job.prompt } })), 'over');
    assert.deepEqual(world.log, ['start:bot', 'run:job-1']);
  });

  it('one whose job was removed meanwhile is over, and nobody is told', async () => {
    const { world, deliver } = createWorld();
    world.post = () => Promise.resolve({ ok: false, reason: 'no-longer-due' });
    assert.equal(await getOutcome(deliver({ kind: 'scheduler', run: { job, prompt: job.prompt } })), 'over');
  });

  it('one that names a request is watched as its scheduled run, the scheduler’s own request as its prompt', async () => {
    const { world, deliver } = createWorld();
    world.openRequests = [{ id: 'own', prompt: 'header+run' }, { id: 'ridden', prompt: 'a person' }];
    await deliver({ kind: 'scheduler', text: 'header+run', requestId: 'own' });
    await deliver({ kind: 'scheduler', text: 'header2+run', requestId: 'ridden' });
    assert.deepEqual(world.log.filter((line) => line.startsWith('track')), [
      'track:own:{"isRequestPrompt":true,"isScheduledRun":true}',
      'track:ridden:{"isRequestPrompt":false,"isScheduledRun":true}',
    ]);
  });

  it('a request’s prompt is posted in a person’s word while the request is open, and not at all once it closed', async () => {
    const { world, deliver } = createWorld();
    world.openRequests = [{ id: 'r1' }];
    assert.equal(await getOutcome(deliver({ kind: 'request', text: 'do it', requestId: 'r1' })), 'over');
    world.openRequests = [{ id: 'r2' }];
    assert.equal(await getOutcome(deliver({ kind: 'request', text: 'do it', requestId: 'r1' })), 'over');
    assert.deepEqual(world.log.filter((line) => !line.startsWith('start')), ['post:person:do it', 'track:r1:{"isRequestPrompt":true}']);
  });

  it('a comment goes to its request, to the newest open one when that closed, and into the conversation when none is open', async () => {
    const { world, deliver } = createWorld();
    world.openRequests = [{ id: 'r1' }, { id: 'r2' }];
    await deliver({ kind: 'update', text: 'a', requestId: 'r1' });
    await deliver({ kind: 'update', text: 'b', requestId: 'gone' });
    world.openRequests = [];
    await deliver({ kind: 'update', text: 'c', requestId: 'r1' });
    const turn = '{"isRequestPrompt":false,"isPersonInput":true}';
    assert.deepEqual(world.log.filter((line) => !line.startsWith('start')), ['post:person:a', `track:r1:${turn}`, 'post:person:b', `track:r2:${turn}`, 'post:person:c']);
  });

  it('stays when the write fails or it is held again, and is over once another queue took it', async () => {
    const { world, deliver, getDeliveredCount } = createWorld();
    world.post = () => Promise.resolve({ ok: false, reason: 'forward-failed', error: 'connection refused' });
    assert.equal(await getOutcome(deliver({ kind: 'prompt' })), 'OpenCode: connection refused');
    world.post = () => Promise.resolve({ ok: true, isHeld: true });
    assert.deepEqual(await deliver({ kind: 'prompt' }), { isOver: false });
    world.post = async (write) => { write.onDelivered(); return { ok: true, isHeld: true }; };
    assert.equal(await getOutcome(deliver({ kind: 'prompt' })), 'over');
    assert.equal(getDeliveredCount(), 1);
  });

  it('has the agent up in the word of whoever is behind it', async () => {
    const { world, deliver } = createWorld();
    world.openRequests = [{ id: 'r1' }];
    for (const kind of ['update', 'request', 'scheduler', 'prompt', 'lostWork'] as const) await deliver({ kind, requestId: 'r1' });
    assert.deepEqual(world.log.filter((line) => line.startsWith('start')), ['start:person', 'start:person', 'start:bot', 'start:bot', 'start:bot']);
  });

  it('says why it stays when its agent went away after the start and does not come back', async () => {
    const { world, deliver } = createWorld();
    world.post = () => Promise.resolve({ ok: false, reason: 'start-failed' });
    assert.equal(await getOutcome(deliver({ kind: 'prompt' })), 'OpenCode: the agent did not start');
  });

  it('stays without a word in a topic the bot must not touch now', async () => {
    const { world, deliver } = createWorld();
    world.post = () => Promise.resolve({ ok: false, reason: 'not-served' });
    assert.deepEqual(await deliver({ kind: 'prompt' }), { isOver: false });
    world.start = { isUp: false, isHopeless: false, text: '' };
    assert.deepEqual(await deliver({ kind: 'person' }), { isOver: false });
  });

  it('waits for a start that fails, and is over in a topic that has no agent to start', async () => {
    const { world, deliver } = createWorld();
    world.start = { isUp: false, isHopeless: false, text: 'OpenCode did not start.' };
    assert.equal(await getOutcome(deliver({ kind: 'lostWork' })), 'OpenCode did not start.');
    world.start = { isUp: false, isHopeless: true, text: 'Bind a folder first.' };
    assert.equal(await getOutcome(deliver({ kind: 'lostWork' })), 'over');
    assert.deepEqual(world.log, ['start:bot', 'start:bot']);
  });
});

describe('a kept prompt that was posted when the bot stopped', () => {
  const posted = { sessionId: 'ses_1', messageId: 'msg_1', carried: [] };

  it('is not written again when the agent has it, and its request is watched', async () => {
    const { world, deliver, getDeliveredCount } = createWorld();
    world.checkIsPosted = async () => true;
    world.openRequests = [{ id: 'r2' }];
    assert.equal(await getOutcome(deliver({ requestId: 'r1', posted })), 'over');
    assert.equal(await getOutcome(deliver({ kind: 'request', requestId: 'r2', posted })), 'over');
    assert.deepEqual(world.log, ['start:person', 'asked:msg_1', 'settle:r1:forwarded', 'start:person', 'asked:msg_1', 'track:r2:{"isRequestPrompt":true}']);
    assert.equal(getDeliveredCount(), 2);
  });

  it('is written when the agent does not have it', async () => {
    const { world, deliver } = createWorld();
    assert.equal(await getOutcome(deliver({ posted })), 'over');
    assert.deepEqual(world.log, ['start:person', 'asked:msg_1', 'person:hello:now', 'settle:none:forwarded']);
  });

  it('stays, and is not written, while the agent does not say', async () => {
    const { world, deliver, getDeliveredCount } = createWorld();
    world.checkIsPosted = () => Promise.reject(new Error('timed out'));
    assert.equal(await getOutcome(deliver({ posted })), 'OpenCode: timed out\nYour message is kept.');
    assert.deepEqual([world.log, getDeliveredCount()], [['start:person', 'asked:msg_1'], 0]);
  });
});
