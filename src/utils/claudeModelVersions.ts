/**
 * @description What the bot knows of the Claude models, by account, for the model screens: what each short name stands for now, and the
 * exact versions a person can pick. What the short names stand for comes only from what really happened here; so do the newer versions, on
 * top of the ones the code lists:
 *
 *   - every start of Claude Code answers its `initialize` handshake with what each short name stands for on that account, with no call of a
 *     model ({@link readClaudeHandshakeModels}; measured on 2.1.358);
 *   - a version once named there, or one that answered in a topic, stays in the list after the next one comes out;
 *   - {@link builtInModelIds}, a table in the code, holds the older versions: nothing tells the bot of those. It needs no entry for a
 *     newer one, and one that retires leaves an account's list when it is refused there.
 *
 * A gateway cannot be told from the handshake (it says `firstParty` and the usual versions there too), so the caller says whether the
 * process talks to another address. The store is kept in `state.json` (`claudeModels`); every function here returns a new one, or the very
 * same when nothing changed.
 */
import type { ClaudeProfileRecord } from '../state';
import { checkIsRecord } from './checkIsRecord';
import { compareClaudeCodeVersions } from './claudeCodeVersion';
import { checkIsSameClaudeModel, claudeModelAliases, formatClaudeModelName, parseClaudeModelId, type ClaudeModelVersions } from './claudeModelPlan';

/**
 * The versions Anthropic serves by its deprecation page, less those about to retire (read 2026-12-30,
 * https://platform.claude.com/docs/en/about-claude/model-deprecations). One that retires later leaves an account's list when it is refused.
 */
const builtInModelIds: readonly string[] = [
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5',
  'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
  'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
  'claude-haiku-5-5', 'claude-haiku-4-5-20251001',
];
/** An id Anthropic's own service takes, as far as its beginning tells: a cloud provider's starts otherwise. */
const ownModelIdPrefix = 'claude-';
const ownApiProvider = 'firstParty';

/** What one start of Claude Code said. */
export interface ClaudeHandshakeModels {
  claudeCodeVersion: string | null;
  /** The account's models are another provider's (a gateway, Bedrock, Vertex): no version is known, and Anthropic's names may mean nothing there. */
  isOtherProvider: boolean;
  versions: ClaudeModelVersions;
}

/** One refusal: when, and who the account was then ({@link getClaudeAccountHolder}). */
interface ClaudeModelRefusal {
  at: number;
  holder: string | null;
}

/** What is kept of an account: its last start, and which models it was refused and which answered, short names and a gateway's own among them. */
export interface ClaudeAccountModels extends ClaudeHandshakeModels {
  refused?: Record<string, ClaudeModelRefusal>;
  answered?: string[];
}

const nothingKnown: ClaudeAccountModels = { claudeCodeVersion: null, isOtherProvider: false, versions: {} };
/** A refusal may be a passing fault, and nothing on the account runs the model any more to disprove it: after this long it is tried again. */
const refusalMaxAgeMs = 24 * 60 * 60_000;

/** @name InstalledClaudeCode @description What the bot knows of the Claude Code its next start runs: its version, not read yet, or changed since it was read. */
export type InstalledClaudeCode = { kind: 'known'; version: string } | { kind: 'notRead' } | { kind: 'changed' };

export interface ClaudeModelStore {
  accounts: Record<string, ClaudeAccountModels>;
  /** Every version a short name has stood for, or that answered, on any account. */
  seen: string[];
}

/** What a model screen shows for an account. */
export interface ClaudeModelsView {
  versions: ClaudeModelVersions;
  /** The exact versions to pick from, family by family, newest first; none for an account on another provider. */
  exactModels: string[];
}

/** @description What the answer to `initialize` says of the models. `isOtherAddress`: the process does not talk to Anthropic's own address. */
export function readClaudeHandshakeModels(payload: Record<string, unknown> | null, { isOtherAddress }: { isOtherAddress: boolean }): ClaudeHandshakeModels {
  const claudeCodeVersion = typeof payload?.claude_code_version === 'string' ? payload.claude_code_version : null;
  const provider = checkIsRecord(payload?.account) ? payload.account.apiProvider : undefined;
  const isOtherProvider = isOtherAddress || (provider !== undefined && provider !== ownApiProvider);
  const models = !isOtherProvider && Array.isArray(payload?.models) ? payload.models.filter(checkIsRecord) : [];
  return { claudeCodeVersion, isOtherProvider, versions: readVersions(Object.fromEntries(models.map(({ value, resolvedModel }) => [value, resolvedModel]))) };
}

