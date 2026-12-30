/**
 * @description The «accounts note» an orchestrating agent gets about the limits of its accounts, as PURE decisions and
 * texts — no clock, no state, no I/O: the caller hands in the report, the record, the clock and the setting.
 *
 * Two shapes of one note, both agent-facing English and never posted to the topic:
 *   • `reminder` — which account the next new Claude worker goes to and why, the next one or two, the ChatGPT window, and
 *     «call `claude_profiles` right before your next launch or resume». Scheduled: due once the interval has passed since the
 *     conversation's last note (any shape) or its agent's last `claude_profiles` call.
 *   • `summary` — one line of the same figures, only when the limits picture CHANGED since the last note, at most once per
 *     {@link limitNoteSummaryFloorMs}, and only at a moment the agent messages the user or wakes up.
 *
 * A note is a passenger, never a cause (README § Lifecycle safety): nothing here may stamp activity, write to an agent or wake a
 * session — that is why this module takes plain values and returns plain values.
 */

import { formatUsd } from '../utils/claudeApiSpend';
import {
  checkIsClaudeSessionPastLaunchCeiling,
  claudeUsageNoWindowStep,
  describeClaudeLaunchOutcome,
  formatClaudeUsageRelativeReset,
  getClaudeUsageBucket,
  getClaudeUsagePercentAsOf,
  getClaudeUsagePercentStep,
  type ClaudeProfileReportEntry,
  type ClaudeProfilesReport,
  type ClaudeRelativeResetWords,
  type ClaudeUsageBucket,
  type ClaudeUsageSnapshot,
} from '../utils/claudeUsage';
import { chatGptProviderId, type OpenCodeProviderUsageRecord } from '../utils/openCodeUsage';
import { formatReminderTime } from '../utils/reminderWizard';
import { formatLimitNoteHeader, limitNoteChatGptPrefix, limitNoteNextAccountsPrefix, limitNoteReminderInstructionLine } from './noteText';
import { getZonedWallClock } from '../utils/timezone';

/**
 * What the poller recorded per OpenCode provider (`state.json` `openCodeProviderUsage`); the ChatGPT subscription's figures are read from
 * it. A refusal in it holds now, for the sign-in there now (`utils/openCodeProfiles.ts` `getStoreChatGptUsage`).
 */
export type OpenCodeProviderUsages = Readonly<Record<string, OpenCodeProviderUsageRecord>>;

const msPerMinute = 60 * 1000;
const msPerDay = 24 * 60 * msPerMinute;

// ── windows and names ──

/** A session quiet for this long «woke up»: its next turn start may carry the summary. */
export const limitNoteMinQuietMs = 30 * msPerMinute;

/** The least time between two notes of the summary shape. */
export const limitNoteSummaryFloorMs = 30 * msPerMinute;

/** A conversation that called `claude_profiles` or armed a worker watch within this long orchestrates workers. */
export const limitNoteOrchestrationWindowMs = 7 * msPerDay;

/** @name LimitNoteWindows @description The three windows, injectable so a flow can shorten them (`CHARNESS_TEST_TIMINGS`). */
export interface LimitNoteWindows {
  /** How long a session must have been quiet for a turn start to carry the summary. */
  minQuietMs: number;
  /** The least time between two summaries. */
  summaryFloorMs: number;
  /** How long after its last `claude_profiles` call / worker watch a conversation still counts as orchestrating. */
  orchestrationWindowMs: number;
}

export const defaultLimitNoteWindows: LimitNoteWindows = {
  minQuietMs: limitNoteMinQuietMs,
  summaryFloorMs: limitNoteSummaryFloorMs,
  orchestrationWindowMs: limitNoteOrchestrationWindowMs,
};

/** How many accounts one note names after the pick (three Claude accounts in all). */
const limitNoteNextAccountCount = 2;

/** The relative reset in the note's own words: `1 d 19 h`, `5 d`, `3 h`, `30 min`. */
const limitNoteResetWords: ClaudeRelativeResetWords = { pattern: '{time}', day: ' d', hour: ' h', minute: ' min' };

// ── the record and the decision ──

/**
 * @name LimitNoteRecord
 * @description What the bot remembers per conversation (`state.json` `limitNotes`), epoch ms: when the last note of either shape
 * reached the agent, the fingerprint of the picture it showed (absent = the agent holds none, e.g. a fresh context), when the agent
 * last called `claude_profiles` or armed a worker watch (it orchestrates), and when it last called `claude_profiles` (it looked).
 */
