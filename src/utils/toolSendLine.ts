import { landStreamedOutputWithinLimit } from './streamedOutputLanding';
import { waitForAbort } from './waitForAbort';

/**
 * @description The longest a tool send keeps its turn while nothing of it gets done (each try to send a message of a batch, once over,
 * renews it: {@link ToolSendTurn.noteProgress}). Then the next one goes ahead: a misplaced message is better than one held back by a
 * stuck call. It is longer than what the slowest step gives itself — one Bot API call 30 s (`rateLimiter.ts`), a stalled upload 60 s
 * (`fileSendGateway.ts`) — so one slow step alone does not cost the order. The time a message waits in the send queue or out a
 * «too many requests» pause of Telegram counts too, and can be longer: then the next call may go ahead. An upload that moves may also
 * take longer, but it holds the topic's send queue, where the next call's messages wait behind it.
 */
export const toolSendTurnLimitMs = 90_000;

/**
 * @description How long a call waits before its post until the bot's log names what it waits for. An ordinary wait is shorter (a text on its
 * way out and a deleted status line take the send queue's two seconds each); behind a long batch it is normal, and one line says so.
 */
export const toolSendLongWaitMs = 5000;

/** The turn of the send that is being posted. */
export interface ToolSendTurn {
  /** Something of the send settled: it is not stuck, and keeps its turn for another {@link toolSendTurnLimitMs}. */
  noteProgress: () => void;
}

/**
 * @description Run `post` in the turn of a tool call that sends to `target`, and give its result back. `signal` ends the call: a wait for
 * the turn is over at once, and `post` runs to refuse the call in its own words.
 */
export type PostInToolSendTurn<TTarget> = <TResult>(
  target: TTarget,
  signal: AbortSignal | undefined,
  post: (turn: ToolSendTurn) => Promise<TResult>,
) => Promise<TResult>;

export interface ToolSendLineDeps<TTarget> {
  /** The conversation a target names: each has a line of its own. */
  getConversation: (target: TTarget) => string;
  /**
   * Land what the agent streamed before this call into the topic — the text its backend still batches and the output the topic
   * still debounces or is sending — so what the call posts stands BELOW it. The agent writes its text, then calls the tool: without
   * this the text, held back for a moment, would appear under the messages it led up to. A landing that fails is logged and never holds
   * the call back, and one that does not end within `streamedOutputLandingLimitMs` is given up on. It may post, but never through this line.
   */
  landStreamedOutput: (target: TTarget) => Promise<void>;
  /**
   * Drop the topic's tool status line before the call posts, as real output does: otherwise it would stay just above what was posted
   * (above a pinned answer) until the agent's next output (TGC-43 #7). On Claude it is the «🔧 <this tool>» line of the call itself;
   * OpenCode shows none for a send tool, so there it is an earlier tool's line or the «❌» of a send that failed. Resolves once no such
   * line can appear above what follows.
   */
  dropToolStatus: (target: TTarget) => Promise<void>;
}

/**
 * @description The line every tool send of a topic stands in — `send_file_to_user`, `send_messages_to_user`, `answer_request` —, so
 * that calls an agent makes together (OpenCode runs them at once) reach the topic in the order of the calls, each one whole before the
 * next: without it only the first has a status line to delete, and the next overtakes it during that round trip.
 *
 * A call takes its place when it is made, in the line of the topic it SENDS TO. It lands the streamed text at once, not after the call
 * before it, so a stuck landing holds them all for one landing limit, not for one each. In its turn the status line goes and the call
 * posts. The turn passes on when the call is over, when its `signal` ends it (what it already handed to the topic's send queue stays
 * ahead there), or when nothing of it got done for {@link toolSendTurnLimitMs}. Topics never wait for each other. What is not a tool
 * send — the agent's text, a status, a question — does not stand in the line.
 *
 * Every call logs that it came, and names each step it waits for over {@link toolSendLongWaitMs}: a send that never reached the topic is
 * otherwise the same silence whether the call never came, was refused, or stands in this line.
 */
export function createToolSendLine<TTarget>(deps: ToolSendLineDeps<TTarget>): PostInToolSendTurn<TTarget> {
  /** Per conversation, when the turn of its latest call is over, and of every call before it; gone once that is so. */
  const lastTurns = new Map<string, Promise<void>>();

  async function dropToolStatusSafely(target: TTarget, conversation: string): Promise<void> {
    try {
      await deps.dropToolStatus(target);
    } catch (error) {
      console.warn(`[send] ${conversation}: the status line above a send stays:`, error instanceof Error ? error.message : error);
    }
  }

  /** Log it when `step`, what a call of `conversation` waits for, is not over in {@link toolSendLongWaitMs}; `callEnd` ends the wait too. */
  function warnOfLongWait(conversation: string, what: string, step: Promise<void>, callEnd: Promise<void>): void {
    const longWaitTimer = setTimeout(() => {
      console.warn(`[send] ${conversation}: a tool send has waited ${toolSendLongWaitMs / 1000} s for ${what}`);
    }, toolSendLongWaitMs);
    void Promise.race([step, callEnd]).then(() => clearTimeout(longWaitTimer));
  }

  return async (target, signal, post) => {
    const conversation = deps.getConversation(target);
    console.log(`[send] ${conversation}: a tool send came`);
    const earlierTurns = lastTurns.get(conversation);
    let stuckTimer: NodeJS.Timeout | undefined;
    let isTurnOver = false;
    let endTurn = (): void => {};
    const ownTurn = new Promise<void>((resolve) => {
      endTurn = () => {
        isTurnOver = true;
        clearTimeout(stuckTimer);
        resolve();
      };
    });
    const turns = Promise.all([earlierTurns, ownTurn]).then(() => {
      if (lastTurns.get(conversation) === turns) lastTurns.delete(conversation);
    });
    lastTurns.set(conversation, turns);

    const noteProgress = (): void => {
      if (isTurnOver) return;
      clearTimeout(stuckTimer);
      stuckTimer = setTimeout(() => {
        console.warn(`[send] ${conversation}: nothing of a send got done for ${toolSendTurnLimitMs / 1000} s — the next one goes ahead of the rest of it`);
        endTurn();
      }, toolSendTurnLimitMs);
    };

    const callEnd = waitForAbort(signal);
    void callEnd.then(endTurn);
    try {
      const landing = landStreamedOutputWithinLimit(() => deps.landStreamedOutput(target), conversation);
      warnOfLongWait(conversation, 'the text before it to land', landing, callEnd);
      if (earlierTurns) warnOfLongWait(conversation, 'an earlier send to end', earlierTurns, callEnd);
      await Promise.race([Promise.all([landing, earlierTurns]), callEnd]);
      noteProgress();
      if (!signal?.aborted) {
        const statusRemoval = dropToolStatusSafely(target, conversation);
        warnOfLongWait(conversation, 'the status line to go', statusRemoval, callEnd);
        await Promise.race([statusRemoval, callEnd]);
      }
      return await post({ noteProgress });
    } finally {
      endTurn();
    }
  };
}
