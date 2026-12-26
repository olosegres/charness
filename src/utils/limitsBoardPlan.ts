/**
 * @description The `/limits` switch board in two pure pieces:
 *
 *   - the ROWS — one per Claude account (in `/accounts` order), then one per OpenCode ACCOUNT ({@link listLimitsBoardOpenCodeAccounts}:
 *     each provider's store login, then its named logins, in OpenCode's provider order — the `/accounts` order), each labelled
 *     `[✓ ]<program> · <account>` (a Claude account by its display name, `utils/claudeProfileLabels.ts`; an OpenCode account as `/accounts`
 *     names it, `[ · <provider id>]` when the name differs) and nothing else: the buttons carry no usage,
 *     no reset and no model (the figures do not fit a phone's button) — only an account billed to API credits ends in
 *     ` 💳` (a tap on it spends money). The `✓` marks the active row only — where the
 *     topic runs now; in General one per program: the Claude and the OpenCode account for all topics. An account that CANNOT WORK and that a sign-in mends (signed out, its
 *     login expired, refused by the API) stays on the board as a row that is no switch target — `🔑 <program> · <account>`: a tap
 *     signs it in again (the 🔑 of `/accounts`), it never moves a topic; one its organization turned off has no row (a sign-in does not mend it).
 *     A named OpenCode login without its sign-in is such a row too (`🔑 OpenCode · <name> · <provider>`); a topic may run on one, whose ✓
 *     stands ahead of the 🔑.
 *   - the USAGE BLOCK of the message above them — `Usage (% used)` and one entry per signed-in Claude account that has
 *     a figure or a limit (an account billed to API credits always: `console — 💳 API · pay per use`), a line by WHY for one that cannot
 *     work — `<name> — 🔑 not signed in`, `🔑 sign-in expired`, `🔑 refused by the API (401/403)`, `🚫 its organization turned it off` —, then per
 *     OpenCode account that reports usage (every ChatGPT login: `Second (ChatGPT) — ⏱ 5h …`) or is a named login nobody is signed in to
 *     (`Second — 🔑 not signed in`), each
 *     `<name> — <first usage line>` in exactly the wording `/accounts` prints under a row
 *     (`formatClaudeProfileUsageLines`, the one renderer both screens share); the heading and the entries one blank line apart.
 *
 * Pure: the clock, the zone, the localised program names and the state's figures come from the caller, so every rule
 * is unit-tested. The screen is `connectors/telegram/commands/limitsBoard.ts`.
 */

import { t } from '../i18n';
import { checkIsClaudeUsabilityMendedBySignIn, getClaudeProfileUsability, type ClaudeProfileUsability } from './claudeAuthRefusal';
import { shortenClaudeProfileLabel } from './claudeProfileLabels';
import { formatClaudeProfileUsageLines } from './claudeProfileUsageLines';
import { formatOpenCodeAccountButtonName } from './accountsScreenPlan';
import type { ClaudeUsageSnapshot } from './claudeUsage';
import {
  getRunningModelOfAccount,
  listOpenCodeProviders,
  type FallbackChainEntry,
  type FallbackDetection,
} from './fallbackChain';
import { compareOpenCodeAccounts, getOpenCodeAccountKey, openCodeStoreAccountId } from './openCodeProfiles';
import { chatGptProviderId } from './openCodeUsage';

const activeMark = '✓ ';
/** Before the label of an account's sign-in row, and before the words of an account a sign-in mends: its tap signs the account in again, like the 🔑 of `/accounts`. */
const signInMark = '🔑 ';
/** Before the words of an account no sign-in mends (its organization turned Claude subscription use off). */
const blockedMark = '🚫 ';
/** The words after an unusable account's name in the usage block, by why it cannot work (`account.row.loggedOut` is `/accounts`' own «not signed in»). */
const unusableMarkKeys: Readonly<Record<Exclude<ClaudeProfileUsability, 'usable'>, string>> = {
  notSignedIn: 'account.row.loggedOut',
  signedOut: 'limits.signedOutMark',
  rejected: 'limits.rejectedMark',
  orgDisabled: 'limits.orgDisabledMark',
};

