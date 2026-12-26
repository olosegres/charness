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
import { __setGlobalPacerForTest, checkIsSendNotStartedError, checkIsSendOutcomeUnknownError, drainPendingSends, enqueueSend, enterShutdownDrain, GlobalSendPacer, globalSendIntervalMs } from '../rateLimiter';
import type { SessionKey } from '../sessionKey';
import { gracefulShutdown } from '../shutdown';
import { createGroupOutputBacklog, drainGroupOutput, startFinalGroupOutputAttempt, type GroupOutputDrainDeps } from '../utils/groupOutputBacklog';
import { countLandedText, createShownAnswers, missedTextsMax, noteConversationFollowed, type AgentTextPosition, type SavedShownAnswer } from '../utils/shownAnswers';
import { botSource, getFunctionBody } from './botSource';

/** As in the bot: the output step of a stop, and the wait for the last sends at its end. */
const outputStepMs = 7000;
const lastSendsWaitMs = 1000;
const tickMs = 50;
/** A stop is over by then, whatever Telegram does. */
const longestStopMs = 11_000;
/** Of the live look: the third long message within a second took 7.4 s, two of two; at the usual pace the slow ones took 3.3 s. */
const longLength = 3500;

function getSlowInBurstMs(longBeganAtMs: readonly number[]): number | undefined {
  const countSince = (ms: number): number => longBeganAtMs.filter((beganAtMs) => Date.now() - beganAtMs < ms).length;
  if (countSince(globalSendIntervalMs) >= 2) return 7400;
  return countSince(6000) >= 2 ? 3300 : undefined;
}

/** What the history of an OpenCode conversation tells; Claude's text has none and is saved itself. */
type Backend = 'Claude' | 'OpenCode';
/**
 * How the topic leaves the conversation that said `texts` while they wait: `/new` (as `/quitall`, a pick in `/sessions`, a left folder);
 * `/quit` of a running agent; a move to Claude, a terminal or — by the bot, after a limit — another backend; a fork or a blank restart of a
 * stuck conversation. Only `/new` tells the ledger, and the test does no more: nothing may hang on a way out being announced.
 */
type WayOut = 'new' | 'quit' | 'otherBackend' | 'fork';
type Chat = 'group' | 'private';

interface StopCase {
  backend: Backend;
  chat: Chat;
  /** How long Telegram takes to confirm each message, in their order; the last one goes for the rest too. */
  confirmMs: readonly number[];
  /** Telegram as it was live (2026-12-26): slow with a long message when two others began in the 6 s before it, very slow when at once before it. */
  isSlowInBurst?: boolean;
  texts: readonly string[];
  /** The stop begins this long after the first of `texts` was sent, the others following at the usual pace. */
  stopAfterMs?: number;
  /** The next bot cannot open the conversation: its server is not up, its folder is gone. */
  isHistoryClosed?: boolean;
  /** Written by the agent this long after the stop began. */
  lateText?: { text: string; afterMs: number };
  /** The topic leaves the conversation, before the stop or this long after it began; what the agent says from then on, if anything. */
  leaves?: { by: WayOut; afterMs?: number; nextText?: string };
}

let nextThreadId = 500;

