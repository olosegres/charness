/**
 * @description The OpenCode login moves that wait for the end of the agent's turn (D18 of the accounts redo): an operator picked
 * another login while the agent worked, and the move is made once the turn is over. Per topic at most one waits — a newer pick
 * replaces it, `/esc`, `/quit`, a release and a usage-limit move drop it. It is saved while it waits, so a restarted bot goes on
 * waiting; only a tap on «Switch now» during a turn is forgotten then, and the topic is offered it again. The turn's end is read by
 * polling the adapter's busy flags (OpenCode emits no turn-end event); what the move does once the turn is over — a plain move, or
 * the limit move when the turn ended in a usage limit — is the `apply` port's, decided at that moment, never at the tap. A move that
 * breaks off with an internal error is told in the topic: the person was promised it.
 *
 * With no turn under way the move may still wait for work the agent left running (a command, a sub-agent), and that may be hours. The
 * topic is then offered to switch now (`offerNow`), once per waiting move; the tap makes the move without waiting for that work.
 */

import { keyToString, type SessionKey } from '../sessionKey';
import type { FallbackChainEntry } from './fallbackChain';

/** The rung a waiting move goes to: an OpenCode login (`account` absent = the store login) and the model it will run. */
export type OpenCodeMoveTarget = Extract<FallbackChainEntry, { backend: 'opencode' }>;

/** Where an account move goes: a rung, or a named account nobody is signed in to, whose model is chosen after its sign-in. */
export type OpenCodeAccountTarget = OpenCodeMoveTarget | { backend: 'opencode'; providerId: string; account: string; modelId: null };

/** The rung a move goes to; `undefined` with no move, and for an account whose model is still to be chosen. */
export function getRungOfAccountTarget(to: OpenCodeAccountTarget | null | undefined): OpenCodeMoveTarget | undefined {
  return to === undefined || to === null || to.modelId === null ? undefined : to;
}

/**
 * Where the topic's turn stands: still `working`, ended with work of the agent left running (`workLeft`), `over` (the move can be made),
 * or the topic `left` OpenCode (the move is moot).
 */
export type OpenCodeTurnState = 'working' | 'workLeft' | 'over' | 'left';

/** What a tap on «Switch now» did: the button is of no waiting move, the move waits only for the turn that runs, or it is being made. */
export type OpenCodeSwitchNowResult = 'stale' | 'waitsForTurn' | 'made';

export interface PendingOpenCodeMovesPorts {
  readTurnState: (key: SessionKey) => OpenCodeTurnState;
  /** Make the move now; `busy` when a turn started meanwhile (the move waits for that one too). `isWorkIgnored`: only a turn holds it up. */
  apply: (key: SessionKey, to: OpenCodeAccountTarget, options: { isWorkIgnored: boolean }) => Promise<'done' | 'busy'>;
  /** Tell the topic what the move waits for, with the button of `token` that makes it now. The message's id, `null` when it was not sent. */
  offerNow: (key: SessionKey, to: OpenCodeAccountTarget, token: number) => Promise<number | null>;
  /** Take the button off an offer whose move waits no more. */
  withdrawOffer: (key: SessionKey, messageId: number) => Promise<void>;
  /** Tell the operator a move they were promised will not happen. */
  announceCancelled: (key: SessionKey, to: OpenCodeAccountTarget) => Promise<void>;
  /** Tell the operator, and the log, that a move they were promised broke off with `error`. */
  announceFailed: (key: SessionKey, to: OpenCodeAccountTarget, error: unknown) => Promise<void>;
  /** Keep the topic's waiting move for a restart of the bot; `null`: it waits no more. */
  save: (key: SessionKey, to: OpenCodeAccountTarget | null) => void;
  sleep: (ms: number) => Promise<void>;
  pollMs: number;
  log: (line: string) => void;
}

export interface PendingOpenCodeMoves {
  /**
   * Wait for the turn's end, then move to `to`; replaces a move already waiting for the topic. Resolves whether the topic was already
   * told, by the offer to switch now.
   */
  defer: (key: SessionKey, to: OpenCodeAccountTarget) => Promise<boolean>;
  /** At a start of the bot, once the sessions are back: go on waiting with a saved move, unless a newer one waits already. */
  restore: (key: SessionKey, to: OpenCodeAccountTarget) => void;
  /** The person tapped the button of `token`: the move waits no longer for the work left running, only for a turn. */
  switchNow: (key: SessionKey, token: number) => OpenCodeSwitchNowResult;
  /** The move waiting for the topic, if any. */
  peek: (key: SessionKey) => OpenCodeAccountTarget | undefined;
  /**
   * Claim the waiting move: it is forgotten and returned in one step, unannounced — the caller (the usage-limit planner) decides
   * the move itself, and the poll can never make it a second time.
   */
  take: (key: SessionKey) => OpenCodeAccountTarget | undefined;
  /**
   * Forget the waiting move without a word, synchronously — so a command that must mark its conversation before its first `await`
   * (`/quit`) can drop it there. Whether one was waiting.
   */
  forget: (key: SessionKey) => boolean;
  /** Forget the waiting move; `isAnnounced` tells the operator it is cancelled. Resolves whether one was waiting. */
  drop: (key: SessionKey, options?: { isAnnounced?: boolean }) => Promise<boolean>;
}