export interface LimitNoteRecord {
  lastNoteAt?: number;
  fingerprint?: string;
  lastOrchestratedAt?: number;
  lastProfilesCallAt?: number;
}

/**
 * @description `record` after a note of either shape reached the agent: its time and the fingerprint of the picture it showed. The
 * reminder clock restarts, and the summary's «changed» is measured against this picture from now on.
 */
export function getLimitNoteRecordAfterNote(record: LimitNoteRecord | undefined, input: { atMs: number; fingerprint: string }): LimitNoteRecord {
  return { ...record, lastNoteAt: input.atMs, fingerprint: input.fingerprint };
}

/**
 * @description {@link getLimitNoteRecordAfterNote} for a note TAKEN at `takenAtMs` and delivered later (a mid-turn note waits for
 * the agent's next tool call). A look or a note that came in between — the agent's `claude_profiles` call, a send result's summary —
 * holds a newer picture and has restarted the reminder clock: recording the older note over it would put its stale fingerprint
 * back, and the next summary would read as a change although nothing moved since the agent looked. Then the record stays as it is.
 */
export function getLimitNoteRecordAfterDeliveredNote(record: LimitNoteRecord | undefined, input: { atMs: number; takenAtMs: number; fingerprint: string }): LimitNoteRecord {
  const newerStampMs = Math.max(record?.lastNoteAt ?? 0, record?.lastProfilesCallAt ?? 0);
  if (record !== undefined && newerStampMs > input.takenAtMs) return record;
  return getLimitNoteRecordAfterNote(record, input);
}

/**
 * @description `record` after the agent called `claude_profiles` (it LOOKED: the reminder clock restarts, and it holds the picture
 * the answer showed) — which is also how a conversation counts as orchestrating workers.
 */
export function getLimitNoteRecordAfterProfilesCall(record: LimitNoteRecord | undefined, input: { atMs: number; fingerprint: string }): LimitNoteRecord {
  return { ...record, lastProfilesCallAt: input.atMs, lastOrchestratedAt: input.atMs, fingerprint: input.fingerprint };
}

/** @description `record` after the agent armed a worker watch (`scheduler/workerWatch.ts` `checkIsWorkerWatch`): it orchestrates workers; nothing else moves. */
export function getLimitNoteRecordAfterWorkerWatch(record: LimitNoteRecord | undefined, atMs: number): LimitNoteRecord {
  return { ...record, lastOrchestratedAt: atMs };
}

/** The moment a note may ride: a turn start the person or the scheduler makes, a Claude turn already running, the result of a bot send tool. */
export type LimitNoteMoment = 'turnStart' | 'midTurn' | 'sendResult';

export type LimitNoteShape = 'reminder' | 'summary';

/** @description Every reason a note is not delivered, named so a log line says why nothing came. */
export const limitNoteSkipReasons = {
  notOrchestrating: 'not orchestrating',
  off: 'off',
  noFreshUsage: 'no fresh usage',
  notDue: 'not due',
  noReminderAtMoment: 'a send result carries no reminder',
  noSummaryAtMoment: 'a running turn carries no summary',
  notQuiet: 'not quiet',
  unchanged: 'unchanged',
  summaryFloor: '30-min floor',
} as const;

/** @description What was decided: the shape to deliver, or `null` with every reason that applied. */
export interface LimitNoteDecision {
  shape: LimitNoteShape | null;
  skipReasons: string[];
}

/** When the agent last got a note or looked (`claude_profiles`) — the reminder clock's start; `null` = never. */
function getLastLookAtMs(record: LimitNoteRecord | undefined): number | null {
  const stamps = [record?.lastNoteAt, record?.lastProfilesCallAt].filter((stamp): stamp is number => stamp !== undefined);
  return stamps.length === 0 ? null : Math.max(...stamps);
}

function listReasons(candidates: readonly (string | false)[]): string[] {
  return candidates.filter((reason): reason is string => typeof reason === 'string');
}

