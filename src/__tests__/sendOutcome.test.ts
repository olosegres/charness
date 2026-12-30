/**
 * @description `connectors/telegram/sendOutcome.ts`: what the bot does with each way a send or an edit ends — above all the
 * UNKNOWN outcome of a call the Bot API did not answer within the send queue's deadline, which may or may not have landed and
 * so is never made twice. The output flush's chunk loop (`sendOutputChunks`) is driven with fake ports that record every call.
 * A code block cut into messages stays a code block over several flushes, also when Telegram asked the bot to wait (429) in the middle
 * of it; after a restart: `shownAnswers.test.ts`. An edit Telegram refuses for a while is made later: nothing it showed comes again (TGC-146).
 * A new message keeps its formatting unless Telegram refuses the message (TGC-168; the same at process level: `openCodeHtmlFallbackE2e`).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import type { QuestionPostOutcome } from '../connectors/telegram/commands/questionSetAside';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_MESSAGE_LEN, RENDERED_CHUNK_CAP } from '../connectors/telegram/messageSplit';
import { addPendingOutput, getNewestPendingSeq, getOutputFlushPlan } from '../connectors/telegram/outputFlushPlan';
import { checkIsReplyLost, getCallerEditResult, getMessageChunkOutcome, sendOutputChunks, type OutputMessageCursor, type ThreadEditOutcome, type ThreadSendOutcome } from '../connectors/telegram/sendOutcome';
import { getCodeBlockState, getOpenCodeBlockField } from '../utils/codeBlocks';
import { createGroupOutputBacklog, landGroupOutput, startFinalGroupOutputAttempt, waitForGroupOutputSettled, type GroupOutputBacklog, type GroupOutputDrainDeps } from '../utils/groupOutputBacklog';
import { checkIsAbortError } from '../utils';
import { checkIsSendNotStartedError, checkIsSendOutcomeUnknownError, RateLimitedError, SendNotStartedError, SendOutcomeUnknownError } from '../rateLimiter';
import { getFailedSendOutcome, getSendFailureReason } from '../connectors/telegram/telegramFailureRetry';
import { checkIsApiError, getErrorDescription } from '../sendErrorClassifier';
import type { LandedText } from '../utils/shownAnswers';
import { createBotFunctions } from './botSource';
import { countShownBlocks, createCodeLines, readShownLines, readShownWords } from './shownCodeBlocks';

/** Ports that answer each call with the next scripted outcome and record it, in order. */
function createPorts(edits: ThreadEditOutcome[], sends: ThreadSendOutcome[]) {
  const calls: string[] = [];
  return {
    calls,
    ports: {
      editLastMessage: async (messageId: number, chunk: string) => {
        calls.push(`edit #${messageId}: ${chunk}`);
        return edits.shift() ?? 'edited';
      },
      sendChunk: async (chunk: string) => {
        calls.push(`send: ${chunk}`);
        return sends.shift() ?? { kind: 'sent' as const, messageId: 900 };
      },
      newText: '',
    },
  };
}

// «Not linked» is decided by the id the answer names, never by whether it names one: in a forum topic the Bot API puts the topic's root
// message there for every plain post, so a deleted question would read as linked.
describe('checkIsReplyLost', () => {
  it('linked: the sent message replies to the message asked for', () => {
    assert.equal(checkIsReplyLost({ reply_to_message: { message_id: 50 } }, 50), false);
  });

  it('lost: the sent message carries the topic\'s root message, as any plain post in a topic does', () => {
    assert.equal(checkIsReplyLost({ reply_to_message: { message_id: 9 } }, 50), true);
  });

  it('lost: the sent message replies to nothing, as a plain post in General or a private chat', () => {
    assert.equal(checkIsReplyLost({}, 50), true);
  });
});

