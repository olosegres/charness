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
import { countLandedText, createShownAnswers, noteConversationFollowed, type AgentTextPosition, type SavedShownAnswer } from '../utils/shownAnswers';
import { botSource, getFunctionBody } from './botSource';

/** As in the bot: the output step of a stop, and the wait for the last sends at its end. */
const outputStepMs = 7000;
const lastSendsWaitMs = 1000;
const tickMs = 50;
/** A stop is over by then, whatever Telegram does. */
const longestStopMs = 11_000;

/** What the history of an OpenCode conversation tells; Claude's text has none and is saved itself. */
type Backend = 'Claude' | 'OpenCode';
/**
 * How the topic leaves the conversation that said `texts` while they wait: `/new`; `/quit` of a running agent; a move to Claude, a terminal
 * or — by the bot, after a limit — another backend; a fork or a blank restart of a stuck conversation. Only `/new` tells the ledger, and
 * the test does no more: nothing may hang on a way out being announced.
 */
type WayOut = 'new' | 'quit' | 'otherBackend' | 'fork';
type Chat = 'group' | 'private';

interface StopCase {
  backend: Backend;
  chat: Chat;
  /** How long Telegram takes to confirm each message, in their order; the last one goes for the rest too. */
  confirmMs: readonly number[];
  texts: readonly string[];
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
async function stopInTheMiddle({ backend, chat, confirmMs, texts, lateText, leaves }: StopCase): Promise<{ shownByTheStop: string[]; shown: string[]; stopMs: number; left: string[] }> {
  __setGlobalPacerForTest(new GlobalSendPacer(globalSendIntervalMs));
  const key = makeTelegramKey(-1001111111111, nextThreadId += 1);
  const inTopic: string[] = [];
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
    getConversationId: () => conversationId,
  });
  /** Prompts (no text) and answers, numbered through all conversations. */
  const history: { sessionId: string; text: string }[] = [];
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
  const leaveConversation = ({ by, nextText }: { by: WayOut; nextText?: string }): void => {
    if (by === 'new') shownAnswers.release(key);
    if (backend === 'OpenCode') conversationId = by === 'new' || by === 'fork' ? 'ses_2' : null;
    if (nextText === undefined) return;
    const prompt = addToHistory('');
    if (prompt) noteConversationFollowed({ getPosition: () => shownAnswers.getMark(key)?.position ?? null, passOver: shownAnswers.notePassedOver, forget: shownAnswers.forget }, key, prompt.sessionId, `prompt ${prompt.partId}`);
    sendText(nextText);
  };
  for (const text of texts) sendText(text);
  if (leaves && leaves.afterMs === undefined) leaveConversation(leaves);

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
  const toldByTheNextBot = [...saved.unsentTexts, ...readHistoryAsTheNextBot(history, conversationId, saved.mark?.position ?? null)];
  // Leave nothing behind for the next case: the send queues are the process's.
  mock.timers.tick(60_000);
  for (let turn = 0; turn < texts.length; turn += 1) await flushPromises();
  return { shownByTheStop, shown: [...shownByTheStop, ...toldByTheNextBot], stopMs, left };
}

/** What a restarted bot tells from the history: of the conversation it opens, behind the saved place — nothing without a place in that very one. */
function readHistoryAsTheNextBot(history: readonly { sessionId: string; text: string }[], conversationId: string | null, position: AgentTextPosition | null): string[] {
  if (position === null || position.sessionId !== conversationId) return [];
  const reached = position.partId === null ? Number(position.messageId.replace('prompt ', '')) : Number(position.partId);
  const rest = position.partId === null ? '' : history[reached - 1].text.slice(position.length);
  return [rest, ...history.slice(reached).filter(({ sessionId }) => sessionId === conversationId).map(({ text }) => text)].filter((text) => text !== '');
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

  for (const backend of ['Claude', 'OpenCode'] as const) {
    it(`${backend}, /new: what the old conversation still had to say is kept for no bot and goes out as long as the stop lasts; the new answer is told once`, async () => {
      for (const chat of ['group', 'private'] as const) {
        const { shownByTheStop, shown } = await stopInTheMiddle({ backend, chat, confirmMs: [3000], texts: ['Old one.', 'Old two.', 'Old three.'], leaves: { by: 'new', nextText: 'New.' } });
        assert.deepEqual(shownByTheStop, ['Old one.', 'Old two.', 'Old three.'], chat);
        assert.deepEqual(shown, ['Old one.', 'Old two.', 'Old three.', 'New.'], chat);
      }
    });

    for (const [by, what] of [['otherBackend', 'the topic moves to another backend'], ['quit', '/quit of the running agent'], ['fork', 'a stuck conversation goes on in a fork']] as const) {
      it(`${backend}, ${what} while text waits: all of it is shown, before the stop or after the start, and once`, async () => {
        for (const chat of ['group', 'private'] as const) {
          for (const nextText of by === 'quit' ? [undefined] : [undefined, 'Next.']) {
            for (const afterMs of [undefined, 500, 2500, 6500]) {
              const { shownByTheStop, shown } = await stopInTheMiddle({ backend, chat, confirmMs: [1900, 5000], texts: ['A.', 'B.', 'C.'], leaves: { by, afterMs, nextText } });
              const when = `${chat} chat, ${afterMs === undefined ? 'before the stop' : `${afterMs} ms into it`}, ${nextText ?? 'nothing said after it'}`;
              assert.deepEqual(shown, ['A.', 'B.', 'C.', ...(nextText === undefined ? [] : [nextText])], when);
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

  it('what is left goes by the conversation the next bot opens, looked up at the save, and is saved a last time behind every other step', () => {
    assert.match(botSource, /getConversationId: \(key\) => \{\n\s*const agent = state\.getAgent\(key\);\n\s*return agent\?\.name === openCodeAdapterName \? agent\.opencodeSessionId \?\? null : null;/);
    assert.match(getFunctionBody('reattachExistingSessions'), /if \(!agent \|\| agent\.name !== 'opencode' \|\| !agent\.opencodeSessionId\) return \[\];[^]*resumeSession\(key, workDir, sessionId, \{ isBotRestart: true \}\)/);
    assert.match(botSource, /releaseLock: \(\) => \{\n\s*leaveAnswersToNextBot\(\);\n\s*\(isLockKept \? keepLockAcrossRestart : releaseLock\)\(\);/);
    assert.match(getFunctionBody('leaveAnswersToNextBot'), /^[^]*try \{\n\s*for \(const \{ key, length \} of shownAnswers\.noteGone\(\)\) \{[^]*console\.warn\(/);
  });

  it('a bot that is killed: the text is saved as soon as the topic is on another conversation', () => {
    assert.match(getFunctionBody('switchThreadAdapter'), /await state\.setAgent\(key, next\);\n\s*noteConversationChanged\(key\);/);
    assert.match(getFunctionBody('persistSessionStart'), /await persistAdapterSessionIds\(key, adapter, state\);\n\s*noteConversationChanged\(key\);/, 'a start, a fork');
    assert.match(botSource, /await state\.clearAgentSessionIds\(key\);\n\s*noteConversationChanged\(key\);[^]{0,120}return t\('agent\.stopped'/, '/quit of a running OpenCode');
    assert.match(getFunctionBody('releaseConversationIds'), /await state\.clearAgentSessionIds\(key\);[^]*shownAnswers\.release\(key\);/, '/new, /quitall, leaving the folder');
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