/** The short names of `values` with a version each. */
function readVersions(values: unknown): ClaudeModelVersions {
  if (!checkIsRecord(values)) return {};
  const entries = claudeModelAliases.flatMap((alias): Array<[string, string]> => {
    const model = values[alias];
    return typeof model === 'string' && parseClaudeModelId(model) !== null ? [[alias, model]] : [];
  });
  return Object.fromEntries(entries);
}

function checkIsListed(models: readonly string[], model: string): boolean {
  return models.some((listed) => checkIsSameClaudeModel(listed, model));
}

/** `seen` with those of `models` that name a version of Anthropic's own service and are new; the long context is no version. */
function getSeenWith(seen: string[], models: readonly string[]): string[] {
  return models.reduce((kept, model) => {
    const id = model.toLowerCase().replace('[1m]', '');
    return id.startsWith(ownModelIdPrefix) && parseClaudeModelId(id) !== null && !checkIsListed(kept, id) ? [...kept, id] : kept;
  }, seen);
}

/** @description The store after a start of Claude Code on `account`: what the short names stand for there now. */
export function getStoreAfterClaudeStart(store: ClaudeModelStore, account: string, started: ClaudeHandshakeModels): ClaudeModelStore {
  const known = store.accounts[account];
  const seen = getSeenWith(store.seen, Object.values(started.versions));
  const isSame = known !== undefined
    && known.claudeCodeVersion === started.claudeCodeVersion
    && known.isOtherProvider === started.isOtherProvider
    && claudeModelAliases.every((alias) => known.versions[alias] === started.versions[alias]);
  if (isSame && seen === store.seen) return store;
  return { accounts: { ...store.accounts, [account]: { ...known, ...started } }, seen };
}

/** `known` without the refusals `checkIsOver` names. */
function getAccountWithoutRefusals(known: ClaudeAccountModels, checkIsOver: (model: string) => boolean): ClaudeAccountModels {
  const { refused = {}, ...rest } = known;
  const left = Object.entries(refused).filter(([model]) => !checkIsOver(model));
  if (left.length === Object.keys(refused).length) return known;
  return left.length === 0 ? rest : { ...rest, refused: Object.fromEntries(left) };
}

/**
 * @description The store after `reportedModel` answered on `account`, asked for as `launchedModel`: offered from now on, and refused there
 * no more. The id another provider answers under is its own, no version to offer elsewhere.
 */
export function getStoreAfterClaudeModelAnswer(store: ClaudeModelStore, account: string, reportedModel: string, launchedModel: string | null = null): ClaudeModelStore {
  const known = store.accounts[account] ?? nothingKnown;
  const seen = known.isOtherProvider ? store.seen : getSeenWith(store.seen, [reportedModel]);
  const answered = known.answered ?? [];
  const news = [...new Set([launchedModel ?? reportedModel, reportedModel])].filter((model) => !answered.includes(model));
  const accepted = getAccountWithoutRefusals(known, (model) => model === launchedModel || checkIsSameClaudeModel(model, reportedModel));
  if (news.length === 0 && accepted === known) return seen === store.seen ? store : { ...store, seen };
  return { accounts: { ...store.accounts, [account]: { ...accepted, answered: [...answered, ...news] } }, seen };
}

/** @description The store after `account`, held by `holder`, was refused `model` ({@link listRefusedClaudeModels}). */
export function getStoreAfterClaudeModelRefusal(store: ClaudeModelStore, account: string, model: string, refusal: ClaudeModelRefusal): ClaudeModelStore {
  const known = store.accounts[account] ?? nothingKnown;
  return { ...store, accounts: { ...store.accounts, [account]: { ...known, refused: { ...known.refused, [model]: refusal } } } };
}

/** @description The store after a person picked `model` for `accounts`: it is tried there (again). */
export function getStoreAfterClaudeModelPick(store: ClaudeModelStore, accounts: readonly string[], model: string): ClaudeModelStore {
  const entries = Object.entries(store.accounts).map(([account, known]): [string, ClaudeAccountModels] =>
    [account, accounts.includes(account) ? getAccountWithoutRefusals(known, (refused) => refused === model) : known]);
  return { ...store, accounts: Object.fromEntries(entries) };
}

/**
 * @description Who an account is and what it pays for, as `claude auth status` said last; `null` when that is not known. No part of the
 * sign-in itself: Claude Code renews its tokens by itself, and the account has the same models after it.
 */
export function getClaudeAccountHolder(record: Pick<ClaudeProfileRecord, 'email' | 'orgName' | 'subscriptionType' | 'billing'> | undefined): string | null {
  return record?.email === undefined ? null : [record.email, record.orgName, record.subscriptionType, record.billing].join(' | ');
}

