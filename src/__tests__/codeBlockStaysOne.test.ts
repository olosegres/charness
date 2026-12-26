/**
 * @description A code block of an answer stays one block, whatever moment the answer is cut at (TGC-131): the bot is killed and started again,
 * the person writes while the agent is in the middle of the block, a private chat's draft is finished at a pause or is full. What the topic
 * shows is read as a person sees it.
 *
 * The adapter, the ledger, the transports and the splitting are the real ones, wired as in `bot.ts`, over a real log. A pause Telegram asks
 * for: `sendOutcome.test.ts`. The same with a real bot: `adoptReplayE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeJsonStreamAdapter, streamOutputBatchMs, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { MAX_MESSAGE_LEN, splitMessage } from '../connectors/telegram/messageSplit';
import { glueBacklogFrames } from '../connectors/telegram/outputBacklogGlue';
import { addPendingOutput, checkHasPendingOutput, getOutputFlushPlan } from '../connectors/telegram/outputFlushPlan';
import { createOutputTransport } from '../connectors/telegram/output/createOutputTransport';
import { withShownAnswers } from '../connectors/telegram/output/withShownAnswers';
import { renderAgentHtml } from '../connectors/telegram/renderAgentHtml';
import { sendOutputChunks } from '../connectors/telegram/sendOutcome';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { OutboundHints } from '../platform/outbound';
import { keyToString, type SessionKey } from '../sessionKey';
import { FINALIZE_IDLE_MS } from '../utils/draftFinalize';
import { createGroupOutputBacklog, landGroupOutput, type GroupOutputDrainDeps } from '../utils/groupOutputBacklog';
import { createStdoutTailState, getJsonStreamSessionPaths, resolveAdoptedTail } from '../utils/jsonStreamHost';
import { countLandedText, createShownAnswers, type SavedShownAnswer } from '../utils/shownAnswers';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { botSource, getFunctionBody } from './botSource';
import { createCodeLines, readShownLines, readShownWords } from './shownCodeBlocks';

const key: SessionKey = makeTelegramKey(-1001111111111, 77);
const sessionId = 'sess-block';
/** A tick past the adapter's batch window. */
const batchWindowWithMarginMs = streamOutputBatchMs + 50;

const answer = `Look:\n\`\`\`js\n${createCodeLines(9).join('\n')}\n\`\`\`\nAnd:\n\`\`\`\nrunNext();\n\`\`\`\n\nAfter it.`;
const expectedWords = ['Look:', `code: ${createCodeLines(9).join('').replace(/\s/g, '')}`, 'And:', 'code: runNext();', 'Afterit.'];

/** `text` in pieces as Claude streams it: words and signs, a fence never cut (`codeBlocks.test.ts` has that). */
function getPieces(text: string): string[] {
  return text.match(/`+|\s+|[^`\s]+/g) ?? [];
}

function createTextLine(text: string): string {
  return `${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } }, parent_tool_use_id: null })}\n`;
}

