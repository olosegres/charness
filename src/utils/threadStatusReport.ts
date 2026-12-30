import { t } from '../i18n';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import type { AgentRuntimeInfo } from '../types';
import { getCheckShownName, getCheckStatusElapsedText } from '../scheduler/checkStatus';
import type { TopicWorkers } from '../scheduler/workerWatch';
import { formatPastInstantAt, type ClaudeProfileUsageView, type ClaudeUsageSnapshot } from './claudeUsage';
import { formatClaudeProfileUsageLines, formatOpenCodeAccountUsageLines } from './claudeProfileUsageLines';
import { checkIsClaudeAccountNeverProbed, formatClaudeAccountDetail, formatClaudeMachineSignIn } from './accountsScreenPlan';
import type { ClaudeMachineSignIn } from './claudeAccountSettings';
import { formatUnusableMark } from './limitsBoardPlan';
import { checkIsClaudeUsabilityMendedBySignIn, getClaudeProfileUsability } from './claudeAuthRefusal';
import { formatTokenCount } from './compactOnIdle';
import type { OpenCodeAccount } from './openCodeProfiles';
import { chatGptProviderId } from './openCodeUsage';
import { formatOpenCodeMoveWait } from './openCodeMoveWait';

/** The account a Claude topic runs on, as `/status` shows it. */
export interface ThreadStatusClaudeAccount {
  kind: 'claude';
  /** The profile's usage view — the very one `/limits` and `/accounts` render. */
  view: ClaudeProfileUsageView;
  /** The machine's setting its sessions sign in with instead of its own sign-in; `null` or absent: they use its sign-in. */
  machineSignIn?: ClaudeMachineSignIn | null;
  /** The display name of the account the topic is set to while the live process still runs on `view`'s (a deferred switch); `null`: none. */
  pendingName: string | null;
}

/**
 * How the bot knows an OpenCode account's limits: `polled` — a ChatGPT subscription or a Claude Agent account (its Claude account's), the windows polled; `notRead` — another
 * subscription, whose limits the bot does not read; `none` — an API key, an environment key, `opencode.json` or a free provider
 * (paid per use or free: no windows).
 */
export type OpenCodeUsageReader = 'polled' | 'notRead' | 'none';

/** The providers whose subscription's windows the bot knows. */
const polledProviderIds: ReadonlySet<string> = new Set([chatGptProviderId, claudeAgentProviderId]);

/** How the bot knows the limits of an OpenCode account: a ChatGPT subscription's and a Claude account's are polled; another subscription's are not read; the rest have none. */
export function getOpenCodeUsageReader(account: Pick<OpenCodeAccount, 'provider' | 'authKind'>): OpenCodeUsageReader {
  if (account.authKind !== 'subscription') return 'none';
  return polledProviderIds.has(account.provider) ? 'polled' : 'notRead';
}

/** The account an OpenCode topic runs on, as `/status` shows it. */
export interface ThreadStatusOpenCodeAccount {
  kind: 'opencode';
  /** The name every screen gives it (a named login's, or the one kept for the provider's store login). */
  name: string;
  /** How `/accounts` describes it (`OpenAI · ChatGPT plus, second@example.com`); `null` when the accounts could not be read. */
  detail: string | null;
  /** A named login without its provider's sign-in cannot work. */
  isSignedIn: boolean;
  usageReader: OpenCodeUsageReader;
  /** What the poller recorded for it (a subscription's windows); absent: nothing yet. */
  usage?: ClaudeUsageSnapshot;
  /** The limit mark of the account and model the topic runs on; `null`: none. */
  limitedUntil: string | null;
  /** The name of the login a move waits to go to; `null`: none. */
  pendingName: string | null;
  /** The work left running it waits for (`formatRunningWork`); `null`: the current turn. */
  pendingWork: string | null;
}

/** An OpenCode topic whose model is not known yet (OpenCode runs its default model): which account it runs on cannot be told. */
export interface ThreadStatusUnknownAccount {
  kind: 'unknown';
}

export type ThreadStatusAccount = ThreadStatusClaudeAccount | ThreadStatusOpenCodeAccount | ThreadStatusUnknownAccount;

