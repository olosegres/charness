/**
 * @description The withdrawal of unanswered questions: the REAL modules `questionWithdrawal.ts` and `openQuestions.ts` over a REAL
 * `StateStore`, a clock the test sets, and doubles for Telegram and for the agent.
 *
 *   • whose time is over loses the buttons and the pin, the agent reads ONE note; one conversation a sweep; a gap in the sweep, updates
 *     not taken in yet, «never», an answer on its way: nothing;
 *   • one asked again goes like any other, whether or not somebody wrote; the note says which of the two it was;
 *   • an answer after the withdrawal counts, before and after the agent was told, also for a call that was half answered;
 *   • the note: worded at the write, held without a copy, put back when it was not written, not repeated into a broken start;
 *   • a question asked again, closed by its agent, or ended with its conversation is not told of;
 *   • a bot that stopped halfway finishes the message and the note.
 *
 * The rules of time and the note's words: `questionWithdrawPlan.test.ts`. The real bot: `questionWithdrawE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createOpenQuestions, type OpenQuestionPorts, type QuestionMessageEdit } from '../connectors/telegram/commands/openQuestions';
import { createQuestionWithdrawal, type WithdrawnNotePost } from '../connectors/telegram/commands/questionWithdrawal';
import { installFirstUpdateBatchNote, type FirstUpdateBatchNote } from '../connectors/telegram/firstUpdateBatchNote';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { CallApiHost } from '../outputTrace';
import type { QuestionEnd } from '../openCodeQuestionFlow';
import type { PostToSessionResult } from '../postToSession';
import { keyFromString, keyToString, type SessionKey } from '../sessionKey';
import { StateStore } from '../state';
import type { OpenCodeQuestion, OpenQuestionRecord } from '../types';
import { getQuestionOverText, maxUnclosedQuestionMessages } from '../utils/openQuestionPlan';
import type { LatePromptOutcome } from '../utils/promptDelivery';
import { createSerialQueue, type SerialQueue } from '../utils/serialQueue';
import { removeStoreFolder } from './stateStoreTestKit';

const topic = makeTelegramKey(-1001111111111, 11);
const otherTopic = makeTelegramKey(-1001111111111, 22);
const hourMs = 3_600_000;
const sweepMs = 60_000;
const startAt = new Date(2026, 11, 29, 12, 0).getTime();

const database: OpenCodeQuestion = { question: 'Which database?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'SQLite' }] };
const region: OpenCodeQuestion = { question: 'Which region?', header: 'Region', options: [{ label: 'eu' }, { label: 'us' }] };
const size: OpenCodeQuestion = { question: 'How big?', header: 'Size', options: [{ label: 'S' }, { label: 'L' }] };

interface World {
  questions: ReturnType<typeof createOpenQuestions>;
  withdrawal: ReturnType<typeof createQuestionWithdrawal>;
  hours: number;
  /** What people wrote since the last standstill has been taken in. */
  isReady: boolean;
  /** Telegram answers. */
  isHearing: boolean;
  isNoteHeld: boolean;
  isSessionLive: boolean;
  /** What the agent was told in answer to an ask, and every message it got later. */
  toolResults: string[];
  answers: string[];
  notes: Array<{ key: string; text: string }>;
  closes: Array<{ messageId: number; ending: QuestionEnd }>;
  unpins: number[];
  posts: Array<{ question: string; messageId: number }>;
  /** What the post of a note does; the default writes it. */
  postNote: (notePost: WithdrawnNotePost) => Promise<PostToSessionResult>;
  deliverAnswer: (text: string) => Promise<LatePromptOutcome>;
  /** What an edit of a question's message comes to. */
  editOutcome: QuestionMessageEdit;
  /** Telegram does not take the unpin for now. */
  isUnpinFailing: boolean;
  /** The topic's messages were deleted. */
  isTopicCleared: boolean;
  /** The agent's server refuses every word: the agent stands on its question still. */
  isTellingRefused: boolean;
  /** Set: the server has not said yet whether it took the word; the test does it. */
  heldTellings: Array<() => void> | null;
  isPinHeld: Promise<void> | null;
  /** Set: the real note of the long polls says what was heard, in place of the two switches. */
  updates: FirstUpdateBatchNote | null;
}

let dataDir: string;
let store: StateStore;
let world: World;

async function writeNote(notePost: WithdrawnNotePost): Promise<PostToSessionResult> {
  if (!notePost.checkIsStillDue()) return { ok: false, reason: 'no-longer-due' };
  await notePost.writeNote(async (text) => { world.notes.push({ key: keyToString(notePost.key), text }); });
  return { ok: true, isHeld: false };
}

/** A bot over what `store` holds: the first one, or the one after a restart. */
function createWorld(): World {
  const queues = new Map<string, SerialQueue>();
  const runQuestionLifecycleOp = <T>(key: SessionKey, op: () => Promise<T>): Promise<T> => {
    const queue = queues.get(keyToString(key)) ?? createSerialQueue();
    queues.set(keyToString(key), queue);
    return queue.run(op);
  };
  const ports: OpenQuestionPorts = {
    getState: () => store,
    withThreadLocale: (_key, run) => run(),
    authoriseSpeaker: async () => null,
    replyToThread: async () => 1,
    getThreadAdapter: () => ({
      setQuestionAside: (_key: SessionKey, _requestId: string, text: string, _answers: (string[] | null)[], onSettled?: (isSent: boolean) => void) => {
        created.toolResults.push(text);
        const settleTelling = (): void => onSettled?.(!created.isTellingRefused);
        if (created.heldTellings) created.heldTellings.push(settleTelling);
        else settleTelling();
        return true;
      },
    }),
    runQuestionLifecycleOp,
    prepareQuestionPost: async () => {},
    editQuestionMessageWithNote: async () => 'edited',
    redrawQuestionMessage: async () => (created.isTopicCleared ? 'gone' : 'edited'),
    closeQuestionMessage: async (_key, messageId, _question, ending) => {
      created.closes.push({ messageId, ending });
      return created.editOutcome;
    },
    unpinMessage: async (_key, messageId) => {
      created.unpins.push(messageId);
      return !created.isUnpinFailing;
    },
    pinMessage: async () => {
      await created.isPinHeld;
      return true;
    },
    sendQuestionMessage: async (_key, question) => {
      nextMessageId += 1;
      created.posts.push({ question: question.question, messageId: nextMessageId });
      return { kind: 'sent', messageId: nextMessageId };
    },
    deliverLateAnswer: async (_key, text) => created.deliverAnswer(text),
    markNeedsNewMessage: () => {},
    notePersonClock: () => {},
    showAgentWorking: () => {},
    noteOpenQuestionsChanged: () => {},
    getRequestWorkedOn: () => undefined,
    noteAskedUnderRequest: async () => {},
    checkIsWithdrawnInTime: () => created.hours !== 0,
    checkIsConversationUnopened: () => false,
    hourMs,
  };
  const questions = createOpenQuestions(ports);
  const withdrawal = createQuestionWithdrawal({
    ...questions,
    getState: () => store,
    getServedConversationKey: keyFromString,
    readQuestionWithdrawHours: () => created.hours,
    checkHasHeardSince: (sinceMs) => created.updates?.checkHasHeardSince(sinceMs, 0) ?? created.isReady,
    checkIsHearing: () => created.updates?.checkIsHearing() ?? created.isHearing,
    checkIsNoteHeld: () => created.isNoteHeld,
    checkIsSessionLive: () => created.isSessionLive,
    readReplyLanguage: () => 'English',
    postNote: (notePost) => created.postNote(notePost),
    sweepMs,
    hourMs,
  });
  const created: World = {
    questions, withdrawal, hours: 24, isReady: true, isHearing: true, updates: null, isNoteHeld: false, isSessionLive: true, editOutcome: 'edited', isUnpinFailing: false, isTopicCleared: false, isTellingRefused: false, heldTellings: null, isPinHeld: null,
    toolResults: [], answers: [], notes: [], closes: [], unpins: [], posts: [],
    postNote: writeNote,
    deliverAnswer: async (text) => { created.answers.push(text); return 'forwarded'; },
  };
  return created;
}

