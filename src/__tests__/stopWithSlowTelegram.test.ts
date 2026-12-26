/**
 * @description A stop in the middle of a long answer while Telegram takes seconds to confirm a message (TGC-148): when the process ends, no
 * message of an answer is on its way that the bot did not learn the end of, so the next bot tells what the topic does not have, once and
 * in order. Telegram shows a message the moment it is asked and confirms it late: the worst case, the one that came twice.
 *
 * The real send queue, backlog, ledger and order of the stop on a mocked clock; `bot.ts` cannot be imported, so its glue is repeated here
 * (`getGroupOutputDrainDeps`, `sendAgentChunks`, `finalizePendingOutputOnShutdown`) and pinned at the end.
 *
 * With a real bot: `adoptReplayE2e.test.ts` › "the bot is stopped in the middle of an answer while Telegram confirms a message late".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { addPendingOutput, getNewestPendingSeq } from '../connectors/telegram/outputFlushPlan';
import { sendOutputChunks, type OutputMessageCursor, type ThreadSendOutcome } from '../connectors/telegram/sendOutcome';
import { __setGlobalPacerForTest, checkIsOutputStartOver, checkIsSendNotStartedError, checkIsSendOutcomeUnknownError, drainPendingSends, enqueueSend, enterShutdownDrain, GlobalSendPacer, globalSendIntervalMs } from '../rateLimiter';
import type { SessionKey } from '../sessionKey';
import { gracefulShutdown } from '../shutdown';
import { createGroupOutputBacklog, drainGroupOutput, startFinalGroupOutputAttempt, type GroupOutputDrainDeps } from '../utils/groupOutputBacklog';
import { countLandedText, createShownAnswers, type AgentTextPosition, type SavedShownAnswer } from '../utils/shownAnswers';
import { botSource, getFunctionBody } from './botSource';

/** As in the bot: the output step of a stop, and the wait for the last sends at its end. */
const outputStepMs = 7000;
const lastSendsWaitMs = 1000;
const tickMs = 50;
/** A stop is over by then, whatever Telegram does. */
const longestStopMs = 11_000;

/** What the history of an OpenCode conversation tells; Claude's text has none and is saved itself. */
type Backend = 'Claude' | 'OpenCode';
type Chat = 'group' | 'private';

interface StopCase {
  backend: Backend;
  chat: Chat;
  /** How long Telegram takes to confirm each message, in their order; the last one goes for the rest too. */
  confirmMs: readonly number[];
  texts: readonly string[];
  /** Written by the agent this long after the stop began. */
  lateText?: { text: string; afterMs: number };
  /** Said by a new conversation: the one that said `texts` was released (`/new`) while they waited. */
  textOfNextConversation?: string;
}

let nextThreadId = 500;