/** `<mark> <why>` — what the usage block (and `/status`'s account line) says of an account that cannot work. */
export function formatUnusableMark(usability: Exclude<ClaudeProfileUsability, 'usable'>): string {
  return `${checkIsClaudeUsabilityMendedBySignIn(usability) ? signInMark : blockedMark}${t(unusableMarkKeys[usability])}`;
}
/** The ChatGPT subscription's name beside its provider id in the usage block: `openai (ChatGPT)`. */
const chatGptBrandName = 'ChatGPT';

export interface LimitsBoardRow {
  /**
   * `claudeSignIn` / `openCodeSignIn`: an account that cannot work and that a sign-in mends — its tap starts the sign-in, it is never a
   * switch target.
   */
  kind: 'claude' | 'claudeSignIn' | 'opencode' | 'openCodeSignIn';
  /** The Claude account's fixed id, or the OpenCode account's provider id — what a tap acts on. */
  id: string;
  /** An OpenCode named login's id; absent for the store login and for Claude rows. */
  account?: string;
  /** What the row is called: a Claude account's display name (`utils/claudeProfileLabels.ts`), an OpenCode account's name. */
  name: string;
  label: string;
  /** The topic runs on this account (in General: this is the Claude account for all topics). */
  isActive: boolean;
}

/** An OpenCode account as the board lists it: its provider, its named login (absent = the store login), its name, whether it can work. */
export interface LimitsBoardOpenCodeAccount {
  provider: string;
  account?: string;
  label: string;
  isSignedIn: boolean;
  /**
   * Whether it offers a model a pick could move to: a store provider always (it is listed for its models); a named login whose catalog
   * could not be read offers none — the rows and the ➕ Add step skip it while signed in, its usage still has its entry.
   */
  hasModels: boolean;
}

/** What an OpenCode account is called (its named login's name, or the name kept for the provider's store login, else the provider id). */
export type OpenCodeAccountLabelReader = (account: { provider: string; account?: string }) => string;

export interface LimitsBoardInput {
  detection: FallbackDetection;
  /** Where the topic runs; in General the Claude account for all topics (no model); `null` for no agent / an unknown OpenCode model. */
  current: FallbackChainEntry | null;
  /** In General, the OpenCode account and model for all topics, which carries a ✓ of its own; absent in a topic. */
  generalOpenCode?: FallbackChainEntry | null;
  /** The named OpenCode login the topic runs on (in General: the one for all topics), also when no model of it is known. */
  openCodeLogin?: string;
  /** The localised program names (`Claude` / `OpenCode`). */
  words: { claude: string; openCode: string };
  getOpenCodeAccountLabel: OpenCodeAccountLabelReader;
  /** A provider's display name (the catalog's), which orders providers outside OpenCode's featured ones as `/accounts` does; its id when absent. */
  getOpenCodeProviderName?: (provider: string) => string;
}

/**
 * @description The OpenCode accounts the board offers, in the `/accounts` order (OpenCode's provider order; within a provider the store
 * login first, then the named logins by name): each provider the store serves models of, and every named login the detection knows.
 */
export function listLimitsBoardOpenCodeAccounts(
  detection: FallbackDetection,
  getLabel: OpenCodeAccountLabelReader,
  getProviderName: (provider: string) => string = (provider) => provider,
): LimitsBoardOpenCodeAccount[] {
  const store = listOpenCodeProviders(detection.openCodeModels).map((provider): LimitsBoardOpenCodeAccount => ({ provider, label: getLabel({ provider }), isSignedIn: true, hasModels: true }));
  const named = (detection.openCodeAccounts ?? []).map((login): LimitsBoardOpenCodeAccount => ({
    provider: login.provider,
    account: login.id,
    label: getLabel({ provider: login.provider, account: login.id }),
    isSignedIn: login.isSignedIn,
    hasModels: login.models.length > 0,
  }));
  const orderOf = (entry: LimitsBoardOpenCodeAccount) => ({ provider: entry.provider, providerName: getProviderName(entry.provider), isNamed: entry.account !== undefined, label: entry.label, id: entry.account ?? '' });
  return [...store, ...named].sort((a, b) => compareOpenCodeAccounts(orderOf(a), orderOf(b)));
}

