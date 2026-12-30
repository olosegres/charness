/**
 * @description Where work goes on that a usage limit, a used-up credit or a refused sign-in stopped, when the account a person picked
 * while the bot was still deciding cannot take it (TGC-149): the pick came ahead of the bot's own choice, so with the pick failed the
 * bot makes that choice after all — once, and says so. Never onto an account paid per request: the person named another one, and nobody
 * asked for a move that costs money. With nothing else to go to the work waits, and the topic hears why.
 *
 * Pure: the moves and the messages are the caller's (`bot.ts`).
 */

import { checkIsSameFallbackAccount, type FallbackChainEntry } from './fallbackChain';

/** Where a person's pick was to take the work, and why it did not get there. */
export interface FailedPick {
  /** `null`: the program alone was picked, on a model nobody named; `name` says which. */
  to: FallbackChainEntry | null;
  /** The place as the topic is told it, when it is not to be read from `to`. */
  name?: string;
  /** In the words the topic is told. */
  error: string;
  /** The topic heard of the failure already: the answer to the pick itself, or the agent's own start error. */
  isTold: boolean;
}

/** A place the bot would go to by itself, best first in its list (`LimitSwitchDecision.ownChoices`). */
export interface OwnChoice {
  to: FallbackChainEntry;
  /** Every request there costs money: a Claude account billed to API credits, an OpenCode sign-in with an API key. */
  isPaidPerRequest: boolean;
}

export type ChoiceAfterFailedPick =
  | { kind: 'own'; to: FallbackChainEntry }
  /** Something could take the work over, but only for money: `paid` is the best of them. */
  | { kind: 'onlyPaid'; paid: FallbackChainEntry }
  | { kind: 'nothingFree' }
  /** The operator turned the automatic switch off: the bot chooses nothing by itself. */
  | { kind: 'switchOff' };

/** @description What the bot does after `failed`; `ownChoices` is `null` while the automatic switch is off. */
export function chooseAfterFailedPick(ownChoices: readonly OwnChoice[] | null, failed: FailedPick): ChoiceAfterFailedPick {
  if (ownChoices === null) return { kind: 'switchOff' };
  const failedPlace = failed.to;
  const others = failedPlace === null ? ownChoices : ownChoices.filter(({ to }) => !checkIsSameFallbackAccount(to, failedPlace));
  const free = others.find(({ isPaidPerRequest }) => !isPaidPerRequest);
  if (free !== undefined) return { kind: 'own', to: free.to };
  return others.length === 0 ? { kind: 'nothingFree' } : { kind: 'onlyPaid', paid: others[0].to };
}

/**
 * Whether a pick failed since `before` was read. None now is no failure: a move that sent the prompt which carries the work on clears
 * what was known of the picks.
 */
export function checkIsNewFailedPick(before: FailedPick | undefined, now: FailedPick | undefined): boolean {
  return now !== undefined && now !== before;
}

export interface StoppedWorkMoveDeps<TTarget> {
  /**
   * Where the work goes on now: the place picked last, else the bot's own; after a failed pick what {@link chooseAfterFailedPick} says.
   * `null`: it stays. `overtaken`: a pick carries it on itself.
   */
  findTarget: () => Promise<TTarget | 'overtaken' | null>;
  /** Take the work to `target`; `deferred`: it goes there once the current answer ends. Never throws. */
  moveTo: (target: TTarget) => Promise<'moved' | 'deferred' | 'failed'>;
  /** The pick that failed last: another one after a move means that the move was a pick's ({@link checkIsNewFailedPick}). */
  getFailedPick: () => FailedPick | undefined;
}

/** `noTarget`: nowhere to go; `failed`: the place the bot chose itself did not take the work. */
export type StoppedWorkMoveOutcome = 'moved' | 'deferred' | 'overtaken' | 'noTarget' | 'failed';

/** @description Take the stopped work on: to the person's pick, and after a pick that failed to the bot's own choice, once. */
export async function moveStoppedWork<TTarget extends object>(deps: StoppedWorkMoveDeps<TTarget>): Promise<StoppedWorkMoveOutcome> {
  let knownFailure: FailedPick | undefined;
  do {
    const target = await deps.findTarget();
    if (target === 'overtaken') return 'overtaken';
    if (target === null) return 'noTarget';
    knownFailure = deps.getFailedPick();
    const outcome = await deps.moveTo(target);
    if (outcome !== 'failed') return outcome;
  } while (checkIsNewFailedPick(knownFailure, deps.getFailedPick()));
  return 'failed';
}