describe('getMessageChunkOutcome', () => {
  it('a message that may have landed although its connection broke is of unknown outcome: a batch never sends it again', () => {
    const outcome = getMessageChunkOutcome({ kind: 'failed', isRetryable: true, isPossiblyLanded: true, reason: 'read ECONNRESET' });
    assert.deepEqual(outcome, { kind: 'unknown', reason: 'read ECONNRESET' });
  });

  it('a message taken back before it was sent is «cancelled», neither failed nor unknown: the batch names it as not sent', () => {
    assert.deepEqual(getMessageChunkOutcome({ kind: 'failed', isRetryable: false, isCancelled: true }), { kind: 'cancelled' });
  });

  it('the other outcomes keep their kind and always say why', () => {
    assert.deepEqual(getMessageChunkOutcome({ kind: 'sent', messageId: 7 }), { kind: 'sent', messageId: 7 });
    assert.deepEqual(getMessageChunkOutcome({ kind: 'sent', messageId: 7, isReplyLost: true }), { kind: 'sent', messageId: 7, isReplyLost: true });
    assert.deepEqual(getMessageChunkOutcome({ kind: 'failed', isRetryable: true, reason: 'Bad Gateway' }), { kind: 'failed', isRetryable: true, reason: 'Bad Gateway' });
    assert.deepEqual(getMessageChunkOutcome({ kind: 'failed', isRetryable: false }), { kind: 'failed', isRetryable: false, reason: 'no reason given' });
    assert.deepEqual(getMessageChunkOutcome({ kind: 'unknown', reason: 'no answer in 60000 ms' }), { kind: 'unknown', reason: 'no answer in 60000 ms' });
  });
});

describe('getCallerEditResult', () => {
  it('an edit of unknown outcome counts as made — a caller must not post the content anew', () => {
    assert.equal(getCallerEditResult('unknown'), 'edited');
  });

  it('one that may pass later is a failed one to them: they post what they show anew, not add words to it', () => {
    assert.equal(getCallerEditResult('failedForNow'), 'failed');
  });

  it('every other outcome is passed on as it is', () => {
    assert.deepEqual((['edited', 'gone', 'failed'] as const).map(getCallerEditResult), ['edited', 'gone', 'failed']);
  });
});

