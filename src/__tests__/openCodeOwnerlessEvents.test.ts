/**
 * @description Events of a session no topic is known to hold (TGC-127), on the OpenCode 1 adapter: a sub-agent's whose parent the
 * restarted bot has not learnt, a conversation's that is not back yet, somebody else's. None is shown in a topic it does not belong
 * to, and none whose topic turns up is lost. The whole way, with a real restart: `openCodeRestartE2e.test.ts`; the same on OpenCode 2:
 * `openCodeV2FormRequests.test.ts` and `openCodeV2Questions.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { maxOwnerlessEvents } from '../openCodeOwnerlessEvents';
import { keyToString, type SessionKey } from '../sessionKey';
import type { OpenCodePendingQuestion } from '../types';
import type { AgentTextPosition } from '../utils/shownAnswers';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';

const folder = '/work/shared';
const firstKey = makeTelegramKey(-1001111111111, 1);
const laterKey = makeTelegramKey(-1001111111111, 2);
const firstId = 'ses_first';
const laterId = 'ses_later';
const childId = 'ses_child';
const grandchildId = 'ses_grandchild';
const question = { question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }] };

let adapter: OpenCodeAdapter;
/** What the topics were given, in order: `<thread> <kind> <what>`. */
let told: string[];
let requests: string[];
/** The sessions the server has, each with its parent. */
let parents: Map<string, string | null>;
let openQuestions: Array<Record<string, unknown>>;
let openPermissions: Array<Record<string, unknown>>;
/** How many reads of a session fail before the server answers. */
let failingReads: number;
/** The server does not give its lists of open questions and permissions. */
let isListUnread: boolean;
/** How many reads of a conversation's messages fail before the server answers. */
let failingHistoryReads: number;
/** The stored messages of every conversation, oldest first. */
let history: Array<Record<string, unknown>>;

const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

const send = (type: string, sessionID: string, properties: Record<string, unknown> = {}) =>
  adapter['routeSseData'](JSON.stringify({ directory: folder, payload: { type, properties: { sessionID, ...properties } } }));

const say = (sessionID: string, text: string) => {
  send('message.part.delta', sessionID, { messageID: `msg_${text}`, partID: `prt_${text}`, field: 'text', delta: text });
  send('session.idle', sessionID);
};

const getReplies = () => requests.filter((request) => request.startsWith('POST /permission/'));
const getTold = (): string[] => told;
const getReads = (sessionId: string) => requests.filter((request) => request === `GET /session/${sessionId}`);

function holdTopic(key: SessionKey, sessionId: string): void {
  adapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({ key, sessionId, workDir: folder, isModelInfoShown: true, currentModelLabel: 'p/m' }));
}

beforeEach(() => {
  adapter = new OpenCodeAdapter();
  told = [];
  requests = [];
  parents = new Map([[firstId, null], [laterId, null], [childId, laterId], [grandchildId, childId]]);
  openQuestions = [];
  openPermissions = [];
  failingReads = 0;
  failingHistoryReads = 0;
  isListUnread = false;
  history = [];
  adapter['pollSseStream'] = async (stream) => stream.noteFirstData();
  adapter['ensureServerForSession'] = (async () => {}) as OpenCodeAdapter['ensureServerForSession'];
  adapter['apiRequest'] = (async (method: string, url: string) => {
    requests.push(`${method} ${url}`);
    const sessionId = /^\/session\/(ses_\w+)$/.exec(url)?.[1];
    if (sessionId !== undefined) {
      if (failingReads > 0) {
        failingReads -= 1;
        throw new Error('the server does not answer');
      }
      const parentID = parents.get(sessionId);
      if (parentID === undefined) throw new Error(`no session ${sessionId}`);
      return { id: sessionId, ...(parentID === null ? {} : { parentID }) };
    }
    if (isListUnread && /^\/(question|permission)\?/.test(url)) throw new Error('the server does not answer');
    if (url.startsWith('/question?')) return openQuestions;
    if (url.startsWith('/permission?')) return openPermissions;
    if (url.includes('/message')) {
      if (failingHistoryReads > 0) {
        failingHistoryReads -= 1;
        throw new Error('the server does not answer');
      }
      return history;
    }
    return {};
  }) as OpenCodeAdapter['apiRequest'];
  adapter.on('output', (key: SessionKey, text: string) => told.push(`${key.thread} text ${text}`));
  adapter.on('question', (key: SessionKey, { requestId }: OpenCodePendingQuestion) => told.push(`${key.thread} question ${requestId}`));
});

