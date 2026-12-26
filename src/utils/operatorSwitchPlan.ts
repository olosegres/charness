/**
 * @description The pure decision behind the ONE switch path the operator's own picks share — a row of `/limits` or
 * `/accounts`, a model page, `/accounts use`: given where the topic runs and where it was told to go, WHICH kind of
 * move it is. `bot.ts` (`switchTopicByOperator`) makes the move; the screens only ask for it and word their toast
 * from the outcome.
 */

import type { FallbackChainEntry } from './fallbackChain';
import { checkIsSameFallbackAccount } from './fallbackChain';
import type { BackendFamily } from './backendSwitchPlan';

/**
 * How the topic gets to the picked rung:
 *   - `limitMove`  — a usage-limit wait is armed: the pick is the limit move (the wait is dropped, the work continues,
 *                    a conversation is handed over without the question);
 *   - `sameFamily` — the topic stays on the backend it runs (or has none, and a Claude account is only recorded for
 *                    its next start): a Claude pick changes the account, an OpenCode pick the model — the conversation is kept;
 *   - `askFirst`   — the other backend, with a conversation to hand over: the operator is asked first;
 *   - `switchNow`  — the other backend with nothing to carry (or no agent yet): the target is started at once.
 */
export type OperatorSwitchRoute = 'limitMove' | 'sameFamily' | 'askFirst' | 'switchNow';

/**
 * What a screen is told about a pick. `switched` carries the bot's own confirmation line (`text`) and where the topic runs now
 * in words (`label`: `Claude «work» (sonnet)`, `OpenCode openai/gpt-5`), from which a screen words its short toast; `deferred` the same
 * for a move that waits for the agent's turn to end (its `text` is the toast); `asked` means
 * the topic already has the hand-over question, or the offer to switch now of a move that waits for a running command, and nothing more
 * is to be said; `refused` carries why nothing moved, or that
 * the agent the topic moved to did not start.
 */
export type OperatorSwitchOutcome =
  | { kind: 'switched'; text: string; label: string }
  /** The move waits for the agent's turn to end (another OpenCode login, D18); `text` says so. */
  | { kind: 'deferred'; text: string; label: string }
  | { kind: 'asked' }
  | { kind: 'refused'; text: string };

export interface OperatorSwitchInput {
  /** A usage-limit wait is armed for the topic. */
  isUsageLimitWaitArmed: boolean;
  /** The rung the topic runs on now; `null` for no agent, a shell, or an OpenCode on the server's default model. */
  from: FallbackChainEntry | null;
  to: FallbackChainEntry;
  /** The backend family the topic's agent runs on; `null` for no agent or a shell. */
  currentFamily: BackendFamily | null;
  /** Whether the agent being left holds a conversation to hand over (only read when the families differ). */
  hasConversation: boolean;
  /**
   * The pick names another model of the SAME Claude account and that model is clear of the exhausted window (a Fable-only
   * weekly limit does not stop `sonnet`): the work can continue on it, so with a wait armed the pick is the limit move.
   */
  isPickBeyondLimit?: boolean;
}

/**
 * @description The route of a pick, in this order:
 *   1. a wait is armed and the pick leaves the account (Claude) / model (OpenCode) that hit the limit, or names a model of the
 *      same Claude account that the limit does not cover → `limitMove`; a pick still inside the limit's scope (another model
 *      under the same exhausted window) only changes the model and the wait stays;
 *   2. the topic runs no agent of a family (nothing, a shell): a Claude pick is recorded for the next start
 *      (`sameFamily`), an OpenCode pick starts OpenCode on it (`switchNow`);
 *   3. the topic runs the picked family → `sameFamily`;
 *   4. otherwise the other backend: `askFirst` with a conversation, `switchNow` without.
 */
export function decideOperatorSwitch(input: OperatorSwitchInput): OperatorSwitchRoute {
  const { from, to, currentFamily } = input;
  const isLeavingLimitedRung = from === null || !checkIsSameFallbackAccount(from, to);
  if (input.isUsageLimitWaitArmed && currentFamily !== null && (isLeavingLimitedRung || input.isPickBeyondLimit === true)) return 'limitMove';
  if (currentFamily === null) return to.backend === 'claude' ? 'sameFamily' : 'switchNow';
  if (currentFamily === to.backend) return 'sameFamily';
  return input.hasConversation ? 'askFirst' : 'switchNow';
}
