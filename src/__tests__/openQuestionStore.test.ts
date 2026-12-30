/**
 * @description Coverage for the StateStore collection of the questions the bot set aside (`setOpenQuestions` /
 * `getOpenQuestions`) and the counter their ids come from (`takeNextOpenQuestionSequence`): kept on disk so that after
 * a bot restart the open questions' buttons still resolve, and so an id is never reused.
 *
 *   - set → reload a FRESH StateStore on the same dataDir → restored verbatim, in order (a fresh instance proves the disk, not memory).
 *   - an empty list drops the topic's entry, and the emptied map leaves no field in `state.json`.
 *   - per-thread isolation: one topic's list and counter never touch another's.
 *   - a withdrawn question changes lists in one step (`updateQuestions`);
 *   - when a person last wrote is kept while the conversation has questions, and only then.
 *   - the counter only goes up: two calls never get the same number, and neither does a call after a reload, a close or an empty list.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StateStore } from '../state';
import type { OpenQuestionRecord, WithdrawnQuestionRecord } from '../types';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { removeStoreFolder } from './stateStoreTestKit';

const threadA: SessionKey = makeTelegramKey(-1001234567890, 11);
const threadB: SessionKey = makeTelegramKey(-1001234567890, 22);

const createRecord = (id: string, messageId: number): OpenQuestionRecord => ({
  id,
  messageId,
  questions: [{ question: 'Which database should I use?', header: 'Database choice', options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite' }] }],
  answers: [null],
  lateFromIndex: 0,
  askedAt: 1_800_000_000_000,
  setAsideAt: 1_800_001_800_000,
});

describe('StateStore set-aside question collection', () => {
  let dataDir: string;
  let fakeHome: string;
  let originalHome: string | undefined;
  let createdStores: StateStore[] = [];

  function trackStore(store: StateStore): StateStore {
    createdStores.push(store);
    return store;
  }

  async function createStore(): Promise<StateStore> {
    const store = trackStore(new StateStore(dataDir, { saveDebounceMs: 20 }));
    await store.init();
    return store;
  }

  function readStateFile(): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  }

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-saq-'));
    dataDir = path.join(fakeHome, '.charness');
    fs.mkdirSync(dataDir, { recursive: true });
    originalHome = process.env.HOME;
    process.env.HOME = fakeHome;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await removeStoreFolder(fakeHome, createdStores);
    createdStores = [];
  });

  it('nothing is set aside in a fresh store', async () => {
    const store = await createStore();
    assert.deepEqual(store.getOpenQuestions(), {});
  });

  it('round-trips the records of a topic, in order, across a StateStore reload', async () => {
    const store = await createStore();
    await store.setOpenQuestions(threadA, [createRecord('1', 101), createRecord('2', 102)]);
    await store.flush();

    const reloaded = await createStore();
    assert.deepEqual(reloaded.getOpenQuestions(), { [keyToString(threadA)]: [createRecord('1', 101), createRecord('2', 102)] });
  });

  it('replacing the list replaces it: a record that is gone from it is gone', async () => {
    const store = await createStore();
    await store.setOpenQuestions(threadA, [createRecord('1', 101), createRecord('2', 102)]);
    await store.setOpenQuestions(threadA, [createRecord('2', 102)]);
    assert.deepEqual(store.getOpenQuestions(), { [keyToString(threadA)]: [createRecord('2', 102)] });
  });

  it('an empty list drops the topic\'s entry, and the emptied map leaves no field in state.json', async () => {
    const store = await createStore();
    await store.setOpenQuestions(threadA, [createRecord('1', 101)]);
    await store.setOpenQuestions(threadA, []);
    await store.flush();

    assert.deepEqual(store.getOpenQuestions(), {});
    assert.equal('setAsideQuestions' in readStateFile(), false);
  });

  it('an empty list for a topic that has none changes nothing', async () => {
    const store = await createStore();
    await store.setOpenQuestions(threadA, []);
    assert.deepEqual(store.getOpenQuestions(), {});
  });

  it('one topic\'s list is its own: emptying it leaves the other intact', async () => {
    const store = await createStore();
    await store.setOpenQuestions(threadA, [createRecord('1', 101)]);
    await store.setOpenQuestions(threadB, [createRecord('1', 201)]);
    await store.setOpenQuestions(threadA, []);
    assert.deepEqual(store.getOpenQuestions(), { [keyToString(threadB)]: [createRecord('1', 201)] });
  });

  it('the copy a caller gets cannot change the store', async () => {
    const store = await createStore();
    await store.setOpenQuestions(threadA, [createRecord('1', 101)]);
    delete store.getOpenQuestions()[keyToString(threadA)];
    assert.deepEqual(Object.keys(store.getOpenQuestions()), [keyToString(threadA)]);

    const given = [createRecord('1', 101)];
    await store.setOpenQuestions(threadB, given);
    given.push(createRecord('2', 102));
    assert.equal(store.getOpenQuestions()[keyToString(threadB)].length, 1, 'a list the store was given is not kept by reference');
  });

  it('the questions whose agent was not told to go on yet survive a reload beside the open ones, and an empty list leaves no field', async () => {
    const store = await createStore();
    await store.updateQuestions(threadA, { open: [createRecord('1', 101)], untold: [{ requestId: 'req_a', recordId: '1' }] });
    await store.updateQuestions(threadA, { open: [], untold: [{ requestId: 'req_a', recordId: '1', ending: 'answered' }] });
    await store.flush();

    const reloaded = await createStore();
    assert.deepEqual(reloaded.getUntoldQuestions(), { [keyToString(threadA)]: [{ requestId: 'req_a', recordId: '1', ending: 'answered' }] });
    await reloaded.updateQuestions(threadA, { untold: [] });
    await reloaded.flush();
    assert.deepEqual(reloaded.getUntoldQuestions(), {});
    assert.equal('untoldQuestions' in readStateFile(), false);
  });

  it('the messages still to be closed survive a reload, also of a topic with no question left, and an empty list leaves no field', async () => {
    const unclosed = [{ messageId: 101, question: createRecord('1', 101).questions[0], ending: { answer: 'Yes' } }];
    const store = await createStore();
    await store.updateQuestions(threadA, { open: [], unclosed });
    await store.flush();

    const reloaded = await createStore();
    assert.deepEqual(reloaded.getUnclosedQuestionMessages(), { [keyToString(threadA)]: unclosed });
    await reloaded.updateQuestions(threadA, { unclosed: [] });
    await reloaded.flush();
    assert.equal('unclosedQuestionMessages' in readStateFile(), false);
  });

  describe('the withdrawn questions', () => {
    const createWithdrawn = (id: string, messageId: number): WithdrawnQuestionRecord =>
      ({ ...createRecord(id, messageId), withdrawnAt: 1_800_100_000_000, isAgentTold: false });

    it('a question leaves the open ones, joins the withdrawn ones in one step, and both survive a reload', async () => {
      const store = await createStore();
      await store.setOpenQuestions(threadA, [createRecord('1', 10), createRecord('2', 20)]);
      await store.updateQuestions(threadA, { open: [createRecord('2', 20)], withdrawn: [createWithdrawn('1', 10)] });
      await store.flush();
      const reloaded = await createStore();
      assert.deepEqual(reloaded.getOpenQuestions(), { [keyToString(threadA)]: [createRecord('2', 20)] });
      assert.deepEqual(reloaded.getWithdrawnQuestions(), { [keyToString(threadA)]: [createWithdrawn('1', 10)] });
    });

    it('what a change leaves out stays, and what it empties leaves no field', async () => {
      const store = await createStore();
      await store.updateQuestions(threadA, { open: [createRecord('1', 10)], withdrawn: [createWithdrawn('2', 20)] });
      store.notePersonWroteBesideQuestions(threadA, 5);
      await store.updateQuestions(threadA, { withdrawn: [createWithdrawn('2', 20)] });
      assert.equal(store.getOpenQuestions()[keyToString(threadA)].length, 1);
      assert.equal(store.getWithdrawnQuestions()[keyToString(threadA)].length, 1);
      await store.updateQuestions(threadA, { open: [], withdrawn: [] });
      await store.flush();
      const saved: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      for (const field of ['setAsideQuestions', 'withdrawnQuestions', 'questionPersonWroteAt', 'questionPersonWordsMissedAt']) assert.ok(typeof saved === 'object' && saved !== null && !(field in saved), field);
    });

    it('when a person last wrote is kept over a reload while there is a question, the latest word whatever order they come in; without one nothing is kept', async () => {
      const store = await createStore();
      store.notePersonWroteBesideQuestions(threadB, 7);
      assert.equal(store.getPersonWroteBesideQuestionsAt(threadB), undefined);
      await store.setOpenQuestions(threadA, [createRecord('1', 10)]);
      store.notePersonWroteBesideQuestions(threadA, 9);
      store.notePersonWroteBesideQuestions(threadA, 8);
      await store.updateQuestions(threadA, { open: [], withdrawn: [createWithdrawn('1', 10)] });
      await store.flush();
      const reloaded = await createStore();
      assert.equal(reloaded.getPersonWroteBesideQuestionsAt(threadA), 9);
    });

    it('what the bot missed is kept over a reload: until when, and in a topic with a question that somebody wrote then', async () => {
      const store = await createStore();
      await store.setOpenQuestions(threadA, [createRecord('1', 10)]);
      store.notePersonWordsMissed(threadA, 20);
      store.notePersonWordsMissed(threadB, 20);
      store.noteWordsMissedTill(30);
      await store.flush();
      const reloaded = await createStore();
      assert.deepEqual([reloaded.getPersonWordsMissedAt(threadA), reloaded.getPersonWordsMissedAt(threadB), reloaded.getWordsMissedTill()], [20, undefined, 30]);
      await reloaded.setOpenQuestions(threadA, []);
      assert.equal(reloaded.getPersonWordsMissedAt(threadA), undefined, 'it goes with the last question');
    });

    it('the moment the time counts from is written once and kept over a reload', async () => {
      const store = await createStore();
      assert.equal(store.startQuestionWithdrawal(1000), 1000);
      await store.flush();
      const reloaded = await createStore();
      assert.equal(reloaded.startQuestionWithdrawal(2000), 1000);
    });
  });

  describe('the counter the record ids come from', () => {
    it('starts at 1 and goes up by one, per topic', async () => {
      const store = await createStore();
      assert.equal(await store.takeNextOpenQuestionSequence(threadA), 1);
      assert.equal(await store.takeNextOpenQuestionSequence(threadA), 2);
      assert.equal(await store.takeNextOpenQuestionSequence(threadB), 1, 'another topic counts on its own');
      assert.equal(await store.takeNextOpenQuestionSequence(threadA), 3);
    });

    it('never gives the same number twice, even for calls made at once', async () => {
      const store = await createStore();
      const numbers = await Promise.all(Array.from({ length: 20 }, () => store.takeNextOpenQuestionSequence(threadA)));
      assert.equal(new Set(numbers).size, 20);
      assert.deepEqual([...numbers].sort((first, second) => first - second), Array.from({ length: 20 }, (_, index) => index + 1));
    });

    it('goes on after a reload — the disk keeps the count, so an id made before the restart is not made again', async () => {
      const store = await createStore();
      await store.takeNextOpenQuestionSequence(threadA);
      await store.takeNextOpenQuestionSequence(threadA);
      await store.flush();

      const reloaded = await createStore();
      assert.equal(await reloaded.takeNextOpenQuestionSequence(threadA), 3);
    });

    it('is not reset by closing every record: an empty list leaves the count alone', async () => {
      const store = await createStore();
      assert.equal(await store.takeNextOpenQuestionSequence(threadA), 1);
      await store.setOpenQuestions(threadA, [createRecord('1', 101)]);
      await store.setOpenQuestions(threadA, []);
      await store.flush();

      const reloaded = await createStore();
      assert.equal(await reloaded.takeNextOpenQuestionSequence(threadA), 2);
    });
  });
});
