/**
 * @description What the `claude_profiles` MCP tool answers an agent, as text: short by default, in the spirit of the operator's
 * `/limits` — the verdict it acts on first, then one line per account. The full report (every field, as JSON) only on request
 * (`verbose`). An agent asks before EVERY worker launch, so the answer is also remembered per conversation: while nothing that moves
 * a pick changed since the last full answer it saw ({@link buildClaudeProfilesAnswerFingerprint}), the answer is the fresh verdict and
 * one line saying the list stands ({@link createClaudeProfilesAnswerMemo}).
 *
 * Everything here is pure except the memo's in-memory map; the clock is the caller's.
 */

import { claudeSettingsFlag } from './claudeApiKeyHelper';
import { formatUsd } from './claudeApiSpend';
import {
  claudeChainExclusionWords,
  checkIsClaudeSessionPastLaunchCeiling,
  checkIsPlaceCountFull,
  claudeSignInOutOfReachWords,
  claudeUsageNoWindowStep,
  describeClaudeChainExclusions,
  describeClaudeLaunchOutcome,
  formatClaudeUnsetEnv,
  describeClaudeResumeHandOver,
  formatClaudeUsageBucket,
  getClaudeUsagePercentAsOf,
  getClaudeUsagePercentStep,
  type ClaudeProfileReportEntry,
  type ClaudeProfilesReport,
  type ClaudeUsageBucket,
  type ClaudeUsageBucketKind,
  type ClaudeUsageSnapshot,
} from './claudeUsage';
import { quoteShellWord } from '../remoteRun/ssh';
import { getUsedUpWorkerProvider, type OpenCodeWorkerAccount } from './openCodeProfiles';
import { chatGptProviderId } from './openCodeUsage';
import { shellSingleQuote } from './tmuxExec';
import { describeWorkerRoleVerdict, launchOnClaudeFallback, noOpenCodeWorkersWords } from './workerRoles';
import { parseOpenCodeModelLabel } from './fallbackChain';

// ── the verdict ──

/**
 * How to start a process on the account `name`, the picked one: what it leaves out of its environment and its `CLAUDE_CONFIG_DIR`, to be
 * pasted as it is (a folder with a space in its path is quoted); for the default profile the first alone, or «set nothing».
 */
export function describeClaudeProfileLaunch(report: Pick<ClaudeProfilesReport, 'profiles' | 'claudeUnsetEnv'>, name: string): string {
  const configDir = report.profiles.find((profile) => profile.name === name)?.configDir ?? null;
  const unsetEnv = formatClaudeUnsetEnv(report);
  if (configDir !== null) return `${unsetEnv === null ? '' : `${unsetEnv} `}CLAUDE_CONFIG_DIR=${quoteShellWord(configDir)}`;
  return unsetEnv === null ? 'default profile, set no CLAUDE_CONFIG_DIR' : `default profile, start it with ${unsetEnv}`;
}

/** The account part of the first line: the pick with how to launch it and why, a hand-over, or that nothing is usable and when something is. */
function buildClaudeAccountVerdict(report: ClaudeProfilesReport, currentProfile: string | null): string {
  // A worker that must not be resumed on another account: the hand-over leads.
  const handOver = describeClaudeResumeHandOver(report, currentProfile);
  if (handOver !== null) return handOver;
  const outcome = describeClaudeLaunchOutcome(report, currentProfile);
  const exclusions = describeClaudeChainExclusions(report);
  const notOffered = exclusions === null ? '' : ` [${exclusions}]`;
  if (report.recommended === null) return `${outcome}${notOffered}`;
  return `recommended: ${report.recommended} → ${describeClaudeProfileLaunch(report, report.recommended)} (${outcome})${notOffered}`;
}

