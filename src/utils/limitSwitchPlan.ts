/**
 * @description The pure decision behind «a conversation hit its usage limit — may it move on, and where to»
 * (`bot.ts` `planFallbackSwitch` wires it): the candidates (the operator's fallback chain, or, with none, the ranking of the
 * signed-in Claude accounts — `utils/claudeLimitSwitch.ts`), then auto / offer / none (`decideFallbackSwitch`), and the rung a
 * wait with nothing to switch to is aimed at.
 *
 * WHO it applies to. A Telegram topic takes all of it. A conversation of another platform (a Jira issue; no `checkIsTelegramKey`)
 * takes the AUTOMATIC moves between Claude accounts only: the chain's Claude rungs (an OpenCode rung is a cross-backend hand-over
 * that has no surface outside Telegram; a list with no Claude rung restricts no account, as for agents —
 * `getClaudeLaunchChainScope`), never the offer (its «🔁 Switch to …» buttons are a topic's). With no account free it waits for
 * the Claude account whose limit resets EARLIEST and the retry kick moves it there — the same automatic move, made later. With
 * auto-switch OFF it waits for its own account's reset — also when the switch is turned OFF during such a wait
 * (`decideAimedWaitEnd`) — and on OpenCode it has nothing to decide.
 *
 * No I/O, no `Date.now()`: the caller passes the clock and the detection, so every rule is unit-tested.
 */

import { pickClaudeLimitSwitchCandidates } from './claudeLimitSwitch';
import {
  checkIsMeteredRung,
  checkIsSameFallbackAccount,
  decideFallbackSwitch,
  getFallbackEntryAvailability,
  pickEarliestResetRung,
  pickFallbackCandidates,
  type FallbackChainEntry,
  type FallbackDetection,
  type FallbackSwitchPlan,
} from './fallbackChain';
import type { OwnChoice } from './stoppedWorkMove';

/**
 * @description Whether the rung `rung` can take part in a usage-limit move at all — as the one a conversation runs on when the limit
 * hits (does it lead to a switch decision), or as the one it moves onto, now or when a wait aimed at it ends: in a Telegram topic any
 * rung, elsewhere only a Claude account — a hand-over to OpenCode has no surface outside Telegram. (The caller has already dropped a
 * conversation with no rung to leave — a terminal, no agent, an OpenCode server on its default model.)
 */
export function checkIsLimitSwitchPossible(isTelegram: boolean, rung: FallbackChainEntry): boolean {
  return isTelegram || rung.backend === 'claude';
}

/**
 * @description The OpenCode logins whose models {@link decideLimitSwitch} reads (`undefined`: OpenCode's own store login): the ones the
 * list's switched-on rungs name, and the login of the pick that waits. No other login is asked at a limit: one that answers slowly or
 * not at all would hold the move for nothing.
 */
export function listOpenCodeLoginsOfLimitSwitch(input: { isTelegram: boolean; chain: readonly FallbackChainEntry[]; waitingPick?: FallbackChainEntry }): Set<string | undefined> {
  const rungs = input.chain.filter((entry) => entry.disabled !== true && checkIsLimitSwitchPossible(input.isTelegram, entry));
  if (input.waitingPick) rungs.push(input.waitingPick);
  return new Set(rungs.flatMap((entry) => (entry.backend === 'opencode' ? [entry.account] : [])));
}

/** The rung a usage-limit wait is re-aimed at — the one whose limit resets first — and when that limit ends. */
export interface LimitWaitTarget {
  entry: FallbackChainEntry;
  untilMs: number;
}

export interface LimitSwitchDecision {
  plan: FallbackSwitchPlan;
  /**
   * When `plan` is `none`: ANOTHER rung whose limit resets EARLIEST (`pickEarliestResetRung`), so the armed wait ends there and the
   * retry kick moves the conversation onto it; `null` when the conversation's own rung resets first (or within a minute of the first)
   * or no other one names a reset. Picked from the operator's chain (outside Telegram its Claude rungs), else the signed-in
   * SUBSCRIPTIONS (an account billed to API credits never ends a wait by itself). Always `null` when the plan is not `none`, and
   * outside Telegram with auto-switch OFF: there the wait's end moves the conversation by itself, which that switch forbids.
   */
  waitTarget: LimitWaitTarget | null;
  /**
   * Where the bot would go by itself, best first, also when `plan` is a person's waiting pick: what is left when a pick fails
   * (`utils/stoppedWorkMove.ts`). `null` with auto-switch OFF.
   */
  ownChoices: OwnChoice[] | null;
}