describe('sendOutputChunks', () => {
  it('a continuation edits the last message, then sends the rest as messages of their own', async () => {
    const cursor: OutputMessageCursor = { lastMessageId: 7, lastMessageText: 'Hello' };
    const { ports, calls } = createPorts([], [{ kind: 'sent', messageId: 8 }]);

    const result = await sendOutputChunks(['Hello world', 'next'], true, cursor, ports);

    assert.deepEqual(calls, ['edit #7: Hello world', 'send: next']);
    assert.deepEqual(result, { unsentRemainder: null });
    assert.deepEqual(cursor, { lastMessageId: 8, lastMessageText: 'next' });
  });

  it('an edit whose outcome is UNKNOWN counts as made: the text is NOT sent fresh (it could appear twice)', async () => {
    const cursor: OutputMessageCursor = { lastMessageId: 7, lastMessageText: 'Hello' };
    const { ports, calls } = createPorts(['unknown'], []);

    const result = await sendOutputChunks(['Hello world'], true, cursor, ports);

    assert.deepEqual(calls, ['edit #7: Hello world'], 'no fresh send of the text');
    assert.deepEqual(result, { unsentRemainder: null });
    assert.deepEqual(cursor, { lastMessageId: 7, lastMessageText: 'Hello world' }, 'the next continuation edits the whole message again');
  });

  it('an edit that FAILED sends every chunk fresh: the full text still reaches the user', async () => {
    const cursor: OutputMessageCursor = { lastMessageId: 7, lastMessageText: 'Hello' };
    const { ports, calls } = createPorts(['gone'], [{ kind: 'sent', messageId: 8 }]);

    await sendOutputChunks(['Hello world'], true, cursor, ports);

    assert.deepEqual(calls, ['edit #7: Hello world', 'send: Hello world']);
  });

  it('an edit Telegram refuses for a while is made once more, then its new words are left for later: what the message shows is not sent again (TGC-146)', async () => {
    const cursor: OutputMessageCursor = { lastMessageId: 7, lastMessageText: 'Hello' };
    const passed = createPorts(['failedForNow', 'edited'], []);
    assert.deepEqual(await sendOutputChunks(['Hello world'], true, cursor, { ...passed.ports, newText: ' world' }), { unsentRemainder: null });
    assert.deepEqual([passed.calls, cursor], [['edit #7: Hello world', 'edit #7: Hello world'], { lastMessageId: 7, lastMessageText: 'Hello world' }]);

    const refused = createPorts(['failedForNow', 'failedForNow'], []);
    const result = await sendOutputChunks(['Hello world, and', 'more'], true, cursor, { ...refused.ports, newText: ', and more' });
    assert.deepEqual(refused.calls, ['edit #7: Hello world, and', 'edit #7: Hello world, and'], 'nothing is sent as a message of its own');
    assert.deepEqual(result, { unsentRemainder: ', and more', isRetryable: true, isContinuation: true });
    assert.deepEqual(cursor, { lastMessageId: 7, lastMessageText: 'Hello world' }, 'the message the words go into later');
  });

  it('a chunk whose outcome is UNKNOWN counts as sent: never sent again, nothing left over, and the next text opens a new message', async () => {
    const cursor: OutputMessageCursor = { lastMessageId: 7, lastMessageText: 'earlier' };
    const { ports, calls } = createPorts([], [{ kind: 'unknown' }, { kind: 'sent', messageId: 9 }]);

    const result = await sendOutputChunks(['first', 'second'], false, cursor, ports);

    assert.deepEqual(calls, ['send: first', 'send: second'], 'each chunk once, and the run goes on');
    assert.deepEqual(result, { unsentRemainder: null });
    assert.deepEqual(cursor, { lastMessageId: 9, lastMessageText: 'second' });
  });

  it('after an UNKNOWN last chunk there is no message to continue', async () => {
    const cursor: OutputMessageCursor = { lastMessageId: 7, lastMessageText: 'earlier' };
    const { ports } = createPorts([], [{ kind: 'unknown' }]);

    await sendOutputChunks(['only'], false, cursor, ports);

    assert.deepEqual(cursor, { lastMessageId: null, lastMessageText: null });
  });

  it('a chunk that FAILED stops the run: it and the rest, as the agent wrote them, are the remainder, retryable as the failure says', async () => {
    const cursor: OutputMessageCursor = { lastMessageId: null, lastMessageText: null };
    const retryable = createPorts([], [{ kind: 'sent', messageId: 1 }, { kind: 'failed', isRetryable: true }]);

    assert.deepEqual(await sendOutputChunks(['a', 'b', 'c'], false, cursor, { ...retryable.ports, newText: 'a\nb\nc' }), { unsentRemainder: 'b\nc', isRetryable: true });
    assert.deepEqual(retryable.calls, ['send: a', 'send: b'], 'c is not tried after b failed');

    const refused = createPorts([], [{ kind: 'failed', isRetryable: false }]);
    assert.deepEqual(await sendOutputChunks(['x'], false, { lastMessageId: null, lastMessageText: null }, { ...refused.ports, newText: 'x' }), { unsentRemainder: 'x', isRetryable: false });
  });
});

describe('sendOutputChunks: what it tells of the text that landed', () => {
  it('after every message, with only the new words of an edit; the cursor keeps the last text without the fence the split added', async () => {
    const landed: number[] = [];
    const { ports } = createPorts([], []);
    const cursor: OutputMessageCursor = { lastMessageId: 5, lastMessageText: 'ab' };
    await sendOutputChunks(['abc', '```\nde\n```'], true, cursor, { ...ports, onLanded: ({ letterCount }) => landed.push(letterCount), newText: 'c\n```\nde' });
    assert.deepEqual(landed, [1, 2]);
    assert.equal(cursor.lastMessageText, '```\nde');
  });

  it('a fence the split added is not told as the text\'s own: its own is still to come', async () => {
    const endingTickCounts: number[] = [];
    const { ports } = createPorts([], []);
    const onLanded = ({ endingTickCount }: LandedText): void => { endingTickCounts.push(endingTickCount); };
    const chunks = ['```\nabc\n```', '```\nde\n```'];
    await sendOutputChunks(chunks, false, { lastMessageId: null, lastMessageText: null }, { ...ports, onLanded, newText: '```\nabc\nde' });
    await sendOutputChunks(chunks, false, { lastMessageId: null, lastMessageText: null }, { ...ports, onLanded, newText: '```\nabc\nde\n```' });
    assert.deepEqual([endingTickCounts[1], endingTickCounts[3]], [0, 3], 'the last message of a block still open, then of one that has ended');
  });

  it('an edit the message could not take: its text is sent, and only the new words count', async () => {
    const landed: number[] = [];
    const { ports } = createPorts(['failed'], []);
    await sendOutputChunks(['abc'], true, { lastMessageId: 5, lastMessageText: 'ab' }, { ...ports, onLanded: ({ letterCount }) => landed.push(letterCount) });
    assert.deepEqual(landed, [1]);
  });
});