/** @description Why no account of the provider can take the OpenCode worker of this answer, for its first line; `null` when one can. */
export function describeUsedUpWorkerProvider(report: ClaudeProfilesReport): string | null {
  const usedUp = getUsedUpWorkerProvider(report);
  return usedUp === null ? null : `every signed-in account of \`${usedUp.provider}\` is at its limit, the first until ${usedUp.untilIso}`;
}

/** The first line of an OpenCode ask by `model`: its account comes from the OpenCode lines, none from the Claude ones; on OpenCode 2 there is none to take. */
function describeOpenCodeModelVerdict(openCodeModel: string, isWithoutWorkers: boolean, usedUpWords: string | null): string {
  if (isWithoutWorkers) return `OpenCode worker: ${noOpenCodeWorkersWords} → ${launchOnClaudeFallback}`;
  const provider = parseOpenCodeModelLabel(openCodeModel)?.providerId ?? openCodeModel;
  if (usedUpWords !== null) return `OpenCode worker: ${usedUpWords} → ${launchOnClaudeFallback}`;
  return `OpenCode worker: pick a signed-in account of \`${provider}\` from \`openCodeAccounts\` (no Claude account needed); never one marked ✗, and one whose usage reads \`?\` only when no other is left`;
}

/**
 * @description The first line of every `claude_profiles` answer: the asker's workers at their cap lead alone (`workersBusy`: nothing
 * launches, of either CLI); an OpenCode ask by `model` says where its account comes from; with a `role`, the role's launch leads
 * (`describeWorkerRoleVerdict`); then the account verdict — the pick and its `CLAUDE_CONFIG_DIR`, a hand-over, that every account is busy,
 * or that nothing is usable and which account frees up when.
 */
export function buildClaudeProfilesVerdict(report: ClaudeProfilesReport, currentProfile: string | null): string {
  if (report.pickReason === 'workersBusy') return describeClaudeLaunchOutcome(report, currentProfile);
  if (report.openCodeModel !== undefined) return describeOpenCodeModelVerdict(report.openCodeModel, report.isWithoutOpenCodeWorkers === true, describeUsedUpWorkerProvider(report));
  const accountVerdict = buildClaudeAccountVerdict(report, currentProfile);
  return report.worker === undefined ? accountVerdict : describeWorkerRoleVerdict(report.worker, accountVerdict, describeUsedUpWorkerProvider(report));
}

/** The launch environment line: what a worker launched off this answer carries besides its account. `null` when nothing launches off it. */
function formatWorkerEnvironmentLine(report: ClaudeProfilesReport): string | null {
  const environment = report.workerEnvironment;
  if (report.openCodeModel !== undefined && report.isWithoutOpenCodeWorkers === true) return null;
  if (environment === undefined || report.pickReason === 'workersBusy' || report.pickReason === 'accountsBusy' || report.resume?.verdict === 'handOver') return null;
  return `launch with: ${Object.entries(environment).map(([name, value]) => `${name}=${value}`).join(' ')} (beside the account's environment)`;
}

/** Whether the worker asked for starts on Claude here: a role that launches on OpenCode, or cannot run here (its account comes from a second call), does not. */
function checkIsClaudeWorker(report: ClaudeProfilesReport): boolean {
  return report.worker === undefined || (report.worker.cli === 'claude' && report.worker.unavailable === null);
}

/** Whether a Claude process is launched off this answer: an account is picked for one, and it is not a hand-over (the NEW worker asks again). */
function checkIsClaudeLaunchAnswer(report: ClaudeProfilesReport): boolean {
  return report.recommended !== null && report.openCodeModel === undefined && report.resume?.verdict !== 'handOver' && checkIsClaudeWorker(report);
}

/** @description The folder of the recommended account; `null` for the default one and when none is recommended. */
export function getRecommendedClaudeConfigDir(report: ClaudeProfilesReport): string | null {
  return report.profiles.find((profile) => profile.name === report.recommended)?.configDir ?? null;
}