let nextMessageId = 100;
let nextRequestId = 0;

/** Everything queued about both topics' questions has run, and the notes that follow a sweep. */
async function settle(): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    for (const key of [topic, otherTopic]) await world.questions.withdrawQuestions(key, () => []);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function ask(questions: OpenCodeQuestion[], key = topic): Promise<OpenQuestionRecord> {
  nextRequestId += 1;
  world.questions.handleQuestionAsked(key, { requestId: `req_${nextRequestId}`, questions });
  await settle();
  const record = getOpen(key).at(-1);
  assert.ok(record, 'the question is open');
  return record;
}

/** Let `afterMs` pass with the sweep looking every minute at its end: trusted looks, not a gap. */
async function pass(afterMs: number): Promise<void> {
  mock.timers.setTime(Date.now() + afterMs - 2 * sweepMs);
  // After the jump the first look only notes the time; the second one is a minute later, the third at the moment itself.
  await world.withdrawal.sweep();
  await tick();
  await tick();
}

/** The next sweep, a minute later. */
async function tick(): Promise<void> {
  mock.timers.setTime(Date.now() + sweepMs);
  await world.withdrawal.sweep();
  await settle();
}

async function reply(messageId: number, text: string, key = topic): Promise<boolean> {
  const isTaken = await world.questions.answerOpenQuestionByReply(undefined, key, { message_id: 9000, replyToMessageId: messageId, text, isForwarded: false }, 'admin');
  await settle();
  return isTaken;
}

const getOpen = (key = topic): OpenQuestionRecord[] => store.getOpenQuestions()[keyToString(key)] ?? [];
const getWithdrawn = (key = topic) => store.getWithdrawnQuestions()[keyToString(key)] ?? [];
const getEnding = (messageId: number | null): QuestionEnd | undefined => world.closes.filter((close) => close.messageId === messageId).at(-1)?.ending;

async function restart(): Promise<void> {
  await store.flush();
  store = new StateStore(dataDir, { saveDebounceMs: 5 });
  await store.init();
  world = createWorld();
}

beforeEach(async () => {
  mock.timers.enable({ apis: ['Date'], now: startAt });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-withdrawal-'));
  store = new StateStore(dataDir, { saveDebounceMs: 5 });
  await store.init();
  world = createWorld();
  world.withdrawal.start();
  await world.withdrawal.sweep();
});

afterEach(async () => {
  world.withdrawal.stop();
  mock.timers.reset();
  await removeStoreFolder(dataDir, [store]);
});