/** The mark after an account billed to API credits: every request on it costs money. */
const meteredMark = ' 💳';

/** A row: its label is `[✓ ][🔑 ]<program> · <name>[ 💳]`, an account's name cut to fit a phone (the message above shows it whole). */
function buildRow(row: Omit<LimitsBoardRow, 'label'> & { program: string; isMetered?: boolean }): LimitsBoardRow {
  const { program, isMetered, ...rest } = row;
  const isSignInRow = row.kind === 'claudeSignIn' || row.kind === 'openCodeSignIn';
  const mark = `${row.isActive ? activeMark : ''}${isSignInRow ? signInMark : ''}`;
  const name = row.kind === 'opencode' || row.kind === 'openCodeSignIn'
    ? formatOpenCodeAccountButtonName({ label: row.name, provider: row.id })
    : shortenClaudeProfileLabel(row.name);
  return { ...rest, label: `${mark}${program} · ${name}${isMetered ? meteredMark : ''}` };
}

/**
 * @description The board's rows: the Claude accounts — one that cannot work as a sign-in row where a sign-in mends it (signed out, expired,
 * refused by the API), and none where it does not (its organization turned Claude subscription use off: the usage block says so) —, then
 * connected OpenCode providers.
 */
export function buildLimitsBoardRows(input: LimitsBoardInput): LimitsBoardRow[] {
  const rows: LimitsBoardRow[] = [];
  const { current } = input;
  for (const profile of input.detection.claudeProfiles) {
    const usability = getClaudeProfileUsability(profile);
    if (usability !== 'usable') {
      if (checkIsClaudeUsabilityMendedBySignIn(usability)) rows.push(buildRow({ kind: 'claudeSignIn', id: profile.name, name: profile.label ?? profile.name, program: input.words.claude, isActive: false }));
      continue;
    }
    rows.push(buildRow({
      kind: 'claude',
      id: profile.name,
      name: profile.label ?? profile.name,
      program: input.words.claude,
      isActive: current?.backend === 'claude' && current.profile === profile.name,
      isMetered: profile.billing === 'api',
    }));
  }
  for (const account of listLimitsBoardOpenCodeAccounts(input.detection, input.getOpenCodeAccountLabel, input.getOpenCodeProviderName)) {
    // A signed-in login that offers no model (its catalog could not be read) has nothing a pick could move to: no row. A signed-out one
    // stays, as its sign-in.
    if (account.isSignedIn && !account.hasModels) continue;
    rows.push(buildRow({
      kind: account.isSignedIn ? 'opencode' : 'openCodeSignIn',
      id: account.provider,
      ...(account.account === undefined ? {} : { account: account.account }),
      name: account.label,
      program: input.words.openCode,
      isActive: account.isSignedIn
        ? getRunningModelOfAccount(input.generalOpenCode ?? current, account.provider, account.account) !== null
        : account.account !== undefined && account.account === input.openCodeLogin,
    }));
  }
  return rows;
}

export interface LimitsUsageBlockInput {
  detection: FallbackDetection;
  getOpenCodeAccountLabel: OpenCodeAccountLabelReader;
  getOpenCodeProviderName?: (provider: string) => string;
  /** What the pollers recorded for an OpenCode account (a ChatGPT subscription's windows); `undefined` for none. */
  getOpenCodeAccountUsage: (account: { provider: string; account?: string }) => ClaudeUsageSnapshot | undefined;
  nowMs: number;
  /** The instance zone the reset instants are shown in. */
  timezone: string;
  /**
   * S3: a Claude account's places in use under the per-account cap, and how many of the bot's wakes wait for it (`accountLoad/`); `null`
   * (or absent) while no cap is set — no line then.
   */
  getAccountPlaces?: (account: string) => { inUse: number; max: number; waitingWakes: number } | null;
}

