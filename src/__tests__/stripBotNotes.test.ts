/**
 * @description What the bot itself wrote to the agent is no word of the person: the recap of `/sessions` leaves it out, the hand-over to
 * another agent too, and what the person said beside it stays (TGC-120). Every note here is written by the function that writes it for
 * the agent, so a change of its wording that the stripping does not know fails this file.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readRecentClaudeTurns } from '../adapters/claudeCliAdapter';
import { mapOpenCodeMessagesToTurns } from '../adapters/openCodeAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { getKeyInLang, localeCodes, runWithLocale } from '../i18n';
import { getOpenCodeV2Turns } from '../openCodeV2/history';
import { buildAnswerTailReminder } from '../requests/answerTail';
import { buildRequestHeader, buildWakeUpReminder } from '../requests/requestHeader';
import { formatResumeContext } from '../resumeContext';
import { buildThreadContextPreamble, getUserPromptWithoutGlue, prependThreadContextPreamble } from '../threadContextPreamble';
import { formatTodoBoardBlocks, formatTodoBoardPeerBlock } from '../todos/board';
import { formatOwnTodoList } from '../todos/format';
import { buildTodoReminderText } from '../todos/nag';
import type { RecentTurn } from '../types';
import { buildFallbackBridgePrompt } from '../utils/fallbackBridge';
import { formatIsoLocalOffset } from '../utils/isoTimestamp';
import { getTextWithHeldPrompts, type LimitHeldPrompt } from '../utils/limitHeldPrompts';
import { buildLostWorkNote, type LostWorkRecord, type LostWorkTelling } from '../utils/lostWork';
import { midTurnAnswerCheckPrompt, midTurnAnswerReminderPrompt } from '../utils/midTurnAnswerWatch';
import { buildSleepNote, type SleepNoteRecord } from '../utils/sleepPlan';

const nowMs = Date.UTC(2026, 11, 31, 10, 0);
const words = 'look at the PR\n\n[1] is the important one';
const preamble = buildThreadContextPreamble({ key: makeTelegramKey(-1001111111111, 111), subdir: 'example' });

const lostWork: LostWorkRecord = { reason: 'slept', lostAt: nowMs, backgroundTasks: [{ taskId: 'b1', description: 'the build' }], scheduledJobCount: 1, hasUnreadTaskResult: true, wasTurnInFlight: true };
const worker = { name: 'reviewer', pids: [42], runDir: '/tmp/run', workDir: '/tmp/work' };
const sleep: SleepNoteRecord = { at: nowMs, removedJobs: [{ name: 'nightly', scheduleText: 'daily', prompt: 'Run it.\n\nThen report.' }], stoppedWorkers: [worker], quietWorkers: [worker] };
const tellings: LostWorkTelling[] = ['plain', 'watchHeld', 'runHeader'];

/** What the bot puts ahead of a person's words. */
const notesAhead: Record<string, string> = {
  'the /sleep note': `${buildSleepNote(sleep, lostWork, 'English')}\n\n`,
  'the note of a /sleep that stopped short': `${buildSleepNote({ ...sleep, stopFailure: 'no answer' }, null, 'English')}\n\n`,
  ...Object.fromEntries(tellings.map((telling) => [`the lost-work note (${telling})`, `${buildLostWorkNote(lostWork, 'English', { telling })}\n\n`])),
  'the request header': buildRequestHeader({ requestId: 'r-1', originDescription: 'a message in this topic', isPlainTextHidden: false, supersededRequestIds: ['r-0'] }),
  'the header of a scheduled request': buildRequestHeader({ requestId: 'r-1', originDescription: 'a schedule', isPlainTextHidden: true, isAnswerOnlyWithResult: true }),
};

/** What it writes as a prompt of its own. */
const wholeNotes: Record<string, string> = {
  'the lost-work note alone': buildLostWorkNote(lostWork, 'English'),
  'a request\'s reminder': buildWakeUpReminder({ requestId: 'r-1', reason: 'silentTurn' }),
  'the reminder after a final answer': buildAnswerTailReminder('r-1'),
  'the mid-turn answer reminder': midTurnAnswerReminderPrompt,
  'the mid-turn answer check': midTurnAnswerCheckPrompt,
  'the todo reminder': buildTodoReminderText(undefined, nowMs),
};