/**
 * @description What the usage limit of the rung `from` leads to. `chain` is the operator's fallback chain as stored (empty = none);
 * `detection` has the profile views and the catalog, `nowMs` the clock. The limited rung is already marked by the caller. An
 * available `waitingPick` wins over everything else.
 */
export function decideLimitSwitch(input: {
  isTelegram: boolean;
  from: FallbackChainEntry;
  chain: readonly FallbackChainEntry[];
  detection: FallbackDetection;
  isAutoSwitchEnabled: boolean;
  nowMs: number;
  /**
   * The rung the operator picked while the turn ran and that waits for its end (another OpenCode login): the operator's newest
   * word, so when it can take the work over now the limit moves the topic there, whatever the chain and the switch say.
   */
  waitingPick?: FallbackChainEntry;
}): LimitSwitchDecision {
  const { isTelegram, from, detection, nowMs, waitingPick } = input;
  const explicit = input.chain.filter((entry) => checkIsLimitSwitchPossible(isTelegram, entry));
  // Without a configured chain a Claude conversation falls back to the within-Claude ranking (the soonest weekly reset first).
  const ranked = explicit.length === 0 && from.backend === 'claude'
    ? pickClaudeLimitSwitchCandidates({ profiles: detection.claudeProfiles, currentName: from.profile, model: from.model, nowMs })
      .map((profile): FallbackChainEntry => ({ backend: 'claude', profile, model: null }))
    : explicit;
  const candidates = pickFallbackCandidates({ chain: ranked, current: from, detection, nowMs });
  const ownChoices = input.isAutoSwitchEnabled ? candidates.map((to): OwnChoice => ({ to, isPaidPerRequest: checkIsMeteredRung(to, detection) })) : null;
  if (waitingPick && !checkIsSameFallbackAccount(waitingPick, from) && getFallbackEntryAvailability(waitingPick, detection, nowMs).status === 'available') {
    return { plan: { action: 'auto', to: waitingPick }, waitTarget: null, ownChoices };
  }
  const decided = decideFallbackSwitch({ candidates, isAutoSwitchEnabled: input.isAutoSwitchEnabled });
  const plan: FallbackSwitchPlan = !isTelegram && decided.action === 'offer' ? { action: 'none' } : decided;
  if (plan.action !== 'none' || (!isTelegram && !input.isAutoSwitchEnabled)) return { plan, waitTarget: null, ownChoices };
  const implicit = from.backend === 'claude'
    ? detection.claudeProfiles
      .filter((profile) => profile.loggedIn !== false && profile.billing !== 'api')
      .map((profile): FallbackChainEntry => ({ backend: 'claude', profile: profile.name, model: null }))
    : [];
  const waitRungs = explicit.length > 0 ? explicit : implicit;
  const found = waitRungs.length > 0 ? pickEarliestResetRung({ chain: waitRungs, current: from, detection, nowMs }) : null;
  return { plan, waitTarget: found && !found.isCurrent ? { entry: found.entry, untilMs: found.untilMs } : null, ownChoices };
}

/** What the end of a usage-limit wait aimed at another rung does ({@link decideAimedWaitEnd}). */
export type AimedWaitEnd =
  /** Move the conversation onto the rung the wait was aimed at. */
  | { action: 'move' }
  /** Stay, and wait again until the conversation's own account is back (`untilMs`). */
  | { action: 'waitOwnReset'; untilMs: number }
  /** Stay, and resume here now: its own account names no reset still ahead. */
  | { action: 'resumeHere' };

/**
 * @description What the end of a usage-limit wait aimed at another rung (the retry record's `resumeOn`) does. A topic moves there
 * whatever its switch says: its aimed wait is armed with auto-switch OFF too. Outside Telegram only the automatic switch moves a
 * conversation, and the wait was aimed only while it was ON: turned OFF since, the conversation stays on its own account — waiting
 * again until that account is back (`ownLimitedUntilMs`, its limit mark) while that lies ahead, rather than resuming into a limit
 * it is known to hit; resumed now when its account names no reset ahead.
 */
export function decideAimedWaitEnd(input: { isTelegram: boolean; isAutoSwitchEnabled: boolean; ownLimitedUntilMs: number | null; nowMs: number }): AimedWaitEnd {
  if (input.isTelegram || input.isAutoSwitchEnabled) return { action: 'move' };
  const untilMs = input.ownLimitedUntilMs;
  return untilMs !== null && Number.isFinite(untilMs) && untilMs > input.nowMs ? { action: 'waitOwnReset', untilMs } : { action: 'resumeHere' };
}