async function flushPromises(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Stop a bot that has just begun to send `texts`: what the topic shows when the next bot has told the rest, and when the stop ended. */
async function stopInTheMiddle({ backend, chat, confirmMs, texts, lateText, textOfNextConversation }: StopCase): Promise<{ shownByTheStop: string[]; shown: string[]; stopMs: number }> {
  __setGlobalPacerForTest(new GlobalSendPacer(globalSendIntervalMs));
  const key = makeTelegramKey(-1001111111111, nextThreadId += 1);
  const inTopic: string[] = [];
  let saved: SavedShownAnswer = { mark: null, unsentTexts: [] };
  let isProcessOver = false;
  const shownAnswers = createShownAnswers<SessionKey>({
    getKeyId: () => 'topic',
    load: () => saved,
    save: (_key, next) => { if (!isProcessOver) saved = next; },
    getHeldText: () => null,
  });
  const history: string[] = [];
  const cursor: OutputMessageCursor = { lastMessageId: null, lastMessageText: null };

  const sendChunk = async (chunk: string): Promise<ThreadSendOutcome> => {
    try {
      const messageId = await enqueueSend(key, async () => {
        if (isProcessOver) return 0;
        inTopic.push(chunk);
        const waitMs = confirmMs[Math.min(inTopic.length, confirmMs.length) - 1];
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        return inTopic.length;
      }, undefined, { checkIsToldByNextBot: () => shownAnswers.checkIsKept(key) });
      return { kind: 'sent', messageId };
    } catch (error) {
      // Only once the process is over: the clock runs on to leave nothing behind.
      if (checkIsSendOutcomeUnknownError(error)) return { kind: 'unknown' };
      assert.ok(checkIsSendNotStartedError(error), `not a failure of Telegram: ${error}`);
      return { kind: 'failed', isRetryable: true, isCancelled: true };
    }
  };
  const noteLanded = (landed: ReturnType<typeof countLandedText>): void => shownAnswers.noteLanded(key, landed, null);
  const noteQueued = (text: string): void => {
    history.push(text);
    const position: AgentTextPosition | undefined = backend === 'Claude' ? undefined : { sessionId: 'ses_1', messageId: 'msg_1', partId: history.length.toString(), length: text.length };
    shownAnswers.closeMessage(key);
    shownAnswers.noteQueued(key, text, position);
  };

  const backlog = createGroupOutputBacklog();
  const drainDeps: GroupOutputDrainDeps = {
    sendSegment: async ({ output }) => {
      if (checkIsOutputStartOver() && shownAnswers.checkIsKept(key)) shownAnswers.noteDropped(key, output, false);
      if (shownAnswers.checkIsCutOff(key)) return { unsentRemainder: null };
      return sendOutputChunks([output], false, cursor, { editLastMessage: async () => 'failed', sendChunk, onLanded: noteLanded, newText: output });
    },
    onStalled: () => assert.fail('nothing is tried again by a bot that goes away'),
    onDropped: (_segment, unsentRemainder, reason) => shownAnswers.noteDropped(key, unsentRemainder, reason === 'refused'),
    onAllSettled: () => shownAnswers.noteAllSettled(key),
    onSendError: (error) => assert.fail(error),
  };
  const sendPrivately = async (text: string): Promise<void> => {
    const outcome = await sendChunk(text);
    if (outcome.kind === 'sent') noteLanded(countLandedText(text));
  };
  /** In a group each text waits in the backlog; in a private chat each finished draft waits in the send queue. */
  const sendText = (text: string): void => {
    noteQueued(text);
    if (chat === 'private') {
      void sendPrivately(text);
      return;
    }
    addPendingOutput(backlog, { needsNewMessage: true }, { output: text, isContinuation: false, startsNewParagraph: false });
    drainGroupOutput(backlog, getNewestPendingSeq(backlog), drainDeps);
  };
  for (const text of texts) sendText(text);
  if (textOfNextConversation !== undefined) {
    shownAnswers.forget(key);
    sendText(textOfNextConversation);
  }

  const startedAtMs = Date.now();
  let stopMs = 0;
  if (lateText) setTimeout(() => sendText(lateText.text), lateText.afterMs);
  const stopping = gracefulShutdown({
    signal: 'SIGTERM',
    bot: { stop: () => {} },
    state: { flush: async () => {} },
    finalizePendingOutput: async () => {
      const deadlineMs = Date.now() + outputStepMs;
      const flushWork = (async () => {
        enterShutdownDrain();
        shownAnswers.noteGoingAway();
        if (chat === 'group') await startFinalGroupOutputAttempt(backlog, drainDeps);
        await drainPendingSends(Math.max(deadlineMs - Date.now(), 0));
      })();
      await Promise.race([flushWork, new Promise((resolve) => setTimeout(resolve, outputStepMs))]);
    },
    waitForLastSends: async () => { await drainPendingSends(lastSendsWaitMs); },
    releaseLock: () => {},
    exit: () => {
      isProcessOver = true;
      stopMs = Date.now() - startedAtMs;
    },
    log: () => {},
  });
  for (let passedMs = 0; passedMs < longestStopMs + tickMs && !isProcessOver; passedMs += tickMs) {
    await flushPromises();
    mock.timers.tick(tickMs);
  }
  await flushPromises();
  assert.ok(isProcessOver, 'the stop is over in time');
  await stopping;
  const shownByTheStop = [...inTopic];
  const reachedPart = Number(saved.mark?.position.partId ?? 0);
  const toldByTheNextBot = backend === 'Claude' ? saved.unsentTexts : history.slice(reachedPart);
  // Leave nothing behind for the next case: the send queues are the process's.
  mock.timers.tick(60_000);
  for (let turn = 0; turn < texts.length; turn += 1) await flushPromises();
  return { shownByTheStop, shown: [...shownByTheStop, ...toldByTheNextBot], stopMs };
}

const pieces = Array.from({ length: 8 }, (_piece, index) => `Piece ${index + 1} of the answer.`);

describe('a stop while Telegram confirms messages late', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'] }));
  afterEach(() => {
    mock.timers.reset();
    __setGlobalPacerForTest(new GlobalSendPacer(1));
  });

  for (const chat of ['group', 'private'] as const) {
    for (const backend of ['Claude', 'OpenCode'] as const) {
      it(`${backend}, ${chat} chat: each message takes 3 to 4 s and more wait behind it; all of them are shown, once and in order`, async () => {
        for (const confirmMs of [3000, 3300, 3500, 4000]) {
          const { shown, shownByTheStop } = await stopInTheMiddle({ backend, chat, confirmMs: [confirmMs], texts: pieces });
          assert.deepEqual(shown, pieces, `${confirmMs} ms each`);
          assert.ok(shownByTheStop.length > 0 && shownByTheStop.length < pieces.length, 'the stop cut the answer');
        }
      });

      it(`${backend}, ${chat} chat: every second message is slow, as it was live`, async () => {
        const { shown } = await stopInTheMiddle({ backend, chat, confirmMs: [150, 3500, 150, 3500, 150, 3500, 150, 3500], texts: pieces });
        assert.deepEqual(shown, pieces);
      });
    }

    it(`${chat} chat: a message begun at the last moment may take 5.9 s; one that takes longer than the whole stop is the double that is left, never a loss`, async () => {
      // Behind the first one, wherever in the stop that ends: the second begins at its end, or not at all.
      for (const firstMs of [100, 1000, 1900, 2100, 2900, 3900]) {
        const { shown } = await stopInTheMiddle({ backend: 'Claude', chat, confirmMs: [firstMs, 5900], texts: pieces });
        assert.deepEqual(shown, pieces, `behind one of ${firstMs} ms`);
      }
      const tooLate = await stopInTheMiddle({ backend: 'Claude', chat, confirmMs: [1900, 20_000], texts: pieces });
      assert.deepEqual(tooLate.shown, [...pieces.slice(0, 2), ...pieces.slice(1)]);
      assert.ok(tooLate.stopMs <= outputStepMs + lastSendsWaitMs + tickMs, `the stop takes no longer for it: ${tooLate.stopMs} ms`);
    });
  }

  it('Telegram answers as usual: the whole answer is sent by the bot that stops, and at once', async () => {
    const { shownByTheStop, shown, stopMs } = await stopInTheMiddle({ backend: 'Claude', chat: 'group', confirmMs: [150], texts: pieces });
    assert.deepEqual(shownByTheStop, pieces);
    assert.deepEqual(shown, pieces);
    assert.ok(stopMs < 2000, `${stopMs} ms`);
  });

  it('what a released conversation still had to say is kept for no bot: it goes out as long as the stop lasts, and what follows it is told once', async () => {
    for (const chat of ['group', 'private'] as const) {
      const { shownByTheStop, shown } = await stopInTheMiddle({ backend: 'Claude', chat, confirmMs: [3000], texts: ['Old one.', 'Old two.', 'Old three.'], textOfNextConversation: 'New.' });
      assert.deepEqual(shownByTheStop, ['Old one.', 'Old two.', 'Old three.'], chat);
      assert.deepEqual(shown, ['Old one.', 'Old two.', 'Old three.', 'New.'], chat);
    }
  });

  it('what the agent writes late in the stop is not begun either, and is told by the next bot', async () => {
    for (const chat of ['group', 'private'] as const) {
      const { shownByTheStop, shown } = await stopInTheMiddle({ backend: 'Claude', chat, confirmMs: [4000], texts: ['First.'], lateText: { text: 'Written late.', afterMs: 3500 } });
      assert.deepEqual(shownByTheStop, ['First.'], chat);
      assert.deepEqual(shown, ['First.', 'Written late.'], chat);
    }
  });
});