const board = formatTodoBoardBlocks('[Project board · example · 1 other topic]', [
  { lastActivityAt: 1, text: formatTodoBoardPeerBlock('#deploy (example)', { version: 1, conversationKey: '-1001111111111:5', items: [], nextItemNumber: 1, revision: 1 }, { session: 'working', workerCount: 2 }, nowMs) },
], 3000);
const ownList = formatOwnTodoList([{ id: 't1', title: 'Write notes', status: 'queued', source: 'agent', createdAt: nowMs, updatedAt: nowMs}], nowMs);

/** What it puts behind them. */
const notesBehind: Record<string, string> = {
  'the project board': board,
  'the changes of the project board': board.replace('[Project board · example · 1 other topic]', '[Project board — changes since 10:00]'),
  'the agent\'s own list': ownList,
  'the board and the list': `${board}\n\n${ownList}`,
  'the todo reminder': buildTodoReminderText(nowMs - 3_600_000, nowMs),
};

describe('a stored prompt without what the bot wrote into it (TGC-120)', () => {
  for (const [name, note] of Object.entries(notesAhead)) {
    it(`${name}: the person's words alone are left`, () => {
      assert.equal(getUserPromptWithoutGlue(prependThreadContextPreamble(preamble, `${note}${words}`)), words);
      assert.equal(getUserPromptWithoutGlue(`first\n${note}${words}`), `first\n${words}`, 'two messages the CLI stored as one');
    });
  }

  for (const [name, note] of Object.entries(notesBehind)) {
    it(`${name}: the person's words alone are left`, () => {
      assert.equal(getUserPromptWithoutGlue(`${words}\n\n${note}`), words);
      assert.equal(getUserPromptWithoutGlue(`${words}\n\n${note}\nand the README`), `${words}\nand the README`, 'two messages the CLI stored as one');
    });
  }

  for (const [name, note] of Object.entries(wholeNotes)) {
    it(`${name}: nothing is left`, () => {
      assert.equal(getUserPromptWithoutGlue(prependThreadContextPreamble(preamble, note)).trim(), '');
      assert.equal(getUserPromptWithoutGlue(`${note}\n${words}`).trim(), words, 'a message of the person stored behind it stays');
    });
  }

  const scheduledRuns: LimitHeldPrompt[] = [{ text: '[Scheduled run "digest"]\nCollect the news.\n\nThen report.' }, { text: '[Scheduled run "backup"]\nCheck the backups.' }];
  const pausedNote: LimitHeldPrompt = { text: 'Go on where you stopped.', heldFor: 'pause', kind: 'note' };

  it('what was held over a usage limit or a pause and rides the message: the person\'s words alone are left', () => {
    assert.equal(getUserPromptWithoutGlue(getTextWithHeldPrompts(words, scheduledRuns)), words);
    assert.equal(getUserPromptWithoutGlue(getTextWithHeldPrompts(words, [pausedNote])), words);
    assert.equal(getUserPromptWithoutGlue(`${getTextWithHeldPrompts(words, [...scheduledRuns, pausedNote])}\n\n${board}`), words);
  });

  it('a person\'s words that were held stay, without the bot\'s line above them', () => {
    const update = '[Issue update · request r-1 is open]\nAnna wrote: use the blue one';
    assert.equal(getUserPromptWithoutGlue(getTextWithHeldPrompts(words, [...scheduledRuns, { text: update, heldFor: 'pause', kind: 'update' }])), `${words}\n\n${update}`);
    const request = `${notesAhead['the request header']}please\n\nand soon`;
    assert.equal(getUserPromptWithoutGlue(getTextWithHeldPrompts(words, [...scheduledRuns, { text: request }])), `${words}\n\nplease\n\nand soon`);
    const scheduledRequest = `${notesAhead['the header of a scheduled request']}Collect the news.`;
    assert.equal(getUserPromptWithoutGlue(getTextWithHeldPrompts(words, [{ text: scheduledRequest }])), words, 'a scheduled run of a request is nobody\'s words');
  });

  it('the time ahead of it all, and the notes one behind the other', () => {
    const prompt = prependThreadContextPreamble(preamble, `${notesAhead['the /sleep note']}${notesAhead['the request header']}${words}`);
    assert.equal(getUserPromptWithoutGlue(`${formatIsoLocalOffset(nowMs)}\n\n${prompt}\n\n${board}`), words);
  });

  it('words that only look like a note stay', () => {
    for (const text of ['[charness] is the bot, isn\'t it?', '[Request r-1 · from: Anna]\n\nplease', '[Todo] buy milk', 'Your published todo list: where is it?', '2026-12-31 is a holiday', '[Project board] is empty']) {
      assert.equal(getUserPromptWithoutGlue(text), text);
    }
  });
});