/**
 * @description Which shape of the note the conversation gets at `moment`, if any.
 *
 * Gates for both shapes: the conversation orchestrates (`lastOrchestratedAt` within the window), the setting is not Off
 * (`intervalMs` null — the summary too), and the usage cache holds a fresh figure ({@link checkHasFreshLimitUsage}).
 *
 * `reminder` — at a turn start or mid-turn, once `intervalMs` has passed since the last note or `claude_profiles` call (never
 * either: due). A send result carries no reminder.
 *
 * `summary` — at a send result, or at a turn start after `windows.minQuietMs` of quiet; never mid-turn. Only when `fingerprint`
 * differs from the one the last note showed (none stored: the agent holds no picture, so it differs) and at least
 * `windows.summaryFloorMs` since the last note.
 *
 * Reminder and summary due together → the reminder alone. `quietMs` is how long the session was quiet before this turn
 * start (`null`: not a turn start, or unknown — counts as not quiet).
 */
export function decideLimitNote(input: {
  moment: LimitNoteMoment;
  record: LimitNoteRecord | undefined;
  /** The interval in ms; `null` = Off. */
  intervalMs: number | null;
  /** {@link buildLimitNoteFingerprint} of the figures now. */
  fingerprint: string;
  /** {@link checkHasFreshLimitUsage} of the report now. */
  hasFreshUsage: boolean;
  quietMs: number | null;
  nowMs: number;
  windows?: LimitNoteWindows;
}): LimitNoteDecision {
  const { moment, record, intervalMs, nowMs } = input;
  const windows = input.windows ?? defaultLimitNoteWindows;
  const gateReasons = listReasons([
    (record?.lastOrchestratedAt === undefined || nowMs - record.lastOrchestratedAt > windows.orchestrationWindowMs) && limitNoteSkipReasons.notOrchestrating,
    intervalMs === null && limitNoteSkipReasons.off,
    !input.hasFreshUsage && limitNoteSkipReasons.noFreshUsage,
  ]);
  if (gateReasons.length > 0 || intervalMs === null) return { shape: null, skipReasons: gateReasons };

  const lastLookAtMs = getLastLookAtMs(record);
  const lastNoteAtMs = record?.lastNoteAt;
  const reminderReasons = listReasons([
    moment === 'sendResult' && limitNoteSkipReasons.noReminderAtMoment,
    moment !== 'sendResult' && lastLookAtMs !== null && nowMs - lastLookAtMs < intervalMs && limitNoteSkipReasons.notDue,
  ]);
  if (reminderReasons.length === 0) return { shape: 'reminder', skipReasons: [] };

  const summaryReasons = listReasons([
    moment === 'midTurn' && limitNoteSkipReasons.noSummaryAtMoment,
    moment === 'turnStart' && (input.quietMs === null || input.quietMs < windows.minQuietMs) && limitNoteSkipReasons.notQuiet,
    record?.fingerprint === input.fingerprint && limitNoteSkipReasons.unchanged,
    lastNoteAtMs !== undefined && nowMs - lastNoteAtMs < windows.summaryFloorMs && limitNoteSkipReasons.summaryFloor,
  ]);
  if (summaryReasons.length === 0) return { shape: 'summary', skipReasons: [] };
  return { shape: null, skipReasons: [...reminderReasons, ...summaryReasons] };
}

// ── the figures ──

/** The accounts the note speaks of: the ones the operator's `/limits` list lets agents use. */
function listOfferedEntries(report: ClaudeProfilesReport): ClaudeProfileReportEntry[] {
  return report.profiles.filter((entry) => entry.chainExclusion === null);
}

function getEntryBucket(entry: ClaudeProfileReportEntry, kind: ClaudeUsageBucket['kind']): ClaudeUsageBucket | null {
  return entry.buckets.find((bucket) => bucket.kind === kind) ?? null;
}

/** The used percent of the five-hour window as of `nowMs`; `null` when the entry has none. */
function getSessionPercent(entry: ClaudeProfileReportEntry, nowMs: number): number | null {
  const bucket = getEntryBucket(entry, 'session');
  return bucket === null ? null : getClaudeUsagePercentAsOf(bucket, nowMs);
}

/** A weekly window's used percent as of `nowMs` and the time to its reset (`null` when none is ahead). */
interface WeeklyFigure {
  percent: number;
  resetIn: string | null;
}