export interface ThreadStatusReportInput {
  /** The backend's label (`Claude Code (stream)`; the tmux one carries its «deprecated» words); `null`: no agent chosen. */
  agentLabel: string | null;
  isActive: boolean;
  /** No live process, but the session is kept: the next message resumes it (lifecycle plan L3). */
  isSleeping: boolean;
  /** The bound folder's full path (its name when the path cannot be resolved); `null`: the topic is not bound. */
  folder: string | null;
  model: string | null;
  effort: string | null;
  /** The level the next start will use when it differs from `effort` (the default changed under the running session). */
  effortNextStart?: string | null;
  /** When the live session started (ISO). */
  startedAt: string | null;
  runtime: AgentRuntimeInfo | null;
  /** The account the topic runs on — the live process's, else the one its next start uses; `null`/absent: no agent, or a terminal. */
  account?: ThreadStatusAccount | null;
  /** The workers the topic's agent watches that still run; the `Workers` block is left out with none. */
  workers?: TopicWorkers;
  /** Now: the start time, the limit marks, the resets and each watch's age are read against it. */
  nowMs: number;
  /** The topic's view, already localized (`verbosity.view.*`). */
  view: string;
  /** Instance timezone, already resolved (stored pick, else the host zone). */
  timezone: string;
  /** That zone's current wall clock, e.g. `18:42 (+03:00)`. */
  timezoneNow: string;
}

/**
 * @description Render the per-topic `/status` report: `📊 Status`, then blocks one blank line apart, each left out when it has no
 * line —
 *   1. the agent: its state and backend (`🟢 Claude Code (stream) · running since 19:57`), then, for a live session only, model ·
 *      effort, context and version — a part the backend cannot report is left out;
 *   2. the account the topic runs on and its limits, worded by the renderer `/limits` and `/accounts` share;
 *   3. the workers the agent watches, while any run;
 *   4. the topic: its folder, view and the instance timezone.
 * Pure (locale comes from the caller's async i18n context) and kept OUT of `bot.ts` so it is unit-testable without importing
 * the bot module, whose module-scope `parseEnv()` exits the process when `TELEGRAM_BOT_TOKEN` is unset.
 */
export function getThreadStatusReport(input: ThreadStatusReportInput): string {
  const { account, workers, nowMs, timezone } = input;
  const blocks = [
    formatAgentLines(input),
    account ? formatThreadStatusAccountLines(account, timezone, nowMs) : [],
    workers === undefined ? [] : formatThreadStatusWorkerLines(workers, nowMs),
    formatTopicLines(input),
  ];
  return [t('status.title'), ...blocks.filter((lines) => lines.length > 0).map((lines) => lines.join('\n'))].join('\n\n');
}

/** The agent's state line: running since when, sleeping, stopped, or no agent at all. */
function formatAgentStateLine({ agentLabel: agent, isActive, isSleeping, startedAt, timezone, nowMs }: ThreadStatusReportInput): string {
  if (agent === null) return t('status.noAgent');
  if (!isActive) return isSleeping ? t('status.agentSleeping', { agent }) : t('status.agentStopped', { agent });
  const since = startedAt === null ? null : formatPastInstantAt(startedAt, timezone, nowMs);
  return since === null ? t('status.agentRunningNow', { agent }) : t('status.agentRunning', { agent, since });
}

/** `Model: … · effort: …` with what is known of the two; `null` when neither is. */
function formatModelLine({ model, effort, effortNextStart }: ThreadStatusReportInput): string | null {
  const effortWords = effort && effortNextStart ? t('status.effortNextStart', { effort, next: effortNextStart }) : effort;
  if (model && effortWords) return t('status.modelLine', { model, effort: effortWords });
  if (model) return t('status.modelOnlyLine', { model });
  return effortWords ? t('status.effortOnlyLine', { effort: effortWords }) : null;
}

/** `Context: 84 321 / 200 000 tokens (42%)`, the used count alone when the window is unknown; `null` when nothing is known. */
function formatContextLine(runtime: AgentRuntimeInfo | null): string | null {
  const used = runtime?.contextUsedTokens ?? null;
  if (used === null) return null;
  const limit = runtime?.contextWindowTokens ?? null;
  if (limit === null || limit <= 0) return t('status.contextUsedLine', { used: formatTokenCount(used) });
  return t('status.contextLine', { used: formatTokenCount(used), limit: formatTokenCount(limit), percent: Math.round((used / limit) * 100) });
}