describe('the recap of /sessions and the hand-over (TGC-120)', () => {
  const said: RecentTurn[] = [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'one' }, { role: 'user', text: 'second' }];

  it('the bot\'s "go on" after a limit is no word of the person, in any language', () => {
    for (const locale of localeCodes) {
      const nudge = getKeyInLang(locale, 'apiRetry.continueNudge');
      assert.ok(nudge);
      assert.doesNotMatch(formatResumeContext([...said, { role: 'user', text: nudge }]) ?? '', new RegExp(nudge.slice(0, 8)), locale);
    }
  });

  it('of the hand-over from another agent the recap shows what the person wrote with the switch, nothing without', () => {
    const buildBridge = (userMessage?: string) => buildFallbackBridgePrompt({ fromLabel: 'Claude', toLabel: 'OpenCode', turns: said, reason: 'manual', resetsAtText: null, compactionSummary: 'the summary', replyLanguage: 'English', userMessage });
    const withWords = formatResumeContext([{ role: 'user', text: buildBridge('go on\n\nwith the docs') }, { role: 'assistant', text: 'one' }]) ?? '';
    assert.match(withWords, /go on\n\nwith the docs/);
    assert.doesNotMatch(withWords, /Backend switch|the summary|first/);
    const without = formatResumeContext([{ role: 'user', text: buildBridge() }, { role: 'assistant', text: 'one' }]) ?? '';
    assert.equal(without.split('\n\n').length, 2, without);
  });

  it('a note takes no place of the last messages: OpenCode 2, OpenCode 1 and Claude', () => {
    const note = wholeNotes['a request\'s reminder'];
    const stored = [...said, { role: 'user' as const, text: note }, { role: 'assistant' as const, text: 'two' }, { role: 'user' as const, text: note }];
    const expected = [...said.slice(1), { role: 'assistant', text: 'two' }];
    assert.deepEqual(getOpenCodeV2Turns(stored.map((turn, index) => (turn.role === 'user'
      ? { id: `m${index}`, type: 'user', text: turn.text, time: { created: 1 } }
      : { id: `m${index}`, type: 'assistant', content: [{ type: 'text', text: turn.text }], time: { created: 1 } })).reverse(), 3), expected);
    assert.deepEqual(mapOpenCodeMessagesToTurns(stored.map((turn) => ({ info: { role: turn.role }, parts: [{ type: 'text', text: turn.text }] })), 3), expected);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-bot-notes-'));
    try {
      const file = path.join(folder, 'transcript.jsonl');
      fs.writeFileSync(file, stored.map((turn) => `${JSON.stringify({ type: turn.role, message: { role: turn.role, content: turn.role === 'user' ? turn.text : [{ type: 'text', text: turn.text }] } })}\n`).join(''));
      assert.deepEqual(readRecentClaudeTurns(file, 3), expected);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('OpenCode 1: a compaction summary is no answer of the agent, nor is what OpenCode wrote for the person', () => {
    const records = [
      { info: { role: 'user' }, parts: [{ type: 'text', text: 'fix it' }] },
      { info: { role: 'assistant', summary: true }, parts: [{ type: 'text', text: 'an older summary' }] },
      { info: { role: 'user' }, parts: [{ type: 'text', synthetic: true, text: 'Continue if you have next steps' }] },
      { info: { role: 'assistant' }, parts: [{ type: 'text', text: 'fixed' }] },
      { info: { role: 'assistant', summary: true }, parts: [{ type: 'text', text: 'the summary' }] },
    ];
    assert.deepEqual(mapOpenCodeMessagesToTurns(records, 6), [{ role: 'user', text: 'fix it' }, { role: 'assistant', text: 'fixed' }]);
  });

  it('its heading is right for any number of messages', () => {
    const getHeading = (count: number) => (formatResumeContext(Array.from({ length: count }, (): RecentTurn => ({ role: 'assistant', text: 'x' }))) ?? '').split('\n')[0];
    runWithLocale('ru', () => assert.deepEqual([1, 3].map(getHeading), ['↩️ Возобновлено. Последние сообщения (1):', '↩️ Возобновлено. Последние сообщения (3):']));
    runWithLocale('uk', () => assert.deepEqual([1, 3].map(getHeading), ['↩️ Відновлено. Останні повідомлення (1):', '↩️ Відновлено. Останні повідомлення (3):']));
  });
});