describe('the bot\'s half', () => {
  it('the messages of an answer, and the edits that grow one, are sent as such on both ways out', () => {
    const groupSend = getFunctionBody('sendOutputImmediate');
    assert.match(groupSend, /editThreadMessageWithOutcome\([^\n]*\{ checkIsToldByNextBot \}\)/);
    assert.match(groupSend, /replyChunkDetailed\([^\n]*\{ checkIsToldByNextBot \}\)/);
    assert.match(getFunctionBody('sendAgentChunks'), /replyChunkDetailed\([^\n]*\{ checkIsToldByNextBot \}\);\n[^]*if \(outcome\.isCancelled\) return;[^]*noteDropped/);
    assert.equal(getFunctionBody('replyChunkDetailed').match(/replyToThreadDetailed\([^\n]*checkIsToldByNextBot[^\n]*\)/g)?.length, 2, 'the plain attempt too');
  });

  it('only text the next bot tells is held back: kept by the ledger, in a topic whose agent the boot goes through', () => {
    assert.match(getFunctionBody('checkIsAnswerToldByNextBot'), /return shownAnswers\.checkIsKept\(key\) && state\.getBinding\(key\) !== undefined && state\.getAgent\(key\)\?\.name !== undefined;/);
    assert.match(getFunctionBody('reattachExistingSessions'), /getServedBindings\(\)\) \{\n\s*const agent = state\.getAgent\(key\);\n\s*if \(!agent\?\.name\) continue;[^]*tellUnsentTexts\(key\)/);
    for (const name of ['sendOutputImmediate', 'sendAgentChunks']) {
      assert.match(getFunctionBody(name), /const checkIsToldByNextBot = \(\): boolean => checkIsAnswerToldByNextBot\(key\);/, name);
    }
  });

  it('a message that was not begun is no failure of Telegram: it may go later, and is not tried as plain text', () => {
    const send = getFunctionBody('replyToThreadDetailed');
    assert.match(send, /enqueueSend\(key, send, options\.signal, \{ checkIsToldByNextBot: options\.checkIsToldByNextBot \}\)/);
    assert.equal(send.match(/if \(checkIsSendNotStartedError\(\w+\)\) return \{ kind: 'failed', isRetryable: true, isCancelled: true \};/g)?.length, 2);
    assert.equal(getFunctionBody('editThreadMessageWithOutcome').match(/if \(checkIsSendNotStartedError\(\w+\)\) return 'failed';/g)?.length, 2);
  });

  it('text whose turn comes when nothing may begin any more is left to the next bot', () => {
    assert.match(getFunctionBody('getGroupOutputDrainDeps'), /if \(checkIsOutputStartOver\(\) && checkIsAnswerToldByNextBot\(key\)\) shownAnswers\.noteDropped\(key, segment\.output, false\);\n[^\n]*\n\s*if \(shownAnswers\.checkIsCutOff\(key\)\)/);
  });

  it('the output step waits its whole time for what is on its way, and the times are the ones used above', () => {
    assert.match(getFunctionBody('finalizePendingOutputOnShutdown'), /const drainDeadlineMs = Date\.now\(\) \+ shutdownOutputFlushMaxMs;/);
    assert.match(botSource, /const shutdownOutputFlushMaxMs = shutdownDrainMaxMs \+ 1000;/);
    assert.match(botSource, /const lastSendsWaitMaxMs = 1000;/);
  });
});
