/**
 * @description The two notices the bot posts when a usage limit — or the CLI's refusal of a Claude account — moves a topic onto
 * another rung of the fallback chain (`utils/fallbackChain.ts`): «switched» (the topic already runs on the new rung) and «deferred» (the agent is
 * still answering, so the move waits for the end of the answer). Both read as one short sentence: WHAT hit its
 * limit, WHERE the topic continues, and — in «switched» — when the limit resets and the ONE command that moves
 * the topic again (`/limits`, the board of every account and provider, whatever the backend: the owner's decision,
 * spelled in the `fallback.switchedReset` / `fallback.switchedBack` texts).
 *
 * A Claude rung is named by its account alone — its display name (`«work»`) —, with the model added only when the switch changes it
 * (`«work» (Sonnet)`); a switch that stays on the SAME account (the limit covered the model it ran, not the one picked)
 * says the model hit the limit: `Model Fable 5.1 hit its usage limit — this topic continues on «work» (Sonnet)`;
 * an OpenCode rung by its backend and model (`OpenCode openai/gpt-5`) and, as the side that hit the limit, by its model
 * (`Model openai/gpt-5`) — a model name is never quoted. A Claude rung reached from
 * another backend says `Claude «work»`, since there is no account on the left to compare against.
 *
 * Pure: the clock, the running model and the topic's state are decided by the caller, so every wording rule is
 * unit-tested; the texts come from the active locale (`fallback.*`).
 */

import { t } from '../i18n';
import { formatClaudeModelName } from './claudeModelPlan';
import { getClaudeProfileLabel } from './claudeProfileLabels';
import { getOpenCodeAccountLabel, getOpenCodeStoreAccountName } from './openCodeProfiles';
import { buildOpenCodeModelLabel, checkIsSameFallbackEntry, getFallbackModelToPin, type FallbackChainEntry } from './fallbackChain';

/** An account as the notices show it: its display name (`utils/claudeProfileLabels.ts`) between guillemets, so `Main` or `work` reads as a name. */
function quoteName(name: string): string {
  return `«${getClaudeProfileLabel(name)}»`;
}

/** The account of a rung, by its name: the side of a notice whose sign-in was lost. */
function quoteAccount(entry: FallbackChainEntry): string {
  if (entry.backend === 'claude') return quoteName(entry.profile);
  return `«${entry.account === undefined ? getOpenCodeStoreAccountName(entry.providerId) : getOpenCodeAccountLabel(entry.account)}»`;
}

/**
 * @description The rung the topic continues on, for the sentence. A Claude account is «name» (`Claude «name»` when the
 * rung the topic left is not a Claude account, so there is no account to compare against) and names its model only
 * when the switch pins one the session is not already running (`getFallbackModelToPin`); an OpenCode rung says its
 * backend, its named login's «name» when it has one, and `provider/model` — the model is part of the rung.
 */
function formatSwitchTarget(from: FallbackChainEntry | null, to: FallbackChainEntry, runningModel: string | null): string {
  if (to.backend === 'opencode') {
    const account = to.account === undefined ? '' : ` «${getOpenCodeAccountLabel(to.account)}»`;
    return `${t('fallback.backendOpenCode')}${account} ${buildOpenCodeModelLabel(to)}`;
  }
  const account = from?.backend === 'claude' ? quoteName(to.profile) : `${t('fallback.backendClaude')} ${quoteName(to.profile)}`;
  const pinnedModel = getFallbackModelToPin(to, runningModel);
  return pinnedModel === null ? account : `${account} (${formatClaudeModelName(pinnedModel)})`;
}

/** The tail of the «switched» notice: when the exhausted rung resets (when known) and where to switch. */
function buildSwitchTail(resetTime: string | null): string {
  return resetTime === null
    ? t('fallback.switchedBack')
    : t('fallback.switchedReset', { time: resetTime });
}

/**
 * Why a topic moves: `limit` — its rung hit a usage limit; `signIn` — the CLI refused its Claude account (signed out, a login
 * expired or revoked, an organization that turned its use off: `utils/claudeAuthRefusal.ts`), which no wait brings back.
 */
