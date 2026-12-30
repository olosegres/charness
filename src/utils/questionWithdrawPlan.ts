/**
 * @description Pure plan for the withdrawal of the questions nobody answered in time (`connectors/telegram/commands/questionWithdrawal.ts`):
 * when a question is due, which ones go together, and what the agent is told. The bot owns the clock and every side effect.
 */

import type { OpenCodeQuestion, OpenQuestionRecord, WithdrawnQuestionRecord } from '../types';
import { formatLocalClockWithDateIfNotToday } from './localClock';
import { formatEarlierAnswers, formatQuestionMessageId, formatQuestionWithOptions } from './openQuestionPlan';
import { neverWithdrawHours } from './questionWithdrawHours';
import { formatHours } from './timeLengthText';

/** The most withdrawn questions kept per conversation, so that a late answer still finds its question. */
export const maxWithdrawnQuestions = 5;

/** With the first question go those due within this part of the period after it, an hour of the setting at most. */
const joinedPeriodPart = 0.1;

/** A tick later than this many periods after the last one follows a stop or a sleep of the server. */
const trustedGapPeriods = 5;

/**
 * @description Whether a tick of the sweep may withdraw anything: not the first one, and not one after a gap — what people wrote while the
 * bot or its server stood still has to be taken in first —, nor one before the last: the clock was set back, and the moments noted by the
 * old one lie ahead.
 */
export function checkIsSweepTickTrusted(lastTickAtMs: number | null, nowMs: number, periodMs: number): boolean {
  return lastTickAtMs !== null && nowMs >= lastTickAtMs && nowMs - lastTickAtMs <= trustedGapPeriods * periodMs;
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

/** @description What the note is worded from, besides the questions themselves. */
export interface WithdrawnNoteContext {
  nowMs: number;
  /** The length of an hour of the setting (a test shortens it). */
  hourMs: number;
  /** The name of the language the agent writes to the topic in. */
  language: string;
  /** When a person last wrote or tapped in the topic, as far as the bot noted it. */
  personWroteAt: number | undefined;
  /** Since when the bot notes that: of a question asked before it, silence is not claimed. */
  wordsKnownSinceMs: number;
  /** Until when words may never have come in, as after a long stop of the bot: of a question asked before it, silence is not claimed either. */
  wordsMissedTillMs: number | undefined;
  /** When the bot dropped something a person had written or tapped in the topic. */
  personWordsMissedAt: number | undefined;
}

/** @description How long a withdrawn question stood in the topic, in whole hours of the setting: its message and the note to the agent say the same. */
export function getWithdrawnWaitHours(record: WithdrawnQuestionRecord, hourMs: number): number {
  return Math.max(1, Math.round((record.withdrawnAt - (record.countedFrom ?? record.askedAt)) / hourMs));
}

/** How long the question stood in the topic, and whether anybody was there: what the agent needs to judge if it still matters. */
function formatWithdrawnWait(record: WithdrawnQuestionRecord, context: WithdrawnNoteContext): string {
  const checkIsSinceAsked = (atMs: number | undefined): boolean => atMs !== undefined && atMs > record.askedAt;
  const facts = [`${formatHours(getWithdrawnWaitHours(record, context.hourMs), 'en')} without an answer.`];
  if (checkIsSinceAsked(context.personWroteAt)) facts.push('A person has written or tapped in this topic since it was asked (a message, a command or a button).');
  if (checkIsSinceAsked(context.personWordsMissedAt)) facts.push('The bot was off for a while since it was asked, and a person wrote or tapped in this topic then: that reached neither it nor you.');
  else if (checkIsSinceAsked(context.wordsMissedTillMs)) facts.push('The bot was off for a while since it was asked: what was written in this topic then reached neither it nor you.');
  if (facts.length === 1 && record.askedAt >= context.wordsKnownSinceMs) facts.push('Nobody has written or tapped in this topic since it was asked.');
  return facts.join(' ');
}

/** One numbered line per question of the record nobody answered, then the answers the call had got already. */
function formatWithdrawnRecord(record: WithdrawnQuestionRecord, firstNumber: number, context: WithdrawnNoteContext): string[] {
  const open = record.questions.filter((_, index) => record.answers[index] === null);
  // Not in the topic: the question before it in its call was answered after the withdrawal, so this one was never put there.
  const place = checkIsInTopic(record) ? formatQuestionMessageId(record) : 'never shown to the user';
  const describe = (question: OpenCodeQuestion, index: number): string => {
    const asked = index === 0
      ? `asked ${formatLocalClockWithDateIfNotToday(record.askedAt, context.nowMs)}, ${place}`
      : 'asked in the same call and never shown to the user';
    const wait = index === 0 && checkIsInTopic(record) ? `, ${formatWithdrawnWait(record, context)}` : '';
    return `${firstNumber + index}. ${formatQuestionWithOptions(question)}, ${asked}${record.isSubagent === true ? ', asked by your sub-agent' : ''}${wait}`;
  };
  const earlierAnswers = formatEarlierAnswers(record);
  return [...open.map(describe), ...(earlierAnswers === null ? [] : [`   ${earlierAnswers}`])];
}

const withdrawnNoteFirstLine = '[Charness] Nobody answered in time, so these questions of yours are withdrawn:';
const withdrawnNoteLastLineStart = 'Whatever you choose, write to the user IN ';

/**
 * @description The note that tells an agent which of its questions were withdrawn. What becomes of each is the agent's decision, not the
 * bot's: the note gives it the facts for that and favours none of the three ways.
 */
export function buildWithdrawnNote(records: readonly WithdrawnQuestionRecord[], context: WithdrawnNoteContext): string {
  let nextNumber = 1;
  const lines = records.flatMap((record) => {
    const recordLines = formatWithdrawnRecord(record, nextNumber, context);
    nextNumber += record.answers.filter((answer) => answer === null).length;
    return recordLines;
  });
  return [
    withdrawnNoteFirstLine,
    ...lines,
    'This is a note from the bot, not a message from the user. What becomes of each question is for you to decide; it may not matter any more. Look through the conversation first, then choose:',
    '- Drop it: it no longer matters, or you can decide it safely yourself. Say in one line what you went with.',
    '- Take the answer from the conversation: the user may have given it in an ordinary message. Act on it.',
    '- Ask it again with your question tool, with what has changed since: it still matters, and only the user can decide it.',
    'Asking the same again while nobody is there is your own choice, not a duty: the new question is withdrawn in the same way.',
    `${withdrawnNoteLastLineStart}${context.language}.`,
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
