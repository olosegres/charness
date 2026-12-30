/**
 * @description The views of the Claude profiles as the screens, the ranking and the report read them: a profile's record
 * (usage, marks, spend) plus the operator's credit figure (`utils/claudeApiCredit.ts`), and the credit fields of a report
 * entry that the bot's estimate fills for an API account.
 *
 * WHY this is not in `claudeUsage.ts`: that module is loaded by the connector guards, which run before any env file is read and
 * may load only their own small module set (`connectorGuards.test.ts`); the credit module reads a file and pulls its schema
 * library. The types stay in `claudeUsage.ts`; whatever needs the credit estimate lives here, imported by the bot and the CLI.
 */

import type { ClaudeProfileRecord } from '../state';
import { checkIsMainAccountOutOfReach } from './claudeAccountSettings';
import { checkIsClaudeProfileKnownUnusable, getClaudeProfileSignedIn, type ClaudeAuthRefusal } from './claudeAuthRefusal';
import { resolveClaudeProfileDir } from './claudeProfiles';
import { resolveClaudeProfileLabel } from './claudeProfileLabels';
import { checkIsClaudeApiCreditMarkCurrent, getClaudeApiCreditEstimate, type ClaudeApiCreditAnchor, type ClaudeApiCreditAnchors, type ClaudeApiCreditEstimate } from './claudeApiCredit';
import type { OwnChoice } from './stoppedWorkMove';
import { buildClaudeProfilesReport, type ClaudeLaunchChainScope, type ClaudeProfileReportEntry, type ClaudeProfilesReportOptions, type ClaudeProfilesReport, type ClaudeProfileUsageView } from './claudeUsage';

/** @description One profile's view: its record's usage, marks and spend, plus the operator's credit figure (what `/accounts` and `/limits` render). */
export function buildClaudeProfileUsageView(input: {
  dataDir: string;
  name: string;
  /** The profile's record; `undefined` for a name nothing was recorded for. */
  record: ClaudeProfileRecord | undefined;
  /** The operator's credit figure for it (`readClaudeApiCreditAnchors`); `undefined` = none given. */
  creditAnchor?: ClaudeApiCreditAnchor;
  /** Every record, for the name (`default`'s «Main» reads the others, `utils/claudeProfileLabels.ts`); absent = this record alone. */
  records?: Readonly<Record<string, ClaudeProfileRecord>>;
}): ClaudeProfileUsageView {
  const { name, record, creditAnchor } = input;
  return {
    name,
    label: resolveClaudeProfileLabel(name, input.records ?? (record ? { [name]: record } : {})),
    configDir: resolveClaudeProfileDir(input.dataDir, name),
    // A refusal by the CLI counts as signed out until the account is signed in again (`utils/claudeAuthRefusal.ts`).
    loggedIn: getClaudeProfileSignedIn(record),
    ...(record?.authRefusal ? { authRefusal: record.authRefusal } : {}),
    email: record?.email ?? null,
    subscriptionType: record?.subscriptionType ?? null,
    usage: record?.usage,
    limitedUntil: record?.limitedUntil ?? null,
    ...(record?.agentHoldUntil ? { agentHoldUntil: record.agentHoldUntil } : {}),
    billing: record?.billing ?? null,
    // A figure the operator gave after the refusal ends the mark (the bot clears the stored one when it reads the figures; a
    // reader of `state.json` alone, the command line, must see the same).
    creditExhaustedAt: record?.creditExhaustedAt && (!creditAnchor || checkIsClaudeApiCreditMarkCurrent(record.creditExhaustedAt, creditAnchor.anchoredAt)) ? record.creditExhaustedAt : null,
    ...(record?.creditUnconfirmedSince && (!creditAnchor || checkIsClaudeApiCreditMarkCurrent(record.creditUnconfirmedSince, creditAnchor.anchoredAt)) ? { creditUnconfirmedSince: record.creditUnconfirmedSince } : {}),
    ...(record?.apiSpend ? { apiSpend: record.apiSpend } : {}),
    ...(creditAnchor ? { creditAnchor } : {}),
    ...(record?.creditSpend ? { creditSpend: record.creditSpend } : {}),
    ...(record?.creditRenewedAt ? { creditRenewedAt: record.creditRenewedAt } : {}),
  };
}

/**
 * @description The ranking's view of every profile off the registry: `default` (its hidden record, when the
 * bot has written one) first, then the added profiles in creation order. Shared by the bot (live state) and
 * the CLI (`state.json` read directly).
 */
