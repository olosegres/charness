import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { McpServer, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
  JSONRPCRequestSchema,
  type CallToolResult,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { longestShutdownMs } from '../shutdown';
import type { StateStore } from '../state';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { appendLimitNote } from '../limitNotes/noteText';
import { keyFromString, tryKeyFromString, type PlatformId, type SessionKey } from '../sessionKey';
import { checkIsBotSkillsEnabled } from '../utils/botSkills';
import { claudeProfileNameMaxLength } from '../utils/claudeProfiles';
import type { ClaudeProfilesReport } from '../utils/claudeUsage';
import {
  buildClaudeProfilesAnswerFingerprint,
  formatClaudeProfilesAnswer,
  formatClaudeProfilesRepeatAnswer,
  formatClaudeProfilesVerboseAnswer,
  type ClaudeProfilesAnswerMemo,
} from '../utils/claudeProfilesAnswer';
import { workerRoleIds, type WorkerRoleId } from '../utils/workerRoles';
import type { SendFilesToThread, SendFilesToThreadOptions, SendFilesToThreadResult } from '../utils/fileSendService';
import { runWithinSendTimeLimit, sendNotSettled, uploadCutOffAdvice } from '../utils/sendTimeLimit';
import { defaultMcpCallTimeoutMs, mcpCallTimeoutHeader, readMcpCallTimeoutMs } from './mcpClientTimeout';
import { telegramPhotoMaxSidePx } from '../utils/fileSendPlan';
import { formatIsoLocalOffset } from '../utils/isoTimestamp';
import { formatLocalDateAndClock } from '../utils/localClock';
import {
  maxDiscreteMessages,
  type DiscreteMessageItem,
  type SendMessagesToThread,
} from '../utils/messageSendService';
import { checkIsAbortError, getAbortError } from '../utils';
import { closeQuestionToolName } from '../utils/openQuestionPlan';
import { maxCheckCommandLength, maxCheckTimeoutSec } from './checkRun';
import {
  defaultCheckStatusEveryMinutes,
  maxCheckStatusCommandLength,
  maxCheckStatusEveryMinutes,
  maxCheckStatusRunDirLength,
  minCheckStatusEveryMinutes,
} from './checkStatus';
import { checkIsCheckSchedule, checkIsReminderSchedule } from './deliveryKind';
import { checkTimeoutSecondsDescription, getScheduleToolWording, isUserRequestedDescription, type ScheduleToolPlatform, type ScheduleToolWording, watchPromiseRule } from './scheduleToolWording';
import { describePhrasedSchedule, describeSchedule, validateScheduleSpec } from './recurrence';
import { checkHasMoreElementsThan, createStrictToolInput, getUnionRefusalMessage, runWithRefusalLogging, type StrictToolInput } from './strictToolInput';
import { createScheduleForThread } from './store';
import { removeScheduleCompletely } from './scheduleRemoval';
import { checkIsWorkerWatch, getWorkerWatchRunDir, workerWatchStatusEveryMinutes } from './workerWatch';
import type { ScheduleRecord, ScheduleSpec } from './types';
import { formatDeprecation, warnLegacyNameOnce } from '../legacyNames';
import {
  answerBodyMaxLength,
  type AnswerRequestArgs,
  type AnswerRequestOutcome,
} from '../requests/answerRequest';
import { answerStyleInstruction } from '../requests/answerStyle';
import {
  getReplyResultLine,
  getSendEndTurnResultLine,
  sendReplyToArgumentDescription,
  sendReplyToArgumentName,
  sendEndTurnArgumentDescription,
  sendEndTurnArgumentName,
  sentReplyRuleShortText,
  sentReplyRuleText,
} from './sentReplyRule';
import { addSentMessageLines, formatSentIdsLine } from '../utils/sentIdsSummary';
import type { RequestAnswerKind } from '../requests/types';
import type { TodoUpdateArgs } from '../todos/merge';
import { todoHistoryMaxItems, todoReadScopes, type TodoReadArgs, type TodoToolOutcome } from '../todos/registry';
import { todoNoteMaxLength, todoPositions, todoRefMaxLength, todoStatuses, todoTitleMaxLength } from '../todos/types';

/**
 * @description The bot-owned MCP server exposes the agent-facing tools —
 * `schedule_create`, `schedule_list`, `schedule_cancel`, `send_file_to_user`,
 * `send_messages_to_user`, `compact_conversation` and `answer_request` — over
 * streamable HTTP on a loopback port. The server is
 * INERT until `bot.ts` wires {@link createSchedulerMcpServer}; this module
 * imports nothing from `bot.ts` (every side effect is injected via
 * {@link SchedulerMcpDeps}).
 *
 * Transport: STATELESS streamable HTTP (`sessionIdGenerator: undefined`) — a
 * research-locked choice (plan S5) that dodges the SDK's session-loss bugs and
 * suits a single local host. The SDK binds one `McpServer` to one transport per
 * connection, so every request builds a FRESH `McpServer` + transport (see
 * {@link buildRequestServer}) that registers the same handlers, and they
 * are closed when the response finishes. MCP cancellation arrives as a separate
 * HTTP notification, so {@link createSchedulerMcpServer} keeps only the active
 * request abort controllers plus one bounded, expiring lifecycle-tombstone cache
 * across those otherwise-stateless transports. A pending-cancellation tombstone
 * handles a cancellation that genuinely leads first registration; a
 * recently-completed tombstone suppresses an unmatched late cancellation only
 * while that key is inactive. An active request always takes precedence so its
 * own legitimate cancellation can abort it even after typed JSON-RPC id reuse.
 *
 * A call is answered with ONE JSON body sent when its result is ready (`enableJsonResponse`), never an SSE stream: the server sends
 * no notifications, and a stream's headers go out a moment after the call comes in. A restart that then cut the connection (every
 * hot reload) reached the client as a broken stream, not as the call's failure: the call waited out the client's timeout, and the
 * agent's turn with it (measured: 60 s in the SDK client and in OpenCode, about 2 min in Claude Code 2.1.331). Cut before its body,
 * a JSON call fails at once on the client — both CLIs told the model the error, neither sent the call again. A shutdown first
 * lets the calls already running finish ({@link SchedulerMcpHandle.stop}'s drain), so a cut is what only an overlong call meets.
 *
 * Auth/scoping: a request carries `Authorization: Bearer <token>`. The token is
 * self-describing — `<scopeB64url>.<hmacHex>` — so the bot need not know every
 * valid scope up front (an OpenCode directory scope is any bound folder). The
 * scope rides in cleartext (base64url) next to an HMAC-SHA256 signature over the
 * decoded scope string; {@link verifySchedulerMcpToken} recomputes the HMAC and
 * compares it timing-safely. A scope is one of:
 *   - `thread:<threadKey>` — a Claude session, pinned to its exact thread.
 *   - `dir:<directory>`    — an OpenCode instance, granular to a bound folder.
 * Every tool call resolves a single target thread from the scope (see
 * {@link resolveTargetThreadKey}) and can only touch that thread's jobs —
 * except `answer_request`, whose request id already names the conversation: it
 * only checks that conversation is inside the scope
 * ({@link checkIsConversationInScope}).
 */

/**
 * Default loopback port for the scheduler MCP server. Zero asks the OS for a
 * free ephemeral port, so independent bot instances never compete for 4097.
 */
export const defaultSchedulerMcpPort = 0;

/** HTTP path the streamable transport is served on (matches the injected `--mcp-config` url, S6). */
export const schedulerMcpPath = '/mcp';

/** Per-registration identity used to isolate equal JSON-RPC request IDs. */
export const schedulerMcpClientIdHeader = 'x-charness-mcp-client-id';

/**
 * The header a pre-rename release put into the MCP config it injected. A running
 * agent keeps the config of its launch, so the server still accepts it; new
 * configs carry {@link schedulerMcpClientIdHeader}.
 */
export const legacySchedulerMcpClientIdHeader = 'x-telegramcode-mcp-client-id';

/**
 * A port that is in use at the start is retried this many times, this far apart,
 * before the bot binds another one. Another port orphans every Claude session
 * launched before (it keeps the MCP address of its launch), and the holder may
 * let go soon: the previous process still exiting, or a short connection of
 * another process that was handed the port as its local one while the bot was
 * down. Together they span the longest stop of the previous process
 * ({@link longestShutdownMs}).
 */
export const schedulerMcpBindRetryDelayMs = 500;
export const schedulerMcpBindRetryCount = Math.ceil(longestShutdownMs / schedulerMcpBindRetryDelayMs);
/**
 * How long a bot shutdown lets the agents' tool calls already running finish before it cuts them. The shutdown's output flush,
 * which runs alongside, first puts the send gate into its drain mode (`enterShutdownDrain`: every send granted at once), so an
 * answer's post and pin take about one Bot API round trip each; what can hold a call longer is a 429 with its `retry_after`, a file
 * upload or a long `send_messages_to_user`. 5 s covers a short wait of that kind and stays well inside the shutdown's watchdog
 * (`DEFAULT_WATCHDOG_MS`, 10 s); a call still running after it is cut.
 */
export const schedulerMcpShutdownDrainMs = 5_000;

/** Pending cancellations and recent completions remain correlatable for this window. */
export const schedulerMcpPendingCancellationTtlMs = 30_000;

/** Global memory bound shared by pending-cancellation and recent-completion tombstones. */
export const schedulerMcpPendingCancellationMax = 1_000;

const schedulerMcpClientIdMaxLength = 128;
const schedulerMcpClientIdPattern = /^[A-Za-z0-9._:-]+$/;

/** Server identity reported in the MCP `initialize` handshake. */
const mcpServerName = 'charness';
const mcpServerVersion = '1.0.0';

/**
 * The skill an orchestrating agent loads in a bot session, as each CLI names it. An ADD-ON, loaded together with the
 * session's own manager skill (which keeps the delivery policy): never «instead of» it, or the bot's skill would switch the
 * owner's or the project's off. A session with no manager skill is sent on to the fallback by the add-on itself.
 */
const managerSkillInstruction =
  'load `charness-orchestration` (Claude Code: `charness:charness-orchestration`) together with your manager skill — it adds the bot\'s tools';

/** The instruction bullets that hold on every platform (the two platform-neutral tools). */
const compactConversationInstruction =
  '• The user EXPLICITLY asks to compact/shrink/summarize this conversation\'s context → compact_conversation. Never on your own judgement.';
const answerRequestInstruction =
  '• A message carries a "[Request <id> · from: …]" header → answer it through answer_request with that id: kind "final" with the full result at the end of your turn, "question" when you need the requester before you can go on (their reply arrives as a new request), "progress" for an interim note. Only question/final close the request. ' +
  answerStyleInstruction;
/** The shared todo registry's bullet (D7) — Telegram topics and Jira issues publish alike. */
const todoInstruction =
  '• BEFORE you start any task (fixes you found yourself included: a failing test, a leak) → todo_update adds it as inWork, naming the area (files, tests). Check the returned board for overlap with other agents. Take the queue top-down; mark items done / dropped at once. A ticket you create in a tracker gets an item with its key in `ref`.';
/**
 * The `charness runners` bullet — present only while a runner is paired or listed in `runners.json`, for Telegram topics and tracker issues alike. The CLI's own `--help` has the job commands. It is the longest
 * line of the Telegram text, and that text is near Claude Code's cut (`claudeCodeInstructionsMaxLength`): every character here is a runner line less, so the `clean` sentence is the shortest that says when (the LAST task of a project folder: one folder is ONE copy on a runner, shared by every task run from it) and what not to do,
 * the sentence on jobs side by side names the two variables a job is given (its ports and its own iOS simulator: `docs/remote-run.md`, «Jobs beside each other») and the command and the alias that reach the others' simulators,
 * and the capability names (`charness runners` shows them per runner) are not spelled out.
 */
const remoteRunInstruction =
  '• Heavy work (test suite, build, e2e run) → run it on a runner, not here: `charness runners` lists them and what each can do; `charness runners run <runner|any> [--needs <capability>] <command>` (iOS: `--needs ios`) runs it in a copy of this project, returns output and exit code (edit files only here). Bind ports from `$REMOTE_RUN_PORT_BASE`, simulator `$REMOTE_RUN_IOS_SIMULATOR_UDID`, never `simctl shutdown all` or `booted`. Longer than your tool timeout: `--bg` after the runner, then `charness runners wait <job id>` in the background. Folder\'s last task closed → `charness runners clean`, never others\' copies; `--help`: the rest.';

/**
 * Claude Code cuts a server's connect-time `instructions` that are longer than this: whatever comes last is lost, silently. Measured, not
 * assumed (commit 39455c20): a Telegram text of 4,029 characters without the remote-run bullet reached an agent with no bullet and no runner
 * line — they began at character 3,932. The Telegram text is within a few hundred characters of it before that bullet, so the runner lines
 * are fitted to the room that is left. Pinned in `todoRegistryMcp.test.ts` (every platform, the skills on and off, 40 runner lines of the
 * longest kind) and `remoteRunMcpInstructions.test.ts`: any bullet that grows past it fails them, as the first, longer wording of the
 * orchestration hint did.
 */
export const claudeCodeInstructionsMaxLength = 4096;

/**
 * The remote-run bullet with one line per runner under it (`mac — macOS 15.1, android, playwright`: the name, the OS, what it could do when
 * last probed): the first `shownCount` runners, and «… and N more» for the rest. The lines are a snapshot taken at connect; `charness
 * runners` has the live state. `shownCount` 0 gives the bullet alone.
 */
function buildRemoteRunInstruction(runnerLines: readonly string[], shownCount: number): string {
  if (shownCount === 0) return remoteRunInstruction;
  const hiddenCount = runnerLines.length - shownCount;
  return [
    remoteRunInstruction,
    '  Runners, as last seen:',
    ...runnerLines.slice(0, shownCount).map((line) => `  – ${line}`),
    ...(hiddenCount > 0 ? [`  – … and ${hiddenCount} more`] : []),
  ].join('\n');
}
const orchestrationInstructionHead = '• You orchestrate detached workers (a `claude -p` / `opencode run` builder, reviewer, researcher) →';
/** What the worker-watch recipe says once a tool is named: shared by both wordings of the Telegram bullet. */
const workerWatchRecipeText =
  'its description has the recipe (checkCommand, cron, status arguments); never `kill -0` alone: it never fires on a hung worker.';

/**
 * The orchestration bullet of a conversation on a tracker that has no scheduling tools (the `test` platform, a key no codec
 * reads): only the manager-skill hint, so with the bot's skills off (`/bot_skills`) there is nothing left of it and `null` drops it.
 */
function buildTrackerOrchestrationInstruction(isBotSkillsEnabled: boolean): string | null {
  return isBotSkillsEnabled ? `${orchestrationInstructionHead} ${managerSkillInstruction}.` : null;
}

/** What a Jira agent does after it armed a worker's watch: the bot stops its idle process and the watch wakes it in the same issue. */
const jiraEndTurnSentence = 'After the launch answer_request "progress", then END your turn: the watch wakes you in this issue when the worker is done (nothing of it is shown there).';

/**
 * The orchestration bullet of a Jira issue: Telegram's (the manager-skill hint dropped with the skills off, the worker-watch
 * recipe — a tool fact — staying) and what differs on an issue: the agent answers `progress`, then ENDS its turn, because the
 * watch wakes it in the same issue and nothing of the watch is shown there.
 */
function buildJiraOrchestrationInstruction(isBotSkillsEnabled: boolean): string {
  return isBotSkillsEnabled
    ? `${orchestrationInstructionHead} ${managerSkillInstruction}. Watch EACH worker with schedule_create — ${workerWatchRecipeText} ${jiraEndTurnSentence}`
    : `${orchestrationInstructionHead} schedule_create to watch EACH worker — ${workerWatchRecipeText} ${jiraEndTurnSentence}`;
}

/** The orchestration bullet of a Telegram topic: the manager-skill hint (dropped with the skills off) and the worker-watch recipe, which is a tool fact and stays. */
function buildTelegramOrchestrationInstruction(isBotSkillsEnabled: boolean): string {
  return isBotSkillsEnabled
    ? `${orchestrationInstructionHead} ${managerSkillInstruction}. Watch EACH worker with schedule_create — ${workerWatchRecipeText}`
    : `${orchestrationInstructionHead} schedule_create to watch EACH worker — ${workerWatchRecipeText}`;
}
/**
 * The `claude_profiles` bullet: one ask per worker (a resume names the session it resumes), the launch environment, the busy answers.
 * Short on purpose — it rides every session's instructions under Claude Code's cap, no longer than the bullet before S3; the tool's
 * description, the answer's first line and the accounts note's own instruction line carry the rest (how to retry when busy, OpenCode by
 * `<provider>/<model>`, `threadKey`, what an `[Accounts …]` note asks).
 */
const claudeProfilesInstruction =
  '• Before you start or resume a child worker → claude_profiles ONCE for it (a resume adds `resumeSessionId`); launch it under the account it names (`CLAUDE_CONFIG_DIR=<configDir>`) with its `workerEnvironment`, else it drains YOUR account. `accountsBusy` / `workersBusy` → launch nothing; do what its first line says.';

/** The longest `lastRunEndedAt` the tool takes: an ISO 8601 instant with fractional seconds and an offset is 35 characters. */
const claudeResumeInstantMaxLength = 40;

/** The longest `resumeSessionId` the tool takes: a Claude UUID is 36 characters, an OpenCode `ses_…` id about 30. */
const claudeResumeSessionIdMaxLength = 128;

/** The longest `threadKey` the tool takes: a serialized conversation key. */
const claudeProfilesThreadKeyMaxLength = 256;

/** What the `claude_profiles` tool asks the bot: the model, and for a resumed session the account it last ran on. */
export interface ClaudeProfilesQuery {
  model: string | null;
  /** The worker's role when nothing the agent follows names its model: the bot answers the role's default (`utils/workerRoles.ts`). Exclusive with `model`. */
  role: WorkerRoleId | null;
  /** The profile the resumed session last ran on; `null` for a new agent. */
  currentProfile: string | null;
  /** The resumed session broke off on a usage limit of `currentProfile`. */
  isStoppedByLimit: boolean;
  /** When the resumed worker's last run ended (epoch ms); `null` = not given, which counts as cold. */
  lastRunEndedAtMs: number | null;
  /** The session id of the worker being resumed (a Claude UUID, an OpenCode `ses_…`): it is left out of the count its resume takes over; `null` = a new worker. */
  resumeSessionId: string | null;
  /** The conversation that asks (the token's `thread:` scope, or the `threadKey` that resolved a folder's); `null` = the bot cannot tell (no mark, no cap). */
  askerThreadKey: string | null;
  /** The folder of a `dir:` scope, known also when it serves several topics and names no conversation; `null` for a `thread:` scope. */
  askerDirectory: string | null;
}

/**
 * @name OptionalBotTools
 * @description The tools a session gets only when their port is wired — the instructions name a tool only when it
 * is offered.
 */
export interface OptionalBotTools {
  isJiraAttachmentToolOffered: boolean;
  /** A Jira session can show files on its issue (`send_file_to_user`, `answer_request`'s `files`). */
  isJiraFileSendOffered: boolean;
  isTodoToolOffered: boolean;
  /** One line per runner that is paired or listed in `runners.json` (`remoteRun/runnerSummary.ts`); none = the instructions do not mention `charness runners`. */
  remoteRunRunnerLines: readonly string[];
}

/** @description Which optional tools `deps` offers. */
function getOptionalBotTools(deps: SchedulerMcpDeps): OptionalBotTools {
  return {
    isJiraAttachmentToolOffered: deps.fetchJiraAttachment !== undefined,
    isJiraFileSendOffered: deps.sendJiraFiles !== undefined,
    isTodoToolOffered: deps.todos !== undefined,
    remoteRunRunnerLines: deps.getRemoteRunRunnerLines?.() ?? [],
  };
}

function buildTelegramInstructions(isTodoToolOffered: boolean, remoteRunInstructionText: string | null, isBotSkillsEnabled: boolean): string {
  return `This MCP lets the agent act on its own Telegram topic.

When to use it:
• Run or finish a plan or task LATER → schedule_create with a self-contained \`prompt\` (fresh session). Not CronCreate / ScheduleWakeup for anything that must happen: they die with your process, which the bot stops when idle. Review / remove jobs → schedule_list / schedule_cancel.
• You produced a file/chart/screenshot/video to deliver → send_file_to_user (images over ${telegramPhotoMaxSidePx} px go as a file). Videos MUST be H.264 .mp4, never as_file/.webm/.mov (else a GIF or no playback).
• You deliver SEVERAL discrete messages, or answer a mid-turn message with no [Request] header (plain text may get lost) → send_messages_to_user; a question with buttons in that step repeats the answer briefly. ${sentReplyRuleShortText}
${compactConversationInstruction}
${isTodoToolOffered ? `${todoInstruction}\n` : ''}• ${watchPromiseRule} Watchdog: cron in this folder, silent on 0; first failure alerts and wakes you with \`prompt\`, exit code and output tail. NEVER build your own watcher (loop, nohup, sleep, tmux, crontab): it dies with your session or a restart.
${buildTelegramOrchestrationInstruction(isBotSkillsEnabled)}
${answerRequestInstruction} An "only when you have a result" header may go unanswered. The requester may not see your plain text: anything they must read goes through answer_request — yet it may show too: never put the answer there.
${claudeProfilesInstruction}${remoteRunInstructionText === null ? '' : `\n${remoteRunInstructionText}`}`;
}

/** What a Jira session's instructions add: the tool that reaches the issue's original files (C10). */
const jiraAttachmentInstruction =
  '• The issue lists a file (an attachment id in the attachments list, or in a placeholder such as "[image: shot.png — attachment 10234]") you need to look at → jira_get_attachment with that id; it saves the original file and returns its path.';

/** What a Jira session's instructions add when it can show files on its issue. */
const jiraFileSendInstruction =
  '• You made a screenshot, a video or a file the requester should see → put its path in answer_request\'s `files`: it is attached to the issue and shown in your answer\'s comment (an image shown, an H.264 .mp4 playing, any other file linked); send_file_to_user posts files in a comment of their own.';

/** What a Jira session's instructions add for scheduling: nothing a fire, a check or a status does is shown on the issue. */
const jiraScheduleInstruction =
  '• Something must happen LATER, or you need a watchdog (a service, build, deploy, URL…) → schedule_create (`onceAt` / `cron` + `prompt`; `checkCommand` runs in this folder, silent while it exits 0, wakes you on the first failure): it resumes you in this issue. ' +
  `${watchPromiseRule} The bot posts nothing on the issue for it; answer the open request only with a result the requester needs. schedule_list / schedule_cancel. NEVER build your own watcher (loop, nohup, sleep, tmux, crontab): it dies with your session or a restart. Not CronCreate / ScheduleWakeup.`;

/** For a conversation on a tracker: the requester sees nothing but the answers; `extraInstructions` name the platform's own tools. */
function buildTrackerInstructions(extraInstructions: readonly string[], orchestrationInstruction: string | null): string {
  return `This MCP connects the agent to the conversation that asked for its work.

When to use it:
${[
  `${answerRequestInstruction} The requester never sees your plain text or tool output: anything they must read goes through answer_request.`,
  ...extraInstructions,
  compactConversationInstruction,
  claudeProfilesInstruction,
  orchestrationInstruction,
].filter((instruction) => instruction !== null).join('\n')}

Each tool's own description has the exact argument recipe.`;
}

/**
 * Connect-time `instructions` returned in the MCP `initialize` handshake — a
 * short, high-level pointer the client surfaces to the agent BEFORE any call.
 * Deliberately use-case oriented (when to reach for this server, what it can do)
 * and does NOT repeat the per-tool argument recipes: each tool's own description
 * already carries those in full. Kept terse on purpose.
 *
 * @description The connect-time instructions for a session of `platform`: only
 * a Telegram or a Jira session has the scheduling tools and only a Telegram one the send-to-topic tools, so only their
 * instructions name them (Jira connector plan J2, D18 — superseded for `schedule_*` by the Jira scheduling plan); an
 * optional tool is named only where it is offered. With the bot's skills off for the session
 * (`isBotSkillsEnabled`, `/bot_skills`) the orchestration bullet no longer tells it to load `charness-orchestration`.
 */
export function buildMcpServerInstructions(platform: PlatformId | null, offered: OptionalBotTools, isBotSkillsEnabled: boolean): string {
  const render = (remoteRunInstructionText: string | null): string => {
    if (platform === 'telegram') return buildTelegramInstructions(offered.isTodoToolOffered, remoteRunInstructionText, isBotSkillsEnabled);
    const remoteRunInstructions = remoteRunInstructionText === null ? [] : [remoteRunInstructionText];
    if (platform !== 'jira') return buildTrackerInstructions([
      "• No scheduler here: never say “I'm watching” (a release, a reply to a comment) or promise to notify or remind.",
      ...remoteRunInstructions,
    ], buildTrackerOrchestrationInstruction(isBotSkillsEnabled));
    return buildTrackerInstructions([
      ...(offered.isJiraAttachmentToolOffered ? [jiraAttachmentInstruction] : []),
      ...(offered.isJiraFileSendOffered ? [jiraFileSendInstruction] : []),
      jiraScheduleInstruction,
      ...(offered.isTodoToolOffered ? [todoInstruction] : []),
      ...remoteRunInstructions,
    ], buildJiraOrchestrationInstruction(isBotSkillsEnabled));
  };
  const runnerCount = offered.remoteRunRunnerLines.length;
  if (runnerCount === 0) return render(null);
  // As many runners as the room under Claude Code's cap leaves; the bullet itself always stays (its `runners` command is the full list).
  for (let shownCount = runnerCount; shownCount > 0; shownCount -= 1) {
    const text = render(buildRemoteRunInstruction(offered.remoteRunRunnerLines, shownCount));
    if (text.length <= claudeCodeInstructionsMaxLength) return text;
  }
  return render(buildRemoteRunInstruction(offered.remoteRunRunnerLines, 0));
}

/** Max characters of a free-text job name / prompt accepted by a tool (defensive bound). */
const maxNameLength = 200;
const maxPromptLength = 8000;
/**
 * The most array elements and object keys a tool call's arguments may hold; the SDK sets no limit by itself, so one call could
 * exhaust the bot's memory while it is checked. The largest valid call holds a few hundred. An array sent as a JSON string is
 * one element to the SDK, so {@link coerceJsonArrayArg} counts what it unpacks.
 */
export const maxToolInputElements = 10_000;

// ─── scope + token ───────────────────────────────────────────────────

/**
 * @name SchedulerScope
 * @description The authorisation scope a token grants. `thread` pins to one exact
 * thread (Claude); `dir` grants the whole bound directory (OpenCode), where a
 * single bound thread is implicit and >1 forces an explicit `threadKey` arg.
 */
export type SchedulerScope =
  | { kind: 'thread'; threadKey: string }
  | { kind: 'dir'; directory: string };

/** Read the configured scheduler MCP port once, mirroring the OPENCODE_URL env read. */
export function getSchedulerMcpPort(): number {
  const raw = process.env.SCHEDULER_MCP_PORT;
  if (!raw) return defaultSchedulerMcpPort;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535
    ? parsed
    : defaultSchedulerMcpPort;
}

/**
 * @description Resolve the scheduler MCP listen port with a fixed precedence:
 * an explicit env port (`SCHEDULER_MCP_PORT`, a non-zero {@link getSchedulerMcpPort})
 * WINS; else the port persisted from a prior boot (so an ephemeral port, once
 * chosen, is reused — the registrations injected into agent sessions point at
 * it, and an ephemeral port changing every restart would orphan them); else `0`
 * (ask the OS for a fresh ephemeral port). A persisted `0` / non-positive value
 * is ignored (nothing worth reusing).
 */
export function resolveSchedulerMcpPort(
  envPort: number,
  persistedPort: number | undefined,
): number {
  if (envPort !== defaultSchedulerMcpPort) return envPort;
  if (persistedPort !== undefined && persistedPort > 0) return persistedPort;
  return defaultSchedulerMcpPort;
}

/**
 * @description The platform of the conversations a scope reaches. A `dir:`
 * scope is an OpenCode registration, which only Telegram topics use today. A
 * thread key no codec reads gets the narrower, platform-neutral tool set.
 */
export function getSchedulerScopePlatform(scope: SchedulerScope): PlatformId | null {
  if (scope.kind === 'dir') return 'telegram';
  return tryKeyFromString(scope.threadKey)?.platform ?? null;
}

/** Serialise a scope to its canonical cleartext form (the string the HMAC signs). */
export function serializeSchedulerScope(scope: SchedulerScope): string {
  return scope.kind === 'thread' ? `thread:${scope.threadKey}` : `dir:${scope.directory}`;
}

/** Parse the canonical cleartext scope string back into a {@link SchedulerScope}, or `null`. */
export function parseSchedulerScope(serialized: string): SchedulerScope | null {
  const sep = serialized.indexOf(':');
  if (sep <= 0) return null;
  const kind = serialized.slice(0, sep);
  const rest = serialized.slice(sep + 1);
  if (rest.length === 0) return null;
  if (kind === 'thread') return { kind: 'thread', threadKey: rest };
  if (kind === 'dir') return { kind: 'dir', directory: rest };
  return null;
}

/** HMAC-SHA256(secret, message) as lowercase hex. */
function computeHmacHex(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message).digest('hex');
}