/** A move that waits. */
interface WaitingMove {
  to: OpenCodeAccountTarget;
  token: number;
  /** The person asked to switch now: only a turn is waited for. */
  isWorkIgnored: boolean;
  /** The offer to switch now, once made; resolves its message's id, `null` when it was not sent. */
  offer: Promise<number | null> | null;
}

export function createPendingOpenCodeMoves(ports: PendingOpenCodeMovesPorts): PendingOpenCodeMoves {
  const moves = new Map<string, WaitingMove>();
  // From the clock: a button from before a restart of the bot is of no move of after it.
  let lastToken = Date.now();

  function logFailure(k: string, what: string, e: unknown): void {
    ports.log(`[accounts] ${k}: ${what} did not work: ${e instanceof Error ? e.message : String(e)}`);
  }

  /** The topic's waiting move waits no more; its offer loses the button. */
  function removeMove(key: SessionKey): WaitingMove | undefined {
    const k = keyToString(key);
    // Also with nothing in memory: right after a start the saved move is not taken up yet, and must not come back.
    ports.save(key, null);
    const move = moves.get(k);
    if (!move) return undefined;
    moves.delete(k);
    move.offer
      ?.then((messageId) => (messageId === null ? undefined : ports.withdrawOffer(key, messageId)))
      .catch((e) => logFailure(k, 'taking the button off a waiting OpenCode move', e));
    return move;
  }

  function offerOnce(key: SessionKey, move: WaitingMove): Promise<number | null> {
    move.offer ??= ports.offerNow(key, move.to, move.token).catch((e) => {
      logFailure(keyToString(key), 'offering to make the waiting OpenCode move now', e);
      return null;
    });
    return move.offer;
  }

  /** The turn is over, or the topic left OpenCode: the move, which waits no more, is made or cancelled. */
  async function finish(key: SessionKey, move: WaitingMove, turn: OpenCodeTurnState): Promise<void> {
    const k = keyToString(key);
    if (turn === 'left') {
      ports.log(`[accounts] ${k}: the topic left OpenCode; the waiting move is cancelled`);
      await ports.announceCancelled(key, move.to);
      return;
    }
    const { isWorkIgnored } = move;
    const outcome = await ports.apply(key, move.to, { isWorkIgnored });
    // A prompt started a turn between the look and the move: wait for that one too, unless a newer pick came meanwhile.
    if (outcome === 'busy' && !moves.has(k)) startWaiting(key, move.to, isWorkIgnored);
  }

  async function waitAndMove(key: SessionKey, token: number): Promise<void> {
    const k = keyToString(key);
    const checkIsWaiting = (): boolean => moves.get(k)?.token === token;
    while (checkIsWaiting()) {
      await ports.sleep(ports.pollMs);
      const move = moves.get(k);
      if (move?.token !== token) return;
      const turn = ports.readTurnState(key);
      if (turn === 'working') continue;
      if (turn === 'workLeft' && !move.isWorkIgnored) {
        void offerOnce(key, move);
        continue;
      }
      removeMove(key);
      await finish(key, move, turn);
      return;
    }
  }

  /** `work` of `move` is nobody's to wait for: an error in it is told in the topic. */
  function runUnattended(key: SessionKey, move: WaitingMove, work: Promise<void>): void {
    const k = keyToString(key);
    work
      .catch((e) => {
        // Nobody waits for it any more; a newer pick made meanwhile stays.
        if (moves.get(k)?.token === move.token) removeMove(key);
        return ports.announceFailed(key, move.to, e);
      })
      .catch((e) => logFailure(k, 'telling that the waiting OpenCode move failed', e));
  }

  function startWaiting(key: SessionKey, to: OpenCodeAccountTarget, isWorkIgnored: boolean): WaitingMove {
    removeMove(key);
    lastToken += 1;
    const move: WaitingMove = { to, token: lastToken, isWorkIgnored, offer: null };
    moves.set(keyToString(key), move);
    ports.save(key, to);
    runUnattended(key, move, waitAndMove(key, move.token));
    return move;
  }

  return {
    defer: async (key, to) => {
      const move = startWaiting(key, to, false);
      try {
        if (ports.readTurnState(key) !== 'workLeft') return false;
      } catch (e) {
        // The poll reads it again, and tells when it cannot.
        logFailure(keyToString(key), 'reading what a waiting OpenCode move waits for', e);
        return false;
      }
      const messageId = await offerOnce(key, move);
      return messageId !== null;
    },
    restore: (key, to) => {
      if (!moves.has(keyToString(key))) startWaiting(key, to, false);
    },
    switchNow: (key, token) => {
      const move = moves.get(keyToString(key));
      if (move?.token !== token) return 'stale';
      const turn = ports.readTurnState(key);
      move.isWorkIgnored = true;
      // The tapped message is the button's to change.
      move.offer = null;
      if (turn === 'working') return 'waitsForTurn';
      removeMove(key);
      runUnattended(key, move, finish(key, move, turn));
      return 'made';
    },
    peek: (key) => moves.get(keyToString(key))?.to,
    take: (key) => removeMove(key)?.to,
    forget: (key) => removeMove(key) !== undefined,
    drop: async (key, options = {}) => {
      const move = removeMove(key);
      if (!move) return false;
      if (options.isAnnounced === true) await ports.announceCancelled(key, move.to);
      return true;
    },
  };
}