/** @description The line under a Claude account's usage while a per-account cap is set: `▸ in use 2 of 3[ · waiting wakes 1]`. */
export function formatAccountPlacesLine(places: { inUse: number; max: number; waitingWakes: number }): string {
  const waiting = places.waitingWakes > 0 ? ` · ${t('limits.waitingWakes', { count: places.waitingWakes })}` : '';
  return `  ${t('limits.placesLine', { inUse: places.inUse, max: places.max })}${waiting}`;
}

/**
 * One usage line group: `<name> — <first line>` and the lines that hang under it (the limit mark after the windows), the
 * way `/accounts` words them. `null` when the source has nothing to show (never polled and not limited).
 */
function formatUsageEntry(name: string, usageLines: readonly string[]): string | null {
  const [first, ...rest] = usageLines;
  if (first === undefined) return null;
  return [`${name} — ${first.trimStart()}`, ...rest].join('\n');
}

/** A ChatGPT login carries the brand and, when known, its plan. */
function formatUsageAccountName(account: LimitsBoardOpenCodeAccount, plans: FallbackDetection['openCodePlans']): string {
  if (account.provider !== chatGptProviderId) return account.label;
  const plan = plans?.get(getOpenCodeAccountKey({ id: account.account ?? openCodeStoreAccountId, provider: account.provider }));
  return `${account.label} (${chatGptBrandName}${plan ? ` ${plan}` : ''})`;
}

/**
 * @description The usage block of the `/limits` message: the heading and the entries, one blank line apart — Claude accounts in
 * `/accounts` order (one that cannot work says why, `<name> — 🔑 sign-in expired`, whatever it was last polled at), then the OpenCode
 * accounts with a recorded usage in the board's order (every ChatGPT login its own entry), and the named logins nobody is signed in to. A signed-in account never polled
 * and not limited, and an account without usage, have no entry; with no entry at all there is no block (`''`, no heading).
 */
export function formatLimitsUsageBlock(input: LimitsUsageBlockInput): string {
  const entries: string[] = [];
  for (const profile of input.detection.claudeProfiles) {
    const usability = getClaudeProfileUsability(profile);
    const name = profile.label ?? profile.name;
    if (usability !== 'usable') {
      entries.push(`${name} — ${formatUnusableMark(usability)}`);
      continue;
    }
    const places = input.getAccountPlaces?.(profile.name) ?? null;
    const usageLines = [...formatClaudeProfileUsageLines(profile, input.timezone, input.nowMs), ...(places === null ? [] : [formatAccountPlacesLine(places)])];
    // An account billed to API credits has no windows: its entry says how it pays, the used-up mark hangs under it.
    const entry = formatUsageEntry(name, profile.billing === 'api' ? [t('account.kind.api'), ...usageLines] : usageLines);
    if (entry !== null) entries.push(entry);
  }
  for (const account of listLimitsBoardOpenCodeAccounts(input.detection, input.getOpenCodeAccountLabel, input.getOpenCodeProviderName)) {
    if (!account.isSignedIn) {
      entries.push(`${account.label} — ${formatUnusableMark('notSignedIn')}`);
      continue;
    }
    const usage = input.getOpenCodeAccountUsage(account);
    if (usage === undefined) continue;
    const entry = formatUsageEntry(formatUsageAccountName(account, input.detection.openCodePlans), formatClaudeProfileUsageLines({ usage }, input.timezone, input.nowMs));
    if (entry !== null) entries.push(entry);
  }
  return entries.length === 0 ? '' : [t('limits.usageHeading'), ...entries].join('\n\n');
}