function getWeeklyFigure(bucket: ClaudeUsageBucket, nowMs: number): WeeklyFigure {
  const resetMs = bucket.resetsAt === null ? Number.NaN : Date.parse(bucket.resetsAt);
  const isResetAhead = Number.isFinite(resetMs) && resetMs > nowMs;
  return {
    percent: getClaudeUsagePercentAsOf(bucket, nowMs),
    // A window whose reset has passed shows no countdown: nothing says when its next period ends.
    resetIn: isResetAhead ? formatClaudeUsageRelativeReset(bucket.resetsAt, nowMs, limitNoteResetWords) : null,
  };
}

/** The account's weekly figure; `null` = «usage unknown» (a stale snapshot, no weekly window) and for an API account, which has none. */
function getEntryWeeklyFigure(entry: ClaudeProfileReportEntry, nowMs: number): WeeklyFigure | null {
  const bucket = entry.isUsageStale ? null : getEntryBucket(entry, 'weekly_all');
  return bucket === null ? null : getWeeklyFigure(bucket, nowMs);
}

/** The ChatGPT subscription's usage snapshot, when the poller recorded one. */
function getChatGptUsage(openCodeUsage: OpenCodeProviderUsages): ClaudeUsageSnapshot | undefined {
  return openCodeUsage[chatGptProviderId]?.usage;
}

/** Until when the ChatGPT login is refused for its usage limit; `null` when it is not known to be. */
function getChatGptRefusedUntil(openCodeUsage: OpenCodeProviderUsages): string | null {
  return openCodeUsage[chatGptProviderId]?.refusal?.until ?? null;
}

/** The ChatGPT weekly figure; `null` = «usage unknown» (stale, no weekly window). Call only when {@link getChatGptUsage} found a snapshot. */
function getChatGptWeeklyFigure(usage: ClaudeUsageSnapshot, nowMs: number): WeeklyFigure | null {
  const bucket = usage.isStale === true ? null : getClaudeUsageBucket(usage, 'weekly_all');
  return bucket === null ? null : getWeeklyFigure(bucket, nowMs);
}

/**
 * @description Whether the usage cache holds a figure worth a note: some account the operator's list offers has a snapshot that was
 * re-read at its last poll, or is billed to API credits (no windows by design) AND is one a launch would really use (it is in
 * `launchOrder`: held by the `/limits` list, not held off agents, its credit not used up). Nothing fresh at all → no note (a note of
 * «usage unknown» only would tell the agent nothing the tool does not).
 */
export function checkHasFreshLimitUsage(report: ClaudeProfilesReport): boolean {
  return listOfferedEntries(report).some((entry) => entry.loggedIn !== false
    && (entry.billing === 'api' ? report.launchOrder.includes(entry.name) : !entry.isUsageStale && entry.buckets.length > 0));
}

function getWeeklyStep(figure: WeeklyFigure | null): string {
  return getClaudeUsagePercentStep(figure?.percent ?? null);
}

/**
 * @description The limits picture as a short stable string; two notes differ in content only when two fingerprints differ: the
 * account that would be recommended; for every account the operator's list offers its weekly use in 10-point steps (`?` unknown,
 * `-` an API account), whether it is usable now (`u` / `x`) and whether its five-hour window is past the launch ceiling (`f` / `o`);
 * the ChatGPT weekly use in 10-point steps (`-` none recorded), with an `x` while it is refused for its limit.
 */
export function buildLimitNoteFingerprint(report: ClaudeProfilesReport, openCodeUsage: OpenCodeProviderUsages, nowMs: number): string {
  const accounts = listOfferedEntries(report).map((entry) => {
    const weeklyStep = entry.billing === 'api' ? claudeUsageNoWindowStep : getWeeklyStep(getEntryWeeklyFigure(entry, nowMs));
    return `${entry.name}:${weeklyStep}${entry.isEligible ? 'u' : 'x'}${checkIsClaudeSessionPastLaunchCeiling(entry.buckets, nowMs) ? 'f' : 'o'}`;
  });
  const chatGptUsage = getChatGptUsage(openCodeUsage);
  const chatGptStep = chatGptUsage === undefined ? claudeUsageNoWindowStep : getWeeklyStep(getChatGptWeeklyFigure(chatGptUsage, nowMs));
  const refusedMark = getChatGptRefusedUntil(openCodeUsage) === null ? '' : 'x';
  return [`rec=${report.recommended ?? 'none'}`, ...accounts, `gpt=${chatGptStep}${refusedMark}`].join('|');
}