describe('an event of a session no topic is known to hold', () => {
  it('is somebody else\'s: the only topic of the folder gets neither its words nor its question, and its permission is not given', async () => {
    holdTopic(firstKey, firstId);
    say(laterId, 'WORDS');
    send('question.asked', laterId, { id: 'que_1', questions: [question] });
    send('permission.asked', laterId, { id: 'per_1' });
    await settle();
    assert.deepEqual(getTold(), []);
    assert.deepEqual(getReplies(), []);
    say(laterId, 'MORE');
    await settle();
    assert.equal(getReads(laterId).length, 1, 'the server is asked about a session once');
  });

  it('is of a sub-agent the restarted bot has not heard of: the server tells whose, and everything comes in its order', async () => {
    holdTopic(firstKey, firstId);
    holdTopic(laterKey, laterId);
    say(grandchildId, 'WORDS');
    send('question.asked', grandchildId, { id: 'que_1', questions: [question] });
    send('permission.asked', childId, { id: 'per_1' });
    await settle();
    assert.deepEqual(told.filter((line) => !line.startsWith('2 ')), [], 'nothing for the other topic');
    assert.equal(told.at(-1), '2 question que_1');
    assert.equal(getReplies().length, 1);
  });

  it('waits when the server cannot say whose it is, and is asked about again', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    holdTopic(laterKey, laterId);
    failingReads = 1;
    send('question.asked', childId, { id: 'que_1', questions: [question] });
    await settle();
    assert.deepEqual(getTold(), []);
    context.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(told, ['2 question que_1']);
  });

  it('is let go when the server does not answer at all, and the next one asks anew', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    holdTopic(laterKey, laterId);
    failingReads = Infinity;
    say(childId, 'WORDS');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await settle();
      context.mock.timers.tick(5_000);
    }
    await settle();
    assert.equal(adapter['ownerlessEvents'].heldCount, 0);
    failingReads = 0;
    send('question.asked', childId, { id: 'que_1', questions: [question] });
    await settle();
    assert.deepEqual(getTold(), ['2 question que_1']);
  });

  /** Let the reads that fail, and the pauses between them, go by. */
  async function letTimePass(timers: { tick: (ms: number) => void }, seconds: number): Promise<void> {
    for (let second = 0; second < seconds; second += 1) {
      await settle();
      timers.tick(1_000);
    }
    await settle();
  }

  it('is a question or a permission, and the server does not answer: once it does, what is still open there is shown and given', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    holdTopic(laterKey, laterId);
    failingReads = Infinity;
    say(childId, 'WORDS');
    send('question.asked', childId, { id: 'que_1', questions: [question] });
    send('permission.asked', childId, { id: 'per_1' });
    await letTimePass(context.mock.timers, 5);
    assert.equal(getReads(childId).length, 3, 'not asked again at once');
    assert.deepEqual(getTold(), []);
    failingReads = 0;
    openQuestions = [{ id: 'que_1', sessionID: childId, questions: [question] }];
    openPermissions = [{ id: 'per_1', sessionID: childId }];
    await letTimePass(context.mock.timers, 120);
    assert.deepEqual(getTold(), ['2 question que_1'], 'shown once');
    assert.equal(getReplies().length, 1);
    assert.equal(requests.filter((request) => request.startsWith('GET /question?')).length, 1, 'answered: not asked again');
  });

  for (const { what, told: toldThen, replyCount } of [
    { what: 'question', told: ['2 question que_1'], replyCount: 0 },
    { what: 'permission', told: [], replyCount: 1 },
  ]) {
    it(`is a ${what}, and the server gives its list but not yet whose session it is: it is asked again until it does`, async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      holdTopic(laterKey, laterId);
      failingReads = Infinity;
      if (what === 'question') openQuestions = [{ id: 'que_1', sessionID: childId, questions: [question] }];
      else openPermissions = [{ id: 'per_1', sessionID: childId }];
      send(`${what}.asked`, childId, { id: 'any', questions: [question] });
      await letTimePass(context.mock.timers, 45);
      assert.deepEqual([getTold(), getReplies()], [[], []]);
      failingReads = 0;
      await letTimePass(context.mock.timers, 60);
      assert.deepEqual(getTold(), toldThen);
      assert.equal(getReplies().length, replyCount);
    });
  }

  for (const what of ['question', 'permission']) {
    it(`is a ${what} asked before the bot was back, and the server did not say whose while the topic was taken up: it is asked again`, async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      parents.delete(childId);
      if (what === 'question') openQuestions = [{ id: 'que_1', sessionID: childId, questions: [question] }];
      else openPermissions = [{ id: 'per_1', sessionID: childId }];
      void adapter.resumeSession(laterKey, folder, laterId, { isBotRestart: true });
      await letTimePass(context.mock.timers, 20);
      assert.deepEqual([getTold(), getReplies()], [[], []]);
      parents.set(childId, laterId);
      await letTimePass(context.mock.timers, 60);
      assert.deepEqual(getTold(), what === 'question' ? ['2 question que_1'] : []);
      assert.equal(getReplies().length, what === 'question' ? 0 : 1);
    });
  }

  it('is a question, and the server lists a permission of a session it does not have any more: the question is shown all the same', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    holdTopic(firstKey, firstId);
    holdTopic(laterKey, laterId);
    failingReads = Infinity;
    openQuestions = [{ id: 'que_1', sessionID: childId, questions: [question] }];
    openPermissions = [{ id: 'per_1', sessionID: 'ses_gone' }];
    send('question.asked', childId, { id: 'que_1', questions: [question] });
    await letTimePass(context.mock.timers, 20);
    failingReads = 0;
    await letTimePass(context.mock.timers, 90);
    assert.deepEqual(getTold(), ['2 question que_1']);
    assert.deepEqual(getReplies(), []);
  });

  it('a question the bot asks about by name: whose another one is does not matter, whose this one is does', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    holdTopic(laterKey, laterId);
    const resyncWith = async (requestId: string): Promise<string> => {
      openQuestions = [{ id: requestId, sessionID: 'ses_gone', questions: [question] }];
      const answer = adapter.resyncOpenQuestion(laterKey, 'que_1');
      await letTimePass(context.mock.timers, 20);
      return answer;
    };
    assert.equal(await resyncWith('que_other'), 'none');
    assert.equal(await resyncWith('que_1'), 'unknown');
  });

  it('is a question that is over by the time the server answers: it is not shown', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    holdTopic(laterKey, laterId);
    failingReads = Infinity;
    send('question.asked', childId, { id: 'que_1', questions: [question] });
    await letTimePass(context.mock.timers, 5);
    failingReads = 0;
    await letTimePass(context.mock.timers, 120);
    assert.deepEqual(getTold(), []);
  });

  it('is a question, and the server never answers: the asking ends', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const warn = context.mock.method(console, 'warn', () => {});
    holdTopic(laterKey, laterId);
    failingReads = Infinity;
    isListUnread = true;
    send('question.asked', childId, { id: 'que_1', questions: [question] });
    await letTimePass(context.mock.timers, 1_200);
    const requestCount = requests.length;
    const warningCount = warn.mock.callCount();
    assert.ok(warningCount < 50, `${warningCount} lines in the log`);
    await letTimePass(context.mock.timers, 1_200);
    assert.equal(requests.length, requestCount);
    assert.equal(warn.mock.callCount(), warningCount);
    assert.deepEqual(getTold(), []);
  });

  it('is of a conversation that is not back yet: its words stay too when the server cannot say who started that one', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    adapter.setAwaitedSessions([laterId]);
    say(laterId, 'WORDS');
    failingReads = Infinity;
    const learning = adapter['ownerlessEvents'].learnAncestors(laterId);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await settle();
      context.mock.timers.tick(1_000);
    }
    await learning;
    assert.equal(adapter['ownerlessEvents'].heldCount, 2);
  });

  it('came while the server was being asked for another reason: it is handed on as soon as the answer is there', async () => {
    holdTopic(laterKey, laterId);
    const learning = adapter['ownerlessEvents'].learnAncestors(grandchildId);
    send('question.asked', grandchildId, { id: 'que_1', questions: [question] });
    await learning;
    await settle();
    assert.deepEqual(getTold(), ['2 question que_1']);
    assert.equal(getReads(grandchildId).length + getReads(childId).length, 2);
  });

  it('needs no question to the server when its own announcement names no parent; one the server does not have is nobody\'s at once', async (context) => {
    holdTopic(firstKey, firstId);
    send('session.updated', 'ses_new', { info: { id: 'ses_new' } });
    say('ses_new', 'WORDS');
    await settle();
    assert.equal(getReads('ses_new').length, 0);

    const request = context.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 404 }));
    const plain = new OpenCodeAdapter();
    assert.equal(await plain['readParentSessionId']('ses_gone'), null);
    request.mock.mockImplementation(async () => new Response('{}', { status: 500 }));
    await assert.rejects(plain['readParentSessionId']('ses_gone'));
  });

  it('is of a conversation that is not back yet: it waits for it, sub-agent, question and permission too', async () => {
    adapter.setAwaitedSessions([firstId, laterId]);
    holdTopic(firstKey, firstId);
    say(childId, 'CHILD');
    send('permission.asked', childId, { id: 'per_1' });
    send('question.asked', laterId, { id: 'que_1', questions: [question] });
    await settle();
    assert.deepEqual(getTold(), []);
    assert.deepEqual(getReplies(), []);

    await adapter.resumeSession(laterKey, folder, laterId, { isBotRestart: true });
    adapter.setAwaitedSessions([]);
    await settle();
    assert.deepEqual(told.filter((line) => line.startsWith('1 ')), []);
    assert.ok(told.includes('2 question que_1'), told.join('\n'));
    assert.equal(getReplies().length, 1);
  });

  it('is of a conversation that does not come back: it is let go once all the others are', async () => {
    adapter.setAwaitedSessions([firstId, laterId]);
    holdTopic(firstKey, firstId);
    send('question.asked', childId, { id: 'que_1', questions: [question] });
    send('permission.asked', laterId, { id: 'per_1' });
    await settle();
    adapter.setAwaitedSessions([]);
    await settle();
    assert.deepEqual(getTold(), []);
    assert.deepEqual(getReplies(), []);
    assert.equal(adapter['ownerlessEvents'].heldCount, 0);
  });

  it('is one of too many: the oldest words give way, a question and a permission never do', async () => {
    adapter.setAwaitedSessions([laterId]);
    holdTopic(firstKey, firstId);
    send('question.asked', laterId, { id: 'que_1', questions: [question] });
    send('permission.asked', laterId, { id: 'per_1' });
    for (let index = 0; index <= maxOwnerlessEvents; index += 1) send('session.status', laterId, { status: { type: 'busy' } });
    assert.equal(adapter['ownerlessEvents'].heldCount, maxOwnerlessEvents);
    await adapter.resumeSession(laterKey, folder, laterId, { isBotRestart: true });
    await settle();
    assert.ok(told.includes('2 question que_1'));
    assert.equal(getReplies().length, 1);
  });
});