export function buildClaudeProfileUsageViews(input: {
  dataDir: string;
  /** Every record, the hidden `default` one included (`StateStore.getClaudeProfileInfo` / the raw file). */
  records: Readonly<Record<string, ClaudeProfileRecord>>;
  /** The operator's credit figures by profile name (`readClaudeApiCreditAnchors`); none = none given. */
  creditAnchors?: ClaudeApiCreditAnchors;
}): ClaudeProfileUsageView[] {
  // A `default` the operator signed out through /accounts stays out of every ranking until it is signed in again.
  const isDefaultRemoved = input.records.default?.isRemoved === true;
  const toView = (name: string, record: ClaudeProfileRecord | undefined): ClaudeProfileUsageView =>
    buildClaudeProfileUsageView({ dataDir: input.dataDir, name, record, creditAnchor: input.creditAnchors?.[name], records: input.records });
  const added = Object.entries(input.records)
    .filter(([name]) => name !== 'default')
    .sort(([, a], [, b]) => a.createdAt.localeCompare(b.createdAt));
  return [...(isDefaultRemoved ? [] : [toView('default', input.records.default)]), ...added.map(([name, record]) => toView(name, record))];
}

/**
 * @description The views an agent's ask is ranked on: the main account counts as signed out when the agent's workers would find no sign-in
 * there ({@link checkIsMainAccountOutOfReach}). `asker` is the folder of the named account the agent runs on and the one it works in.
 */
export function getClaudeViewsForAsker(views: readonly ClaudeProfileUsageView[], asker: { askerConfigDir: string | null; workDir: string | null }): readonly ClaudeProfileUsageView[] {
  if (!checkIsMainAccountOutOfReach(asker)) return views;
  return views.map((view) => (view.configDir === null && view.loggedIn !== false ? { ...view, loggedIn: false, isSignInOutOfReach: true } : view));
}

/**
 * @description The account a conversation goes to instead of `currentProfile` (one it cannot run on): the account `claude_profiles`
 * recommends for a session leaving it — the same launch pick (`getClaudeLaunchPick` through `buildClaudeProfilesCreditReport`): only
 * the accounts the `/limits` list holds with an enabled rung once it names any Claude account (`chainScope`), an API-credit account of
 * it first, then the usable subscription whose weekly window resets soonest. An agents-only hold (`agentHoldUntil`) is not read: a
 * conversation is not an agent's worker. `null` when no other account is usable.
 */
export function pickClaudeProfileInstead(input: {
  views: readonly ClaudeProfileUsageView[];
  currentProfile: string | null;
  model: string | null;
  nowMs: number;
  chainScope: ClaudeLaunchChainScope | null;
}): string | null {
  const views = input.views.map((view): ClaudeProfileUsageView => ({ ...view, agentHoldUntil: null }));
  const { recommended } = buildClaudeProfilesCreditReport(views, input.model, input.nowMs, { currentProfile: input.currentProfile, chainScope: input.chainScope });
  return recommended === input.currentProfile ? null : recommended;
}


/** What a pick of the account a conversation runs on needs besides the profiles: its model, the clock and the `/limits` list's word. */
interface ClaudeConversationPickContext {
  views: readonly ClaudeProfileUsageView[];
  model: string | null;
  nowMs: number;
  chainScope: ClaudeLaunchChainScope | null;
}

/**
 * @description The account a conversation's next Claude process starts on (a start, a resume, an account switch): `resolved` — its
 * own pick, else General's, else `default` — unless that account is known not to work (`checkIsClaudeProfileKnownUnusable`: not
 * signed in by its last probe, or refused by the CLI since); then {@link pickClaudeProfileInstead}, or `resolved` all the same when
 * no other account is usable (the turn then fails and is surfaced as before). `isMoved`: the conversation leaves `resolved`.
 */
export function resolveClaudeProfileForLaunch(input: ClaudeConversationPickContext & {
  resolved: string;
  /** The record of `resolved` (`undefined` when nothing was recorded for it). */
  record: Pick<ClaudeProfileRecord, 'loggedIn' | 'authRefusal'> | undefined;
}): { name: string; isMoved: boolean } {
  if (!checkIsClaudeProfileKnownUnusable(input.record)) return { name: input.resolved, isMoved: false };
  const instead = pickClaudeProfileInstead({ ...input, currentProfile: input.resolved });
  return instead === null ? { name: input.resolved, isMoved: false } : { name: instead, isMoved: true };
}

/**
 * @description What the CLI's refusal of the account a conversation runs on leads to: `isMarked` — the account is to be marked
 * refused (`refused` names a Claude account, and the error is not one replayed from before the boot: the login may have been fixed
 * since); `to` — the account the conversation moves to, {@link pickClaudeProfileInstead} read as if the mark were already there;
 * `null` = nowhere (the logged-out notice, as before); `ownChoices` — that account and the ones the pick would name after it, best first.
 */