describe('a question nobody answered in time', () => {
  it('stays for its hours, then loses its buttons and its pin, and the agent reads one note', async () => {
    const asked = await ask([database]);
    assert.match(world.toolResults[0], /If nobody answers in time, the question is withdrawn and you are told\./);

    await pass(23 * hourMs);
    assert.equal(getOpen().length, 1);
    assert.equal(world.notes.length, 0);

    await pass(hourMs);
    assert.equal(getOpen().length, 0);
    assert.deepEqual(world.closes, [{ messageId: asked.messageId, ending: { withdrawnAfterHours: 24 } }]);
    assert.deepEqual(world.unpins, [asked.messageId]);
    assert.equal(world.notes.length, 1);
    assert.match(world.notes[0].text, /"Which database\?" /);
    assert.doesNotMatch(world.notes[0].text, /message id/, 'nothing it can do about the question needs the id');

    await tick();
    await tick();
    assert.equal(world.notes.length, 1, 'told once');
  });

  it('is counted from the moment it stands in the topic, the next question of a call from its own', async () => {
    const asked = await ask([database, region]);
    assert.equal(asked.countedFrom, startAt);
    await pass(20 * hourMs);
    assert.equal(await reply(asked.messageId ?? 0, '1'), true);
    assert.equal(getOpen()[0].countedFrom, startAt + 20 * hourMs);

    await pass(10 * hourMs);
    assert.equal(getOpen().length, 1, '30 h after the ask, 10 h after the second question appeared');
    await pass(14 * hourMs);
    assert.equal(getOpen().length, 0);
  });

  it('is counted from its notification, when that came later than its message', async () => {
    let releasePin: () => void = () => {};
    world.isPinHeld = new Promise((resolve) => { releasePin = resolve; });
    nextRequestId += 1;
    world.questions.handleQuestionAsked(topic, { requestId: `req_${nextRequestId}`, questions: [database] });
    while (getOpen()[0]?.pinDue !== 'notifying') await new Promise((resolve) => setTimeout(resolve, 1));
    mock.timers.setTime(startAt + 5 * hourMs);
    releasePin();
    await settle();
    assert.equal(getOpen()[0].countedFrom, startAt + 5 * hourMs);
  });

  it('put into the topic again after its messages were deleted: it goes on counting', async () => {
    await ask([database]);
    mock.timers.setTime(startAt + 20 * hourMs);
    world.isTopicCleared = true;
    await world.questions.showOpenQuestionsAgainWhenGone(topic);
    assert.equal(world.posts.length, 2, 'precondition: it was posted again');
    assert.equal(getOpen()[0].countedFrom, startAt);
  });

  it('while its agent is being told to go on after another question: nothing is withdrawn there, and another topic is not held up', async () => {
    await ask([database]);
    await ask([region], otherTopic);
    world.heldTellings = [];
    await ask([size]);
    await pass(24 * hourMs);
    assert.deepEqual([getOpen().length, getOpen(otherTopic).length], [2, 0]);
    for (const settleTelling of world.heldTellings) settleTelling();
    await tick();
    assert.ok(getWithdrawn().some((record) => record.questions[0].question === 'Which database?'));
  });

  it('whose answer no session took has its whole time again: somebody is there', async () => {
    const asked = await ask([database]);
    await pass(23 * hourMs);
    world.deliverAnswer = async () => 'noSession';
    await reply(asked.messageId ?? 0, '1');
    await pass(23 * hourMs);
    assert.equal(getOpen().length, 1);
    await pass(hourMs);
    assert.equal(getOpen().length, 0);
  });

  it('three asked within minutes go together: one note, one wake', async () => {
    await ask([database]);
    mock.timers.setTime(Date.now() + 5 * sweepMs);
    await world.withdrawal.sweep();
    await ask([region]);
    await ask([size]);

    await pass(24 * hourMs - 5 * sweepMs);

    assert.equal(world.closes.length, 3);
    assert.equal(world.notes.length, 1);
    for (const words of ['1. "Which database?"', '2. "Which region?"', '3. "How big?"']) assert.ok(world.notes[0].text.includes(words), words);
  });

  it('in several topics: one topic a sweep, the longest overdue one first', async () => {
    await ask([database], otherTopic);
    mock.timers.setTime(Date.now() + 2 * hourMs);
    await ask([region]);

    mock.timers.setTime(Date.now() + 30 * hourMs);
    await world.withdrawal.sweep();
    await tick();
    assert.deepEqual([getOpen(otherTopic).length, getOpen().length], [0, 1]);
    await tick();
    assert.equal(getOpen().length, 0);
    assert.deepEqual(world.notes.map((note) => note.key), [keyToString(otherTopic), keyToString(topic)]);
  });

  it('the hours are read at every look: a shorter time holds for it at once, «never» keeps it and the agent is promised nothing', async () => {
    world.hours = 0;
    await ask([database]);
    assert.doesNotMatch(world.toolResults[0], /withdrawn/);
    await pass(1000 * hourMs);
    assert.equal(getOpen().length, 1);

    world.hours = 6;
    await tick();
    assert.equal(getOpen().length, 0);
  });

  it('its message and the note name the same time, the one that passed: not the setting, which may be a shorter one now', async () => {
    const asked = await ask([database]);
    await pass(20 * hourMs);
    world.hours = 1;
    await tick();
    assert.deepEqual(getEnding(asked.messageId), { withdrawnAfterHours: 20 });
    assert.match(world.notes[0].text, /, 20 hr without an answer\./);
  });

  it('whose message Telegram does not take for now: the agent is told all the same, and the message is tried again until it lands', async () => {
    world.editOutcome = 'failedForNow';
    await ask([database]);
    await pass(24 * hourMs);
    assert.equal(world.notes.length, 1);
    const tries = world.closes.length;
    await tick();
    assert.equal(world.closes.length, tries + 1);

    world.editOutcome = 'edited';
    await tick();
    assert.equal(world.closes.length, tries + 2);
    await tick();
    assert.equal(world.closes.length, tries + 2, 'it says so now: not again');
    assert.equal(world.notes.length, 1);
  });

  it('whose pin does not come off for now: it is tried again, also by the next bot', async () => {
    world.isUnpinFailing = true;
    const asked = await ask([database]);
    await pass(24 * hourMs);
    world.withdrawal.stop();
    await restart();
    world.withdrawal.start();
    await settle();
    assert.deepEqual(world.unpins, [asked.messageId]);
    await world.withdrawal.sweep();
    await tick();
    assert.deepEqual(world.unpins, [asked.messageId], 'it came off');
  });

  for (const outcome of ['gone', 'failed'] as const) {
    it(`whose message will never say so (${outcome}): it is not tried again`, async () => {
      world.editOutcome = outcome;
      await ask([database]);
      await pass(24 * hourMs);
      await tick();
      assert.equal(world.closes.length, 1);
    });
  }
});

