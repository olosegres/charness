/**
 * The withdrawal of the questions nobody answered in time (`/question_wait`, 24 hours unless set otherwise): one sweep a minute, no timer
 * per question. A question whose time is over loses its buttons and its pin, and the agent is told, woken if it sleeps: it asks again,
 * drops the question, or finds the answer in the conversation. A topic nobody writes in is left alone after its first withdrawal.
 * What a withdrawal does to the question itself is in `openQuestions.ts`, the rules are in `utils/questionWithdrawPlan.ts`.
 * README: contracts.
 */
import { keyToString, type SessionKey } from '../../../sessionKey';
import type { PostToSessionResult } from '../../../postToSession';
import type { StateStore } from '../../../state';
import type { OpenQuestionRecord } from '../../../types';
import { neverWithdrawHours } from '../../../utils/questionWithdrawHours';
import {
  buildWithdrawnNote,
  checkIsSweepTickTrusted,
  getFirstOverdueAt,
  isWithdrawnOncePerAbsence,
  listQuestionsToWithdraw,
  type QuestionWithdrawClock,
} from '../../../utils/questionWithdrawPlan';
import type { createOpenQuestions } from './openQuestions';

/**
 * The post of one note about withdrawn questions. Its text is built at the write from what the agent has not heard of THEN: an answer
 * that comes while the post waits for a slot or a turn takes its question out of it.
 */
export interface WithdrawnNotePost {
  key: SessionKey;
  /** Whether there is still a question to tell of. */
  checkIsStillDue: () => boolean;
  /** Build the note and hand it to `write`; nothing is written when nothing is left. A write that throws leaves the questions untold. */
  writeNote: (write: (note: string) => Promise<void | 'held'>) => Promise<void | 'held'>;
}

/** What the withdrawal needs from the open questions and from the bot. */
export interface QuestionWithdrawalPorts
  extends Pick<
    ReturnType<typeof createOpenQuestions>,
    'withdrawQuestions' | 'showDueWithdrawals' | 'listUntoldWithdrawnQuestions' | 'takeUntoldWithdrawnQuestions' | 'returnUntoldWithdrawnQuestions' | 'startAbsence' | 'endAbsence'
  > {
  getState: () => Pick<StateStore, 'getOpenQuestions' | 'getWithdrawnQuestions' | 'getQuestionAbsence' | 'startQuestionWithdrawal'>;
  /** The conversation of a saved key when this instance serves it. */
  getServedConversationKey: (keyString: string) => SessionKey | null;
  /** The hours after which a topic's unanswered question is withdrawn (`0` = never), read afresh. */
  readQuestionWithdrawHours: (key: SessionKey) => number;
  /** Whether what people wrote while the bot was away has been taken in. */
  checkIsReady: () => boolean;
  /** Whether the note has to wait: a usage limit or a pause is waited out, `/sleep` holds the topic, OpenCode is not ready. */
  checkIsNoteHeld: (key: SessionKey) => boolean;
  /** Whether the conversation's agent runs, so that a note costs no start. */
  checkIsSessionLive: (key: SessionKey) => boolean;
  /** The name of the language the agent writes to the topic in. */
  readReplyLanguage: (key: SessionKey) => string;
  /** Post the note into the conversation, waking it when it sleeps, like any other post of the bot. */
  postNote: (notePost: WithdrawnNotePost) => Promise<PostToSessionResult>;
  /** How often the sweep looks. */
  sweepMs: number;
  /** The length of an hour of the setting. */
  hourMs: number;
}

