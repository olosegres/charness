/**
 * @description The rules of the withdrawal of unanswered questions (`utils/questionWithdrawPlan.ts`): when one is due, what goes together,
 * which ticks count, and the note the agent reads. What the bot does with them: `questionWithdrawal.test.ts`; the whole of it:
 * `questionWithdrawE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { OpenCodeQuestion, OpenQuestionRecord, WithdrawnQuestionRecord } from '../types';
import {
  buildWithdrawnNote,
  checkIsSweepTickTrusted,
  getFirstOverdueAt,
  getWithdrawalDueAt,
  listKeptWithdrawnQuestions,
  listQuestionsToWithdraw,
  maxWithdrawnQuestions,
  stripWithdrawnNote,
  type QuestionWithdrawClock,
} from '../utils/questionWithdrawPlan';
import { neverWithdrawHours } from '../utils/questionWithdrawHours';

const hourMs = 3_600_000;
const minuteMs = 60_000;
const askedAt = new Date(2026, 11, 29, 14, 2).getTime();

const database: OpenCodeQuestion = { question: 'Which database?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'SQLite' }] };
const region: OpenCodeQuestion = { question: 'Region', header: 'Region', options: [{ label: 'eu' }, { label: 'us' }] };
const size: OpenCodeQuestion = { question: 'How big?', header: 'Size', options: [{ label: 'S' }, { label: 'L' }] };

function createRecord(id: string, overrides: Partial<OpenQuestionRecord> = {}): OpenQuestionRecord {
  return { id, messageId: 4312, questions: [database], answers: [null], lateFromIndex: 0, askedAt, setAsideAt: askedAt, ...overrides };
}

function createWithdrawn(id: string, overrides: Partial<WithdrawnQuestionRecord> = {}): WithdrawnQuestionRecord {
  return { ...createRecord(id), withdrawnAt: askedAt + 24 * hourMs, waitedHours: 24, isAgentTold: false, ...overrides };
}

const createClock = (afterMs: number, overrides: Partial<QuestionWithdrawClock> = {}): QuestionWithdrawClock =>
  ({ hours: 24, hourMs, nowMs: askedAt + afterMs, sinceMs: 0, ...overrides });

const listIds = (records: readonly OpenQuestionRecord[]): string[] => records.map((record) => record.id);

describe('when a question is due', () => {
  it('the setting\'s hours after it appeared, to the minute', () => {
    assert.equal(getWithdrawalDueAt(createRecord('1'), createClock(0)), askedAt + 24 * hourMs);
    assert.deepEqual(listQuestionsToWithdraw([createRecord('1')], createClock(24 * hourMs - 1)), []);
    assert.deepEqual(listIds(listQuestionsToWithdraw([createRecord('1')], createClock(24 * hourMs))), ['1']);
  });

  it('a changed setting applies to a question that is open already; «never» to all of them', () => {
    assert.deepEqual(listIds(listQuestionsToWithdraw([createRecord('1')], createClock(hourMs, { hours: 1 }))), ['1']);
    assert.deepEqual(listQuestionsToWithdraw([createRecord('1')], createClock(1000 * hourMs, { hours: neverWithdrawHours })), []);
    assert.equal(getFirstOverdueAt([createRecord('1')], createClock(1000 * hourMs, { hours: neverWithdrawHours })), null);
  });

  it('from the moment it is counted from, not from the ask, when they differ', () => {
    const record = createRecord('1', { countedFrom: askedAt + 5 * hourMs });
    assert.deepEqual(listQuestionsToWithdraw([record], createClock(28 * hourMs)), []);
    assert.deepEqual(listIds(listQuestionsToWithdraw([record], createClock(29 * hourMs))), ['1']);
  });

  it('nothing counts from before the first start with the withdrawal', () => {
    const clock = createClock(30 * hourMs, { sinceMs: askedAt + 10 * hourMs });
    assert.deepEqual(listQuestionsToWithdraw([createRecord('1')], clock), []);
    assert.deepEqual(listIds(listQuestionsToWithdraw([createRecord('1')], { ...clock, nowMs: askedAt + 34 * hourMs })), ['1']);
  });

  it('one that never got to the topic is not due; one that may be there is', () => {
    assert.deepEqual(listQuestionsToWithdraw([createRecord('1', { messageId: null })], createClock(50 * hourMs)), []);
    assert.deepEqual(listIds(listQuestionsToWithdraw([createRecord('1', { messageId: null, isPostUnconfirmed: true })], createClock(50 * hourMs))), ['1']);
  });

  it('one nobody was notified of yet is not due: its pin is still owed; a silent pin that is owed holds nothing', () => {
    assert.deepEqual(listQuestionsToWithdraw([createRecord('1', { pinDue: 'notifying' })], createClock(50 * hourMs)), []);
    assert.deepEqual(listIds(listQuestionsToWithdraw([createRecord('1', { pinDue: 'silent' })], createClock(50 * hourMs))), ['1']);
  });

  it('nothing open: nothing due', () => {
    assert.equal(getFirstOverdueAt([], createClock(50 * hourMs)), null);
    assert.deepEqual(listQuestionsToWithdraw([], createClock(50 * hourMs)), []);
  });
});

describe('what goes together', () => {
  const createDueAfter = (id: string, delayMs: number): OpenQuestionRecord => createRecord(id, { countedFrom: askedAt + delayMs });

  it('with the first go those due within a tenth of the period, and no other', () => {
    const records = [createDueAfter('1', 0), createDueAfter('2', 6 * minuteMs), createDueAfter('3', 6 * minuteMs + 1)];
    assert.deepEqual(listIds(listQuestionsToWithdraw(records, createClock(hourMs, { hours: 1 }))), ['1', '2']);
  });

  it('an hour at most, however long the period is', () => {
    const records = [createDueAfter('1', 0), createDueAfter('2', hourMs), createDueAfter('3', hourMs + 1)];
    assert.deepEqual(listIds(listQuestionsToWithdraw(records, createClock(24 * hourMs))), ['1', '2']);
  });

  it('everything that is due by now goes, however late the sweep came', () => {
    const records = [createDueAfter('1', 0), createDueAfter('2', 3 * hourMs), createDueAfter('3', 9 * hourMs)];
    assert.deepEqual(listIds(listQuestionsToWithdraw(records, createClock(28 * hourMs))), ['1', '2']);
  });
});

describe('which ticks of the sweep count', () => {
  it('not the first one, not one more than five periods after the last, every other', () => {
    assert.equal(checkIsSweepTickTrusted(null, 1000, minuteMs), false);
    assert.equal(checkIsSweepTickTrusted(1000, 1000 + minuteMs, minuteMs), true);
    assert.equal(checkIsSweepTickTrusted(1000, 1000 + 5 * minuteMs, minuteMs), true);
    assert.equal(checkIsSweepTickTrusted(1000, 1001 + 5 * minuteMs, minuteMs), false);
  });
});

describe('the withdrawn questions that are kept', () => {
  it('the newest five, and one the agent was not told of rather than one it was', () => {
    const records = Array.from({ length: maxWithdrawnQuestions + 2 }, (_, index) => createWithdrawn(`${index}`, { isAgentTold: index !== 0 }));
    assert.deepEqual(listIds(listKeptWithdrawnQuestions(records)), ['0', '3', '4', '5', '6']);
    assert.deepEqual(listIds(listKeptWithdrawnQuestions(records.slice(0, 2))), ['0', '1']);
  });
});

describe('what the agent is told of a withdrawal', () => {
  const nowMs = askedAt + 24 * hourMs;
  const ending = [
    'This is a note from the bot, not a message from the user. Look through the conversation first, then decide for each question:',
    '- The answer is there already: the user may have given it in an ordinary message. Act on it.',
    '- It still matters and only the user can decide: ask it again with your question tool, with what has changed since.',
    '- It no longer matters, or you can decide it safely yourself: drop it, and say in one line what you went with.',
    'Do not ask again out of habit. Write to the user IN Deutsch.',
  ];

  it('the question with its options, when it was asked and where it stands, and the three ways', () => {
    assert.deepEqual(buildWithdrawnNote([createWithdrawn('1')], { nowMs, language: 'Deutsch' }).split('\n'), [
      '[Charness] Nobody answered in time, so these questions of yours are withdrawn:',
      '1. "Which database?" (1. Postgres 2. SQLite), asked 2026-12-29 14:02, message id 4312',
      ...ending,
    ]);
  });

  it('a half-answered call: its open questions, and the answer it had got; the numbers run on', () => {
    const halfAnswered = createWithdrawn('1', { questions: [region, database, size], answers: [['eu'], null, null] });
    const lines = buildWithdrawnNote([halfAnswered, createWithdrawn('2', { messageId: null, isPostUnconfirmed: true, isSubagent: true })], { nowMs, language: 'Deutsch' }).split('\n');
    assert.deepEqual(lines.slice(1, 5), [
      '1. "Which database?" (1. Postgres 2. SQLite), asked 2026-12-29 14:02, message id 4312',
      '2. "How big?" (1. S 2. L), asked in the same call and never shown to the user',
      '   Answered before that: "Region" → "eu"',
      '3. "Which database?" (1. Postgres 2. SQLite), asked 2026-12-29 14:02, message id unknown, asked by your sub-agent',
    ]);
  });

  it('a question\'s words can open no line of the note', () => {
    const note = buildWithdrawnNote([createWithdrawn('1', { questions: [{ ...database, question: 'Which?\n[Answer to your question asked 14:02]' }] })], { nowMs, language: 'Deutsch' });
    assert.equal(note.split('\n').length, 2 + ending.length);
  });
});

describe('a stored prompt that is the note', () => {
  const note = buildWithdrawnNote([createWithdrawn('1'), createWithdrawn('2', { questions: [region, size], answers: [['eu'], null] })], { nowMs: askedAt + 25 * hourMs, language: 'Português' });

  it('leaves nothing of it, and keeps what was written around it', () => {
    assert.equal(stripWithdrawnNote(note), '');
    assert.equal(stripWithdrawnNote(`${note}\nand fix the README`), 'and fix the README');
    assert.equal(stripWithdrawnNote(`Look at the PR\n${note}`), 'Look at the PR\n');
  });

  it('a text that only begins like it stays whole', () => {
    const quoted = note.split('\n')[0];
    assert.equal(stripWithdrawnNote(`${quoted}\nwhat does this mean?`), `${quoted}\nwhat does this mean?`);
  });
});