/**
 * @description Mint a bearer token for a scope: `<scopeB64url>.<hmacHex>`. The
 * scope rides in cleartext (base64url of the canonical scope string) so the
 * verifier can recover it without a lookup table; the HMAC over the DECODED
 * scope string is the unforgeable part. Document/keep in sync with
 * {@link verifySchedulerMcpToken}.
 */
export function buildSchedulerMcpToken(secret: string, scope: SchedulerScope): string {
  const serialized = serializeSchedulerScope(scope);
  const scopeB64 = Buffer.from(serialized, 'utf8').toString('base64url');
  const signature = computeHmacHex(secret, serialized);
  return `${scopeB64}.${signature}`;
}

/**
 * @description Verify a bearer token and recover its scope. Splits on the single
 * `.`, base64url-decodes the scope half, recomputes the HMAC over the decoded
 * scope string, and compares it to the token's signature with a constant-time
 * {@link timingSafeEqual} (equal-length hex buffers). Returns the parsed scope on
 * success, or `null` for any malformed / tampered token. A tampered scope half
 * changes the HMAC input so the recomputed signature won't match; a tampered
 * signature half fails the compare directly.
 */
export function verifySchedulerMcpToken(secret: string, token: string): SchedulerScope | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const scopeB64 = token.slice(0, dot);
  const providedSignature = token.slice(dot + 1);

  let serialized: string;
  try {
    serialized = Buffer.from(scopeB64, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const scope = parseSchedulerScope(serialized);
  if (!scope) return null;

  const expectedSignature = computeHmacHex(secret, serialized);
  // timingSafeEqual throws on length mismatch, so length-gate first (hex of a
  // SHA-256 is always 64 chars, but a tampered token could be any length).
  const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
  const providedBuffer = Buffer.from(providedSignature, 'utf8');
  if (expectedBuffer.length !== providedBuffer.length) return null;
  if (!timingSafeEqual(expectedBuffer, providedBuffer)) return null;

  return scope;
}

/** Pull the bearer token out of an `Authorization` header value, or `null`. */
export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

// ─── deps + thread resolution ────────────────────────────────────────

/**
 * @name SchedulerMcpDeps
 * @description Everything the MCP server needs from the outside, injected so the
 * module stays free of `bot.ts` imports. `store` is the real {@link StateStore}
 * (schedule getters + the create path live on it / its store helper); `armJob`
 * and `disarmJob` are the engine's timer controls; `getThreadsForDirectory`
 * resolves a `dir` scope to the threads bound to that folder; `getThreadAdapterName`
 * snapshots the adapter to start after a rebind; `getSecret` returns the persisted
 * HMAC secret; `port` overrides the env-derived listen port (tests pass `0`).
 */
export interface SchedulerMcpDeps {
  store: StateStore;
  armJob: (record: ScheduleRecord) => void;
  disarmJob: (jobId: string) => void;
  /** Thread keys bound to a directory (OpenCode instance), serialised strings. */
  getThreadsForDirectory: (directory: string) => string[];
  /** Last-used adapter name for a thread, for the `lastAdapterName` snapshot. */
  getThreadAdapterName: (threadKey: string) => string | undefined;
  /**
   * Unpin these messages of the thread — the old alert pins of a cancelled check — and resolve with the ids that are STILL
   * pinned and worth another try (Telegram did not answer, asked to slow down, failed). A message that is gone, was never
   * pinned or cannot be unpinned any more is final: it is not in the list. Never rejects.
   */
  unpinMessages: (threadKey: string, messageIds: readonly number[]) => Promise<number[]>;
  /** Delete a message of the thread (best-effort: one that is gone or too old to delete is skipped) — a cancelled check's status line. */
  deleteMessage: (threadKey: string, messageId: number) => Promise<void>;
  /**
   * Send 1..10 files/images from the thread's bound folder back into the topic.
   * Path-safety, type classification, and the album/size decision live in the
   * reusable `fileSendService`; this surface only routes the resolved thread +
   * args and relays the `{ ok }` summary/error to the agent.
   */
  sendFilesToThread: SendFilesToThread;
  /**
   * Deliver a batch of DISCRETE messages into the thread's topic — each string
   * becomes its OWN Telegram message (never merged), for cases where the agent
   * wants several separate messages (e.g. a per-item news digest). The paced
   * send + `/clear` tracking live in the injected `bot.ts` closure; this surface
   * only routes the resolved thread + messages and relays the `{ ok }` summary.
   */
  sendMessagesToThread: SendMessagesToThread;
  /**
   * Arm an agent-triggered compaction for the resolved thread (F1). The bot
   * compacts the session's context once the CURRENT turn finishes (it never
   * compacts mid-turn). Returns a short status the tool relays to the agent —
   * `ok:false` when there is no active agent session to compact.
   */
  compactConversation: (threadKey: string) => { ok: boolean; message: string };
  /** Resolves once the conversation is open again after a start of the bot, where that follows the start; a few seconds at most. */
  waitForConversation?: (threadKey: string) => Promise<void>;
  /**
   * `close_question`: the agent of the conversation `threadKey` ends a question of its own that nobody answered with a button or a reply —
   * the one in message `messageId`, or without an id the only open one. Resolves what the agent reads; nothing to close is no error.
   */
  closeQuestion: (threadKey: string, request: CloseQuestionRequest) => Promise<string>;
  /**
   * `jira_get_attachment`: download one attachment of the Jira issue the conversation `threadKey` names (Jira
   * prompt context C10). Supplied by the Jira connector, which stays lazily loaded; absent on an instance
   * without it, and then the tool is not offered.
   */
  fetchJiraAttachment?: (threadKey: string, attachmentId: string) => Promise<{ ok: true; message: string } | { ok: false; error: string }>;
  /**
   * `task_queue` (S4c): the task queue as the agent of the conversation `threadKey` sees it (`trackers/taskQueueText.ts`). Supplied with the
   * Jira connector; absent without it, and then the queue tools are not offered.
   */
  readTaskQueue?: (threadKey: string) => string;
  /**
   * `task_queue_decide` (S4c): a person's answer to this conversation's queue offer, as its agent read their reply — accepted only while a
   * person's queue reply is open in the conversation (else `refused`); resolves the agent-facing result.
   */
  decideTaskQueue?: (threadKey: string, decision: 'take' | 'wait') => Promise<string>;
  /**
   * `send_file_to_user` in a Jira session: attach files of the issue's folder to the issue `threadKey` names and post a
   * comment that shows them — the issue's outbound `deliverFile`. Supplied by the Jira connector; absent without it,
   * and then a Jira session is not offered the tool.
   */
  sendJiraFiles?: SendFilesToThread;
  /**
   * `claude_profiles`: the signed-in Claude account profiles with their usage windows and the one a process of
   * `query.model` should run on (`getClaudeLaunchPick`, `utils/claudeUsage.ts`); the bot refreshes the snapshots on
   * demand before answering. Offered on every platform (a child process is launched the same way everywhere); the
   * tool is absent when the port is.
   */
  listClaudeProfiles?: (query: ClaudeProfilesQuery) => Promise<ClaudeProfilesReport>;
  /**
   * The accounts note (`limitNotes/`): what the result of a send tool (`send_messages_to_user`, `send_file_to_user`,
   * `answer_request`) of the conversation `threadKey` carries as its last block, or `null` when none is due. Taking it counts as
   * delivered: the result goes back to the agent at once. Absent = no note is ever added.
   */
  takeLimitNoteForSend?: (threadKey: string) => string | null;
  /**
   * The last full `claude_profiles` answer each conversation saw (`utils/claudeProfilesAnswer.ts`): a call with nothing changed that
   * moves a pick answers the verdict and «as in your call N min ago». The composition root forgets a conversation where its agent loses
   * its context. Absent = every answer is full.
   */
  claudeProfilesAnswers?: ClaudeProfilesAnswerMemo;
  /** The agent of the conversation `threadKey` called `claude_profiles` (it looked, and it orchestrates workers). */
  noteLimitProfilesCall?: (threadKey: string) => void;
  /** The agent of the conversation `threadKey` armed a worker watch (`schedule_create` of a check `checkIsWorkerWatch` reads as one): it orchestrates workers. */
  noteLimitWorkerWatch?: (threadKey: string) => void;
  /**
   * The id of the request a job armed now is armed under in the conversation `threadKey` — the one its agent works on
   * (`pickRequestToArmUnder`), or `undefined` when none is open: `schedule_create` records it on the job
   * (`ScheduleRecord.requestId`) — the request the job's fires ride and that waits for it. Absent = no job carries one.
   */
  getArmingRequestId?: (threadKey: string) => string | undefined;
  /**
   * One line per runner `charness runners run` can use — paired or in `runners.json` (`remoteRun/runnerSummary.ts`): name, OS, what it could do
   * when last probed. Asked at every connect, so a runner added, removed or paused shows in the next session's instructions; absent or empty =
   * the instructions do not mention the runners.
   */
  getRemoteRunRunnerLines?: () => readonly string[];
  /**
   * Where the surface leaves one diagnostic line when it REFUSES a tool call for an unknown input key. The SDK checks
   * the input before any of the bot's code runs, so without this a client that adds a key of its own to every call
   * would fail every call with no trace on the operator's side. Must not throw; absent = nothing is logged.
   */
  logDiagnostic?: (line: string) => void;
  /**
   * `todo_update` / `todo_read`: the conversation's published todo list (`todos/registry.ts`). Offered to Telegram
   * and Jira sessions; absent = the tools are not offered.
   */
  todos?: {
    update: (threadKey: string, args: TodoUpdateArgs) => Promise<TodoToolOutcome>;
    read: (threadKey: string, args: TodoReadArgs) => Promise<TodoToolOutcome>;
  };
  /**
   * Deliver an agent's answer to a request and apply the close rules
   * (`answer_request`). The surface passes the scope check in; the rules live in
   * `requests/answerRequest.ts`.
   */
  answerRequest: (args: AnswerRequestArgs) => Promise<AnswerRequestOutcome>;
  /**
   * Resolves once the boot has re-attached the surviving sessions and rebuilt
   * their per-thread state. The server serves BEFORE that (so a session spawned
   * at boot is born with it), and a tool that reads session state awaits this
   * first — otherwise a surviving session calling it in that window would be
   * told it has no active session.
   */
  whenSessionsRestored: () => Promise<void>;
  getSecret: () => Promise<string>;
  /** Listen port; defaults to {@link getSchedulerMcpPort}. Tests pass `0` for ephemeral. */
  port?: number;
  /** How a `port` in use is waited out before falling back; defaults to {@link schedulerMcpBindRetryCount} × {@link schedulerMcpBindRetryDelayMs}. */
  portBindRetry?: { count: number; delayMs: number };
}

/**
 * @name SchedulerMcpStopOptions
 * @description `drainMs`: how long the stop lets the calls already running finish before it cuts them (absent or 0: cut at once).
 */
export interface SchedulerMcpStopOptions {
  drainMs?: number;
}

/**
 * @name SchedulerMcpHandle
 * @description The running server's control surface. `port` is the actually-bound
 * port (resolved after `start`, important when the caller passed `0`).
 */
export interface SchedulerMcpHandle {
  start(): Promise<void>;
  /**
   * Stop serving: no new connection is taken, idle ones close at once and a connection closes as soon as its running call ends.
   * A call that still comes in is refused (503) before any tool runs — over a kept-alive connection, or over one a client opened
   * just before the stop and had not sent its request on yet (Node counts such a connection busy, so no close reaches it: the
   * refusal is its only guard). The calls already running get `drainMs` to finish (their agents then get their results); whatever
   * still runs after it is cut — a cut call fails at once on its client.
   */
  stop(options?: SchedulerMcpStopOptions): Promise<void>;
  /** The bound port, available after `start` resolves. */
  readonly port: number;
  /** The digest of the tool definitions and instructions a session of `platform` connects to (see {@link getBotMcpToolDigest}). */
  getToolDigest(platform: PlatformId | null, isBotSkillsEnabled: boolean): string;
}

/**
 * The parts of a tool definition an MCP client sees at connect, as {@link McpServer.registerTool} takes them. The input
 * is a {@link StrictToolInput}: a tool registered with a plain raw shape would have an unknown key stripped unseen.
 */
interface ToolRegistration<InputArgs extends StrictToolInput> {
  title?: string;
  description?: string;
  inputSchema: InputArgs;
}

/**
 * What the tool registrars need of an {@link McpServer}: the registration call
 * alone, its result unused — so a recorder that only notes the definition (the
 * digest) satisfies it next to the real server.
 */
interface ToolRegistrar {
  registerTool<InputArgs extends StrictToolInput>(
    name: string,
    config: ToolRegistration<InputArgs>,
    callback: ToolCallback<InputArgs>,
  ): void;
}

/** The parts of a tool definition an MCP client sees — what {@link getBotMcpToolDigest} hashes. */
export interface BotMcpToolDefinition {
  name: string;
  title: string | undefined;
  description: string | undefined;
  /** The input schema's top-level parameter names, sorted. */
  inputKeys: string[];
}

/**
 * @description Hash what a client caches when it connects — the server
 * instructions and the tool definitions it would list — into a stable id of
 * "what this bot build offers a session of one platform". Lifecycle plan L4:
 * persisted when a json-stream process starts and compared when the process is
 * adopted after a bot restart, since the stateless server cannot tell a running
 * client that any of it changed.
 */
export function buildBotMcpToolDigest(instructions: string, definitions: readonly BotMcpToolDefinition[]): string {
  const canonical = [...definitions]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(({ name, title, description, inputKeys }) => ({ name, title: title ?? '', description: description ?? '', inputKeys }));
  return createHash('sha256').update(JSON.stringify({ instructions, tools: canonical })).digest('hex');
}

/** @description What a tool handler knows of the call it answers, beside the MCP SDK's own `extra`. */
interface BotToolCall {
  /** Aborts when the client cancels the call or its connection closes. */
  signal: AbortSignal | undefined;
  /** How long the client waits for the answer (`mcpClientTimeout.ts`). */
  clientTimeoutMs: number;
}

/** A scope of no conversation, and a call of no client: only the digest registers against them, and it never runs a handler. */
const digestScope: SchedulerScope = { kind: 'dir', directory: '' };
const digestCall: BotToolCall = { signal: undefined, clientTimeoutMs: defaultMcpCallTimeoutMs };

/**
 * @description The digest of the tools a session of `platform` gets — built by
 * the SAME registration the request path runs, recorded instead of served, so
 * a tool added, renamed, re-described or re-shaped changes it and nothing else
 * has to be kept in step by hand.
 */
export function getBotMcpToolDigest(deps: SchedulerMcpDeps, platform: PlatformId | null, isBotSkillsEnabled: boolean): string {
  return buildBotMcpToolDigest(buildMcpServerInstructions(platform, getOptionalBotTools(deps), isBotSkillsEnabled), getBotMcpToolDefinitions(deps, platform));
}

/**
 * @description The tool definitions a session of `platform` gets, recorded from the SAME registration the request
 * path runs (never a handler): what the digest hashes, and what a test reads the tools' names and descriptions from.
 */
export function getBotMcpToolDefinitions(deps: SchedulerMcpDeps, platform: PlatformId | null): BotMcpToolDefinition[] {
  const definitions: BotMcpToolDefinition[] = [];
  const recorder: ToolRegistrar = {
    registerTool: (name, config) => {
      definitions.push({ name, title: config.title, description: config.description, inputKeys: Object.keys(config.inputSchema.shape).sort() });
    },
  };
  registerBotTools(recorder, deps, digestScope, platform, digestCall);
  return definitions;
}

/**
 * @name ResolveThreadResult
 * @description Outcome of mapping a scope (+ optional `threadKey` arg) to a single
 * target thread. `error` carries a readable message surfaced as an MCP tool error.
 */
type ResolveThreadResult = { ok: true; threadKey: string } | { ok: false; error: string };

/**
 * @description Resolve the single thread a tool call targets, from its scope and
 * an optional caller-supplied `threadKey`:
 *  - `thread` scope → that exact thread; a supplied `threadKey` must match it.
 *  - `dir` scope → the threads bound to the directory: exactly 1 → implicit;
 *    >1 → `threadKey` REQUIRED and must be one of them; 0 → error.
 * Pure given the injected `getThreadsForDirectory`.
 */
export function resolveTargetThreadKey(
  scope: SchedulerScope,
  suppliedThreadKey: string | undefined,
  getThreadsForDirectory: (directory: string) => string[],
): ResolveThreadResult {
  if (scope.kind === 'thread') {
    if (suppliedThreadKey && suppliedThreadKey !== scope.threadKey) {
      return {
        ok: false,
        error: `threadKey "${suppliedThreadKey}" does not match this session's thread (${scope.threadKey})`,
      };
    }
    return { ok: true, threadKey: scope.threadKey };
  }

  const bound = getThreadsForDirectory(scope.directory);
  if (bound.length === 0) {
    return { ok: false, error: `no thread is bound to directory "${scope.directory}"` };
  }
  if (bound.length === 1) {
    if (suppliedThreadKey && suppliedThreadKey !== bound[0]) {
      return {
        ok: false,
        error: `threadKey "${suppliedThreadKey}" is not bound to directory "${scope.directory}"`,
      };
    }
    return { ok: true, threadKey: bound[0] };
  }
  // >1 bound thread → an explicit, valid threadKey is mandatory.
  if (!suppliedThreadKey) {
    return {
      ok: false,
      error:
        `directory "${scope.directory}" has ${bound.length} bound threads; ` +
        `pass threadKey (one of: ${bound.join(', ')})`,
    };
  }
  if (!bound.includes(suppliedThreadKey)) {
    return {
      ok: false,
      error: `threadKey "${suppliedThreadKey}" is not bound to directory "${scope.directory}"`,
    };
  }
  return { ok: true, threadKey: suppliedThreadKey };
}

// ─── tool input schemas + spec building ──────────────────────────────

/** The optional target thread every topic-scoped tool takes (a `dir:` scope with several bound threads needs it). */
const threadKeyArgSchema = z
  .string()
  .optional()
  .describe('Target thread "<chatId>:<threadId>". Required when a directory scope has more than one bound thread.');

/**
 * The arguments of `schedule_create` both platforms take, with `wording`'s own descriptions where the platforms differ. The
 * key order is the order an agent reads the tool's schema in: Telegram's is the original and must not move.
 */
function buildScheduleCreateCommonShape(wording: ScheduleToolWording) {
  return {
    name: z.string().min(1).max(maxNameLength).describe(wording.nameDescription),
    cron: z
      .string()
      .optional()
      .describe(
        '5-field host-local cron expression for a RECURRING job (e.g. "0 9 * * 1-5"). ' +
          'For a single future run use onceAt instead, NOT a cron (a cron has no year and would ' +
          'fire on the same date every year). Omit onceAt when you pass cron.',
      ),
    onceAt: z
      .string()
      .optional()
      .describe(
        'ISO 8601 instant for a ONE-SHOT run (e.g. "2026-06-07T09:00:00"). This is the right field for ' +
          '"run it once at <time>". Omit cron AND repeatCount when you pass onceAt — a one-shot always runs ' +
          'exactly once.',
      ),
    repeatCount: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Number of CRON fires before the job auto-deletes (N-times recurring). ONLY for cron jobs. ' +
          'Do NOT set it for a one-shot (onceAt) — a one-shot already runs exactly once, so repeatCount ' +
          'is ignored there.',
      ),
    prompt: z
      .string()
      .min(1)
      .max(maxPromptLength)
      .describe(
        'The prompt forwarded to the agent at fire time (for a check: only when the check fails, after ' +
          'the failure details). Make it SELF-CONTAINED — the future run starts ' +
          'with no memory of this conversation. Bake in everything it needs: the plan file path + scope, ' +
          'whether to delegate to a sub-agent, and any constraints. Put the WORK in the prompt; do the ' +
          'investigation later, when it fires.',
      ),
    checkCommand: z.string().max(maxCheckCommandLength).optional().describe(wording.checkCommandDescription),
    checkTimeoutSeconds: z
      .number()
      .int()
      .positive()
      .max(maxCheckTimeoutSec)
      .optional()
      .describe(checkTimeoutSecondsDescription),
    statusWorkerRunDir: z.string().max(maxCheckStatusRunDirLength).optional().describe(wording.statusWorkerRunDirDescription),
    statusCommand: z.string().max(maxCheckStatusCommandLength).optional().describe(wording.statusCommandDescription),
    statusEveryMinutes: z
      .number()
      .int()
      .min(minCheckStatusEveryMinutes)
      .max(maxCheckStatusEveryMinutes)
      .optional()
      .describe(wording.statusEveryMinutesDescription),
  };
}