async function flushPromises(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Stop a bot that has just begun to send `texts`: what the topic shows when the next bot has told the rest, and when the stop ended. */
async function stopInTheMiddle({ backend, chat, confirmMs, isSlowInBurst, texts, stopAfterMs = 0, isHistoryClosed, lateText, leaves }: StopCase): Promise<{ shownByTheStop: string[]; shown: string[]; stopMs: number; left: string[] }> {
  __setGlobalPacerForTest(new GlobalSendPacer(globalSendIntervalMs));
  const key = makeTelegramKey(-1001111111111, nextThreadId += 1);
  const inTopic: string[] = [];
  const longBeganAtMs: number[] = [];
  let saved: SavedShownAnswer = { mark: null, unsentTexts: [] };
  let isProcessOver = false;
  /** The conversation on record for the topic, which the next bot opens; `null`: none whose history tells anything. */
  let conversationId = backend === 'OpenCode' ? 'ses_1' : null;
  let left: string[] = [];
  const shownAnswers = createShownAnswers<SessionKey>({
    getKeyId: () => 'topic',
    load: () => saved,
    save: (_key, next) => { if (!isProcessOver) saved = next; },
    getHeldText: () => null,
  });
  /** Prompts (no text) and answers, numbered through all conversations. */
  const history: { sessionId: string; text: string }[] = [];
  const cursor: OutputMessageCursor = { lastMessageId: null, lastMessageText: null };

  const sendChunk = async (chunk: string): Promise<ThreadSendOutcome> => {
    try {
      const messageId = await enqueueSend(key, async () => {
        if (isProcessOver) return 0;
        inTopic.push(chunk);
        const usualMs = confirmMs[Math.min(inTopic.length, confirmMs.length) - 1];
        const waitMs = isSlowInBurst && chunk.length >= longLength ? getSlowInBurstMs(longBeganAtMs) ?? usualMs : usualMs;
        if (chunk.length >= longLength) longBeganAtMs.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        return inTopic.length;
      }, undefined, { answerLength: chunk.length });
      return { kind: 'sent', messageId };
    } catch (error) {
      // Only once the process is over: the clock runs on to leave nothing behind.
      if (checkIsSendOutcomeUnknownError(error)) return { kind: 'unknown' };
      assert.ok(checkIsSendNotStartedError(error), `not a failure of Telegram: ${error}`);
      return { kind: 'failed', isRetryable: true, isCancelled: true };
    }
  };
  const noteLanded = (landed: ReturnType<typeof countLandedText>): void => shownAnswers.noteLanded(key, landed, null);
  const addToHistory = (text: string): AgentTextPosition | undefined => {
    if (conversationId === null) return undefined;
    history.push({ sessionId: conversationId, text });
    return { sessionId: conversationId, messageId: 'msg_1', partId: history.length.toString(), length: text.length };
  };
  const noteQueued = (text: string): void => {
    const position = addToHistory(text);
    shownAnswers.closeMessage(key);
    shownAnswers.noteQueued(key, text, position);
  };

  const backlog = createGroupOutputBacklog();
  const drainDeps: GroupOutputDrainDeps = {
    sendSegment: async ({ output }) => {
      if (shownAnswers.checkIsCutOff(key)) return { unsentRemainder: null };
      return sendOutputChunks([output], false, cursor, { editLastMessage: async () => 'failed', sendChunk, onLanded: noteLanded, newText: output });
    },
    // The bot arms no retry in a stop.
    onStalled: () => {},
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
  const leaveConversation = ({ by, nextText }: { by: WayOut; nextText?: string }): void => {
    if (by === 'new') shownAnswers.release(key);
    if (backend === 'OpenCode') conversationId = by === 'new' || by === 'fork' ? 'ses_2' : null;
    if (nextText === undefined) return;
    const prompt = addToHistory('');
    if (prompt) noteConversationFollowed({ getPosition: () => shownAnswers.getMark(key)?.position ?? null, passOver: shownAnswers.notePassedOver, release: shownAnswers.release }, key, prompt.sessionId, `prompt ${prompt.partId}`);
    sendText(nextText);
  };
  for (const text of texts) sendText(text);
  if (leaves && leaves.afterMs === undefined) leaveConversation(leaves);
  for (let passedMs = 0; passedMs < stopAfterMs; passedMs += tickMs) {
    await flushPromises();
    mock.timers.tick(tickMs);
  }

  const startedAtMs = Date.now();
  let stopMs = 0;
  if (leaves?.afterMs !== undefined) setTimeout(() => leaveConversation(leaves), leaves.afterMs);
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
    releaseLock: () => { left = shownAnswers.noteGone().map(({ length }) => `${length} characters`); },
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
  const toldByTheNextBot = [...saved.unsentTexts, ...(isHistoryClosed ? [] : readHistoryAsTheNextBot(history, conversationId, saved.mark?.position ?? null))];
  // Leave nothing behind for the next case: the send queues are the process's.
  mock.timers.tick(60_000);
  for (let turn = 0; turn < texts.length; turn += 1) await flushPromises();
  return { shownByTheStop, shown: [...shownByTheStop, ...toldByTheNextBot], stopMs, left };
}

/**
 * What a restarted bot tells from the history: of the conversation it opens, behind the saved place — nothing without a place in that very
 * one, and of more than `missedTextsMax` texts only the rest of the one that was cut.
 */
function readHistoryAsTheNextBot(history: readonly { sessionId: string; text: string }[], conversationId: string | null, position: AgentTextPosition | null): string[] {
  if (position === null || position.sessionId !== conversationId) return [];
  const reached = position.partId === null ? Number(position.messageId.replace('prompt ', '')) : Number(position.partId);
  const rest = position.partId === null ? '' : history[reached - 1].text.slice(position.length);
  const missed = history.slice(reached).filter(({ sessionId, text }) => sessionId === conversationId && text !== '').map(({ text }) => text);
  return [rest, ...(missed.length > missedTextsMax ? [] : missed)].filter((text) => text !== '');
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

  for (const chat of ['group', 'private'] as const) {
    it(`${chat} chat: Telegram is slow with a burst of long messages; the stop brings none about, whenever it falls, and none comes twice`, async () => {
      const longPieces = Array.from({ length: 8 }, (_piece, index) => `${index} `.repeat(2000));
      for (const backend of ['Claude', 'OpenCode'] as const) {
        for (const stopAfterMs of [0, 1000, 1950, 2050, 3000, 4500]) {
          const { shown, shownByTheStop, stopMs } = await stopInTheMiddle({ backend, chat, confirmMs: [400], isSlowInBurst: true, texts: longPieces, stopAfterMs });
          assert.deepEqual(shown.map((text) => text[0]), longPieces.map((text) => text[0]), `${backend}, ${stopAfterMs} ms after the first`);
          assert.ok(shownByTheStop.length < longPieces.length && stopMs < 4000, `the next bot has something to tell, soon: ${stopMs} ms`);
        }
      }
    });

    it(`${chat} chat: a short text behind the long ones the stop left does not go out ahead of them`, async () => {
      const texts = [...Array.from({ length: 4 }, (_piece, index) => `${index} `.repeat(2000)), 'That is all.'];
      const { shown } = await stopInTheMiddle({ backend: 'Claude', chat, confirmMs: [100], isSlowInBurst: true, texts });
      assert.deepEqual(shown, texts);
    });

    it(`${chat} chat, OpenCode: more texts than are told from the history wait at the stop, or it cannot be opened at the start; all are shown`, async () => {
      const manyTexts = Array.from({ length: missedTextsMax + 5 }, (_text, index) => `Text ${index}.`);
      const { shown } = await stopInTheMiddle({ backend: 'OpenCode', chat, confirmMs: [3000], texts: manyTexts });
      assert.deepEqual(shown, manyTexts);
      const closed = await stopInTheMiddle({ backend: 'OpenCode', chat, confirmMs: [3000], texts: pieces, isHistoryClosed: true });
      assert.deepEqual(closed.shown, pieces);
    });
  }

  for (const backend of ['Claude', 'OpenCode'] as const) {
    for (const [by, what] of [['new', '/new, /quitall, a pick in /sessions or a left folder'], ['otherBackend', 'the topic moves to another backend'], ['quit', '/quit of the running agent'], ['fork', 'a stuck conversation goes on in a fork']] as const) {
      it(`${backend}, ${what} while text waits: all of it is shown, before the stop or after the start, and once`, async () => {
        for (const chat of ['group', 'private'] as const) {
          for (const nextText of by === 'quit' ? [undefined] : [undefined, 'Next.']) {
            for (const afterMs of [undefined, 500, 2500, 6500]) {
              const { shownByTheStop, shown } = await stopInTheMiddle({ backend, chat, confirmMs: [1900, 5000], texts: ['A.', 'B.', 'C.', 'D.', 'E.'], leaves: { by, afterMs, nextText } });
              const when = `${chat} chat, ${afterMs === undefined ? 'before the stop' : `${afterMs} ms into it`}, ${nextText ?? 'nothing said after it'}`;
              assert.deepEqual(shown, ['A.', 'B.', 'C.', 'D.', 'E.', ...(nextText === undefined ? [] : [nextText])], when);
              assert.ok(shownByTheStop.length < shown.length, `something was left: ${when}`);
            }
          }
        }
      });
    }
  }

  it('the stop says once per topic that something is left to the next bot, and nothing when all of it was sent', async () => {
    for (const chat of ['group', 'private'] as const) {
      const cut = await stopInTheMiddle({ backend: 'OpenCode', chat, confirmMs: [3000], texts: ['First.', 'Second.', 'Third.'] });
      assert.deepEqual(cut.shownByTheStop, ['First.'], chat);
      assert.deepEqual(cut.left, [`${'Second.Third.'.length} characters`], chat);
      const whole = await stopInTheMiddle({ backend: 'OpenCode', chat, confirmMs: [100], texts: ['First.', 'Second.'] });
      assert.deepEqual(whole.left, [], chat);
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
    assert.match(groupSend, /editThreadMessageWithOutcome\([^\n]*\{ answerLength: chunk\.length - \(msgState\.lastMessageText\?\.length \?\? 0\) \}\)/);
    assert.match(groupSend, /replyChunkDetailed\([^\n]*\{ answerLength: chunk\.length \}\)/);
    assert.match(getFunctionBody('sendAgentChunks'), /replyChunkDetailed\([^\n]*\{ answerLength: chunk\.length \}\);\n[^]*if \(outcome\.isCancelled\) return;[^]*noteDropped/);
    assert.equal(getFunctionBody('replyChunkDetailed').match(/replyToThreadDetailed\([^\n]*answerLength[^\n]*\)/g)?.length, 2, 'the plain attempt too');
  });

  it('the log names what is left behind every other step of the stop', () => {
    assert.match(botSource, /releaseLock: \(\) => \{\n\s*logAnswersLeftToNextBot\(\);\n\s*\(isLockKept \? keepLockAcrossRestart : releaseLock\)\(\);/);
    assert.match(getFunctionBody('logAnswersLeftToNextBot'), /^[^]*try \{\n\s*for \(const \{ key, length \} of shownAnswers\.noteGone\(\)\) \{[^]*console\.warn\(/);
  });

  it('a bot that is killed: the text is saved as soon as the topic is on another conversation', () => {
    assert.match(getFunctionBody('switchThreadAdapter'), /await state\.setAgent\(key, next\);\n\s*noteConversationChanged\(key\);/);
    assert.match(getFunctionBody('persistSessionStart'), /await persistAdapterSessionIds\(key, adapter, state\);\n\s*noteConversationChanged\(key\);/, 'a start, a fork');
    assert.match(botSource, /await state\.clearAgentSessionIds\(key\);\n\s*noteConversationChanged\(key\);[^]{0,120}return t\('agent\.stopped'/, '/quit of a running OpenCode');
    assert.match(getFunctionBody('releaseConversationIds'), /await state\.clearAgentSessionIds\(key\);[^]*shownAnswers\.release\(key\);/, '/new, /quitall, leaving the folder');
  });

  it('a message that was not begun is no failure of Telegram: it may go later, and is not tried as plain text', () => {
    const send = getFunctionBody('replyToThreadDetailed');
    assert.match(send, /enqueueSend\(key, send, options\.signal, \{ answerLength: options\.answerLength \}\)/);
    assert.equal(send.match(/if \(checkIsSendNotStartedError\(\w+\)\) return \{ kind: 'failed', isRetryable: true, isCancelled: true \};/g)?.length, 2);
    assert.equal(getFunctionBody('editThreadMessageWithOutcome').match(/if \(checkIsSendNotStartedError\(\w+\)\) return 'failed';/g)?.length, 2);
  });

  it('what is written while the bot goes away and cannot be sent is not tried again', () => {
    assert.match(getFunctionBody('getGroupOutputDrainDeps'), /onStalled: \(\) => \{\n[^\n]*\n\s*if \(checkIsShutdownDrain\(\)\) return;/);
  });

  it('the output step waits its whole time for what is on its way, and the times are the ones used above', () => {
    assert.match(getFunctionBody('finalizePendingOutputOnShutdown'), /const drainDeadlineMs = Date\.now\(\) \+ shutdownOutputFlushMaxMs;/);
    assert.match(botSource, /const shutdownOutputFlushMaxMs = shutdownDrainMaxMs \+ 1000;/);
    assert.match(botSource, /const lastSendsWaitMaxMs = 1000;/);
  });
});