/**
 * @description The models `known` is refused now, and so what no start there runs and no list there offers: until one answers, a person
 * picks it, the account or its plan is another one (`holder`; `null`: not known, no news), or {@link refusalMaxAgeMs} is over.
 */
export function listRefusedClaudeModels(known: ClaudeAccountModels | undefined, holder: string | null, nowMs: number): string[] {
  return Object.entries(known?.refused ?? {})
    .filter(([, refusal]) => nowMs - refusal.at < refusalMaxAgeMs && (holder === null || refusal.holder === null || refusal.holder === holder))
    .map(([model]) => model);
}

/** Newest first within a family, the families in the order of the short names. */
function compareModels(first: string, second: string): number {
  const [one, other] = [parseClaudeModelId(first), parseClaudeModelId(second)];
  if (one === null || other === null) return 0;
  const byFamily = claudeModelAliases.indexOf(one.family) - claudeModelAliases.indexOf(other.family);
  const [oneMajor, oneMinor = 0] = one.version.split('.').map(Number);
  const [otherMajor, otherMinor = 0] = other.version.split('.').map(Number);
  return byFamily || otherMajor - oneMajor || otherMinor - oneMinor;
}

/** Whether a Claude Code newer than the one that spoke is installed. An older reading is one from before it updated itself under the bot. */
function checkIsUpdatedSince(spokenVersion: string | null, installed: InstalledClaudeCode): boolean {
  if (installed.kind !== 'known') return installed.kind === 'changed';
  const comparison = spokenVersion === null ? null : compareClaudeCodeVersions(installed.version, spokenVersion);
  return comparison === null || comparison > 0;
}

/**
 * @description What the screens show for `account`. `installed`: the Claude Code its next start runs, its version as `claude --version`
 * prints it; an updated one may have moved the short names on, so what the one before said is no longer shown. `refused`: what the account
 * is refused now ({@link listRefusedClaudeModels}).
 */
export function buildClaudeModelsView(store: ClaudeModelStore, account: string, installed: InstalledClaudeCode, refused: readonly string[]): ClaudeModelsView {
  const known = store.accounts[account];
  if (known?.isOtherProvider === true) return { versions: {}, exactModels: [] };
  const exactModels = getSeenWith([...builtInModelIds], store.seen).filter((model) => !checkIsListed(refused, model)).sort(compareModels);
  return { versions: known === undefined || checkIsUpdatedSince(known.claudeCodeVersion, installed) ? {} : known.versions, exactModels };
}

/** @description «Fable 5.2 · Opus 5.6 · …»: what the short names stand for, in one line; `null` when none is known. */
export function formatClaudeVersionsNow(versions: ClaudeModelVersions): string | null {
  const names = claudeModelAliases.flatMap((alias) => (versions[alias] === undefined ? [] : [formatClaudeModelName(versions[alias])]));
  return names.length === 0 ? null : names.join(' · ');
}

function readRefusals(raw: unknown): Record<string, ClaudeModelRefusal> {
  const entries = Object.entries(checkIsRecord(raw) ? raw : {}).flatMap(([model, refusal]): Array<[string, ClaudeModelRefusal]> =>
    (checkIsRecord(refusal) && typeof refusal.at === 'number' ? [[model, { at: refusal.at, holder: typeof refusal.holder === 'string' ? refusal.holder : null }]] : []));
  return Object.fromEntries(entries);
}

function readIds(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
}

/** @description The store as `state.json` may hold it: a broken entry is dropped, never thrown on. */
export function normaliseClaudeModelStore(raw: unknown): ClaudeModelStore {
  if (!checkIsRecord(raw)) return { accounts: {}, seen: [] };
  const accounts = Object.entries(checkIsRecord(raw.accounts) ? raw.accounts : {}).flatMap(([account, entry]): Array<[string, ClaudeAccountModels]> => {
    if (!checkIsRecord(entry)) return [];
    const [refused, answered] = [readRefusals(entry.refused), readIds(entry.answered)];
    return [[account, {
      claudeCodeVersion: typeof entry.claudeCodeVersion === 'string' ? entry.claudeCodeVersion : null,
      isOtherProvider: entry.isOtherProvider === true,
      versions: readVersions(entry.versions),
      ...(Object.keys(refused).length === 0 ? {} : { refused }),
      ...(answered.length === 0 ? {} : { answered }),
    }]];
  });
  return { accounts: Object.fromEntries(accounts), seen: readIds(raw.seen) };
}