/** A Telegram topic's `schedule_create`: the common arguments, the person's mark `/sleep` keeps a job by, the deprecated pin switch and the target thread. */
const scheduleCreateTelegramInput = createStrictToolInput({
  ...buildScheduleCreateCommonShape(getScheduleToolWording('telegram')),
  isUserRequested: z.boolean().optional().describe(isUserRequestedDescription),
  isPinSilent: z
    .boolean()
    .optional()
    .describe('DEPRECATED, has no effect: scheduled messages and check alerts are never pinned. Do not pass it.'),
  threadKey: threadKeyArgSchema,
});

/**
 * A tracker conversation's `schedule_create`: the common arguments only — no `threadKey` (a tracker session's token names
 * its one conversation, as `send_file_to_user` there) and no `isPinSilent` (deprecated, and nothing is pinned on a tracker).
 */
const scheduleCreateTrackerInput = createStrictToolInput(buildScheduleCreateCommonShape(getScheduleToolWording('jira')));

/** The arguments the `schedule_create` handler reads: a tracker session never passes the three Telegram-only ones. */
type ScheduleCreateArgs = z.infer<typeof scheduleCreateTelegramInput>;

const scheduleListTelegramInput = createStrictToolInput({ threadKey: threadKeyArgSchema });
const scheduleListTrackerInput = createStrictToolInput({});

