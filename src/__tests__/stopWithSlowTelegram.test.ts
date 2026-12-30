/**
 * @description A stop in the middle of a long answer while Telegram takes seconds to confirm a message (TGC-148): when the process ends, no
 * message of an answer is on its way that the bot did not learn the end of, so the next bot tells what the topic does not have, once and
 * in order. Telegram shows a message the moment it is asked and confirms it late: the worst case, the one that came twice.
 *
 * The real transports, send queue, backlog, ledger and order of the stop on a mocked clock; `bot.ts` cannot be imported, so its glue is
 * repeated here (`queueOutput`, `queueWholeOutput`, `getGroupOutputDrainDeps`, `finalizePendingOutputOnShutdown`) and pinned at the end.
 *
 * With a real bot: `adoptReplayE2e.test.ts` › "the bot is stopped in the middle of an answer while Telegram confirms a message late".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { MAX_MESSAGE_LEN, splitMessage } from '../connectors/telegram/messageSplit';
import { createOutputTransport } from '../connectors/telegram/output/createOutputTransport';
import { withShownAnswers } from '../connectors/telegram/output/withShownAnswers';
import { addPendingOutput, addWholeOutput, getNewestPendingSeq, getOutputFlushPlan } from '../connectors/telegram/outputFlushPlan';
import { sendOutputChunks, type OutputMessageCursor, type ThreadEditOutcome, type ThreadSendOutcome } from '../connectors/telegram/sendOutcome';
import { __setGlobalPacerForTest, checkIsSendNotStartedError, checkIsSendOutcomeUnknownError, drainPendingSends, enqueueSend, enterShutdownDrain, GlobalSendPacer, globalSendIntervalMs } from '../rateLimiter';
import type { SessionKey } from '../sessionKey';
import { gracefulShutdown, lastSendsWaitMaxMs, waitAndSaveLastSends } from '../shutdown';
import { createGroupOutputBacklog, drainGroupOutput, landGroupOutput, startFinalGroupOutputAttempt, type GroupOutputDrainDeps } from '../utils/groupOutputBacklog';
import { countLandedText, createShownAnswers, missedTextsMax, noteConversationFollowed, type AgentTextPosition, type SavedShownAnswer } from '../utils/shownAnswers';
import { botSource, getFunctionBody } from './botSource';

/** As in the bot: the output step of a stop. */
const outputStepMs = 7000;
const tickMs = 50;
/** As in the bot: text that may still grow, and what failed for now, waits this long. */
const debounceMs = 3000;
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
  /** The bot before could not send these any more: told first. */
  kept?: readonly string[];
  /** Said this long after the start; `isGoingOn`: more of the text before it, which is still being written. */
  saidLater?: readonly { text: string; afterMs: number; isGoingOn?: boolean }[];
  /** Which of the messages asked of Telegram fail on the network, counted from 1, each attempt by itself. */
  failingRequests?: readonly number[];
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
async function stopInTheMiddle({ backend, chat, confirmMs, isSlowInBurst, texts, stopAfterMs = 0, isHistoryClosed, lateText, leaves, kept = [], saidLater = [], failingRequests = [] }: StopCase): Promise<{ shownBeforeTheStop: string[]; shownByTheStop: string[]; shown: string[]; stopMs: number; left: string[] }> {
  __setGlobalPacerForTest(new GlobalSendPacer(globalSendIntervalMs));
  const key = makeTelegramKey(-1001111111111, nextThreadId += 1);
  const inTopic: string[] = [];
  const longBeganAtMs: number[] = [];
  let saved: SavedShownAnswer = { mark: null, unsentTexts: [...kept] };
  let isProcessOver = false;
  let isStopping = false;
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
  const msgState: OutputMessageCursor & { needsNewMessage: boolean } = { lastMessageId: null, lastMessageText: null, needsNewMessage: true };
  /** A terminal's lines are never a draft. */
  let isOnTerminal = false;
  let requestCount = 0;

  const requestMessage = async (chunk: string): Promise<ThreadSendOutcome> => {
    try {
      const messageId = await enqueueSend(key, async () => {
        if (isProcessOver) return 0;
        requestCount += 1;
        if (failingRequests.includes(requestCount)) throw new Error('the network is down');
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
      return { kind: 'failed', isRetryable: true, ...(checkIsSendNotStartedError(error) ? { isCancelled: true } : {}) };
    }
  };
  /** As the bot does: what fails is tried once more as plain text. */
  const sendChunk = async (chunk: string): Promise<ThreadSendOutcome> => {
    const outcome = await requestMessage(chunk);
    return outcome.kind === 'failed' && !outcome.isCancelled ? requestMessage(chunk) : outcome;
  };
  const editLastMessage = async (messageId: number, chunk: string): Promise<ThreadEditOutcome> => {
    const answerLength = chunk.length - inTopic[messageId - 1].length;
    try {
      await enqueueSend(key, async () => { if (!isProcessOver) inTopic[messageId - 1] = chunk; }, undefined, { answerLength });
      return 'edited';
    } catch {
      return 'failedForNow';
    }
  };
  const noteLanded = (landed: ReturnType<typeof countLandedText>): void => shownAnswers.noteLanded(key, landed, null);
  const addToHistory = (text: string): AgentTextPosition | undefined => {
    if (conversationId === null) return undefined;
    history.push({ sessionId: conversationId, text });
    return { sessionId: conversationId, messageId: 'msg_1', partId: history.length.toString(), length: text.length };
  };

  const backlog = createGroupOutputBacklog();
  const sendBacklog = (): void => drainGroupOutput(backlog, getNewestPendingSeq(backlog), drainDeps);
  const sendBacklogLater = (): void => {
    backlog.debounceTimer = setTimeout(() => {
      backlog.debounceTimer = null;
      sendBacklog();
    }, debounceMs);
  };
  const drainDeps: GroupOutputDrainDeps = {
    sendSegment: async ({ output, isContinuation, startsNewMessage }) => {
      if (shownAnswers.checkIsCutOff(key)) return { unsentRemainder: null };
      const plan = getOutputFlushPlan({ ...msgState, output, isContinuation, needsNewMessage: startsNewMessage });
      return sendOutputChunks(plan.chunks, plan.shouldEditFirstChunk, msgState, { editLastMessage, sendChunk, onLanded: noteLanded, newText: plan.newText });
    },
    // The bot arms no retry in a stop.
    onStalled: () => { if (!isStopping) sendBacklogLater(); },
    leaveMessage: () => {
      assert.ok(isStopping, 'only the stop of the bot is a final attempt here');
      return false;
    },
    onDropped: (_segment, unsentRemainder, reason) => shownAnswers.noteDropped(key, unsentRemainder, reason === 'refused'),
    onAllSettled: () => { if (!transport.checkIsStreaming(key)) shownAnswers.noteAllSettled(key); },
    onSendError: (error) => assert.fail(error),
  };
  const transport = createOutputTransport('both', {
    queueOutput: (_key, output, isContinuation, isFinal, isComplete, startsNewParagraph) => {
      addPendingOutput(backlog, msgState, { output, isContinuation, startsNewParagraph });
      if (backlog.debounceTimer) clearTimeout(backlog.debounceTimer);
      backlog.debounceTimer = null;
      if (isFinal || isComplete) {
        sendBacklog();
        return;
      }
      if (backlog.pendingSegments.length > 1) drainGroupOutput(backlog, getNewestPendingSeq(backlog) - 1, drainDeps);
      sendBacklogLater();
    },
    queueWholeOutput: (_key, output) => {
      addWholeOutput(backlog, output);
      void landGroupOutput(backlog, drainDeps);
    },
    finalizeGroupOutput: () => landGroupOutput(backlog, drainDeps),
    getThreadMessageState: () => msgState,
    checkSupportsDraft: () => !isOnTerminal,
    checkOutputsDeltas: () => backend === 'Claude',
    checkIsGeneral: () => false,
    checkIsDmKey: () => chat === 'private',
    callSendMessageDraft: async () => undefined,
    splitMessage,
    renderAgentHtml: (text) => text,
    maxMessageLength: MAX_MESSAGE_LEN,
  });
  const shownTransport = withShownAnswers(transport, { shownAnswers, checkOutputsDeltas: () => backend === 'Claude', checkIsMessageOpen: () => true });
  const markNeedsNewMessage = (): void => {
    msgState.needsNewMessage = true;
    shownAnswers.closeMessage(key);
  };
  const sendText = (text: string): void => {
    markNeedsNewMessage();
    shownTransport.deliverOutput(key, text, { position: addToHistory(text), isFinal: true });
  };
  const sayLater = (text: string, isGoingOn = false): void => {
    if (!isGoingOn) markNeedsNewMessage();
    shownTransport.deliverOutput(key, text, { position: addToHistory(text), isContinuation: isGoingOn });
  };
  const leaveConversation = ({ by, nextText }: { by: WayOut; nextText?: string }): void => {
    if (by === 'new') shownAnswers.release(key);
    isOnTerminal = by === 'otherBackend';
    if (backend === 'OpenCode') conversationId = by === 'new' || by === 'fork' ? 'ses_2' : null;
    if (nextText === undefined) return;
    const prompt = addToHistory('');
    if (prompt) noteConversationFollowed({ getPosition: () => shownAnswers.getMark(key)?.position ?? null, passOver: shownAnswers.notePassedOver, release: shownAnswers.release }, key, prompt.sessionId, `prompt ${prompt.partId}`);
    sendText(nextText);
  };
  shownAnswers.tellUnsentTexts(key, (unsentTexts) => {
    for (const text of unsentTexts) {
      markNeedsNewMessage();
      shownTransport.deliverOutput(key, text, { isComplete: true });
      markNeedsNewMessage();
    }
  });
  for (const { text, afterMs, isGoingOn } of saidLater) setTimeout(() => sayLater(text, isGoingOn), afterMs);
  for (const text of texts) sendText(text);
  if (leaves && leaves.afterMs === undefined) leaveConversation(leaves);
  for (let passedMs = 0; passedMs < stopAfterMs; passedMs += tickMs) {
    await flushPromises();
    mock.timers.tick(tickMs);
  }

  const shownBeforeTheStop = [...inTopic];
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
        isStopping = true;
        shownAnswers.noteGoingAway();
        const landings = transport.getInFlightThreadKeys().map((inFlightKey) => transport.finalizeInFlight(inFlightKey));
        await Promise.allSettled([...landings, startFinalGroupOutputAttempt(backlog, drainDeps)]);
        await drainPendingSends(Math.max(deadlineMs - Date.now(), 0));
      })();
      await Promise.race([flushWork, new Promise((resolve) => setTimeout(resolve, outputStepMs))]);
    },
    waitForLastSends: async () => { await waitAndSaveLastSends({ drain: drainPendingSends, save: async () => {} }); },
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
  return { shownBeforeTheStop, shownByTheStop, shown: [...shownByTheStop, ...toldByTheNextBot], stopMs, left };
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

