/**
 * @description The OpenCode login moves that wait for the end of the agent's turn (D18 of the accounts redo): an operator picked
 * another login while the agent worked, and the move is made once the turn is over. Per topic at most one waits — a newer pick
 * replaces it, `/esc`, `/quit`, a release and a usage-limit move drop it; memory only, so a bot restart forgets it and the topic
 * stays where it ran. The turn's end is read by polling the adapter's busy flags (OpenCode emits no turn-end event); what the move
 * does once the turn is over — a plain move, or the limit move when the turn ended in a usage limit — is the `apply` port's, decided
 * at that moment, never at the tap. A move that breaks off with an internal error is told in the topic: the person was promised it.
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

/** Where the topic's turn stands: still `working`, `over` (the move can be made), or the topic `left` OpenCode (the move is moot). */
export type OpenCodeTurnState = 'working' | 'over' | 'left';

export interface PendingOpenCodeMovesPorts {
  readTurnState: (key: SessionKey) => OpenCodeTurnState;
  /** Make the move now; `busy` when a turn started meanwhile (the move waits for that one too). */
  apply: (key: SessionKey, to: OpenCodeAccountTarget) => Promise<'done' | 'busy'>;
  /** Tell the operator a move they were promised will not happen. */
  announceCancelled: (key: SessionKey, to: OpenCodeAccountTarget) => Promise<void>;
  /** Tell the operator, and the log, that a move they were promised broke off with `error`. */
  announceFailed: (key: SessionKey, to: OpenCodeAccountTarget, error: unknown) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  pollMs: number;
  log: (line: string) => void;
}

export interface PendingOpenCodeMoves {
  /** Wait for the turn's end, then move to `to`; replaces a move already waiting for the topic. */
  defer: (key: SessionKey, to: OpenCodeAccountTarget) => void;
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

export function createPendingOpenCodeMoves(ports: PendingOpenCodeMovesPorts): PendingOpenCodeMoves {
  const moves = new Map<string, { to: OpenCodeAccountTarget; token: number }>();
  let lastToken = 0;

  async function waitAndMove(key: SessionKey, token: number): Promise<void> {
    const k = keyToString(key);
    const checkIsWaiting = (): boolean => moves.get(k)?.token === token;
    while (checkIsWaiting()) {
      await ports.sleep(ports.pollMs);
      const move = moves.get(k);
      if (move?.token !== token) return;
      const turn = ports.readTurnState(key);
      if (turn === 'working') continue;
      moves.delete(k);
      if (turn === 'left') {
        ports.log(`[accounts] ${k}: the topic left OpenCode; the waiting move is cancelled`);
        await ports.announceCancelled(key, move.to);
        return;
      }
      const outcome = await ports.apply(key, move.to);
      // A prompt started a turn between the look and the move: wait for that one too, unless a newer pick came meanwhile.
      if (outcome === 'busy' && !moves.has(k)) defer(key, move.to);
      return;
    }
  }

  function defer(key: SessionKey, to: OpenCodeAccountTarget): void {
    const k = keyToString(key);
    lastToken += 1;
    const token = lastToken;
    moves.set(k, { to, token });
    waitAndMove(key, token)
      .catch((e) => {
        // Nobody waits for it any more; a newer pick made meanwhile stays.
        if (moves.get(k)?.token === token) moves.delete(k);
        return ports.announceFailed(key, to, e);
      })
      .catch((e) => ports.log(`[accounts] ${k}: telling that the waiting OpenCode move failed did not work: ${e instanceof Error ? e.message : String(e)}`));
  }

  return {
    defer,
    peek: (key) => moves.get(keyToString(key))?.to,
    take: (key) => {
      const k = keyToString(key);
      const move = moves.get(k);
      moves.delete(k);
      return move?.to;
    },
    forget: (key) => moves.delete(keyToString(key)),
    drop: async (key, options = {}) => {
      const k = keyToString(key);
      const move = moves.get(k);
      if (!move) return false;
      moves.delete(k);
      if (options.isAnnounced === true) await ports.announceCancelled(key, move.to);
      return true;
    },
  };
}
