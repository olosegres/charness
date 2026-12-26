/**
 * @description How far a topic has been shown its agent's answer (`utils/shownAnswers.ts`), what a restarted bot goes on by (TGC-126):
 * pieces queued for a topic are counted off as messages land — joined, split with code fences added, put back, dropped, hidden — and the
 * place reached is saved with every message. And its file (`utils/shownAnswerMarks.ts`). A kept text that was cut in a code block is still
 * code for the next bot; the same without a restart: `sendOutcome.test.ts`.
 *
 * The whole way, with a real bot: `openCodeRestartE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { countLandedText, countLetters, createShownAnswers, type ShownAnswers, type AgentTextPosition, type SavedShownAnswer, type ShownAnswerMark } from '../utils/shownAnswers';
import { loadShownAnswer, saveShownAnswer, type BotVersions } from '../utils/shownAnswerMarks';
import { createGroupOutputBacklog, landGroupOutput, startFinalGroupOutputAttempt, type GroupOutputBacklog, type GroupOutputDrainDeps } from '../utils/groupOutputBacklog';
import { addPendingOutput } from '../connectors/telegram/outputFlushPlan';
import { splitMessage } from '../connectors/telegram/messageSplit';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { botSource, getFunctionBody } from './botSource';
import { createCodeLines, readShownLines } from './shownCodeBlocks';
import { getTestDataDir } from './testOwnedDirectory';

const topic = 'topic';

function getPosition(length: number, partId = 'prt_1', messageId = 'msg_1'): AgentTextPosition {
  return { sessionId: 'ses_1', messageId, partId, length };
}

function createLedger(mark: ShownAnswerMark | null = null, unsentTexts: string[] = []) {
  const saves: SavedShownAnswer[] = [];
  /** The one on record for the topic: the next bot reads its history. */
  const conversation: { id: string | null } = { id: 'ses_1' };
  const shown = createShownAnswers<string>({ getKeyId: (key) => key, load: () => ({ mark, unsentTexts }), save: (_key, saved) => saves.push(saved), getHeldText: () => null, getConversationId: () => conversation.id });
  return { shown, saves, conversation };
}

/** A topic's backlog that takes each of `texts` as a message of its own, told to the ledger as the bot does. */
function queueMessages(shown: ShownAnswers<string>, texts: readonly string[], getPositionOf: (text: string) => AgentTextPosition | undefined) {
  const backlog = createGroupOutputBacklog();
  for (const text of texts) {
    shown.closeMessage(topic);
    shown.noteQueued(topic, text, getPositionOf(text));
    addPendingOutput(backlog, { needsNewMessage: true }, { output: text, isContinuation: false, startsNewParagraph: false });
  }
  return backlog;
}

/** The final attempt of a stop, wired as in the bot (`getGroupOutputDrainDeps`), while Telegram takes no message that says `refused`. */
async function sendBeforeGoingAway(shown: ShownAnswers<string>, backlog: GroupOutputBacklog, refused: string): Promise<string[]> {
  const tried: string[] = [];
  const deps: GroupOutputDrainDeps = {
    sendSegment: async ({ output }) => {
      if (shown.checkIsCutOff(topic)) return { unsentRemainder: null };
      tried.push(output);
      if (output === refused) return { unsentRemainder: output, isRetryable: true };
      shown.noteLanded(topic, countLandedText(output), { id: 8, text: output });
      return { unsentRemainder: null };
    },
    onStalled: () => assert.fail('nothing is tried again by a bot that goes away'),
    onDropped: (_segment, unsentRemainder, reason) => {
      shown.noteDropped(topic, unsentRemainder, reason === 'refused');
      if (!shown.checkIsCutOff(topic)) shown.closeMessage(topic);
    },
    onAllSettled: () => shown.noteAllSettled(topic),
    onSendError: () => {},
  };
  await startFinalGroupOutputAttempt(backlog, deps);
  // What the agent writes after that is queued as ever, and its turn to be sent comes.
  for (const output of ['late', 'later']) addPendingOutput(backlog, { needsNewMessage: true }, { output, isContinuation: false, startsNewParagraph: false });
  await landGroupOutput(backlog, deps);
  return tried;
}