export function planClaudeAuthRefusalMove(input: ClaudeConversationPickContext & {
  /** The Claude account the conversation runs on; `null` for any other backend. */
  refused: string | null;
  refusal: ClaudeAuthRefusal;
  isReplayed: boolean;
}): { isMarked: boolean; to: string | null; ownChoices: OwnChoice[] } {
  const { refused } = input;
  if (refused === null || input.isReplayed) return { isMarked: false, to: null, ownChoices: [] };
  const views = input.views.map((view): ClaudeProfileUsageView => (view.name === refused ? { ...view, loggedIn: false, authRefusal: input.refusal } : view));
  const names: string[] = [];
  const pickNext = (): string | null => pickClaudeProfileInstead({ ...input, views: views.filter((view) => !names.includes(view.name)), currentProfile: refused });
  for (let next = pickNext(); next !== null; next = pickNext()) names.push(next);
  const ownChoices = names.map((name): OwnChoice => ({
    to: { backend: 'claude', profile: name, model: null },
    isPaidPerRequest: views.some((view) => view.name === name && view.billing === 'api'),
  }));
  return { isMarked: true, to: names[0] ?? null, ownChoices };
}

/** What the bot can tell of an API account's credit now; `null` for any other account and when it knows nothing worth a line. */
function getClaudeProfileCreditEstimate(profile: ClaudeProfileUsageView, nowMs: number): ClaudeApiCreditEstimate | null {
  return profile.billing === 'api'
    ? getClaudeApiCreditEstimate({
      anchor: profile.creditAnchor,
      renewedAt: profile.creditRenewedAt,
      spend: profile.creditSpend,
      apiSpend: profile.apiSpend,
      creditExhaustedAt: profile.creditExhaustedAt,
      creditUnconfirmedSince: profile.creditUnconfirmedSince,
      nowMs,
    })
    : null;
}

/** The credit fields of a report entry: the bot's estimate for an API account, empty for any other. */
function getClaudeProfileReportCredit(profile: ClaudeProfileUsageView, nowMs: number): Pick<ClaudeProfileReportEntry, 'spentUsd' | 'remainingEstimateUsd' | 'expiresOn' | 'probablyUsedUp' | 'renewedAt'> {
  const estimate = getClaudeProfileCreditEstimate(profile, nowMs);
  return {
    // Nothing counted yet (no figure, no renewal, no turn) is no count, not a count of zero.
    spentUsd: estimate && estimate.basis !== 'none' ? estimate.spentUsd : null,
    remainingEstimateUsd: estimate?.leftUsd ?? null,
    expiresOn: estimate?.expiresOn ?? null,
    // From the refusal itself, not from the line: an expired credit with a pending refusal is still refused.
    probablyUsedUp: estimate?.isProbablyUsedUp ?? false,
    renewedAt: estimate?.renewedAt ?? null,
  };
}

/**
 * @description The API accounts whose credit has run out by the operator's own expiry day (`status: 'expired'`): the launch pick leaves
 * them out of its API-first step — the report would show `remainingEstimateUsd: 0` next to them — and the wake queue and a person's
 * start leave them out of the accounts a conversation may move to (`accountLoad/wakeAdmission.ts` `getWakeMoveOrder`). `claudeUsage.ts`
 * cannot load the credit module, so this is worked out here and handed to the pick.
 */
export function listExpiredApiProfileNames(views: readonly ClaudeProfileUsageView[], nowMs: number): Set<string> {
  return new Set(views.filter((view) => getClaudeProfileCreditEstimate(view, nowMs)?.status === 'expired').map((view) => view.name));
}

/**
 * @description `report` with the credit fields of every API account filled from its view (`views`, as the report was built from
 * them): `buildClaudeProfilesReport` leaves them empty. Entries keep their order; an entry without a view keeps its empty fields.
 */
export function addClaudeApiCreditToReport(report: ClaudeProfilesReport, views: readonly ClaudeProfileUsageView[], nowMs: number): ClaudeProfilesReport {
  return {
    ...report,
    profiles: report.profiles.map((entry): ClaudeProfileReportEntry => {
      const view = views.find((candidate) => candidate.name === entry.name);
      return view === undefined ? entry : { ...entry, ...getClaudeProfileReportCredit(view, nowMs) };
    }),
  };
}

/**
 * @description THE report an agent, the CLI or any other reader of the credit gets: {@link buildClaudeProfilesReport} (the
 * launch pick, the windows) with the credit fields of the API accounts filled from their views. `claude_profiles` (the bot) and
 * `charness claude-profiles` (the CLI) both call exactly this, so the CLI's end-to-end run proves the code the MCP tool runs —
 * never assemble "build + fill" by hand at a call site.
 */
export function buildClaudeProfilesCreditReport(
  views: readonly ClaudeProfileUsageView[],
  model: string | null,
  nowMs: number,
  options: ClaudeProfilesReportOptions = {},
): ClaudeProfilesReport {
  const expiredApiNames = listExpiredApiProfileNames(views, nowMs);
  return addClaudeApiCreditToReport(buildClaudeProfilesReport(views, model, nowMs, { ...options, expiredApiNames }), views, nowMs);
}