describe('sendOutputChunks: a code block over several flushes', () => {
  /** Flush `texts` one after the other into one growing message, as the bot does; what the topic was sent, and the cursor. */
  async function flushAll(texts: string[]) {
    const cursor: OutputMessageCursor = { lastMessageId: null, lastMessageText: null };
    const { ports, calls } = createPorts([], []);
    for (const output of texts) {
      const plan = getOutputFlushPlan({ output, isContinuation: true, needsNewMessage: false, ...cursor });
      await sendOutputChunks(plan.chunks, plan.shouldEditFirstChunk, cursor, { ...ports, newText: output });
    }
    return { calls, cursor };
  }

  it('its own closing fence, come in a short last piece, stays: the text after it stands outside of the block', async () => {
    const block = 'Run this command to look at everything the service has written:\n```bash\njournalctl --user -u example';
    const { calls, cursor } = await flushAll([block, '\n```', '\n\nThen restart.']);
    assert.equal(calls.at(-1), `edit #900: ${block}\n\`\`\`\n\nThen restart.`);
    assert.equal(cursor.lastMessageText, `${block}\n\`\`\`\n\nThen restart.`);
  });

  it('cut into messages, the end of it closed by its own fence stays closed, however short; one still open goes on inside', async () => {
    const lines = '```js\n' + 'const value = 1;\n'.repeat(235);
    const closed = await flushAll([`${lines}de\n\`\`\``]);
    assert.equal(closed.calls.length, 2, 'the block takes two messages');
    assert.match(closed.cursor.lastMessageText ?? '', /^```\n[^]*de\n```$/);

    const open = await flushAll([`${lines}de`, 'f']);
    assert.match(open.calls.at(-1) ?? '', /^edit #900: ```\n[^]*def(\n```)?$/);
    const single = await flushAll(['A block opens:\n```', 'js\nlet a;']);
    assert.equal(single.cursor.lastMessageText, 'A block opens:\n```js\nlet a;', 'a fence that opens a block is not taken for one the cut added');
  });

  it('grown over the limit by an edit: what the message showed already says whether the block is open', async () => {
    const shown = '```js\n' + 'const value = 1;\n'.repeat(230);
    const more = 'const value = 2;\n'.repeat(10);
    const open = await flushAll([shown, `${more}de`, 'f']);
    assert.match(open.cursor.lastMessageText ?? '', /^```\n[^]*\ndef$/);
    const closed = await flushAll([shown, `${more}de\n\`\`\``, '\nAfter it.']);
    assert.match(closed.cursor.lastMessageText ?? '', /^```\n[^]*\nde\n```\nAfter it\.$/);
  });

  it('a short last message that begins with a fence the cut added', async () => {
    const cursor: OutputMessageCursor = { lastMessageId: null, lastMessageText: null };
    const { ports } = createPorts([], []);
    await sendOutputChunks(['```\nabc\n```', '```\nde\n```'], false, cursor, { ...ports, newText: '```\nabc\nde\n```' });
    assert.equal(cursor.lastMessageText, '```\nde\n```');
  });
});