const scheduleCancelIdSchema = z.string().min(1).describe('The schedule id to cancel (from schedule_list).');
const scheduleCancelTelegramInput = createStrictToolInput({ id: scheduleCancelIdSchema, threadKey: threadKeyArgSchema });
const scheduleCancelTrackerInput = createStrictToolInput({ id: scheduleCancelIdSchema });

/**
 * Coerces an ARRAY tool argument into an actual array before validation. Some
 * MCP bridges (observed: Claude-agent harnesses AND OpenCode) serialize an array
 * argument as a raw JSON STRING (`'["a","b"]'`, or a mixed
 * `'[{"path":"p"},"txt"]'`) instead of a JSON array, which a plain `z.array()`
 * rejects. Accept: a real array (pass-through), a JSON-array string (parsed —
 * per-element validation still runs on the union afterward), or a single plain
 * string (wrapped into a one-element array). An unpacked array of more than
 * {@link maxToolInputElements} elements is refused here, before it is checked.
 */
const coerceJsonArrayArg = (value: unknown, context: z.RefinementCtx): unknown => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    let unpacked: unknown;
    try {
      unpacked = JSON.parse(trimmed);
    } catch {
      return value;
    }
    if (!checkHasMoreElementsThan(unpacked, maxToolInputElements)) return unpacked;
    context.addIssue({ code: 'custom', message: `more than the maximum of ${maxToolInputElements} elements` });
    return z.NEVER;
  }
  return [value];
};

/** Some MCP bridges send a number as a string; anything else is left for the schema to refuse. */
const coerceIntegerArg = (value: unknown): unknown => (typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value);

/** `reply_to` of `send_messages_to_user` and of a Telegram `answer_request`. */
const replyToArg = z.preprocess(coerceIntegerArg, z.number().int().positive()).optional().describe(sendReplyToArgumentDescription);

/** What both send tools' `as_file` argument adds: the size rule, and when to set it by hand. */
const asFileBigImageHint =
  `An image over ${telegramPhotoMaxSidePx} px on its longest side is sent this way without it; ` +
  'set it for a smaller image whose text must stay crisp.';

const sendFileShape = {
  paths: z.preprocess(
    coerceJsonArrayArg,
    z
      .array(z.string().min(1))
      .min(1)
      .max(10),
  )
    .describe(
      'Files to send, as 1..10 paths RELATIVE to this topic\'s bound folder (absolute paths are accepted ' +
        'only if they resolve inside it). A path outside the folder is rejected and nothing is sent. ' +
        '2..10 paths are delivered as ONE album.',
    ),
  caption: z
    .string()
    .optional()
    .describe('Optional caption (Telegram caps it at 1024 chars; longer is trimmed). For an album it rides the first file.'),
  as_file: z
    .boolean()
    .optional()
    .describe(
      `Explicitly force sendDocument (original quality, no inline preview), including for MP4s that use sendVideo by default. ${asFileBigImageHint}`,
    ),
  threadKey: threadKeyArgSchema,
};
const sendFileInput = createStrictToolInput(sendFileShape);

/**
 * One batch item: EITHER a plain non-empty string (text-only message,
 * backward-compatible with the original string-array tool) OR an object that may
 * carry a text body, an attachment `path`, or both. The object is CLOSED: an
 * agent that writes `filePath` for `path` must be told, not silently sent as a
 * text-only message. The `.refine` rejects an all-empty object so a stray `{}`
 * never posts nothing.
 */
const sendMessageItemObjectSchema = createStrictToolInput({
  text: z
    .string()
    .optional()
    .describe(
      'Message body. On an ATTACHMENT item (path set) it is the media caption, trimmed to 1024 chars — put long ' +
        'prose in its OWN text-only item instead of an attachment caption.',
    ),
  path: z
    .string()
    .optional()
    .describe(
      "Optional attachment, RELATIVE to this topic's bound folder (an absolute path is accepted only if it " +
        'resolves inside it; a path outside is rejected). Supported photos and MP4 videos are sent as native ' +
        `media (an image over ${telegramPhotoMaxSidePx} px on its longest side as a file, since Telegram would shrink it), ` +
        'GIFs as animations, and everything else as a document.',
    ),
  as_file: z
    .boolean()
    .optional()
    .describe(`Force sendDocument for THIS attachment (original quality, no inline preview), including for MP4s. ${asFileBigImageHint}`),
}).refine(
  (item) => (item.text?.trim().length ?? 0) > 0 || (item.path?.trim().length ?? 0) > 0,
  { message: 'each message object must set a non-empty text or path' },
);

const sendMessageShape = {
  messages: z
    .preprocess(
      coerceJsonArrayArg,
      z
        .array(z.union([z.string().min(1), sendMessageItemObjectSchema], { error: getUnionRefusalMessage }))
        .min(1)
        .max(maxDiscreteMessages),
    )
    .describe(
      `1..${maxDiscreteMessages} items; EACH item is posted as its OWN separate Telegram message, in order (never ` +
        'merged). An item is EITHER a plain string (a text message) OR an object {text?, path?, as_file?}. When ' +
        `path is set the item is delivered as an ATTACHMENT: photos up to ${telegramPhotoMaxSidePx} px on the longest side ` +
        'render inline (a bigger image goes as a file at full resolution, Telegram would shrink it), .gif uses ' +
        'sendAnimation, and .mp4 uses sendVideo (other video containers like .mov/.webm render as a GIF, so remux ' +
        'to .mp4 first); everything else is a document, and text becomes the media caption (trimmed to 1024 chars ' +
        '— send long prose as its OWN ' +
        "text-only item). path is RELATIVE to this topic's bound folder; as_file forces the document override. " +
        'Use this when you deliberately want several distinct messages (e.g. a per-item news digest: one message ' +
        'per headline). What it delivers IS your reply: never print it again as plain text (the tool\'s Note). Text supports ' +
        'the usual markdown (links, bold); an over-long text item is split automatically.',
    ),
  [sendReplyToArgumentName]: replyToArg,
  [sendEndTurnArgumentName]: z.boolean().optional().describe(sendEndTurnArgumentDescription),
  threadKey: threadKeyArgSchema,
};
const sendMessageInput = createStrictToolInput(sendMessageShape);

/**
 * The three valid call shapes, appended to structural errors so a bad first call
 * teaches the corrected next call (the model spirals when an error says only what
 * is wrong, not what shape to use instead — observed in the live transcript).
 */
const scheduleRecipes =
  'Recipes — one-shot: pass onceAt (ISO), omit cron and repeatCount. ' +
  'Recurring: pass cron, omit onceAt. ' +
  'Recurring N times: pass cron and repeatCount, omit onceAt.';

/**
 * @description Collapse an optional free-text field to `undefined` when it is
 * absent OR blank (empty / whitespace-only). MCP bridges can render an omitted
 * optional as an empty string (`cron=""` on a one-shot, `onceAt=""` on a cron),
 * and an empty string must NOT count as a supplied value for the exactly-one-of
 * check. Trimming also tolerates accidental surrounding whitespace.
 */
function normalizeOptionalArg(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * @name BuildSpecResult
 * @description Outcome of turning the create-tool args into a {@link ScheduleSpec}.
 * `note` carries a non-fatal advisory surfaced alongside a successful create
 * (e.g. a `repeatCount` ignored on a one-shot). `error` is a readable validation
 * message (exactly-one-of, bad cron / past one-shot) surfaced as an MCP tool error.
 */
type BuildSpecResult = { ok: true; spec: ScheduleSpec; note?: string } | { ok: false; error: string };

/**
 * @description Validate the create args and build a {@link ScheduleSpec}: exactly
 * one of `cron`/`onceAt` (empty/whitespace fields normalised away first); then run
 * the shared {@link validateScheduleSpec} (cron parse + min-interval + past-one-shot).
 * `nowMs` is injected so the past-one-shot check is deterministic.
 *
 * A `repeatCount` supplied alongside `onceAt` is IGNORED (not rejected): a one-shot
 * is by definition a single run, so the count is meaningless there. The model
 * naturally reaches for `repeatCount: 1` to express "run once" and, when that was
 * a hard error, spiralled into absurd counts / a wrong-year cron workaround
 * (live transcript). Accepting the natural call removes that failure mode; the
 * returned `note` teaches the agent the field was redundant.
 */
export function buildSpecFromCreateArgs(
  args: { cron?: string; onceAt?: string; repeatCount?: number },
  nowMs: number,
): BuildSpecResult {
  const cron = normalizeOptionalArg(args.cron);
  const onceAt = normalizeOptionalArg(args.onceAt);
  const { repeatCount } = args;

  if (cron && onceAt) {
    return { ok: false, error: `Pass either cron OR onceAt, not both. ${scheduleRecipes}` };
  }
  if (!cron && !onceAt) {
    return { ok: false, error: `Pass exactly one of cron or onceAt. ${scheduleRecipes}` };
  }

  let note: string | undefined;
  if (onceAt && repeatCount !== undefined) {
    note = 'repeatCount was ignored — a one-shot (onceAt) always runs exactly once.';
  }

  const spec: ScheduleSpec = cron
    ? { kind: 'cron', cronExpr: cron, ...(repeatCount !== undefined ? { remainingRuns: repeatCount } : {}) }
    : { kind: 'once', onceAtIso: onceAt as string };

  const validationError = validateScheduleSpec(spec, nowMs);
  if (validationError) return { ok: false, error: validationError };
  return { ok: true, spec, note };
}

// ─── tool result helpers ─────────────────────────────────────────────

/** Wrap text as a successful MCP tool result (plain text content block). */
function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/** Wrap a readable message as an MCP tool ERROR result the agent relays to the user. */
function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * The result text of a send tool, with the accounts note as its last block when one is due for the conversation `threadKey`
 * (`limitNotes/`): the bot cuts it from the tool-result block it shows in the topic. Without the port, the text as it is.
 */
function addLimitNoteToResult(deps: SchedulerMcpDeps, threadKey: string, text: string): string {
  const note = deps.takeLimitNoteForSend?.(threadKey) ?? null;
  return note === null ? text : appendLimitNote(text, note);
}

/**
 * Report an ambiguous delivery without inviting MCP clients to retry it. The message is in the structured half too: of a result that
 * has both halves Claude Code 2.1.357 hands the model only `structuredContent`, OpenCode 1.18.30 only the text (measured, TGC-58).
 */
function deliveryUnknownResult(message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { kind: 'deliveryUnknown', retryable: false, message },
  };
}

/** One-line human summary of a record for `schedule_list` / create confirmations. */
function summarizeRecord(record: ScheduleRecord): string {
  // Local-offset ISO, never `toISOString()`'s UTC `Z`: the operator declared a
  // timezone and the agent reads this back to them, so a next-run stamp in some
  // other zone than the one the job actually fires in is actively misleading.
  const next = record.nextRunAt !== null ? formatIsoLocalOffset(record.nextRunAt) : 'none';
  const pausedNote = record.isPaused ? ' [paused]' : '';
  const checkNote = checkIsCheckSchedule(record)
    ? `; check: \`${record.checkCommand ?? ''}\` (${record.isCheckFailing ? 'FAILING' : 'passing'})`
    : '';
  const hasStatusSource = record.statusWorkerRunDir !== undefined || record.statusCommand !== undefined;
  const statusNote = hasStatusSource ? `; status every ${record.statusEveryMinutes ?? defaultCheckStatusEveryMinutes} min` : '';
  const userNote = record.isUserRequested === true ? '; asked for by the user' : '';
  return `${record.name} (id: ${record.id}) — ${describeSchedule(record.spec)}${checkNote}${statusNote}${userNote}; next run: ${next}${pausedNote}`;
}

/**
 * The `schedule_create` confirmation, which also lands in the topic as a tool result: one line a person reads, with WHAT and
 * WHEN («Scheduled "Nightly build": daily at 02:00; next: 2026-06-07 02:00» / «Scheduled "API health": checks every 5m; next:
 * …») and, on the next, the id the agent needs to cancel it. The «next» stamp is the instance-local time, so a schedule that
 * was read in the wrong timezone shows at once; a cron nothing phrases shows only that (never the raw expression), and a
 * one-shot's phrase already is its time. The command and the status rhythm are in `schedule_list`.
 */
function summarizeCreated(record: ScheduleRecord): string {
  const isCheck = checkIsCheckSchedule(record);
  const phrase = describePhrasedSchedule(record.spec);
  const parts: string[] = [];
  if (phrase !== null) parts.push(isCheck ? `checks ${phrase}` : phrase);
  else if (isCheck) parts.push('checks');
  if (record.spec.kind === 'cron' && record.nextRunAt !== null) parts.push(`next: ${formatLocalDateAndClock(record.nextRunAt)}`);
  return `Scheduled "${record.name}": ${parts.join('; ')}\nid: ${record.id}`;
}

// ─── tool handlers (scope-bound) ─────────────────────────────────────

/**
 * @description Register the three scoped tools onto a fresh {@link McpServer}.
 * Every handler resolves the target thread from `scope` first (scope isolation),
 * then operates only on that thread's jobs. Bound to `deps` + the request's
 * verified `scope`. `platform` picks the wording and the input shape (`scheduleToolWording.ts`): a Telegram
 * topic's original, or a tracker conversation's (no `threadKey`, no `isPinSilent`, nothing said of a topic).
 */