describe('a code block of an answer stays one block', () => {
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-block-'));
    logPath = getJsonStreamSessionPaths(dir).stdoutFile;
    fs.writeFileSync(logPath, '');
  });
  afterEach(() => {
    mock.timers.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A topic and what is on the disk: they outlive a bot. */
  function createTopic() {
    const saved: SavedShownAnswer = { mark: null, unsentTexts: [], logTail: { sessionId, offsetBytes: 0 } };
    fs.writeFileSync(logPath, '');
    return { messages: new Map<number, string>(), saved };
  }

  function startBot(topic: ReturnType<typeof createTopic>, isPrivateChat: boolean) {
    let isAlive = true;
    const adoptedTail = resolveAdoptedTail(topic.saved.logTail ?? null, sessionId, fs.statSync(logPath).size);
    const adapter = new ClaudeJsonStreamAdapter();
    const session: StreamSession = createStreamSessionFixture({
      key, sessionId, paths: getJsonStreamSessionPaths(dir), tail: createStdoutTailState(adoptedTail.startOffset),
      lastPersistedTailOffset: adoptedTail.startOffset, answerCodeBlock: adoptedTail.answerCodeBlock,
    });
    adapter['sessions'].set(keyToString(key), session);

    const msgState: { lastMessageId: number | null; lastMessageText: string | null; needsNewMessage: boolean } = { lastMessageId: null, lastMessageText: null, needsNewMessage: true };
    const backlog = createGroupOutputBacklog();
    const ledger = createShownAnswers<SessionKey>({
      getKeyId: keyToString,
      load: () => topic.saved,
      save: (_key, next) => { if (isAlive) topic.saved = next; },
      getHeldText: () => null,
      getConversationId: () => 'ses_1',
    });
    const markNeedsNewMessage = (): void => {
      msgState.needsNewMessage = true;
      ledger.closeMessage(key);
    };
    const postMessage = (text: string): number => {
      const id = topic.messages.size + 1;
      topic.messages.set(id, text);
      return id;
    };
    const measure = (text: string): number => renderAgentHtml(text).length;
    /** While set, Telegram takes the message and the bot gives up waiting for its answer once this resolves. */
    let unansweredSend: Promise<void> | null = null;
    const drainDeps: GroupOutputDrainDeps = {
      sendSegment: ({ output, isContinuation, startsNewMessage }) => {
        const plan = getOutputFlushPlan({ output, isContinuation, needsNewMessage: startsNewMessage, lastMessageId: msgState.lastMessageId, lastMessageText: msgState.lastMessageText, ...ledger.getOpenCodeBlock(key) });
        return sendOutputChunks(plan.chunks, plan.shouldEditFirstChunk, msgState, {
          editLastMessage: async (id, chunk) => {
            topic.messages.set(id, chunk);
            return 'edited';
          },
          sendChunk: async (chunk) => {
            const messageId = postMessage(chunk);
            if (!unansweredSend) return { kind: 'sent', messageId };
            await unansweredSend;
            return { kind: 'unknown' };
          },
          onLanded: (landed) => ledger.noteLanded(key, landed, null),
          newText: plan.newText,
        });
      },
      onStalled: () => assert.fail('nothing is refused'),
      onDropped: () => assert.fail('nothing is dropped'),
      onSendError: (error) => assert.fail(error),
    };
    const transport = createOutputTransport('both', {
      queueOutput: (_key, output, isContinuation, _isFinal, _isComplete, startsNewParagraph) => addPendingOutput(backlog, msgState, { output, isContinuation, startsNewParagraph }),
      sendAgentChunks: async (_key, chunks) => {
        for (const chunk of glueBacklogFrames(chunks, MAX_MESSAGE_LEN, measure)) {
          if (!isAlive) return;
          postMessage(chunk);
          ledger.noteLanded(key, countLandedText(chunk), null);
        }
      },
      getThreadMessageState: () => msgState,
      checkSupportsDraft: () => true,
      checkOutputsDeltas: () => true,
      checkIsGeneral: () => false,
      checkIsDmKey: () => isPrivateChat,
      callSendMessageDraft: async () => undefined,
      splitMessage,
      renderAgentHtml,
      maxMessageLength: MAX_MESSAGE_LEN,
      finalizeGroupOutput: async () => undefined,
    });
    const shownTransport = withShownAnswers(transport, {
      shownAnswers: ledger,
      checkOutputsDeltas: () => true,
      checkIsMessageOpen: () => !msgState.needsNewMessage && (isPrivateChat ? transport.checkIsStreaming(key) : msgState.lastMessageId !== null || backlog.isDraining || checkHasPendingOutput(backlog)),
    });
    adapter.setJsonStreamTailWriter((_key, tail) => ledger.noteLogRead(key, tail));
    adapter.on('output', (_key: SessionKey, text: string, meta?: OutboundHints) => {
      // As in `handleAgentOutput`: a blank text is dropped, and one behind a tool call opens a message.
      if (!text.trim()) return;
      if (meta?.startsNewMessage) markNeedsNewMessage();
      shownTransport.deliverOutput(key, text, meta);
    });
    ledger.tellUnsentTexts(key, (texts) => {
      for (const text of isPrivateChat ? [texts.join('\n\n')] : texts) {
        markNeedsNewMessage();
        shownTransport.deliverOutput(key, text, { isComplete: true });
        markNeedsNewMessage();
      }
    });

    return {
      markNeedsNewMessage,
      read: () => {
        adapter['drainStdoutTail'](session);
        mock.timers.tick(batchWindowWithMarginMs);
      },
      send: () => (isPrivateChat ? transport.finalizeInFlight(key) : landGroupOutput(backlog, drainDeps)),
      /** Send what waits; Telegram's answer does not come, and `meanwhile` happens before the bot gives up. */
      sendUnanswered: async (meanwhile: () => void) => {
        let giveUp = (): void => {};
        unansweredSend = new Promise((resolve) => { giveUp = resolve; });
        const landing = landGroupOutput(backlog, drainDeps);
        meanwhile();
        giveUp();
        await landing;
        unansweredSend = null;
      },
      kill: () => { isAlive = false; },
    };
  }

  const write = (pieces: readonly string[]): void => fs.appendFileSync(logPath, pieces.map(createTextLine).join(''));

  for (const isPrivateChat of [false, true]) {
    const surface = isPrivateChat ? 'private chat' : 'topic';

    it(`${surface}: the bot is killed after any piece, with the last pieces sent or still waiting`, async () => {
      const pieces = getPieces(answer);
      for (let killedAfter = 1; killedAfter < pieces.length; killedAfter += 1) {
        for (const waitingCount of [0, 3]) {
          const topic = createTopic();
          const before = startBot(topic, isPrivateChat);
          const sentCount = Math.max(0, killedAfter - waitingCount);
          write(pieces.slice(0, sentCount));
          before.read();
          await before.send();
          for (const piece of pieces.slice(sentCount, killedAfter)) {
            write([piece]);
            before.read();
          }
          before.kill();

          const next = startBot(topic, isPrivateChat);
          await next.send();
          write(pieces.slice(killedAfter));
          next.read();
          await next.send();
          const shown = readShownWords([...topic.messages.values()]);
          assert.deepEqual(shown, expectedWords, `killed after ${JSON.stringify(pieces.slice(0, killedAfter).join('').slice(-20))}, ${waitingCount} pieces waiting`);
        }
      }
    });

    it(`${surface}: the person writes to the agent after any piece`, async () => {
      const pieces = getPieces(answer);
      for (let writtenAfter = 1; writtenAfter < pieces.length; writtenAfter += 1) {
        const topic = createTopic();
        const bot = startBot(topic, isPrivateChat);
        write(pieces.slice(0, writtenAfter));
        bot.read();
        bot.markNeedsNewMessage();
        write(pieces.slice(writtenAfter));
        bot.read();
        await bot.send();
        assert.deepEqual(readShownWords([...topic.messages.values()]), expectedWords, `written after ${JSON.stringify(pieces.slice(0, writtenAfter).join('').slice(-20))}`);
      }
    });
  }

  it('group: Telegram gives no answer to the message that ends after any piece, and the agent writes on during the wait or after it', async () => {
    const pieces = getPieces(answer);
    for (let sentAfter = 1; sentAfter < pieces.length; sentAfter += 1) {
      for (const isReadDuringWait of [true, false]) {
        const topic = createTopic();
        const bot = startBot(topic, false);
        write(pieces.slice(0, sentAfter));
        bot.read();
        const readRest = (): void => {
          write(pieces.slice(sentAfter));
          bot.read();
        };
        await bot.sendUnanswered(() => { if (isReadDuringWait) readRest(); });
        if (!isReadDuringWait) readRest();
        await bot.send();
        const when = `no answer after ${JSON.stringify(pieces.slice(0, sentAfter).join('').slice(-20))}, the rest read ${isReadDuringWait ? 'during the wait' : 'after it'}`;
        assert.deepEqual(readShownWords([...topic.messages.values()]), expectedWords, when);
      }
    }
  });

  it('private chat: the agent pauses after any piece, and the draft is finished as a message', async () => {
    const pieces = getPieces(answer);
    for (let pausedAfter = 1; pausedAfter < pieces.length; pausedAfter += 1) {
      const topic = createTopic();
      const bot = startBot(topic, true);
      write(pieces.slice(0, pausedAfter));
      bot.read();
      mock.timers.tick(FINALIZE_IDLE_MS);
      assert.equal(topic.messages.size, pieces.slice(0, pausedAfter).join('').trim() === '' ? 0 : 1, 'the pause ends the message');
      write(pieces.slice(pausedAfter));
      bot.read();
      await bot.send();
      assert.deepEqual(readShownWords([...topic.messages.values()]), expectedWords, `paused after ${JSON.stringify(pieces.slice(0, pausedAfter).join('').slice(-20))}`);
    }
  });

  it('private chat: a block longer than a message', async () => {
    const lines = createCodeLines(450);
    const topic = createTopic();
    const bot = startBot(topic, true);
    write(['Look:\n```js\n']);
    for (let from = 0; from < lines.length; from += 20) {
      write([`${lines.slice(from, from + 20).join('\n')}\n`]);
      bot.read();
    }
    write(['```\n\nAfter it.']);
    bot.read();
    await bot.send();
    const messages = [...topic.messages.values()];
    assert.ok(messages.length >= 3, 'it takes several messages');
    assert.deepEqual(readShownLines(messages), ['Look:', 'code: lines 0-449', 'After it.']);
    assert.ok(!readShownWords(messages).includes('empty block'));
  });

  it('a tool call ends the text: a block the agent never closed does not go on in the next', async () => {
    const topic = createTopic();
    const bot = startBot(topic, false);
    write(['Look:\n```js\nrunFirst();']);
    fs.appendFileSync(logPath, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] }, parent_tool_use_id: null })}\n`);
    write(['Another text.']);
    bot.read();
    assert.equal(topic.saved.logTail?.openCodeBlock, undefined);
    bot.kill();
    const next = startBot(topic, false);
    write([' And more.']);
    next.read();
    await next.send();
    assert.deepEqual(readShownWords([...topic.messages.values()]).slice(-1), ['Anothertext.Andmore.']);
  });

  it('the bot sends every agent text this way, and knows whether a message is open', () => {
    assert.match(botSource, /registerOutputTransport\(withShownAnswers\(transport, \{ shownAnswers, checkOutputsDeltas: checkAdapterOutputsDeltas, checkIsMessageOpen: checkIsOutputMessageOpen \}\)\);/);
    const body = getFunctionBody('checkIsOutputMessageOpen');
    assert.match(body, /if \(needsNewMessage\) return false;\s*if \(checkIsDmKey\(key\)\) return getOutputTransport\(\)\.checkIsStreaming\(key\);/);
    // Whether that message is still there is asked when the text is sent.
    assert.match(getFunctionBody('sendOutputImmediate'), /getOutputFlushPlan\(\{[^}]*\.\.\.shownAnswers\.getOpenCodeBlock\(key\),\s*\}\);[^]*newText,\s*\}\);/);
    assert.match(body, /lastMessageId !== null \|\| \(q !== undefined && \(q\.isDraining \|\| checkHasPendingOutput\(q\)\)\)/);
  });
});