describe('Telegram asks the bot to wait in the middle of an answer', () => {
  /**
   * What ends right behind the last text: the conversation (`/quit`), only its process (after its turn, or after an idle hour), an OpenCode
   * process `/sleep` or a move to another account stops, the process and then the topic (its folder is left, it is deleted), or the bot itself.
   */
  type TopicEnd = 'conversation' | 'process' | 'processBySleep' | 'processByAccountMove' | 'processThenTopic' | 'bot';

  function endTopic(end: TopicEnd, backlog: GroupOutputBacklog, deps: GroupOutputDrainDeps): Promise<void> {
    if (end === 'bot') return startFinalGroupOutputAttempt(backlog, deps);
    const topicId = 'topic';
    const lastSeq = getNewestPendingSeq(backlog);
    const bot = createBotFunctions<'clearThreadQueues' | 'clearGoneProcessFrames' | 'handleAgentStopped' | 'handleAgentSuspended' | 'clearInMemoryThreadState', [string]>(
      ['clearThreadQueues', 'clearGoneProcessFrames', 'handleAgentStopped', 'handleAgentSuspended', 'clearInMemoryThreadState'],
      {
        keyToString: (key: string) => key,
        outputQueues: new Map([[topicId, backlog]]),
        getGroupOutputDrainDeps: () => deps,
        landGroupOutput,
        startFinalGroupOutputAttempt,
        topicsBeingPutToSleep: new Set(end === 'processBySleep' ? [topicId] : []),
        openCodeAccountMoveStops: new Set(end === 'processByAccountMove' ? [topicId] : []),
      },
    );
    if (end === 'process' || end === 'processThenTopic') bot.handleAgentSuspended(topicId);
    else bot.handleAgentStopped(topicId);
    if (end === 'processThenTopic') bot.clearInMemoryThreadState(topicId);
    return waitForGroupOutputSettled(backlog, lastSeq);
  }

  /**
   * The messages a topic shows once the agent wrote `texts`, one after the other, sent as the bot sends them. Telegram answers the sends
   * numbered in `refusedSends`, and the edits in `refusedEdits`, with a 429: what they carried is put back and tried again. `end` comes right
   * behind the last text: the bot's own handler of a process that is gone runs, or the `bot` itself goes away.
   */
  async function showInTopic(texts: readonly string[], refusedSends: readonly number[], refusedEdits: readonly number[] = [], end?: TopicEnd): Promise<string[]> {
    const cursor: OutputMessageCursor = { lastMessageId: null, lastMessageText: null };
    const messages = new Map<number, string>();
    let sendCount = 0;
    let editCount = 0;
    let landedText = '';
    const backlog = createGroupOutputBacklog();
    const deps: GroupOutputDrainDeps = {
      sendSegment: async ({ output, isContinuation, startsNewMessage }) => {
        const plan = getOutputFlushPlan({ output, isContinuation, needsNewMessage: startsNewMessage, ...getOpenCodeBlockField(getCodeBlockState(landedText)), ...cursor });
        return sendOutputChunks(plan.chunks, plan.shouldEditFirstChunk, cursor, {
          editLastMessage: async (messageId, chunk) => {
            editCount += 1;
            if (refusedEdits.includes(editCount)) return 'failedForNow';
            messages.set(messageId, chunk);
            return 'edited';
          },
          sendChunk: async (chunk) => {
            sendCount += 1;
            if (refusedSends.includes(sendCount)) return { kind: 'failed', isRetryable: true };
            if (chunk.trim() === '') return { kind: 'failed', isRetryable: false, reason: 'message text is empty' };
            messages.set(sendCount, chunk);
            return { kind: 'sent', messageId: sendCount };
          },
          newText: plan.newText,
        });
      },
      onStalled: () => { setImmediate(() => { void landGroupOutput(backlog, deps); }); },
      // As in the bot: the next one tells what this one leaves.
      leaveMessage: () => {
        if (end === 'bot') return false;
        cursor.lastMessageId = null;
        cursor.lastMessageText = null;
        return true;
      },
      onDropped: (_segment, unsentRemainder) => {
        assert.ok(end, `dropped: ${JSON.stringify(unsentRemainder)}`);
        messages.set(Infinity, `dropped: ${unsentRemainder}`);
      },
      onSendError: (error) => assert.fail(error),
    };
    for (const [index, output] of texts.entries()) {
      addPendingOutput(backlog, { needsNewMessage: false }, { output, isContinuation: true, startsNewParagraph: false });
      if (end && index === texts.length - 1) await endTopic(end, backlog, deps);
      else await landGroupOutput(backlog, deps);
      landedText += output;
    }
    return [...messages.values()];
  }

  it('the agent still writes the block: the rest of it comes inside, the words after it outside', async () => {
    const codeLines = createCodeLines(270);
    const texts = [`Look:\n\`\`\`js\n${codeLines.slice(0, 250).join('\n')}`, `\n${codeLines.slice(250).join('\n')}\n\`\`\`\n\nAfter it.`];
    const expected = ['Look:', 'code: lines 0-269', 'After it.'];
    assert.deepEqual(readShownLines(await showInTopic(texts, [])), expected, 'without a pause');
    assert.deepEqual(readShownLines(await showInTopic(texts, [2])), expected);
  });

  it('it asks so while words are added to a message that stands there already: they come into it later, each once (TGC-146)', async () => {
    const texts = ['Look:\n```js\nrunFirst();', '\nrunNext();\n```', '\n\nAfter it.'];
    for (const refusedEdits of [[1], [1, 2], [1, 2, 3, 4], [2, 3]]) {
      assert.deepEqual(await showInTopic(texts, [], refusedEdits), [texts.join('')], `refused: ${refusedEdits.join(', ')}`);
    }
    // Grown over the limit by the refused edit: the rest of the block opens the next message.
    const codeLines = createCodeLines(270);
    const long = [`Look:\n\`\`\`js\n${codeLines.slice(0, 150).join('\n')}`, `\n${codeLines.slice(150).join('\n')}\n\`\`\`\n\nAfter it.`];
    assert.deepEqual(readShownLines(await showInTopic(long, [], [1, 2])), ['Look:', 'code: lines 0-269', 'After it.']);
  });

  it('it asks so right before the conversation ends: the words the message cannot take now are a message of their own, a code block opened again (TGC-146)', async () => {
    assert.deepEqual(await showInTopic(['Hello', ' world'], [], [1], 'conversation'), ['Hello world'], 'the second try of the change still counts');
    assert.deepEqual(await showInTopic(['Hello', ' world'], [], [1, 2], 'conversation'), ['Hello', ' world']);
    const texts = ['Look:\n```js\nrunFirst();', '\nrunNext();\n```\n\nAfter it.'];
    assert.deepEqual(readShownLines(await showInTopic(texts, [], [1, 2], 'conversation')), ['Look:', 'code: runFirst();', 'code: runNext();', 'After it.']);
    assert.deepEqual(await showInTopic(['Hello', ' world'], [2], [1, 2], 'conversation'), ['Hello', 'dropped:  world'], 'that message is refused too: nothing is left to try');
  });

  it('it asks so right before the agent\'s process goes to sleep: the end of the answer goes on waiting, and comes in its place (TGC-161)', async () => {
    for (const end of ['process', 'processBySleep', 'processByAccountMove'] as const) {
      assert.deepEqual(await showInTopic(['Hello world'], [1, 2, 3], [], end), ['Hello world'], `${end}: a new message`);
      assert.deepEqual(await showInTopic(['Hello', ' world'], [], [1, 2, 3, 4], end), ['Hello world'], `${end}: words added to one`);
    }
  });

  it('it asks so right before the conversation ends, or the topic goes while its agent sleeps: a new message refused in its last attempt is dropped', async () => {
    for (const end of ['conversation', 'processThenTopic'] as const) {
      assert.deepEqual(await showInTopic(['Hello world'], [1], [], end), ['dropped: Hello world'], end);
    }
  });

  it('it asks so right before the bot goes away: the words are left to the next one, which knows their message', async () => {
    assert.deepEqual(await showInTopic(['Hello', ' world'], [], [1, 2], 'bot'), ['Hello', 'dropped:  world']);
  });

  it('the limit cuts right before the fence that closes the block: what the agent writes behind it stands outside, on a line of its own', async () => {
    const maxBareLength = MAX_MESSAGE_LEN + 5;
    for (const breaks of ['', '\n', '\n\n']) {
      for (let length = MAX_MESSAGE_LEN - 15; length <= maxBareLength; length += 1) {
        const block = 'Look:\n```js\n// '.padEnd(length, 'x');
        const messages = await showInTopic([`${block}\n\`\`\`${breaks}`, `${'\n\n'.slice(breaks.length)}After it.`, '\nAnd the end.'], []);
        const [, code] = block.split('js\n// ');
        assert.deepEqual([readShownWords(messages), readShownLines(messages).slice(-2)], [['Look:', `code: //${code}`, 'Afterit.Andtheend.'], ['After it.', 'And the end.']], `the block ends at ${length}, the text with ${JSON.stringify(breaks)}`);
      }
    }
  });

  /** `<` takes four signs once it is rendered, so such a text is cut by its rendered length, long before the other limit. */
  const angleBracketCounts = Array.from({ length: 60 }, (_count, index) => RENDERED_CHUNK_CAP / '&lt;'.length - index);

  it('the limit cuts right before a line break of a block that goes on: the next line of code stays a line of its own', async () => {
    for (const count of angleBracketCounts) {
      const messages = await showInTopic([`Look:\n\`\`\`js\n${'<'.repeat(count)}\n`, 'runNext();\n```\n\nAfter it.'], []);
      assert.deepEqual(readShownLines(messages), ['Look:', `code: ${'&lt;'.repeat(count)}`, 'code: runNext();', 'After it.'], `${count} signs`);
    }
  });

  it('the limit cuts right before the empty line that ends a text: the next one stands on a line of its own', async () => {
    const texts = [...angleBracketCounts.map((count) => '<'.repeat(count)), ...Array.from({ length: 10 }, (_text, index) => 'x'.repeat(MAX_MESSAGE_LEN + 5 - index))];
    for (const text of texts) {
      assert.deepEqual(readShownLines(await showInTopic([`${text}\n\n`, 'After it.'], [])).slice(-1), ['After it.'], `a text of ${text.length}`);
    }
  });

  it('several messages of the block wait: they come as they would have, with no other block among them', async () => {
    const codeLines = createCodeLines(450);
    const texts = [`Look:\n\`\`\`js\n${codeLines.join('\n')}\n\`\`\`\n\nAfter it.`];
    const withoutPause = await showInTopic(texts, []);
    const withPause = await showInTopic(texts, [2]);
    const expected = ['Look:', 'code: lines 0-449', 'After it.'];
    assert.deepEqual([readShownLines(withoutPause), countShownBlocks(withoutPause)], [expected, 3], 'without a pause');
    assert.deepEqual([readShownLines(withPause), countShownBlocks(withPause)], [expected, 3]);
  });
});