export type FallbackSwitchReason = 'limit' | 'signIn';

/**
 * @description The «switched» notice. `from` is the rung that hit the limit (`null` when the topic's position
 * is unknown); `resetTime` is when it comes back, already as a clock in the topic's zone (`null` when unknown or
 * past — the reset clause is dropped, the switch-back command stays); `runningModel` is what the topic's Claude
 * session runs now (`null` when unknown), the reference for whether the switch changes the model. A move off a refused
 * Claude account (`reason: 'signIn'`) says so and names no reset: nothing resets a sign-in.
 */
export function buildFallbackSwitchedNotice(input: {
  from: FallbackChainEntry | null;
  to: FallbackChainEntry;
  resetTime: string | null;
  runningModel: string | null;
  reason?: FallbackSwitchReason;
}): string {
  const { from, to, resetTime, runningModel } = input;
  const target = formatSwitchTarget(from, to, runningModel);
  if (input.reason === 'signIn' && from !== null) {
    return t('fallback.switchedSignedOut', { from: quoteAccount(from), to: target, tail: buildSwitchTail(null) });
  }
  const tail = buildSwitchTail(resetTime);
  if (from === null) return t('fallback.switchedUnknownSource', { to: target, tail });
  // Another model of the SAME account (the limit covered the model it ran, not the one picked): the model hit it, not the account.
  if (from.backend === 'claude' && to.backend === 'claude' && from.profile === to.profile && from.model !== null) {
    return t('fallback.switchedModel', { from: formatClaudeModelName(from.model), to: target, tail });
  }
  if (from.backend === 'claude') return t('fallback.switched', { from: quoteName(from.profile), to: target, tail });
  // A named OpenCode login's limit is that login's: the account hit it (another login may run the same model on).
  if (from.account !== undefined) return t('fallback.switched', { from: `«${getOpenCodeAccountLabel(from.account)}»`, to: target, tail });
  return t('fallback.switchedModel', { from: buildOpenCodeModelLabel(from), to: target, tail });
}

/**
 * @description What a move between two Claude accounts ended on, for its notice: the rung it was made to, or — when another account was
 * picked while the move was under way (`isOvertaken`) — the account the conversation runs on now (`running`), without the rung's model.
 * `movedTo`: the account the move itself was bringing the conversation to.
 */
export function getFallbackEntryRunning(input: { to: FallbackChainEntry; movedTo: string; running: string }): { to: FallbackChainEntry; isOvertaken: boolean } {
  const { to, movedTo, running } = input;
  if (running === movedTo) return { to, isOvertaken: false };
  return { to: { backend: 'claude', profile: running, model: null }, isOvertaken: true };
}

/**
 * @description The rung the notice names as the one that hit the limit (`limited`): `null` when the topic continues on that very rung — a
 * pick took it back there —, so it is named once, as the one the topic continues on. Another model of the same account is another rung.
 */
export function getFallbackNoticeSource(limited: FallbackChainEntry | null, to: FallbackChainEntry): FallbackChainEntry | null {
  if (limited?.backend === 'claude' && to.backend === 'claude') {
    return limited.profile === to.profile && getFallbackModelToPin(to, limited.model) === null ? null : limited;
  }
  return limited !== null && checkIsSameFallbackEntry(limited, to) ? null : limited;
}

/**
 * @description The «deferred» notice: a Claude session that cannot be moved yet is moved to another account when
 * its answer ends, so both sides are Claude accounts. The rung's model is not named — a deferred move does not pin it.
 */
export function buildFallbackDeferredNotice(
  from: Extract<FallbackChainEntry, { backend: 'claude' }>,
  to: Extract<FallbackChainEntry, { backend: 'claude' }>,
  reason: FallbackSwitchReason = 'limit',
): string {
  return t(reason === 'signIn' ? 'fallback.switchedSignedOutDeferred' : 'fallback.switchedDeferred', { from: quoteName(from.profile), to: quoteName(to.profile) });
}