/** Numbered words in lines, so that a text of many messages can be followed word by word. */
function createLongText(name: string, wordCount: number): string {
  return Array.from({ length: wordCount }, (_word, index) => `${name}${index + 1}${index % 12 === 11 ? '\n' : ' '}`).join('').trim();
}

/** What was shown, as runs of such words: `['K 1-900', 'N 1-20']`. */
function readWordRuns(shown: readonly string[]): string[] {
  const runs: { name: string; first: number; last: number }[] = [];
  for (const [, name, digits] of shown.join(' ').matchAll(/([A-Z])(\d+)/g)) {
    const number = Number(digits);
    const run = runs.at(-1);
    if (run && run.name === name && run.last === number - 1) run.last = number;
    else runs.push({ name, first: number, last: number });
  }
  return runs.map(({ name, first, last }) => `${name} ${first}-${last}`);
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
      assert.ok(tooLate.stopMs <= outputStepMs + lastSendsWaitMaxMs + tickMs, `the stop takes no longer for it: ${tooLate.stopMs} ms`);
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

  for (const chat of ['group', 'private'] as const) {
    for (const backend of ['Claude', 'OpenCode'] as const) {
      const kept = [createLongText('K', 1900)];
      const saidLater = [{ text: createLongText('N', 560), afterMs: 200 }, { text: createLongText('P', 3), afterMs: 400 }];
      const allOfIt = ['K 1-1900', 'N 1-560', 'P 1-3'];

      it(`${backend}, ${chat} chat: what the bot before left takes three messages and the agent writes on; all of it is shown in order, also when the bot is stopped again`, async () => {
        for (const stopAfterMs of [300, 1000, 2500, 4500, 60_000]) {
          const { shown } = await stopInTheMiddle({ backend, chat, confirmMs: [400], texts: [], kept, saidLater, stopAfterMs });
          assert.deepEqual(readWordRuns(shown), allOfIt, `stopped ${stopAfterMs} ms after the start`);
        }
      });

      it(`${backend}, ${chat} chat: the network fails with a message twice; it is sent later, in its place, and stays saved until then`, async () => {
        for (const failingRequests of [[1, 2], [2, 3], [3, 4], [2, 3, 4, 5], [5, 6]]) {
          for (const stopAfterMs of [2100, 4100, 60_000]) {
            const { shownBeforeTheStop, shown } = await stopInTheMiddle({ backend, chat, confirmMs: [400], texts: [], kept, saidLater, failingRequests, stopAfterMs });
            const when = `requests ${failingRequests.join()} fail, stopped after ${stopAfterMs} ms`;
            assert.deepEqual(readWordRuns(shown), allOfIt, when);
            if (stopAfterMs === 60_000) assert.deepEqual(readWordRuns(shownBeforeTheStop), allOfIt, `without the stop: ${when}`);
          }
        }
      });
    }

    it(`${chat} chat: the topic moves to a terminal while a long answer waits; its lines come behind the answer, and none of it is lost`, async () => {
      for (const stopAfterMs of [1000, 2500, 4500, 60_000]) {
        const { shown } = await stopInTheMiddle({ backend: 'Claude', chat, confirmMs: [400], texts: [], kept: [createLongText('K', 1900)], leaves: { by: 'otherBackend', nextText: createLongText('T', 3) }, stopAfterMs });
        assert.deepEqual(readWordRuns(shown), ['K 1-1900', 'T 1-3'], `stopped after ${stopAfterMs} ms`);
      }
    });

    it(`${chat} chat: a piece longer than three messages comes at once and the agent writes on; it is shown in order`, async () => {
      const [piece, rest] = createLongText('W', 2700).split(/(?<=W2600\s)/);
      for (const stopAfterMs of [100, 2500, 4500, 60_000]) {
        const { shown } = await stopInTheMiddle({ backend: 'Claude', chat, confirmMs: [400], texts: [], saidLater: [{ text: piece, afterMs: 0 }, { text: rest, afterMs: 50, isGoingOn: true }], stopAfterMs });
        assert.deepEqual(readWordRuns(shown), ['W 1-2700'], `stopped after ${stopAfterMs} ms`);
      }
    });

    it(`${chat} chat: an answer of seven messages comes at once; its end stays behind the messages before it, with and without a stop`, async () => {
      for (const backend of ['Claude', 'OpenCode'] as const) {
        for (const stopAfterMs of [700, 2500, 6500, 60_000]) {
          const { shown } = await stopInTheMiddle({ backend, chat, confirmMs: [180], texts: [], saidLater: [{ text: createLongText('W', 4700), afterMs: 0 }], stopAfterMs });
          assert.deepEqual(readWordRuns(shown), ['W 1-4700'], `${backend}, stopped after ${stopAfterMs} ms`);
        }
      }
    });

    it(`${chat} chat: a long answer is still being written when the bot is stopped; all of it is shown, once and in order`, async () => {
      const words = createLongText('W', 2400).split(/(?<=\s)/);
      const saidLater = Array.from({ length: 80 }, (_part, index) => ({ text: words.slice(index * 30, (index + 1) * 30).join(''), afterMs: index * 100, isGoingOn: index > 0 }));
      for (let stopAfterMs = 1000; stopAfterMs <= 13_000; stopAfterMs += 750) {
        const said = saidLater.filter(({ afterMs }) => afterMs < stopAfterMs);
        const { shown } = await stopInTheMiddle({ backend: 'Claude', chat, confirmMs: [400], isSlowInBurst: true, texts: [], saidLater: said, stopAfterMs });
        assert.deepEqual(readWordRuns(shown), [`W 1-${said.length * 30}`], `stopped after ${stopAfterMs} ms`);
      }
    });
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
  it('a private chat has the same line: a whole text joins it at once, and a live draft before the final attempt at a stop', () => {
    assert.match(getFunctionBody('queueWholeOutput'), /addWholeOutput\(q, output\);\n\s*void landGroupOutput\(q, getGroupOutputDrainDeps\(key, q\)\);/);
    assert.match(getFunctionBody('clearThreadQueues'), /void getOutboundFor\(key\)\.finalize\(key\);[^]*startFinalGroupOutputAttempt\(/);
    assert.match(getFunctionBody('finalizePendingOutputOnShutdown'), /noteGoingAway\(\);[^]*outbound\.finalize\(key\)[^]*startFinalGroupOutputAttempt\(/);
    assert.match(getFunctionBody('getGroupOutputDrainDeps'), /onAllSettled: \(\) => \{ if \(!getOutputTransport\(\)\.checkIsStreaming\(key\)\) shownAnswers\.noteAllSettled\(key\); \}/);
    assert.match(getFunctionBody('tellUnsentTexts'), /for \(const text of texts\) \{\n\s*markNeedsNewMessage\(key\);[^]*isComplete: true[^]*markNeedsNewMessage\(key\);/);
  });

  it('the messages of an answer, and the edits that grow one, are sent as such', () => {
    const groupSend = getFunctionBody('sendOutputImmediate');
    assert.match(groupSend, /editThreadMessageWithOutcome\([^\n]*\{ answerLength: chunk\.length - \(msgState\.lastMessageText\?\.length \?\? 0\) \}\)/);
    assert.match(groupSend, /replyChunkDetailed\([^\n]*\{ answerLength: chunk\.length \}\)/);
    assert.equal(getFunctionBody('replyChunkDetailed').match(/replyToThreadDetailed\([^\n]*answerLength[^\n]*\)/g)?.length, 2, 'the plain attempt too');
  });

  it('the log names what is left behind every other step of the stop', () => {
    assert.match(botSource, /releaseLock: \(\) => \{\n\s*logAnswersLeftToNextBot\(\);\n\s*\(isLockKept \? keepLockAcrossRestart : releaseLock\)\(\);/);
    assert.match(getFunctionBody('logAnswersLeftToNextBot'), /^[^]*try \{\n\s*for \(const \{ key, length \} of shownAnswers\.noteGone\(\)\) \{[^]*console\.warn\(/);
  });

  it('a bot that is killed: the text is saved as soon as the topic is on another conversation', () => {
    assert.match(getFunctionBody('switchThreadAdapter'), /await state\.setAgent\(key, next\);\n\s*noteConversationChanged\(key, options\);/);
    assert.match(getFunctionBody('persistSessionStart'), /await persistAdapterSessionIds\(key, adapter, state\);\n\s*noteConversationChanged\(key\);/, 'a start, a fork');
    assert.match(botSource, /await state\.clearAgentSessionIds\(key\);\n\s*noteConversationChanged\(key\);[^]{0,120}return t\('agent\.stopped'/, '/quit of a running OpenCode');
    assert.match(getFunctionBody('releaseConversationIds'), /await state\.clearAgentSessionIds\(key\);[^]*shownAnswers\.release\(key\);/, '/new, /quitall, leaving the folder');
  });

  it('a message that was not begun is no failure of Telegram: it may go later, and is not tried as plain text', () => {
    const send = getFunctionBody('replyToThreadDetailed');
    assert.match(send, /enqueueSend\(key, send, options\.signal, \{ answerLength: options\.answerLength \}\)/);
    assert.equal(send.match(/if \(checkIsSendNotStartedError\(\w+\)\) return \{ kind: 'failed', isRetryable: true, isCancelled: true \};/g)?.length, 2);
    assert.equal(getFunctionBody('editThreadMessageWithOutcome').match(/if \(checkIsSendNotStartedError\(\w+\)\) return 'failedForNow';/g)?.length, 2);
  });

  it('what is written while the bot goes away and cannot be sent is not tried again', () => {
    assert.match(getFunctionBody('getGroupOutputDrainDeps'), /onStalled: \(\) => \{\n[^\n]*\n\s*if \(checkIsShutdownDrain\(\)\) return;/);
  });

  it('the output step waits its whole time for what is on its way, and the times are the ones used above', () => {
    assert.match(getFunctionBody('finalizePendingOutputOnShutdown'), /const drainDeadlineMs = Date\.now\(\) \+ shutdownOutputFlushMaxMs;/);
    assert.match(botSource, /const shutdownOutputFlushMaxMs = shutdownDrainMaxMs \+ 1000;/);
  });
});
