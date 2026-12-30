/**
 * @description The FALLBACK CHAIN (`/limits`, formerly `/fallback`): one instance-wide, ordered list of «where a topic's main agent
 * continues when its own account / provider hits a usage limit». An entry names a backend and what it runs on —
 * a Claude account profile (`utils/claudeProfiles.ts`) with an optional model, or an OpenCode provider with a
 * model — and the list is the operator's PRIORITY (top = preferred). The bot drafts it from what is actually
 * signed in (`proposeFallbackChain`), the operator reorders / removes / adds with buttons, and a limit on a
 * topic picks the first AVAILABLE entry (`pickFallbackCandidates`): not disabled, signed in, present in the live catalog,
 * not marked limited, and not the account the topic is already on.
 *
 * This module is the pure layer: the chain shape, its edit operations, the draft, the ranking, the
 * auto / offer / none decision and the `callback_data` codecs. The chain lives in `state.json`
 * (`StateStore.getFallbackChain`), the detection and the switch itself in `bot.ts`, the `/limits` screen in
 * `connectors/telegram/commands/fallbackChain.ts`. The within-Claude ranking by the soonest weekly reset
 * (`claudeLimitSwitch.ts`) is what an EMPTY chain falls back to, so a bot without a configured chain still moves a
 * topic to another account on a limit. The same list tells AGENTS which Claude accounts they may be pointed at
 * (`getClaudeLaunchChainScope`).
 *
 * No I/O, no `Date.now()`: the caller passes the clock and the detection views, so every rule is unit-tested.
 */

import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { checkIsRunningClaudeModel, claudeModelAliases, formatClaudeModelName, parseClaudeModelId, type ClaudeModelVersions } from './claudeModelPlan';
import { checkIsValidClaudeProfileName, defaultClaudeProfileName } from './claudeProfiles';
import { buildClaudeProfilesReport, formatClaudeUsageResetAt, getClaudeChainExclusion, getClaudeUsageBucket, getClaudeUsageBucketAsOf, getRelevantClaudeUsageKinds, type ClaudeLaunchChainScope, type ClaudeProfileUsageView } from './claudeUsage';
import { findNamedDefaultOpenCodeModel, listGeneralOpenCodeModels, pickDefaultOpenCodeModel } from './pickDefaultOpenCodeModel';

/**
 * One rung of the chain. A Claude entry with `model: null` keeps the topic's own model. An OpenCode entry's `account` is the id of a
 * named login (`utils/openCodeProfiles.ts`) of its provider; absent means the provider's login in OpenCode's own store, so every
 * list saved before named logins existed reads back unchanged. `disabled: true`
 * EXCLUDES the rung from automatic switching and from the limit notice's switch offers (the account / provider
 * stays usable by hand through `/model` and `/accounts`); absent means enabled, so older `state.json` files
 * read back unchanged.
 */
export type FallbackChainEntry =
  | { backend: 'claude'; profile: string; model: string | null; disabled?: boolean }
  | { backend: 'opencode'; providerId: string; modelId: string; account?: string; disabled?: boolean };

/** The chain is a short priority list; a longer one is never consulted past the first available entry anyway. */
export const fallbackChainMaxLength = 12;

/** The most «switch to …» buttons a limit notice offers (best first); the rest of the chain is in `/fallback`. */
export const fallbackSwitchMaxOffers = 3;

/** Claude's CLI model aliases (`claudeJsonStreamAdapter.getAvailableModels`), the choices a Claude entry offers. */
export const fallbackClaudeModelAliases: readonly string[] = claudeModelAliases;

/** A Claude model alias or id a rung (or a worker role, `utils/workerRoles.ts`) may name. */
export const claudeModelAliasRe = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const openCodeProviderIdRe = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * @description What the bot DETECTED as connected, the input of the draft, the picker rows and the ranking:
 * the Claude profiles with their usage views, the OpenCode models the server is authenticated for
 * (`provider/model` labels, the live catalog), the OpenCode models topics recently picked (a hint for the
 * draft) and the per-model limit marks (`provider/model` → ISO instant).
 */
export interface FallbackDetection {
  claudeProfiles: readonly ClaudeProfileUsageView[];
  openCodeModels: readonly string[];
  recentOpenCodeModels: readonly string[];
  /** The limit marks, keyed by {@link buildOpenCodeLimitKey}, with those of {@link addClaudeAccountLimits}. */
  openCodeLimits: Readonly<Record<string, string>>;
  /** The named OpenCode logins (absent: none known). */
  openCodeAccounts?: readonly FallbackOpenCodeAccount[];
  /** Resolved subscription plans by OpenCode account key; empty if the listing failed. */
  openCodePlans?: ReadonlyMap<string, string | undefined>;
  /** The models topics recently picked on a named login, newest first (absent: none). */
  recentOpenCodeAccountModels?: readonly { account: string; label: string }[];
  /** The providers whose STORE login is billed per use (an API key, or a key from the environment), or may be; absent: none known. */
  meteredOpenCodeProviders?: readonly string[];
}

/** A named OpenCode login as the chain judges it: its provider, whether it is signed in, the `provider/model` labels it offers. */
export interface FallbackOpenCodeAccount {
  id: string;
  provider: string;
  isSignedIn: boolean;
  models: readonly string[];
  /** Signed in with an API key (OpenRouter included): every request costs money. */
  isMetered?: boolean;
}

// ── shape ──

/** `provider/model` → its two halves; `null` for a label without a provider segment. */
export function parseOpenCodeModelLabel(label: string): { providerId: string; modelId: string } | null {
  const index = label.indexOf('/');
  if (index <= 0 || index === label.length - 1) return null;
  const providerId = label.slice(0, index);
  if (!openCodeProviderIdRe.test(providerId)) return null;
  return { providerId, modelId: label.slice(index + 1) };
}

export function buildOpenCodeModelLabel(entry: { providerId: string; modelId: string }): string {
  return `${entry.providerId}/${entry.modelId}`;
}

/**
 * @description The key an OpenCode rung's limit mark is kept under (`state.json` `openCodeModelLimits`): `provider/model` for the
 * store login (the keys written before named logins existed), `<account>:provider/model` for a named login — a limit on one login
 * never marks another login's model.
 */
export function buildOpenCodeLimitKey(entry: { providerId: string; modelId: string; account?: string }): string {
  const label = buildOpenCodeModelLabel(entry);
  return entry.account === undefined ? label : `${entry.account}:${label}`;
}