/**
 * @description The settings the worker is started with, which keep it on the picked account's own sign-in whatever this machine sets
 * (`utils/claudeAccountSettings.ts`), quoted for a shell, with what they are for on a line of its own: the first one is pasted as it is.
 * None when the worker runs as the machine is set up and when no Claude process is launched off the answer.
 */
function formatClaudeAccountSettingsLines(report: ClaudeProfilesReport): string[] {
  if (report.claudeAccountSettings === undefined || !checkIsClaudeLaunchAnswer(report)) return [];
  return [
    `start it with: ${claudeSettingsFlag} ${shellSingleQuote(JSON.stringify(report.claudeAccountSettings))}`,
    '(these settings keep it on the account\'s own sign-in)',
  ];
}

/** @description What the command line says a worker is started with: what it leaves out of its environment (the tool's first line says that), then its settings. */
export function formatClaudeLaunchLines(report: ClaudeProfilesReport): string[] {
  const unsetEnv = checkIsClaudeLaunchAnswer(report) ? formatClaudeUnsetEnv(report) : null;
  return [...(unsetEnv === null ? [] : [`start it with: ${unsetEnv}`]), ...formatClaudeAccountSettingsLines(report)];
}

/** The asker's workers against the per-conversation cap; `null` without a cap or an asker. */
function formatWorkersLine(report: ClaudeProfilesReport): string | null {
  if (report.workersInUse === undefined || report.maxWorkersPerConversation === undefined) return null;
  return `your workers: ${report.workersInUse} of ${report.maxWorkersPerConversation} running or held`;
}

/** The second line of a resume whose worker goes on (a hand-over is the first line already). `null` for a new agent and a hand-over. */
function formatClaudeResumeLine(report: ClaudeProfilesReport): string | null {
  const advice = report.resume;
  if (advice?.verdict !== 'resume') return null;
  return advice.reason === 'stoppedByLimit'
    ? `resume: the SAME session at once under ${advice.profile}`
    : `resume: continue the session under ${advice.profile}`;
}

/** The verdict lines: the first line, the resume line when the call resumes a worker that goes on, what the launch carries, the asker's workers. */
function buildClaudeProfilesVerdictLines(report: ClaudeProfilesReport, currentProfile: string | null): string[] {
  const lines = [formatClaudeResumeLine(report), ...formatClaudeAccountSettingsLines(report), formatWorkerEnvironmentLine(report), formatWorkersLine(report)];
  return [buildClaudeProfilesVerdict(report, currentProfile), ...lines.filter((line): line is string => line !== null)];
}

// ── the account lines ──

/** The usage windows on one line — `5h 12% 🔄 in 2h · week 40% 🔄 in 2d 1h[ · Fable 3% …][ (stale)]` — or that none was read yet. */
export function formatClaudeUsageWindows(buckets: readonly ClaudeUsageBucket[], isStale: boolean, nowMs: number, options: { isUnknownOnceReset?: boolean } = {}): string {
  if (buckets.length === 0) return 'usage not read yet';
  const find = (kind: ClaudeUsageBucketKind) => buckets.find((bucket) => bucket.kind === kind) ?? null;
  const read = (kind: ClaudeUsageBucketKind) => formatClaudeUsageBucket(find(kind), nowMs, { ...options, fallbackBucket: kind === 'session' ? find('weekly_all') : null });
  return `${[
    `5h ${read('session')}`,
    `week ${read('weekly_all')}`,
    ...(find('weekly_scoped') === null ? [] : [`Fable ${read('weekly_scoped')}`]),
  ].join(' · ')}${isStale ? ' (stale)' : ''}`;
}

/**
 * @description The windows of an OpenCode account as {@link formatClaudeUsageWindows} words them, but one nobody could read since its reset
 * is `?`: such an account may be used on another machine, or its sign-in lost, and `0%` would send workers to it.
 */
