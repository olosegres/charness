/**
 * @description The messages of a person that are on their way to the agent: being downloaded, recognised, or waiting for an agent that
 * sleeps or starts. They are in this process only, and Telegram hands each message over once: an automatic update waits while there are
 * any, and a stop of the bot has the person told which to send again (`lostInputs.ts`). An album is among them once it is
 * complete; its items before that (`mediaGroupCollector.ts`) and the messages in line behind another of their topic
 * (`updateDispatcher.ts`) are told of by a list of their own.
 *
 * Each has a ticket, claimed in the tick its words are written to the agent (or taken as an answer): a stop before the claim tells the
 * person and nothing is written any more, a stop after it says nothing. So nobody is asked to send again what the agent has.
 *
 * Pure and without dependencies.
 */

/** What the person is told it was. A `text` may be a command. */
export type ArrivingInputKind = 'text' | 'file' | 'voice' | 'album';

export interface ArrivingInput<K> {
  key: K;
  kind: ArrivingInputKind;
  /** The person's message that brought it; an album's is its first item. */
  messageId: number;
  /**
   * Its words are for the shell of a terminal topic; absent or `false`: for an agent; `null`: the topic's terminal was closed, so for whatever
   * opens next. Read as it comes: the topic may change hands on its way.
   */
  isForShell?: boolean | null;
}

/** An input the stop cuts off, for the caller to tell. */
export interface LostInput<K> extends ArrivingInput<K> {
  /** The open request that keeps its words: closed before the person is told, or they are posted to the agent after the start. */
  requestId: string | null;
}

export interface ArrivingInputTicket {
  /** {@link ArrivingInput.isForShell} */
  readonly isForShell?: boolean | null;
  /** {@link ArrivingInput.messageId} */
  readonly messageId?: number;
  /** The bot stops and the person is told to send it again: nothing more is to be done for it. */
  checkIsLost(): boolean;
  /**
   * Asked right before the hand-over, with no await in between: `true` — it is handed over now, a stop says nothing of it any more;
   * `false` — it is lost, handed over all the same it would reach the agent twice.
   */
  claimHandOver(): boolean;
  /** A request that keeps its words was opened for it ({@link LostInput.requestId}). */
  noteRequest(requestId: string): void;
  /** It waits for an agent that is starting: the end of its handling does not end its way, only a claim or {@link settle} does. */
  keepPastHandling(): void;
  /** It is on its way no more: the person was told why. What is lost stays lost. */
  settle(): void;
}

export interface ArrivingInputs<K> {
  /** Handle a message that is on its way from now on, and until `handle` is over, however it ends. */
  track<TResult>(input: ArrivingInput<K>, handle: (ticket: ArrivingInputTicket) => Promise<TResult>): Promise<TResult>;
  /** The bot stops: what is on its way is lost, in the order it came, for the caller to tell. So is what comes later, which nobody is told of. */
  close(): LostInput<K>[];
  /** Whether an update has something to wait for: not for one on its way longer than `waitLimitMs`, whose handling may never end. */
  checkIsAnyExpected(): boolean;
}

export interface ArrivingInputsOptions {
  /** The most an update waits for one of them. A stop tells of it also after that. */
  waitLimitMs: number;
  /** The clock; a test sets its own. */
  getNowMs?: () => number;
}

export function createArrivingInputs<K>({ waitLimitMs, getNowMs = Date.now }: ArrivingInputsOptions): ArrivingInputs<K> {
  /** What is on its way, since when, and the request opened for it. */
  const arriving = new Map<ArrivingInput<K>, { sinceMs: number; requestId: string | null }>();
  let isClosed = false;

  async function track<TResult>(input: ArrivingInput<K>, handle: (ticket: ArrivingInputTicket) => Promise<TResult>): Promise<TResult> {
    let isSettled = false;
    let isKeptPastHandling = false;
    const checkIsLost = (): boolean => isClosed && !isSettled;
    const settle = (): void => {
      if (isClosed) return;
      isSettled = true;
      arriving.delete(input);
    };
    const progress: { sinceMs: number; requestId: string | null } = { sinceMs: getNowMs(), requestId: null };
    if (!isClosed) arriving.set(input, progress);
    try {
      return await handle({
        isForShell: input.isForShell === undefined ? false : input.isForShell,
        messageId: input.messageId,
        checkIsLost,
        claimHandOver: () => {
          settle();
          return !checkIsLost();
        },
        noteRequest: (requestId) => { progress.requestId = requestId; },
        keepPastHandling: () => { isKeptPastHandling = true; },
        settle,
      });
    } finally {
      if (!isKeptPastHandling) settle();
    }
  }

  return {
    track,
    close: () => {
      isClosed = true;
      const lost = [...arriving].map(([input, { requestId }]) => ({ ...input, requestId }));
      arriving.clear();
      return lost;
    },
    checkIsAnyExpected: () => {
      const nowMs = getNowMs();
      return [...arriving.values()].some(({ sinceMs }) => nowMs - sinceMs < waitLimitMs);
    },
  };
}