/** In place of the model in a key of {@link buildOpenCodeLimitKey}: a limit of every model of the login. Never kept in `state.json`: added on reading. */
const anyModelId = '*';

/** An OpenCode login that runs Claude Code, and the Claude account of the bot's behind it. */
export interface OpenCodeAccountOnClaude {
  id: string;
  claudeAccount: ClaudeProfileUsageView;
}

/**
 * @description `limits` with those of the Claude accounts behind `accounts`: the OpenCode account and the Claude account use up the same
 * windows, so a limit met on one of them holds for the other. A used-up credit names no reset: as on every OpenCode account it is tried
 * again `creditRetryMs` after the refusal.
 */
export function addClaudeAccountLimits(limits: Readonly<Record<string, string>>, accounts: readonly OpenCodeAccountOnClaude[], nowMs: number, creditRetryMs: number): Record<string, string> {
  const added = { ...limits };
  for (const { id, claudeAccount } of accounts) {
    const { creditExhaustedAt } = claudeAccount;
    const addLimit = (modelId: string, until: string) => {
      const key = buildOpenCodeLimitKey({ providerId: claudeAgentProviderId, modelId, account: id });
      added[key] = getLaterInstant(added[key], until);
    };
    for (const modelId of [...fallbackClaudeModelAliases, anyModelId]) {
      const availability = getClaudeAccountAvailability({ ...claudeAccount, creditExhaustedAt: null }, modelId === anyModelId ? null : modelId, nowMs);
      if (availability.status === 'limited') addLimit(modelId, availability.until);
    }
    if (creditExhaustedAt !== null) addLimit(anyModelId, new Date(Date.parse(creditExhaustedAt) + creditRetryMs).toISOString());
  }
  return added;
}

/** A login refused for its usage limit, whatever model was asked. `account` absent: the provider's store login. */
export interface OpenCodeLoginLimit {
  provider: string;
  account?: string;
  until: string;
}

/** @description `limits` with those of the refused logins: a ChatGPT subscription is one allowance for all its models. */
export function addOpenCodeLoginRefusals(limits: Readonly<Record<string, string>>, refusals: readonly OpenCodeLoginLimit[]): Record<string, string> {
  const added = { ...limits };
  for (const { provider, account, until } of refusals) {
    const key = buildOpenCodeLimitKey({ providerId: provider, modelId: anyModelId, account });
    added[key] = getLaterInstant(added[key], until);
  }
  return added;
}

function getLaterInstant(first: string | undefined, second: string): string {
  return first !== undefined && Date.parse(first) > Date.parse(second) ? first : second;
}

/** @description Until when the model of an OpenCode rung is limited by `limits`, its own mark or one of the whole login; `undefined`: no mark, a past one is told too. */
export function getOpenCodeLimitedUntil(limits: Readonly<Record<string, string>>, entry: { providerId: string; modelId: string; account?: string }): string | undefined {
  const ofModel = limits[buildOpenCodeLimitKey(entry)];
  const ofLogin = limits[buildOpenCodeLimitKey({ ...entry, modelId: anyModelId })];
  return ofLogin === undefined ? ofModel : getLaterInstant(ofModel, ofLogin);
}

/** @description Until when an OpenCode account is limited as a whole, not for one of its models ({@link addClaudeAccountLimits}, {@link addOpenCodeLoginRefusals}). */
export function getOpenCodeAccountLimitedUntil(limits: Readonly<Record<string, string>>, account: { provider: string; account?: string }): string | undefined {
  return limits[buildOpenCodeLimitKey({ providerId: account.provider, modelId: anyModelId, account: account.account })];
}

/** Whether two OpenCode rungs are on the same login: the same named account, or both on the store. */
function checkIsSameOpenCodeAccount(a: { account?: string }, b: { account?: string }): boolean {
  return (a.account ?? null) === (b.account ?? null);
}

/** Whether two entries name the same rung (backend, account / provider and model alike). */
export function checkIsSameFallbackEntry(a: FallbackChainEntry, b: FallbackChainEntry): boolean {
  if (a.backend === 'claude' && b.backend === 'claude') return a.profile === b.profile && a.model === b.model;
  if (a.backend === 'opencode' && b.backend === 'opencode') return a.providerId === b.providerId && a.modelId === b.modelId && checkIsSameOpenCodeAccount(a, b);
  return false;
}

/**
 * @description Whether two entries share the thing a usage limit exhausts: the Claude ACCOUNT (its windows
 * are per account, whatever the model) or the OpenCode login+provider+model. A limit on `a` makes every entry
 * `checkIsSameFallbackAccount(a, b)` just as limited.
 */
export function checkIsSameFallbackAccount(a: FallbackChainEntry, b: FallbackChainEntry): boolean {
  if (a.backend === 'claude' && b.backend === 'claude') return a.profile === b.profile;
  if (a.backend === 'opencode' && b.backend === 'opencode') return a.providerId === b.providerId && a.modelId === b.modelId && checkIsSameOpenCodeAccount(a, b);
  return false;
}

/**
 * @description The model the topic runs on one OpenCode login of `providerId` — the store login when `account` is absent, else that
 * named login: the rung's model id when the rung is that login of that provider, `null` otherwise. The one rule behind «is this
 * account the active row, and with which model» on every screen that lists OpenCode accounts (the `/limits` board, `/accounts`, a
 * provider's model page).
 */
export function getRunningModelOfAccount(rung: FallbackChainEntry | null, providerId: string, account?: string): string | null {
  return rung?.backend === 'opencode' && rung.providerId === providerId && checkIsSameOpenCodeAccount(rung, { account }) ? rung.modelId : null;
}

/**
 * @description The model a topic runs once it moves onto another OpenCode login of `providerId` (`models`: that login's catalog,
 * `provider/model` labels): the `requested` one when the login offers it (a pick names it), else — with nothing requested — the one
 * the topic runs now when the login offers it, else the provider's default there ({@link pickDefaultOpenCodeModel}). `null` when the login offers no model of the
 * provider, or not the requested one.
 */
export function pickOpenCodeAccountModel(input: { models: readonly string[]; providerId: string; requested: string | null; running: string | null }): string | null {
  const offered = input.models.filter((label) => parseOpenCodeModelLabel(label)?.providerId === input.providerId);
  if (input.requested !== null) return offered.includes(input.requested) ? input.requested : null;
  if (input.running !== null && offered.includes(input.running)) return input.running;
  const modelId = pickDefaultOpenCodeModel(input.providerId, listOpenCodeModelsOfProvider(offered, input.providerId));
  return modelId === null ? null : buildOpenCodeModelLabel({ providerId: input.providerId, modelId });
}