// ── the texts ──

const noWorkerAccountSentence = 'No Claude account can take a new worker now';
const noWorkerAccountClause = 'no Claude account can take a new worker now';

function getNoteHeader(shape: LimitNoteShape, nowMs: number, timezone: string): string {
  return formatLimitNoteHeader(formatReminderTime(getZonedWallClock(timezone, nowMs)), shape === 'summary');
}

/**
 * The accounts after the pick, in the order a launch prefers them — the report's `launchOrder`, the SAME order the pick is the head
 * of (API credit the list holds first, then the usable subscriptions by the soonest weekly reset), never a second ranking.
 */
function listNextAccountEntries(report: ClaudeProfilesReport): ClaudeProfileReportEntry[] {
  return report.launchOrder
    .filter((name) => name !== report.recommended)
    .slice(0, limitNoteNextAccountCount)
    .flatMap((name) => report.profiles.filter((entry) => entry.name === name));
}

const usageUnknownWords = 'usage unknown';
const atLimitWords = 'at its limit';

/** What the bot estimates is left of an API account's credit (`≈ $61.20 left`); `null` when the operator gave it no figure. */
function formatApiCreditLeft(entry: ClaudeProfileReportEntry): string | null {
  return entry.remainingEstimateUsd === null ? null : `≈ ${formatUsd(entry.remainingEstimateUsd)} left`;
}

function formatApiCreditWords(entry: ClaudeProfileReportEntry): string {
  const left = formatApiCreditLeft(entry);
  return left === null ? 'API credit' : `API credit (${left})`;
}

/** What the reminder says of the account the pick names after its reason: `week 62 % used, resets in 1 d 19 h; 5 h 30 %`; `null` for an API account with no credit figure (its reason says it all). */
function formatReminderPickFigures(entry: ClaudeProfileReportEntry, nowMs: number): string | null {
  if (entry.billing === 'api') return formatApiCreditLeft(entry);
  const weekly = getEntryWeeklyFigure(entry, nowMs);
  if (weekly === null) return usageUnknownWords;
  const session = getSessionPercent(entry, nowMs);
  return `week ${weekly.percent} % used${weekly.resetIn === null ? '' : `, resets in ${weekly.resetIn}`}${session === null ? '' : `; 5 h ${session} %`}`;
}

/** What the reminder says of an account after the pick: `week 20 %, resets in 5 d`. */
function formatReminderNextFigures(entry: ClaudeProfileReportEntry, nowMs: number): string {
  if (entry.billing === 'api') return formatApiCreditWords(entry);
  const weekly = getEntryWeeklyFigure(entry, nowMs);
  return weekly === null ? usageUnknownWords : `week ${weekly.percent} %${weekly.resetIn === null ? '' : `, resets in ${weekly.resetIn}`}`;
}

/**
 * The first line: where the next new worker goes, why (the wording of `describeClaudeLaunchOutcome`, the one `claude_profiles` opens
 * with) and its figures — or that nothing can take one and what frees up first.
 */
function formatReminderPickLine(report: ClaudeProfilesReport, nowMs: number): string {
  const picked = report.profiles.find((entry) => entry.name === report.recommended);
  if (picked !== undefined) {
    const figures = formatReminderPickFigures(picked, nowMs);
    return `Next new Claude worker → ${picked.name} (${describeClaudeLaunchOutcome(report, null)})${figures === null ? '' : `: ${figures}`}.`;
  }
  const next = report.nextAvailable;
  return next === null ? `${noWorkerAccountSentence}.` : `${noWorkerAccountSentence}; ${next.profile} frees up in ${formatClaudeUsageRelativeReset(next.at, nowMs, limitNoteResetWords)}.`;
}

/** The reminder's ChatGPT sentence: `ChatGPT: week 40 %, resets in 3 d.`; `null` when no ChatGPT subscription usage is recorded. */
function formatReminderChatGptSentence(openCodeUsage: OpenCodeProviderUsages, nowMs: number): string | null {
  const refusedUntil = getChatGptRefusedUntil(openCodeUsage);
  if (refusedUntil !== null) return `${limitNoteChatGptPrefix}${atLimitWords}, resets in ${formatClaudeUsageRelativeReset(refusedUntil, nowMs, limitNoteResetWords)}.`;
  const usage = getChatGptUsage(openCodeUsage);
  if (usage === undefined) return null;
  const weekly = getChatGptWeeklyFigure(usage, nowMs);
  return `${limitNoteChatGptPrefix}${weekly === null ? usageUnknownWords : `week ${weekly.percent} %${weekly.resetIn === null ? '' : `, resets in ${weekly.resetIn}`}`}.`;
}