function registerSchedulerTools(server: ToolRegistrar, deps: SchedulerMcpDeps, scope: SchedulerScope, platform: ScheduleToolPlatform): void {
  const wording = getScheduleToolWording(platform);
  const isTracker = platform === 'jira';
  const handleCreate = async (args: ScheduleCreateArgs): Promise<CallToolResult> => {
    const resolved = resolveTargetThreadKey(scope, args.threadKey, deps.getThreadsForDirectory);
    if (!resolved.ok) return errorResult(resolved.error);

    const nowMs = Date.now();
    const built = buildSpecFromCreateArgs(args, nowMs);
    if (!built.ok) return errorResult(built.error);

    let threadKey: SessionKey;
    try {
      threadKey = keyFromString(resolved.threadKey);
    } catch {
      return errorResult(`invalid threadKey "${resolved.threadKey}"`);
    }

    const checkCommand = normalizeOptionalArg(args.checkCommand);
    const givenRunDir = normalizeOptionalArg(args.statusWorkerRunDir);
    const statusCommand = normalizeOptionalArg(args.statusCommand);
    if (givenRunDir !== undefined && statusCommand !== undefined) {
      return errorResult('statusWorkerRunDir and statusCommand are alternatives — pass ONE status source.');
    }
    const notes = built.note ? [built.note] : [];
    // A worker watch armed without its status arguments (an older recipe): the run directory is the command's own, so the
    // status line still comes and the watch reads as one (`getWorkerWatchRunDir`). Only when no status source was given.
    const commandRunDir = checkCommand !== undefined && givenRunDir === undefined && statusCommand === undefined ? getWorkerWatchRunDir(checkCommand) : null;
    const inferredRunDir = commandRunDir !== null && commandRunDir.length <= maxCheckStatusRunDirLength ? commandRunDir : undefined;
    const statusWorkerRunDir = givenRunDir ?? inferredRunDir;
    const statusEveryMinutes = args.statusEveryMinutes ?? (inferredRunDir === undefined ? undefined : workerWatchStatusEveryMinutes);
    if (inferredRunDir !== undefined) {
      notes.push(`statusWorkerRunDir was set to "${inferredRunDir}" (the run directory of the command's \`find\`) and statusEveryMinutes to ${statusEveryMinutes}: pass both yourself when you arm a worker watch.`);
    }
    if (!checkCommand && args.checkTimeoutSeconds !== undefined) {
      notes.push('checkTimeoutSeconds was ignored — it only applies with checkCommand.');
    }
    const hasStatusSource = statusWorkerRunDir !== undefined || statusCommand !== undefined;
    if (!checkCommand && hasStatusSource) {
      notes.push('statusWorkerRunDir / statusCommand was ignored — a status line only comes with checkCommand.');
    }
    const isStatusKept = checkCommand !== undefined && hasStatusSource;
    if (args.statusEveryMinutes !== undefined && !isStatusKept) {
      notes.push('statusEveryMinutes was ignored — it only applies with checkCommand and a status source (statusWorkerRunDir or statusCommand).');
    }

    // The request this job is armed under: it decides which request a fire rides and whether the request waits for the job.
    const requestId = deps.getArmingRequestId?.(resolved.threadKey);
    const created = await createScheduleForThread(deps.store, {
      threadKey,
      name: args.name,
      spec: built.spec,
      prompt: args.prompt,
      createdBy: 'agent',
      nowMs,
      lastAdapterName: deps.getThreadAdapterName(resolved.threadKey),
      ...(checkCommand
        ? { deliveryKind: 'check' as const, checkCommand, checkTimeoutSec: args.checkTimeoutSeconds }
        : {}),
      ...(isStatusKept ? { statusWorkerRunDir, statusCommand, statusEveryMinutes } : {}),
      ...(requestId === undefined ? {} : { requestId }),
      // Written on every job the agent creates, so a job without it is one made before the mark existed (`ScheduleRecord.isUserRequested`).
      isUserRequested: args.isUserRequested === true,
    });
    if (!created.ok) {
      // The cap counts only the agent-prompt jobs `schedule_list` shows, so the
      // plain sentence is the whole truth: every slot it names is one this agent
      // can see and cancel itself.
      return errorResult(
        `cannot create: thread already has the maximum of ${created.limit} schedules`,
      );
    }

    const record = created.record;
    deps.armJob(record);
    // A worker watch is what an agent that launches detached workers arms: the conversation orchestrates them (`limitNotes/`).
    if (checkIsWorkerWatch(record)) deps.noteLimitWorkerWatch?.(resolved.threadKey);
    const noteSuffix = notes.map((note) => `\n\nℹ️ ${note}`).join('');
    return textResult(`${summarizeCreated(record)}${noteSuffix}`);
  };
  const createDefinition = { title: 'Create a scheduled prompt', description: wording.createDescription };
  if (isTracker) server.registerTool('schedule_create', { ...createDefinition, inputSchema: scheduleCreateTrackerInput }, handleCreate);
  else server.registerTool('schedule_create', { ...createDefinition, inputSchema: scheduleCreateTelegramInput }, handleCreate);

  const handleList = async (args: { threadKey?: string }): Promise<CallToolResult> => {
    const resolved = resolveTargetThreadKey(scope, args.threadKey, deps.getThreadsForDirectory);
    if (!resolved.ok) return errorResult(resolved.error);

    let threadKey: SessionKey;
    try {
      threadKey = keyFromString(resolved.threadKey);
    } catch {
      return errorResult(`invalid threadKey "${resolved.threadKey}"`);
    }

    // Reminders are invisible to the agent BY DESIGN: a `/reminders` job is
    // bot-local (posted + pinned, no session touched), so listing one here
    // would describe it to the agent as a "scheduled prompt" it could act on —
    // and `schedule_cancel` below would let it delete something the operator
    // created with buttons and never handed to any agent.
    const records = deps.store
      .getThreadSchedules(threadKey)
      .filter((record) => !checkIsReminderSchedule(record));
    if (records.length === 0) {
      return textResult(wording.listEmptyText);
    }
    const lines = records.map((record, index) => `${index + 1}. ${summarizeRecord(record)}`);
    return textResult(lines.join('\n'));
  };
  const listDefinition = { title: 'List scheduled prompts', description: wording.listDescription };
  if (isTracker) server.registerTool('schedule_list', { ...listDefinition, inputSchema: scheduleListTrackerInput }, handleList);
  else server.registerTool('schedule_list', { ...listDefinition, inputSchema: scheduleListTelegramInput }, handleList);

  const handleCancel = async (args: { id: string; threadKey?: string }): Promise<CallToolResult> => {
    const resolved = resolveTargetThreadKey(scope, args.threadKey, deps.getThreadsForDirectory);
    if (!resolved.ok) return errorResult(resolved.error);

    const record = deps.store.getSchedules()[args.id];
    // Scope isolation: the record must exist AND belong to the resolved thread.
    // A reminder answers the SAME "not found" as a missing id rather than a new
    // error kind: `schedule_list` never showed it, so from the agent's side it
    // genuinely does not exist, and a distinct refusal would only tell it there
    // is an id here worth retrying.
    if (!record || record.threadKey !== resolved.threadKey || checkIsReminderSchedule(record)) {
      return errorResult(wording.getCancelNotFoundText(args.id));
    }

    // The job goes with what it left in the topic: the alert pins an earlier version recorded, its status line.
    const removal = await removeScheduleCompletely(deps, args.id);
    const cleanedUp: string[] = [];
    if (removal !== null) {
      if (removal.unpinnedAlertCount > 0) cleanedUp.push(`its ${removal.unpinnedAlertCount} pinned alert(s) unpinned`);
      if (removal.stillPinnedAlertCount > 0) cleanedUp.push(`${removal.stillPinnedAlertCount} pinned alert(s) could not be unpinned (Telegram did not answer — unpin by hand)`);
      if (removal.isStatusLineDeleted) cleanedUp.push('its status line deleted');
    }
    const cleanupNote = cleanedUp.length > 0 ? `; ${cleanedUp.join('; ')}` : '';
    return textResult(`Cancelled "${record.name}" (id: ${record.id})${cleanupNote}.`);
  };
  const cancelDefinition = { title: 'Cancel a scheduled prompt', description: wording.cancelDescription };
  if (isTracker) server.registerTool('schedule_cancel', { ...cancelDefinition, inputSchema: scheduleCancelTrackerInput }, handleCancel);
  else server.registerTool('schedule_cancel', { ...cancelDefinition, inputSchema: scheduleCancelTelegramInput }, handleCancel);
}

/**
 * @description Send the files, and answer before the client gives up on the call (`utils/sendTimeLimit.ts`): an upload that did not
 * finish in time is taken back and certainly did not arrive; one Telegram has but did not confirm in time is of unknown outcome.
 */
function sendFilesWithinClientTimeout(
  sendFilesToThread: SendFilesToThread,
  threadKey: string,
  options: SendFilesToThreadOptions,
  clientTimeoutMs: number,
): Promise<SendFilesToThreadResult> {
  return runWithinSendTimeLimit(clientTimeoutMs, options.signal, async (timeLimit) => {
    const journalPrefix = `[send] ${threadKey} send_file_to_user (${options.paths.join(', ')})`;
    try {
      const result = await timeLimit.settleInTime(sendFilesToThread(threadKey, { ...options, signal: timeLimit.signal }));
      if (result !== sendNotSettled) return result;
      console.warn(`${journalPrefix}: delivery unknown — no answer from Telegram when the time of the call ran out`);
      return {
        ok: false,
        kind: 'deliveryUnknown',
        error: 'Telegram did not confirm the delivery before the time of this call ran out: it may already be in the topic. Do not send it again unless the user says it is missing.',
      };
    } catch (error) {
      if (!timeLimit.checkIsTimeUp() || !checkIsAbortError(error)) throw error;
      console.warn(`${journalPrefix}: not sent — the time of the call ran out before the upload finished`);
      return { ok: false, error: `Not sent: the time of this call ran out before the upload finished, so nothing reached the topic. ${uploadCutOffAdvice}` };
    }
  });
}

/**
 * @description Register the agent→Telegram `send_file_to_user` tool onto a fresh
 * {@link McpServer}. Kept separate from {@link registerSchedulerTools} so the
 * scheduler tools stay cohesive. Like every tool here it resolves the target
 * thread from `scope` first (scope isolation — the agent can never name another
 * topic); the actual path-safety + Telegraf send live in `deps.sendFilesToThread`.
 */