/**
 * @description The model a move onto an account nobody is signed in to names: such an account lists none, so the wanted one — the
 * `requested`, else the `running` — is taken as it is, and looked at once somebody signed in. `null`: it is another provider's, which
 * would send the topic's messages there, so the account chooses a model of its own after the sign-in.
 */
export function pickModelOfSignedOutAccount(input: { providerId: string; requested: string | null; running: string | null }): string | null {
  const wanted = input.requested ?? input.running;
  return wanted !== null && parseOpenCodeModelLabel(wanted)?.providerId === input.providerId ? wanted : null;
}

/** `claude:work:fable` / `opencode:openai/gpt-5` / `opencode:second:openai/gpt-5` — the entry as one token (logs, tests, the revision hash). */
export function formatFallbackEntryKey(entry: FallbackChainEntry): string {
  return entry.backend === 'claude'
    ? `claude:${entry.profile}:${entry.model ?? '-'}`
    : `opencode:${buildOpenCodeLimitKey(entry)}`;
}

/** What an OpenCode account is called: a named login's name, the name the operator gave a provider's store login, else the provider id. */
export type OpenCodeAccountNameReader = (target: { provider: string; account?: string }) => string;

/**
 * @description The account name an OpenCode rung shows before its provider: a named login's name always; the store login's only when the
 * operator gave it one (`Team`), so a store rung of an unnamed login stays `openrouter/…` — `null` then. The id when no reader is given.
 */
export function getOpenCodeRungAccountName(entry: Extract<FallbackChainEntry, { backend: 'opencode' }>, readName?: OpenCodeAccountNameReader): string | null {
  const target = { provider: entry.providerId, ...(entry.account === undefined ? {} : { account: entry.account }) };
  const name = readName?.(target) ?? entry.account ?? entry.providerId;
  return entry.account === undefined && name === entry.providerId ? null : name;
}

/**
 * @description The entry for a human: `Claude · Work · Opus 5.5`, `Claude · Main · <topic's model>`,
 * `OpenCode · openai/gpt-5`, `OpenCode · Second · openai/gpt-5` (a named login, or a store login the operator named). The backend words,
 * the topic-model stand-in and what an account is called (its display name; when absent the entry is told by ids, the model's too, as the
 * log and the agents have it — this module reads no locale) come from the caller.
 */
export function formatFallbackEntryLabel(
  entry: FallbackChainEntry,
  words: { claude: string; openCode: string; topicModel: string; profileLabel?: (name: string) => string; openCodeAccountName?: OpenCodeAccountNameReader },
): string {
  if (entry.backend === 'claude') {
    const { profileLabel } = words;
    const model = entry.model !== null && profileLabel !== undefined ? formatClaudeModelName(entry.model) : entry.model;
    return `${words.claude} · ${profileLabel?.(entry.profile) ?? entry.profile} · ${model ?? words.topicModel}`;
  }
  const name = getOpenCodeRungAccountName(entry, words.openCodeAccountName);
  return `${words.openCode}${name === null ? '' : ` · ${name}`} · ${buildOpenCodeModelLabel(entry)}`;
}

/** What a person's own pick of a model is held against: what the short names stand for now, and the model kept for the topic. */
export interface FallbackModelPickState {
  versions: ClaudeModelVersions;
  keptModel: string | null;
}

/**
 * @description The model a switch onto `to` pins on the topic's Claude session: the rung's, unless the session already runs it. `null`
 * for a rung that names no model (the topic keeps its own) and for an OpenCode rung (its model is part of the rung, not a pin).
 *
 * To the bot's own move any version answers to its family's short name (`fable` against a running `claude-fable-5-1`), so a topic held on
 * an older version stays there. A person who picks the short name (`pick`) wants the version it stands for now.
 */
export function getFallbackModelToPin(to: FallbackChainEntry, runningModel: string | null, pick?: FallbackModelPickState): string | null {
  if (to.backend !== 'claude' || to.model === null) return null;
  if (runningModel === null || !checkIsRunningClaudeModel(runningModel, to.model, pick?.versions)) return to.model;
  if (pick === undefined || pick.keptModel === null) return null;
  const isHeldOnVersion = parseClaudeModelId(pick.keptModel) !== null && parseClaudeModelId(to.model) === null;
  return isHeldOnVersion && pick.versions[to.model] === undefined ? to.model : null;
}

/**
 * @description The chain as `state.json` may hold it, validated entry by entry: a malformed rung (a hand edit,
 * an older shape) is dropped, never thrown on — the chain is advisory and the bot must boot. Duplicates are
 * folded (first wins) and the cap applied.
 */
export function normaliseFallbackChain(raw: unknown): FallbackChainEntry[] {
  if (!Array.isArray(raw)) return [];
  const chain: FallbackChainEntry[] = [];
  for (const item of raw) {
    const entry = readFallbackEntry(item);
    if (entry && !chain.some((known) => checkIsSameFallbackEntry(known, entry))) chain.push(entry);
    if (chain.length >= fallbackChainMaxLength) break;
  }
  return chain;
}

function readFallbackEntry(item: unknown): FallbackChainEntry | null {
  if (!item || typeof item !== 'object') return null;
  const record = item as Record<string, unknown>;
  if (record.backend === 'claude') {
    const profile = record.profile;
    if (typeof profile !== 'string' || (profile !== defaultClaudeProfileName && !checkIsValidClaudeProfileName(profile))) return null;
    const model = record.model;
    if (model !== null && model !== undefined && (typeof model !== 'string' || !claudeModelAliasRe.test(model))) return null;
    return withDisabledFlag({ backend: 'claude', profile, model: typeof model === 'string' ? model : null }, record.disabled);
  }
  if (record.backend === 'opencode') {
    if (typeof record.providerId !== 'string' || typeof record.modelId !== 'string' || record.modelId === '') return null;
    if (!openCodeProviderIdRe.test(record.providerId)) return null;
    const account = record.account;
    if (account !== undefined && (typeof account !== 'string' || !checkIsValidClaudeProfileName(account))) return null;
    const entry: FallbackChainEntry = { backend: 'opencode', providerId: record.providerId, modelId: record.modelId };
    return withDisabledFlag(account === undefined ? entry : { ...entry, account }, record.disabled);
  }
  return null;
}

