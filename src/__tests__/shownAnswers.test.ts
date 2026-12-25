/**
 * @description How far a topic has been shown its agent's answer (`utils/shownAnswers.ts`), what a restarted bot goes on by (TGC-126):
 * pieces queued for a topic are counted off as messages land — joined, split with code fences added, put back, dropped, hidden — and the
 * place reached is saved with every message. And its file (`utils/shownAnswerMarks.ts`).
 *
 * The whole way, with a real bot: `openCodeRestartE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { countLandedText, countLetters, createShownAnswers, type AgentTextPosition, type ShownAnswerMark } from '../utils/shownAnswers';
import { loadShownAnswerMark, saveShownAnswerMark } from '../utils/shownAnswerMarks';
import { createGroupOutputBacklog, startFinalGroupOutputAttempt } from '../utils/groupOutputBacklog';
import { addPendingOutput } from '../connectors/telegram/outputFlushPlan';
import { splitMessage } from '../connectors/telegram/messageSplit';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { getFunctionBody } from './botSource';
import { getTestDataDir } from './testOwnedDirectory';

const topic = 'topic';

function getPosition(length: number, partId = 'prt_1', messageId = 'msg_1'): AgentTextPosition {
  return { sessionId: 'ses_1', messageId, partId, length };
}

function createLedger(saved: ShownAnswerMark | null = null) {
  const saves: (ShownAnswerMark | null)[] = [];
  const shown = createShownAnswers<string>({ getKeyId: (key) => key, load: () => saved, save: (_key, mark) => saves.push(mark) });
  return { shown, saves };
}

describe('what is shown of an answer', () => {
  it('queued words are not shown yet; the message that carries them moves the place, and more text may go into it', () => {
    const { shown, saves } = createLedger();
    shown.noteQueued(topic, 'The first ', getPosition(10));
    shown.noteQueued(topic, 'words', getPosition(15));
    assert.equal(shown.getMark(topic), null);
    shown.noteLanded(topic, countLandedText('The first words'), { id: 7, text: 'The first words' });
    assert.deepEqual(saves, [{ position: getPosition(15), message: { id: 7, text: 'The first words' } }], 'saved at once');
  });

  it('an edit counts only the words it adds', () => {
    const { shown } = createLedger();
    shown.noteQueued(topic, 'One ', getPosition(4));
    shown.noteLanded(topic, countLandedText('One '), { id: 7, text: 'One ' });
    shown.noteQueued(topic, 'two', getPosition(7));
    shown.noteQueued(topic, ' three', getPosition(13));
    shown.noteLanded(topic, countLandedText('One two', countLetters('One ')), { id: 7, text: 'One two' });
    assert.deepEqual(shown.getMark(topic), { position: getPosition(7), message: { id: 7, text: 'One two' } }, 'the third word waits');
  });

  it('a long code block cut into messages: after each one the place is where its text ends, the fences the cut added not counted', () => {
    const { shown } = createLedger();
    const text = `Look:\n\`\`\`js\n${Array.from({ length: 30 }, (_unused, index) => `const value${index} = ${index};`).join('\n')}\n\`\`\`\nThat is all.`;
    const chunks = splitMessage(text, 200);
    assert.ok(chunks.length > 2 && chunks[1].startsWith('```\n'), 'the cut adds fences');
    shown.noteQueued(topic, text, getPosition(text.length));
    chunks.forEach((chunk, index) => {
      shown.noteLanded(topic, countLandedText(chunk), { id: index, text: chunk });
      const mark = shown.getMark(topic);
      const told = text.slice(0, mark?.position.length);
      assert.equal(countLetters(told), countLetters(chunks.slice(0, index + 1).join('')), `message ${index + 1}`);
      const isLast = index === chunks.length - 1;
      assert.equal(mark?.message === null, !isLast, 'only the last message may be gone on in');
    });
    assert.equal(shown.getMark(topic)?.position.length, text.length);
  });

  it('a block closed at the end of a message is not closed again by the rest; one that is not closed keeps its fence for the rest', () => {
    const closed = 'a\n```\nb\n```\n';
    const { shown } = createLedger();
    shown.noteQueued(topic, closed, getPosition(closed.length));
    shown.noteLanded(topic, countLandedText('a\n```\nb\n```'), null);
    assert.equal(shown.getMark(topic)?.position.length, closed.length);

    const { shown: other } = createLedger();
    other.noteQueued(topic, closed, getPosition(closed.length));
    other.noteLanded(topic, countLandedText('a\n```\nb'), null);
    assert.equal(closed.slice(other.getMark(topic)?.position.length), '\n```\n');
  });

  it('a message that holds the end of one text part and the beginning of the next', () => {
    const { shown } = createLedger();
    shown.noteQueued(topic, 'end.', getPosition(40));
    shown.noteQueued(topic, 'Next part', getPosition(9, 'prt_2', 'msg_2'));
    shown.noteLanded(topic, countLandedText('end.\nNext'), { id: 8, text: 'end.\nNext' });
    assert.deepEqual(shown.getMark(topic)?.position, getPosition(4, 'prt_2', 'msg_2'));
  });

  it('text that is not in the history (an error line) is counted, and the answer before it is not gone on in its message', () => {
    const { shown } = createLedger();
    shown.noteQueued(topic, 'Words', getPosition(5));
    shown.noteLanded(topic, countLandedText('Words'), { id: 7, text: 'Words' });
    shown.noteQueued(topic, 'API error', undefined);
    shown.noteLanded(topic, countLandedText('API error'), { id: 8, text: 'API error' });
    assert.deepEqual(shown.getMark(topic), { position: getPosition(5), message: null });
  });

  it('a text a view hides is passed over in its turn: not before the words queued ahead of it are out', () => {
    const { shown } = createLedger();
    shown.noteQueued(topic, 'Words', getPosition(5));
    shown.notePassedOver(topic, getPosition(30, 'prt_2'));
    assert.equal(shown.getMark(topic), null);
    shown.noteLanded(topic, countLandedText('Words'), { id: 7, text: 'Words' });
    assert.deepEqual(shown.getMark(topic), { position: getPosition(30, 'prt_2'), message: null });
    shown.notePassedOver(topic, getPosition(8, 'prt_3'));
    assert.deepEqual(shown.getMark(topic)?.position, getPosition(8, 'prt_3'), 'with nothing queued: at once');
  });

  it('words Telegram refused are over; words a stop had no time for are told after it', () => {
    const { shown } = createLedger();
    shown.noteQueued(topic, 'Refused', getPosition(7));
    shown.noteDropped(topic, 'Refused', true);
    assert.deepEqual(shown.getMark(topic)?.position, getPosition(7));
    shown.noteQueued(topic, ' late', getPosition(12));
    shown.noteDropped(topic, ' late', false);
    assert.deepEqual(shown.getMark(topic)?.position, getPosition(7));
  });

  it('the bot goes away and cannot send a piece in time: nothing after it is sent either, and all of it is told by the next one', async () => {
    const saved = { position: getPosition(5), message: { id: 7, text: 'Words' } };
    const { shown, saves } = createLedger(saved);
    const backlog = createGroupOutputBacklog();
    const sent: string[] = [];
    const send = (key: string, output: string) => {
      shown.noteQueued(key, output, getPosition(output.length, `prt_${output}`));
      addPendingOutput(backlog, { needsNewMessage: true }, { output, isContinuation: false, startsNewParagraph: false });
    };
    send(topic, 'first');
    send(topic, 'second');
    send(topic, 'third');
    shown.noteGoingAway();
    await startFinalGroupOutputAttempt(backlog, {
      // As in the bot: `getGroupOutputDrainDeps`.
      sendSegment: async ({ output }) => {
        if (shown.checkIsCutOff(topic)) return { unsentRemainder: output, isRetryable: true };
        sent.push(output);
        if (output === 'second') return { unsentRemainder: output, isRetryable: true };
        shown.noteLanded(topic, countLandedText(output), { id: 8, text: output });
        return { unsentRemainder: null };
      },
      onStalled: () => {},
      onDropped: (_segment, unsentRemainder, reason) => {
        shown.closeMessage(topic);
        shown.noteDropped(topic, unsentRemainder, reason === 'refused');
      },
      onAllSettled: () => shown.noteAllSettled(topic),
      onSendError: () => {},
    });
    assert.deepEqual(sent, ['first', 'second']);
    shown.notePassedOver(topic, getPosition(9, 'prt_later'));
    assert.deepEqual(saves.at(-1)?.position, getPosition(5, 'prt_first'));
    assert.equal(shown.checkIsCutOff('other'), false, 'another topic goes on');
  });

  it('a stop of the conversation alone, or a piece Telegram refused, cuts nothing off', () => {
    const { shown } = createLedger();
    shown.noteQueued(topic, 'late', getPosition(4));
    shown.noteDropped(topic, 'late', false);
    assert.equal(shown.checkIsCutOff(topic), false);
    shown.noteGoingAway();
    shown.noteQueued(topic, 'refused', getPosition(7));
    shown.noteDropped(topic, 'refused', true);
    assert.equal(shown.checkIsCutOff(topic), false);
  });

  it('a miscount ends once everything queued has settled', () => {
    const { shown } = createLedger();
    shown.noteQueued(topic, 'Some words', getPosition(10));
    shown.noteLanded(topic, countLandedText('Some'), null);
    shown.noteAllSettled(topic);
    assert.deepEqual(shown.getMark(topic)?.position, getPosition(10));
  });

  it('goes on from what was saved; a boundary closes its message; a released conversation leaves nothing', () => {
    const saved = { position: getPosition(5), message: { id: 7, text: 'Words' } };
    const { shown, saves } = createLedger(saved);
    assert.deepEqual(shown.getMark(topic), saved);
    shown.closeMessage(topic);
    shown.closeMessage(topic);
    shown.forget(topic);
    assert.deepEqual(saves, [{ ...saved, message: null }, null], 'nothing is written twice');
  });
});

describe('the file of a topic', () => {
  const key = makeTelegramKey(-1001111111111, 77);

  it('is read back as written, for the owner only, and is gone once the topic has nothing to go on by', () => {
    const mark: ShownAnswerMark = { position: { ...getPosition(5), partId: null }, message: { id: 7, text: 'Words' } };
    assert.equal(loadShownAnswerMark(key), null);
    saveShownAnswerMark(key, mark);
    assert.deepEqual(loadShownAnswerMark(key), mark);
    const folder = path.join(getTestDataDir(), 'shown-answers');
    const [fileName] = fs.readdirSync(folder);
    assert.equal(fs.statSync(path.join(folder, fileName)).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(folder, fileName), '{"position":{"sessionId":1}}');
    assert.equal(loadShownAnswerMark(key), null, 'a file that says something else is not gone by');
    fs.writeFileSync(path.join(folder, fileName), '{');
    assert.equal(loadShownAnswerMark(key), null);
    saveShownAnswerMark(key, null);
    assert.deepEqual(fs.readdirSync(folder), []);
  });
});

// `bot.ts` cannot be imported by a test: its source is read.
describe('the bot\'s half', () => {
  it('a bot that goes away says so before the last sends, and a topic cut off gets nothing more, on either way out', () => {
    assert.match(getFunctionBody('finalizePendingOutputOnShutdown'), /shownAnswers\.noteGoingAway\(\);[^]*startFinalGroupOutputAttempt/);
    assert.match(getFunctionBody('getGroupOutputDrainDeps'), /if \(shownAnswers\.checkIsCutOff\(key\)\) return \{ unsentRemainder: segment\.output, isRetryable: true \};/);
    assert.match(getFunctionBody('sendAgentChunks'), /shownAnswers\.checkIsCutOff\(key\) \? null/);
  });

  it('a deleted topic leaves no file', () => {
    assert.match(getFunctionBody('handleSendError'), /kind === 'thread-deleted'[^]*shownAnswers\.forget\(key\);[^]*kind === 'topic-closed'/);
  });
});