export function formatOpenCodeUsageWindows(usage: ClaudeUsageSnapshot | null, nowMs: number): string {
  const isStale = usage?.isStale === true;
  return formatClaudeUsageWindows(usage?.buckets ?? [], isStale, nowMs, { isUnknownOnceReset: isStale });
}

/** The account a NEXT process goes to: a hand-over's new worker, else the pick. */
function getNextProcessProfile(report: ClaudeProfilesReport): string | null {
  return report.resume?.verdict === 'handOver' ? report.resume.profile : report.recommended;
}

/** Whether every place of the account is in use under the report's per-account cap. */
function checkIsEntryFull(entry: ClaudeProfileReportEntry, maxPerAccount: number | undefined): boolean {
  return checkIsPlaceCountFull(entry.placesInUse ?? 0, maxPerAccount);
}

/** Why an account cannot take a worker, in a few words; `null` when nothing but its figures (a full window) stops it, or it is usable. */
function describeClaudeAccountBlock(entry: ClaudeProfileReportEntry, nowMs: number): string | null {
  if (entry.authRefusal !== null) return 'sign-in refused';
  if (entry.loggedIn === false) return entry.isSignInOutOfReach ? claudeSignInOutOfReachWords : 'signed out';
  if (entry.chainExclusion !== null) return claudeChainExclusionWords[entry.chainExclusion];
  if (entry.limitedUntil !== null && Date.parse(entry.limitedUntil) > nowMs) return `limited until ${entry.limitedUntil}`;
  if (entry.creditExhaustedAt !== null || entry.probablyUsedUp) return 'credit used up';
  return null;
}

/** What an account billed to API credits shows: `API credit[ ≈ $61.20 left][ · expires 2026-12-31]`. */
function formatApiCreditWords(entry: ClaudeProfileReportEntry): string {
  const left = entry.remainingEstimateUsd === null ? '' : ` ≈ ${formatUsd(entry.remainingEstimateUsd)} left`;
  const expires = entry.expiresOn === null ? '' : ` · expires ${entry.expiresOn}`;
  return `API credit${left}${expires}`;
}

/**
 * @description One line per Claude account: `✓ console: API credit`, `• default «Main»: max · 5h 3% 🔄 in 2h · week 40% 🔄 in 2d 1h`,
 * `✗ work: limited until … · max · 5h 100% …` — the fixed id (what the agent records), the display name when it differs, why it cannot
 * take a worker, its billing and its windows (an API account: its credit). `✓` is where the next process goes.
 */
export function formatClaudeAccountLine(entry: ClaudeProfileReportEntry, pickedName: string | null, nowMs: number, maxPerAccount?: number): string {
  const isFull = checkIsEntryFull(entry, maxPerAccount);
  const marker = entry.name === pickedName ? '✓' : entry.isEligible && !isFull ? '•' : '✗';
  const label = entry.label === entry.name ? '' : ` «${entry.label}»`;
  const block = entry.isEligible ? (isFull ? 'full' : null) : describeClaudeAccountBlock(entry, nowMs);
  const places = entry.placesInUse === undefined || maxPerAccount === undefined ? '' : ` · in use ${entry.placesInUse} of ${maxPerAccount}`;
  const figures = entry.billing === 'api'
    ? formatApiCreditWords(entry)
    : entry.loggedIn === null && entry.buckets.length === 0
      ? 'not probed yet'
      : `${entry.subscriptionType ?? 'subscription'} · ${formatClaudeUsageWindows(entry.buckets, entry.isUsageStale, nowMs)}`;
  return `${marker} ${entry.name}${label}: ${block === null ? '' : `${block} · `}${figures}${places}`;
}

/**
 * @description A subscription sign-in of an OpenCode account: `ChatGPT team` for OpenAI's (with its plan when known), `Claude account
 * work, max` for a Claude Agent account (the same limits as that Claude account's), else `subscription`.
 */