function buildReminderText(report: ClaudeProfilesReport, openCodeUsage: OpenCodeProviderUsages, nowMs: number): string {
  const next = listNextAccountEntries(report).map((entry) => `${entry.name} (${formatReminderNextFigures(entry, nowMs)})`);
  const alsoSentences = [next.length === 0 ? null : `${limitNoteNextAccountsPrefix}${next.join(', ')}.`, formatReminderChatGptSentence(openCodeUsage, nowMs)].filter((sentence): sentence is string => sentence !== null);
  return [formatReminderPickLine(report, nowMs), ...(alsoSentences.length === 0 ? [] : [alsoSentences.join(' ')]), limitNoteReminderInstructionLine].join('\n');
}

/** A weekly figure for the summary's one line: `71 % (resets in 1 d 16 h)` for the pick, `20 % (5 d)` for the rest. */
function formatSummaryFigure(figure: WeeklyFigure | null, isPick: boolean): string {
  if (figure === null) return usageUnknownWords;
  if (figure.resetIn === null) return `${figure.percent} %`;
  return `${figure.percent} % (${isPick ? `resets in ${figure.resetIn}` : figure.resetIn})`;
}

function formatSummaryEntry(entry: ClaudeProfileReportEntry, isPick: boolean, nowMs: number): string {
  const figures = entry.billing === 'api' ? formatApiCreditWords(entry) : formatSummaryFigure(getEntryWeeklyFigure(entry, nowMs), isPick);
  return `${entry.name} ${figures}${isPick ? ' → next new worker' : ''}`;
}

/** The summary's ChatGPT item, if there is one: `ChatGPT 55 % (3 d)`, `ChatGPT at its limit (3 d)`. */
function formatSummaryChatGpt(openCodeUsage: OpenCodeProviderUsages, nowMs: number): string[] {
  const refusedUntil = getChatGptRefusedUntil(openCodeUsage);
  if (refusedUntil !== null) return [`ChatGPT ${atLimitWords} (${formatClaudeUsageRelativeReset(refusedUntil, nowMs, limitNoteResetWords)})`];
  const usage = getChatGptUsage(openCodeUsage);
  return usage === undefined ? [] : [`ChatGPT ${formatSummaryFigure(getChatGptWeeklyFigure(usage, nowMs), false)}`];
}

function buildSummaryText(report: ClaudeProfilesReport, openCodeUsage: OpenCodeProviderUsages, nowMs: number): string {
  const picked = report.profiles.find((entry) => entry.name === report.recommended);
  const items = [
    picked === undefined ? noWorkerAccountClause : formatSummaryEntry(picked, true, nowMs),
    ...listNextAccountEntries(report).map((entry) => formatSummaryEntry(entry, false, nowMs)),
    ...formatSummaryChatGpt(openCodeUsage, nowMs),
  ];
  return `${items.join('; ')}.`;
}

/**
 * @description The note's text: `reminder` — three lines (the pick with its figures and why, the next one or two accounts and the
 * ChatGPT window, the instruction); `summary` — one line of the same figures. Both start with `[Accounts · HH:MM]` in `timezone`
 * (the summary adds `· changed`). The figures come from `report` (`buildClaudeProfilesCreditReport`: the SAME pick `claude_profiles`
 * gives) and `openCodeUsage` (`state.json` `openCodeProviderUsage`); a stale snapshot reads «usage unknown», a window whose reset has
 * passed 0 % with no countdown, an API account its credit estimate.
 */
export function buildLimitNoteText(
  shape: LimitNoteShape,
  report: ClaudeProfilesReport,
  openCodeUsage: OpenCodeProviderUsages,
  timezone: string,
  nowMs: number,
): string {
  const header = getNoteHeader(shape, nowMs, timezone);
  return shape === 'reminder'
    ? `${header} ${buildReminderText(report, openCodeUsage, nowMs)}`
    : `${header} ${buildSummaryText(report, openCodeUsage, nowMs)}`;
}
