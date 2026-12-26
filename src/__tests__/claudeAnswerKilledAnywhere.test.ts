/**
 * @description A bot killed at any moment of a Claude answer (TGC-130). What it leaves behind is one file per topic, written in one go: the
 * words that still wait to be sent and the place Claude's log is read on from (`utils/shownAnswers.ts`). Whatever step the kill follows,
 * the messages the topic has, the words in that file and the log behind that place make the whole answer, no word twice and none missing.
 *
 * The adapter, the filter of the closing phrase and the ledger are the real ones, wired as in `bot.ts`, over a real log; the topic takes a
 * message when a test says so. The same with a real bot: `adoptReplayE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeJsonStreamAdapter, streamOutputBatchMs, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { OutboundHints } from '../platform/outbound';
import { keyToString, type SessionKey } from '../sessionKey';
import { answeredPhraseHoldMs, createAnsweredPhraseFilter } from '../utils/answeredPhraseFilter';
import { getDefaultDisplayPrefs } from '../utils/displayVerbosity';
import { getJsonStreamSessionPaths } from '../utils/jsonStreamHost';
import { countLandedText, createShownAnswers, type SavedShownAnswer } from '../utils/shownAnswers';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';
import { botSource, getFunctionBody } from './botSource';

const key: SessionKey = makeTelegramKey(-1001111111111, 77);
const sessionId = 'sess-killed';
/** A tick past the adapter's batch window. */
const batchWindowWithMarginMs = streamOutputBatchMs + 50;

function createLine(frame: object): string {
  return `${JSON.stringify(frame)}\n`;
}

function createTextLine(text: string, parentToolUseId: string | null = null): string {
  return createLine({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } }, parent_tool_use_id: parentToolUseId });
}

const toolLine = createLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] }, parent_tool_use_id: null });
const createResultLine = (text: string): string => createLine({ type: 'result', subtype: 'success', is_error: false, result: text });

/** The words of Claude's answer in a piece of its log. */
function readAnswerWords(log: string): string {
  return log.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((frame) => frame.type === 'stream_event' && frame.parent_tool_use_id === null)
    .map((frame) => frame.event.delta.text).join('');
}

const getWithoutWhiteSpace = (text: string): string => text.replace(/\s+/g, '');