export function describeOpenCodeSubscription(account: Pick<OpenCodeWorkerAccount, 'provider' | 'plan' | 'claudeAccount'>): string {
  if (account.claudeAccount !== undefined) return `Claude account ${[account.claudeAccount, account.plan].filter(Boolean).join(', ')}`;
  return account.provider === chatGptProviderId ? `ChatGPT ${account.plan ?? 'subscription'}` : 'subscription';
}

/** How an OpenCode account is signed in: `ChatGPT team`, `subscription`, `API key`, `enabled by OpenCode`. */
function describeOpenCodeSignIn(account: OpenCodeWorkerAccount): string {
  if (account.authKind === 'subscription') return describeOpenCodeSubscription(account);
  return account.authKind === 'apiKey' ? 'API key' : 'enabled by OpenCode';
}

/** The launch environment every listed account shares: OpenCode's own logins' data home, and the variables every account unsets. */
interface OpenCodeSharedEnv {
  /** The data home of OpenCode's own logins (`id: default`) when they all share one; `null` when there is none. */
  dataHome: string | null;
  unsetEnv: string[];
}

function getOpenCodeSharedEnv(accounts: readonly OpenCodeWorkerAccount[]): OpenCodeSharedEnv {
  const storeHomes = [...new Set(accounts.filter((account) => account.isDefault).flatMap((account) => account.env?.XDG_DATA_HOME ?? []))];
  const [firstAccount, ...otherAccounts] = accounts;
  const unsetEnv = firstAccount === undefined ? [] : firstAccount.unsetEnv.filter((name) => otherAccounts.every((account) => account.unsetEnv.includes(name)));
  return { dataHome: storeHomes.length === 1 ? storeHomes[0] : null, unsetEnv };
}

/**
 * @description One line per signed-in OpenCode account: `• default/openai: ChatGPT team · 5h 1% 🔄 in 3h · week 98% 🔄 in 3d 20h · unset OPENAI_API_KEY`
 * — `(id, provider)`, the display name when it is neither, how it is signed in, its windows when read (a ChatGPT login's), then only what its launch
 * environment adds to the shared one: its own data home, its own variables to unset. A used-up one: `✗ … : limited until <instant> · …`.
 */
export function formatOpenCodeAccountLine(account: OpenCodeWorkerAccount, shared: OpenCodeSharedEnv, nowMs: number): string {
  const label = account.label === account.id || account.label === account.provider ? '' : ` «${account.label}»`;
  // Only a ChatGPT login's windows are read: no figures, no words about them.
  const usage = account.usage === null ? '' : ` · ${formatOpenCodeUsageWindows(account.usage, nowMs)}`;
  // Without a launch environment (OpenCode 2) nothing is said about launching.
  const home = account.env === undefined || account.env.XDG_DATA_HOME === shared.dataHome ? '' : ` · XDG_DATA_HOME=${account.env.XDG_DATA_HOME}`;
  const ownUnset = account.env === undefined ? [] : account.unsetEnv.filter((name) => !shared.unsetEnv.includes(name));
  const unset = ownUnset.length === 0 ? '' : ` · unset ${ownUnset.join(' ')}`;
  const limited = account.limitedUntil === undefined ? '' : `limited until ${account.limitedUntil} · `;
  return `${limited === '' ? '•' : '✗'} ${account.id}/${account.provider}${label}: ${limited}${describeOpenCodeSignIn(account)}${usage}${home}${unset}`;
}

/** The header over the accounts of a bot on OpenCode 2, also in `charness claude-profiles`. */
export const openCodeV2AccountsHeader = `OpenCode accounts (${noOpenCodeWorkersWords}):`;