/** The agent block: the state line, then — a live session only, as they are its properties — model · effort, context, version. */
function formatAgentLines(input: ThreadStatusReportInput): string[] {
  const lines = [formatAgentStateLine(input)];
  if (!input.isActive) return lines;
  const version = input.runtime?.version ? t('status.versionLine', { version: input.runtime.version }) : null;
  for (const line of [formatModelLine(input), formatContextLine(input.runtime), version]) if (line !== null) lines.push(line);
  return lines;
}

/** The topic block: its folder (or how to bind one), its view and the instance timezone its schedules fire on. */
function formatTopicLines({ folder, view, timezone, timezoneNow }: ThreadStatusReportInput): string[] {
  return [
    folder === null ? t('status.folderNone') : t('status.folderLine', { workDir: folder }),
    t('status.viewLine', { view }),
    t('timezone.status', { zone: timezone, now: timezoneNow }),
  ];
}

/** Whether a limit mark still holds (one in the past reads as no limit). */
function checkIsLimitMarkHolding(limitedUntil: string | null, nowMs: number): boolean {
  return limitedUntil !== null && Date.parse(limitedUntil) > nowMs;
}

/** A subscription's usage lines, or the line saying it has no figure yet. */
function getFiguresOrNoneYet(usageLines: string[]): string[] {
  return usageLines.length === 0 ? [t('status.usageNoFigures')] : usageLines;
}

/**
 * The Claude account's lines: `👤 Account: <name> — <detail>` (its name alone while its sign-in was never read), its usage lines,
 * a pending switch, the way out of a problem, and last the machine's setting that wins over its sign-in (a long line, so with no indent it would lose where it wraps). One that cannot work says why, as `/limits` does, instead of its figures.
 */
function formatClaudeAccountLines({ view, machineSignIn, pendingName }: ThreadStatusClaudeAccount, timezone: string, nowMs: number): string[] {
  const name = view.label ?? view.name;
  const pending = pendingName === null ? [] : [t('status.accountPending', { name: pendingName })];
  const usability = getClaudeProfileUsability(view);
  if (usability !== 'usable') {
    const hint = checkIsClaudeUsabilityMendedBySignIn(usability) ? t('status.signInOrSwitchHint') : t('status.switchHint');
    return [t('status.accountLine', { name, detail: formatUnusableMark(usability) }), ...pending, hint];
  }
  const head = checkIsClaudeAccountNeverProbed(view) ? t('status.accountNameOnly', { name }) : t('status.accountLine', { name, detail: formatClaudeAccountDetail(view) });
  const usageLines = formatClaudeProfileUsageLines(view, timezone, nowMs);
  // An account billed to API credits has no windows: its lines are what it spent (none before its first counted turn).
  const figures = view.billing === 'api' ? usageLines : getFiguresOrNoneYet(usageLines);
  const isProblem = checkIsLimitMarkHolding(view.limitedUntil, nowMs) || view.creditExhaustedAt !== null;
  const machineNote = machineSignIn == null ? [] : [formatClaudeMachineSignIn(machineSignIn)];
  return [head, ...figures, ...pending, ...(isProblem ? [t('status.switchHint')] : []), ...machineNote];
}

/** An OpenCode account's usage lines by how the bot knows its limits; the limit mark with them while it holds. */
function formatOpenCodeUsageLines({ usageReader, usage, limitedUntil }: ThreadStatusOpenCodeAccount, timezone: string, nowMs: number): string[] {
  if (usageReader === 'polled') return getFiguresOrNoneYet(formatOpenCodeAccountUsageLines({ usage, limitedUntil }, timezone, nowMs));
  const limitLines = formatClaudeProfileUsageLines({ limitedUntil }, timezone, nowMs);
  return usageReader === 'notRead' ? [t('status.usageNotRead'), ...limitLines] : limitLines;
}