describe('the message of a question that ended while Telegram did not take the edit or the unpin', () => {
  const askWithdrawn = async (questions: OpenCodeQuestion[]): Promise<OpenQuestionRecord> => {
    const asked = await ask(questions);
    await pass(24 * hourMs);
    return asked;
  };
  /** Every way a question ends: what comes before Telegram stops taking it, the end itself, and what the message says in the end. */
  const ends: Array<{ name: string; prepare: () => Promise<OpenQuestionRecord>; end: (record: OpenQuestionRecord) => Promise<unknown>; ending: QuestionEnd }> = [
    { name: 'its time was up', prepare: () => ask([database]), end: () => pass(24 * hourMs), ending: { withdrawnAfterHours: 24 } },
    { name: 'its answer came', prepare: () => ask([database]), end: (record) => reply(record.messageId ?? 0, '1'), ending: { answer: 'Postgres' } },
    { name: 'its answer moved the call on', prepare: () => ask([database, region]), end: (record) => reply(record.messageId ?? 0, '1'), ending: { answer: 'Postgres' } },
    { name: 'its answer came late', prepare: () => askWithdrawn([database]), end: (record) => reply(record.messageId ?? 0, '1'), ending: { answer: 'Postgres' } },
    { name: 'its agent closed it', prepare: () => ask([database]), end: () => world.questions.closeQuestionByAgent(topic, { reason: 'not_needed' }), ending: 'notNeeded' },
    { name: 'its agent closed it after the withdrawal', prepare: () => askWithdrawn([database]), end: (record) => world.questions.closeQuestionByAgent(topic, { messageId: record.messageId ?? 0, reason: 'answered' }), ending: 'answeredInWords' },
    { name: 'the conversation ended', prepare: () => ask([database]), end: () => world.questions.closeOpenQuestions(topic), ending: 'unanswered' },
    { name: 'it was asked again after the withdrawal', prepare: () => askWithdrawn([database]), end: () => ask([database]), ending: 'askedAgain' },
    {
      name: 'a sixth question closed it',
      prepare: () => ask([database]),
      end: async () => { for (const name of ['a', 'b', 'c', 'd', 'e']) await ask([{ ...region, question: name }]); },
      ending: 'unanswered',
    },
  ];
  const troubles: Array<{ name: string; outcome: QuestionMessageEdit; isUnpinFailing: boolean }> = [
    { name: 'the edit was refused for now', outcome: 'failedForNow', isUnpinFailing: false },
    { name: 'the edit was never answered', outcome: 'unknown', isUnpinFailing: false },
    { name: 'the pin did not come off', outcome: 'edited', isUnpinFailing: true },
  ];
  for (const { name, prepare, end, ending } of ends) {
    for (const trouble of troubles) {
      it(`${name}, ${trouble.name}: both are made again, by the next bot too, until Telegram took them`, async () => {
        const asked = await prepare();
        world.editOutcome = trouble.outcome;
        world.isUnpinFailing = trouble.isUnpinFailing;
        await end(asked);
        await settle();
        world.withdrawal.stop();
        await restart();
        world.editOutcome = trouble.outcome;
        world.isUnpinFailing = trouble.isUnpinFailing;
        world.withdrawal.start();
        await settle();
        assert.deepEqual(world.closes.filter(({ messageId }) => messageId === asked.messageId), [{ messageId: asked.messageId, ending }], 'the next bot tries');

        world.editOutcome = 'edited';
        world.isUnpinFailing = false;
        await world.withdrawal.sweep();
        await tick();
        assert.deepEqual(getEnding(asked.messageId), ending);
        const tries = world.closes.length;
        assert.equal(tries, 2);
        assert.equal(world.unpins.filter((messageId) => messageId === asked.messageId).length, 2);
        await tick();
        assert.equal(world.closes.length, tries, 'it says so now: not again');
      });
    }
  }

  it('the conversation ended before the message of a withdrawal was closed: it is closed all the same', async () => {
    world.editOutcome = 'failedForNow';
    const asked = await askWithdrawn([database]);
    await world.questions.closeOpenQuestions(topic);
    world.editOutcome = 'edited';
    world.closes.length = 0;
    await tick();
    assert.deepEqual(world.closes, [{ messageId: asked.messageId, ending: { withdrawnAfterHours: 24 } }]);
  });

  it('a late answer came before that: the message says the answer, never the withdrawal', async () => {
    world.editOutcome = 'failedForNow';
    const asked = await askWithdrawn([database]);
    await reply(asked.messageId ?? 0, '1');
    world.editOutcome = 'edited';
    world.closes.length = 0;
    await tick();
    assert.deepEqual(world.closes, [{ messageId: asked.messageId, ending: { answer: 'Postgres' } }]);
  });

  it('a bot that stopped between the next question of a call and the close of the answered one: the end of the call closes both, each with its own words', async () => {
    const asked = await ask([database, region]);
    const next: OpenQuestionRecord = { ...asked, messageId: 777, answers: [['Postgres'], null], answeredStep: { before: asked, answer: ['Postgres'] } };
    await store.updateQuestions(topic, { open: [next] });
    await pass(24 * hourMs);
    assert.deepEqual(world.closes, [{ messageId: asked.messageId, ending: { answer: 'Postgres' } }, { messageId: 777, ending: { withdrawnAfterHours: 24 } }]);

    world.closes.length = 0;
    await store.updateQuestions(topic, { open: [next], withdrawn: [] });
    await reply(777, '1');
    assert.deepEqual(world.closes, [{ messageId: asked.messageId, ending: { answer: 'Postgres' } }, { messageId: 777, ending: { answer: 'eu' } }]);
  });

  it('an answer whose edit was never answered counts as shown, one Telegram refused does not: only then is a cut label repeated in the topic', async () => {
    for (const [outcome, isShown] of [['unknown', true], ['failedForNow', false]] as const) {
      const asked = await ask([database]);
      world.editOutcome = outcome;
      const given = await world.questions.giveOpenAnswer(topic, { target: { recordId: asked.id, questionIndex: 0, messageId: null }, answer: ['Postgres'], isTapped: true });
      assert.deepEqual(given, { outcome: 'answered', isAnswerShown: isShown }, outcome);
    }
  });

  it('a topic keeps a bounded number of them, the newest', async () => {
    world.editOutcome = 'failedForNow';
    const messageIds: (number | null)[] = [];
    for (let index = 0; index < maxUnclosedQuestionMessages + 2; index += 1) {
      const asked = await ask([{ ...region, question: `q${index}` }]);
      messageIds.push(asked.messageId);
      await world.questions.closeQuestionByAgent(topic, { reason: 'not_needed' });
    }
    world.closes.length = 0;
    await tick();
    assert.deepEqual(world.closes.map(({ messageId }) => messageId), messageIds.slice(2));
  });
});

describe('a button that names its question by its data', () => {
  it('of an open and of a withdrawn question, whose message the bot never learnt; not of one that is over, of another topic or of another kind', async () => {
    const asked = await ask([database]);
    const { messageId: _unlearnt, ...unconfirmed } = asked;
    await store.updateQuestions(topic, { open: [{ ...unconfirmed, messageId: null, isPostUnconfirmed: true }] });
    const { checkIsQuestionButton } = world.questions;
    assert.equal(checkIsQuestionButton(topic, `qs_${asked.id}_0`), true);
    assert.equal(checkIsQuestionButton(topic, `qs_${asked.id}_0_1`), true);
    assert.equal(checkIsQuestionButton(otherTopic, `qs_${asked.id}_0`), false);
    for (const data of [`qs_${asked.id}x_0`, `qs_${asked.id}`, `mdl_${asked.id}_0`]) assert.equal(checkIsQuestionButton(topic, data), false, data);
    await pass(24 * hourMs);
    assert.equal(getWithdrawn().length, 1);
    assert.equal(checkIsQuestionButton(topic, `qs_${asked.id}_0`), true);
    await world.questions.closeOpenQuestions(topic);
    assert.equal(checkIsQuestionButton(topic, `qs_${asked.id}_0`), false);
  });
});

