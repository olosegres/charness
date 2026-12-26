/**
 * @description Who still has to be told that a stop of the bot lost their message (`utils/lostInputs.ts`): the saved list, what strikes a
 * message off it, and the next bot's telling. The whole path, the lines in the topic included: `messageContextE2e.test.ts`, «Telegram answers
 * too slowly for all the lines while the bot stops».
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ThreadSendOutcome } from '../connectors/telegram/sendOutcome';
import { createLostInputTeller, createLostInputTally, formatLostInputTally, startTellingLostInputs, type LostInputRecord } from '../utils/lostInputs';

const topic = '-1001111111111:7';
const text: LostInputRecord = { threadKey: topic, kind: 'text', messageId: 11 };
const voice: LostInputRecord = { threadKey: topic, kind: 'voice', messageId: 12 };
const album: LostInputRecord = { threadKey: topic, kind: 'album', messageId: 14, mediaGroupId: 'album-a' };

function createHarness() {
  const harness = {
    saved: [] as LostInputRecord[],
    told: [] as LostInputRecord[],
    speakers: new Map<number, boolean | null>(),
    getOutcome: async (_record: LostInputRecord, _signal?: AbortSignal): Promise<ThreadSendOutcome> => ({ kind: 'sent', messageId: 1 }),
  };
  const teller = createLostInputTeller({
    getRecords: () => harness.saved,
    saveRecords: (records) => { harness.saved = records; },
    checkIsSpeaker: async (_threadKey, senderId) => harness.speakers.get(senderId) ?? null,
    tell: async (record, signal) => {
      harness.told.push(record);
      return harness.getOutcome(record, signal);
    },
  });
  return { harness, teller };
}

describe('the messages a stop lost', () => {
  it('are saved before anybody is told, and each is struck off once its line is in the topic', async () => {
    const { harness, teller } = createHarness();
    teller.add([text, voice]);
    assert.deepEqual(harness.saved, [text, voice]);

    const answers: Array<() => void> = [];
    harness.getOutcome = () => new Promise((resolve) => { answers.push(() => resolve({ kind: 'sent', messageId: 1 })); });
    const tally = createLostInputTally();
    const telling = teller.tellAll(tally);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(harness.told, [text, voice]);
    const [textOnItsWay, voiceOnItsWay] = [text, voice].map((record) => ({ ...record, unansweredSendCount: 1 }));
    assert.deepEqual(harness.saved, [textOnItsWay, voiceOnItsWay], 'sent, not answered yet');
    answers[1]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(harness.saved, [textOnItsWay]);
    assert.deepEqual(tally, { toldCount: 1, refusedCount: 0, unansweredCount: 0 }, 'counted when it is told, not when it is tried');
    answers[0]();
    await telling;
    assert.deepEqual(harness.saved, []);
    assert.deepEqual(tally, { toldCount: 2, refusedCount: 0, unansweredCount: 0 });
  });

  it('stay on the list while their line is surely not in the topic, however often that is tried: a broken connection, a refusal that passes, one taken back', async () => {
    const notLanded: ThreadSendOutcome[] = [
      { kind: 'failed', isRetryable: true },
      { kind: 'failed', isRetryable: false, isCancelled: true },
    ];
    for (const outcome of notLanded) {
      const { harness, teller } = createHarness();
      harness.getOutcome = async () => outcome;
      teller.add([text]);
      const tally = createLostInputTally();
      for (let round = 0; round < 4; round += 1) await teller.tellAll(tally);
      assert.equal(harness.told.length, 4);
      assert.deepEqual(harness.saved, [text]);
      assert.deepEqual(tally, { toldCount: 0, refusedCount: 0, unansweredCount: 0 });
    }
  });

  it('a line that may be in the topic already is sent once more and no more: no answer, a connection that broke behind it, a send that threw', async () => {
    const possiblyLanded: Array<() => Promise<ThreadSendOutcome>> = [
      async () => ({ kind: 'unknown' }),
      async () => ({ kind: 'failed', isRetryable: true, isPossiblyLanded: true }),
      async () => { throw new Error('no connection'); },
    ];
    for (const getOutcome of possiblyLanded) {
      const { harness, teller } = createHarness();
      harness.getOutcome = getOutcome;
      teller.add([text]);
      const tally = createLostInputTally();
      await teller.tellAll(tally);
      assert.equal(harness.saved.length, 1, 'it may not be there either');
      assert.deepEqual(tally, { toldCount: 0, refusedCount: 0, unansweredCount: 0 });
      for (let round = 0; round < 4; round += 1) await teller.tellAll(tally);
      assert.equal(harness.told.length, 2);
      assert.deepEqual(harness.saved, []);
      assert.deepEqual(tally, { toldCount: 0, refusedCount: 0, unansweredCount: 1 });
    }
  });

  it('a line still without its answer when the bot ends counts for the next bot; one taken back in time does not', async () => {
    const { harness, teller } = createHarness();
    const timeUp = new AbortController();
    harness.getOutcome = (record, signal) => new Promise((resolve) => {
      if (record.messageId === voice.messageId) signal?.addEventListener('abort', () => resolve({ kind: 'failed', isRetryable: false, isCancelled: true }));
    });
    teller.add([text, voice]);
    void teller.tellAll(createLostInputTally(), { signal: timeUp.signal });
    await new Promise((resolve) => setImmediate(resolve));
    timeUp.abort();
    await new Promise((resolve) => setImmediate(resolve));

    const next = createHarness();
    next.harness.saved = harness.saved;
    next.harness.getOutcome = async () => ({ kind: 'unknown' });
    const tally = createLostInputTally();
    for (let round = 0; round < 4; round += 1) await next.teller.tellAll(tally);
    assert.deepEqual(next.harness.told.map(({ messageId }) => messageId), [text.messageId, voice.messageId, voice.messageId]);
    assert.deepEqual(next.harness.saved, []);
  });

  it('what has not gone out when the time is up stays on the list and is taken back: sent all the same, the next bot would send it again', async () => {
    const { harness, teller } = createHarness();
    const timeUp = new AbortController();
    harness.speakers.set(31, true);
    const beforeCheck = { ...text, messageId: 31, senderId: 31 };
    harness.getOutcome = async (_record, signal) => {
      timeUp.abort();
      return { kind: 'failed', isRetryable: false, isCancelled: signal?.aborted === true };
    };
    teller.add([text, beforeCheck]);
    const tally = createLostInputTally();
    await teller.tellAll(tally, { signal: timeUp.signal });
    assert.deepEqual(harness.told, [text], 'the check of the other one\'s sender ended too late');
    assert.deepEqual(harness.saved, [text, beforeCheck]);
    assert.deepEqual(tally, { toldCount: 0, refusedCount: 0, unansweredCount: 0 });
  });

  it('one Telegram refuses for good, its topic deleted, is not tried for ever', async () => {
    const { harness, teller } = createHarness();
    harness.getOutcome = async () => ({ kind: 'failed', isRetryable: false });
    teller.add([text]);
    const tally = createLostInputTally();
    await teller.tellAll(tally);
    assert.deepEqual(harness.saved, []);
    assert.deepEqual(tally, { toldCount: 0, refusedCount: 1, unansweredCount: 0 });
  });

  it('a sender the bot does not listen to is told nothing; while it cannot know, the message stays on the list', async () => {
    const { harness, teller } = createHarness();
    const [ofStranger, ofSpeaker, ofUnknown] = [21, 22, 23].map((senderId): LostInputRecord => ({ ...text, messageId: senderId, senderId }));
    harness.speakers.set(21, false).set(22, true).set(23, null);
    teller.add([ofStranger, ofSpeaker, ofUnknown]);
    const tally = createLostInputTally();
    await teller.tellAll(tally);
    assert.deepEqual(harness.told, [ofSpeaker]);
    assert.deepEqual(harness.saved, [ofUnknown]);
    assert.deepEqual(tally, { toldCount: 1, refusedCount: 0, unansweredCount: 0 });
  });

  it('an album is on the list once, whichever of its photos brought it; the same number in another topic is another message', () => {
    const { harness, teller } = createHarness();
    const elsewhere = { ...text, threadKey: '-1001111111111:8' };
    teller.add([album, { ...album, messageId: 15 }, text, elsewhere]);
    teller.add([text]);
    assert.deepEqual(harness.saved, [album, text, elsewhere]);
  });

  it('one Telegram hands over once more is struck off: it reaches the agent after all', () => {
    const { harness, teller } = createHarness();
    teller.add([album, text, voice]);
    teller.strikeOff(album);
    teller.strikeOff({ threadKey: topic, kind: 'text', messageId: 11 });
    assert.deepEqual(harness.saved, [voice]);
  });

  it('an album whose later photos alone come again stays on the list: the agent gets a part of it', async () => {
    const { harness, teller } = createHarness();
    teller.add([album]);
    teller.strikeOff({ ...album, messageId: 15 });
    assert.deepEqual(harness.saved, [album]);
    await teller.tellAll(createLostInputTally());
    assert.deepEqual(harness.saved, []);
  });

  it('an album whose first photo the bot does not know any more is told by its number', async () => {
    const { harness, teller } = createHarness();
    const { messageId: _messageId, ...albumByNumber } = album;
    teller.add([albumByNumber]);
    teller.strikeOff(album);
    assert.deepEqual(harness.saved, []);
    teller.add([albumByNumber]);
    await teller.tellAll(createLostInputTally());
    assert.deepEqual(harness.saved, []);
  });

  it('two tellings at once, the start\'s and a stop\'s, send one line', async () => {
    const { harness, teller } = createHarness();
    let answer = (): void => {};
    harness.getOutcome = () => new Promise((resolve) => { answer = () => resolve({ kind: 'sent', messageId: 1 }); });
    teller.add([text]);
    const ofStart = teller.tellAll(createLostInputTally(), { isOneByOne: true });
    const tallyOfStop = createLostInputTally();
    const ofStop = teller.tellAll(tallyOfStop);
    await new Promise((resolve) => setImmediate(resolve));
    answer();
    await Promise.all([ofStart, ofStop]);
    assert.deepEqual(harness.told, [text]);
    assert.deepEqual(tallyOfStop, { toldCount: 1, refusedCount: 0, unansweredCount: 0 });
  });
});

describe('the next bot', () => {
  function createStart() {
    const { harness, teller } = createHarness();
    const timers: Array<{ look: () => void; delayMs: number }> = [];
    const parts = { harness, teller, timers, isReady: false, logged: [] as string[] };
    const start = (): void => startTellingLostInputs({
      teller,
      checkIsReady: () => parts.isReady,
      setTimer: (look, delayMs) => { timers.push({ look, delayMs }); },
      log: (line) => { parts.logged.push(line); },
    });
    const runTimer = async (): Promise<number> => {
      const timer = timers.shift();
      assert.ok(timer);
      timer.look();
      for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      return timer.delayMs;
    };
    return { parts, start, runTimer };
  }

  it('tells the rest once it knows what Telegram hands over again, one line after another', async () => {
    const { parts, start, runTimer } = createStart();
    parts.teller.add([text, voice]);
    start();
    await runTimer();
    assert.deepEqual(parts.harness.told, [], 'the first updates are not in yet');
    parts.isReady = true;
    parts.harness.getOutcome = async () => {
      assert.equal(parts.harness.told.length + parts.harness.saved.length, 3, 'the one before is struck off before the next is sent');
      return { kind: 'sent', messageId: 1 };
    };
    await runTimer();
    assert.deepEqual(parts.harness.told, [text, voice]);
    assert.deepEqual(parts.harness.saved, []);
    assert.deepEqual(parts.timers, [], 'nothing is left to look for');
    assert.deepEqual(parts.logged, ['2 message(s) did not reach the agent: 2 told']);
  });

  it('tries again later while a line does not get through', async () => {
    const { parts, start, runTimer } = createStart();
    parts.isReady = true;
    parts.teller.add([text]);
    parts.harness.getOutcome = async () => ({ kind: 'failed', isRetryable: true });
    start();
    await runTimer();
    assert.deepEqual(parts.harness.saved, [text]);
    parts.harness.getOutcome = async () => ({ kind: 'sent', messageId: 1 });
    assert.ok((await runTimer()) >= 10_000, 'not in a tight loop');
    assert.deepEqual(parts.harness.saved, []);
    assert.deepEqual(parts.timers, []);
  });

  it('stops trying when Telegram takes the line and never answers', async () => {
    const { parts, start, runTimer } = createStart();
    parts.isReady = true;
    parts.teller.add([text, voice]);
    parts.harness.getOutcome = async () => ({ kind: 'unknown' });
    start();
    for (let look = 0; look < 10 && parts.timers.length > 0; look += 1) await runTimer();
    assert.deepEqual(parts.harness.told.map(({ messageId }) => messageId), [text.messageId, voice.messageId, text.messageId, voice.messageId]);
    assert.deepEqual(parts.harness.saved, []);
    assert.deepEqual(parts.timers, []);
    assert.deepEqual(parts.logged, ['2 message(s) did not reach the agent: 0 told, 2 sent twice without an answer from Telegram']);
  });

  it('the log says what is known to be told, what is refused and what is left', () => {
    assert.equal(formatLostInputTally({ toldCount: 1, refusedCount: 0, unansweredCount: 0 }, 4, 'the next start'), '5 message(s) did not reach the agent: 1 told, 4 left for the next start');
    assert.equal(formatLostInputTally({ toldCount: 0, refusedCount: 2, unansweredCount: 0 }, 0, 'the next start'), '2 message(s) did not reach the agent: 0 told, 2 refused by Telegram for good');
    assert.equal(formatLostInputTally({ toldCount: 1, refusedCount: 0, unansweredCount: 1 }, 1, 'later'), '3 message(s) did not reach the agent: 1 told, 1 sent twice without an answer from Telegram, 1 left for later');
  });

  it('has nothing to do when nobody is left to tell', () => {
    const { parts, start } = createStart();
    start();
    assert.deepEqual(parts.timers, []);
  });
});