describe('a sub-agent\'s question that came before its conversation was back', () => {
  it('stands behind the words the conversation missed', async () => {
    history = [
      { info: { id: 'msg_0', role: 'assistant' }, parts: [{ id: 'prt_0', type: 'text', text: 'x', time: { start: 1, end: 2 } }] },
      { info: { id: 'msg_1', role: 'assistant' }, parts: [{ id: 'prt_1', type: 'text', text: 'Missed words', time: { start: 1, end: 2 } }] },
    ];
    const position: AgentTextPosition = { sessionId: laterId, messageId: 'msg_0', partId: 'prt_0', length: 1 };
    adapter.setShownAnswers({ getPosition: () => position, passOver: () => {}, release: () => {} });
    adapter.setAwaitedSessions([laterId]);
    holdTopic(firstKey, firstId);
    send('question.asked', childId, { id: 'que_1', questions: [question] });
    await settle();
    await adapter.resumeSession(laterKey, folder, laterId, { isBotRestart: true });
    assert.deepEqual(getTold().slice(0, 2), ['2 text Missed words', '2 question que_1']);
  });
});

describe('the words a conversation missed, when the server does not give its history', () => {
  const position: AgentTextPosition = { sessionId: laterId, messageId: 'msg_1', partId: 'prt_1', length: 4 };
  const sendPart = (partID: string, text: string, time: { start: number; end?: number }) =>
    send('message.part.updated', laterId, { part: { id: partID, messageID: 'msg_1', sessionID: laterId, type: 'text', text, time } });
  const sendDelta = (partID: string, delta: string) => send('message.part.delta', laterId, { messageID: 'msg_1', partID, field: 'text', delta });

  /** Let the pauses between the reads go by until the conversation is back. */
  async function comeBack(timers: { tick: (ms: number) => void }): Promise<void> {
    let isBack = false;
    void adapter.resumeSession(laterKey, folder, laterId, { isBotRestart: true }).then(() => { isBack = true; });
    for (let turn = 0; turn < 20 && !isBack; turn += 1) {
      await settle();
      timers.tick(1_000);
    }
    assert.ok(isBack, 'the conversation is back');
  }

  beforeEach(() => {
    adapter.setShownAnswers({ getPosition: () => position, passOver: () => {}, release: () => {} });
  });

  it('are read again', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    failingHistoryReads = 1;
    history = [{ info: { id: 'msg_1', role: 'assistant' }, parts: [{ id: 'prt_1', type: 'text', text: 'The whole answer', time: { start: 1, end: 2 } }] }];
    await comeBack(context.mock.timers);
    assert.deepEqual(getTold(), ['2 text whole answer']);
  });

  it('come with the end of the text, once: its deltas would leave a gap; one that begins now streams', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    failingHistoryReads = Infinity;
    await comeBack(context.mock.timers);
    sendDelta('prt_1', 'swer');
    sendPart('prt_1', 'The whole answer', { start: 1, end: 2 });
    sendPart('prt_3', '', { start: 3 });
    sendDelta('prt_3', 'And this.');
    send('session.idle', laterId);
    await settle();
    assert.deepEqual(getTold(), ['2 text whole answer', '2 text And this.']);
  });

  it('are the agent\'s: what OpenCode writes to it, and the summary of a compaction, are not told as its answer', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    failingHistoryReads = Infinity;
    await comeBack(context.mock.timers);
    const sendWhole = (messageID: string, text: string) =>
      send('message.part.updated', laterId, { part: { id: `prt_${messageID}`, messageID, sessionID: laterId, type: 'text', text, time: { start: 1, end: 2 } } });
    send('message.updated', laterId, { info: { id: 'msg_user', sessionID: laterId, role: 'user' } });
    sendWhole('msg_user', 'Continue if you have next steps');
    send('message.updated', laterId, { info: { id: 'msg_summary', sessionID: laterId, role: 'assistant', summary: true } });
    sendWhole('msg_summary', 'What was done so far');
    await settle();
    assert.deepEqual(getTold(), []);
  });

  it('a server that takes the read and never answers holds the boot up no longer than one read does', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const readTimeoutMs = 30_000;
    const answer = adapter['apiRequest'].bind(adapter);
    adapter['apiRequest'] = (async (method: string, url: string) => {
      if (!url.includes('/message')) return answer(method, url);
      requests.push(`${method} ${url}`);
      await new Promise((resolve) => setTimeout(resolve, readTimeoutMs));
      throw new Error('the request timed out');
    }) as OpenCodeAdapter['apiRequest'];
    let isBack = false;
    void adapter.resumeSession(laterKey, folder, laterId, { isBotRestart: true }).then(() => { isBack = true; });
    let waitedSec = 0;
    for (; waitedSec < 200 && !isBack; waitedSec += 1) {
      await settle();
      context.mock.timers.tick(1_000);
    }
    assert.ok(isBack && waitedSec < 40, `${waitedSec} s`);
  });
});

describe('what a conversation waited for while the bot was away', () => {
  it('its sub-agent\'s open question is asked again, the permissions of its sub-agents and its own are given, no other\'s', async () => {
    parents.set('ses_foreign', null);
    openQuestions = [{ id: 'que_foreign', sessionID: 'ses_foreign', questions: [question] }, { id: 'que_child', sessionID: childId, questions: [question] }];
    openPermissions = [{ id: 'per_own', sessionID: laterId }, { id: 'per_child', sessionID: grandchildId }, { id: 'per_foreign', sessionID: 'ses_foreign' }];
    await adapter.resumeSession(laterKey, folder, laterId, { isBotRestart: true });
    await settle();
    assert.deepEqual(told.filter((line) => line.includes('question')), ['2 question que_child']);
    assert.deepEqual(getReplies().map((reply) => reply.split('/')[2]).sort(), ['per_child', 'per_own']);
    assert.equal(await adapter.resyncOpenQuestion(laterKey, 'que_child'), 'held');
  });
});
