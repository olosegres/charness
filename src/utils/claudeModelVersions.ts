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

/** What is kept of an account: its last start, and the models it was refused. */
export interface ClaudeAccountModels extends ClaudeHandshakeModels {
  /** As they were asked for, short names and a gateway's own among them. */
  refused?: string[];
  /** The stamp of the login they were refused to (`readClaudeLoginStamp`); absent when it could not be read. */
  refusedLogin?: string;
}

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
  const { refused, refusedLogin } = known ?? {};
  return { accounts: { ...store.accounts, [account]: { ...started, ...(refused === undefined ? {} : { refused }), ...(refusedLogin === undefined ? {} : { refusedLogin }) } }, seen };
}

/**
 * @description The store after `reportedModel` answered on `account`, asked for as `launchedModel`: offered from now on, also where it was
 * refused before. The id another provider answers under is its own, no version to offer elsewhere.
 */
export function getStoreAfterClaudeModelAnswer(store: ClaudeModelStore, account: string, reportedModel: string, launchedModel: string | null = null): ClaudeModelStore {
  const known = store.accounts[account];
  const seen = known?.isOtherProvider === true ? store.seen : getSeenWith(store.seen, [reportedModel]);
  const refused = known?.refused?.filter((model) => model !== launchedModel && !checkIsSameClaudeModel(model, reportedModel));
  if (known === undefined || refused?.length === known.refused?.length) return seen === store.seen ? store : { ...store, seen };
  return { accounts: { ...store.accounts, [account]: { ...known, refused } }, seen };
}

function getAccountWithoutRefusals({ claudeCodeVersion, isOtherProvider, versions }: ClaudeAccountModels): ClaudeAccountModels {
  return { claudeCodeVersion, isOtherProvider, versions };
}

/**
 * @description The store after `account`, signed in with `login`, was refused `model`: its list leaves the version out, and General's model
 * is passed over there (`StateStore.getClaudeModelForAllOn`), until it answers, a person picks it for all topics, or the login changes.
 */
export function getStoreAfterClaudeModelRefusal(store: ClaudeModelStore, account: string, model: string, login: string | null): ClaudeModelStore {
  const { accounts, seen } = getStoreOfClaudeLogin(store, account, login);
  const known = accounts[account] ?? { claudeCodeVersion: null, isOtherProvider: false, versions: {} };
  const refused = known.refused ?? [];
  if (refused.includes(model)) return store;
  return { accounts: { ...accounts, [account]: { ...known, refused: [...refused, model], ...(login === null ? {} : { refusedLogin: login }) } }, seen };
}

/** @description The store as it holds for `login` on `account`: another login may have models the one before was refused. `null`: not readable, no news. */
export function getStoreOfClaudeLogin(store: ClaudeModelStore, account: string, login: string | null): ClaudeModelStore {
  const known = store.accounts[account];
  if (known?.refused === undefined || login === null || known.refusedLogin === login) return store;
  return { ...store, accounts: { ...store.accounts, [account]: getAccountWithoutRefusals(known) } };
}

/** @description The store after a person picked `model` for all topics: every account tries it (again). */
export function getStoreAfterClaudeModelPickForAll(store: ClaudeModelStore, model: string): ClaudeModelStore {
  const accounts = Object.entries(store.accounts).map(([account, known]): [string, ClaudeAccountModels] =>
    [account, known.refused?.includes(model) ? { ...known, refused: known.refused.filter((refused) => refused !== model) } : known]);
  return { ...store, accounts: Object.fromEntries(accounts) };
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
 * prints it; an updated one may have moved the short names on, so what the one before said is no longer shown.
 */
export function buildClaudeModelsView(store: ClaudeModelStore, account: string, installed: InstalledClaudeCode): ClaudeModelsView {
  const known = store.accounts[account];
  if (known?.isOtherProvider === true) return { versions: {}, exactModels: [] };
  const refused = known?.refused ?? [];
  const exactModels = getSeenWith([...builtInModelIds], store.seen).filter((model) => !checkIsListed(refused, model)).sort(compareModels);
  return { versions: known === undefined || checkIsUpdatedSince(known.claudeCodeVersion, installed) ? {} : known.versions, exactModels };
}

/** @description «Fable 5.2 · Opus 5.6 · …»: what the short names stand for, in one line; `null` when none is known. */
export function formatClaudeVersionsNow(versions: ClaudeModelVersions): string | null {
  const names = claudeModelAliases.flatMap((alias) => (versions[alias] === undefined ? [] : [formatClaudeModelName(versions[alias])]));
  return names.length === 0 ? null : names.join(' · ');
}

function readIds(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
}

/** @description The store as `state.json` may hold it: a broken entry is dropped, never thrown on. */
export function normaliseClaudeModelStore(raw: unknown): ClaudeModelStore {
  if (!checkIsRecord(raw)) return { accounts: {}, seen: [] };
  const accounts = Object.entries(checkIsRecord(raw.accounts) ? raw.accounts : {}).flatMap(([account, entry]): Array<[string, ClaudeAccountModels]> => {
    if (!checkIsRecord(entry)) return [];
    const refused = readIds(entry.refused);
    return [[account, {
      claudeCodeVersion: typeof entry.claudeCodeVersion === 'string' ? entry.claudeCodeVersion : null,
      isOtherProvider: entry.isOtherProvider === true,
      versions: readVersions(entry.versions),
      ...(refused.length === 0 ? {} : { refused }),
      ...(refused.length > 0 && typeof entry.refusedLogin === 'string' ? { refusedLogin: entry.refusedLogin } : {}),
    }]];
  });
  return { accounts: Object.fromEntries(accounts), seen: readIds(raw.seen) };
}