describe('a message of an answer, or the agent\'s question, that does not get through at the first try (TGC-168)', () => {
  const html = '<pre>npm test</pre>';
  const plain = '```\nnpm test\n```';
  const connectionRefused = Object.assign(new Error('request failed, reason: connect ECONNREFUSED 192.0.2.1:443'), { name: 'FetchError', code: 'ECONNREFUSED' });
  const connectionBroken = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  const createRefusal = (errorCode: number, description: string) => Object.assign(new Error(description), { response: { error_code: errorCode, description } });
  const badGateway = createRefusal(502, 'Bad Gateway');
  const markupRefused = createRefusal(400, "Bad Request: can't parse entities: Can't find end tag corresponding to start tag \"pre\"");
  const messageRefused = createRefusal(400, 'Bad Request: ENTITIES_TOO_LONG');
  const waits: [string, Error][] = [
    ['the connection is refused', connectionRefused],
    ['the connection breaks', connectionBroken],
    ['Telegram asks to wait', new RateLimitedError(-1001111111111, 30_000)],
    ['Telegram fails on its side', badGateway],
  ];

  /** Send with the bot's own functions while Telegram answers the tries with `failures`, then takes one. `tries`: how each one went out. */
  async function send(sender: 'answer' | 'batch' | 'question', failures: readonly Error[], signal?: AbortSignal) {
    const left = [...failures];
    const tries: string[] = [];
    const names = ['replyChunkWithFallback', 'replyChunkDetailed', 'replyToThreadDetailed', 'sendQuestionMessage'] as const;
    const sendMessage = async (_chatId: number, text: string, extra: { parse_mode?: string }) => {
      tries.push(extra.parse_mode === 'HTML' ? `formatted: ${text}` : `plain: ${text}`);
      const failure = left.shift();
      if (failure) throw failure;
      return { message_id: 900 };
    };
    const bot = createBotFunctions<(typeof names)[number], unknown[]>(names, {
      bot: { telegram: { sendMessage } },
      enqueueSend: (_key: string, call: () => Promise<unknown>) => call(),
      buildSendExtra: (_key: string, extra: object) => extra,
      buildKeyboardExtra: (_keyboard: undefined, extra: object = {}) => extra,
      buildQuestionTexts: () => ({ html, plain }),
      checkIsTelegramPrimitiveKey: () => true,
      checkIsBindPickerExtra: () => false,
      state: { pushMessageId: async () => undefined },
      handleSendError: async () => undefined,
      markOutboundTextsSecret: () => () => undefined,
      keyToString: (key: string) => key,
      checkIsAbortError, checkIsSendNotStartedError, checkIsSendOutcomeUnknownError, checkIsApiError, getErrorDescription, getFailedSendOutcome, getSendFailureReason,
    });
    if (sender === 'question') {
      const outcome = await (bot.sendQuestionMessage('topic', {}, undefined) as unknown as Promise<QuestionPostOutcome>);
      return { tries, isSent: outcome.kind === 'sent' };
    }
    const outcome = await (bot.replyChunkDetailed('topic', html, plain, { isRetriedByCaller: sender === 'batch', signal }) as unknown as Promise<ThreadSendOutcome>);
    return { tries, isSent: outcome.kind === 'sent', outcome };
  }

  const formattedTry = `formatted: ${html}`;
  const plainTry = `plain: ${plain}`;

  for (const sender of ['answer', 'question'] as const) {
    for (const [what, failure] of waits) {
      it(`${sender}: ${what} once: it is tried again as it is, formatting and all`, async () => {
        const { tries, isSent } = await send(sender, [failure]);
        assert.deepEqual([tries, isSent], [[formattedTry, formattedTry], true]);
      });
    }

    it(`${sender}: Telegram stays out of reach: two tries, none of them plain, and it waits`, async () => {
      const { tries, isSent, outcome } = await send(sender, [connectionRefused, connectionRefused]);
      assert.deepEqual([tries, isSent], [[formattedTry, formattedTry], false]);
      if (sender === 'answer') assert.ok(outcome?.kind === 'failed' && outcome.isRetryable, 'the backlog keeps it for later');
    });

    it(`${sender}: Telegram refuses the formatting: it comes as plain text, also when the network failed first`, async () => {
      assert.deepEqual(await send(sender, [markupRefused]).then(({ tries, isSent }) => [tries, isSent]), [[formattedTry, plainTry], true]);
      assert.deepEqual(await send(sender, [connectionRefused, markupRefused]).then(({ tries, isSent }) => [tries, isSent]), [[formattedTry, formattedTry, plainTry], true]);
    });

    it(`${sender}: Telegram refuses the message in other words: the plain text is still tried, once`, async () => {
      assert.deepEqual(await send(sender, [messageRefused]).then(({ tries, isSent }) => [tries, isSent]), [[formattedTry, plainTry], true]);
      assert.deepEqual(await send(sender, [messageRefused, messageRefused]).then(({ tries, isSent }) => [tries, isSent]), [[formattedTry, plainTry], false]);
    });

    it(`${sender}: no answer in time: it may be in the topic, so it is not sent again`, async () => {
      const { tries } = await send(sender, [new SendOutcomeUnknownError(1)]);
      assert.deepEqual(tries, [formattedTry]);
    });
  }

  it('one that was taken back before its turn, or that a stop does not begin any more, is not tried again', async () => {
    const takenBack = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const answers = [await send('answer', [takenBack], AbortSignal.abort()), await send('answer', [new SendNotStartedError()])];
    for (const { tries, outcome } of answers) assert.deepEqual([tries, outcome?.kind === 'failed' && outcome.isCancelled], [[formattedTry], true]);
  });

  it('a message of a batch is tried again by the batch alone', async () => {
    for (const [, failure] of waits) assert.deepEqual((await send('batch', [failure])).tries, [formattedTry]);
    assert.deepEqual((await send('batch', [messageRefused])).tries, [formattedTry, plainTry]);
  });
});
