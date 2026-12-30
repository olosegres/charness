/**
 * @description Pure plan for the withdrawal of the questions nobody answered in time (`connectors/telegram/commands/questionWithdrawal.ts`):
 * when a question is due, which ones go together, and what the agent is told. The bot owns the clock and every side effect.
 */

import type { OpenCodeQuestion, OpenQuestionRecord, WithdrawnQuestionRecord } from '../types';
import { formatLocalClockWithDateIfNotToday } from './localClock';
import { formatEarlierAnswers, formatQuestionMessageId, formatQuestionWithOptions } from './openQuestionPlan';
import { neverWithdrawHours } from './questionWithdrawHours';

/**
 * Whether a topic whose questions were withdrawn keeps the ones asked after it until a person writes or taps there. With `false` every
 * question gets its period, also while its owner is away for a week: the agent is woken, and may ask the same again, every day.
 */
export const isWithdrawnOncePerAbsence = true;

/** The most withdrawn questions kept per conversation, so that a late answer still finds its question. */
export const maxWithdrawnQuestions = 5;

/** With the first question go those due within this part of the period after it, an hour of the setting at most. */
const joinedPeriodPart = 0.1;

/** A tick later than this many periods after the last one follows a stop or a sleep of the server. */
const trustedGapPeriods = 5;

/**
 * @description Whether a tick of the sweep may withdraw anything: not the first one, and not one after a gap — what people wrote while the
 * bot or its server stood still has to be taken in first.
 */
export function checkIsSweepTickTrusted(lastTickAtMs: number | null, nowMs: number, periodMs: number): boolean {
  return lastTickAtMs !== null && nowMs - lastTickAtMs <= trustedGapPeriods * periodMs;
}

/** @description The clock the questions of a conversation are measured by. */
export interface QuestionWithdrawClock {
  /** The setting: hours a question stays, {@link neverWithdrawHours} for always. */
  hours: number;
  /** The length of such an hour (a test shortens it). */
  hourMs: number;
  nowMs: number;
  /** No time counts from before this moment: the first start with the withdrawal. */
  sinceMs: number;
}

/** A question that is in the topic, or may be: one still on its way there has no time yet. */
function checkIsInTopic(record: OpenQuestionRecord): boolean {
  return record.messageId !== null || record.isPostUnconfirmed === true;
}

/** @description When a question's time is over, epoch ms; `null`: never, or nobody was notified of it yet. */
export function getWithdrawalDueAt(record: OpenQuestionRecord, clock: QuestionWithdrawClock): number | null {
  if (clock.hours === neverWithdrawHours || !checkIsInTopic(record) || record.pinDue === 'notifying') return null;
  return Math.max(record.countedFrom ?? record.askedAt, clock.sinceMs) + clock.hours * clock.hourMs;
}

/** @description When the first of a conversation's questions is due, `null` when none is now. The longest overdue conversation goes first. */
export function getFirstOverdueAt(records: readonly OpenQuestionRecord[], clock: QuestionWithdrawClock): number | null {
  const dueTimes = records.map((record) => getWithdrawalDueAt(record, clock)).filter((dueAt) => dueAt !== null);
  const firstDueAt = Math.min(...dueTimes);
  return firstDueAt <= clock.nowMs ? firstDueAt : null;
}

/**
 * @description The questions to withdraw now: none until the first is due, then with it every one that is due shortly after — one note and
 * one wake instead of several.
 */
export function listQuestionsToWithdraw(records: readonly OpenQuestionRecord[], clock: QuestionWithdrawClock): OpenQuestionRecord[] {
  const firstDueAt = getFirstOverdueAt(records, clock);
  if (firstDueAt === null) return [];
  const joinWindowMs = Math.min(clock.hours * joinedPeriodPart, 1) * clock.hourMs;
  const lastDueAt = Math.max(clock.nowMs, firstDueAt + joinWindowMs);
  return records.filter((record) => {
    const dueAt = getWithdrawalDueAt(record, clock);
    return dueAt !== null && dueAt <= lastDueAt;
  });
}

/** @description The withdrawn questions a conversation keeps: the newest ones, and one the agent was not told of rather than one it was. */
export function listKeptWithdrawnQuestions(records: readonly WithdrawnQuestionRecord[]): WithdrawnQuestionRecord[] {
  const byNeed = [...records].reverse().sort((a, b) => Number(a.isAgentTold) - Number(b.isAgentTold));
  const kept = new Set(byNeed.slice(0, maxWithdrawnQuestions));
  return records.filter((record) => kept.has(record));
}

/** One numbered line per question of the record nobody answered, then the answers the call had got already. */
function formatWithdrawnRecord(record: WithdrawnQuestionRecord, firstNumber: number, nowMs: number): string[] {
  const open = record.questions.filter((_, index) => record.answers[index] === null);
  // Not in the topic: the question before it in its call was answered after the withdrawal, so this one was never put there.
  const place = checkIsInTopic(record) ? formatQuestionMessageId(record) : 'never shown to the user';
  const describe = (question: OpenCodeQuestion, index: number): string => {
    const asked = index === 0
      ? `asked ${formatLocalClockWithDateIfNotToday(record.askedAt, nowMs)}, ${place}`
      : 'asked in the same call and never shown to the user';
    return `${firstNumber + index}. ${formatQuestionWithOptions(question)}, ${asked}${record.isSubagent === true ? ', asked by your sub-agent' : ''}`;
  };
  const earlierAnswers = formatEarlierAnswers(record);
  return [...open.map(describe), ...(earlierAnswers === null ? [] : [`   ${earlierAnswers}`])];
}

const withdrawnNoteFirstLine = '[Charness] Nobody answered in time, so these questions of yours are withdrawn:';
const withdrawnNoteLastLineStart = 'Do not ask again out of habit. Write to the user IN ';

/** @description The note that tells an agent which of its questions were withdrawn, and leaves to it what becomes of each. */
export function buildWithdrawnNote(records: readonly WithdrawnQuestionRecord[], { nowMs, language }: { nowMs: number; language: string }): string {
  let nextNumber = 1;
  const lines = records.flatMap((record) => {
    const recordLines = formatWithdrawnRecord(record, nextNumber, nowMs);
    nextNumber += record.answers.filter((answer) => answer === null).length;
    return recordLines;
  });
  return [
    withdrawnNoteFirstLine,
    ...lines,
    'This is a note from the bot, not a message from the user. Look through the conversation first, then decide for each question:',
    '- The answer is there already: the user may have given it in an ordinary message. Act on it.',
    '- It still matters and only the user can decide: ask it again with your question tool, with what has changed since.',
    '- It no longer matters, or you can decide it safely yourself: drop it, and say in one line what you went with.',
    `${withdrawnNoteLastLineStart}${language}.`,
  ].join('\n');
}

/**
 * @description A stored prompt without the note of {@link buildWithdrawnNote}: from its first line to its last, wherever it sits (the CLI
 * joins messages queued behind each other into one turn). A text that only begins like the note stays whole.
 */
export function stripWithdrawnNote(text: string): string {
  const start = text.indexOf(withdrawnNoteFirstLine);
  const lastLineStart = start === -1 ? -1 : text.indexOf(`\n${withdrawnNoteLastLineStart}`, start);
  if (lastLineStart === -1) return text;
  const end = text.indexOf('\n', lastLineStart + 1);
  return text.slice(0, start) + (end === -1 ? '' : text.slice(end + 1));
}