describe('a bot killed at any moment of a Claude answer', () => {
  let dir: string;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'killed-anywhere-'));
  });
  afterEach(() => {
    mock.timers.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function startBot() {
    const adapter = new ClaudeJsonStreamAdapter();
    const session: StreamSession = createStreamSessionFixture({ key, sessionId, paths: getJsonStreamSessionPaths(dir) });
    adapter['sessions'].set(keyToString(key), session);
    adapter.setDisplayPrefsReader(() => ({ ...getDefaultDisplayPrefs(), subagent: 'full' }));
    fs.writeFileSync(session.paths.stdoutFile, '');

    let saved: SavedShownAnswer = { mark: null, unsentTexts: [], logTail: { sessionId, offsetBytes: 0 } };
    const landed: string[] = [];
    const waiting: string[] = [];
    const subagentTexts: string[] = [];
    let checkedMoments = 0;

    /** What the topic shows in the end if the bot is killed now: what it has, what the next bot is left, what that one reads. */
    function checkKilledNow(): void {
      checkedMoments += 1;
      const log = fs.readFileSync(session.paths.stdoutFile);
      const readLater = readAnswerWords(log.subarray(saved.logTail?.offsetBytes ?? 0).toString('utf8'));
      const inTheEnd = [...landed, ...saved.unsentTexts, readLater].join('');
      assert.equal(getWithoutWhiteSpace(inTheEnd), getWithoutWhiteSpace(readAnswerWords(log.toString('utf8'))));
    }

    const ledger = createShownAnswers<SessionKey>({
      getKeyId: keyToString,
      load: () => saved,
      save: (_key, next) => {
        saved = next;
        checkKilledNow();
      },
      getHeldText: (ofKey) => filter.getHeldText(ofKey),
      getConversationId: () => null,
    });
    const filter = createAnsweredPhraseFilter<SessionKey>({
      getKeyId: keyToString,
      deliver: (_key, text) => {
        ledger.noteQueued(key, text, undefined);
        waiting.push(text);
        checkKilledNow();
      },
      onHidden: () => assert.fail('no answer here is the closing phrase'),
    });
    adapter.setJsonStreamTailWriter((_key, tail) => ledger.noteLogRead(key, tail));
    adapter.on('output', (_key: SessionKey, text: string, meta?: OutboundHints) => {
      if (meta?.isSubagent) subagentTexts.push(text);
      else filter.accept(key, text, meta, { isDeltaStream: true, isNewMessageMarked: false });
      checkKilledNow();
    });
    adapter.on('status', () => filter.settle(key));

    return {
      subagentTexts,
      landed,
      getSaved: () => saved,
      getCheckedMoments: () => checkedMoments,
      /** Claude writes `lines`, and the bot reads them in one go. */
      read(...lines: string[]): void {
        fs.appendFileSync(session.paths.stdoutFile, lines.join(''));
        checkKilledNow();
        adapter['drainStdoutTail'](session);
        checkKilledNow();
      },
      wait(ms: number): void {
        mock.timers.tick(ms);
        checkKilledNow();
      },
      /** Telegram takes `length` characters of what waits longest, or all of that text. */
      land(length = Number.POSITIVE_INFINITY): void {
        const [text] = waiting;
        assert.ok(text !== undefined, 'precondition: a text waits to be sent');
        const message = text.slice(0, length);
        if (message.length === text.length) waiting.shift();
        else waiting[0] = text.slice(message.length);
        landed.push(message);
        ledger.noteLanded(key, countLandedText(message), null);
        checkKilledNow();
      },
    };
  }

  it('pieces that wait for Telegram, one sent in part, one still in its batch', () => {
    const bot = startBot();
    bot.read(createTextLine('One.'));
    bot.wait(batchWindowWithMarginMs);
    assert.deepEqual(bot.getSaved().unsentTexts, ['One.'], 'the log is read on behind it: it is kept as soon as that is saved');
    bot.read(createTextLine(' Two and'), createTextLine(' a half.'));
    bot.wait(batchWindowWithMarginMs);
    bot.land();
    bot.land(5);
    bot.read(createTextLine(' Three.'));
    bot.land();
    bot.wait(batchWindowWithMarginMs);
    bot.read(createResultLine('One. Two and a half. Three.'));
    bot.land();
    assert.deepEqual(bot.getSaved().unsentTexts, []);
    assert.equal(bot.landed.join(''), 'One. Two and a half. Three.');
  });

  it('a piece that lands while the words read together with it, behind a tool call, are still in their batch', () => {
    const bot = startBot();
    bot.read(createTextLine('Before the tool.'), toolLine, createTextLine('After it.'));
    bot.land();
    assert.deepEqual(bot.landed, ['Before the tool.']);
    assert.ok((bot.getSaved().logTail?.offsetBytes ?? 0) > 0, 'the place is behind the piece, before the words in the batch');
    bot.wait(batchWindowWithMarginMs);
    bot.land();
    assert.deepEqual(bot.landed, ['Before the tool.', 'After it.']);
  });

  it('a sub-agent writes at the same time: its words in their batch do not hold the place back', () => {
    const bot = startBot();
    bot.read(createTextLine('The answer.'));
    bot.wait(streamOutputBatchMs / 2);
    bot.read(createTextLine('A sub-agent\'s words.', 'toolu_1'), createTextLine('\n', 'toolu_1'));
    bot.wait(streamOutputBatchMs / 2);
    bot.land();
    assert.deepEqual(bot.landed, ['The answer.']);
    bot.wait(batchWindowWithMarginMs);
    assert.deepEqual(bot.subagentTexts.map((text) => text.trim()), ['A sub-agent\'s words.'], 'once');
  });

  it('words held back because they may become the closing phrase', () => {
    const bot = startBot();
    bot.read(createTextLine('An'));
    bot.wait(batchWindowWithMarginMs);
    assert.deepEqual([bot.getSaved().unsentTexts, bot.getSaved().logTail?.offsetBytes], [[], 0], 'on their way to nobody yet: the next bot reads them again');
    bot.read(createTextLine('swer is 42.'));
    bot.wait(batchWindowWithMarginMs);
    bot.land();
    bot.read(toolLine, createTextLine('Answered'));
    bot.wait(batchWindowWithMarginMs);
    bot.wait(answeredPhraseHoldMs);
    bot.land();
    assert.deepEqual(bot.landed, ['Answer is 42.', 'Answered']);
    assert.deepEqual(bot.getSaved().unsentTexts, []);
  });

  it('a prompt sent while a piece waits tells the place again, with another working state: nothing changes for the piece', () => {
    const bot = startBot();
    bot.read(createTextLine('One.'));
    bot.wait(batchWindowWithMarginMs);
    bot.read(createTextLine(' Two.'));
    assert.deepEqual(bot.getSaved().unsentTexts, ['One.']);
    bot.wait(batchWindowWithMarginMs);
    bot.land();
    bot.land();
    assert.ok(bot.getCheckedMoments() > 10, 'the kill was tried after every step');
  });

  it('the bot saves the place through the ledger wherever it saves it, and at the boot reads on from the ledger\'s', () => {
    assert.equal(botSource.match(/state\.setJsonStreamTail\(/g)?.length, 2, 'only in the two functions below');
    assert.match(getFunctionBody('saveJsonStreamTail'), /state\.setJsonStreamTail\(key, getSealedLogTail\(tail\)\);\s*if \(checkIsTelegramKey\(key\)\) shownAnswers\.noteLogRead\(key, tail\);/);
    // Which of the two places: `logTailRecord.test.ts`. The file first: a kill between the writes must not leave its old place beside a sealed one.
    assert.match(getFunctionBody('settleSavedLogTails'), /getLogTailToReadOnFrom\([\s\S]*shownAnswers\.noteLogRead\(key, logTail\);\s*await state\.setJsonStreamTail\(key, sealedLogTail\);[\s\S]*await state\.flush\(\);/);
    const takenAt = botSource.indexOf('await settleSavedLogTails(');
    assert.ok(takenAt > 0 && takenAt < botSource.indexOf('ownerAdapter.adoptExistingTmuxSession('), 'before the first log is read on');
  });
});