/** The OpenCode section: its header with the shared launch environment, then a line per signed-in account; empty without one. */
function formatOpenCodeSection(accounts: readonly OpenCodeWorkerAccount[], nowMs: number): string[] {
  const signedIn = accounts.filter((account) => account.loggedIn);
  if (signedIn.length === 0) return [];
  const shared = getOpenCodeSharedEnv(signedIn);
  const lines = signedIn.map((account) => formatOpenCodeAccountLine(account, shared, nowMs));
  if (signedIn.every((account) => account.env === undefined)) {
    return [openCodeV2AccountsHeader, ...lines];
  }
  const home = shared.dataHome === null ? 'the line\'s XDG_DATA_HOME' : `XDG_DATA_HOME=${shared.dataHome} unless the line names its own`;
  const unset = shared.unsetEnv.length === 0 ? 'the line\'s unset variables removed' : `${shared.unsetEnv.join(' ')} and the line's own unset variables removed`;
  return [
    `OpenCode accounts (choose by provider, --model <provider>/<model>; launch AND resume with ${home}, ${unset}):`,
    ...lines,
  ];
}

/**
 * @description The default `claude_profiles` answer: the verdict lines (the pick with its `CLAUDE_CONFIG_DIR`, a hand-over, or nothing
 * usable and what frees up when; the resume verdict), the Claude accounts one line each, the signed-in OpenCode accounts one line each
 * with the environment a launch needs. No email, no empty field, nothing the agent cannot act on — the full report is `verbose`.
 */
export function formatClaudeProfilesAnswer(report: ClaudeProfilesReport, currentProfile: string | null, nowMs: number): string {
  const isClaudeLaunch = checkIsClaudeWorker(report);
  const pickedName = isClaudeLaunch ? getNextProcessProfile(report) : null;
  return [
    ...buildClaudeProfilesVerdictLines(report, currentProfile),
    `Claude accounts (${isClaudeLaunch ? '✓ next process, ' : ''}• usable, ✗ not; record the id, tell the user the «name»):`,
    ...report.profiles.map((entry) => formatClaudeAccountLine(entry, pickedName, nowMs, report.maxPerAccount)),
    ...formatOpenCodeSection(report.openCodeAccounts ?? [], nowMs),
  ].join('\n');
}

/** The `verbose` answer: the verdict line, then the whole report as JSON (every field, for debugging). */
export function formatClaudeProfilesVerboseAnswer(report: ClaudeProfilesReport, currentProfile: string | null): string {
  return `${buildClaudeProfilesVerdict(report, currentProfile)}\n${JSON.stringify(report, null, 1)}`;
}

// ── the repeat ──

/** A full answer this recent, with nothing changed that moves a pick, is not sent again: one line says the list stands. */
export const claudeProfilesRepeatWindowMs = 60 * 60_000;

const msPerMinute = 60_000;

/** Whether a NEW worker would not start on it for want of room in its five-hour window (the launch ceiling): `f` / `o`. */
function getSessionCeilingMark(buckets: readonly ClaudeUsageBucket[], nowMs: number): string {
  return checkIsClaudeSessionPastLaunchCeiling(buckets, nowMs) ? 'f' : 'o';
}

/** The weekly windows of `buckets` (shared and Fable) in steps (`?` stale), `-` for an account with none. */
function getWeeklySteps(buckets: readonly ClaudeUsageBucket[], isStale: boolean, nowMs: number): string {
  const weekly = buckets.filter((bucket) => bucket.kind !== 'session');
  if (weekly.length === 0) return claudeUsageNoWindowStep;
  return weekly.map((bucket) => getClaudeUsagePercentStep(isStale ? null : getClaudeUsagePercentAsOf(bucket, nowMs))).join(',');
}

/**
 * @description The picture an agent acts on, as a stable string: two answers whose fingerprints match tell it nothing new. The verdict
 * itself is always sent fresh, so this covers the account lists only: the model's windows; per Claude account its state (where the next
 * process goes, usable, why not), its weekly windows in 10-point steps and whether its five-hour window passed the launch ceiling, an
 * API account's credit marks; per signed-in OpenCode account its resolved plan, the same steps and its launch environment.
 */