/** Keep `disabled` only when it is `true`: an enabled rung is persisted without the field. */
function withDisabledFlag(entry: FallbackChainEntry, disabled: unknown): FallbackChainEntry {
  return disabled === true ? { ...entry, disabled: true } : entry;
}

/**
 * @description Whether putting `entry` into automatic switching brings in a backend the list does not use yet: the
 * rungs `chain` already has in automatic switching (the ones not left out) are not empty and none is of `entry`'s
 * backend. A limit that moves a topic onto such a rung from the other backend hands its conversation over in
 * compacted form, so the operator is asked once, when the list first becomes mixed. A list with nothing in
 * automatic switching has no backend yet to differ from.
 */
export function checkIsNewBackendForChain(chain: readonly FallbackChainEntry[], entry: FallbackChainEntry): boolean {
  const used = chain.filter((rung) => !checkIsFallbackEntryDisabled(rung));
  return used.length > 0 && !used.some((rung) => rung.backend === entry.backend);
}

/** Whether the rungs in automatic switching span both backends (a switch along the list can hand a conversation over). */
export function checkIsMixedFallbackChain(chain: readonly FallbackChainEntry[]): boolean {
  return new Set(chain.filter((rung) => !checkIsFallbackEntryDisabled(rung)).map((rung) => rung.backend)).size > 1;
}

/** Whether the rung is excluded from automatic switching. */
export function checkIsFallbackEntryDisabled(entry: FallbackChainEntry): boolean {
  return entry.disabled === true;
}

/**
 * @description What the list says about the Claude accounts AGENTS may be pointed at (`claude_profiles`, `charness
 * claude-profiles`, `getClaudeLaunchPick`): the operator's «auto-switch accounts are the ones to use». An account with at least one
 * ENABLED Claude rung is in; one the list names only with switched-off rungs (🚫) is out, and so is one it does not name at all,
 * as soon as it names any Claude account. `null` when it names none — an empty list, or one of OpenCode rungs only (the implicit
 * chain): nothing is restricted then and every signed-in subscription account stays open. Enabled accounts keep the list's order.
 */
export function getClaudeLaunchChainScope(chain: readonly FallbackChainEntry[]): ClaudeLaunchChainScope | null {
  const enabledNames = new Set<string>();
  const listedNames = new Set<string>();
  for (const rung of chain) {
    if (rung.backend !== 'claude') continue;
    listedNames.add(rung.profile);
    if (!checkIsFallbackEntryDisabled(rung)) enabledNames.add(rung.profile);
  }
  if (listedNames.size === 0) return null;
  return { enabledNames, disabledNames: new Set([...listedNames].filter((name) => !enabledNames.has(name))) };
}

/**
 * @description Whether the list names Claude accounts but not `name` at all — the case where agents and topics are never
 * pointed at the account until the operator adds it (`getClaudeLaunchChainScope`). An account the list holds only with
 * switched-off rungs is not it (the operator switched it off on purpose), nor is any account when the list names no Claude
 * account. The sign-in confirmations of a profile use it to tell the operator the one step that is left.
 */
export function checkIsClaudeProfileMissingFromChain(chain: readonly FallbackChainEntry[], name: string): boolean {
  return getClaudeChainExclusion(name, getClaudeLaunchChainScope(chain)) === 'notListed';
}

/**
 * @description Whether the list names OpenCode logins but none of `providerId` on this login (`account` absent = OpenCode's own
 * store) — the OpenCode twin of {@link checkIsClaudeProfileMissingFromChain}: a sign-in confirmation then tells the operator to
 * add it. A login listed only with switched-off rungs is not it, nor is any login when the list names no OpenCode rung.
 */
export function checkIsOpenCodeAccountMissingFromChain(chain: readonly FallbackChainEntry[], providerId: string, account?: string): boolean {
  const openCodeRungs = chain.filter((entry) => entry.backend === 'opencode');
  return openCodeRungs.length > 0 && !openCodeRungs.some((entry) => entry.providerId === providerId && checkIsSameOpenCodeAccount(entry, { account }));
}

/** Flip the rung at `index` between included and excluded (a NEW chain). */
export function toggleFallbackEntryDisabled(chain: readonly FallbackChainEntry[], index: number): FallbackChainEditResult {
  if (!Number.isInteger(index) || index < 0 || index >= chain.length) return { ok: false, reason: 'outOfRange' };
  return {
    ok: true,
    chain: chain.map((entry, i) => {
      if (i !== index) return entry;
      if (entry.disabled === true) {
        const { disabled: _dropped, ...enabled } = entry;
        return enabled as FallbackChainEntry;
      }
      return { ...entry, disabled: true };
    }),
  };
}

// ── edits (each returns a NEW chain; the caller persists it) ──

export type FallbackChainEditResult =
  | { ok: true; chain: FallbackChainEntry[] }
  | { ok: false; reason: 'duplicate' | 'full' | 'outOfRange' };

export function addFallbackEntry(chain: readonly FallbackChainEntry[], entry: FallbackChainEntry): FallbackChainEditResult {
  if (chain.some((known) => checkIsSameFallbackEntry(known, entry))) return { ok: false, reason: 'duplicate' };
  if (chain.length >= fallbackChainMaxLength) return { ok: false, reason: 'full' };
  return { ok: true, chain: [...chain, entry] };
}

export function removeFallbackEntry(chain: readonly FallbackChainEntry[], index: number): FallbackChainEditResult {
  if (!Number.isInteger(index) || index < 0 || index >= chain.length) return { ok: false, reason: 'outOfRange' };
  return { ok: true, chain: chain.filter((_, i) => i !== index) };
}

/** Move the rung at `index` one step up (`-1`) or down (`+1`); the ends are clamped (a no-op, still `ok`). */
export function moveFallbackEntry(chain: readonly FallbackChainEntry[], index: number, delta: -1 | 1): FallbackChainEditResult {
  if (!Number.isInteger(index) || index < 0 || index >= chain.length) return { ok: false, reason: 'outOfRange' };
  const target = index + delta;
  if (target < 0 || target >= chain.length) return { ok: true, chain: [...chain] };
  const next = [...chain];
  [next[index], next[target]] = [next[target], next[index]];
  return { ok: true, chain: next };
}

/**
 * @description A short, stable fingerprint of the chain's CONTENT (FNV-1a over the entry keys, 8 hex digits).
 * Every edit button of the picker bakes it in: a tap whose revision is not the chain's current one came from a
 * keyboard posted before a later edit, and its index would point at another rung — it is refused as stale.
 */