describe('what is shown of an answer', () => {
  it('queued words are not shown yet; the message that carries them moves the place, and more text may go into it', () => {
    const { shown, saves } = createLedger();
    shown.noteQueued(topic, 'The first ', getPosition(10));
    shown.noteQueued(topic, 'words', getPosition(15));
    assert.equal(shown.getMark(topic), null);
    shown.noteLanded(topic, countLandedText('The first words'), { id: 7, text: 'The first words' });
    assert.deepEqual(saves, [{ mark: { position: getPosition(15), message: { id: 7, text: 'The first words' } }, unsentTexts: [] }], 'saved at once');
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
    const { shown, saves } = createLedger();
    const backlog = queueMessages(shown, ['first', 'second', 'third'], (text) => getPosition(text.length, `prt_${text}`));
    shown.noteGoingAway();
    assert.deepEqual(await sendBeforeGoingAway(shown, backlog, 'second'), ['first', 'second']);
    shown.notePassedOver(topic, getPosition(9, 'prt_later'));
    assert.deepEqual(saves.at(-1), { mark: { position: getPosition(5, 'prt_first'), message: null }, unsentTexts: [] }, 'the history tells the rest');
    assert.equal(shown.checkIsCutOff('other'), false, 'another topic goes on');
  });

  it('the same with text no history tells (Claude\'s): it is saved with what is still written meanwhile, each message one', async () => {
    const { shown, saves } = createLedger();
    const backlog = queueMessages(shown, ['first', 'second', 'third'], () => undefined);
    shown.noteGoingAway();
    assert.deepEqual(saves.at(-1)?.unsentTexts, ['first', 'second', 'third'], 'before the last sends: the process may be killed in them');
    assert.deepEqual(await sendBeforeGoingAway(shown, backlog, 'second'), ['first', 'second']);
    shown.noteQueued(topic, ' goes', undefined);
    shown.noteQueued(topic, 'on', undefined, '\n');
    assert.deepEqual(saves.at(-1), { mark: null, unsentTexts: ['second', 'third goes\non'] });
  });

  it('of a text sent in part only the rest is saved; one still on its way that lands is not', () => {
    const { shown, saves } = createLedger();
    shown.noteQueued(topic, 'One two', undefined);
    shown.noteQueued(topic, ' three', undefined);
    shown.noteGoingAway();
    shown.noteLanded(topic, countLandedText('One'), null);
    assert.deepEqual(saves.at(-1)?.unsentTexts, [' two three']);
    shown.noteLanded(topic, countLandedText('two three'), null);
    assert.deepEqual(saves.at(-1)?.unsentTexts, []);
  });

  it('what the bot before left unsent is handed over once, and kept until it is shown: this bot may be killed first', () => {
    const { shown, saves } = createLedger(null, ['left', 'the last']);
    const told: string[] = [];
    const tell = (texts: readonly string[]): void => {
      for (const text of texts) {
        shown.closeMessage(topic);
        shown.noteQueued(topic, text, undefined);
        told.push(text);
      }
    };
    shown.tellUnsentTexts(topic, tell);
    shown.tellUnsentTexts(topic, tell);
    shown.closeMessage(topic);
    shown.noteQueued(topic, 'new', undefined);
    assert.deepEqual(told, ['left', 'the last']);
    assert.equal(saves.length, 0, 'what is saved is still right');
    shown.noteLanded(topic, countLandedText('left'), null);
    assert.deepEqual(saves.at(-1)?.unsentTexts, ['the last'], 'words of its own are not kept while the bot stays');
    shown.noteGoingAway();
    assert.deepEqual(saves.at(-1)?.unsentTexts, ['the last', 'new']);
    shown.noteLanded(topic, countLandedText('the last'), null);
    assert.deepEqual(saves.at(-1)?.unsentTexts, ['new']);
  });

  it('more pieces than are followed one by one wait for Telegram: a bot that is killed leaves the next one all of them', () => {
    const { shown, saves } = createLedger();
    const lines = createCodeLines(1500);
    const pieces = ['Look:\n```js\n', ...lines.map((line) => `${line}\n`), '```\n\nAfter it.'];
    pieces.forEach((piece, index) => {
      shown.noteQueued(topic, piece, undefined);
      shown.noteLogRead(topic, { sessionId: 'ses_1', offsetBytes: index + 1 });
    });
    assert.equal(saves.at(-1)?.unsentTexts.join(''), pieces.join(''));
    const landed = pieces.slice(0, 700).join('');
    shown.noteLanded(topic, countLandedText(landed), { id: 7, text: landed });
    assert.equal(saves.at(-1)?.unsentTexts.join(''), `\`\`\`\n${pieces.slice(700).join('')}`, 'the part that landed is counted off');
  });

  it('the same with pieces of a history: the place reached is right, whichever of them landed', () => {
    const { shown } = createLedger();
    const pieces = Array.from({ length: 1500 }, (_piece, index) => `word${index} `);
    let length = 0;
    for (const piece of pieces) {
      length += piece.length;
      shown.noteQueued(topic, piece, getPosition(length));
    }
    const landed = pieces.slice(0, 700).join('');
    shown.noteLanded(topic, countLandedText(landed), { id: 7, text: landed });
    assert.equal(shown.getMark(topic)?.position.length, landed.length);
    shown.noteLanded(topic, countLandedText(pieces.slice(700).join('')), { id: 8, text: 'the rest' });
    assert.equal(shown.getMark(topic)?.position.length, length);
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

  it('what a released conversation still had to send is told by no other bot: it is not kept, cuts nothing off, and is not counted for the next one', () => {
    const { shown, saves } = createLedger();
    shown.noteQueued(topic, 'Old one.', getPosition(8));
    shown.noteQueued(topic, ' Old two.', undefined);
    assert.equal(shown.checkIsKept(topic), true);
    shown.forget(topic);
    shown.closeMessage(topic);
    shown.noteQueued(topic, 'New words', getPosition(9, 'prt_new'));
    shown.noteGoingAway();
    assert.equal(shown.checkIsKept(topic), false);
    shown.noteLanded(topic, countLandedText('Old one.'), { id: 7, text: 'Old one.' });
    assert.equal(shown.getMark(topic), null, 'the new conversation has shown nothing yet');
    shown.noteDropped(topic, 'Old two.', false);
    assert.equal(shown.checkIsCutOff(topic), false, 'what is behind it is still tried');
    assert.equal(shown.checkIsKept(topic), true);
    assert.ok(saves.every(({ unsentTexts }) => unsentTexts.length === 0));
    shown.noteLanded(topic, countLandedText('New'), null);
    assert.deepEqual(shown.getMark(topic)?.position, getPosition(3, 'prt_new'));
  });

  it('the topic is on another conversation: what waits of the old one is saved as text at once, for a bot that is killed too, and the place moves behind it', () => {
    const { shown, saves, conversation } = createLedger();
    shown.noteQueued(topic, 'One two', getPosition(7));
    shown.noteLanded(topic, countLandedText('One'), { id: 7, text: 'One' });
    shown.closeMessage(topic);
    shown.noteQueued(topic, 'three', getPosition(5, 'prt_2'));
    assert.deepEqual(saves.at(-1)?.unsentTexts, [], 'its history tells them');
    conversation.id = null;
    shown.noteConversationChanged(topic);
    assert.deepEqual(saves.at(-1), { mark: { position: getPosition(5, 'prt_2'), message: null }, unsentTexts: [' two', 'three'] });
    conversation.id = 'ses_1';
    shown.noteConversationChanged(topic);
    assert.deepEqual(saves.at(-1), { mark: { position: getPosition(3), message: null }, unsentTexts: [] }, 'back on it, the history tells them again');
    conversation.id = null;
    shown.noteLanded(topic, countLandedText('two'), null);
    shown.noteLanded(topic, countLandedText('three'), null);
    assert.deepEqual(saves.at(-1), { mark: { position: getPosition(5, 'prt_2'), message: null }, unsentTexts: [] });
  });

  it('the place a new conversation begins at is saved at once, whatever of the old one still waits', () => {
    for (const isReleased of [true, false]) {
      const { shown, saves, conversation } = createLedger({ position: getPosition(3, 'prt_0'), message: null });
      shown.noteQueued(topic, 'Old', getPosition(3));
      if (isReleased) shown.release(topic);
      conversation.id = 'ses_2';
      const prompt: AgentTextPosition = { sessionId: 'ses_2', messageId: 'msg_2', partId: null, length: 0 };
      const expected: SavedShownAnswer = { mark: { position: prompt, message: null }, unsentTexts: isReleased ? [] : ['Old'] };
      shown.notePassedOver(topic, prompt);
      assert.deepEqual(saves.at(-1), expected);
      shown.closeMessage(topic);
      shown.noteQueued(topic, 'New', { sessionId: 'ses_2', messageId: 'msg_3', partId: 'prt_3', length: 3 });
      shown.noteGoingAway();
      assert.deepEqual(saves.at(-1), expected, 'the history tells the rest');
    }
  });

  it('text of the conversation that came with no prompt before it: the place saved is where it begins', () => {
    const { shown, saves } = createLedger();
    shown.release(topic);
    shown.noteQueued(topic, 'words', getPosition(25));
    shown.noteGoingAway();
    assert.deepEqual(saves.at(-1), { mark: { position: getPosition(20), message: null }, unsentTexts: [] });
  });

  it('a line of no history behind texts of one: the next bot tells them in their order, and the history only what follows', () => {
    const { shown, saves } = createLedger();
    shown.noteQueued(topic, 'First.', getPosition(6));
    shown.closeMessage(topic);
    shown.noteQueued(topic, 'API error', undefined);
    shown.closeMessage(topic);
    shown.noteQueued(topic, 'Second.', getPosition(7, 'prt_2'));
    shown.noteGoingAway();
    assert.deepEqual(saves.at(-1), { mark: { position: getPosition(6), message: null }, unsentTexts: ['First.', 'API error'] });
  });

  it('released while the bot goes away: what waits is not sent any more, so it is kept', () => {
    const { shown, saves, conversation } = createLedger();
    shown.noteQueued(topic, 'Old', getPosition(3));
    shown.noteGoingAway();
    shown.noteDropped(topic, 'Old', false);
    conversation.id = null;
    shown.release(topic);
    assert.deepEqual(saves.at(-1)?.unsentTexts, ['Old']);
    assert.equal(shown.checkIsCutOff(topic), true, 'nothing goes out ahead of it');
  });

  it('a bot that is gone says of which topics something is left, and saves it as the conversation is then', () => {
    const { shown, saves, conversation } = createLedger();
    shown.noteQueued('sent', 'Sent', undefined);
    shown.noteQueued('released', 'Released', undefined);
    shown.release('released');
    shown.noteQueued(topic, 'One two', getPosition(7));
    shown.noteGoingAway();
    shown.noteLanded('sent', countLandedText('Sent'), null);
    shown.noteLanded(topic, countLandedText('One'), null);
    conversation.id = null;
    assert.deepEqual(shown.noteGone(), [{ key: topic, length: ' two'.length }]);
    assert.deepEqual(saves.at(-1)?.unsentTexts, [' two']);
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
    const { shown, saves } = createLedger(saved, ['left']);
    assert.deepEqual(shown.getMark(topic), saved);
    shown.closeMessage(topic);
    shown.closeMessage(topic);
    shown.forget(topic);
    assert.deepEqual(saves, [{ mark: { ...saved, message: null }, unsentTexts: ['left'] }, { mark: null, unsentTexts: [] }], 'nothing is written twice');
  });
});

describe('a text of no history (Claude\'s) that was cut in a code block, shown by the next bot', () => {
  const block = `Look:\n\`\`\`js\n${createCodeLines(250).join('\n')}\n\`\`\`\n\nAfter it.`;
  const [firstMessage] = splitMessage(block);
  const nextText = 'Another answer:\n```js\nrunNext();\n```';

  /** What is kept of `texts`, each a message of its own, when the bot went away once `landedMessage` was in the topic. */
  function keepUnsent(texts: readonly string[], landedMessage: string): string[] {
    const { shown, saves } = createLedger();
    for (const text of texts) {
      shown.closeMessage(topic);
      shown.noteQueued(topic, text, undefined);
    }
    shown.noteGoingAway();
    shown.noteLanded(topic, countLandedText(landedMessage), null);
    return saves.at(-1)?.unsentTexts ?? [];
  }

  it('its rest is still code, and the words after the block are not', () => {
    const kept = keepUnsent([block], firstMessage);
    assert.equal(kept.length, 1);
    const shownMessages = [firstMessage, ...kept.flatMap((text) => splitMessage(text))];
    assert.deepEqual(readShownLines(shownMessages), ['Look:', 'code: lines 0-249', 'After it.']);
  });

  // A private chat gets the kept texts as one: `tellUnsentTexts` of the bot joins them like this.
  it('in a private chat the text after it is not taken for code either', () => {
    const kept = keepUnsent([block, nextText], firstMessage);
    assert.equal(kept.length, 2);
    const shownMessages = [firstMessage, ...splitMessage(kept.join('\n\n'))];
    assert.deepEqual(readShownLines(shownMessages), ['Look:', 'code: lines 0-249', 'After it.', 'Another answer:', 'code: runNext();']);
  });

  it('nor when the agent never came to the end of the block', () => {
    const kept = keepUnsent(['Sent.', 'Look:\n```js\nrunFirst();', nextText], 'Sent.');
    assert.equal(kept.length, 2);
    assert.deepEqual(readShownLines([kept.join('\n\n')]), ['Look:', 'code: runFirst();', 'Another answer:', 'code: runNext();']);
  });
});

describe('the file of a topic', () => {
  const key = makeTelegramKey(-1001111111111, 77);

  const versions: BotVersions = { running: '4.17.0', lastRun: '4.17.0' };
  const read = (seen = versions): SavedShownAnswer => loadShownAnswer(key, seen);
  const write = (saved: SavedShownAnswer, by = versions): void => saveShownAnswer(key, saved, by);

  it('is not gone by, now or later, when a bot of an older version ran after it was written: that one knew nothing of it', () => {
    const nothing: SavedShownAnswer = { mark: null, unsentTexts: [] };
    const saved: SavedShownAnswer = { mark: { position: getPosition(5), message: null }, unsentTexts: ['left'] };
    write(saved);
    for (const [why, seen] of Object.entries({
      'the same version ran last': versions,
      'an update': { running: '4.18.0', lastRun: '4.17.0' },
      'written two versions ago': { running: '4.19.0', lastRun: '4.18.0' },
      'back at an older version that knows the file, for the second start': { running: '4.16.0', lastRun: '4.16.0' },
      'not known what ran last': { running: '4.17.0', lastRun: undefined },
    })) assert.deepEqual(read(seen), saved, why);
    assert.deepEqual(read({ running: '4.17.0', lastRun: '4.16.0' }), nothing);
    assert.deepEqual(read(), nothing);
  });

  it('is gone by at the second start of an update that was not noted yet: the first one, cut short, wrote it', () => {
    const update: BotVersions = { running: '4.18.0', lastRun: '4.17.0' };
    const left: SavedShownAnswer = { mark: { position: getPosition(5), message: null }, unsentTexts: ['second', 'third'] };
    write({ mark: null, unsentTexts: ['first', 'second', 'third'] });
    assert.equal(read(update).unsentTexts.length, 3);
    write(left, update);
    assert.deepEqual(read(update), left);
    write(left, { running: '4.18.0', lastRun: '4.18.0' });
    assert.deepEqual(read(update).unsentTexts, [], 'once noted, an older version that ran since is seen');
  });

  it('is read back as written, for the owner only, and is gone once the topic has nothing to go on by', () => {
    const nothing: SavedShownAnswer = { mark: null, unsentTexts: [] };
    const saved: SavedShownAnswer = { mark: { position: { ...getPosition(5), partId: null }, message: { id: 7, text: 'Words' } }, unsentTexts: ['left'] };
    assert.deepEqual(read(), nothing);
    write(saved);
    assert.deepEqual(read(), saved);
    const folder = path.join(getTestDataDir(), 'shown-answers');
    const [fileName] = fs.readdirSync(folder);
    assert.equal(fs.statSync(path.join(folder, fileName)).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(folder, fileName), '{"mark":{"position":{"sessionId":1}},"unsentTexts":[1,"left"]}');
    assert.deepEqual(read(), { mark: null, unsentTexts: ['left'] }, 'what says something else is not gone by');
    fs.writeFileSync(path.join(folder, fileName), '{');
    assert.deepEqual(read(), nothing);
    write({ mark: null, unsentTexts: ['left'] });
    assert.deepEqual(read().unsentTexts, ['left'], 'a topic without a place in a history has one too');
    write(nothing);
    assert.deepEqual(fs.readdirSync(folder), []);
  });

  it('holds the place Claude\'s log is read on from, also when nothing waits to be sent; one that says something else is not gone by', () => {
    const saved: SavedShownAnswer = { mark: null, unsentTexts: [], logTail: { sessionId: 'ses_1', offsetBytes: 42, isTurnInFlight: true } };
    write(saved);
    assert.deepEqual(read(), saved);
    const folder = path.join(getTestDataDir(), 'shown-answers');
    const [fileName] = fs.readdirSync(folder);
    fs.writeFileSync(path.join(folder, fileName), '{"mark":null,"unsentTexts":["left"],"logTail":{"sessionId":"ses_1"}}');
    assert.deepEqual(read(), { mark: null, unsentTexts: ['left'] });
    write({ mark: null, unsentTexts: [] });
    assert.deepEqual(fs.readdirSync(folder), []);
  });
});

// `bot.ts` cannot be imported by a test: its source is read.
describe('the bot\'s half', () => {
  it('a bot that goes away says so before the last sends, and a topic cut off gets nothing more, on either way out', () => {
    assert.match(getFunctionBody('finalizePendingOutputOnShutdown'), /shownAnswers\.noteGoingAway\(\);[^]*startFinalGroupOutputAttempt/);
    assert.match(getFunctionBody('getGroupOutputDrainDeps'), /if \(shownAnswers\.checkIsCutOff\(key\)\) return \{ unsentRemainder: null \};/);
    assert.match(getFunctionBody('sendAgentChunks'), /if \(shownAnswers\.checkIsCutOff\(key\)\) return;/);
  });

  it('what the bot before could not send is shown before its agents are taken up', () => {
    assert.match(getFunctionBody('reattachExistingSessions'), /setThreadAdapter\(key, agent\.name\);[^]*tellUnsentTexts\(key\);[^]*listExistingTmuxSessions/);
  });

  it('in a private chat a message Telegram gave no answer for counts as shown, as in a group', () => {
    const body = getFunctionBody('sendAgentChunks');
    assert.match(body, /if \(outcome\.kind === 'failed'\) \{[^}]*shownAnswers\.noteDropped\(key, chunk, false\);\s*continue;\s*\}[^]*noteAgentTextLanded\(key, countLandedText\(chunk\)\);/);
    assert.doesNotMatch(body, /replyChunkWithFallback/);
  });

  it('what ran before this bot is read before this one is noted', () => {
    assert.match(getFunctionBody('startBot'), /shownAnswerVersions\.lastRun = state\.getLastRunVersion\(\)\?\.version;[^]*reattachExistingSessions\(/);
    assert.match(botSource, /save: \(key, saved\) => saveShownAnswer\(key, saved, \{ \.\.\.shownAnswerVersions, lastRun: state\.getLastRunVersion\(\)\?\.version \}\)/, 'a save names what is noted by then');
  });

  it('a deleted topic leaves no file', () => {
    assert.match(getFunctionBody('handleSendError'), /kind === 'thread-deleted'[^]*shownAnswers\.forget\(key\);[^]*kind === 'topic-closed'/);
  });
});