describe('a sweep that must not count', () => {
  it('one by a clock that was set back since: the time runs on, by the right clock', async () => {
    const host: CallApiHost = { callApi: async () => [] };
    world.withdrawal.stop();
    await restart();
    world.updates = installFirstUpdateBatchNote(host);
    /** A look a minute later, with a poll sent and answered ahead of it. */
    const pollAndTick = async (): Promise<void> => {
      await host.callApi('getUpdates', {});
      await tick();
    };
    // The clock stands two days ahead when the bot starts, and is set right half a minute later.
    mock.timers.setTime(startAt + 48 * hourMs);
    world.withdrawal.start();
    await pollAndTick();
    mock.timers.setTime(startAt + sweepMs / 2);
    await ask([database]);
    world.hours = 1;
    for (let minute = 0; minute < 63; minute += 1) await pollAndTick();
    assert.equal(getOpen().length, 0);
  });

  it('one that comes while the last is still at work: one topic a look, whatever its pace', async () => {
    await ask([database]);
    await ask([region], otherTopic);
    mock.timers.setTime(Date.now() + 24 * hourMs);
    await world.withdrawal.sweep();
    mock.timers.setTime(Date.now() + sweepMs);
    await Promise.all([world.withdrawal.sweep(), world.withdrawal.sweep()]);
    await settle();
    assert.equal(getOpen().length + getOpen(otherTopic).length, 1);
  });

  it('the one after a long gap: what people wrote meanwhile comes first', async () => {
    const asked = await ask([database]);
    mock.timers.setTime(startAt + 30 * hourMs);
    await world.withdrawal.sweep();
    await settle();
    assert.equal(getOpen().length, 1);

    world.isReady = false;
    await tick();
    assert.equal(getOpen().length, 1, 'the messages that waited are not handled yet');
    assert.equal(await reply(asked.messageId ?? 0, '2'), true);
    world.isReady = true;
    await tick();
    assert.deepEqual([world.answers.length, world.notes.length, getWithdrawn().length], [1, 0, 0]);
  });

  it('the ones after a sleep of the server while the network is not back: only a poll sent since then tells that nothing waits', async () => {
    const pending: Array<(updates: object[]) => void> = [];
    const host: CallApiHost = { callApi: () => new Promise((resolve) => { pending.push(resolve); }) };
    world.updates = installFirstUpdateBatchNote(host);
    /** Telegram answers the open poll, and the bot sends the next one. */
    const answerPoll = async (): Promise<void> => {
      pending.at(-1)?.([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      void host.callApi('getUpdates', {});
    };
    void host.callApi('getUpdates', {});
    await answerPoll();
    await ask([database]);

    mock.timers.setTime(startAt + 30 * hourMs);
    for (let look = 0; look < 6; look += 1) await tick();
    assert.equal(getOpen().length, 1, 'the poll from before the sleep still hangs');
    await answerPoll();
    await tick();
    assert.equal(getOpen().length, 1, 'it was sent before the sleep');
    await answerPoll();
    await tick();
    await answerPoll();
    await tick();
    assert.equal(getOpen().length, 0);
  });

  it('while Telegram is not heard, though the bot never stood still; and then not until what waited is handled', async () => {
    await ask([database]);
    await pass(23 * hourMs);
    world.isHearing = false;
    for (let minute = 0; minute < 90; minute += 1) {
      mock.timers.setTime(Date.now() + sweepMs);
      await world.withdrawal.sweep();
    }
    await settle();
    assert.equal(getOpen().length, 1);
    world.isHearing = true;
    world.isReady = false;
    await tick();
    assert.equal(getOpen().length, 1);
    world.isReady = true;
    await tick();
    assert.equal(getOpen().length, 0);
  });

  it('once caught up, a handler that happens to run does not hold the sweep', async () => {
    await ask([database]);
    await tick();
    world.isReady = false;
    world.hours = 1;
    for (let minute = 0; minute < 60; minute += 1) {
      mock.timers.setTime(Date.now() + sweepMs);
      await world.withdrawal.sweep();
    }
    assert.equal(getOpen().length, 0);
  });

  it('while its answer is on its way: the answer lands, and another topic is not held up', async () => {
    const asked = await ask([database]);
    await ask([region], otherTopic);
    let release: () => void = () => {};
    world.deliverAnswer = async (text) => {
      world.answers.push(text);
      await new Promise<void>((resolve) => { release = resolve; });
      return 'forwarded';
    };
    const answering = reply(asked.messageId ?? 0, '1');
    while (world.answers.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));

    await pass(24 * hourMs);
    assert.deepEqual([getOpen().length, getOpen(otherTopic).length], [1, 0]);
    release();
    await answering;
    assert.deepEqual([getOpen().length, getWithdrawn().length], [0, 0]);
    assert.deepEqual(getEnding(asked.messageId), { answer: 'Postgres' });
  });
});

describe('a topic nobody writes in, and one somebody does', () => {
  const nobody = /Nobody has written or tapped in this topic since it was asked\./;
  const someone = /A person has written or tapped in this topic since it was asked/;

  it('a question asked again is withdrawn when its own time is up, like any other: whether to ask is the agent\'s decision', async () => {
    const first = await ask([database]);
    await pass(24 * hourMs);
    const again = await ask([database]);
    assert.deepEqual(getEnding(first.messageId), 'askedAgain');

    await pass(23 * hourMs);
    assert.deepEqual([getOpen().length, world.notes.length], [1, 1]);
    await pass(hourMs);
    assert.deepEqual([getOpen().length, world.notes.length], [0, 2]);
    assert.deepEqual(getEnding(again.messageId), { withdrawnAfterHours: 24 });
    for (const note of world.notes) assert.match(note.text, nobody);
  });

  it('a word of a person gives a question no more time; the note says that somebody wrote, also after a restart', async () => {
    await ask([database]);
    await pass(20 * hourMs);
    store.notePersonWroteBesideQuestions(topic, Date.now());
    world.isNoteHeld = true;
    await pass(4 * hourMs);
    assert.deepEqual([getOpen().length, getWithdrawn().length], [0, 1]);

    world.withdrawal.stop();
    await restart();
    world.withdrawal.start();
    await world.withdrawal.sweep();
    await tick();
    assert.equal(world.notes.length, 1);
    assert.match(world.notes[0].text, someone);
  });

  it('a word that comes while the note waits is in it', async () => {
    world.isNoteHeld = true;
    await ask([database]);
    await pass(24 * hourMs);
    store.notePersonWroteBesideQuestions(topic, Date.now());
    world.isNoteHeld = false;
    await tick();
    assert.match(world.notes[0].text, someone);
  });

  it('one asked before the first bot that notes who writes: nothing is claimed', async () => {
    await store.setOpenQuestions(topic, [{ id: 'old', messageId: 50, questions: [database], answers: [null], lateFromIndex: 0, askedAt: startAt - hourMs, setAsideAt: startAt - hourMs }]);
    await pass(24 * hourMs);
    assert.equal(world.notes.length, 1);
    assert.doesNotMatch(world.notes[0].text, /has written|was off/);
  });

  it('what the bot missed while it was off is said, not taken for silence, also after a restart', async () => {
    await ask([database]);
    await ask([region], otherTopic);
    await pass(5 * hourMs);
    store.noteWordsMissedTill(Date.now());
    store.notePersonWordsMissed(otherTopic, Date.now());
    world.withdrawal.stop();
    await restart();
    world.withdrawal.start();
    await world.withdrawal.sweep();
    await pass(20 * hourMs);
    await tick();
    const getNote = (key: SessionKey): string => world.notes.find((note) => note.key === keyToString(key))?.text ?? '';
    assert.match(getNote(topic), /The bot was off for a while since it was asked: /);
    assert.match(getNote(otherTopic), /and a person wrote or tapped in this topic then/);
    for (const note of world.notes) assert.doesNotMatch(note.text, nobody);
  });

  for (const [stoodStillFor, isMissed] of [[23, false], [25, true]] as const) {
    it(`the server slept ${stoodStillFor} hours: Telegram keeps what people write for a day, so ${isMissed ? 'some of it may be lost' : 'all of it came in'}`, async () => {
      world.hours = 30;
      await ask([database]);
      await tick();
      mock.timers.setTime(Date.now() + stoodStillFor * hourMs);
      await world.withdrawal.sweep();
      await tick();
      await pass(30 * hourMs - (Date.now() - startAt));
      await tick();
      assert.match(world.notes[0].text, isMissed ? /The bot was off for a while since it was asked: / : nobody);
    });
  }

  it('several withdrawn one after another while the note waits: one note, one wake', async () => {
    world.isNoteHeld = true;
    await ask([database]);
    await pass(5 * hourMs);
    await ask([region]);
    await pass(24 * hourMs);
    assert.equal(getWithdrawn().length, 2);
    world.isNoteHeld = false;
    await tick();
    await tick();
    assert.equal(world.notes.length, 1);
    for (const words of ['1. "Which database?"', '2. "Which region?"']) assert.ok(world.notes[0].text.includes(words), words);
  });
});

describe('an answer after the withdrawal', () => {
  it('before the agent was told: it reads the answer, and no note', async () => {
    world.isNoteHeld = true;
    const asked = await ask([database]);
    await pass(24 * hourMs);

    assert.equal(await reply(asked.messageId ?? 0, '1'), true);
    assert.equal(world.answers.length, 1);
    assert.match(world.answers[0], /^\[Answer to your question asked .*, withdrawn .*\]/);
    assert.match(world.answers[0], /Answer: Postgres/);
    assert.deepEqual(getEnding(asked.messageId), { answer: 'Postgres' });
    assert.equal(getWithdrawn().length, 0);

    world.isNoteHeld = false;
    await tick();
    assert.equal(world.notes.length, 0);
  });

  it('after the agent was told: it still reaches the agent, once', async () => {
    const asked = await ask([database]);
    await pass(24 * hourMs);
    assert.equal(await reply(asked.messageId ?? 0, 'neither, use a file'), true);
    assert.equal(await reply(asked.messageId ?? 0, '1'), false, 'the question is over');
    assert.equal(world.answers.length, 1);
    assert.match(world.answers[0], /Answer: neither, use a file/);
  });

  it('a bare number, or an option\'s own words, right below it is no answer: it goes to the agent as it is', async () => {
    await ask([database]);
    await pass(24 * hourMs);
    for (const text of ['1', 'Postgres']) {
      const isTaken = await world.questions.answerOpenQuestionByPlainWords(undefined, topic, { message_id: 9001, replyToMessageId: null, text, isForwarded: false }, 'admin');
      assert.equal(isTaken, false, text);
    }
    assert.equal(world.answers.length, 0);
    assert.equal(getWithdrawn().length, 1);
  });

  it('that comes while the note waits for its turn takes the question out of it', async () => {
    const asked = await ask([database]);
    await ask([region]);
    let write: () => Promise<PostToSessionResult> = async () => ({ ok: true, isHeld: false });
    let isPosted: () => void = () => {};
    const posted = new Promise<void>((resolve) => { isPosted = resolve; });
    world.postNote = (notePost) => new Promise((resolve) => {
      write = async () => { const result = await writeNote(notePost); resolve(result); return result; };
      isPosted();
    });
    await pass(24 * hourMs);
    await posted;
    await reply(asked.messageId ?? 0, '2');
    await write();
    await settle();
    assert.equal(world.notes.length, 1);
    assert.doesNotMatch(world.notes[0].text, /Which database/);
    assert.match(world.notes[0].text, /1\. "Which region\?"/);
  });

  it('no session takes it: the question stays withdrawn and can be answered again', async () => {
    const asked = await ask([database]);
    await pass(24 * hourMs);
    const { deliverAnswer } = world;
    world.deliverAnswer = async () => 'noSession';
    await reply(asked.messageId ?? 0, '1');
    assert.equal(getWithdrawn().length, 1);
    world.deliverAnswer = deliverAnswer;
    await reply(asked.messageId ?? 0, '1');
    assert.equal(world.answers.length, 1);
    assert.equal(getWithdrawn().length, 0);
  });
});

describe('a call answered halfway', () => {
  it('the note names the open questions and the answer given; a later answer brings only itself', async () => {
    const asked = await ask([region, database, size]);
    await reply(asked.messageId ?? 0, '1');
    const standing = getOpen()[0].messageId ?? 0;
    await pass(24 * hourMs);

    assert.equal(world.notes.length, 1);
    const [{ text }] = world.notes;
    assert.match(text, /1\. "Which database\?"/);
    assert.match(text, /2\. "How big\?"/);
    assert.match(text, /Answered before that: "Which region\?" → "eu"/);
    assert.equal(world.answers.length, 0);

    await reply(standing, '2');
    assert.equal(world.answers.length, 1);
    assert.match(world.answers[0], /Which database/);
    assert.doesNotMatch(world.answers[0], /Which region/, 'the note carried that answer');
    assert.equal(world.posts.length, 2, 'the third question is not posted any more');
  });

  it('answered before the agent was told: both answers go now, the note keeps the question nobody saw', async () => {
    world.isNoteHeld = true;
    const asked = await ask([region, database, size]);
    await reply(asked.messageId ?? 0, '1');
    const standing = getOpen()[0].messageId ?? 0;
    await pass(24 * hourMs);
    await reply(standing, '2');
    assert.equal(world.answers.length, 1);
    assert.match(world.answers[0], /Which region[\s\S]*eu[\s\S]*Which database[\s\S]*SQLite/);

    world.isNoteHeld = false;
    await tick();
    assert.equal(world.notes.length, 1);
    assert.match(world.notes[0].text, /1\. "How big\?" .*never shown to the user/);
    assert.doesNotMatch(world.notes[0].text, /Which|Answered before/);
  });
});

describe('the note', () => {
  it('waits while something holds it, the question withdrawn on time, and goes once', async () => {
    world.isNoteHeld = true;
    await ask([database]);
    await pass(24 * hourMs);
    assert.deepEqual([getOpen().length, world.notes.length], [0, 0]);
    world.isNoteHeld = false;
    await tick();
    await tick();
    assert.equal(world.notes.length, 1);
  });

  it('that could not be written leaves the questions untold, and goes again only into a running agent', async () => {
    await ask([database]);
    let posts = 0;
    world.isSessionLive = false;
    world.postNote = async (notePost) => {
      posts += 1;
      await notePost.writeNote(async () => { throw new Error('the pipe broke'); }).catch(() => {});
      return { ok: false, reason: 'start-failed' };
    };
    await pass(24 * hourMs);
    assert.equal(getWithdrawn()[0].isAgentTold, false);
    await tick();
    assert.equal(posts, 1, 'a start that fails is not tried every minute');

    world.isSessionLive = true;
    world.postNote = writeNote;
    await tick();
    assert.equal(world.notes.length, 1);
    assert.equal(getWithdrawn()[0].isAgentTold, true);
  });

  it('whose post broke off with an error is not tried every minute either', async () => {
    let posts = 0;
    world.isSessionLive = false;
    world.postNote = async () => { posts += 1; throw new Error('no slot'); };
    await ask([database]);
    await pass(24 * hourMs);
    await tick();
    assert.equal(posts, 1);
    assert.equal(getWithdrawn()[0].isAgentTold, false);
  });

  it('the failure of one is over with its question: the next question withdrawn wakes a sleeping agent again', async () => {
    const first = await ask([database]);
    world.isSessionLive = false;
    world.postNote = async () => ({ ok: false, reason: 'start-failed' });
    await pass(24 * hourMs);
    // The late answer reached the agent; between two looks of the sweep it sleeps again.
    assert.equal(await reply(first.messageId ?? 0, '1'), true);
    world.postNote = writeNote;
    await ask([region]);
    await pass(24 * hourMs);
    assert.equal(world.notes.length, 1);
  });

  it('that got through ends the failure of the one before: a question withdrawn a moment later wakes the agent again', async () => {
    await ask([database]);
    world.isSessionLive = false;
    world.postNote = async () => ({ ok: false, reason: 'start-failed' });
    await pass(20 * hourMs);
    await ask([region]);
    await pass(4 * hourMs);
    await pass(20 * hourMs - 2 * sweepMs);
    assert.equal(getWithdrawn()[0].isAgentTold, false, 'precondition: the first question is untold until the last look but one');
    world.postNote = writeNote;
    world.isSessionLive = true;
    // No look between this one and the withdrawal of the second question.
    await tick();
    assert.equal(world.notes.length, 1, 'precondition: the first question was told into the running agent');
    world.isSessionLive = false;
    await tick();
    assert.equal(world.notes.length, 2);
  });

  it('a stop of the bot before the note is written: the next bot tells the agent, with the answers the call had got', async () => {
    const asked = await ask([region, database]);
    await reply(asked.messageId ?? 0, '1');
    world.postNote = (notePost) => notePost.writeNote(() => new Promise(() => {})).then(() => ({ ok: true, isHeld: false }));
    await pass(24 * hourMs);
    world.withdrawal.stop();
    await restart();
    world.withdrawal.start();
    await world.withdrawal.sweep();
    await tick();
    assert.equal(world.notes.length, 1);
    assert.match(world.notes[0].text, /"Which database\?"[^]*Answered before that: "Which region\?" → "eu"/);

    world.withdrawal.stop();
    await restart();
    world.withdrawal.start();
    await world.withdrawal.sweep();
    await tick();
    assert.equal(world.notes.length, 0, 'told once');
  });

  it('leaves out a question whose answer is on its way', async () => {
    world.isNoteHeld = true;
    const asked = await ask([database]);
    await ask([region]);
    await pass(24 * hourMs);
    let release: () => void = () => {};
    world.deliverAnswer = async (text) => {
      world.answers.push(text);
      await new Promise<void>((resolve) => { release = resolve; });
      return 'forwarded';
    };
    const answering = reply(asked.messageId ?? 0, '1');
    while (world.answers.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.match(await world.questions.closeQuestionByAgent(topic, { messageId: asked.messageId ?? 0, reason: 'not_needed' }), /has just answered this question/);
    world.isNoteHeld = false;
    await tick();
    assert.equal(world.notes.length, 1);
    assert.match(world.notes[0].text, /1\. "Which region\?"/);
    assert.doesNotMatch(world.notes[0].text, /Which database/);
    release();
    await answering;
    assert.deepEqual(getEnding(asked.messageId), { answer: 'Postgres' });
  });

  it('is not posted twice while the first post waits', async () => {
    let posts = 0;
    world.postNote = () => { posts += 1; return new Promise(() => {}); };
    await ask([database]);
    await pass(24 * hourMs);
    await tick();
    await tick();
    assert.equal(posts, 1);
  });
});

describe('what ends a withdrawn question', () => {
  it('its agent asks it again before it read the note: a new message, the old one points to it, no note', async () => {
    world.isNoteHeld = true;
    const first = await ask([database]);
    await pass(24 * hourMs);
    const again = await ask([database]);
    assert.notEqual(again.messageId, first.messageId);
    assert.deepEqual(getEnding(first.messageId), 'askedAgain');
    assert.equal(getWithdrawn().length, 0);
    world.isNoteHeld = false;
    await tick();
    assert.equal(world.notes.length, 0);
    assert.equal(await reply(first.messageId ?? 0, '1'), true, 'a reply to the old message still answers it');
    assert.equal(world.answers.length, 1);
  });

  it('asked again: no save holds the new question in the topic beside the withdrawn one, so a stop there leaves no note about it', async () => {
    world.isNoteHeld = true;
    await ask([database]);
    await pass(24 * hourMs);
    const saves: string[] = [];
    const flush = store.flush.bind(store);
    mock.method(store, 'flush', () => {
      saves.push(`${getOpen().some((record) => record.messageId !== null) ? 'shown' : 'not shown'}, ${getWithdrawn().length} withdrawn`);
      return flush();
    });
    await ask([database]);
    assert.ok(saves.includes('shown, 0 withdrawn'), saves.join('; '));
    assert.ok(!saves.includes('shown, 1 withdrawn'), saves.join('; '));
  });

  it('a call answered halfway and asked again whole goes on where it stood', async () => {
    const asked = await ask([region, database]);
    await reply(asked.messageId ?? 0, '1');
    await pass(24 * hourMs);
    const again = await ask([region, database]);
    assert.deepEqual(again.answers, [['eu'], null]);
    assert.equal(world.posts.at(-1)?.question, 'Which database?');
    await reply(again.messageId ?? 0, '1');
    assert.equal(world.answers.length, 1);
    assert.match(world.answers[0], /Which region[\s\S]*eu[\s\S]*Which database[\s\S]*Postgres/);
  });

  it('only the open rest of an untold call asked again: the result hands over the answer it had got', async () => {
    world.isNoteHeld = true;
    const asked = await ask([region, database]);
    await reply(asked.messageId ?? 0, '1');
    await pass(24 * hourMs);
    await ask([database]);
    assert.match(world.toolResults.at(-1) ?? '', /"Which region\?" → "eu"/);
    world.isNoteHeld = false;
    await tick();
    assert.equal(world.notes.length, 0);
  });

  it('a call that was never told to go on, raised again after it: told that it is withdrawn, no new message and no new pin', async () => {
    world.isTellingRefused = true;
    await ask([database]);
    const requestId = `req_${nextRequestId}`;
    await pass(24 * hourMs);
    assert.equal(getWithdrawn().length, 1, 'precondition: it was withdrawn');
    const posts = world.posts.length;

    world.questions.handleQuestionAsked(topic, { requestId, questions: [database] });
    await settle();

    assert.equal(world.toolResults.at(-1), getQuestionOverText('withdrawn'));
    assert.equal(world.posts.length, posts);
    assert.deepEqual(getOpen(), []);

    await restart();
    world.questions.handleQuestionAsked(topic, { requestId, questions: [database] });
    await settle();
    assert.deepEqual([world.toolResults, world.posts], [[getQuestionOverText('withdrawn')], []], 'after a restart too');
  });

  it('close_question with its message id: the message says why, no note names it', async () => {
    world.isNoteHeld = true;
    const asked = await ask([database]);
    await pass(24 * hourMs);
    assert.match(await world.questions.closeQuestionByAgent(topic, { messageId: asked.messageId ?? 0, reason: 'answered' }), /^Noted\. "Which database\?" .*withdrawn already/);
    assert.deepEqual(getEnding(asked.messageId), 'answeredInWords');
    world.isNoteHeld = false;
    await tick();
    assert.equal(world.notes.length, 0);
  });

  it('the end of its conversation: nobody is told, and the old message takes no answer', async () => {
    world.isNoteHeld = true;
    const asked = await ask([database]);
    await pass(24 * hourMs);
    await world.questions.closeOpenQuestions(topic);
    world.isNoteHeld = false;
    await tick();
    assert.equal(world.notes.length, 0);
    assert.equal(await reply(asked.messageId ?? 0, '1'), false);
  });

  it('it is no open question: five new ones fit beside it', async () => {
    const asked = await ask([database]);
    await pass(24 * hourMs);
    for (const name of ['a', 'b', 'c', 'd', 'e']) await ask([{ ...region, question: name }]);
    assert.equal(getOpen().length, 5);
    assert.equal(getWithdrawn()[0].messageId, asked.messageId);
  });
});

describe('a bot that stopped halfway', () => {
  it('saved the withdrawal and nothing else: the next one closes the message and posts the note', async () => {
    const asked = await ask([database]);
    await store.updateQuestions(topic, {
      open: [],
      withdrawn: [{ ...asked, withdrawnAt: asked.askedAt + 24 * hourMs, isAgentTold: false }],
      unclosed: [{ messageId: asked.messageId ?? 0, question: database, ending: { withdrawnAfterHours: 24 } }],
    });
    world.withdrawal.stop();
    await restart();
    world.withdrawal.start();
    await settle();
    assert.deepEqual(world.closes, [{ messageId: asked.messageId, ending: { withdrawnAfterHours: 24 } }]);
    assert.deepEqual(world.unpins, [asked.messageId]);
    assert.equal(world.notes.length, 0, 'not before a sweep that counts');

    await world.withdrawal.sweep();
    await tick();
    assert.equal(world.notes.length, 1);
  });

  it('a question open before the first bot that withdraws gets its whole time from that start', async () => {
    await store.setOpenQuestions(topic, [{ id: 'old', messageId: 50, questions: [database], answers: [null], lateFromIndex: 0, askedAt: startAt - 1000 * hourMs, setAsideAt: startAt - 1000 * hourMs }]);
    await pass(23 * hourMs);
    assert.equal(getOpen().length, 1);
    world.withdrawal.stop();
    await restart();
    world.withdrawal.start();
    await world.withdrawal.sweep();
    await pass(hourMs);
    assert.equal(getOpen().length, 0, 'a restart does not start it anew');
  });

  it('whose clock stood far ahead at the first start: once it is right again, the time counts from then on', async () => {
    world.withdrawal.stop();
    await removeStoreFolder(dataDir, [store]);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-withdrawal-'));
    store = new StateStore(dataDir, { saveDebounceMs: 5 });
    await store.init();
    store.startQuestionWithdrawal(startAt + 365 * 24 * hourMs);
    await restart();
    world.withdrawal.start();
    await world.withdrawal.sweep();
    await ask([database]);
    await pass(24 * hourMs);
    assert.equal(getOpen().length, 0);
  });
});
