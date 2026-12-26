import type { ThreadSendOutcome } from '../connectors/telegram/sendOutcome';
import type { ArrivingInputKind } from './arrivingInputs';

/**
 * @description The messages of people that a stop of the bot cut off before they reached the agent, for as long as their senders are not
 * told to send them again. The list is saved (`state.json` `lostInputs`) before the first line goes out, and a message is struck off once its
 * line is in the topic: a stop has little time and Telegram may be slow, so what it leaves is told by the next bot. Nobody is left without a
 * word; a line whose send got no answer may come twice.
 */

/** Which message it was: ids only, never its words. */
export interface LostInputRecord {
  /** The conversation, as `state.json` names it. */
  threadKey: string;
  kind: ArrivingInputKind;
  /** The message to put the line under; none for an album that was still coming in. */
  messageId?: number;
  mediaGroupId?: string;
  /** Who sent it, where the bot had not checked yet whether it listens to them. */
  senderId?: number;
}

/** What came of a telling, counted as it happens: a stop reads it when its time is up. */
export interface LostInputTally {
  toldCount: number;
  /** Telegram takes no message there any more (the topic is deleted). */
  refusedCount: number;
}

export function createLostInputTally(): LostInputTally {
  return { toldCount: 0, refusedCount: 0 };
}

export interface LostInputTellerPorts {
  getRecords(): LostInputRecord[];
  saveRecords(records: LostInputRecord[]): void;
  /** Whether the bot listens to the sender in that conversation; `null` — it cannot know right now. */
  checkIsSpeaker(threadKey: string, senderId: number): Promise<boolean | null>;
  /** Post the line about one message; `signal` takes back one that has not gone out yet. */
  tell(record: LostInputRecord, signal?: AbortSignal): Promise<ThreadSendOutcome>;
}

export interface LostInputTellingOptions {
  /** Each after the one before, so that they hold up no other topic. */
  isOneByOne?: boolean;
  /** The time is up: what has not gone out stays on the list. */
  signal?: AbortSignal;
}

export interface LostInputTeller {
  /** Put them on the saved list, each message once. */
  add(records: LostInputRecord[]): void;
  /** It needs no line any more. */
  strikeOff(record: LostInputRecord): void;
  /** Tell everybody on the list; never rejects. */
  tellAll(tally: LostInputTally, options?: LostInputTellingOptions): Promise<void>;
  /** How many are still on the list. */
  getLeftCount(): number;
}

type TellingResult = 'told' | 'refused' | 'ignored' | 'left';

function checkIsSameInput(one: LostInputRecord, other: LostInputRecord): boolean {
  if (one.threadKey !== other.threadKey) return false;
  return (one.messageId !== undefined && one.messageId === other.messageId) || (one.mediaGroupId !== undefined && one.mediaGroupId === other.mediaGroupId);
}

/** A refusal that no later try changes; anything else may pass, or may have landed. */
function checkIsRefusedForGood(outcome: ThreadSendOutcome): boolean {
  return outcome.kind === 'failed' && !outcome.isRetryable && !outcome.isCancelled && !outcome.isPossiblyLanded;
}

export function createLostInputTeller({ getRecords, saveRecords, checkIsSpeaker, tell }: LostInputTellerPorts): LostInputTeller {
  /** What is being told right now: a second telling (a stop while the start's goes on) waits for it instead of sending the line again. */
  const inProgress = new Map<string, Promise<TellingResult>>();

  function strikeOff(record: LostInputRecord): void {
    const records = getRecords();
    const left = records.filter((other) => !checkIsSameInput(record, other));
    if (left.length !== records.length) saveRecords(left);
  }

  async function tellOne(record: LostInputRecord, signal?: AbortSignal): Promise<TellingResult> {
    try {
      if (record.senderId !== undefined) {
        const isSpeaker = await checkIsSpeaker(record.threadKey, record.senderId);
        if (isSpeaker === null) return 'left';
        if (!isSpeaker) {
          strikeOff(record);
          return 'ignored';
        }
      }
      if (signal?.aborted) return 'left';
      const outcome = await tell(record, signal);
      if (outcome.kind !== 'sent' && !checkIsRefusedForGood(outcome)) return 'left';
      strikeOff(record);
      return outcome.kind === 'sent' ? 'told' : 'refused';
    } catch (error) {
      console.warn(`[lost-input] telling ${record.threadKey} of a lost message failed: ${error instanceof Error ? error.message : error}`);
      return 'left';
    }
  }

  async function tellOnce(record: LostInputRecord, tally: LostInputTally, signal?: AbortSignal): Promise<void> {
    const id = `${record.threadKey}|${record.messageId ?? record.mediaGroupId}`;
    const telling = inProgress.get(id) ?? tellOne(record, signal).finally(() => inProgress.delete(id));
    inProgress.set(id, telling);
    const result = await telling;
    if (result === 'told') tally.toldCount += 1;
    if (result === 'refused') tally.refusedCount += 1;
  }

  return {
    add: (records) => {
      const listed = [...getRecords()];
      for (const record of records) {
        if (!listed.some((other) => checkIsSameInput(record, other))) listed.push(record);
      }
      saveRecords(listed);
    },
    strikeOff,
    tellAll: async (tally, { isOneByOne = false, signal } = {}) => {
      if (!isOneByOne) {
        await Promise.all(getRecords().map((record) => tellOnce(record, tally, signal)));
        return;
      }
      for (const record of getRecords()) {
        const isStillListed = getRecords().some((other) => checkIsSameInput(record, other));
        if (isStillListed) await tellOnce(record, tally, signal);
      }
    },
    getLeftCount: () => getRecords().length,
  };
}

/** @description What came of a telling, for the log: only what is known to be told counts as told. `leftFor`: when the rest is tried again. */
export function formatLostInputTally({ toldCount, refusedCount }: LostInputTally, leftCount: number, leftFor: string): string {
  const refused = refusedCount === 0 ? '' : `, ${refusedCount} refused by Telegram for good`;
  const left = leftCount === 0 ? '' : `, ${leftCount} left for ${leftFor}`;
  return `${toldCount + refusedCount + leftCount} message(s) did not reach the agent: ${toldCount} told${refused}${left}`;
}

/** How often a started bot looks whether Telegram has handed over what it still had. */
const readyCheckMs = 500;
/** When what could not be told is tried again. */
const tellAgainMs = 60_000;

export interface LostInputStartPorts {
  teller: LostInputTeller;
  /** Whether the updates Telegram still had for the bot are in: a message among them reaches the agent after all ({@link LostInputTeller.strikeOff}). */
  checkIsReady(): boolean;
  setTimer(look: () => void, delayMs: number): void;
  log(line: string): void;
}

/** @description A started bot tells whom the stop before it had no time for, one line after another so that they hold up no other topic, until nobody is left. */
export function startTellingLostInputs({ teller, checkIsReady, setTimer, log }: LostInputStartPorts): void {
  const look = async (): Promise<void> => {
    if (!checkIsReady()) {
      setTimer(lookNow, readyCheckMs);
      return;
    }
    const tally = createLostInputTally();
    await teller.tellAll(tally, { isOneByOne: true });
    const leftCount = teller.getLeftCount();
    if (tally.toldCount + tally.refusedCount > 0) log(formatLostInputTally(tally, leftCount, 'later'));
    if (leftCount > 0) setTimer(lookNow, tellAgainMs);
  };
  const lookNow = (): void => { void look(); };
  if (teller.getLeftCount() > 0) setTimer(lookNow, readyCheckMs);
}