/** The OpenCode account's lines: `👤 Account: <name> — <detail>`, its usage lines, a move that waits, the way out of a problem. */
function formatOpenCodeAccountLines(account: ThreadStatusOpenCodeAccount, timezone: string, nowMs: number): string[] {
  const { name, detail, pendingName, pendingWork } = account;
  const head = detail === null ? t('status.accountNameOnly', { name }) : t('status.accountLine', { name, detail });
  const pending = pendingName === null ? [] : [t('status.openCodeMovePending', { move: formatOpenCodeMoveWait(pendingName, pendingWork) })];
  if (!account.isSignedIn) return [head, ...pending, t('status.signInOrSwitchHint')];
  const hint = checkIsLimitMarkHolding(account.limitedUntil, nowMs) ? [t('status.switchHint')] : [];
  return [head, ...formatOpenCodeUsageLines(account, timezone, nowMs), ...pending, ...hint];
}

/**
 * @description The account block of the `/status` report: the account the topic runs on, its limits in exactly the `/limits` and
 * `/accounts` wording (`formatClaudeProfileUsageLines`, the one renderer), a switch waiting for the turn's end, and — in a problem
 * state (at its limit, API credits used up, cannot work) — `Switch: /limits` (`Sign in again or switch: /limits` where a sign-in mends it).
 */
export function formatThreadStatusAccountLines(account: ThreadStatusAccount, timezone: string, nowMs: number): string[] {
  if (account.kind === 'unknown') return [t('status.accountUnknown')];
  return account.kind === 'claude' ? formatClaudeAccountLines(account, timezone, nowMs) : formatOpenCodeAccountLines(account, timezone, nowMs);
}

/**
 * @description The `Workers` block of the `/status` report: how many run, then each running watch by its shown name (the
 * recipe's leading `watch ` dropped) and how long ago it was armed — the clock the status line's «works …» uses. Nothing with
 * no worker.
 */
export function formatThreadStatusWorkerLines({ count, watches }: TopicWorkers, nowMs: number): string[] {
  if (count === 0) return [];
  return [
    t('status.thread_workers', { count }),
    ...watches.map((watch) => t('status.thread_worker_line', { name: getCheckShownName(watch.name), elapsed: getCheckStatusElapsedText(nowMs - watch.armedAtMs) })),
  ];
}

/** What a General `/status` or `/list` row says of a topic's state. */
export interface BindingRowState {
  isClosed: boolean;
  isActive: boolean;
  /** The workers the topic's agent watches that still run. */
  workerCount: number;
}

/**
 * @description A General `/status` / `/list` row's state, in ONE language: `🔒 closed`, or the process state with the running workers
 * after it (`⚪ stopped · ⏳ workers: 2`).
 */
export function formatBindingRowState({ isClosed, isActive, workerCount }: BindingRowState): string {
  if (isClosed) return t('status.row_closed');
  const processState = isActive ? t('status.row_running') : t('status.row_stopped');
  return workerCount > 0 ? `${processState} · ${t('status.workersBadge', { count: workerCount })}` : processState;
}

export interface ThreadStatusModelSources {
  /** Live model the adapter itself can name right now (`getCurrentModel`). */
  adapterModel: string | null;
  /** Model the runtime reports it ACTUALLY ran last ({@link AgentRuntimeInfo.model}). */
  runtimeModel: string | null;
  /** Model persisted on the agent row when the session was started. */
  persistedModel: string | null;
}

/**
 * @description Resolve the model `/status` names for a live session, most
 * authoritative source first.
 *
 * The runtime report sits in the MIDDLE on purpose: the Claude tmux backend
 * keeps its model inside the TUI, so its `getCurrentModel` is permanently null
 * and the runtime's self-report is the only model source there — without this
 * step `/status` named no model at all on that whole backend. It must still lose
 * to a live adapter value, which knows about a model switch the runtime has not
 * yet written a turn for.
 *
 * Each step falls through on any FALSY value, not just `null`: an adapter that
 * answers with an empty string knows no model either, and `??` let that empty
 * string win over a real runtime-reported one, rendering a blank `/status` row.
 */
export function getThreadStatusModel({
  adapterModel,
  runtimeModel,
  persistedModel,
}: ThreadStatusModelSources): string | null {
  return adapterModel || runtimeModel || persistedModel || null;
}