export function getFallbackChainRevision(chain: readonly FallbackChainEntry[]): string {
  const text = chain.map((entry) => `${formatFallbackEntryKey(entry)}${entry.disabled === true ? '!' : ''}`).join('\n');
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// ── the draft ──

/**
 * The models a provider's draft rung prefers, in order: the strongest general-purpose model each family
 * ships. The first general model of the provider that matches a pattern wins; a provider with no match gets its
 * default. A deliberately short, conservative list — the operator reorders anyway.
 */
const preferredOpenCodeModelPatterns: readonly RegExp[] = [
  /opus/i,
  /^gpt-5(?!.*(mini|nano|codex))/i,
  /^o3(?!-mini)/i,
  /gemini-[\d.]+-pro/i,
  /sonnet/i,
  /grok-4/i,
  /deepseek-(?:r1|reasoner)/i,
  /qwen3/i,
];

/** The provider ids of a catalog, in first-seen order. */
export function listOpenCodeProviders(models: readonly string[]): string[] {
  const providers: string[] = [];
  for (const label of models) {
    const parsed = parseOpenCodeModelLabel(label);
    if (parsed && !providers.includes(parsed.providerId)) providers.push(parsed.providerId);
  }
  return providers;
}

/**
 * @description The model ids an OpenCode ACCOUNT offers for its provider: the store's catalog for the store login (`account` absent), the
 * named login's own catalog otherwise (none for a login the detection does not know).
 */
export function listOpenCodeModelsOfAccount(detection: Pick<FallbackDetection, 'openCodeModels' | 'openCodeAccounts'>, target: { providerId: string; account?: string }): string[] {
  const catalog = target.account === undefined ? detection.openCodeModels : detection.openCodeAccounts?.find(({ id }) => id === target.account)?.models ?? [];
  return listOpenCodeModelsOfProvider(catalog, target.providerId);
}

/** The model ids of one provider, in catalog order. */
export function listOpenCodeModelsOfProvider(models: readonly string[], providerId: string): string[] {
  const ids: string[] = [];
  for (const label of models) {
    const parsed = parseOpenCodeModelLabel(label);
    if (parsed && parsed.providerId === providerId && !ids.includes(parsed.modelId)) ids.push(parsed.modelId);
  }
  return ids;
}

/**
 * The provider's model for a rung of the draft: the one named for the provider, else its best general one by
 * {@link preferredOpenCodeModelPatterns}, else its default ({@link pickDefaultOpenCodeModel}); `null` for an unknown provider.
 */
export function pickPreferredOpenCodeModel(models: readonly string[], providerId: string): string | null {
  const ids = listOpenCodeModelsOfProvider(models, providerId);
  const named = findNamedDefaultOpenCodeModel(providerId, ids);
  if (named !== null) return named;
  // A topic is moved to it with nobody asked, so a special edition is taken only where there is nothing else.
  const general = listGeneralOpenCodeModels(ids);
  for (const pattern of preferredOpenCodeModelPatterns) {
    const match = general.find((id) => pattern.test(id));
    if (match) return match;
  }
  return pickDefaultOpenCodeModel(providerId, ids);
}

/**
 * @description The draft the bot PROPOSES from what it detected: the signed-in subscription Claude profiles in their
 * registry order (each keeping the topic's model), then OpenCode — the recently picked models that are still
 * in the catalog, then every other provider's preferred model — and LAST the paid rungs: the Claude accounts billed to API
 * credits and the OpenCode accounts billed per use (an API key, OpenRouter included; a ChatGPT subscription is not), left out of
 * automatic switching (🚫): with no windows they never look exhausted, so an automatic switch onto one would spend money unasked; the operator moves a topic there by hand, or includes the rung (which also opens the account to
 * agents: `getClaudeLaunchChainScope`). Only what is actually
 * available is proposed; a profile never probed counts as signed in (the CLI reports a signed-out one as `false`).
 */
export function proposeFallbackChain(detection: FallbackDetection, previous: readonly FallbackChainEntry[] = []): FallbackChainEntry[] {
  let chain: FallbackChainEntry[] = [];
  const push = (entry: FallbackChainEntry): void => {
    const added = addFallbackEntry(chain, entry);
    if (added.ok) chain = added.chain;
  };
  const signedIn = detection.claudeProfiles.filter((profile) => profile.loggedIn !== false);
  for (const profile of signedIn) {
    if (profile.billing !== 'api') push({ backend: 'claude', profile: profile.name, model: null });
  }
  const catalog = new Set(detection.openCodeModels);
  for (const label of detection.recentOpenCodeModels) {
    const parsed = parseOpenCodeModelLabel(label);
    if (parsed && catalog.has(label)) push({ backend: 'opencode', ...parsed });
  }
  for (const providerId of listOpenCodeProviders(detection.openCodeModels)) {
    const modelId = pickPreferredOpenCodeModel(detection.openCodeModels, providerId);
    if (modelId !== null) push({ backend: 'opencode', providerId, modelId });
  }
  // The named logins after the store's: each one's recent picks it still offers, then its provider's preferred model.
  const accounts = (detection.openCodeAccounts ?? []).filter((account) => account.isSignedIn);
  for (const { account, label } of detection.recentOpenCodeAccountModels ?? []) {
    const known = accounts.find((candidate) => candidate.id === account);
    const parsed = parseOpenCodeModelLabel(label);
    if (known && parsed && parsed.providerId === known.provider && known.models.includes(label)) push({ backend: 'opencode', ...parsed, account });
  }
  for (const account of accounts) {
    const modelId = pickPreferredOpenCodeModel(account.models, account.provider);
    if (modelId !== null && !chain.some((rung) => rung.backend === 'opencode' && rung.account === account.id)) {
      push({ backend: 'opencode', providerId: account.provider, modelId, account: account.id });
    }
  }
  for (const profile of signedIn) {
    if (profile.billing === 'api') push({ backend: 'claude', profile: profile.name, model: null });
  }
  const isMeteredRung = (entry: FallbackChainEntry): boolean => checkIsMeteredRung(entry, detection);
  // The paid rungs (API-billed Claude accounts and OpenCode accounts billed per use) go last, in the order drafted above.
  const ordered = [...chain.filter((entry) => !isMeteredRung(entry)), ...chain.filter(isMeteredRung)];
  return ordered.map((entry) => {
    // A paid rung is left out unless the chain being replaced had its account IN automatic switching (the operator's choice).
    const isExcluded = isMeteredRung(entry) ? !checkIsIncludedByPrevious(entry, previous) : checkIsExcludedByPrevious(entry, previous);
    return isExcluded ? { ...entry, disabled: true } : entry;
  });
}

/**
 * @description Whether a rung spends money on every request: a Claude account billed to API credits, an OpenCode store login of a provider
 * billed per use, a named OpenCode login signed in with an API key. A subscription (ChatGPT, a Claude plan) is not.
 */
export function checkIsMeteredRung(entry: FallbackChainEntry, detection: FallbackDetection): boolean {
  if (entry.backend === 'claude') return detection.claudeProfiles.find((profile) => profile.name === entry.profile)?.billing === 'api';
  if (entry.account === undefined) return detection.meteredOpenCodeProviders?.includes(entry.providerId) ?? false;
  return detection.openCodeAccounts?.find((account) => account.id === entry.account)?.isMetered ?? false;
}

/** Whether the chain being replaced had a rung of this account (a Claude account with any model, an OpenCode login of any model) in automatic switching. */
function checkIsIncludedByPrevious(entry: FallbackChainEntry, previous: readonly FallbackChainEntry[]): boolean {
  return previous.some((other) => {
    if (checkIsFallbackEntryDisabled(other)) return false;
    if (entry.backend === 'claude') return other.backend === 'claude' && other.profile === entry.profile;
    return other.backend === 'opencode' && other.providerId === entry.providerId && checkIsSameOpenCodeAccount(entry, other);
  });
}

/**
 * Whether the operator had EXCLUDED this draft rung from switching in the chain being replaced: the Claude
 * account (any model) or the OpenCode provider (the draft may prefer another model of it) has a disabled rung
 * there and no enabled one. A rebuild never silently re-enables what was switched off.
 */
function checkIsExcludedByPrevious(entry: FallbackChainEntry, previous: readonly FallbackChainEntry[]): boolean {
  const sameOwner = (other: FallbackChainEntry): boolean => (entry.backend === 'claude'
    ? other.backend === 'claude' && other.profile === entry.profile
    : other.backend === 'opencode' && other.providerId === entry.providerId && checkIsSameOpenCodeAccount(other, entry));
  const related = previous.filter(sameOwner);
  return related.length > 0 && related.every(checkIsFallbackEntryDisabled);
}

// ── availability and the ranking ──

export type FallbackEntryAvailability =
  | { status: 'available' }
  /** Marked limited until the instant (ISO). */
  | { status: 'limited'; until: string }
  /** A Claude profile that is not signed in (or removed), or an OpenCode model the server no longer offers. */
  | { status: 'signedOut' }
  | { status: 'missing' }
  /** A Claude account billed to API credits whose balance is used up: no reset — it holds until the operator acts. */
  | { status: 'exhausted' };

/**
 * @description Whether a rung can take work over NOW. A Claude profile is available when it is known, signed in,
 * not out of API credits, and eligible by the usage report (not marked limited, not at 100 % on the windows its model
 * drains — stale usage is allowed: the chain is the operator's explicit order, not a headroom race). An OpenCode
 * model is available when its login's catalog lists it (the store's live catalog, a named login's own) and its limit mark, if any,
 * lies in the past; a named login that is gone is `missing`, one that is not signed in `signedOut`.
 */
export function getFallbackEntryAvailability(entry: FallbackChainEntry, detection: FallbackDetection, nowMs: number): FallbackEntryAvailability {
  if (entry.backend === 'claude') {
    const profile = detection.claudeProfiles.find((candidate) => candidate.name === entry.profile);
    return profile ? getClaudeAccountAvailability(profile, entry.model, nowMs) : { status: 'missing' };
  }
  const label = buildOpenCodeModelLabel(entry);
  if (entry.account === undefined) {
    if (!detection.openCodeModels.includes(label)) return { status: 'missing' };
  } else {
    const account = detection.openCodeAccounts?.find((candidate) => candidate.id === entry.account);
    if (!account || account.provider !== entry.providerId) return { status: 'missing' };
    if (!account.isSignedIn) return { status: 'signedOut' };
    if (!account.models.includes(label)) return { status: 'missing' };
  }
  const limitedUntil = getOpenCodeLimitedUntil(detection.openCodeLimits, entry);
  if (limitedUntil !== undefined && Date.parse(limitedUntil) > nowMs) return { status: 'limited', until: limitedUntil };
  return { status: 'available' };
}

function getClaudeAccountAvailability(profile: ClaudeProfileUsageView, model: string | null, nowMs: number): FallbackEntryAvailability {
  if (profile.loggedIn === false) return { status: 'signedOut' };
  if (profile.creditExhaustedAt !== null) return { status: 'exhausted' };
  if (profile.limitedUntil !== null && Date.parse(profile.limitedUntil) > nowMs) return { status: 'limited', until: profile.limitedUntil };
  const report = buildClaudeProfilesReport([profile], model, nowMs);
  if (!report.profiles[0]?.isEligible) return { status: 'limited', until: getExhaustedWindowReset(profile, model, nowMs) ?? new Date(nowMs).toISOString() };
  return { status: 'available' };
}

/**
 * @description ` ⛔ 14:00` for an OpenCode model whose limit mark still lies ahead (the reset in `timezone`, the date
 * added when it is not today), `''` for one that is free. Appended to a model's caption wherever models are listed.
 */
export function formatOpenCodeModelLimitSuffix(entry: { providerId: string; modelId: string; account?: string }, limits: Readonly<Record<string, string>>, timezone: string, nowMs: number): string {
  const limitedUntil = getOpenCodeLimitedUntil(limits, entry);
  if (limitedUntil === undefined || !(Date.parse(limitedUntil) > nowMs)) return '';
  return ` ⛔ ${formatClaudeUsageResetAt(limitedUntil, timezone, nowMs)}`;
}

/** The latest reset among the windows a model drains that are at 100 % and still ahead (read against the clock); `null` when none names one. */
function getExhaustedWindowReset(profile: ClaudeProfileUsageView, model: string | null, nowMs: number): string | null {
  let latest: number | null = null;
  for (const kind of getRelevantClaudeUsageKinds(model)) {
    const bucket = getClaudeUsageBucket(profile.usage, kind);
    if (!bucket) continue;
    // A window whose reset has passed is read as empty (0 %) and skipped; one still at 100 % has its reset ahead or none.
    const { percent, resetsAt } = getClaudeUsageBucketAsOf(bucket, nowMs);
    if (percent < 100 || resetsAt === null) continue;
    const at = Date.parse(resetsAt);
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest === null ? null : new Date(latest).toISOString();
}

/** Two resets closer than this count as the same moment (the current rung then wins: no needless switch). */
export const fallbackEarliestResetToleranceMs = 60_000;

/**
 * @description The rung a usage-limit WAIT should end on when nothing has room now: of the enabled rungs of
 * `chain` and the rung the topic is on (`current`), the one whose limit resets EARLIEST. `null` when some rung
 * is still available (the normal switch plan applies) or none names a future reset. `isCurrent` says the topic's
 * own rung resets first (or within {@link fallbackEarliestResetToleranceMs} of the first): the wait stays as it
 * is. Signed-out, missing and out-of-credit rungs are skipped (none of them comes back at a known time); rungs of the
 * current account count as the current rung.
 */
export function pickEarliestResetRung(input: {
  chain: readonly FallbackChainEntry[];
  current: FallbackChainEntry | null;
  detection: FallbackDetection;
  nowMs: number;
}): { entry: FallbackChainEntry; untilMs: number; isCurrent: boolean } | null {
  const rungs = input.chain.filter((entry) => !checkIsFallbackEntryDisabled(entry));
  const found: Array<{ entry: FallbackChainEntry; untilMs: number; isCurrent: boolean }> = [];
  const consider = (entry: FallbackChainEntry, isCurrent: boolean): boolean => {
    const availability = getFallbackEntryAvailability(entry, input.detection, input.nowMs);
    if (availability.status === 'available') return !isCurrent;
    if (availability.status !== 'limited') return false;
    const untilMs = Date.parse(availability.until);
    if (Number.isFinite(untilMs) && untilMs > input.nowMs) found.push({ entry, untilMs, isCurrent });
    return false;
  };
  if (input.current) consider(input.current, true);
  for (const entry of rungs) {
    const isCurrent = input.current !== null && checkIsSameFallbackAccount(entry, input.current);
    if (isCurrent) continue;
    if (consider(entry, false)) return null;
  }
  if (found.length === 0) return null;
  const earliest = found.reduce((best, item) => (item.untilMs < best.untilMs ? item : best));
  const current = found.find((item) => item.isCurrent);
  if (current && current.untilMs - earliest.untilMs <= fallbackEarliestResetToleranceMs) return current;
  return earliest;
}

/**
 * @description The rungs that may take a topic's work over, in CHAIN ORDER (the operator's priority): every
 * available entry that is not the account the topic is on now (`current` — the one that just hit the limit;
 * its other models are just as limited). A topic whose current position is not in the chain at all (a manual
 * `/account` or `/model` pick) simply starts from the top: a manual choice is respected until it hits its own
 * limit, then the chain decides.
 */
export function pickFallbackCandidates(input: {
  chain: readonly FallbackChainEntry[];
  current: FallbackChainEntry | null;
  detection: FallbackDetection;
  nowMs: number;
}): FallbackChainEntry[] {
  return input.chain.filter((entry) => {
    if (checkIsFallbackEntryDisabled(entry)) return false;
    if (input.current && checkIsSameFallbackAccount(entry, input.current)) return false;
    return getFallbackEntryAvailability(entry, input.detection, input.nowMs).status === 'available';
  });
}

export type FallbackSwitchPlan =
  /** Auto-switch is on and a rung is available: move the topic to `to` now. */
  | { action: 'auto'; to: FallbackChainEntry }
  /** Offer the switch on the limit notice, best first. */
  | { action: 'offer'; candidates: FallbackChainEntry[] }
  /** Nothing can take over: the existing wait-for-reset behaviour stands. */
  | { action: 'none' };

/**
 * @description What a usage limit leads to, given the ranked candidates and the auto-switch toggle. No
 * candidate is `none` whatever the toggle says — the auto-switch never loops onto an exhausted rung; the bot
 * then waits for the reset as before.
 */
export function decideFallbackSwitch(input: { candidates: readonly FallbackChainEntry[]; isAutoSwitchEnabled: boolean }): FallbackSwitchPlan {
  if (input.candidates.length === 0) return { action: 'none' };
  if (input.isAutoSwitchEnabled) return { action: 'auto', to: input.candidates[0] };
  return { action: 'offer', candidates: input.candidates.slice(0, fallbackSwitchMaxOffers) };
}

/**
 * @description Until when an OpenCode provider/model that just hit a limit is marked limited: the instant the
 * error named when it lies ahead, else `fallbackMs` from now (the retry's blind delay). A mark already further
 * in the future is kept (the Claude twin is `resolveClaudeLimitedUntil`).
 */
export function resolveOpenCodeLimitedUntil(input: { resetAtMs: number | undefined; existingLimitedUntil: string | undefined; nowMs: number; fallbackMs: number }): string {
  let untilMs = input.resetAtMs !== undefined && input.resetAtMs > input.nowMs ? input.resetAtMs : input.nowMs + input.fallbackMs;
  const existingMs = input.existingLimitedUntil === undefined ? Number.NaN : Date.parse(input.existingLimitedUntil);
  if (Number.isFinite(existingMs) && existingMs > untilMs) untilMs = existingMs;
  return new Date(untilMs).toISOString();
}

// ── the «switch to …» buttons of a limit notice ──

/** `callback_data` prefix of a «switch to <entry>» button on a limit notice. */
export const fallbackSwitchCallbackPrefix = 'fbsw_';

/**
 * Prefix + a 13-digit episode + `_` + a one- or two-digit index: under 25 bytes. The INDEX points into the
 * candidate list the bot remembered for that EPISODE (an epoch ms that identifies the limit error), so an old
 * notice can never pick a rung of a newer list — its episode is no longer the topic's open one.
 */
export const fallbackSwitchCallbackRe = new RegExp(`^${fallbackSwitchCallbackPrefix}(\\d+)_(\\d{1,2})$`);

export function buildFallbackSwitchCallbackData(episodeId: number, index: number): string {
  return `${fallbackSwitchCallbackPrefix}${episodeId}_${index}`;
}

export function parseFallbackSwitchCallbackData(data: string): { episodeId: number; index: number } | null {
  const match = data.match(fallbackSwitchCallbackRe);
  if (!match) return null;
  return { episodeId: Number(match[1]), index: Number(match[2]) };
}

/**
 * @description What a tap on a switch button does: `switch` to the candidate at `index` only while the topic's
 * OPEN limit episode is the one the button was posted for and the index is inside that episode's list;
 * `expired` otherwise (the operator wrote, the work resumed, the topic was switched already, a newer limit
 * replaced the episode). `expired` changes nothing.
 */
export function getFallbackSwitchTapDecision(input: {
  openOffer: { episodeId: number; candidates: readonly FallbackChainEntry[] } | null;
  requestedEpisodeId: number;
  index: number;
}): { kind: 'switch'; to: FallbackChainEntry } | { kind: 'expired' } {
  if (!input.openOffer || input.openOffer.episodeId !== input.requestedEpisodeId) return { kind: 'expired' };
  const to = input.openOffer.candidates[input.index];
  return to ? { kind: 'switch', to } : { kind: 'expired' };
}

// ── the picker's buttons (`/fallback`) ──

const revisionGroup = '([0-9a-f]{8})';
const indexGroup = '(\\d{1,2})';

/** Reorder / remove a rung — the chain revision is baked in, so a stale keyboard is refused. */
export const fallbackMoveUpCallbackRe = new RegExp(`^fbk_up_${indexGroup}_${revisionGroup}$`);
export const fallbackMoveDownCallbackRe = new RegExp(`^fbk_dn_${indexGroup}_${revisionGroup}$`);
export const fallbackRemoveCallbackRe = new RegExp(`^fbk_rm_${indexGroup}_${revisionGroup}$`);
/** Include / exclude a rung from automatic switching (revision baked like the other edits). */
export const fallbackToggleCallbackRe = new RegExp(`^fbk_tg_${indexGroup}_${revisionGroup}$`);
/** Open a rung's detail view from the list (same baked revision + index). */
export const fallbackOpenCallbackRe = new RegExp(`^fbk_op_${indexGroup}_${revisionGroup}$`);
/**
 * «✅ Continue» of the question before a rung of a NEW backend is included: `fbk_tgok_` for a rung left out (the
 * toggle's own index + revision), `fbk_addok_` for an added one (the rung rides in the question message's snapshot,
 * only the revision of the list it was asked about is baked in).
 */
export const fallbackToggleConfirmCallbackRe = new RegExp(`^fbk_tgok_${indexGroup}_${revisionGroup}$`);
export const fallbackAddConfirmCallbackRe = new RegExp(`^fbk_addok_${revisionGroup}$`);
/** Open the «add» sub-picker (accounts and providers), then a Claude account's model list. */
export const fallbackAddCallback = 'fbk_add';

export const fallbackAddClaudeCallbackRe = new RegExp(`^fbk_addc_([a-z0-9][a-z0-9_-]{0,31})$`);
/** A Claude account + model: `-` = keep the topic's model. */
export const fallbackAddClaudeModelCallbackRe = new RegExp(`^fbk_addcm_([a-z0-9][a-z0-9_-]{0,31})_(-|[a-z0-9][a-z0-9._-]{0,31})$`);
/** An OpenCode provider by its index in the sub-picker's own snapshot; then a model by index on a page. */
export const fallbackAddProviderCallbackRe = new RegExp(`^fbk_addp_${indexGroup}$`);
export const fallbackAddModelPageCallbackRe = new RegExp(`^fbk_addpg_(\\d{1,3})$`);
export const fallbackAddModelCallbackRe = new RegExp(`^fbk_addm_(\\d{1,3})$`);
/** Draft the chain from what is detected (confirmed when a chain exists), empty it, back to the main picker. */
export const fallbackProposeCallback = 'fbk_prop';
export const fallbackProposeConfirmCallback = 'fbk_propok';
export const fallbackClearCallback = 'fbk_clear';
export const fallbackBackCallback = 'fbk_back';
/** Flip the auto-switch-on-limit setting (shared with `/account`): the topic's override, in General the instance default. */
export const fallbackAutoSwitchOnCallback = 'fbk_asw_on';
export const fallbackAutoSwitchOffCallback = 'fbk_asw_off';
/** A topic returns to the General value of the switch setting (drops its override). */
export const fallbackAutoSwitchSameCallback = 'fbk_asw_same';
/** The «wait for the reset and continue» setting (`/auto_continue_limits`, shown in `/limits`): on / off / same as General. */
export const fallbackWaitOnCallback = 'fbk_wait_on';
export const fallbackWaitOffCallback = 'fbk_wait_off';
export const fallbackWaitSameCallback = 'fbk_wait_same';
/**
 * A topic's button of a setting on the main screen: opens that setting's sub-menu (on / off / as in General,
 * whose buttons are the callbacks above) in the same message. General has no sub-menu — its button flips the value.
 */
export const fallbackAutoSwitchOpenCallback = 'fbk_set_asw';
export const fallbackWaitOpenCallback = 'fbk_set_wait';

export function buildFallbackMoveUpCallback(index: number, revision: string): string {
  return `fbk_up_${index}_${revision}`;
}

export function buildFallbackMoveDownCallback(index: number, revision: string): string {
  return `fbk_dn_${index}_${revision}`;
}

export function buildFallbackRemoveCallback(index: number, revision: string): string {
  return `fbk_rm_${index}_${revision}`;
}

export function buildFallbackOpenCallback(index: number, revision: string): string {
  return `fbk_op_${index}_${revision}`;
}

export function buildFallbackToggleCallback(index: number, revision: string): string {
  return `fbk_tg_${index}_${revision}`;
}

export function buildFallbackToggleConfirmCallback(index: number, revision: string): string {
  return `fbk_tgok_${index}_${revision}`;
}

export function buildFallbackAddConfirmCallback(revision: string): string {
  return `fbk_addok_${revision}`;
}

export function buildFallbackAddClaudeCallback(profile: string): string {
  return `fbk_addc_${profile}`;
}

export function buildFallbackAddClaudeModelCallback(profile: string, model: string | null): string {
  return `fbk_addcm_${profile}_${model ?? '-'}`;
}

export function buildFallbackAddProviderCallback(index: number): string {
  return `fbk_addp_${index}`;
}

export function buildFallbackAddModelPageCallback(page: number): string {
  return `fbk_addpg_${page}`;
}

export function buildFallbackAddModelCallback(index: number): string {
  return `fbk_addm_${index}`;
}

/**
 * @description The index and revision an edit button carries, or `null` for foreign data. `isCurrent` says
 * whether the revision is the chain's one NOW — `false` means the keyboard predates an edit and the tap must
 * only re-render, never act.
 */
export function parseFallbackEditCallback(data: string, re: RegExp, currentRevision: string): { index: number; isCurrent: boolean } | null {
  const match = data.match(re);
  if (!match) return null;
  return { index: Number(match[1]), isCurrent: match[2] === currentRevision };
}