/** @description Build the withdrawal over its ports; nothing runs until `start`. */
export function createQuestionWithdrawal(ports: QuestionWithdrawalPorts) {
  const { getState, getServedConversationKey, readQuestionWithdrawHours, checkIsReady, checkIsNoteHeld, checkIsSessionLive, readReplyLanguage, postNote, sweepMs, hourMs } = ports;

  let timer: NodeJS.Timeout | null = null;
  let isSweeping = false;
  let lastTickAt: number | null = null;
  /** What people wrote while the bot or its server stood still has been taken in; asked again only after the next standstill. */
  let isCaughtUp = false;
  let countedSince = 0;
  /** The conversations a note is on its way to, by serialized key. */
  const notesInFlight = new Set<string>();
  /** The conversations whose last note could not be posted: the next one waits for a running agent, so a broken start is not tried every minute. */
  const conversationsWithFailedNote = new Set<string>();

  function logFailure(what: string, key: SessionKey): (error: Error) => void {
    return (error) => console.error(`[questionWithdrawal] ${keyToString(key)}: ${what} failed:`, error);
  }

  // ── the questions whose time is over ──

  function getClock(key: SessionKey): QuestionWithdrawClock {
    return { hours: readQuestionWithdrawHours(key), hourMs, nowMs: Date.now(), sinceMs: countedSince };
  }

  /** Nobody has been there since the last withdrawal or `/sleep`: the questions stay until somebody is. */
  function checkIsLeftAlone(key: SessionKey): boolean {
    return getState().getQuestionAbsence(key) !== undefined;
  }

  /** What is due among a conversation's questions as they stand now: a word or a changed setting may have come since the sweep looked. */
  function listDueQuestions(key: SessionKey, records: readonly OpenQuestionRecord[]): OpenQuestionRecord[] {
    return checkIsLeftAlone(key) ? [] : listQuestionsToWithdraw(records, getClock(key));
  }

  /** The served conversations with a question that is due, the longest overdue one first. */
  function listOverdueConversations(): SessionKey[] {
    const overdue: { key: SessionKey; dueAt: number }[] = [];
    for (const [keyString, records] of Object.entries(getState().getOpenQuestions())) {
      const key = getServedConversationKey(keyString);
      if (key === null || checkIsLeftAlone(key)) continue;
      const dueAt = getFirstOverdueAt(records, getClock(key));
      if (dueAt !== null) overdue.push({ key, dueAt });
    }
    return overdue.sort((a, b) => a.dueAt - b.dueAt).map(({ key }) => key);
  }

  /** ONE conversation per sweep, so that many due at once neither burst into Telegram nor into the accounts. */
  async function withdrawInOneConversation(): Promise<void> {
    for (const key of listOverdueConversations()) {
      const hours = readQuestionWithdrawHours(key);
      if (hours === neverWithdrawHours) continue;
      const count = await ports.withdrawQuestions(key, (records) => listDueQuestions(key, records), hours);
      // None: the due question is being answered, or its agent told of another one, right now. It must not hold up the other topics.
      if (count === 0) continue;
      console.log(`[questionWithdrawal] ${keyToString(key)}: ${count} question(s) withdrawn after ${hours} h without an answer`);
      return;
    }
  }

  // ── the note to the agent ──

  async function writeNote(key: SessionKey, write: (note: string) => Promise<void | 'held'>): Promise<void | 'held'> {
    const taken = await ports.takeUntoldWithdrawnQuestions(key);
    if (taken.length === 0) return;
    try {
      return await write(buildWithdrawnNote(taken, { nowMs: Date.now(), language: readReplyLanguage(key) }));
    } catch (error) {
      await ports.returnUntoldWithdrawnQuestions(key, taken);
      throw error;
    }
  }

  async function tellAgent(key: SessionKey): Promise<void> {
    const conversationKey = keyToString(key);
    notesInFlight.add(conversationKey);
    try {
      const posted = await postNote({
        key,
        checkIsStillDue: () => ports.listUntoldWithdrawnQuestions(key).length > 0,
        writeNote: (write) => writeNote(key, write),
      });
      if (posted.ok || posted.reason === 'no-longer-due') {
        conversationsWithFailedNote.delete(conversationKey);
        return;
      }
      conversationsWithFailedNote.add(conversationKey);
      console.warn(`[questionWithdrawal] ${conversationKey}: the note was not posted (${posted.reason}); it goes once the agent runs`);
    } catch (error) {
      conversationsWithFailedNote.add(conversationKey);
      throw error;
    } finally {
      notesInFlight.delete(conversationKey);
    }
  }

  function checkIsNoteDue(key: SessionKey): boolean {
    const conversationKey = keyToString(key);
    if (notesInFlight.has(conversationKey) || ports.listUntoldWithdrawnQuestions(key).length === 0 || checkIsNoteHeld(key)) return false;
    return !conversationsWithFailedNote.has(conversationKey) || checkIsSessionLive(key);
  }

  /** Not awaited: a post waits for its account's slot and for a running turn, the sweep goes on meanwhile. */
  function tellAgentsOfWithdrawals(): void {
    for (const keyString of Object.keys(getState().getWithdrawnQuestions())) {
      const key = getServedConversationKey(keyString);
      if (key !== null && checkIsNoteDue(key)) tellAgent(key).catch(logFailure('the note to the agent', key));
    }
  }

  // ── the sweep ──

  async function sweep(): Promise<void> {
    const previousTickAt = lastTickAt;
    lastTickAt = Date.now();
    if (!checkIsSweepTickTrusted(previousTickAt, lastTickAt, sweepMs)) {
      isCaughtUp = false;
      return;
    }
    isCaughtUp ||= checkIsReady();
    if (isSweeping || !isCaughtUp) return;
    isSweeping = true;
    try {
      await withdrawInOneConversation();
      tellAgentsOfWithdrawals();
    } finally {
      isSweeping = false;
    }
  }

  /** @description Start the sweep, once the sessions are restored; a withdrawal the last bot could not show is shown now. */
  function start(): void {
    countedSince = getState().startQuestionWithdrawal(Date.now());
    for (const keyString of Object.keys(getState().getWithdrawnQuestions())) {
      const key = getServedConversationKey(keyString);
      if (key !== null) ports.showDueWithdrawals(key).catch(logFailure('showing a withdrawal', key));
    }
    timer = setInterval(() => { sweep().catch((error) => console.error('[questionWithdrawal] the sweep failed:', error)); }, sweepMs);
    timer.unref();
  }

  function stop(): void {
    if (timer) clearInterval(timer);
    timer = null;
  }

  // ── absence ──

  /** @description A person wrote or tapped in the topic: questions kept through an absence get their whole time again. */
  function notePersonIsBack(key: SessionKey): void {
    ports.endAbsence(key).catch(logFailure('ending the absence', key));
  }

  /** @description `/sleep`: nobody wants to hear from the agent, so nothing is withdrawn until a person is back. */
  function noteTopicSleeps(key: SessionKey): void {
    if (isWithdrawnOncePerAbsence) ports.startAbsence(key).catch(logFailure('starting the absence', key));
  }

  return { start, stop, sweep, notePersonIsBack, noteTopicSleeps };
}