export function buildClaudeProfilesAnswerFingerprint(report: ClaudeProfilesReport, nowMs: number): string {
  const pickedName = getNextProcessProfile(report);
  const claude = report.profiles.map((entry) => {
    const state = `${entry.name === pickedName ? 'p' : entry.isEligible ? 'u' : 'x'}${describeClaudeAccountBlock(entry, nowMs) ?? ''}${checkIsEntryFull(entry, report.maxPerAccount) ? 'F' : ''}`;
    const credit = entry.billing === 'api' ? `${entry.probablyUsedUp ? 'used' : ''}${entry.expiresOn ?? ''}` : '';
    return `${entry.name}:${state}:${getWeeklySteps(entry.buckets, entry.isUsageStale, nowMs)}${getSessionCeilingMark(entry.buckets, nowMs)}${credit}`;
  });
  const openCode = (report.openCodeAccounts ?? []).filter((account) => account.loggedIn).map((account) => {
    const buckets = account.usage?.buckets ?? [];
    return `${account.id}/${account.provider}:${account.plan ?? ''}:${getWeeklySteps(buckets, account.usage?.isStale === true, nowMs)}${getSessionCeilingMark(buckets, nowMs)}${account.limitedUntil === undefined ? '' : 'x'}:${account.env?.XDG_DATA_HOME ?? ''}:${account.unsetEnv.join(',')}`;
  });
  return [report.relevantBuckets.join(','), ...claude, '|', ...openCode].join(';');
}

/** The short answer when the lists stand: the verdict lines, then one line that says since when. */
export function formatClaudeProfilesRepeatAnswer(report: ClaudeProfilesReport, currentProfile: string | null, sinceMs: number, nowMs: number): string {
  const minutesAgo = Math.max(0, Math.round((nowMs - sinceMs) / msPerMinute));
  return [
    ...buildClaudeProfilesVerdictLines(report, currentProfile),
    `Accounts as in your call ${minutesAgo} min ago (nothing that moves a pick changed since); full: true lists them again, verbose: true every field.`,
  ].join('\n');
}

/**
 * @name ClaudeProfilesAnswerMemo
 * @description The last full answer each conversation SAW, in memory: its fingerprint and when. Forgotten where the agent loses its
 * context (a fresh session, a compaction — `bot.ts`), so a repeat never points at an answer the agent no longer has; a restart forgets
 * all of them (a full answer then, which is always correct).
 */
export interface ClaudeProfilesAnswerMemo {
  /** When the conversation's last full answer with this fingerprint was given, within {@link claudeProfilesRepeatWindowMs}; else `null`. */
  getRepeatSince(conversationKey: string, fingerprint: string, nowMs: number): number | null;
  /** A full answer with `fingerprint` reached the conversation's agent. */
  noteFullAnswer(conversationKey: string, fingerprint: string, nowMs: number): void;
  /** The agent lost its context: its next answer is full. */
  forget(conversationKey: string): void;
}

export function createClaudeProfilesAnswerMemo(): ClaudeProfilesAnswerMemo {
  const lastFullAnswers = new Map<string, { fingerprint: string; atMs: number }>();
  return {
    getRepeatSince(conversationKey, fingerprint, nowMs) {
      const last = lastFullAnswers.get(conversationKey);
      if (last === undefined || last.fingerprint !== fingerprint || nowMs - last.atMs >= claudeProfilesRepeatWindowMs) return null;
      return last.atMs;
    },
    noteFullAnswer(conversationKey, fingerprint, nowMs) {
      // Expired entries are useless: drop them, so the map stays as small as the conversations that ask.
      for (const [key, last] of lastFullAnswers) if (nowMs - last.atMs >= claudeProfilesRepeatWindowMs) lastFullAnswers.delete(key);
      lastFullAnswers.set(conversationKey, { fingerprint, atMs: nowMs });
    },
    forget(conversationKey) {
      lastFullAnswers.delete(conversationKey);
    },
  };
}