function registerFileSendTool(
  server: ToolRegistrar,
  deps: SchedulerMcpDeps,
  scope: SchedulerScope,
  { signal: requestSignal, clientTimeoutMs }: BotToolCall,
): void {
  server.registerTool(
    'send_file_to_user',
    {
      title: 'Send a file or image to this topic',
      description:
        'Send one or more files/images from THIS topic\'s bound folder back to the user in the topic. ' +
        'Use it to deliver a generated chart, screenshot, report, etc. Paths are relative to the bound ' +
        `folder; a path outside it is rejected and nothing is sent. Images (.png/.jpg/.jpeg/.webp) up to ${telegramPhotoMaxSidePx} px ` +
        'on the longest side preview inline; a bigger one goes as a document at its original resolution, because ' +
        'Telegram would shrink it as a photo and blur a screenshot\'s text. .gif autoplays, and a single .mp4 uses ' +
        'sendVideo by default. as_file:true is the explicit sendDocument ' +
        'override for previewable media; no fake audio track is needed for a silent MP4. Everything else arrives ' +
        'as a document. VIDEO RULE: to deliver a playable video, pass a .mp4 path and do NOT set as_file — any other ' +
        'container (.mov/.webm/.mkv) or a document fallback makes Telegram render it as a GIF instead; remux to .mp4 first ' +
        '(e.g. `ffmpeg -i in.webm -c:v libx264 -pix_fmt yuv420p -movflags +faststart out.mp4`; if no full ffmpeg is ' +
        'installed, `npm i ffmpeg-static` provides one — Playwright\'s bundled ffmpeg has no H.264 encoder). ' +
        '2..10 paths use sendMediaGroup: eligible photos and MP4 videos stay native in ' +
        `all-video and mixed photo/video groups; as_file:true, any animation/document, an image over ${telegramPhotoMaxSidePx} px or an over-cap photo makes ` +
        'the whole album documents — which turns its MP4s into GIFs, so send videos in their own call. ' +
        'If a send fails, say so and give the file\'s path in your reply, then go on with the work — never stop over it. ' +
        'Caption is optional (trimmed to 1024 chars; on the first album item).',
      inputSchema: sendFileInput,
    },
    async (args, extra) => {
      const signal = requestSignal
        ? AbortSignal.any([extra.signal, requestSignal])
        : extra.signal;
      const resolved = resolveTargetThreadKey(scope, args.threadKey, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      if (signal.aborted) throw getAbortError(signal);

      const result = await sendFilesWithinClientTimeout(deps.sendFilesToThread, resolved.threadKey, {
        paths: args.paths,
        caption: args.caption,
        asFile: args.as_file,
        ...(scope.kind === 'dir' ? { authorizedWorkDir: scope.directory } : {}),
        signal,
      }, clientTimeoutMs);
      if (result.ok) return textResult(addLimitNoteToResult(deps, resolved.threadKey, result.summary));
      return 'kind' in result && result.kind === 'deliveryUnknown'
        ? deliveryUnknownResult(result.error)
        : errorResult(result.error);
    },
  );
}

/**
 * @description Register the agent→Telegram `send_messages_to_user` tool onto a
 * fresh {@link McpServer}. The discrete-message sibling of `send_file_to_user`:
 * each array element is delivered as its OWN Telegram message (never merged),
 * for a per-item digest and similar, and the answer to a mid-turn user message. Like every tool here it resolves the target
 * thread from `scope` first (scope isolation); the paced send lives in
 * `deps.sendMessagesToThread`.
 */
function registerMessageSendTool(
  server: ToolRegistrar,
  deps: SchedulerMcpDeps,
  scope: SchedulerScope,
  { signal: requestSignal, clientTimeoutMs }: BotToolCall,
): void {
  server.registerTool(
    'send_messages_to_user',
    {
      title: 'Send messages to this topic (several separate ones, or the answer to a mid-turn message)',
      description:
        'Deliver a batch of DISCRETE messages into THIS topic — each item of `messages` is posted as its own ' +
        'separate Telegram message, in order (never merged). Use it when you deliberately want several messages ' +
        'instead of one, e.g. a per-item news digest (header, a date separator, then one message per headline), ' +
        'or to answer a mid-turn user message (see the Note). ' +
        'An item is EITHER a plain string (text message) OR an object {text?, path?, as_file?} — set `path` to ' +
        `attach ONE file (RELATIVE to this topic's bound folder): photos up to ${telegramPhotoMaxSidePx} px on the longest side ` +
        'render inline (a bigger image goes as a file at full resolution, Telegram would shrink it), .gif uses ' +
        'sendAnimation, and .mp4 uses sendVideo (.mov/.webm render as a GIF, so remux to .mp4 first); everything ' +
        'else is a document, and `text` ' +
        'becomes the media caption (trimmed to 1024 chars — send long prose as its OWN text-only item). ' +
        '`as_file:true` forces the document override for that attachment. Markdown (links, bold) works on text ' +
        'items; an over-long text item is split automatically. Note: the answer to a user message that arrived while you ' +
        'were working (mid-turn) and carries no [Request] header (one with it is answered through answer_request) goes ' +
        'through this tool (a message that needs no reply too: acknowledge it briefly) — plain text mid-turn can be lost ' +
        'into hidden reasoning — and if the same step asks a native question, repeat the answer briefly in the ' +
        `question's text. ${sentReplyRuleText}`,
      inputSchema: sendMessageInput,
    },
    async (args, extra) => {
      const signal = requestSignal
        ? AbortSignal.any([extra.signal, requestSignal])
        : extra.signal;
      const resolved = resolveTargetThreadKey(scope, args.threadKey, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      if (signal.aborted) throw getAbortError(signal);

      // Map the wire shape (snake-case `as_file`) to the service's item type.
      const items: DiscreteMessageItem[] = args.messages.map((item) =>
        typeof item === 'string'
          ? item
          : {
              ...(item.text !== undefined ? { text: item.text } : {}),
              ...(item.path !== undefined ? { path: item.path } : {}),
              ...(item.as_file !== undefined ? { asFile: item.as_file } : {}),
            },
      );

      const replyToMessageId = args[sendReplyToArgumentName];
      const result = await runWithinSendTimeLimit(clientTimeoutMs, signal, (timeLimit) => deps.sendMessagesToThread(resolved.threadKey, {
        messages: items,
        ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
        ...(scope.kind === 'dir' ? { authorizedWorkDir: scope.directory } : {}),
        timeLimit,
        origin: 'send_messages_to_user',
      }));
      /** The ids of what landed, and what became of `reply_to`, under the result's own text — of every kind of result. */
      const idsLine = formatSentIdsLine(result.sentItems ?? [], items.length, result.replyOutcome);
      const replyLine = getReplyResultLine(result.replyOutcome, replyToMessageId);
      const addMessageLines = (text: string): string => addSentMessageLines(text, idsLine, replyLine);
      if (result.ok) {
        // The `end_turn` line: the confirmation the bot's Claude hook ends the turn on, only when every item landed (TGC-69).
        const endTurnLine = getSendEndTurnResultLine({ isEndTurn: args[sendEndTurnArgumentName] === true, undeliveredCount: result.undeliveredCount });
        const summary = addMessageLines(result.summary);
        return textResult(addLimitNoteToResult(deps, resolved.threadKey, endTurnLine === null ? summary : `${summary}\n${endTurnLine}`));
      }
      return 'kind' in result && result.kind === 'deliveryUnknown'
        ? deliveryUnknownResult(addMessageLines(result.error))
        : errorResult(addMessageLines(result.error));
    },
  );
}

/**
 * @description Register the agent→bot `compact_conversation` tool (F1). Like
 * every tool here it resolves the target thread from `scope` first (scope
 * isolation — the agent can only compact ITS OWN topic's session). The actual
 * arm + deferred compaction lives in `deps.compactConversation`; this surface
 * only routes the resolved thread and relays the status text.
 */
function registerCompactConversationTool(server: ToolRegistrar, deps: SchedulerMcpDeps, scope: SchedulerScope): void {
  server.registerTool(
    'compact_conversation',
    {
      title: 'Compact this conversation',
      description:
        'Compact (summarize) THIS topic\'s own session context so the conversation can continue in a ' +
        'smaller window. Call this ONLY when the user EXPLICITLY asks to compact / shrink / summarize the ' +
        'context (e.g. "compact our conversation", "сожми контекст") — never on your own judgement, and ' +
        'never to "clean up". It does NOT compact mid-turn: it arms compaction and returns immediately; the ' +
        'bot runs the real compaction the moment this turn finishes. There is nothing for you to do ' +
        'afterwards — do not call it again for the same request.',
      inputSchema: createStrictToolInput({
        reason: z
          .string()
          .optional()
          .describe('Optional short note on why the user asked to compact (for the bot log only).'),
      }),
    },
    async (args) => {
      // A surviving session may call this before boot re-attached it.
      await deps.whenSessionsRestored();
      const resolved = resolveTargetThreadKey(scope, undefined, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      if (args.reason) console.log(`[compact_conversation] ${resolved.threadKey}: ${args.reason}`);
      await deps.waitForConversation?.(resolved.threadKey);
      const outcome = deps.compactConversation(resolved.threadKey);
      return outcome.ok ? textResult(outcome.message) : errorResult(outcome.message);
    },
  );
}

/** Why an agent closes its own question. */
const closeQuestionReasons = ['answered', 'not_needed'] as const;

/** @description What `close_question` asks for: which question, and why it is over. */
export interface CloseQuestionRequest {
  messageId?: number;
  reason: (typeof closeQuestionReasons)[number];
}

const closeQuestionShape = {
  message_id: z
    .preprocess(coerceIntegerArg, z.number().int().positive())
    .optional()
    .describe('The message id of the question, as the result of your question and the note on the user\'s message name it. Leave it out while only one question is open. For this call only, never for the user.'),
  reason: z
    .enum(closeQuestionReasons)
    .describe('answered: the user answered it in an ordinary message · not_needed: you do not need an answer any more.'),
  threadKey: threadKeyArgSchema,
};
const closeQuestionInput = createStrictToolInput(closeQuestionShape);

/**
 * @description Register the agent→bot `close_question` tool: the agent never waits for the answer to its question, so an answer given in
 * ordinary words closes nothing by itself. Which question is meant and what its message says is `connectors/telegram/commands/openQuestions.ts`'s.
 */
function registerCloseQuestionTool(server: ToolRegistrar, deps: SchedulerMcpDeps, scope: SchedulerScope): void {
  server.registerTool(
    closeQuestionToolName,
    {
      title: 'Close your open question',
      description:
        'End a question you asked with your question tool that still stands open in this topic: call it once the user answered it in an ' +
        'ordinary message (reason "answered"; act on the answer), or once it no longer matters (reason "not_needed"). Its buttons and its ' +
        'pin go. An answer by a button or a reply to the question closes it by itself: then there is nothing to call. The user sees all of this in the topic: never write ' +
        'to them that a question is closed, needs no closing or is still open, and never name a message id.',
      inputSchema: closeQuestionInput,
    },
    async (args) => {
      // The open questions of an older bot version become this one's while the sessions are restored.
      await deps.whenSessionsRestored();
      const resolved = resolveTargetThreadKey(scope, args.threadKey, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      const outcome = await deps.closeQuestion(resolved.threadKey, { messageId: args.message_id, reason: args.reason });
      return textResult(`${outcome} This is for you alone: do not tell the user about it.`);
    },
  );
}

/** The most items one `todo_update` call may name, and the longest `order` — a stand-up list is a few items (D1). */
const todoUpdateMaxItems = 30;
const todoOrderMaxIds = 100;

const todoItemPatchSchema = createStrictToolInput({
  id: z
    .string()
    .trim()
    .regex(/^t\d+$/)
    .optional()
    .describe('The item to change ("t3", from your list). Leave it out to ADD a new item.'),
  title: z
    .string()
    .max(todoTitleMaxLength)
    .optional()
    .describe('Task-sized and concrete: name the area (files, tests). Required for a new item.'),
  status: z
    .enum(todoStatuses)
    .optional()
    .describe('queued (default for a new item) · inWork (you are on it) · done · dropped (will not be done — the way to remove an item).'),
  note: z.string().max(todoNoteMaxLength).optional().describe('A short note other agents should know (what is left, a blocker). An empty note removes it.'),
  ref: z
    .string()
    .max(todoRefMaxLength)
    .optional()
    .describe('A tracker key / id / link the item stands for, e.g. the bug ticket you just created. An empty ref removes it.'),
  position: z.enum(todoPositions).optional().describe('Put the item first or last among the open ones (a new item goes last by default).'),
});

const todoUpdateShape = {
  items: z
    .preprocess(coerceJsonArrayArg, z.array(todoItemPatchSchema).max(todoUpdateMaxItems))
    .optional()
    .describe('Items to add (no id) or change (id + only the fields that change). Nothing disappears by omission: set status dropped to remove one.'),
  order: z
    .preprocess(coerceJsonArrayArg, z.array(z.string().trim().min(1)).max(todoOrderMaxIds))
    .optional()
    .describe('Open item ids in the wanted queue order; the ones left out keep their relative order after them.'),
  threadKey: threadKeyArgSchema,
};
const todoUpdateInput = createStrictToolInput(todoUpdateShape);

const todoReadShape = {
  scope: z
    .enum(todoReadScopes)
    .optional()
    .describe('own (default): your list · project: the whole board of the project\'s other topics (what they work on now).'),
  includeHistory: z.boolean().optional().describe(`With scope own: also list older closed items (done / dropped), up to ${todoHistoryMaxItems}.`),
  threadKey: threadKeyArgSchema,
};
const todoReadInput = createStrictToolInput(todoReadShape);

/**
 * @description Register `todo_update` / `todo_read` (shared todo registry D3–D5): the published list of the
 * conversation the token names — never another one; the rules live in `todos/registry.ts`.
 */
function registerTodoTools(
  server: ToolRegistrar,
  deps: SchedulerMcpDeps,
  todos: NonNullable<SchedulerMcpDeps['todos']>,
  scope: SchedulerScope,
): void {
  server.registerTool(
    'todo_update',
    {
      title: 'Update your published todo list',
      description:
        'Publish what you are doing so the agents in the project\'s other topics see it and never fix the same thing ' +
        'unknowingly (and you see theirs). Stand-up level: a few task-sized items, never micro-steps (those stay in ' +
        'your own todo tool). Add an item as inWork BEFORE you start any task, self-found fixes included (a failing ' +
        'test, a leak), naming the area concretely; mark it done / dropped as soon as it is. An UPSERT: an item ' +
        'without id is new; with an id only the fields given change. A call with no items and no order confirms the ' +
        'list is still accurate. The result names the items this call changed (a queued one with its place), your list\'s counts and ' +
        'what changed in the project\'s other topics since you last saw them — todo_read shows your whole list.',
      inputSchema: todoUpdateInput,
    },
    async (args) => {
      const resolved = resolveTargetThreadKey(scope, args.threadKey, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      const outcome = await todos.update(resolved.threadKey, {
        ...(args.items === undefined ? {} : { items: args.items }),
        ...(args.order === undefined ? {} : { order: args.order }),
      });
      return outcome.ok ? textResult(outcome.message) : errorResult(outcome.error);
    },
  );

  server.registerTool(
    'todo_read',
    {
      title: 'Read your published todo list',
      description:
        'Your published todo list (in work, the queue in order, recently done) and what changed in the project\'s other ' +
        'topics since you last saw them; with includeHistory also your older closed items; with scope project the whole board ' +
        'of the other topics.',
      inputSchema: todoReadInput,
    },
    async (args) => {
      const resolved = resolveTargetThreadKey(scope, args.threadKey, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      const outcome = await todos.read(resolved.threadKey, {
        ...(args.scope === undefined ? {} : { scope: args.scope }),
        ...(args.includeHistory === undefined ? {} : { includeHistory: args.includeHistory }),
      });
      return outcome.ok ? textResult(outcome.message) : errorResult(outcome.error);
    },
  );
}

/**
 * `jira_get_attachment`: the issue is the conversation this session's token names — never an argument —
 * so a file of any other issue cannot be asked for, however the id got into the agent's head.
 */
function registerJiraAttachmentTool(
  server: ToolRegistrar,
  deps: SchedulerMcpDeps,
  fetchJiraAttachment: NonNullable<SchedulerMcpDeps['fetchJiraAttachment']>,
  scope: SchedulerScope,
): void {
  server.registerTool(
    'jira_get_attachment',
    {
      title: 'Get a Jira attachment',
      description:
        'Download the ORIGINAL of one attachment of THIS issue and get the local path it was saved at. The ' +
        'attachment ids are in the issue\'s attachments list and in placeholders like ' +
        '"[image: shot.png — attachment 10234]". There is no size limit. What you do with the file is up to ' +
        'you: view an image with your file-reading tool, take frames or the audio of a video with ffmpeg ' +
        '(when it is on your PATH). Only this issue\'s own attachments can be fetched.',
      inputSchema: createStrictToolInput({
        attachmentId: z.string().min(1).describe('The attachment id, e.g. "10234" from "[image: shot.png — attachment 10234]".'),
      }),
    },
    async (args) => {
      await deps.whenSessionsRestored();
      const resolved = resolveTargetThreadKey(scope, undefined, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      const outcome = await fetchJiraAttachment(resolved.threadKey, args.attachmentId);
      return outcome.ok ? textResult(outcome.message) : errorResult(outcome.error);
    },
  );
}

/**
 * `task_queue` and `task_queue_decide` (S4c): the conversation is the one this session's token names — never an argument. The rule that
 * only a person's reply may decide is the tool's own (it refuses otherwise) and is said in its description: no MCP instructions line.
 */
function registerTaskQueueTools(
  server: ToolRegistrar,
  deps: SchedulerMcpDeps,
  readTaskQueue: NonNullable<SchedulerMcpDeps['readTaskQueue']>,
  decideTaskQueue: NonNullable<SchedulerMcpDeps['decideTaskQueue']>,
  scope: SchedulerScope,
): void {
  server.registerTool(
    'task_queue',
    {
      title: 'Read the task queue',
      description:
        'Read the bot\'s task queue as this issue sees it: the cap and the slots in use, the running issues per project (the newest of ' +
        'each project that runs several), the waiting issues in start order with this issue\'s place, and this issue\'s offer of a slot ' +
        '(the issue it would pause, since when, answered or not). Issues are named by key, priority and age only.',
      inputSchema: createStrictToolInput({}),
    },
    async () => {
      await deps.whenSessionsRestored();
      const resolved = resolveTargetThreadKey(scope, undefined, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      return textResult(readTaskQueue(resolved.threadKey));
    },
  );
  server.registerTool(
    'task_queue_decide',
    {
      title: 'Decide this issue\'s queue offer',
      description:
        'Record a person\'s answer to this issue\'s offer of a slot, as you read their reply in this issue: "take" — pause the offered ' +
        'issue and start this one now (the result names the issue paused); "wait" — not urgent, it waits in the queue. Only while a ' +
        'person\'s reply to the queue question is open in this issue; never on your own judgement — otherwise it is refused.',
      inputSchema: createStrictToolInput({
        decision: z.enum(['take', 'wait']).describe('"take" to pause the offered issue and start now, "wait" to keep the queue order.'),
      }),
    },
    async (args) => {
      await deps.whenSessionsRestored();
      const resolved = resolveTargetThreadKey(scope, undefined, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      return textResult(await decideTaskQueue(resolved.threadKey, args.decision));
    },
  );
}

/**
 * @description Whether a token's scope covers a conversation (serialized key): a
 * `thread:` token covers exactly its thread, a `dir:` token every thread bound to
 * its directory. Unlike {@link resolveTargetThreadKey} it never picks a target —
 * the request id already names the conversation, this only checks the caller may
 * act on it.
 */
export function checkIsConversationInScope(
  scope: SchedulerScope,
  conversationKey: string,
  getThreadsForDirectory: (directory: string) => string[],
): boolean {
  if (scope.kind === 'thread') return scope.threadKey === conversationKey;
  return getThreadsForDirectory(scope.directory).includes(conversationKey);
}

/** The most comment ids one answer may name in `replyToCommentIds`. */
export const answerReplyToCommentIdsMaxCount = 10;

const answerRequestShape = {
  requestId: z
    .string()
    .trim()
    .min(1)
    .describe('The id from the "[Request <id> · from: …]" header of the message you are answering.'),
  kind: z
    .enum(['progress', 'question', 'final'])
    .describe(
      '"final" — the full result, at the end of your turn (closes the request); "question" — you need the ' +
        'requester before you can go on (closes the request; their reply is a new request); "progress" — an ' +
        'interim note (the request stays open).',
    ),
  body: z
    .string()
    .trim()
    .min(1)
    .max(answerBodyMaxLength)
    .describe(`The answer itself, in Markdown, whole: the requester may see none of your other output. ${answerStyleInstruction}`),
};
const answerRequestInput = createStrictToolInput(answerRequestShape);

/** `answer_request` in a Telegram topic: the same, and the message of the agent's own the answer replies to. */
const telegramAnswerRequestShape = { ...answerRequestShape, [sendReplyToArgumentName]: replyToArg };
const telegramAnswerRequestInput = createStrictToolInput(telegramAnswerRequestShape);

/** `answer_request` in a Jira session: the same, and the comments the answer replies to. */
const jiraAnswerRequestShape = {
  ...answerRequestShape,
  replyToCommentIds: z
    .array(z.string().regex(/^\d+$/))
    .max(answerReplyToCommentIdsMaxCount)
    .optional()
    .describe(
      'Ids of the issue\'s comments this answer replies to, e.g. ["10240"]. The bot mentions each comment\'s ' +
        'author at the top of your answer so they are notified, and posts the answer in the thread of the first one ' +
        '(without it, an answer goes into the thread of the reply that opened its request, else it is a new comment). ' +
        'Only comments you were shown in this conversation count.',
    ),
};
const jiraAnswerRequestInput = createStrictToolInput(jiraAnswerRequestShape);

/** The most files a Jira answer or comment carries ({@link jiraFilesMaxCount} of the connector: Telegram's album cap). */
const jiraFilesMaxCount = 10;
const jiraFilesDescription =
  'Files to show in this answer\'s comment, as 1..10 paths RELATIVE to the issue\'s folder (absolute paths only if they resolve ' +
  'inside it): each is attached to the issue and shown after your text — a .png/.jpg/.jpeg/.gif/.webp image shown, an H.264 .mp4 ' +
  'playing, any other file listed as a link to its attachment. An image must be whole and what its name says; an .mp4 must be H.264 ' +
  '(convert: ffmpeg -i in.webm -c:v libx264 -pix_fmt yuv420p -movflags +faststart out.mp4). If one cannot be attached, nothing is ' +
  'posted; sending the same answer again reuses the files already attached.';

/** `answer_request` in a Jira session that can show files: the Jira shape, and the files the answer carries. */
const jiraFilesAnswerRequestShape = {
  ...jiraAnswerRequestShape,
  files: z.preprocess(coerceJsonArrayArg, z.array(z.string().min(1)).min(1).max(jiraFilesMaxCount)).optional().describe(jiraFilesDescription),
};
const jiraFilesAnswerRequestInput = createStrictToolInput(jiraFilesAnswerRequestShape);

/** `send_file_to_user` in a Jira session: the Telegram tool's arguments, but `threadKey` (a Jira session's token names its issue). */
const jiraSendFileShape = {
  paths: z.preprocess(coerceJsonArrayArg, z.array(z.string().min(1)).min(1).max(jiraFilesMaxCount))
    .describe('Files to show, as 1..10 paths RELATIVE to the issue\'s folder (absolute paths only if they resolve inside it). A path outside it is rejected and nothing is attached.'),
  caption: z.string().optional().describe('Optional text of the comment, in Markdown, above the files.'),
  as_file: z.boolean().optional().describe('List every file as a link to its attachment instead of showing images and videos in the comment.'),
};
const jiraSendFileInput = createStrictToolInput(jiraSendFileShape);

/**
 * @description Register `answer_request` (request/answer core S3): the agent's
 * answer to a request, delivered to the surface the request came from. The
 * scope check is passed in so a session can only answer requests of the
 * conversations its token covers; an id outside it reads as unknown.
 */
function registerAnswerRequestTool(
  server: ToolRegistrar,
  deps: SchedulerMcpDeps,
  scope: SchedulerScope,
  platform: PlatformId | null,
  { clientTimeoutMs }: BotToolCall,
): void {
  const definition = {
    title: 'Answer a request',
    description:
      'Send your answer to a request — a message that carries a "[Request <id> · from: …]" header — to ' +
      'the person who made it, on the surface it came from. The requester may not see your plain text, so ' +
      'anything they must read goes through this tool. Call it with kind "final" and the full result at the ' +
      'end of your turn; "question" when you need them before you can continue; "progress" for an interim ' +
      'note. You may call it several times for one request; only "question" and "final" close it. Write ' +
      'the answer in this call only, never in plain text as well, neither before the call nor after it: where your plain text is ' +
      'relayed too, it shows twice. ' +
      answerStyleInstruction,
  };
  const handle = async (args: { requestId: string; kind: RequestAnswerKind; body: string; reply_to?: number; replyToCommentIds?: string[]; files?: string[] }) => {
    const outcome = await deps.answerRequest({
      requestId: args.requestId,
      kind: args.kind,
      body: args.body,
      ...(args.reply_to === undefined ? {} : { replyToMessageId: args.reply_to }),
      ...(args.replyToCommentIds === undefined ? {} : { replyToCommentIds: args.replyToCommentIds }),
      ...(args.files === undefined ? {} : { files: args.files }),
      clientTimeoutMs,
      checkIsConversationInScope: (conversationKey) =>
        checkIsConversationInScope(scope, conversationKey, deps.getThreadsForDirectory),
    });
    return outcome.ok ? textResult(addLimitNoteToResult(deps, outcome.conversationKey, outcome.message)) : errorResult(outcome.error);
  };
  // Each surface's own reply field: a tracker's comments in a Jira session (and the files, where the connector can attach them), a
  // message of the agent's own in a Telegram topic.
  if (platform === 'jira' && deps.sendJiraFiles) server.registerTool('answer_request', { ...definition, inputSchema: jiraFilesAnswerRequestInput }, handle);
  else if (platform === 'jira') server.registerTool('answer_request', { ...definition, inputSchema: jiraAnswerRequestInput }, handle);
  else if (platform === 'telegram') server.registerTool('answer_request', { ...definition, inputSchema: telegramAnswerRequestInput }, handle);
  else server.registerTool('answer_request', { ...definition, inputSchema: answerRequestInput }, handle);
}

/**
 * `send_file_to_user` in a Jira session — the tool a Telegram session sends files with, under the same name and
 * arguments, so one instruction («send the video with send_file_to_user») works on both: the files are attached to the
 * issue and shown in ONE comment, the caption as its text. The issue is the session's own (its scoped token).
 */
function registerJiraFileSendTool(server: ToolRegistrar, deps: SchedulerMcpDeps, sendJiraFiles: SendFilesToThread, scope: SchedulerScope): void {
  server.registerTool(
    'send_file_to_user',
    {
      title: 'Show files on this issue',
      description:
        'Attach one or more files from THIS issue\'s folder to the Jira issue and post ONE comment that shows them, the caption as ' +
        'its text: a .png/.jpg/.jpeg/.gif/.webp image is shown in the comment, an H.264 .mp4 plays in it, any other file is listed ' +
        'as a link to its attachment (as_file:true lists every file that way). To put files INTO your answer instead, pass them in ' +
        'answer_request\'s `files`. The comment goes into the thread your newest open request answers in. An image must be whole ' +
        'and what its name says, an .mp4 must be H.264 (convert: ffmpeg -i in.webm -c:v libx264 -pix_fmt yuv420p -movflags ' +
        '+faststart out.mp4), and no file may be over the site\'s upload limit: otherwise nothing is attached. A file you attached ' +
        'before with the same name and the same content is reused, so sending again attaches nothing twice. If a send fails, say so ' +
        'in your answer and go on.',
      inputSchema: jiraSendFileInput,
    },
    async (args) => {
      await deps.whenSessionsRestored();
      const resolved = resolveTargetThreadKey(scope, undefined, deps.getThreadsForDirectory);
      if (!resolved.ok) return errorResult(resolved.error);
      const result = await sendJiraFiles(resolved.threadKey, { paths: args.paths, caption: args.caption, asFile: args.as_file });
      if (result.ok) return textResult(addLimitNoteToResult(deps, resolved.threadKey, result.summary));
      return 'kind' in result && result.kind === 'deliveryUnknown' ? deliveryUnknownResult(result.error) : errorResult(result.error);
    },
  );
}

// ─── server factory ──────────────────────────────────────────────────

type SchedulerMcpCancellationTombstone =
  | { kind: 'pendingCancellation'; expiresAt: number; reason?: string }
  | { kind: 'recentlyCompleted'; expiresAt: number };

interface SchedulerMcpRegisteredRequest {
  controller: AbortController;
  markTerminal: () => void;
  unregister: () => void;
}

interface SchedulerMcpCancellationLifecycle {
  registerRequest: (clientIdentity: string, requestId: RequestId) => SchedulerMcpRegisteredRequest;
  cancelRequest: (clientIdentity: string, requestId: RequestId, reason: string | undefined) => void;
}

/** Deterministic seams for lifecycle-cache expiry and bound verification. */
export interface SchedulerMcpCancellationLifecycleOptions {
  getNowMs?: () => number;
  maxTombstones?: number;
}

/**
 * @description Correlate stateless MCP requests with cancellation notifications.
 * Active controllers are isolated by verified token + validated client identity
 * + typed JSON-RPC id. One bounded TTL cache stores mutually-exclusive terminal
 * states for inactive keys:
 *
 * - `pendingCancellation` aborts the first matching registration, then is consumed.
 * - `recentlyCompleted` ignores only an unmatched late cancellation while no
 *   matching request is active, preventing it from becoming pending poison.
 *
 * Active controllers always take precedence over tombstones because generations
 * that reuse one client identity and request id are otherwise indistinguishable.
 *
 * The clock and cache limit are injectable only at construction so expiry and
 * oldest-entry eviction stay deterministic in tests; production uses the fixed
 * exported defaults.
 */
export function createSchedulerMcpCancellationLifecycle(
  options: SchedulerMcpCancellationLifecycleOptions = {},
): SchedulerMcpCancellationLifecycle {
  const getNowMs = options.getNowMs ?? Date.now;
  const maxTombstones = options.maxTombstones ?? schedulerMcpPendingCancellationMax;
  if (!Number.isSafeInteger(maxTombstones) || maxTombstones <= 0) {
    throw new RangeError('maxTombstones must be a positive safe integer');
  }
  const requestAbortControllers = new Map<string, Set<AbortController>>();
  const tombstones = new Map<string, SchedulerMcpCancellationTombstone>();

  function getRequestCorrelationKey(clientIdentity: string, requestId: RequestId): string {
    return JSON.stringify([clientIdentity, typeof requestId, requestId]);
  }

  function pruneTombstones(now: number): void {
    for (const [correlationKey, tombstone] of tombstones) {
      if (tombstone.expiresAt <= now) tombstones.delete(correlationKey);
    }
  }

  function setTombstone(
    correlationKey: string,
    tombstone: SchedulerMcpCancellationTombstone,
    now: number,
  ): void {
    pruneTombstones(now);
    tombstones.delete(correlationKey);
    while (tombstones.size >= maxTombstones) {
      const oldestKey = tombstones.keys().next().value;
      if (oldestKey === undefined) break;
      tombstones.delete(oldestKey);
    }
    tombstones.set(correlationKey, tombstone);
  }

  function registerRequest(clientIdentity: string, requestId: RequestId): SchedulerMcpRegisteredRequest {
    const correlationKey = getRequestCorrelationKey(clientIdentity, requestId);
    const controller = new AbortController();
    const controllers = requestAbortControllers.get(correlationKey) ?? new Set();
    controllers.add(controller);
    requestAbortControllers.set(correlationKey, controllers);

    const now = getNowMs();
    pruneTombstones(now);
    const tombstone = tombstones.get(correlationKey);
    if (tombstone?.kind === 'pendingCancellation') {
      tombstones.delete(correlationKey);
      controller.abort(tombstone.reason);
    }

    let isTerminal = false;

    return {
      controller,
      markTerminal: () => {
        if (isTerminal) return;
        isTerminal = true;
        const completedAt = getNowMs();
        setTombstone(
          correlationKey,
          {
            kind: 'recentlyCompleted',
            expiresAt: completedAt + schedulerMcpPendingCancellationTtlMs,
          },
          completedAt,
        );
      },
      unregister: () => {
        controllers.delete(controller);
        if (controllers.size === 0) requestAbortControllers.delete(correlationKey);
      },
    };
  }

  function cancelRequest(
    clientIdentity: string,
    requestId: RequestId,
    reason: string | undefined,
  ): void {
    const correlationKey = getRequestCorrelationKey(clientIdentity, requestId);
    const now = getNowMs();
    pruneTombstones(now);

    const controllers = requestAbortControllers.get(correlationKey);
    if (controllers && controllers.size > 0) {
      for (const controller of controllers) controller.abort(reason);
      return;
    }

    if (tombstones.get(correlationKey)?.kind === 'recentlyCompleted') return;

    setTombstone(
      correlationKey,
      {
        kind: 'pendingCancellation',
        expiresAt: now + schedulerMcpPendingCancellationTtlMs,
        ...(reason !== undefined ? { reason } : {}),
      },
      now,
    );
  }

  return { registerRequest, cancelRequest };
}

/**
 * @description Whether the bot's skills are on for the conversations a scope reaches (`utils/botSkills.ts`). A `thread:`
 * scope is one conversation. A `dir:` scope is the OpenCode registration of a folder — ONE per folder and server run, read
 * at connect — so it serves the folder's OpenCode topics alone (a Claude topic bound to the same folder has its own
 * `thread:` scope) and keeps the manager hint while any of them has the skills on; a folder with no OpenCode topic gets the
 * instance value.
 */
function checkIsBotSkillsEnabledForScope(deps: SchedulerMcpDeps, scope: SchedulerScope): boolean {
  const threadKeys = scope.kind === 'thread'
    ? [scope.threadKey]
    : deps.getThreadsForDirectory(scope.directory).filter((threadKey) => deps.getThreadAdapterName(threadKey) === openCodeAdapterName);
  const keys = threadKeys.map(tryKeyFromString).filter((key) => key !== null);
  return keys.length === 0 ? checkIsBotSkillsEnabled(null) : keys.some((key) => checkIsBotSkillsEnabled(key));
}

/**
 * @description Build a fresh {@link McpServer} for one request, registering the
 * scope-bound scheduler tools plus the `send_file_to_user` tool. The SDK binds one server
 * per transport per connection, so a new instance is built (and closed) per
 * request in the stateless flow.
 */
function buildRequestServer(
  deps: SchedulerMcpDeps,
  scope: SchedulerScope,
  call: BotToolCall,
): McpServer {
  const platform = getSchedulerScopePlatform(scope);
  const server = new McpServer(
    { name: mcpServerName, version: mcpServerVersion },
    {
      instructions: buildMcpServerInstructions(platform, getOptionalBotTools(deps), checkIsBotSkillsEnabledForScope(deps, scope)),
      maxToolInputElements,
    },
  );
  registerBotTools(server, deps, scope, platform, call);
  return server;
}

/**
 * @description Whether a conversation of `platform` gets the `schedule_*` tools: a Telegram topic and a Jira issue (the wording
 * of each is `scheduleToolWording.ts`). The `test` platform and a key no codec reads keep the platform-neutral tool set.
 */
export function checkIsSchedulingPlatform(platform: PlatformId | null): platform is ScheduleToolPlatform {
  return platform === 'telegram' || platform === 'jira';
}

/** The tools a session of `platform` gets — the one list the request path serves and the digest records. */
function registerBotTools(
  server: ToolRegistrar,
  deps: SchedulerMcpDeps,
  scope: SchedulerScope,
  platform: PlatformId | null,
  call: BotToolCall,
): void {
  // Scheduling belongs to a conversation of a platform that can be woken by it: a topic or a Jira issue (this superseded D18 for
  // the `schedule_*` tools). A key no codec reads, or the test platform, keeps the neutral set.
  if (checkIsSchedulingPlatform(platform)) registerSchedulerTools(server, deps, scope, platform);
  // These deliver into a Telegram topic; for another platform's key they would throw (D18 stands for them).
  if (platform === 'telegram') {
    registerFileSendTool(server, deps, scope, call);
    registerMessageSendTool(server, deps, scope, call);
    // Only a topic's agent has a question tool the bot shows.
    registerCloseQuestionTool(server, deps, scope);
  }
  // The original files of the conversation's own issue: only a Jira session, and only with the connector loaded.
  if (platform === 'jira' && deps.fetchJiraAttachment) registerJiraAttachmentTool(server, deps, deps.fetchJiraAttachment, scope);
  // Files shown on the conversation's own issue: only a Jira session, and only with the connector loaded.
  if (platform === 'jira' && deps.sendJiraFiles) registerJiraFileSendTool(server, deps, deps.sendJiraFiles, scope);
  // The task queue (S4c): only a Jira session, its own conversation; the rule lives in the descriptions (no instructions line).
  if (platform === 'jira' && deps.readTaskQueue && deps.decideTaskQueue) registerTaskQueueTools(server, deps, deps.readTaskQueue, deps.decideTaskQueue, scope);
  registerCompactConversationTool(server, deps, scope);
  // A published list belongs to a conversation of a platform that has one (D54): a topic or a Jira issue.
  if (deps.todos && (platform === 'telegram' || platform === 'jira')) registerTodoTools(server, deps, deps.todos, scope);
  registerAnswerRequestTool(server, deps, scope, platform, call);
  if (deps.listClaudeProfiles) registerClaudeProfilesTool(server, deps, deps.listClaudeProfiles, scope);
}

/**
 * @description The text of a `claude_profiles` answer (`utils/claudeProfilesAnswer.ts`): `verbose` — the whole report; `full` — the short
 * answer with its account lines whatever was answered before (an agent that no longer holds them: a sub-agent on the same token, a
 * dropped result); `short` — the same, or, when the conversation `threadKey` saw a full answer of the same picture within the hour
 * (`memo`), the fresh verdict and one line that says the lists stand. No conversation (a folder token with several topics) or no memo:
 * always the lines.
 */
function getClaudeProfilesAnswerText(
  report: ClaudeProfilesReport,
  currentProfile: string | null,
  answerShape: ClaudeProfilesAnswerShape,
  threadKey: string | null,
  memo: ClaudeProfilesAnswerMemo | undefined,
): string {
  const nowMs = Date.now();
  const fingerprint = buildClaudeProfilesAnswerFingerprint(report, nowMs);
  const repeatSinceMs = answerShape !== 'short' || threadKey === null ? null : memo?.getRepeatSince(threadKey, fingerprint, nowMs) ?? null;
  if (repeatSinceMs !== null) return formatClaudeProfilesRepeatAnswer(report, currentProfile, repeatSinceMs, nowMs);
  if (threadKey !== null) memo?.noteFullAnswer(threadKey, fingerprint, nowMs);
  return answerShape === 'verbose' ? formatClaudeProfilesVerboseAnswer(report, currentProfile) : formatClaudeProfilesAnswer(report, currentProfile, nowMs);
}

/**
 * `claude_profiles`: which Claude account a child process should run on. Reads the bot's per-profile usage
 * cache (refreshed on demand by the port). The answer is short text with the verdict first (`getClaudeProfilesAnswerText`), so an
 * agent acts on it without parsing; the scope's conversation, when it names one, is told of the look and keys the repeat.
 */
function registerClaudeProfilesTool(server: ToolRegistrar, deps: SchedulerMcpDeps, listClaudeProfiles: NonNullable<SchedulerMcpDeps['listClaudeProfiles']>, scope: SchedulerScope): void {
  server.registerTool(
    'claude_profiles',
    {
      title: 'Claude and OpenCode accounts and their usage',
      description:
        'Which Claude account a child `claude` you launch or resume runs on, and the OpenCode accounts. Call it ONCE before launching or ' +
        'resuming each worker (a `claude` or an `opencode run`) and take what it names, no need to ask the operator; its pick is held for ' +
        '3 min. `recommended` follows the operator\'s /limits auto-switch list: once ' +
        'it names a Claude account, only accounts with an enabled rung there are offered. A NEW agent (omit `currentProfile`) goes to an ' +
        '`api`-billed account of the list first while its credit lasts, then to the usable subscription whose weekly limit resets ' +
        'SOONEST — what burns soonest is spent first; an account whose five-hour window is at 90 % or more is skipped until it resets. ' +
        'With a per-account cap set, an account with every place in use (running turns, workers, picks held) is skipped too, and the ' +
        'fewest places in use go first. ' +
        'The FIRST line is what you act on: `recommended: <id> → env -u … CLAUDE_CONFIG_DIR=<dir>` — start the child with that in front ' +
        '(the default profile: its `env -u …` alone, or nothing); without it the child inherits the account of this very session. A `start it ' +
        'with: --settings …` line goes on the launch line as it is: it keeps the child on that account\'s own sign-in. When the ' +
        'answer carries `workerEnvironment`, put it on the launch line too (`CHARNESS_CONVERSATION_ID=…`): it counts the worker as ' +
        'yours. Then one line ' +
        'per account: ✓ where the next process goes, • usable, ✗ not and why; its windows (5h, week, Fable: percent used + reset) or its ' +
        'API credit. Record the id and pass it back as `currentProfile`; tell the user the «name». Calling it IS looking at the limits: ' +
        'the bot\'s `[Accounts …]` reminders then wait another interval. Asked again within the hour with nothing changed that moves a ' +
        'pick, it answers the fresh first line and «Accounts as in your call N min ago» — `full: true` gives the account lines again ' +
        '(you no longer have them); `verbose: true`: the whole report as JSON. ' +
        'A worker you RESUME: pass `currentProfile` (the profile it last ran on), `lastRunEndedAt` (when its last run ended — the last ' +
        'write of its log; omitted = cold) and `resumeSessionId` (its session id: a Claude UUID or an OpenCode `ses_…`). The answer then ' +
        'says `resume: …` → continue the session under that account (on a resume answered `resume`, the account of `resume.profile`), or ' +
        'opens with `hand over: …` → do NOT resume it: call this tool again for the NEW worker as for any new worker (by `role` or ' +
        '`model`) and take THAT answer\'s account; nothing was reserved (a reviewer already running there may apply its own findings, then ' +
        'a fresh reviewer checks). It hands over when the worker\'s account is ' +
        'signed out, limited, out of the list or at 100 % on a window the model drains, when it is full for 10 min after the worker\'s ' +
        'last run, or when its last run ended 55 min ago or more ' +
        '(the prompt cache is cold) and another account is now the pick; otherwise it resumes where it ran. A worker cut off MID-RUN by ' +
        'a usage limit — or by "Credit balance is too low" — is the exception: pass `isStoppedByLimit: true` and resume the SAME session ' +
        'at once on the answer, with `resumeSessionId` (for an `api` account the bot first checks the balance with one tiny request: it ' +
        'marks the credit used up only if the API refuses for it, else it keeps the account off agents for an hour). ' +
        '`none usable — next: <id> at <instant>`: nothing is usable now — schedule ONE resume at that instant instead of retrying; with ' +
        'no instant, tell the user and retry once in about 30 minutes — except `workersBusy` (this conversation runs as many workers as ' +
        'it may: launch nothing, of either CLI; wait with a watch on one of your running workers; none running → a one-off retry about 5 ' +
        'minutes ahead), `accountsBusy` (`nextAvailable` is null: launch nothing; `schedule_create` a one-off retry about 5 minutes ahead ' +
        '(`onceAt`; its prompt stands on its own: what to launch, «call `claude_profiles` again»), then end the turn; no question to the ' +
        'user) and an OpenCode ask (no Claude account). ' +
        'Pass `role` instead of `model` when nothing you follow names the worker\'s model: the first line then opens with the operator\'s ' +
        'default CLI, model and effort for it (/workers) — the bot\'s DEFAULT: a model the user names, or a general delegate skill you ' +
        'follow names for the role, wins. The role ask is the ONE ask for that worker. An OpenCode role needs no Claude account; a role ' +
        'that cannot run here (`worker.unavailable`) → launch the worker on the CLI, model and effort this conversation runs on — on ' +
        'Claude, call this tool again with that model and take its account; on OpenCode, again with `model: "<provider>/<model>"`; this ' +
        'answer reserved nothing. A worker you resume keeps its first run\'s model and effort: pass that `model`, not the role. ' +
        'OpenCode: one line per signed-in account of every provider, `<id>/<provider>` (`default` = OpenCode\'s own login of that ' +
        'provider) — choose by provider, then `--model <provider>/<model>`; for a `worker.cli: opencode` role (and for a `model` of the ' +
        'form `<provider>/<model>`) take its account from this answer\'s `openCodeAccounts`, separately from the Claude recommendation. A ' +
        'detached `opencode run` takes the environment the section ' +
        'names (XDG_DATA_HOME, the variables to unset) and the answer\'s `workerEnvironment`; record it with the session ID and reuse it ' +
        'for `opencode run --session <id>`: ' +
        'the local session database lives in that data home. Only the bot-managed topic servers set `OPENCODE_DB` to the shared ' +
        'transcript database; do not copy it to a detached worker. An OpenCode worker stopped by a usage limit: call this tool with its ' +
        '`model`, `currentProfile`: the id of its OpenCode account, and `isStoppedByLimit: true` — the account is then marked ✗ until its ' +
        'reset; never launch on one marked ✗, on one whose usage reads `?` only when no other is left. In a folder that serves several topics pass `threadKey` (your ' +
        'topic\'s key): without it the answer carries no `workerEnvironment` and no cap.',
      inputSchema: createStrictToolInput({
        model: z
          .string()
          .max(64)
          .optional()
          .describe('The model the child will run (e.g. "fable", "opus", "sonnet"), or `<provider>/<model>` for an OpenCode worker (then no Claude pick); decides whether the Fable weekly window counts besides the shared ones. Omit for the shared windows. Not with `role`.'),
        role: z
          .enum(workerRoleIds)
          .optional()
          .describe(
            'The worker\'s role, when neither the user nor a general delegate skill you follow names its model (they do → pass `model` instead): ' +
            '`builder` — code and its tests, debugging, rework, the fixes of what a test run found; ' +
            '`storageBuilder` — a builder whose work touches data persistence (storage, DB schema and migrations, sync, merge and conflict resolution, backups — anything that can lose or corrupt user data); ' +
            '`investigator` — a cause still unclear after a builder failed on it twice (also UX or platform behaviour); ' +
            '`reviewer` — the independent review of a task or commit; ' +
            '`miniReviewer` — a small diff, a reviewer\'s own fix, applied fixes; ' +
            '`planner` — a planner, and the research that feeds a plan (a researcher, an analyst); ' +
            '`testRunner` — runs the suites and e2e runs, waits for a pipeline, an e2e run or a deploy and reports; fixes nothing.',
          ),
        currentProfile: z
          .string()
          .max(claudeProfileNameMaxLength)
          .optional()
          .describe('The profile the Claude session you RESUME last ran on (the `name` you recorded at its launch); omit for a new agent. Claude only, except with `isStoppedByLimit`: then also the id of an OpenCode account.'),
        lastRunEndedAt: z
          .string()
          .max(claudeResumeInstantMaxLength)
          .optional()
          .describe('When the resumed worker\'s last run ended, an ISO 8601 instant (the last write of its log, e.g. 2026-11-21T12:30:00Z). Omit = unknown, so cold. Needs `currentProfile`.'),
        isStoppedByLimit: z
          .boolean()
          .optional()
          .describe('The resumed session broke off on a usage limit of `currentProfile`: that account is left out of this answer. Needs `currentProfile`.'),
        resumeSessionId: z
          .string()
          .max(claudeResumeSessionIdMaxLength)
          .optional()
          .describe('The session id of the worker you resume (a Claude UUID, an OpenCode `ses_…`): the worker is not counted twice. Omit for a new worker.'),
        threadKey: z
          .string()
          .max(claudeProfilesThreadKeyMaxLength)
          .optional()
          .describe('Your topic\'s key, when this folder serves several topics (else the answer carries no `workerEnvironment` and no cap).'),
        full: z.boolean().optional().describe('The account lines even when nothing changed since your last call (you no longer have them). Omit to get them only when they changed.'),
        verbose: z.boolean().optional().describe('The whole report as JSON (every field), for debugging. Omit for the short answer.'),
      }),
    },
    async (args) => {
      const currentProfile = args.currentProfile?.trim() || null;
      const model = args.model?.trim() || null;
      if (args.role !== undefined && model !== null) {
        return errorResult('Pass `model` OR `role`, not both: `model` when the user or a general delegate skill you follow names the worker\'s model, `role` when nothing does.');
      }
      if (args.isStoppedByLimit === true && currentProfile === null) {
        return errorResult('isStoppedByLimit needs currentProfile — the profile the session that hit the limit last ran on.');
      }
      let lastRunEndedAtMs: number | null = null;
      if (args.lastRunEndedAt !== undefined) {
        if (currentProfile === null) return errorResult('lastRunEndedAt needs currentProfile — the profile the worker you resume last ran on.');
        lastRunEndedAtMs = Date.parse(args.lastRunEndedAt);
        if (Number.isNaN(lastRunEndedAtMs)) return errorResult('lastRunEndedAt must be an ISO 8601 instant, e.g. 2026-11-21T12:30:00Z.');
      }
      const suppliedThreadKey = args.threadKey?.trim() || undefined;
      // The asker: the token's own thread, or the folder's one bound thread, or the `threadKey` it names; a wrong key is refused, a
      // folder of several topics without one gets an answer with no owner (no mark, no cap).
      const resolved = resolveTargetThreadKey(scope, suppliedThreadKey, deps.getThreadsForDirectory);
      if (!resolved.ok && suppliedThreadKey !== undefined) return errorResult(resolved.error);
      const resumeSessionId = args.resumeSessionId?.trim() || null;
      const report = await listClaudeProfiles({
        model,
        role: args.role ?? null,
        currentProfile,
        isStoppedByLimit: args.isStoppedByLimit === true,
        lastRunEndedAtMs,
        resumeSessionId,
        askerThreadKey: resolved.ok ? resolved.threadKey : null,
        askerDirectory: scope.kind === 'dir' ? scope.directory : null,
      });
      // The agent looked at the accounts, and launching workers is what it does: the reminder clock restarts, the conversation
      // orchestrates (`limitNotes/`). A `dir` scope with several bound topics and no `threadKey` names none: nothing is recorded.
      if (resolved.ok) deps.noteLimitProfilesCall?.(resolved.threadKey);
      const answerShape = args.verbose === true ? 'verbose' : args.full === true ? 'full' : 'short';
      return textResult(getClaudeProfilesAnswerText(report, currentProfile, answerShape, resolved.ok ? resolved.threadKey : null, deps.claudeProfilesAnswers));
    },
  );
}

/** What a `claude_profiles` call asked for: the short answer (a repeat when nothing changed), its account lines always, or the JSON. */
type ClaudeProfilesAnswerShape = 'short' | 'full' | 'verbose';

/** Read the whole request body into a string (the SDK wants the parsed JSON body). */
function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** The JSON-RPC error of a call that came in while the server stops: it was not run, the restarted bot takes it again. */
const serverStoppingErrorMessage = 'The bot is restarting: this call was NOT run. Make it again in a moment.';

/** Write a JSON-RPC error response (used for the 401 / not-found paths the SDK doesn't reach). */
function writeJsonRpcError(res: ServerResponse, httpStatus: number, code: number, message: string): void {
  res.writeHead(httpStatus, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

/**
 * @description Create the bot-owned scheduler MCP server. Returns a handle with
 * `start`/`stop` and the bound `port`. The HTTP listener is plain `node:http`
 * (no web framework) on `127.0.0.1`; each request verifies the bearer token,
 * builds a fresh stateless transport + `McpServer`, and tears them down when the
 * response finishes. Invalid/missing tokens get a JSON-RPC 401 without touching
 * any tool.
 */
export function createSchedulerMcpServer(deps: SchedulerMcpDeps): SchedulerMcpHandle {
  const requestedPort = deps.port ?? getSchedulerMcpPort();
  let boundPort = requestedPort;
  let httpServer: Server | null = null;
  const sockets = new Set<Socket>();
  /** The responses not finished yet — the calls a draining stop waits for. */
  const openResponses = new Set<ServerResponse>();
  /** Told each time a response finishes, while a stop drains. */
  let notifyResponseFinished: (() => void) | null = null;
  /**
   * Set by {@link stop}: a call can still come in over a connection opened before the stop — a kept-alive one, or one whose client
   * had not sent its request yet (Node counts it busy, so neither close reaches it). It is refused before any tool runs: a call
   * STARTED by a stopping bot would be cut when the drain ends, after it may have posted.
   */
  let isStopping = false;
  const cancellationLifecycle = createSchedulerMcpCancellationLifecycle();

  function getClientIdentity(req: IncomingMessage, verifiedToken: string): string {
    let clientId = req.headers[schedulerMcpClientIdHeader];
    if (clientId === undefined && req.headers[legacySchedulerMcpClientIdHeader] !== undefined) {
      clientId = req.headers[legacySchedulerMcpClientIdHeader];
      warnLegacyNameOnce(
        'mcp-client-id-header',
        `${formatDeprecation(legacySchedulerMcpClientIdHeader, schedulerMcpClientIdHeader)} — ` +
          `an agent session launched before the rename still sends it; a restarted session sends the new one`,
      );
    }
    if (
      typeof clientId === 'string' &&
      clientId.length > 0 &&
      clientId.length <= schedulerMcpClientIdMaxLength &&
      schedulerMcpClientIdPattern.test(clientId)
    ) {
      return `token:${verifiedToken}:client:${clientId}`;
    }
    return `token:${verifiedToken}`;
  }

  async function handleMcpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const secret = await deps.getSecret();
    const token = extractBearerToken(req.headers.authorization);
    const scope = token ? verifySchedulerMcpToken(secret, token) : null;
    if (!scope || token === null) {
      // -32001 (SDK's "unauthorized" convention) + HTTP 401, no tool touched.
      writeJsonRpcError(res, 401, -32001, 'Unauthorized: missing or invalid scheduler token');
      return;
    }
    if (req.method === 'GET') {
      // This server NEVER initiates a message: it is stateless, has no event
      // store, and every transport is built and closed around ONE request. The
      // spec's answer for exactly that case is 405, and the SDK client treats it
      // as expected and simply does not open a stream.
      //
      // Answering the SDK's way instead (200 + `text/event-stream`) hands the
      // client a standalone SSE stream that carries nothing and only ever ends
      // one way: the bot restarts, the socket dies, and the client burns its
      // reconnect budget against a port that is not listening yet. Hot mode
      // rebuilds on every code change, so that is a frequent event — and a
      // client that gives up latches the whole server `failed`, stranding the
      // bot's own tools in a session that was deliberately built to survive the
      // restart. Refusing the GET removes the thing that breaks.
      res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method Not Allowed: this endpoint does not offer an SSE stream' },
          id: null,
        }),
      );
      return;
    }

    const clientIdentity = getClientIdentity(req, token);

    const bodyText = await readRequestBody(req);
    let parsedBody: unknown;
    try {
      parsedBody = bodyText.length > 0 ? JSON.parse(bodyText) : undefined;
    } catch {
      writeJsonRpcError(res, 400, -32700, 'Parse error: request body is not valid JSON');
      return;
    }

    const cancellation = CancelledNotificationSchema.safeParse(parsedBody);
    if (cancellation.success && cancellation.data.params.requestId !== undefined) {
      cancellationLifecycle.cancelRequest(
        clientIdentity,
        cancellation.data.params.requestId,
        cancellation.data.params.reason,
      );
    }

    const request = JSONRPCRequestSchema.safeParse(parsedBody);
    const registeredRequest = request.success
      ? cancellationLifecycle.registerRequest(clientIdentity, request.data.id)
      : undefined;
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = buildRequestServer(deps, scope, {
      signal: registeredRequest?.controller.signal,
      clientTimeoutMs: readMcpCallTimeoutMs(req.headers[mcpCallTimeoutHeader]),
    });
    // Stateless: the transport + server live only for this request; close both
    // when the response finishes so no connection state lingers.
    const markRequestTerminal = (): void => registeredRequest?.markTerminal();
    res.once('finish', markRequestTerminal);
    res.once('close', () => {
      res.off('finish', markRequestTerminal);
      registeredRequest?.markTerminal();
      registeredRequest?.controller.abort();
      registeredRequest?.unregister();
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    // The SDK refuses a call's input before any tool code runs, so the refusal is reported from inside the handling.
    const toolCall = CallToolRequestSchema.safeParse(parsedBody);
    const handleRequest = (): Promise<void> => transport.handleRequest(req, res, parsedBody);
    await (toolCall.success && deps.logDiagnostic
      ? runWithRefusalLogging({ toolName: toolCall.data.params.name, log: deps.logDiagnostic }, handleRequest)
      : handleRequest());
  }

  function start(): Promise<void> {
    isStopping = false;
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        if (isStopping) {
          res.setHeader('Connection', 'close');
          writeJsonRpcError(res, 503, -32000, serverStoppingErrorMessage);
          return;
        }
        openResponses.add(res);
        res.once('close', () => {
          openResponses.delete(res);
          // While stopping, a connection whose call has ended goes at once: it would only carry a call the stop must refuse.
          if (isStopping) server.closeIdleConnections();
          notifyResponseFinished?.();
        });
        if (req.url && req.url.split('?')[0] === schedulerMcpPath) {
          handleMcpRequest(req, res).catch((error) => {
            console.error('[scheduler-mcp] request handling failed:', error);
            if (!res.headersSent) {
              writeJsonRpcError(res, 500, -32603, 'Internal error');
            } else {
              res.end();
            }
          });
          return;
        }
        writeJsonRpcError(res, 404, -32601, 'Not found');
      });
      server.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });

      const portBindRetry = deps.portBindRetry ?? { count: schedulerMcpBindRetryCount, delayMs: schedulerMcpBindRetryDelayMs };
      let retryCount = 0;
      let isFallenBack = false;

      const handleListening = (): void => {
        const address = server.address();
        if (address && typeof address === 'object') boundPort = address.port;
        httpServer = server;
        server.off('error', handleError);
        resolve();
      };

      const handleError = (error: NodeJS.ErrnoException): void => {
        // A non-zero requested port already in use (a persisted port a prior
        // generation still holds, or a sibling instance) must not wedge boot: it
        // is retried (`portBindRetry`), then bound on an ephemeral port ONCE.
        // Port 0 can never hit EADDRINUSE.
        if (error.code === 'EADDRINUSE' && requestedPort !== 0 && !isFallenBack) {
          // Track the server before the retry so a stop() in the retry window
          // still closes the eventually-bound listener (no orphan).
          httpServer = server;
          if (retryCount < portBindRetry.count) {
            if (retryCount === 0) {
              console.warn(
                `[scheduler-mcp] requested port ${requestedPort} is in use; retrying for up to ${portBindRetry.count * portBindRetry.delayMs} ms`,
              );
            }
            retryCount += 1;
            setTimeout(() => {
              // A stop() during the wait already settled this server: binding now
              // would leave a listener nobody closes.
              if (httpServer !== server) {
                server.off('listening', handleListening);
                reject(new Error(`stopped while waiting for port ${requestedPort}`));
                return;
              }
              server.listen(requestedPort, '127.0.0.1');
            }, portBindRetry.delayMs);
            return;
          }
          isFallenBack = true;
          console.error(
            `[scheduler-mcp] requested port ${requestedPort} is still in use after ${portBindRetry.count * portBindRetry.delayMs} ms; ` +
            `falling back to an ephemeral port. A Claude session that was already running keeps the MCP address of its launch ` +
            `(127.0.0.1:${requestedPort}) and loses the bot's tools until it is restarted.`,
          );
          server.listen(0, '127.0.0.1');
          return;
        }
        server.off('listening', handleListening);
        reject(error);
      };

      server.on('listening', handleListening);
      server.on('error', handleError);
      server.listen(requestedPort, '127.0.0.1');
    });
  }

  /** Resolve once no response is open, or after `drainMs` — whichever comes first. */
  function waitForOpenResponses(drainMs: number): Promise<void> {
    if (openResponses.size === 0 || drainMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(drainTimer);
        notifyResponseFinished = null;
        resolve();
      };
      const drainTimer = setTimeout(finish, drainMs);
      notifyResponseFinished = () => {
        if (openResponses.size === 0) finish();
      };
    });
  }

  async function stop(options: SchedulerMcpStopOptions = {}): Promise<void> {
    const server = httpServer;
    if (!server) return;
    httpServer = null;
    isStopping = true;
    // `close()` also closes the idle kept-alive connections (Node >= 19; the package needs >= 22.12); the ones still busy are
    // destroyed below, once the drain is over.
    const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
    // A call already running (an answer being posted and pinned) finishes and its agent gets the result; cut, the agent would be
    // told it failed although the requester already sees it.
    await waitForOpenResponses(options.drainMs ?? 0);
    for (const socket of sockets) socket.destroy();
    await closed;
  }

  return {
    start,
    stop,
    getToolDigest: (platform, isBotSkillsEnabled) => getBotMcpToolDigest(deps, platform, isBotSkillsEnabled),
    get port() {
      return boundPort;
    },
  };
}
